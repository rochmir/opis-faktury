//! Lista faktur zakupowych z KSeF API 2.0 (domyślnie wyłączone, dostęp tylko do odczytu).
//! Uwierzytelnienie tokenem KSeF wg github.com/CIRFMF/ksef-docs: challenge → token → status → redeem.

use std::time::Duration;

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use rsa::pkcs8::DecodePublicKey;
use rsa::{Oaep, RsaPublicKey};
use serde_json::{Value, json};
use sha2::Sha256;
use x509_cert::der::{Decode, Encode};

use crate::config::KsefConfig;
use crate::net::{Net, NetError};
use crate::{Error, Result};

pub const PROD: &str = "https://api.ksef.mf.gov.pl/v2";
pub const TEST: &str = "https://api-test.ksef.mf.gov.pl/v2";
const PAGE_SIZE: usize = 250;
/// API zwraca najwyżej 10 000 faktur na zapytanie.
const MAX_PAGES: usize = 40;
/// Najdłuższy okres jednego zapytania w API.
const MAX_DAYS: i64 = 100;
const STATUS_TRIES: usize = 20;

fn failed(step: &'static str) -> impl Fn(NetError) -> Error {
    move |e| {
        crate::log!("ksef {step}: {e:?}");
        match e {
            NetError::Status(401 | 403) => Error::new(502, "KSeF odrzucił token albo brakuje mu uprawnienia do faktur."),
            NetError::Status(429) => Error::new(429, "KSeF ogranicza liczbę zapytań. Spróbuj ponownie za kilka minut."),
            _ => Error::new(503, "KSeF nie odpowiada poprawnie. Spróbuj ponownie później."),
        }
    }
}

fn unexpected() -> Error {
    Error::new(502, "KSeF zwrócił nieoczekiwaną odpowiedź.")
}

fn text(value: &Value) -> Result<&str> {
    value.as_str().ok_or_else(unexpected)
}

/// Klucz publiczny ministerstwa do szyfrowania tokena: (klucz, `publicKeyId`).
fn public_key(list: &Value) -> Result<(RsaPublicKey, String)> {
    let now = chrono::Utc::now();
    let date = |v: &Value| v.as_str().and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok());
    let item = list
        .as_array()
        .into_iter()
        .flatten()
        .filter(|c| c["usage"].as_array().is_some_and(|u| u.iter().any(|x| x == "KsefTokenEncryption")))
        .filter(|c| date(&c["validFrom"]).is_some_and(|d| d <= now) && date(&c["validTo"]).is_some_and(|d| d > now))
        .max_by_key(|c| date(&c["validFrom"]))
        .ok_or_else(unexpected)?;
    let der = STANDARD.decode(text(&item["certificate"])?).map_err(|_| unexpected())?;
    let certificate = x509_cert::Certificate::from_der(&der).map_err(|_| unexpected())?;
    let spki = certificate.tbs_certificate.subject_public_key_info.to_der().map_err(|_| unexpected())?;
    let key = RsaPublicKey::from_public_key_der(&spki).map_err(|_| unexpected())?;
    Ok((key, text(&item["publicKeyId"])?.to_string()))
}

/// Token dostępowy na czas jednego zapytania.
fn authorize(net: &dyn Net, config: &KsefConfig) -> Result<String> {
    let base = config.adres;
    let keys = net.get(&format!("{base}/security/public-key-certificates"), &[]).map_err(failed("klucze"))?;
    let (key, key_id) = public_key(&serde_json::from_slice(&keys).map_err(|_| unexpected())?)?;
    let challenge = net.post_json(&format!("{base}/auth/challenge"), &[], &json!({})).map_err(failed("challenge"))?;
    let time = challenge["timestampMs"].as_i64().ok_or_else(unexpected)?;
    let secret = format!("{}|{time}", config.token);
    let encrypted = key
        .encrypt(&mut rsa::rand_core::OsRng, Oaep::new::<Sha256>(), secret.as_bytes())
        .map_err(|_| Error::internal("szyfrowanie tokena KSeF"))?;
    let request = json!({
        "challenge": text(&challenge["challenge"])?,
        "contextIdentifier": {"type": "Nip", "value": config.nip},
        "encryptedToken": STANDARD.encode(encrypted),
        "publicKeyId": key_id,
    });
    let started = net.post_json(&format!("{base}/auth/ksef-token"), &[], &request).map_err(failed("logowanie"))?;
    let bearer = format!("Bearer {}", text(&started["authenticationToken"]["token"])?);
    let headers = [("Authorization", bearer.as_str())];
    let status_url = format!("{base}/auth/{}", text(&started["referenceNumber"])?);
    for attempt in 0.. {
        let status = net.get(&status_url, &headers).map_err(failed("status"))?;
        let status: Value = serde_json::from_slice(&status).map_err(|_| unexpected())?;
        match status["status"]["code"].as_i64() {
            Some(200) => break,
            Some(100) if attempt < STATUS_TRIES => std::thread::sleep(Duration::from_millis(500)),
            code => {
                crate::log!("ksef logowanie: status {code:?}");
                return Err(Error::new(502, "KSeF nie potwierdził logowania. Sprawdź token i NIP."));
            }
        }
    }
    let tokens = net.post_json(&format!("{base}/auth/token/redeem"), &headers, &json!({})).map_err(failed("token"))?;
    Ok(text(&tokens["accessToken"]["token"])?.to_string())
}

/// Faktury, na których NIP jest nabywcą, wystawione od `from` do `to` (RRRR-MM-DD).
pub fn faktury(net: &dyn Net, config: &KsefConfig, from: &str, to: &str) -> Result<Value> {
    let date = |v: &str| chrono::NaiveDate::parse_from_str(v, "%Y-%m-%d").map_err(|_| Error::user("Podaj daty od i do (RRRR-MM-DD)."));
    let (from, to) = (date(from)?, date(to)?);
    if from > to {
        return Err(Error::user("Data „od” jest późniejsza niż „do”."));
    }
    if (to - from).num_days() >= MAX_DAYS {
        return Err(Error::user("KSeF pozwala pytać najwyżej o 100 dni naraz. Podaj krótszy okres."));
    }
    let bearer = format!("Bearer {}", authorize(net, config)?);
    let filter = json!({"subjectType": "Subject2", "dateRange": {
        "dateType": "Issue", "from": format!("{from}T00:00:00+00:00"), "to": format!("{to}T23:59:59+00:00")}});
    let (mut list, mut complete) = (Vec::new(), false);
    for page in 0..MAX_PAGES {
        let url = format!("{}/invoices/query/metadata?pageOffset={page}&pageSize={PAGE_SIZE}", config.adres);
        let reply = net.post_json(&url, &[("Authorization", &bearer)], &filter).map_err(failed("faktury"))?;
        for f in reply["invoices"].as_array().ok_or_else(unexpected)? {
            list.push(json!({
                "ksef": f["ksefNumber"], "numer": f["invoiceNumber"], "data": f["issueDate"],
                "sprzedawca": f["seller"]["name"], "nip": f["seller"]["nip"], "brutto": f["grossAmount"], "waluta": f["currency"],
            }));
        }
        if reply["hasMore"] != true {
            complete = reply["isTruncated"] != true;
            break;
        }
    }
    Ok(json!({"faktury": list, "pelna": complete}))
}

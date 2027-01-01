//! KSeF na atrapie sieci: wyłączone domyślnie, token szyfrowany, tylko administrator.
mod common;

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use common::*;
use rsa::pkcs8::EncodePublicKey;
use rsa::{Oaep, RsaPrivateKey};
use serde_json::{Value, json};
use x509_cert::der::{Decode, Encode};

const ON: [(&str, &str); 3] = [("KSEF_API", "1"), ("KSEF_NIP", "1111111111"), ("KSEF_TOKEN", "tajny-token")];
const URL: &str = "/api/ksef/faktury?od=2027-01-01&do=2027-01-31";
/// Dowolny certyfikat; test wstawia do niego własny klucz RSA.
const CERT: &str = "MIIBdjCCARugAwIBAgIUGLCXLmirrCVvWTRnQpVGDMAOF7swCgYIKoZIzj0EAwIwDzENMAsGA1UEAwwEVGVzdDAgFw0yNzAxMDExNDM4NDFaGA8yMTI2MTIwODE0Mzg0MVowDzENMAsGA1UEAwwEVGVzdDBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABK1G6qKb5nCOhDTSlK6yoHWvc/dShmWl984flBtxjbntc//RRdh3oc4Ayhm/oiuIaVNxdz9+LvTrXf/1FxFmXeGjUzBRMB0GA1UdDgQWBBSl31a2MMid+Smq5swsn+p0wthQOjAfBgNVHSMEGDAWgBSl31a2MMid+Smq5swsn+p0wthQOjAPBgNVHRMBAf8EBTADAQH/MAoGCCqGSM49BAMCA0kAMEYCIQChRrspisKj5FxDt7Qm6SEdgL+MiedffX9XvijFhaUiwgIhAPseTTsJepm9RW2BZ6QRdKR+k4S74xWBaBTpH+EfLGLw";

fn certificate(key: &RsaPrivateKey) -> String {
    let mut cert = x509_cert::Certificate::from_der(&STANDARD.decode(CERT).unwrap()).unwrap();
    let spki = key.to_public_key().to_public_key_der().unwrap();
    cert.tbs_certificate.subject_public_key_info = x509_cert::spki::SubjectPublicKeyInfo::from_der(spki.as_bytes()).unwrap();
    STANDARD.encode(cert.to_der().unwrap())
}

fn routes(cert: &str, status: i64) -> Vec<(&'static str, Value)> {
    let key = |usage: &str, cert: &str, to: &str| {
        json!({"certificate": cert, "publicKeyId": "klucz-1", "validFrom": "2025-01-01T00:00:00+00:00", "validTo": to, "usage": [usage]})
    };
    vec![
        ("/security/public-key-certificates", json!([
            key("SymmetricKeyEncryption", "zly", "2099-01-01T00:00:00+00:00"),
            key("KsefTokenEncryption", "wygasly", "2026-01-01T00:00:00+00:00"),
            key("KsefTokenEncryption", cert, "2099-01-01T00:00:00+00:00"),
        ])),
        ("/auth/challenge", json!({"challenge": "CH", "timestampMs": 1_800_000_000_123_i64})),
        ("/auth/ksef-token", json!({"referenceNumber": "REF", "authenticationToken": {"token": "tymczasowy"}})),
        ("/auth/REF", json!({"status": {"code": status}})),
        ("/auth/token/redeem", json!({"accessToken": {"token": "dostep"}, "refreshToken": {"token": "r"}})),
        ("/invoices/query/metadata", json!({"hasMore": false, "isTruncated": false, "invoices": [
            {"ksefNumber": "K1", "invoiceNumber": "FV/1", "issueDate": "2027-01-05", "seller": {"nip": "2222222222", "name": "Sklep"},
             "buyer": {"name": "nie przekazujemy"}, "grossAmount": 12.5, "currency": "PLN"}]})),
    ]
}

#[tokio::test]
async fn off_by_default_and_when_incomplete() {
    let s = server(&[]);
    assert_eq!(s.as_user(ADMIN).get(URL).await.status, 404);
    let s = server(&[("KSEF_API", "1"), ("KSEF_NIP", "1111111111")]);
    assert_eq!(s.as_user(ADMIN).get(URL).await.status, 404);
}

#[tokio::test]
async fn admin_gets_list_and_token_is_encrypted() {
    let s = server(&ON);
    let key = RsaPrivateKey::new(&mut rsa::rand_core::OsRng, 1024).unwrap();
    *s.net.trasy.lock().unwrap() = routes(&certificate(&key), 200);

    assert_eq!(s.anon().get(URL).await.status, 401);
    assert_eq!(s.as_user(USER).get(URL).await.status, 403);
    assert_eq!(s.as_user(ADMIN).get("/api/ksef/faktury?od=x&do=y").await.status, 400);
    let long = s.as_user(ADMIN).get("/api/ksef/faktury?od=2027-01-01&do=2027-04-11").await;
    assert!(long.status == 400 && long.text().contains("100 dni"));
    assert!(s.net.wolania.lock().unwrap().is_empty());

    let reply = s.as_user(ADMIN).get(URL).await;
    assert_eq!(reply.status, 200, "{}", reply.text());
    assert_eq!(reply.json(), json!({"pelna": true, "faktury": [{"ksef": "K1", "numer": "FV/1", "data": "2027-01-05",
        "sprzedawca": "Sklep", "nip": "2222222222", "brutto": 12.5, "waluta": "PLN"}]}));

    let posts = s.net.posts.lock().unwrap();
    assert!(posts.iter().all(|p| p.url.starts_with("https://api-test.ksef.mf.gov.pl/v2/")));
    assert!(posts.iter().all(|p| !p.body.to_string().contains("tajny-token")));
    let login = &posts[1].body;
    assert_eq!(login["contextIdentifier"], json!({"type": "Nip", "value": "1111111111"}));
    assert_eq!((&login["challenge"], &login["publicKeyId"]), (&json!("CH"), &json!("klucz-1")));
    let encrypted = STANDARD.decode(login["encryptedToken"].as_str().unwrap()).unwrap();
    let plain = key.decrypt(Oaep::new::<sha2::Sha256>(), &encrypted).unwrap();
    assert_eq!(String::from_utf8(plain).unwrap(), "tajny-token|1800000000123");
    assert_eq!(posts[2].headers, [("Authorization".to_string(), "Bearer tymczasowy".to_string())]);
    assert_eq!(posts[3].headers, [("Authorization".to_string(), "Bearer dostep".to_string())]);
    assert_eq!(posts[3].body["subjectType"], "Subject2");
}

#[tokio::test]
async fn rejected_token_is_a_clear_error() {
    let s = server(&ON);
    let key = RsaPrivateKey::new(&mut rsa::rand_core::OsRng, 1024).unwrap();
    *s.net.trasy.lock().unwrap() = routes(&certificate(&key), 450);
    let reply = s.as_user(ADMIN).get(URL).await;
    assert_eq!(reply.status, 502);
    assert!(reply.text().contains("Sprawdź token"));
}

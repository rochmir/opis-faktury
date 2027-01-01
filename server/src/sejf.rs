//! Sejf użytkownika: losowy klucz konta, którym szyfrujemy jego klucze API.
//! Na dysku (`sejf.json`) leży zamknięty kluczem z hasła **i** `KLUCZ_SZYFROWANIA`; otwarty jest tylko w ciasteczku
//! przeglądarki. Same pliki serwera razem z `.env` nie wystarczą do odczytania kluczy API.

use aes_gcm::aead::{Aead, Payload};
use aes_gcm::{Aes256Gcm, KeyInit, Nonce};
use base64::Engine;
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use sha2::Sha256;

use crate::modele::{read_user, write_user};
use crate::{App, Config, Error, Result, users, util};

pub const COOKIE: &str = "opisfv_sejf";
const FILE: &str = "sejf.json";
const NONCE_BYTES: usize = 12;

pub type Klucz = [u8; 32];

#[derive(Serialize, Deserialize, Default)]
struct Plik {
    sol: String,
    /// base64(nonce ‖ szyfrogram klucza konta).
    koperta: String,
    /// Rozpoznaje klucz konta z ciasteczka (po zmianie sejfu stare przestaje pasować).
    odcisk: String,
    /// Rozpoznaje `KLUCZ_SZYFROWANIA`, żeby pomyłka w `.env` nie skasowała sejfów.
    serwer: String,
}

fn hmac(key: &[u8], label: &str, data: &[u8]) -> Klucz {
    let mut mac = <Hmac<Sha256> as Mac>::new_from_slice(key).expect("HMAC przyjmuje każdy klucz");
    mac.update(label.as_bytes());
    mac.update(data);
    mac.finalize().into_bytes().into()
}

fn mark(server: &Klucz, label: &str, data: &[u8]) -> String {
    STANDARD.encode(hmac(server, label, data))
}

fn wrapping_cipher(server: &Klucz, password: &str, salt: &[u8]) -> Result<Aes256Gcm> {
    let mut from_password = Klucz::default();
    users::hasher().hash_password_into(password.as_bytes(), salt, &mut from_password).map_err(Error::internal)?;
    Ok(Aes256Gcm::new(&hmac(server, "koperta", &from_password).into()))
}

fn unlock(server: &Klucz, email: &str, password: &str, file: &Plik) -> Option<Klucz> {
    let (salt, data) = (STANDARD.decode(&file.sol).ok()?, STANDARD.decode(&file.koperta).ok()?);
    let (nonce, data) = data.split_at_checked(NONCE_BYTES)?;
    let cipher = wrapping_cipher(server, password, &salt).ok()?;
    cipher.decrypt(Nonce::from_slice(nonce), Payload { msg: data, aad: email.as_bytes() }).ok()?.try_into().ok()
}

fn lock(app: &App, server: &Klucz, email: &str, password: &str, account_key: &Klucz) -> Result<()> {
    let (salt, nonce) = (util::random_bytes::<16>(), util::random_bytes::<NONCE_BYTES>());
    let data = wrapping_cipher(server, password, &salt)?
        .encrypt(Nonce::from_slice(&nonce), Payload { msg: account_key, aad: email.as_bytes() })
        .map_err(|_| Error::internal("zamykanie sejfu"))?;
    let file = Plik {
        sol: STANDARD.encode(salt),
        koperta: STANDARD.encode([&nonce[..], &data].concat()),
        odcisk: mark(server, "odcisk", account_key),
        serwer: mark(server, "serwer", b""),
    };
    write_user(app, email, FILE, &file)
}

/// Klucz konta po podaniu poprawnego hasła. Hasło nadane przez administratora nie otworzy starego sejfu:
/// powstaje nowy, a klucze API trzeba wpisać ponownie. `None` = brak lub inny `KLUCZ_SZYFROWANIA`.
pub fn otworz(app: &App, email: &str, password: &str) -> Result<Option<Klucz>> {
    let Some(server) = &app.config.encryption_key else { return Ok(None) };
    let email = &users::normalize_email(email);
    let _guard = app.files.lock().unwrap();
    let file: Plik = read_user(app, email, FILE)?;
    if !file.koperta.is_empty() {
        if file.serwer != mark(server, "serwer", b"") {
            crate::log!("sejf: {email} zamknięto innym KLUCZ_SZYFROWANIA — przywróć poprzedni w .env");
            return Ok(None);
        }
        if let Some(key) = unlock(server, email, password, &file) {
            return Ok(Some(key));
        }
        crate::log!("sejf: nowy dla {email} (hasło nadane przez administratora)");
    }
    let key = util::random_bytes::<32>();
    lock(app, server, email, password, &key)?;
    Ok(Some(key))
}

/// Zamknij ten sam klucz konta nowym hasłem.
pub fn przeloz(app: &App, email: &str, password: &str, account_key: &Klucz) -> Result<()> {
    let Some(server) = &app.config.encryption_key else { return Ok(()) };
    let _guard = app.files.lock().unwrap();
    lock(app, server, &users::normalize_email(email), password, account_key)
}

/// Szyfr kluczy API: potrzebne są naraz klucz konta z ciasteczka i `KLUCZ_SZYFROWANIA`.
pub fn szyfr(app: &App, email: &str, account_key: Option<&Klucz>) -> Result<Aes256Gcm> {
    let server = app.config.encryption_key.as_ref().ok_or_else(|| {
        Error::new(503, "Zapisywanie kluczy API jest wyłączone: administrator nie ustawił KLUCZ_SZYFROWANIA (64 znaki hex).")
    })?;
    let file: Plik = read_user(app, email, FILE)?;
    let key = account_key
        .filter(|k| file.odcisk == mark(server, "odcisk", *k))
        .ok_or_else(|| Error::user("Twoje klucze API są zamknięte. Wyloguj się i zaloguj ponownie hasłem."))?;
    Ok(Aes256Gcm::new(&hmac(server, "klucze-api", key).into()))
}

pub fn z_ciasteczka(cookie_header: &str) -> Option<Klucz> {
    let parts = cookie_header.split(';').filter_map(|p| p.trim().split_once('='));
    let value = parts.into_iter().find(|(name, _)| *name == COOKIE)?.1;
    URL_SAFE_NO_PAD.decode(value).ok()?.try_into().ok()
}

/// `None` kasuje ciasteczko (wylogowanie, logowanie bez hasła).
pub fn ciasteczko(config: &Config, account_key: Option<&Klucz>) -> String {
    let (value, age) = match account_key {
        Some(key) => (URL_SAFE_NO_PAD.encode(key), config.session_hours * 3600),
        None => (String::new(), 0),
    };
    format!("{COOKIE}={value}; path=/; Max-Age={age}; {}", crate::session::cookie_flags(config))
}

//! Własne modele AI użytkownika: `uzytkownicy/<e-mail>/modele.json`, klucze zaszyfrowane AES-256-GCM (`sejf.rs`).

use std::net::{Ipv4Addr, Ipv6Addr};

use aes_gcm::aead::{Aead, Payload};
use aes_gcm::Nonce;
use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::ai::Wlasny;
use crate::sejf::{self, Klucz};
use crate::{App, Error, Result, users, util};

const FILE: &str = "modele.json";
pub const LOKALNY: &str = "lokalny";
const MAX_MODELS: usize = 20;
const NONCE_BYTES: usize = 12;

/// `(id, nazwa, adres)`; dla `lokalny` adres to tylko przykład, prawdziwy podaje użytkownik.
const DOSTAWCY: [(&str, &str, &str); 7] = [
    ("gemini", "Google Gemini", "https://generativelanguage.googleapis.com/v1beta"),
    ("openai", "OpenAI", "https://api.openai.com/v1"),
    ("anthropic", "Anthropic", "https://api.anthropic.com/v1"),
    ("mistral", "Mistral", "https://api.mistral.ai/v1"),
    ("openrouter", "OpenRouter", "https://openrouter.ai/api/v1"),
    ("aimlapi", "AI/ML API", "https://api.aimlapi.com/v1"),
    (LOKALNY, "Model lokalny", "http://localhost:11434/v1"),
];

#[derive(Serialize, Deserialize, Default)]
struct Wpis {
    id: String,
    nazwa: String,
    dostawca: String,
    model: String,
    #[serde(default)]
    adres: String,
    #[serde(default)]
    ukrywaj: bool,
    /// base64(nonce ‖ szyfrogram); puste = brak klucza.
    #[serde(default)]
    klucz: String,
    /// Ostatnie 4 znaki klucza, żeby lista nie wymagała odszyfrowania.
    #[serde(default)]
    koncowka: String,
}

#[derive(Serialize, Deserialize, Default)]
#[serde(default)]
struct Zadania {
    opis: String,
    fv: String,
    wyciagi: String,
    /// Model lokalny, który wskazuje dane do ukrycia; puste = wbudowana lista słów.
    utajnianie: String,
}

#[derive(Serialize, Deserialize, Default)]
#[serde(default)]
struct Plik {
    modele: Vec<Wpis>,
    zadania: Zadania,
}

#[derive(Deserialize)]
pub struct ModelIn {
    pub nazwa: String,
    pub dostawca: String,
    pub model: String,
    #[serde(default)]
    pub adres: Option<String>,
    #[serde(default)]
    pub klucz: Option<String>,
    #[serde(default)]
    pub ukrywaj: Option<bool>,
}

#[derive(Deserialize)]
pub struct ZadaniaIn {
    #[serde(default)]
    pub opis: Option<String>,
    #[serde(default)]
    pub fv: Option<String>,
    #[serde(default)]
    pub wyciagi: Option<String>,
    #[serde(default)]
    pub utajnianie: Option<String>,
}

/// Który model obsługuje zadanie.
pub enum Wybor {
    Wspolny,
    Lokalny(String),
    Wlasny(Wlasny),
}

/// Plik JSON z katalogu użytkownika; uszkodzony to błąd, nie pusty (żeby go nie nadpisać).
pub(crate) fn read_user<T: DeserializeOwned + Default>(app: &App, user: &str, name: &str) -> Result<T> {
    match std::fs::read(app.profile(user)?.dir.join(name)) {
        Ok(data) => serde_json::from_slice(&data).map_err(|_| Error::internal(format!("uszkodzony plik {name} ({user})"))),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(T::default()),
        Err(e) => Err(e.into()),
    }
}

pub(crate) fn write_user(app: &App, user: &str, name: &str, data: &impl Serialize) -> Result<()> {
    util::write_atomic(&app.profile(user)?.dir.join(name), &util::pretty(data, b"  ")?)
}

/// Origin adresu modelu lokalnego (dla CSP) albo `None`, gdy adres jest niedozwolony.
/// Sam `url::Url` nie wystarcza: w nazwie hosta przepuszcza `;`, `,`, `'` i `*`.
pub fn origin(adres: &str) -> Option<String> {
    if adres.len() > 300 || adres.chars().any(|c| c.is_whitespace() || c.is_control() || ";,'\"*\\".contains(c)) {
        return None;
    }
    let url = url::Url::parse(adres).ok()?;
    if !url.username().is_empty() || url.password().is_some() || url.query().is_some() || url.fragment().is_some() {
        return None;
    }
    let local = match url.host()? {
        url::Host::Domain(d) => {
            if !d.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-') {
                return None;
            }
            d == "localhost"
        }
        url::Host::Ipv4(ip) => ip == Ipv4Addr::LOCALHOST,
        url::Host::Ipv6(ip) => ip == Ipv6Addr::LOCALHOST,
    };
    match url.scheme() {
        "https" => {}
        "http" if local => {}
        _ => return None,
    }
    Some(url.origin().ascii_serialization())
}

/// Szyfrogram jest związany z kontem i modelem: przeniesiony gdzie indziej się nie odszyfruje.
fn aad(user: &str, id: &str) -> Vec<u8> {
    format!("{}\n{id}", users::normalize_email(user)).into_bytes()
}

fn encrypt(app: &App, user: &str, sejf: Option<&Klucz>, id: &str, key: &str) -> Result<String> {
    let nonce = util::random_bytes::<NONCE_BYTES>();
    let data = sejf::szyfr(app, user, sejf)?
        .encrypt(Nonce::from_slice(&nonce), Payload { msg: key.as_bytes(), aad: &aad(user, id) })
        .map_err(|_| Error::internal("szyfrowanie klucza"))?;
    Ok(STANDARD.encode([&nonce[..], &data].concat()))
}

fn decrypt(app: &App, user: &str, sejf: Option<&Klucz>, entry: &Wpis) -> Result<String> {
    if entry.klucz.is_empty() {
        return Err(Error::user("Brak klucza API dla tego modelu. Wpisz go w ustawieniach."));
    }
    let cipher = sejf::szyfr(app, user, sejf)?;
    let plain = STANDARD.decode(&entry.klucz).ok().filter(|d| d.len() > NONCE_BYTES).and_then(|data| {
        let (nonce, data) = data.split_at(NONCE_BYTES);
        cipher.decrypt(Nonce::from_slice(nonce), Payload { msg: data, aad: &aad(user, &entry.id) }).ok()
    });
    plain
        .and_then(|p| String::from_utf8(p).ok())
        .ok_or_else(|| Error::user("Nie można odczytać zapisanego klucza API. Wpisz klucz ponownie w ustawieniach."))
}

fn public(m: &Wpis) -> Value {
    let klucz = if m.klucz.is_empty() { String::new() } else { format!("…{}", m.koncowka) };
    json!({"id": m.id, "nazwa": m.nazwa, "dostawca": m.dostawca, "model": m.model, "adres": m.adres,
           "ukrywaj": m.ukrywaj, "lokalny": m.dostawca == LOKALNY, "klucz": klucz})
}

fn not_found() -> Error {
    Error::new(404, "Nie ma takiego modelu.")
}

/// Przepisz dane z żądania do wpisu (nowego albo istniejącego).
fn apply(app: &App, user: &str, sejf: Option<&Klucz>, entry: &mut Wpis, input: &ModelIn) -> Result<()> {
    let (nazwa, model, dostawca) = (input.nazwa.trim(), input.model.trim(), input.dostawca.as_str());
    if !DOSTAWCY.iter().any(|d| d.0 == dostawca) {
        return Err(Error::user("Nieznany dostawca."));
    }
    if nazwa.is_empty() || nazwa.chars().count() > 100 {
        return Err(Error::user("Podaj nazwę modelu (maks. 100 znaków)."));
    }
    // Model Gemini trafia do adresu, więc bez ukośników.
    let extra = if dostawca == "gemini" { "._-" } else { "._-:/@" };
    if model.is_empty() || model.len() > 200 || !model.chars().all(|c| c.is_ascii_alphanumeric() || extra.contains(c)) {
        return Err(Error::user("Niepoprawny identyfikator modelu."));
    }
    let key = input.klucz.as_deref().map(str::trim).filter(|k| !k.is_empty());
    if let Some(key) = key {
        if !(8..=500).contains(&key.len()) || !key.bytes().all(|b| b.is_ascii_graphic()) {
            return Err(Error::user("Klucz API wygląda na niepoprawny (8–500 znaków, bez spacji)."));
        }
    }
    let adres = if dostawca == LOKALNY {
        if key.is_some() {
            return Err(Error::user("Klucz modelu lokalnego nie jest przechowywany na serwerze."));
        }
        let adres = input.adres.as_deref().unwrap_or(&entry.adres).trim().to_string();
        if origin(&adres).is_none() {
            return Err(Error::user("Adres modelu lokalnego: https://… albo http://localhost, 127.0.0.1 lub [::1]."));
        }
        adres
    } else {
        String::new()
    };
    // Klucz starego dostawcy nie może trafić do innego.
    if entry.dostawca != dostawca {
        (entry.klucz, entry.koncowka) = Default::default();
    }
    if let Some(key) = key {
        entry.klucz = encrypt(app, user, sejf, &entry.id, key)?;
        entry.koncowka = key[key.len() - 4..].to_string();
    }
    (entry.nazwa, entry.model, entry.dostawca, entry.adres) = (nazwa.into(), model.into(), dostawca.into(), adres);
    entry.ukrywaj = input.ukrywaj.unwrap_or(entry.ukrywaj);
    Ok(())
}

pub fn list(app: &App, user: &str) -> Result<Value> {
    let file: Plik = read_user(app, user, FILE)?;
    Ok(json!({
        "dostawcy": DOSTAWCY.iter().map(|(id, nazwa, adres)| json!({"id": id, "nazwa": nazwa, "adres": adres})).collect::<Vec<_>>(),
        "modele": file.modele.iter().map(public).collect::<Vec<_>>(),
        "zadania": file.zadania,
    }))
}

/// `id` = `None` dodaje nowy model.
pub fn save(app: &App, user: &str, sejf: Option<&Klucz>, id: Option<&str>, input: &ModelIn) -> Result<Value> {
    let _guard = app.files.lock().unwrap();
    let mut file: Plik = read_user(app, user, FILE)?;
    let index = match id {
        Some(id) => file.modele.iter().position(|m| m.id == id).ok_or_else(not_found)?,
        None => {
            if file.modele.len() >= MAX_MODELS {
                return Err(Error::user("Za dużo modeli (maks. 20)."));
            }
            file.modele.push(Wpis { id: util::token_hex::<8>(), ..Default::default() });
            file.modele.len() - 1
        }
    };
    apply(app, user, sejf, &mut file.modele[index], input)?;
    // Utajniacz dostaje surowe dane, więc po zmianie na chmurę przestaje nim być.
    if file.modele[index].dostawca != LOKALNY && file.zadania.utajnianie == file.modele[index].id {
        file.zadania.utajnianie.clear();
    }
    write_user(app, user, FILE, &file)?;
    Ok(public(&file.modele[index]))
}

pub fn remove(app: &App, user: &str, id: &str) -> Result<()> {
    let _guard = app.files.lock().unwrap();
    let mut file: Plik = read_user(app, user, FILE)?;
    let before = file.modele.len();
    file.modele.retain(|m| m.id != id);
    if file.modele.len() == before {
        return Err(not_found());
    }
    let z = &mut file.zadania;
    for task in [&mut z.opis, &mut z.fv, &mut z.wyciagi, &mut z.utajnianie] {
        if task == id {
            task.clear();
        }
    }
    write_user(app, user, FILE, &file)
}

pub fn set_tasks(app: &App, user: &str, input: ZadaniaIn) -> Result<Value> {
    let _guard = app.files.lock().unwrap();
    let mut file: Plik = read_user(app, user, FILE)?;
    if let Some(id) = input.utajnianie.as_deref().filter(|id| !id.is_empty()) {
        if file.modele.iter().find(|m| m.id == id).ok_or_else(not_found)?.dostawca != LOKALNY {
            return Err(Error::user("Utajnianiem może się zająć tylko model lokalny."));
        }
    }
    let z = &mut file.zadania;
    for (task, value) in [(&mut z.utajnianie, input.utajnianie), (&mut z.opis, input.opis), (&mut z.fv, input.fv), (&mut z.wyciagi, input.wyciagi)] {
        let Some(value) = value else { continue };
        if !value.is_empty() && !file.modele.iter().any(|m| m.id == value) {
            return Err(not_found());
        }
        *task = value;
    }
    write_user(app, user, FILE, &file)?;
    Ok(serde_json::to_value(&file.zadania)?)
}

/// Błąd klucza zostaje w `Wlasny` i wychodzi dopiero przy wywołaniu — bez cichego przejścia na wspólny klucz.
fn own(app: &App, user: &str, sejf: Option<&Klucz>, entry: &Wpis) -> Wlasny {
    Wlasny { dostawca: entry.dostawca.clone(), model: entry.model.clone(), klucz: decrypt(app, user, sejf, entry) }
}

fn choose(app: &App, user: &str, sejf: Option<&Klucz>, task: impl Fn(&Zadania) -> &String) -> Result<Wybor> {
    let file: Plik = read_user(app, user, FILE)?;
    let id = task(&file.zadania);
    Ok(match file.modele.iter().find(|m| m.id == *id) {
        None => Wybor::Wspolny,
        Some(m) if m.dostawca == LOKALNY => Wybor::Lokalny(m.model.clone()),
        Some(m) => Wybor::Wlasny(own(app, user, sejf, m)),
    })
}

/// Model do zadań na fakturze; `None` = wspólny klucz. Lokalnego serwer nie woła (`Wlasny::lokalny`).
pub fn for_invoices(app: &App, user: &str, sejf: Option<&Klucz>) -> Result<Option<Wlasny>> {
    Ok(match choose(app, user, sejf, |z| &z.fv)? {
        Wybor::Wlasny(w) => Some(w),
        Wybor::Lokalny(model) => Some(Wlasny { dostawca: LOKALNY.into(), model, klucz: Ok(String::new()) }),
        Wybor::Wspolny => None,
    })
}

pub fn for_descriptions(app: &App, user: &str, sejf: Option<&Klucz>) -> Result<Wybor> {
    choose(app, user, sejf, |z| &z.opis)
}

/// Własny model w chmurze po id (dla `/api/ai/przekaz`).
pub fn cloud(app: &App, user: &str, sejf: Option<&Klucz>, id: &str) -> Result<Wlasny> {
    let file: Plik = read_user(app, user, FILE)?;
    let entry = file.modele.iter().find(|m| m.id == id).ok_or_else(not_found)?;
    if entry.dostawca == LOKALNY {
        return Err(Error::user("Model lokalny wywołuje przeglądarka, nie serwer."));
    }
    Ok(own(app, user, sejf, entry))
}

/// Originy modeli lokalnych użytkownika dla `connect-src`.
pub fn local_origins(app: &App, user: &str) -> Result<Vec<String>> {
    let file: Plik = read_user(app, user, FILE)?;
    let mut out: Vec<String> = Vec::new();
    for o in file.modele.iter().filter(|m| m.dostawca == LOKALNY).filter_map(|m| origin(&m.adres)) {
        if !out.contains(&o) {
            out.push(o);
        }
    }
    Ok(out)
}

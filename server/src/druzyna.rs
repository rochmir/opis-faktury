//! Ustawienia drużyny: składki wg roku (grosze) i słowa do ukrywania przed AI.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::modele::{read_user, write_user};
use crate::{App, Error, Result};

const FILE: &str = "druzyna.json";
const MAX_YEARS: usize = 20;
const MAX_AMOUNT: i64 = 1_000_000_00;
const MAX_WORDS: usize = 500;
const MAX_WORD_CHARS: usize = 60;

#[derive(Serialize, Deserialize)]
pub struct Skladka {
    wplata: i64,
    skladka: i64,
}

#[derive(Serialize, Deserialize, Default)]
#[serde(default)]
struct Druzyna {
    skladki: BTreeMap<String, Skladka>,
    slowa: Vec<String>,
}

/// Pominięte pole zostaje bez zmian.
#[derive(Deserialize)]
pub struct DruzynaIn {
    #[serde(default)]
    skladki: Option<BTreeMap<String, Skladka>>,
    #[serde(default)]
    slowa: Option<Vec<String>>,
}

pub fn get(app: &App, user: &str) -> Result<Value> {
    Ok(serde_json::to_value(read_user::<Druzyna>(app, user, FILE)?)?)
}

pub fn put(app: &App, user: &str, input: DruzynaIn) -> Result<Value> {
    if let Some(skladki) = &input.skladki {
        if skladki.len() > MAX_YEARS || skladki.keys().any(|y| y.len() != 4 || !y.bytes().all(|b| b.is_ascii_digit())) {
            return Err(Error::user("Składki: rok to 4 cyfry, najwyżej 20 lat."));
        }
        let ok = |s: &Skladka| (0..=MAX_AMOUNT).contains(&s.wplata) && (0..=s.wplata).contains(&s.skladka);
        if !skladki.values().all(ok) {
            return Err(Error::user("Składki: kwoty od 0 do 1 000 000 zł, składka nie większa niż wpłata."));
        }
    }
    let slowa = input.slowa.map(|words| {
        words.iter().map(|w| w.trim().to_string()).filter(|w| !w.is_empty()).collect::<Vec<_>>()
    });
    if slowa.as_ref().is_some_and(|s| s.len() > MAX_WORDS || s.iter().any(|w| w.chars().count() > MAX_WORD_CHARS)) {
        return Err(Error::user("Słowa widoczne dla AI: najwyżej 500, każde do 60 znaków."));
    }
    let _guard = app.files.lock().unwrap();
    let mut data: Druzyna = read_user(app, user, FILE)?;
    data.skladki = input.skladki.unwrap_or(data.skladki);
    data.slowa = slowa.unwrap_or(data.slowa);
    write_user(app, user, FILE, &data)?;
    Ok(serde_json::to_value(data)?)
}

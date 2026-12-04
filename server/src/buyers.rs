//! Nabywcy w `DATA_DIR/nabywcy.json` (wspólni; edytuje admin). Porównywanie z dokumentem
//! robi przeglądarka (`opis-core`).

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use opis_core::buyers::{nip_valid, normalize_nip};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::{Error, Result, util};

const MAX_BUYERS: usize = 200;

#[derive(Serialize, Deserialize, Default, Clone, Debug)]
#[serde(default)]
pub struct BuyerData {
    pub name: String,
    pub city: String,
    pub postal_code: String,
    pub street: String,
    pub nip: String,
}

fn clean(data: &BuyerData) -> Result<BuyerData> {
    let field = |value: &str, label: &str, max: usize| {
        let value = util::squash_spaces(value);
        if value.is_empty() {
            return Err(Error::user(format!("Pole „{label}” jest wymagane.")));
        }
        if value.chars().count() > max {
            return Err(Error::user(format!("Pole „{label}” jest za długie (maks. {max} znaków).")));
        }
        Ok(value)
    };
    let mut out = BuyerData {
        name: field(&data.name, "nazwa", 200)?,
        city: field(&data.city, "miasto", 100)?,
        postal_code: field(&data.postal_code, "kod pocztowy", 6)?,
        street: field(&data.street, "ulica i numer", 150)?,
        nip: field(&data.nip, "NIP", 20)?,
    };
    out.nip = normalize_nip(&out.nip);
    if !nip_valid(&out.nip) {
        return Err(Error::user("Niepoprawny NIP: musi mieć 10 cyfr i poprawną sumę kontrolną."));
    }
    let code = out.postal_code.as_bytes();
    let code_ok = code.len() == 6 && code.iter().enumerate().all(|(i, b)| if i == 2 { *b == b'-' } else { b.is_ascii_digit() });
    if !code_ok {
        return Err(Error::user("Kod pocztowy musi mieć postać 00-000."));
    }
    if !out.street.chars().any(|c| c.is_numeric()) {
        return Err(Error::user("Podaj ulicę razem z numerem domu, np. „ul. Przykładowa 1/2”."));
    }
    Ok(out)
}

pub struct Buyers {
    path: PathBuf,
    lock: Mutex<()>,
}

fn record(id: &str, data: &BuyerData) -> Value {
    json!({"id": id, "name": data.name, "city": data.city, "postal_code": data.postal_code,
           "street": data.street, "nip": data.nip})
}

fn check_unique_nip(items: &[Value], nip: &str, own_id: &str) -> Result<()> {
    if items.iter().any(|b| b["nip"] == nip && b["id"] != own_id) {
        return Err(Error::user("Nabywca z takim NIP już istnieje."));
    }
    Ok(())
}

impl Buyers {
    pub fn new(data_dir: &Path) -> Buyers {
        Buyers { path: data_dir.join("nabywcy.json"), lock: Mutex::new(()) }
    }

    fn load(&self) -> Vec<Value> {
        let file = util::read_json(&self.path).unwrap_or(Value::Null);
        let items = file["buyers"].as_array().cloned().unwrap_or_default();
        items.into_iter().filter(|b| b["id"].as_str().is_some_and(|id| !id.is_empty())).collect()
    }

    fn save(&self, items: &[Value]) -> Result<()> {
        util::write_atomic(&self.path, &util::pretty(&json!({"buyers": items}), b"  ")?)
    }

    pub fn list(&self) -> Vec<Value> {
        let _guard = self.lock.lock().unwrap();
        self.load()
    }

    pub fn get(&self, id: &str) -> Option<Value> {
        self.list().into_iter().find(|b| b["id"] == id)
    }

    pub fn add(&self, data: &BuyerData) -> Result<Value> {
        let data = clean(data)?;
        let _guard = self.lock.lock().unwrap();
        let mut items = self.load();
        if items.len() >= MAX_BUYERS {
            return Err(Error::user(format!("Za dużo nabywców (maks. {MAX_BUYERS}).")));
        }
        check_unique_nip(&items, &data.nip, "")?;
        let buyer = record(&util::token_hex::<4>(), &data);
        items.push(buyer.clone());
        self.save(&items)?;
        Ok(buyer)
    }

    pub fn update(&self, id: &str, data: &BuyerData) -> Result<Option<Value>> {
        let data = clean(data)?;
        let _guard = self.lock.lock().unwrap();
        let mut items = self.load();
        let Some(i) = items.iter().position(|b| b["id"] == id) else { return Ok(None) };
        check_unique_nip(&items, &data.nip, id)?;
        items[i] = record(id, &data);
        self.save(&items)?;
        Ok(Some(items[i].clone()))
    }

    pub fn remove(&self, id: &str) -> Result<bool> {
        let _guard = self.lock.lock().unwrap();
        let mut items = self.load();
        let before = items.len();
        items.retain(|b| b["id"] != id);
        if items.len() == before {
            return Ok(false);
        }
        self.save(&items)?;
        Ok(true)
    }
}

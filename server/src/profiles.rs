//! Dane każdego użytkownika w `DATA_DIR/uzytkownicy/<e-mail>/`: `ustawienia.json`, `baza.csv`,
//! `historia.json`, `zbior/`.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use indexmap::IndexMap;
use serde_json::{Map, Value, json};

use crate::{Error, Result, util};

pub const HISTORY_LIMIT: usize = 500;
const MAX_RECENT_UNITS: usize = 5;
const MIN_SEARCH_LEN: usize = 3;

pub type Settings = Map<String, Value>;

fn default_config() -> Settings {
    let Value::Object(map) = json!({
        "unit": "DLA HARCERZY Z V ŚDH \"PATRIA\" IM. POWSTAŃCZEJ POCZTY POLOWEJ",
        "recent_units": [],
        "arkusz": "",
        "last_update": "Nigdy",
        "refundacja": "Nie dotyczy",
        "forma_zwrotu": "nie dotyczy",
        "forma_korekty": "nie dotyczy",
        "kwota_15": "nie dotyczy",
        "zaksiegowano": "0,00",
        "zawyżona": "nie dotyczy",
        "poz_bank": "nie dotyczy",
        "theme": "light",
        "delete_source_pdf": false,
        "category_descriptions": {},
    }) else {
        unreachable!()
    };
    map
}

/// Bez duplikatów (wielkość liter i białe znaki na brzegach), kolejność zachowana.
fn dedup_units<'a>(units: impl Iterator<Item = &'a str>) -> Vec<String> {
    let mut seen = HashSet::new();
    units
        .map(str::trim)
        .filter(|u| !u.is_empty() && seen.insert(u.to_lowercase()))
        .take(MAX_RECENT_UNITS)
        .map(str::to_string)
        .collect()
}

pub fn recent_units(config: &Settings) -> Vec<String> {
    let list = config.get("recent_units").and_then(Value::as_array);
    dedup_units(list.into_iter().flatten().filter_map(Value::as_str))
}

pub fn push_recent_unit(config: &mut Settings, unit: &str) {
    let old = recent_units(config);
    let units = dedup_units(std::iter::once(unit).chain(old.iter().map(String::as_str)));
    config.insert("recent_units".into(), json!(units));
}

/// Mapowanie numer faktury → link (CSV z arkusza Google).
#[derive(Default)]
pub struct InvoiceDb {
    pub entries: IndexMap<String, String>,
}

impl InvoiceDb {
    pub fn parse(data: &[u8]) -> std::result::Result<InvoiceDb, String> {
        let text = std::str::from_utf8(data).map_err(|e| e.to_string())?;
        let text = text.strip_prefix('\u{feff}').unwrap_or(text);
        let mut reader = csv::ReaderBuilder::new().flexible(true).from_reader(text.as_bytes());
        let headers = reader.headers().map_err(|e| e.to_string())?.clone();
        let column = |name: &str| headers.iter().enumerate().filter(|(_, h)| *h == name).last().map(|(i, _)| i);
        let (Some(number), Some(link)) = (column("Numer faktury"), column("Link do pliku")) else {
            return Err("CSV nie ma kolumn 'Numer faktury' i 'Link do pliku'.".into());
        };
        let mut entries = IndexMap::new();
        for row in reader.records() {
            let row = row.map_err(|e| e.to_string())?;
            let nr = row.get(number).unwrap_or("").trim();
            let url = row.get(link).unwrap_or("").trim();
            if !nr.is_empty() && !url.is_empty() {
                entries.insert(nr.to_string(), url.to_string());
            }
        }
        Ok(InvoiceDb { entries })
    }

    fn load(path: &Path) -> InvoiceDb {
        let Ok(data) = std::fs::read(path) else { return InvoiceDb::default() };
        InvoiceDb::parse(&data).unwrap_or_else(|e| {
            crate::log!("Błąd ładowania bazy CSV: {e}");
            InvoiceDb::default()
        })
    }

    pub fn search(&self, text: &str, limit: usize) -> Vec<(&str, &str)> {
        let text = text.trim().to_lowercase();
        if text.chars().count() < MIN_SEARCH_LEN {
            return Vec::new();
        }
        self.entries
            .iter()
            .filter(|(nr, _)| nr.to_lowercase().contains(&text))
            .take(limit)
            .map(|(nr, link)| (nr.as_str(), link.as_str()))
            .collect()
    }
}

pub struct State {
    pub config: Settings,
    pub db: InvoiceDb,
}

pub struct Profile {
    pub dir: PathBuf,
    pub state: Mutex<State>,
    history_lock: Mutex<()>,
}

pub fn save_config(dir: &Path, config: &mut Settings) -> Result<()> {
    let units = recent_units(config);
    config.insert("recent_units".into(), json!(units));
    util::write_atomic(&dir.join("ustawienia.json"), &util::pretty(config, b"    ")?)
}

fn read_list(path: &Path) -> Vec<Value> {
    match util::read_json(path) {
        Some(Value::Array(list)) => list,
        _ => Vec::new(),
    }
}

impl Profile {
    fn load(dir: PathBuf, unit: &str) -> Result<Profile> {
        std::fs::create_dir_all(&dir)?;
        let path = dir.join("ustawienia.json");
        let mut config = default_config();
        if path.exists() {
            if let Some(Value::Object(stored)) = util::read_json(&path) {
                config.extend(stored);
            }
        } else if !unit.is_empty() {
            // Nowe konto: jednostka z rejestracji zamiast domyślnej.
            config.insert("unit".into(), json!(unit));
            config.insert("recent_units".into(), json!([unit]));
        }
        let units = recent_units(&config);
        config.insert("recent_units".into(), json!(units));
        let db = InvoiceDb::load(&dir.join("baza.csv"));
        Ok(Profile { dir, state: Mutex::new(State { config, db }), history_lock: Mutex::new(()) })
    }

    /// Najnowsze na początku.
    pub fn history(&self) -> Vec<Value> {
        let _guard = self.history_lock.lock().unwrap();
        read_list(&self.dir.join("historia.json"))
    }

    fn write_history(&self, change: impl FnOnce(&mut Vec<Value>)) -> Result<()> {
        let _guard = self.history_lock.lock().unwrap();
        let path = self.dir.join("historia.json");
        let mut items = read_list(&path);
        change(&mut items);
        util::write_atomic(&path, &util::pretty(&items, b"  ")?)
    }

    pub fn add_history(&self, doc: &Value, with_invoice: bool, filename: &str) -> Result<()> {
        let total: f64 = doc["categories"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|c| opis_core::to_float(c["kwota"].as_str().unwrap_or("")).unwrap_or(0.0))
            .sum();
        let entry = json!({
            "id": util::token_hex::<6>(),
            "at": util::now("%Y-%m-%d %H:%M:%S"),
            "invoice_number": doc["invoice_number"],
            "unit": doc["unit"],
            "total": round2(total),
            "with_invoice": with_invoice,
            "filename": filename,
            "doc": doc,
        });
        self.write_history(|items| {
            items.insert(0, entry);
            items.truncate(HISTORY_LIMIT);
        })
    }

    pub fn delete_history(&self, entry_id: Option<&str>) -> Result<()> {
        self.write_history(|items| match entry_id {
            None => items.clear(),
            Some(id) => items.retain(|e| e["id"] != id),
        })
    }

    pub fn stats(&self, label: impl Fn(&str) -> String) -> Value {
        let descriptions = self.state.lock().unwrap().config.get("category_descriptions").cloned().unwrap_or(json!({}));
        compute_stats(self.history(), label, Some(&descriptions), false)
    }
}

fn round2(v: f64) -> f64 {
    (v * 100.0).round() / 100.0 + 0.0 // + 0.0: pusta suma to -0.0
}

#[derive(Default)]
struct Group {
    count: u64,
    sum: f64,
    last: String,
}

fn group(items: &[Value], key: impl Fn(&Value) -> String, label: &str) -> Vec<Value> {
    let mut groups: IndexMap<String, Group> = IndexMap::new();
    for e in items {
        let k = Some(key(e)).filter(|k| !k.is_empty()).unwrap_or_else(|| "—".into());
        let g = groups.entry(k).or_default();
        g.count += 1;
        g.sum += e["total"].as_f64().unwrap_or(0.0);
        let at = e["at"].as_str().unwrap_or("");
        if at > g.last.as_str() {
            g.last = at.into();
        }
    }
    let mut out: Vec<(f64, Value)> = groups
        .into_iter()
        .map(|(k, g)| {
            let mut m = Map::new();
            m.insert(label.into(), json!(k));
            m.insert("count".into(), json!(g.count));
            m.insert("sum".into(), json!(round2(g.sum)));
            m.insert("last".into(), json!(g.last));
            (g.sum, Value::Object(m))
        })
        .collect();
    out.sort_by(|a, b| b.0.total_cmp(&a.0));
    out.into_iter().map(|(_, v)| v).collect()
}

/// Statystyki z wpisów historii (osobistej albo globalnej).
pub fn compute_stats(
    mut items: Vec<Value>,
    label: impl Fn(&str) -> String,
    descriptions: Option<&Value>,
    by_user: bool,
) -> Value {
    let s = |v: &Value, k: &str| v[k].as_str().unwrap_or("").to_string();
    items.sort_by(|a, b| s(b, "at").cmp(&s(a, "at")));
    let mut by_cat: IndexMap<String, (u64, f64)> = IndexMap::new();
    let mut counts: IndexMap<(String, String), i64> = IndexMap::new();
    for e in &items {
        for c in e["doc"]["categories"].as_array().into_iter().flatten() {
            let key = s(c, "key");
            let bucket = by_cat.entry(key.clone()).or_default();
            bucket.0 += 1;
            bucket.1 += opis_core::to_float(&s(c, "kwota")).unwrap_or(0.0);
            let text = s(c, "cel").trim().to_string();
            if !text.is_empty() && descriptions.is_none() {
                *counts.entry((key, text)).or_default() += 1;
            }
        }
    }
    if let Some(d) = descriptions {
        // Osobiste: słownik podpowiedzi (liczy też użycia sprzed historii).
        for (cat, texts) in d.as_object().into_iter().flatten() {
            for (text, n) in texts.as_object().into_iter().flatten() {
                counts.insert((cat.clone(), text.clone()), n.as_i64().unwrap_or(0));
            }
        }
    }
    let mut top: Vec<(i64, String, String)> = counts.into_iter().map(|((c, t), n)| (n, c, t)).collect();
    top.sort_by(|a, b| b.cmp(a));
    let mut categories: Vec<(String, (u64, f64))> = by_cat.into_iter().collect();
    categories.sort_by(|a, b| round2(b.1.1).total_cmp(&round2(a.1.1)));
    let mut months = group(&items, |e| s(e, "at").chars().take(7).collect(), "month");
    months.sort_by(|a, b| s(b, "month").cmp(&s(a, "month")));
    months.truncate(12);
    let total: f64 = items.iter().map(|e| e["total"].as_f64().unwrap_or(0.0)).sum();
    let mut result = json!({
        "count": items.len(),
        "sum": round2(total),
        "with_invoice": items.iter().filter(|e| e["with_invoice"] == true).count(),
        "first": items.last().map(|e| e["at"].clone()),
        "last": items.first().map(|e| e["at"].clone()),
        "by_category": categories.into_iter().map(|(key, (count, sum))| json!({
            "key": key, "label": label(&key), "count": count, "sum": round2(sum)})).collect::<Vec<_>>(),
        "by_month": months,
        "by_unit": group(&items, |e| s(e, "unit").trim().to_string(), "unit"),
        "top_descriptions": top.into_iter().take(10).map(|(n, cat, text)| json!({
            "category": label(&cat), "text": text, "count": n})).collect::<Vec<_>>(),
    });
    if by_user {
        result["by_user"] = json!(group(&items, |e| s(e, "user"), "user"));
        result["users"] = json!(items.iter().map(|e| s(e, "user")).collect::<HashSet<_>>().len());
    }
    result
}

pub struct Profiles {
    root: PathBuf,
    cache: Mutex<HashMap<String, Arc<Profile>>>,
}

impl Profiles {
    pub fn new(data_dir: &Path) -> Profiles {
        Profiles { root: data_dir.join("uzytkownicy"), cache: Mutex::default() }
    }

    pub fn user_dir(&self, email: &str) -> PathBuf {
        self.root.join(util::safe_name(&email.trim().to_lowercase(), 120))
    }

    pub fn get(&self, email: &str, unit: &str) -> Result<Arc<Profile>> {
        let key = email.trim().to_lowercase();
        let mut cache = self.cache.lock().map_err(Error::internal)?;
        if let Some(p) = cache.get(&key) {
            return Ok(p.clone());
        }
        let profile = Arc::new(Profile::load(self.user_dir(&key), unit)?);
        cache.insert(key, profile.clone());
        Ok(profile)
    }

    /// Historia dowolnego użytkownika — bez tworzenia folderu.
    pub fn history_of(&self, email: &str) -> Vec<Value> {
        let key = email.trim().to_lowercase();
        let cached = self.cache.lock().unwrap().get(&key).cloned();
        match cached {
            Some(p) => p.history(),
            None => read_list(&self.user_dir(&key).join("historia.json")),
        }
    }

    /// Usuń wszystkie dane użytkownika (ustawienia, bazę, historię, zbiór).
    pub fn remove(&self, email: &str) {
        let key = email.trim().to_lowercase();
        self.cache.lock().unwrap().remove(&key);
        let _ = std::fs::remove_dir_all(self.user_dir(&key));
    }
}

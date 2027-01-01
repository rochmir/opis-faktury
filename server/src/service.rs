//! Kategorie, ustawienia, formularz, arkusz Google i dane do szablonu opisu.

use chrono::NaiveDate;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::profiles::{self, Profile};
use crate::{App, Error, Result, util};

/// (etykieta, klucz, tekst na opisie)
pub const CATEGORIES: [(&str, &str, &str); 12] = [
    ("Wyposażenie", "WYP", "WYPOSAŻENIE ZAKUPIONO W CELU: "),
    ("Materiały", "MAT", "MATERIAŁY ZAKUPIONO I ZUŻYTO W CELU: "),
    ("Wyżywienie", "ZYW", "WYŻYWIENIE ZAKUPIONO I ZUŻYTO W CELU: "),
    ("Usługi", "USL", "USŁUGI ZAKUPIONO I ZUŻYTO W CELU: "),
    ("Transport", "TRANS", "TRANSPORT ZAKUPIONO I ZUŻYTO W CELU: "),
    ("Czynsz, energia", "CZY", "CZYNSZ / ENERGIA W CELU: "),
    ("Ubezpieczenia", "UBE", "UBEZPIECZENIA W CELU: "),
    ("Wynagrodzenia", "WYN", "WYNAGRODZENIA W CELU: "),
    ("Składki", "SKL", "SKŁADKI W CELU: "),
    ("Delegacje", "DEL", "DELEGACJE W CELU: "),
    ("Inne", "INNE", "INNE W CELU: "),
    ("Kaucja", "KAC", "KAUCJA:"),
];
pub const FORMA_ZWROTU: [&str; 4] = ["gotówką", "prywatną kartą", "przelewem priv", "nie dotyczy"];
pub const FORMA_KOREKTY: [&str; 4] = ["gotówką", "kartą", "przelewem", "nie dotyczy"];
/// Pola edytowalne w ustawieniach; inne klucze w starych plikach są ignorowane.
pub const SETTINGS_KEYS: [&str; 10] = [
    "unit", "arkusz", "refundacja", "forma_zwrotu", "forma_korekty", "kwota_15", "zaksiegowano", "zawyżona",
    "poz_bank", "buyer_id",
];
pub const MAX_INVOICE_BYTES: usize = 25 * 1024 * 1024;
pub const MAX_CSV_BYTES: usize = 5 * 1024 * 1024;

fn category(key: &str) -> Option<&'static (&'static str, &'static str, &'static str)> {
    CATEGORIES.iter().find(|c| c.1 == key)
}

pub fn is_category(key: &str) -> bool {
    category(key).is_some()
}

pub fn category_label(key: &str) -> String {
    category(key).map_or(key, |c| c.0).to_string()
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct CategoryIn {
    pub key: String,
    #[serde(default)]
    pub cel: String,
    #[serde(default)]
    pub kwota: String,
}

fn nie_dotyczy() -> String {
    "nie dotyczy".into()
}
fn refundacja_default() -> String {
    "Nie dotyczy".into()
}

/// Dane formularza — w tym kształcie trafiają do historii i zbioru danych.
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct DocumentIn {
    pub unit: String,
    #[serde(default)]
    pub invoice_number: String,
    #[serde(default)]
    pub categories: Vec<CategoryIn>,
    #[serde(default)]
    pub uwagi: String,
    #[serde(default = "refundacja_default")]
    pub refundacja: String,
    #[serde(default = "nie_dotyczy")]
    pub forma_zwrotu: String,
    #[serde(default)]
    pub data_wplywu: Option<NaiveDate>,
    #[serde(default = "nie_dotyczy")]
    pub forma_korekty: String,
    #[serde(default = "nie_dotyczy")]
    pub kwota_15: String,
    #[serde(default)]
    pub zaksiegowano: String,
    #[serde(default = "nie_dotyczy")]
    pub zawyzona: String,
    #[serde(default = "nie_dotyczy")]
    pub poz_bank: String,
    /// Powiązanie z wpisem ZiHeR: tylko historia (nie PDF i nie zbiór danych).
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub lp: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub ziher_ksiazka: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub ziher_wpis: String,
}

/// Czy pole opcjonalne ma wartość inną niż pusta / „nie dotyczy”.
fn is_set(value: &str) -> bool {
    let v = value.trim();
    !v.is_empty() && v.to_lowercase() != "nie dotyczy"
}

fn format_amount(v: f64) -> String {
    format!("{:.2}", v + 0.0).replace('.', ",") // + 0.0: pusta suma to -0.0
}

/// Walidacja i normalizacja jak w `service.py` + `latexgen.py`: wynik to dane dla szablonu.
pub fn context(doc: &DocumentIn, today: NaiveDate) -> Result<Value> {
    let unit = doc.unit.trim();
    if unit.is_empty() {
        return Err(Error::user("Podaj dane odbiorcy."));
    }
    let mut rows = Vec::new();
    let mut kwoty = Vec::new();
    for cat in &doc.categories {
        let (_, _, text) = category(&cat.key).ok_or_else(|| Error::user(format!("Nieznana kategoria: {}", cat.key)))?;
        let kwota = opis_core::to_amount(&cat.kwota);
        rows.push(json!({"static_text": text, "cel": cat.cel.trim(), "kwota": kwota}));
        kwoty.push(kwota);
    }

    let refund = doc.refundacja.trim();
    let forma_zwrotu =
        if is_set(refund) { doc.forma_zwrotu.as_str() } else { "nie dotyczy" };
    if !FORMA_ZWROTU.contains(&forma_zwrotu) {
        return Err(Error::user("Niepoprawna forma zapłaty."));
    }
    if !FORMA_KOREKTY.contains(&doc.forma_korekty.as_str()) {
        return Err(Error::user("Niepoprawna forma korekty."));
    }

    // Domyślnie suma zaznaczonych kategorii (z kwot już znormalizowanych, jak w Pythonie).
    let total: f64 = kwoty.iter().filter_map(|k| k.replace(',', ".").trim().parse::<f64>().ok()).sum();
    let total_txt = format_amount(total);
    let zaksiegowano = match doc.zaksiegowano.trim() {
        "" => opis_core::eval_amount(&total_txt),
        v => opis_core::eval_amount(v),
    };
    let kwota_15 = opis_core::eval_amount(&doc.kwota_15);
    let zawyzona = opis_core::eval_amount(&doc.zawyzona);
    let date = doc.data_wplywu.unwrap_or(today);

    let mut blocks: Vec<&str> = Vec::new();
    if is_set(forma_zwrotu) {
        // Zwrot gotówką dotyczy tylko zakupu z prywatnych środków.
        blocks.extend(["FORMA_ZWROTU", "ZWROT_GOTOWKA"]);
    }
    if doc.data_wplywu.is_some_and(|d| d != today) {
        blocks.push("DATA_WPLYWU");
    }
    if is_set(&doc.forma_korekty) {
        blocks.push("FORMA_KOREKTY");
    }
    if is_set(&kwota_15) {
        blocks.push("KWOTA_15");
    }
    if zaksiegowano.trim() != total_txt {
        blocks.push("KWOTA_DOK");
    }
    if is_set(&zawyzona) || is_set(&doc.poz_bank) {
        blocks.push("KWOTA_BANK");
    }
    blocks.sort_unstable();

    let or_none = |v: String| if v.is_empty() { nie_dotyczy() } else { v };
    let amount = |v: &str| or_none(if !v.is_empty() && !v.contains("..") { opis_core::to_amount(v) } else { v.to_string() });
    // Suma pod tabelą liczy się z kwot po normalizacji; bez kategorii nie ma wiersza sumy.
    let suma = (!rows.is_empty()).then(|| {
        format_amount(kwoty.iter().filter_map(|k| k.replace(' ', "").replace(',', ".").parse::<f64>().ok()).sum())
    });
    Ok(json!({
        "unit": unit.to_uppercase(),
        "categories": rows,
        "suma": suma,
        "uwagi": doc.uwagi.trim(),
        "refundacja": if refund.to_lowercase() == "nie dotyczy" { "" } else { refund },
        "options": {
            "FORMA_ZWROTU": forma_zwrotu,
            "DATA_WPLYWU": date.format("%Y-%m-%d").to_string(),
            "FORMA_KOREKTY": doc.forma_korekty,
            "KWOTA_15": amount(&kwota_15),
            "KWOTA_DOK": amount(&zaksiegowano),
            "KWOTA_BANK": amount(&zawyzona),
            "POZ_BANK": or_none(doc.poz_bank.clone()),
        },
        "optional_blocks": blocks,
    }))
}

/// Zapamiętaj odbiorcę i liczniki opisów.
pub fn remember_usage(p: &Profile, doc: &DocumentIn) -> Result<()> {
    let mut state = p.state.lock().unwrap();
    profiles::push_recent_unit(&mut state.config, doc.unit.trim());
    for cat in &doc.categories {
        let text = cat.cel.trim();
        if text.is_empty() {
            continue;
        }
        let store = state.config.entry("category_descriptions").or_insert_with(|| json!({}));
        if !store.is_object() {
            *store = json!({});
        }
        let bucket = &mut store[cat.key.as_str()];
        let count = bucket[text].as_i64().unwrap_or(0);
        bucket[text] = json!(count + 1);
    }
    profiles::save_config(&p.dir, &mut state.config)
}

pub fn output_filename(invoice_number: &str) -> String {
    let nr = invoice_number.trim();
    if nr.is_empty() {
        return "Gotowy_Opis_Faktury-opisana.pdf".into();
    }
    let safe: String = nr.chars().map(|c| if "\\/:*?\"<>|".contains(c) || c < ' ' { '-' } else { c }).collect();
    let safe = safe.trim_matches([' ', '.', '-']);
    let safe = if safe.is_empty() { "faktura" } else { safe };
    format!("{}-opisany.pdf", util::truncate(safe, 120))
}

/// Najpierw opisy z `*` (alfabetycznie), potem 5 najczęściej używanych.
fn sorted_descriptions(config: &profiles::Settings, key: &str) -> Vec<String> {
    let Some(bucket) = config.get("category_descriptions").and_then(|d| d[key].as_object()) else {
        return Vec::new();
    };
    let mut starred: Vec<String> = bucket.keys().filter(|d| d.contains('*')).cloned().collect();
    starred.sort();
    let mut rest: Vec<(&String, i64)> =
        bucket.iter().filter(|(d, _)| !d.contains('*')).map(|(d, n)| (d, n.as_i64().unwrap_or(0))).collect();
    rest.sort_by(|a, b| b.1.cmp(&a.1));
    starred.extend(rest.into_iter().take(5).map(|(d, _)| d.clone()));
    starred
}

fn value_or_empty(config: &profiles::Settings, key: &str) -> Value {
    config.get(key).cloned().unwrap_or_else(|| json!(""))
}

pub fn meta(p: &Profile) -> Value {
    let state = p.state.lock().unwrap();
    let cfg = &state.config;
    let mut units: Vec<Value> = profiles::recent_units(cfg).into_iter().map(Value::from).collect();
    if units.is_empty() {
        units.push(value_or_empty(cfg, "unit"));
    }
    let defaults: profiles::Settings = SETTINGS_KEYS
        .iter()
        .filter(|k| **k != "arkusz")
        .map(|k| (k.to_string(), value_or_empty(cfg, k)))
        .collect();
    json!({
        "categories": CATEGORIES.iter().map(|(label, key, text)| json!({
            "key": key, "label": label, "text": text, "descriptions": sorted_descriptions(cfg, key)
        })).collect::<Vec<_>>(),
        "forma_zwrotu": FORMA_ZWROTU,
        "forma_korekty": FORMA_KOREKTY,
        "recent_units": units,
        "defaults": defaults,
        "last_update": cfg.get("last_update").cloned().unwrap_or_else(|| json!("Nigdy")),
        "invoice_count": state.db.entries.len(),
    })
}

pub fn settings(p: &Profile) -> Value {
    let state = p.state.lock().unwrap();
    let mut data: profiles::Settings =
        SETTINGS_KEYS.iter().map(|k| (k.to_string(), value_or_empty(&state.config, k))).collect();
    let last = state.config.get("last_update").cloned().unwrap_or_else(|| json!("Nigdy"));
    data.insert("last_update".into(), last);
    Value::Object(data)
}

/// `changes`: tylko pola obecne w żądaniu (klucze z `SETTINGS_KEYS`).
pub fn update_settings(app: &App, p: &Profile, changes: &[(&str, String)]) -> Result<Value> {
    if let Some((_, id)) = changes.iter().find(|(k, v)| *k == "buyer_id" && !v.is_empty()) {
        if app.buyers.get(id.trim()).is_none() {
            return Err(Error::user("Wybrany nabywca nie istnieje."));
        }
    }
    {
        let mut state = p.state.lock().unwrap();
        let cfg = &mut state.config;
        for (key, value) in changes {
            if SETTINGS_KEYS.contains(key) {
                cfg.insert(key.to_string(), json!(value.trim()));
            }
        }
        for (key, allowed) in [("forma_zwrotu", FORMA_ZWROTU), ("forma_korekty", FORMA_KOREKTY)] {
            if !cfg.get(key).and_then(Value::as_str).is_some_and(|v| allowed.contains(&v)) {
                cfg.insert(key.into(), json!("nie dotyczy"));
            }
        }
        profiles::save_config(&p.dir, cfg)?;
    }
    Ok(settings(p))
}

pub fn search_invoices(p: &Profile, text: &str, limit: usize) -> Value {
    let state = p.state.lock().unwrap();
    state.db.search(text, limit).into_iter().map(|(nr, link)| json!({"nr": nr, "link": link})).collect()
}

/// Zapisz CSV jako bazę użytkownika. Zwraca liczbę faktur.
pub fn import_csv(p: &Profile, data: &[u8]) -> Result<usize> {
    if data.len() > MAX_CSV_BYTES {
        return Err(Error::user("Plik CSV jest za duży."));
    }
    let db = crate::profiles::InvoiceDb::parse(data)
        .map_err(|e| Error::user(format!("Nie udało się zaimportować CSV: {e}")))?;
    let mut state = p.state.lock().unwrap();
    util::write_atomic(&p.dir.join("baza.csv"), data.strip_prefix(b"\xef\xbb\xbf").unwrap_or(data))?;
    state.config.insert("last_update".into(), json!(util::now("%Y-%m-%d %H:%M")));
    profiles::save_config(&p.dir, &mut state.config)?;
    let count = db.entries.len();
    state.db = db;
    Ok(count)
}

pub fn sync_from_sheet(app: &App, p: &Profile) -> Result<usize> {
    let sheet = p.state.lock().unwrap().config.get("arkusz").and_then(Value::as_str).unwrap_or("").to_string();
    let url = sheet_export_url(&sheet)?;
    let data = app
        .net
        .fetch(&url, MAX_CSV_BYTES as u64 + 1)
        .map_err(|e| Error::user(format!("Nie udało się pobrać arkusza: {e}")))?;
    import_csv(p, &data)
}

/// Link do arkusza Google → link eksportu CSV. Tylko docs.google.com (bez SSRF).
pub fn sheet_export_url(sheet_url: &str) -> Result<String> {
    let bad_host = || Error::user("W ustawieniach podaj link do arkusza Google (https://docs.google.com/...).");
    let parsed = url::Url::parse(sheet_url.trim()).map_err(|_| bad_host())?;
    if parsed.scheme() != "https" || parsed.host_str() != Some("docs.google.com") {
        return Err(bad_host());
    }
    let id_char = |c: char| c.is_ascii_alphanumeric() || c == '_' || c == '-';
    let id: String = parsed
        .path()
        .split_once("/spreadsheets/d/")
        .map(|(_, rest)| rest.chars().take_while(|c| id_char(*c)).collect())
        .unwrap_or_default();
    if id.is_empty() {
        return Err(Error::user("Nie rozpoznano identyfikatora arkusza w linku."));
    }
    let gid = parsed
        .query_pairs()
        .find(|(k, v)| k == "gid" && !v.is_empty())
        .map(|(_, v)| v.into_owned())
        .or_else(|| {
            let (_, rest) = parsed.fragment()?.split_once("gid=")?;
            Some(rest.chars().take_while(char::is_ascii_digit).collect::<String>()).filter(|g| !g.is_empty())
        });
    let mut query = url::form_urlencoded::Serializer::new(String::new());
    query.append_pair("format", "csv");
    if let Some(gid) = gid {
        query.append_pair("gid", &gid);
    }
    Ok(format!("https://docs.google.com/spreadsheets/d/{id}/export?{}", query.finish()))
}

/// Rozmiar i nagłówek `%PDF-` przesłanego pliku.
pub fn check_invoice_pdf(data: &[u8]) -> Result<()> {
    if data.len() > MAX_INVOICE_BYTES {
        return Err(Error::user("Plik faktury jest za duży (limit 25 MB)."));
    }
    if !data.trim_ascii_start().starts_with(b"%PDF-") {
        return Err(Error::user("Przesłany plik nie jest PDF-em."));
    }
    Ok(())
}

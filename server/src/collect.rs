//! Zbiór danych (tylko za zgodą): `uzytkownicy/<e-mail>/zbior/<czas>_<numer>.md` + `.json`.
//! Plików PDF ani zdjęć serwer nie dostaje i nie zapisuje.

use std::path::PathBuf;

use serde_json::{Value, json};

use crate::ai::Suggestion;
use crate::{App, Result, util};

const MAX_TEXT_CHARS: usize = 200_000;

pub const NOTICE: &str = "Dane faktur (tekst odczytany z PDF) i ich opisów są zbierane na potrzeby rozwijania \
aplikacji. Trafiają do Twojego folderu jako pliki tekstowe (.md). Pliki PDF nie są \
nigdzie przechowywane. Zgodę możesz w każdej chwili wycofać w Ustawieniach, dział Konto.";

/// Wszystko, co składa się na jeden rekord.
pub struct Record<'a> {
    /// Dane formularza (`DocumentIn`).
    pub doc: &'a Value,
    pub has_attachment: bool,
    pub source: &'a str,
    pub source_text: &'a str,
    pub suggestion: Option<Suggestion>,
    pub categorization: Option<Suggestion>,
    pub items: Vec<Value>,
}

pub fn user_dir(app: &App, email: &str) -> PathBuf {
    app.profiles.user_dir(email).join("zbior")
}

fn cell(value: &Value) -> String {
    value.as_str().unwrap_or("").replace('|', "\\|").replace('\n', " ")
}

fn field(doc: &Value, key: &str) -> String {
    doc[key].as_str().unwrap_or("").to_string()
}

/// `(źródło, tekst)` przysłane przez przeglądarkę, o ile coś w nich jest.
fn client_text<'a>(r: &Record<'a>) -> Option<(&'a str, String)> {
    (["pdf_text", "receipt_ocr", "text"].contains(&r.source) && !r.source_text.trim().is_empty())
        .then(|| (r.source, util::truncate(r.source_text, MAX_TEXT_CHARS)))
}

fn ocr_text(r: &Record) -> String {
    if let Some(("receipt_ocr", text)) = client_text(r) {
        return text;
    }
    r.categorization
        .as_ref()
        .filter(|c| c.output["source"] == "receipt_ocr")
        .map(|c| util::truncate(&c.input_text, MAX_TEXT_CHARS))
        .unwrap_or_default()
}

fn markdown(email: &str, r: &Record, when: &str) -> String {
    let number = field(r.doc, "invoice_number");
    let mut lines = vec![
        format!("# Opis faktury {}", if number.is_empty() { "(bez numeru)" } else { &number }),
        String::new(),
        format!("- Użytkownik: {email}"),
        format!("- Wygenerowano: {when}"),
        format!("- Odbiorca: {}", field(r.doc, "unit")),
        format!("- Numer faktury: {number}"),
        String::new(),
        "## Cel zakupu".into(),
        String::new(),
        "| Kategoria | Opis celu | Kwota |".into(),
        "|---|---|---|".into(),
    ];
    for c in r.doc["categories"].as_array().into_iter().flatten() {
        lines.push(format!("| {} | {} | {} |", cell(&c["key"]), cell(&c["cel"]), cell(&c["kwota"])));
    }
    lines.extend(["".into(), "## Pozostałe pola".into(), "".into()]);
    for key in [
        "uwagi", "refundacja", "forma_zwrotu", "data_wplywu", "forma_korekty", "kwota_15", "zaksiegowano",
        "zawyzona", "poz_bank",
    ] {
        let value = field(r.doc, key);
        if !value.is_empty() {
            lines.push(format!("- {key}: {value}"));
        }
    }
    lines.extend(["".into(), "## Tekst faktury".into(), "".into()]);
    match client_text(r) {
        Some(("pdf_text" | "text", text)) => lines.extend(["```text".into(), text, "```".into()]),
        _ if r.has_attachment => lines.push("(brak tekstu faktury)".into()),
        _ => lines.push("(bez pliku faktury)".into()),
    }
    let ocr = ocr_text(r);
    if !ocr.is_empty() {
        lines.extend(["".into(), "## Tekst paragonu (OCR)".into(), "".into(), "```text".into(), ocr, "```".into()]);
    }
    if !r.items.is_empty() {
        lines.extend(["".into(), "## Pozycje".into(), "".into(), "| Nazwa | Kwota | Kategoria |".into(), "|---|---|---|".into()]);
        for it in &r.items {
            let category = it["category"].as_str().filter(|c| !c.is_empty()).unwrap_or("(nieprzypisane)");
            lines.push(format!("| {} | {} | {} |", cell(&it["name"]), cell(&it["amount"]), cell(&json!(category))));
        }
    }
    lines.join("\n") + "\n"
}

fn norm(number: &str) -> String {
    util::squash_spaces(number).to_lowercase()
}

/// Rekord zbioru: wejście (tekst), etykiety (to, co wpisał użytkownik) i ocena podpowiedzi AI.
fn sidecar(r: &Record, created: &str) -> Value {
    // id rozpoznania pozycji podane jako podpowiedź numeru — ignorujemy
    let suggestion = r.suggestion.as_ref().filter(|s| s.task == "invoice_number");
    let (source, text) = if let Some((source, text)) = client_text(r) {
        (source.to_string(), text)
    } else if let Some(text) = Some(ocr_text(r)).filter(|t| !t.is_empty()) {
        ("receipt_ocr".into(), text)
    } else if let Some(s) = suggestion {
        // Skan wysłany do AI jako PDF zostawia wejście bez tekstu.
        let keep = !s.input_text.is_empty() || s.source == "pdf_inline";
        (if keep { s.source.clone() } else { "none".into() }, s.input_text.clone())
    } else {
        ("none".into(), String::new())
    };
    let mut labels = r.doc.clone();
    if !r.items.is_empty() {
        labels["items"] = json!(r.items);
    }
    let mut ai = json!({});
    if let Some(c) = &r.categorization {
        let out = &c.output;
        let suggestions: Vec<Value> = out["items"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|it| {
                ["name", "amount", "category", "suggested", "confidence", "method"]
                    .iter()
                    .map(|k| (k.to_string(), it[*k].clone()))
                    .collect::<serde_json::Map<_, _>>()
                    .into()
            })
            .collect();
        ai["categorize"] = json!({
            "suggestions": suggestions,
            "model": if out["ai_used"] == true { json!(c.model) } else { Value::Null },
            "extraction": out["extraction"].as_str().unwrap_or(""),
            "source": out["source"].as_str().unwrap_or(""),
        });
    }
    if let Some(s) = suggestion {
        let out = &s.output;
        let suggested = out["invoice_number"].as_str().unwrap_or("");
        ai[s.task] = json!({
            "suggested": suggested,
            "document_type": out["document_type"].as_str().unwrap_or(""),
            "confidence": out["confidence"].as_f64().unwrap_or(0.0),
            "model": s.model,
            "accepted": norm(suggested) == norm(&field(r.doc, "invoice_number")),
        });
    }
    json!({"schema": 1, "created": created, "input": {"source": source, "text": text}, "labels": labels, "ai": ai})
}

/// Zapisz `.md` i `.json`.
pub fn save(app: &App, email: &str, record: &Record) -> Result<()> {
    let when = chrono::Local::now();
    let folder = user_dir(app, email);
    std::fs::create_dir_all(&folder)?;
    let number = Some(field(record.doc, "invoice_number")).filter(|n| !n.is_empty()).unwrap_or("bez-numeru".into());
    let stem = format!("{}_{}", when.format("%Y-%m-%d_%H%M%S"), util::safe_name(&number, 80));
    let md = markdown(email, record, &when.format("%Y-%m-%d %H:%M:%S").to_string());
    std::fs::write(folder.join(format!("{stem}.md")), md)?;
    let mut json = util::pretty(&sidecar(record, &when.format("%Y-%m-%dT%H:%M:%S").to_string()), b"  ")?;
    json.push(b'\n');
    std::fs::write(folder.join(format!("{stem}.json")), json)?;
    Ok(())
}

/// Rekordy kont, które mają teraz włączoną zgodę.
pub fn dataset_records(app: &App) -> Result<Vec<Value>> {
    let mut out = Vec::new();
    for account in app.users.all()? {
        if account["collect"] != true {
            continue;
        }
        let folder = user_dir(app, account["email"].as_str().unwrap_or(""));
        let Ok(entries) = std::fs::read_dir(folder) else { continue };
        let mut paths: Vec<PathBuf> =
            entries.filter_map(|e| Some(e.ok()?.path())).filter(|p| p.extension().is_some_and(|x| x == "json")).collect();
        paths.sort();
        for path in paths {
            match util::read_json(&path) {
                Some(record) => out.push(record),
                None => crate::log!("Pominięto uszkodzony rekord zbioru: {}", path.display()),
            }
        }
    }
    Ok(out)
}

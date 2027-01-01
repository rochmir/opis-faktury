//! Kategorie dla pozycji rozpoznanych w przeglądarce. Najtańsze najpierw:
//! kaucja po nazwie → pamięć → Gemini (także dokładniejszy odczyt pozycji i numer dokumentu).

use std::collections::{HashMap, HashSet};

use base64::Engine;
use opis_core::{Kind, fmt_amount, parse_amount};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::ai::{self, Ai, Input, MAX_ITEMS, Output, Task};
use crate::prace::Postep;
use crate::sejf::Klucz;
use crate::{App, Error, Result, catmemory, modele, service, util};

const KAC_WORD: &str = "kaucj";
const FEWSHOT_MAX: usize = 40;
const FEWSHOT_PER_ITEM: usize = 4;
const FEWSHOT_ITEMS_MAX: usize = 40;
/// Poniżej tej pewności numer z OCR paragonu sprawdza jeszcze AI.
const NUMBER_MIN_CONFIDENCE: f64 = 0.7;
const TOLERANCE: i64 = 1; // grosze
const MAX_PASTED_CHARS: usize = 100_000;
const MAX_SOURCE_CHARS: usize = 200_000;
/// Numer stoi na początku dokumentu albo (paragon) na końcu, więc z długiego tekstu starczą brzegi.
const NUMBER_HEAD_CHARS: usize = 4_000;
const NUMBER_TAIL_CHARS: usize = 1_500;
pub const MAX_SCAN_PAGES: usize = 10;
const MAX_ANSWER_CHARS: usize = 200_000;

#[derive(Deserialize, Default)]
pub struct ItemRef {
    pub name: String,
    #[serde(default)]
    pub amount: String,
}

#[derive(Deserialize)]
pub struct Request {
    pub source: String,
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub items: Vec<ItemRef>,
    /// Suma odczytana w przeglądarce ze zwykłego tekstu. `text` ma tabele z kreskami, w których parser gubi „Razem”.
    #[serde(default)]
    pub items_total: Option<String>,
    #[serde(default)]
    pub pdf_base64: Option<String>,
    /// Skan dla modeli innych niż Gemini: strony jako JPEG w base64.
    #[serde(default)]
    pub obrazy: Vec<String>,
    /// Skan czytany przez model lokalny: obrazy zostają w przeglądarce.
    #[serde(default)]
    pub skan: bool,
    /// Odpowiedzi modelu lokalnego: nazwa zadania → surowy tekst; pusty = model zawiódł.
    #[serde(default)]
    pub odpowiedzi: HashMap<String, String>,
}

enum Skan {
    Pdf(Vec<u8>),
    Obrazy(Vec<String>),
}

enum Krok {
    Wynik(Output),
    /// Pytanie do modelu lokalnego: zadaje je przeglądarka i ponawia żądanie z odpowiedzią.
    Zapytaj(Value),
}

#[derive(Clone)]
struct Row {
    name: String,
    amount: i64,
}

fn sum<'a>(rows: impl Iterator<Item = &'a Row>) -> i64 {
    rows.map(|r| r.amount).sum()
}

fn consistent<'a>(rows: impl Iterator<Item = &'a Row> + Clone, total: Option<i64>) -> bool {
    rows.clone().next().is_some() && total.is_some_and(|t| (sum(rows) - t).abs() <= TOLERANCE)
}

struct Item {
    name: String,
    amount: i64,
    category: Option<String>,
    suggested: Option<String>,
    confidence: f64,
    method: &'static str,
    original_name: Option<String>,
}

/// Zweryfikowane przypisania z pamięci najbliższe nierozpoznanym pozycjom.
fn fewshot(app: &App, rows: &[Row], todo: &[usize], embed: bool) -> String {
    let names: Vec<&str> = todo.iter().take(FEWSHOT_ITEMS_MAX).map(|&i| rows[i].name.as_str()).collect();
    let near = app.memory.neighbors(&names, FEWSHOT_PER_ITEM, embed).unwrap_or_else(|e| {
        crate::log!("neighbors nie powiodło się: {e}");
        Vec::new()
    });
    let mut seen = HashSet::new();
    let lines: Vec<String> = near
        .into_iter()
        .flatten()
        .filter(|pair| seen.insert(pair.clone()))
        .take(FEWSHOT_MAX)
        .map(|(name, category)| format!("{} -> {category}", util::squash_spaces(&name)))
        .collect();
    lines.join("\n")
}

fn squash(name: &str) -> String {
    name.split_whitespace().collect::<String>().to_lowercase()
}

fn decode_scan(request: &Request, local: bool) -> Result<Option<Skan>> {
    let encoded = request.pdf_base64.as_deref().filter(|s| !s.is_empty());
    if encoded.is_none() && request.obrazy.is_empty() && !(local && request.skan) {
        return Ok(None);
    }
    // Plik potrzebny tylko dla skanu bez tekstu.
    if request.text.split_whitespace().map(|w| w.chars().count()).sum::<usize>() >= ai::MIN_PDF_TEXT_CHARS {
        return Ok(None);
    }
    let Some(encoded) = encoded else {
        if request.obrazy.len() > MAX_SCAN_PAGES {
            return Err(Error::user(format!("Skan ma za dużo stron (maks. {MAX_SCAN_PAGES}).")));
        }
        let jpeg = |page: &String| {
            let data = base64::engine::general_purpose::STANDARD.decode(page);
            data.is_ok_and(|d| d.starts_with(&[0xFF, 0xD8, 0xFF]))
        };
        if !request.obrazy.iter().all(jpeg) {
            return Err(Error::user("Niepoprawne pole 'obrazy'."));
        }
        return Ok(Some(Skan::Obrazy(request.obrazy.clone())));
    };
    let pdf = base64::engine::general_purpose::STANDARD
        .decode(encoded)
        .map_err(|_| Error::user("Niepoprawne pole 'pdf_base64'."))?;
    service::check_invoice_pdf(&pdf)?;
    Ok(Some(Skan::Pdf(pdf)))
}

/// Skategoryzuj pozycje (blokujące).
pub fn run(app: &App, user: &str, sejf: Option<&Klucz>, postep: &Postep, request: Request) -> Result<Value> {
    if !["receipt_ocr", "pdf_text", "text"].contains(&request.source.as_str()) {
        return Err(Error::new(422, "Niepoprawne pole 'source'."));
    }
    let own = modele::for_invoices(app, user, sejf)?;
    let own = own.as_ref();
    let local = own.is_some_and(ai::Wlasny::lokalny);
    let scan = decode_scan(&request, local)?;
    let blank = request.text.trim().is_empty();
    if blank && scan.is_none() && request.items.is_empty() && request.source != "receipt_ocr" {
        return Err(Error::user("Brak tekstu dokumentu."));
    }
    if request.source == "text" && request.text.chars().count() > MAX_PASTED_CHARS {
        return Err(Error::user("Tekst jest za długi (limit 100 000 znaków)."));
    }
    let doc_text = if scan.is_some() { String::new() } else { util::truncate(&request.text, MAX_SOURCE_CHARS) };
    let source = if scan.is_some() { "pdf_inline" } else { request.source.as_str() };
    let kind = if source == "receipt_ocr" { Kind::Receipt } else { Kind::Auto };
    let input = || match (&scan, source) {
        (Some(Skan::Pdf(pdf)), _) => Input::PdfScan(pdf),
        (Some(Skan::Obrazy(pages)), _) => Input::Obrazy(pages),
        (None, "pdf_text") => Input::PdfText(&doc_text),
        _ => Input::Text(&doc_text),
    };
    let ai = &app.ai;
    let call = |task: &Task, input: Input, context: Option<&str>, remember: bool| -> Result<Krok> {
        postep.sprawdz()?;
        if !local {
            return ai.run(user, own, task, input, context, remember).map(Krok::Wynik);
        }
        let Some(answer) = request.odpowiedzi.get(task.name) else {
            let image = matches!(input, Input::Obrazy(_));
            let (instruction, text) = Ai::question(task, &input, context)?;
            return Ok(Krok::Zapytaj(json!({"zapytaj":
                {"zadanie": task.name, "instrukcja": instruction, "tekst": text, "obrazy": image}})));
        };
        let answer = util::truncate(answer, MAX_ANSWER_CHARS);
        ai.accept(user, own, task, &answer, remember.then_some((source, doc_text.as_str()))).map(Krok::Wynik)
    };
    let enabled = ai.enabled_for(own);
    let readable = scan.is_some() || !doc_text.trim().is_empty();

    let (mut number, mut number_conf) = (String::new(), 0.0);
    let mut rows: Vec<Row> = Vec::new();
    let mut total: Option<i64> = None;
    if scan.is_none() {
        if source == "receipt_ocr" {
            let found = opis_core::find_receipt_number(&doc_text);
            (number, number_conf) = (found.number, found.confidence);
        }
        rows = request
            .items
            .iter()
            .filter_map(|it| {
                let name = util::truncate(it.name.trim(), ai::MAX_ITEM_NAME_CHARS);
                let amount = parse_amount(&it.amount)?;
                (!name.is_empty()).then_some(Row { name, amount })
            })
            .take(MAX_ITEMS)
            .collect();
        total = request.items_total.as_deref().and_then(parse_amount);
        total = total.or_else(|| opis_core::parse_items_kind(&doc_text, kind).total);
    }
    let edges = number_edges(&doc_text);
    let number_input = || match &edges {
        Some(edges) if scan.is_none() => Input::Text(edges),
        _ => input(),
    };
    // Numer dokumentu: z OCR paragonu, a gdy go brak/niepewny albo źródło to PDF/tekst — AI.
    let ask_number =
        enabled && readable && (source != "receipt_ocr" || number.is_empty() || number_conf < NUMBER_MIN_CONFIDENCE);
    let mut warnings: Vec<String> = Vec::new();
    let mut ai_used = false;
    let mut extraction = if rows.is_empty() { "none" } else { "parser" };

    std::thread::scope(|scope| {
        // Numer nie zależy od pozycji, więc czyta się równolegle. Model lokalny odpowiada po kolei.
        let number_thread = (ask_number && !local).then(|| scope.spawn(|| call(&ai::INVOICE_NUMBER, number_input(), None, true)));
        if (rows.is_empty() || !consistent(rows.iter(), total)) && enabled && readable {
            ai_used = true;
            postep.etap("Model czyta pozycje i numer dokumentu");
            match call(&ai::EXTRACT_ITEMS, input(), None, false) {
                Ok(Krok::Zapytaj(question)) => return Ok(question),
                Err(e) if !e.ai || rows.is_empty() => return Err(e),
                Err(e) => warnings.push(format!("Nie udało się dokładniej odczytać pozycji przez AI. {}", e.message)),
                Ok(Krok::Wynik(out)) => {
                    let ai_total = out.data["total"].as_str().and_then(parse_amount);
                    let ai_rows: Vec<Row> = out.data["items"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(|r| Some(Row { name: r["name"].as_str()?.into(), amount: parse_amount(r["amount"].as_str()?)? }))
                        .collect();
                    if !ai_rows.is_empty() && (rows.is_empty() || consistent(ai_rows.iter(), total.or(ai_total))) {
                        rows = ai_rows;
                        extraction = "ai";
                        total = total.or(ai_total);
                    }
                }
            }
        } else if source == "pdf_inline" && !enabled {
            return Err(Error::ai(503, "Ten PDF to skan bez warstwy tekstu — odczyt pozycji wymaga włączonego AI."));
        }

        let mut local_number = None;
        if ask_number && local {
            match call(&ai::INVOICE_NUMBER, number_input(), None, true) {
                Ok(Krok::Zapytaj(question)) => return Ok(question),
                answer => local_number = Some(answer),
            }
        }

        let mut out: Vec<Item> = rows
            .iter()
            .map(|r| Item {
                name: r.name.clone(),
                amount: r.amount,
                category: None,
                suggested: None,
                confidence: 0.0,
                method: "none",
                original_name: None,
            })
            .collect();

        // 1. kaucja po nazwie, 2. pamięć
        let threshold = ai.config.category_min_confidence;
        let names: Vec<&str> = rows.iter().map(|r| r.name.as_str()).collect();
        let matches = if rows.is_empty() { Vec::new() } else { app.memory.lookup_many(&names)? };
        let mut todo = Vec::new();
        for (i, (item, found)) in out.iter_mut().zip(matches).enumerate() {
            if item.name.to_lowercase().contains(KAC_WORD) {
                item.category = Some("KAC".into());
                item.suggested = item.category.clone();
                (item.confidence, item.method) = (1.0, "exact");
                continue;
            }
            if let Some(m) = found {
                item.suggested = Some(m.category.clone());
                item.confidence = m.confidence;
                if m.confidence >= threshold {
                    (item.category, item.method) = (Some(m.category), m.method);
                    continue;
                }
            }
            todo.push(i);
        }

        // 3. Gemini dla reszty
        if !todo.is_empty() && enabled {
            ai_used = true;
            let block: Vec<String> = todo
                .iter()
                .map(|&i| format!("{i}\t{}\t{}", util::squash_spaces(&rows[i].name), fmt_amount(rows[i].amount)))
                .collect();
            postep.etap(format!("Model przypisuje kategorie (pozycji: {})", todo.len()));
            // Embeddingi liczy Google na wspólnym kluczu: przy własnym modelu nazwy tam nie idą.
            let context = fewshot(app, &rows, &todo, own.is_none());
            match call(&ai::CATEGORIZE_ITEMS, Input::Text(&block.join("\n")), Some(&context), false) {
                Ok(Krok::Zapytaj(question)) => return Ok(question),
                Err(e) if !e.ai => return Err(e),
                Err(e) => warnings.push(format!(
                    "AI nie przypisało kategorii, wybierz je ręcznie. {}",
                    e.message
                )),
                Ok(Krok::Wynik(answer)) => {
                    let allowed: HashMap<u64, usize> = todo.iter().map(|&i| (i as u64, i)).collect();
                    for a in answer.data["assignments"].as_array().into_iter().flatten() {
                        let Some(&i) = a["index"].as_u64().and_then(|n| allowed.get(&n)) else { continue };
                        let item = &mut out[i];
                        // poprawka nazwy niezależnie od progu kategorii
                        if let Some(fixed) = a["name"].as_str() {
                            if a["name_confidence"].as_f64().unwrap_or(0.0) >= ai.config.name_fix_min_confidence
                                && squash(fixed) != squash(&rows[i].name)
                            {
                                item.original_name = Some(rows[i].name.clone());
                                item.name = fixed.into();
                            }
                        }
                        let category = a["category"].as_str().unwrap_or("");
                        if !service::is_category(category) && category != catmemory::IGNORE {
                            continue;
                        }
                        let conf = a["confidence"].as_f64().unwrap_or(0.0);
                        if conf >= threshold {
                            item.category = Some(category.into());
                            item.suggested = item.category.clone();
                            (item.confidence, item.method) = (conf, "ai");
                        } else if item.suggested.is_none() || conf > item.confidence {
                            item.suggested = Some(category.into());
                            item.confidence = conf;
                        }
                    }
                }
            }
        }

        let mut number_source = if number.is_empty() { "" } else { "ocr" };
        let mut number_suggestion_id = String::new();
        let answer = match number_thread {
            Some(thread) => {
                if !thread.is_finished() {
                    postep.etap("Model kończy odczyt numeru dokumentu");
                }
                Some(thread.join().map_err(|_| Error::internal("wątek numeru dokumentu"))?)
            }
            None => local_number,
        };
        if let Some(answer) = answer {
            ai_used = true;
            match answer {
                Ok(Krok::Zapytaj(question)) => return Ok(question),
                Err(e) if !e.ai => return Err(e),
                Err(e) => warnings.push(format!("Nie udało się odczytać numeru dokumentu przez AI. {}", e.message)),
                Ok(Krok::Wynik(out)) => {
                    let ai_number = out.data["invoice_number"].as_str().unwrap_or("");
                    let ai_conf = out.data["confidence"].as_f64().unwrap_or(0.0);
                    if !ai_number.is_empty() && (number.is_empty() || ai_conf > number_conf) {
                        (number, number_conf, number_source) = (ai_number.into(), ai_conf, "ai");
                        number_suggestion_id = out.suggestion_id;
                    }
                }
            }
        }

        // bez „POMIN”
        let kept = rows.iter().zip(&out).filter(|(_, o)| o.category.as_deref() != Some(catmemory::IGNORE)).map(|(r, _)| r);
        let items: Vec<Value> = out
            .iter()
            .enumerate()
            .map(|(id, o)| {
                json!({"id": id, "name": o.name, "amount": fmt_amount(o.amount), "category": o.category,
                       "suggested": o.suggested, "confidence": o.confidence,
                       "method": if o.category.is_none() { "none" } else { o.method },
                       "original_name": o.original_name})
            })
            .collect();
        let mut result = json!({
            "source": source,
            "document_number": number,
            "number_confidence": (number_conf * 100.0).round() / 100.0,
            "number_source": number_source,
            "number_suggestion_id": number_suggestion_id,
            "total": total.map(fmt_amount),
            "items_total": fmt_amount(sum(kept.clone())),
            "consistent": consistent(kept, total),
            "extraction": extraction,
            "min_confidence": threshold,
            "items": items,
            "ai_used": ai_used,
            "model": ai_used.then(|| ai.model_name(own).to_string()),
        });
        if !warnings.is_empty() {
            result["warning"] = json!(warnings.join(" "));
        }
        // Pełny wynik + tekst dokumentu: potrzebne w zbiorze danych (za zgodą).
        let id = ai.remember_from(own, user, "categorize", result.clone(), source, &doc_text);
        result["categorization_id"] = json!(id);
        crate::log!("categorize: {user} ({source}, pozycji {}, ai={ai_used})", out.len());
        Ok(result)
    })
}

fn number_edges(text: &str) -> Option<String> {
    let count = text.chars().count();
    (count > NUMBER_HEAD_CHARS + NUMBER_TAIL_CHARS).then(|| {
        let tail: String = text.chars().skip(count - NUMBER_TAIL_CHARS).collect();
        format!("{}\n…\n{tail}", util::truncate(text, NUMBER_HEAD_CHARS))
    })
}

#[derive(Deserialize, Default, Clone, Debug)]
pub struct LearnItem {
    pub name: String,
    #[serde(default)]
    pub raw_name: String,
    #[serde(default)]
    pub amount: String,
    #[serde(default)]
    pub category: Option<String>,
    #[serde(default)]
    pub ai_category: Option<String>,
}

/// Ręczne przypisania → pamięć: admin zawsze, użytkownik tylko za zgodą.
pub fn learn(app: &App, user: &str, items: &[LearnItem]) -> Result<usize> {
    let account = app.users.get_active(user)?.unwrap_or(Value::Null);
    let is_admin = account["role"] == "admin";
    if !(is_admin || account["collect"] == true) {
        return Ok(0);
    }
    let mut entries = Vec::new();
    for it in items {
        let Some(category) = it.category.as_deref() else { continue };
        if !service::is_category(category) && category != catmemory::IGNORE {
            continue;
        }
        let name = it.name.trim();
        let raw = Some(it.raw_name.trim()).filter(|r| !r.is_empty()).unwrap_or(name);
        if name.is_empty() || (it.ai_category.as_deref() == Some(category) && name == raw) {
            continue;
        }
        entries.push((raw.to_string(), category.to_string()));
        if name != raw {
            entries.push((name.to_string(), category.to_string()));
        }
    }
    if entries.is_empty() {
        return Ok(0);
    }
    Ok(app.memory.add_many(&entries, user, is_admin)?.len())
}

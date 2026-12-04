//! Czy dokument (faktura PDF, paragon) zawiera dane nabywcy. Część porównująca `buyers.py`.

use std::collections::{BTreeSet, HashSet};

use serde::{Deserialize, Serialize};
use unicode_normalization::{UnicodeNormalization, char::is_combining_mark};

use crate::{fuzz, matches, re, replace_all};

const MIN_TEXT_CHARS: usize = 20;
const STREET_MIN_SCORE: f64 = 90.0;
const NAME_MIN_SCORE: f64 = 75.0;

/// Rekord nabywcy (jak w `nabywcy.json`; `id` i inne pola są tu ignorowane).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Buyer {
    pub name: String,
    pub city: String,
    pub postal_code: String,
    pub street: String,
    pub nip: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Source {
    Receipt,
    Pdf,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Check {
    pub field: &'static str,
    pub ok: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct BuyerCheck {
    /// "ok" | "mismatch" | "unknown"
    pub status: &'static str,
    pub checks: Vec<Check>,
    pub message: String,
}

/// Polska nazwa pola do komunikatów.
pub fn label(field: &str) -> &'static str {
    match field {
        "name" => "nazwa",
        "city" => "miasto",
        "postal_code" => "kod pocztowy",
        "street" => "ulica i numer",
        "nip" => "NIP",
        _ => "",
    }
}

/// Same cyfry NIP bez separatorów i prefiksu „PL” (bez sprawdzania sumy).
pub fn normalize_nip(value: &str) -> String {
    let text = replace_all(re!(r"[\s\-.]"), value, "").to_uppercase();
    text.strip_prefix("PL").unwrap_or(&text).to_string()
}

pub fn nip_valid(nip: &str) -> bool {
    if nip.len() != 10 || !nip.bytes().all(|c| c.is_ascii_digit()) {
        return false;
    }
    let d: Vec<u32> = nip.bytes().map(|c| u32::from(c - b'0')).collect();
    let total: u32 = d.iter().zip([6, 5, 7, 2, 3, 4, 5, 6, 7]).map(|(d, w)| d * w).sum();
    total % 11 == d[9]
}

/// Casefold, bez polskich znaków i akcentów, zwinięte białe znaki.
pub fn normalize_text(text: &str) -> String {
    let text: String = text.replace(['ł', 'Ł'], "l").nfkd().filter(|c| !is_combining_mark(*c)).collect();
    // ß → ss jak w casefold()
    text.to_lowercase().replace('ß', "ss").split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Wszystkie 10-cyfrowe ciągi w tekście (z poprawką OCR O→0, I/l→1).
pub fn find_nips(text: &str) -> BTreeSet<String> {
    let nip_re = re!("(?i)(?<![\\w|])(?=((?:PL\\s?)?[0-9OoIl|](?:[ \\t\u{a0}-]?[0-9OoIl|]){9})(?![\\w|]))");
    let separator = |c: char| matches!(c, ' ' | '\t' | '\u{a0}' | '-');
    let mut found = BTreeSet::new();
    for caps in nip_re.captures_iter(text).filter_map(Result::ok) {
        let Some(m) = caps.get(1) else { continue };
        let mut raw = m.as_str();
        if raw.get(..2).is_some_and(|p| p.eq_ignore_ascii_case("PL")) {
            raw = raw[2..].trim_start();
        }
        let raw: String = raw.chars().filter(|c| !separator(*c)).collect();
        let digits = raw.replace(['O', 'o'], "0").replace(['I', 'l', '|'], "1");
        // Same „cyfropodobne” litery to nie numer.
        if digits.chars().count() == 10 && raw.chars().filter(char::is_ascii_digit).count() >= 5 {
            found.insert(digits);
        }
    }
    found
}

/// Słowa `[a-z0-9]+(/[a-z0-9]+)*`.
fn tokens(norm: &str) -> Vec<String> {
    let joined = replace_all(re!(r"\s*/\s*"), norm, "/");
    re!(r"[a-z0-9]+(?:/[a-z0-9]+)*")
        .find_iter(&joined)
        .filter_map(Result::ok)
        .map(|m| m.as_str().to_string())
        .collect()
}

/// „ul. Felczaka 17/U1” → ([„felczaka”], [„17/u1”]); numer = od pierwszego tokenu z cyfrą.
fn split_street(street: &str) -> (Vec<String>, Vec<String>) {
    let norm = replace_all(
        re!(r"^(ulica|ul|aleja|aleje|al|plac|pl|osiedle|os)\b\.?\s*"),
        &normalize_text(street),
        "",
    );
    let mut name = tokens(&norm);
    let at = (1..name.len()).find(|&i| name[i].bytes().any(|c| c.is_ascii_digit()));
    let number = at.map(|i| name.split_off(i)).unwrap_or_default();
    (name, number)
}

fn street_ok(street: &str, doc: &[String]) -> bool {
    let (name, number) = split_street(street);
    if name.is_empty() || number.is_empty() {
        return false;
    }
    let (n, wanted) = (name.len(), name.join(" "));
    doc.windows(n + number.len())
        .any(|w| w[n..] == number[..] && fuzz::partial_ratio(&w[..n].join(" "), &wanted) >= STREET_MIN_SCORE)
}

/// Czy `needle` występuje w `hay` bez sąsiadów spełniających `glued`.
fn bounded(needle: &str, hay: &str, glued: fn(char) -> bool) -> bool {
    if needle.is_empty() {
        return false;
    }
    hay.char_indices().any(|(i, _)| {
        hay[i..].starts_with(needle)
            && !hay[..i].chars().next_back().is_some_and(glued)
            && !hay[i + needle.len()..].chars().next().is_some_and(glued)
    })
}

/// Podobieństwo nazwy do tekstu: max z kilku miar + pokrycie słów (z rozwinięciem skrótów).
fn name_score(buyer_name: &str, norm: &str) -> f64 {
    let name = normalize_text(buyer_name);
    let mut score = fuzz::partial_ratio(&name, norm)
        .max(fuzz::token_set_ratio(&name, norm))
        .max(fuzz::partial_token_sort_ratio(&name, norm));
    // słowa nazwy (bez łączenia przez „/” ze spacjami, jak _TOKEN.findall)
    let word = re!(r"[a-z0-9]+(?:/[a-z0-9]+)*");
    let find = |s: &str| -> Vec<String> {
        word.find_iter(s).filter_map(Result::ok).map(|m| m.as_str().to_string()).collect()
    };
    let words: Vec<String> = find(&name).into_iter().filter(|w| w.len() >= 3).collect();
    if !words.is_empty() {
        let doc: HashSet<String> = find(norm).into_iter().collect();
        let mut covered: Vec<bool> = words
            .iter()
            .map(|w| {
                doc.contains(w) || doc.iter().any(|d| d.len().abs_diff(w.len()) <= 2 && fuzz::ratio(w, d) >= 88.0)
            })
            .collect();
        // Skrót z inicjałów kolejnych słów (np. „ZHR”).
        for i in 0..words.len() {
            for j in i + 2..=words.len() {
                let initials: String = words[i..j].iter().filter_map(|w| w.chars().next()).collect();
                if doc.contains(&initials) {
                    covered[i..j].fill(true);
                }
            }
        }
        score = score.max(100.0 * covered.iter().filter(|&&c| c).count() as f64 / words.len() as f64);
    }
    score
}

fn result(status: &'static str, checks: Vec<Check>, message: impl Into<String>) -> BuyerCheck {
    BuyerCheck { status, checks, message: message.into() }
}

/// Wynik dla dokumentu bez tekstu.
pub fn unknown() -> BuyerCheck {
    result("unknown", Vec::new(), "Nie da się sprawdzić danych nabywcy (dokument bez tekstu).")
}

/// Paragon: tylko NIP. PDF faktury: NIP, kod pocztowy, miasto, ulica z numerem i nazwa (luźno).
pub fn check_buyer(text: &str, buyer: &Buyer, source: Source) -> BuyerCheck {
    if text.chars().filter(|c| !c.is_whitespace()).count() < MIN_TEXT_CHARS {
        return unknown();
    }
    let nip_ok = find_nips(text).contains(&buyer.nip);
    let mut checks = vec![Check { field: "nip", ok: nip_ok }];
    if source == Source::Receipt {
        return if nip_ok {
            result("ok", checks, "Dane nabywcy zgodne.")
        } else {
            let msg = format!("Na paragonie nie ma NIP nabywcy ({}).", buyer.nip);
            result("mismatch", checks, msg)
        };
    }
    let norm = normalize_text(text);
    let postal = bounded(&buyer.postal_code, &norm, |c| c.is_numeric());
    let city = bounded(&normalize_text(&buyer.city), &norm, |c| {
        matches(re!(r"^[a-z0-9]$"), c.encode_utf8(&mut [0; 4]))
    });
    checks.extend([
        Check { field: "postal_code", ok: postal },
        Check { field: "city", ok: city },
        Check { field: "street", ok: street_ok(&buyer.street, &tokens(&norm)) },
        Check { field: "name", ok: name_score(&buyer.name, &norm) >= NAME_MIN_SCORE },
    ]);
    let bad: Vec<&str> = checks.iter().filter(|c| !c.ok).map(|c| label(c.field)).collect();
    if bad.is_empty() {
        result("ok", checks, "Dane nabywcy zgodne.")
    } else {
        let msg = format!("Na fakturze brakuje danych nabywcy: {}.", bad.join(", "));
        result("mismatch", checks, msg)
    }
}

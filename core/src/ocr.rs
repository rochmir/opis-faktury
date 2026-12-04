//! Tekstowa część `ocr.py`: sklejanie zdjęć i numer paragonu. OCR robi przeglądarka.

use serde::Serialize;

use crate::{fuzz, matches, re, split_lines};

const OVERLAP_MAX_LINES: usize = 25;
const OVERLAP_RATIO: f64 = 90.0;
const OVERLAP_MIN_CHARS: usize = 12;

const TOP_FRACTION: f64 = 0.40;
const MAX_NUMBER_LEN: usize = 14;
const CONF_BASE: f64 = 0.30;
const CONF_LABEL: f64 = 0.40;
const CONF_HASH: f64 = 0.30;
const CONF_AFTER_NIP: f64 = 0.10;
const CONF_RIGHT: f64 = 0.10;
const CONF_LONG: f64 = 0.05;

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct ReceiptNumber {
    /// "" gdy nie znaleziono.
    pub number: String,
    /// 0..1
    pub confidence: f64,
}

fn norm(line: &str) -> String {
    line.to_lowercase().chars().filter(|c| c.is_ascii_digit() || c.is_ascii_lowercase() || "ąćęłńóśźż".contains(*c)).collect()
}

/// Ile początkowych linii `next` powtarza końcówkę `prev` (0 = brak nakładki).
fn overlap(prev: &[String], next: &[String]) -> usize {
    let a: Vec<String> = prev.iter().map(|l| norm(l)).collect();
    let b: Vec<String> = next.iter().map(|l| norm(l)).collect();
    for k in (1..=OVERLAP_MAX_LINES.min(a.len()).min(b.len())).rev() {
        if a[a.len() - k..].iter().zip(&b[..k]).all(|(x, y)| fuzz::ratio(x, y) >= OVERLAP_RATIO)
            && (k >= 2 || b[0].chars().count() >= OVERLAP_MIN_CHARS)
        {
            return k;
        }
    }
    0
}

/// Teksty kolejnych zdjęć bez zduplikowanych linii na zakładce (zdjęcie i+1 jest przycinane).
pub fn merge_photos<S: AsRef<str>>(texts: &[S]) -> Vec<String> {
    let mut out = Vec::new();
    let mut prev: Vec<String> = Vec::new();
    for text in texts {
        let mut lines = split_lines(text.as_ref());
        if !prev.is_empty() {
            lines.drain(..overlap(&prev, &lines));
        }
        out.push(lines.join("\n"));
        if !lines.is_empty() {
            prev = lines;
        }
    }
    out
}

/// Token → (kandydat, było „#”, etykieta przyklejona, np. „nr:1234”).
fn clean_token(text: &str) -> (&str, bool, bool) {
    const PUNCT: [char; 8] = ['.', ',', ';', ':', '(', ')', '[', ']'];
    let token = text.trim_matches(PUNCT);
    let hashed = token.starts_with('#');
    let mut token = token.trim_start_matches('#');
    let mut glued = false;
    if let Ok(Some(m)) = re!(r"(?i)^(?:nr|no|n°)\.?:?(?=\d)").find(token) {
        token = &token[m.end()..];
        glued = true;
    }
    (token.trim_matches(['.', ',', ';', ':']), hashed, glued)
}

/// Data, godzina, NIP, kod pocztowy, kwota — to nie numer paragonu.
fn rejected(token: &str) -> bool {
    matches(re!(r"^\d{1,4}[-./]\d{1,2}[-./]\d{1,4}$"), token)
        || matches(re!(r"^\d{1,2}:\d{2}(:\d{2})?$"), token)
        || matches(re!(r"^\d{2}-\d{3}$"), token)
        || matches(re!(r"^-?\d+[.,]\d{2}$"), token)
        || matches(re!(r"^\d{3}-?\d{3}-?\d{2}-?\d{2}$|^\d{3}-?\d{2}-?\d{2}-?\d{3}$|^\d{10}$"), token)
}

/// Numer paragonu z tekstu OCR (liczy się tylko pierwsze zdjęcie).
///
/// Wersja pythonowa miała pozycje słów; z samego tekstu przybliżamy je tak:
/// „górne 40% zdjęcia” = pierwsze 40% niepustych linii, „prawa połowa” = słowo nie jest
/// pierwsze w swojej linii.
pub fn find_receipt_number(text: &str) -> ReceiptNumber {
    let first = text.split("<!-- zdjęcie 2 -->").next().unwrap_or("");
    let lines: Vec<String> = split_lines(first)
        .into_iter()
        .filter(|l| !l.trim().is_empty() && !l.trim_start().starts_with("<!--"))
        .collect();
    let words: Vec<Vec<&str>> = lines.iter().map(|l| l.split_whitespace().collect()).collect();
    let nip_word = re!(r"(?i)^nip\b|^nip:?$");
    let label = re!(r"(?i)^(nr|numer|no|n°|paragon|wydr\.?|wydruku|dok\.?|dokumentu)\.?:?$");
    let candidate = re!(r"^[A-Za-z]{0,3}[0-9OoIl/\-]*\d[0-9/\-]*$");
    let nip_line = words.iter().position(|ws| ws.iter().any(|w| matches(nip_word, w)));
    let mut best = (0.0f64, String::new());
    for (n, ws) in words.iter().enumerate() {
        if (n as f64 + 0.5) > TOP_FRACTION * words.len() as f64 {
            break;
        }
        // Wystawca (przed linią z NIP) odpada.
        if nip_line.is_some_and(|nip| n < nip) {
            continue;
        }
        let mut nip_seen = false;
        for (i, w) in ws.iter().enumerate() {
            if Some(n) == nip_line && matches(nip_word, w) {
                nip_seen = true;
            }
            let (token, hashed, glued) = clean_token(w);
            let after_label = i > 0 && matches(label, ws[i - 1]);
            let labelled = hashed || glued || after_label;
            if Some(n) == nip_line && !labelled {
                continue; // w linii z NIP-em tylko tokeny z etykietą
            }
            let len = token.chars().count();
            if token.is_empty() || len > MAX_NUMBER_LEN || rejected(token) || !matches(candidate, token) {
                continue;
            }
            let digits = token.chars().filter(char::is_ascii_digit).count();
            if digits < if labelled { 1 } else { 2 } || digits * 2 < len {
                continue;
            }
            let right = i > 0;
            if !right && !labelled {
                continue;
            }
            let mut score = CONF_BASE;
            if glued || after_label {
                score += CONF_LABEL;
            }
            if hashed {
                score += CONF_HASH;
            }
            if nip_line.is_some() && !nip_seen {
                score += CONF_AFTER_NIP;
            }
            if right {
                score += CONF_RIGHT;
            }
            if digits >= 4 {
                score += CONF_LONG;
            }
            let score = score.min(1.0);
            if score > best.0 {
                // typowe pomyłki OCR w ciągu cyfr: O→0, I/l→1
                let number = if digits + 1 >= len {
                    token.replace(['O', 'o'], "0").replace(['I', 'l'], "1")
                } else {
                    token.to_string()
                };
                best = (score, number);
            }
        }
    }
    ReceiptNumber { confidence: (best.0 * 100.0).round() / 100.0, number: best.1 }
}

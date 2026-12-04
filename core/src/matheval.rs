//! Bezpieczne liczenie prostych wyrażeń w polach kwot (`+ - * /`, nawiasy).
//! Tekst, który nie jest wyrażeniem, wraca bez zmian.

use crate::{re, replace_all};

const MAX_DEPTH: u32 = 100;

fn format(v: f64) -> String {
    format!("{v:.2}").replace('.', ",")
}

/// Liczba w zapisie, który przyjąłby parser Pythona (dziesiętna, opcjonalny wykładnik).
fn number(s: &[u8], pos: &mut usize) -> Option<f64> {
    let start = *pos;
    let digits = |pos: &mut usize| {
        let from = *pos;
        while *pos < s.len() && (s[*pos].is_ascii_digit() || (s[*pos] == b'_' && *pos > from && s.get(*pos + 1).is_some_and(u8::is_ascii_digit))) {
            *pos += 1;
        }
        *pos - from
    };
    let int_len = digits(pos);
    let mut is_float = false;
    let mut frac_len = 0;
    if s.get(*pos) == Some(&b'.') {
        *pos += 1;
        is_float = true;
        frac_len = digits(pos);
    }
    if int_len + frac_len == 0 {
        return None;
    }
    if s.get(*pos) == Some(&b'e') {
        *pos += 1;
        if matches!(s.get(*pos), Some(b'+' | b'-')) {
            *pos += 1;
        }
        if digits(pos) == 0 {
            return None;
        }
        is_float = true;
    }
    let text: String = s[start..*pos].iter().filter(|&&c| c != b'_').map(|&c| c as char).collect();
    // Python: „007” to błąd składni, „00” i „007.5” są poprawne.
    if !is_float && text.starts_with('0') && text.bytes().any(|c| c != b'0') {
        return None;
    }
    text.parse().ok()
}

fn skip(s: &[u8], pos: &mut usize) {
    while matches!(s.get(*pos), Some(b' ' | b'\t')) {
        *pos += 1;
    }
}

fn peek(s: &[u8], pos: &mut usize) -> Option<u8> {
    skip(s, pos);
    s.get(*pos).copied()
}

fn expr(s: &[u8], pos: &mut usize, depth: u32) -> Option<f64> {
    let mut v = term(s, pos, depth)?;
    while let Some(op @ (b'+' | b'-')) = peek(s, pos) {
        *pos += 1;
        let r = term(s, pos, depth)?;
        v = if op == b'+' { v + r } else { v - r };
    }
    Some(v)
}

fn term(s: &[u8], pos: &mut usize, depth: u32) -> Option<f64> {
    let mut v = factor(s, pos, depth)?;
    while let Some(op @ (b'*' | b'/')) = peek(s, pos) {
        *pos += 1;
        // „**” i „//” nie są dozwolone — factor nie przyjmie operatora.
        if s.get(*pos) == Some(&op) {
            return None;
        }
        let r = factor(s, pos, depth)?;
        if op == b'*' {
            v *= r;
        } else if r == 0.0 {
            return None;
        } else {
            v /= r;
        }
    }
    Some(v)
}

fn factor(s: &[u8], pos: &mut usize, depth: u32) -> Option<f64> {
    if depth > MAX_DEPTH {
        return None;
    }
    match peek(s, pos)? {
        b'+' => {
            *pos += 1;
            factor(s, pos, depth + 1)
        }
        b'-' => {
            *pos += 1;
            factor(s, pos, depth + 1).map(|v| -v)
        }
        b'(' => {
            *pos += 1;
            let v = expr(s, pos, depth + 1)?;
            if peek(s, pos)? != b')' {
                return None;
            }
            *pos += 1;
            Some(v)
        }
        _ => number(s, pos),
    }
}

/// Policz wyrażenie → `"1234,56"`; gdy to nie arytmetyka, zwróć wejście bez zmian
/// (`safe_eval` z wersji pythonowej).
pub fn eval_amount(input: &str) -> String {
    let raw = input.trim();
    if raw.is_empty() || raw.to_lowercase() == "nie dotyczy" || raw.contains("..") {
        return input.to_string();
    }
    let clean = raw.to_lowercase().replace("zł", "").replace(' ', "");
    // Kropka przed dokładnie 3 cyframi to separator tysięcy.
    let clean = replace_all(re!(r"(?<=\d)\.(?=\d{3}(?!\d))"), &clean, "").replace(',', ".");
    let s = clean.as_bytes();
    let mut pos = 0;
    match expr(s, &mut pos, 0) {
        Some(v) if v.is_finite() && peek(s, &mut pos).is_none() => format(v),
        _ => input.to_string(),
    }
}

fn as_number(evaluated: &str) -> Option<f64> {
    let clean = evaluated.to_lowercase().replace("zł", "").trim().replace(',', ".");
    clean.parse::<f64>().ok()
}

/// Jak [`eval_amount`], ale samą liczbę też formatuje (`"5"` → `"5,00"`).
pub fn to_amount(input: &str) -> String {
    let evaluated = eval_amount(input);
    match as_number(&evaluated) {
        Some(v) if v.is_finite() => format(v),
        _ => evaluated,
    }
}

/// Wartość liczbowa wyrażenia albo `None`.
pub fn to_float(input: &str) -> Option<f64> {
    as_number(&eval_amount(input))
}

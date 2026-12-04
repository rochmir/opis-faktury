//! Tekst paragonu / faktury → pozycje (nazwa + kwota brutto) i suma z dokumentu.
//! Kwoty to grosze (`i64`), na zewnątrz tekst „12,34”.

use serde::{Serialize, Serializer};
use unicode_normalization::{UnicodeNormalization, char::is_combining_mark};

use crate::{captures, fuzz, matches, re, replace_all, split_lines};

const TOLERANCE: i64 = 1;
/// Górna granica kwoty w groszach — dłuższe ciągi cyfr to nie kwoty.
const MAX_CENTS: i128 = 1_000_000_000_000_000;

macro_rules! amount_re {
    () => {
        r"(?<![\d.,])-?\d+(?: \d{3})*[.,]\d{2}(?!\d)"
    };
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Item {
    pub name: String,
    /// Grosze.
    #[serde(serialize_with = "ser_amount")]
    pub amount: i64,
    /// Oryginalne linie źródłowe.
    #[serde(skip)]
    pub raw: String,
}

/// Serializuje się jako `{items:[{name,amount:"12,34"}], total:"12,34"|null}`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct Parsed {
    pub items: Vec<Item>,
    #[serde(serialize_with = "ser_total")]
    pub total: Option<i64>,
    /// Suma pozycji zgadza się z sumą z dokumentu (±0,01).
    #[serde(skip)]
    pub consistent: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Auto,
    Receipt,
    Invoice,
}

fn ser_amount<S: Serializer>(v: &i64, s: S) -> Result<S::Ok, S::Error> {
    s.serialize_str(&fmt_amount(*v))
}

fn ser_total<S: Serializer>(v: &Option<i64>, s: S) -> Result<S::Ok, S::Error> {
    match v {
        Some(v) => s.serialize_some(&fmt_amount(*v)),
        None => s.serialize_none(),
    }
}

/// 123450 → "1234,50".
pub fn fmt_amount(cents: i64) -> String {
    let sign = if cents < 0 { "-" } else { "" };
    let c = cents.unsigned_abs();
    format!("{sign}{},{:02}", c / 100, c % 100)
}

/// "1234.5678" (same cyfry i najwyżej jedna kropka) → (12345678, 4).
fn decimal(s: &str) -> Option<(i128, u32)> {
    let (int, frac) = s.split_once('.').unwrap_or((s, ""));
    if int.len() + frac.len() > 30 {
        return None;
    }
    let digits = format!("{int}{frac}");
    Some((digits.parse().ok()?, frac.len() as u32))
}

/// `v / 10^scale` zaokrąglone do groszy (połówki od zera, jak ROUND_HALF_UP).
fn to_cents(v: i128, scale: u32) -> Option<i64> {
    let c = if scale <= 2 {
        v.checked_mul(10i128.pow(2 - scale))?
    } else {
        let d = 10i128.checked_pow(scale - 2)?;
        (v.abs().checked_add(d / 2)? / d) * v.signum()
    };
    (c.abs() < MAX_CENTS).then_some(c as i64)
}

/// "12,34" / "12.34" / "1 234,50" / "-1,00" → grosze; inaczej `None`.
pub fn parse_amount(s: &str) -> Option<i64> {
    let t = s.trim().replace('−', "-").replace('\u{a0}', " ");
    let t = replace_all(re!(r"(?i)\s*(z[łl]|pln)\.?\s*$"), &t, "");
    let t = t.trim();
    if !t.chars().any(|c| c.is_ascii_digit()) {
        return None;
    }
    let t = t.replace(['O', 'o'], "0").replace(' ', "");
    let neg = t.starts_with('-') || t.ends_with('-');
    let t = t.trim_matches('-');
    if !matches(re!(r"^[0-9]+(?:[.,][0-9]+)*$"), t) {
        return None;
    }
    let strip = |s: &str| s.replace(['.', ','], "");
    let seps: Vec<usize> = t.match_indices(['.', ',']).map(|(i, _)| i).collect();
    let digits = match seps.last() {
        None => t.to_string(),
        Some(&last) => {
            let frac = &t[last + 1..];
            if frac.len() == 3 && seps.len() == 1 {
                strip(t) // "1.500" / "1,500" — separator tysięcy
            } else if frac.len() <= 2 || seps.len() == 1 {
                if frac.len() > 3 && seps.len() == 1 {
                    return None;
                }
                format!("{}.{frac}", strip(&t[..last]))
            } else {
                strip(t)
            }
        }
    };
    let (v, scale) = decimal(&digits)?;
    to_cents(if neg { -v } else { v }, scale)
}

// ---- linie, które nigdy nie są pozycjami ----------------------------------------------
const SUM_WORDS: &[&str] = &["suma", "razem", "podsuma", "ogolem", "total", "lacznie"];
const SUM_TAIL: &[&str] = &["ptu", "vat", "pln", "zl", "brutto", "netto", "do", "zaplaty", "sprzedazy"];
const TAX_WORDS: &[&str] = &["ptu", "vat", "podatek"];
const TAX_TAIL: &[&str] = &["ptu", "vat", "pln", "zl", "zw", "np", "podatek", "podatku", "kwota", "stawka"];
const CARD_TAIL: &[&str] = &[
    "platnicza", "kredytowa", "debetowa", "kartowa", "visa", "mastercard", "maestro", "pln", "zl",
    "bezgotowkowa", "zblizeniowa",
];
const CASH_FIRST: &[&str] = &["reszta", "gotowka", "zaokraglenie", "zaplacono", "wydano"];
const CASH_TAIL: &[&str] = &["pln", "zl", "gotowka", "gotowce", "karta"];
const ID_FIRST: &[&str] = &["kasjer", "kasjerka", "platnosc", "wplata"];
const NR_SECOND: &[&str] = &["sys", "kasy", "wydr", "dok", "transakcji", "paragonu"];
const FUZZY: &[&str] = &[
    "sprzedaz", "opodatkowana", "opodatkowane", "zwolniona", "zwolnione", "zaplaty", "platnosc",
    "gotowka", "fiskalny", "niefiskalny", "zaokraglenie", "kasjerka", "podatek", "bezgotowkowa",
];

fn norm_text(s: &str) -> String {
    s.to_lowercase().replace('ł', "l").nfkd().filter(|c| !is_combining_mark(*c)).collect()
}

fn junk_tokens(name: &str) -> Vec<String> {
    norm_text(name)
        .split(|c: char| !(c.is_ascii_digit() || c.is_ascii_lowercase()))
        .filter(|w| !w.is_empty() && !w.bytes().all(|c| c.is_ascii_digit()))
        .map(|w| {
            // typowe pomyłki OCR 0→o, 5→s, 1→l, 2→z
            let w: String = w
                .chars()
                .map(|c| match c {
                    '0' => 'o',
                    '5' => 's',
                    '1' => 'l',
                    '2' => 'z',
                    c => c,
                })
                .collect();
            if w.len() > 6 {
                let best = FUZZY
                    .iter()
                    .map(|&k| (fuzz::sequence_ratio(k, &w), k))
                    .filter(|(score, _)| *score >= 0.88)
                    .max_by(|a, b| a.0.total_cmp(&b.0).then(a.1.cmp(b.1)));
                if let Some((_, k)) = best
                    && k.len().abs_diff(w.len()) <= 1
                {
                    return k.to_string();
                }
            }
            w
        })
        .collect()
}

/// Czy linia/nazwa to podatek, suma, płatność, reszta albo nagłówek — nigdy nie pozycja.
pub fn is_junk_line(name: &str) -> bool {
    let tokens = junk_tokens(name);
    // litery stawki PTU (A–G) nie niosą znaczenia
    let core: Vec<&str> = tokens
        .iter()
        .map(String::as_str)
        .filter(|w| !(w.len() == 1 && "abcdefg".contains(w)))
        .collect();
    let Some((&first, rest)) = core.split_first() else { return false };
    let all = |set: &[&str]| rest.iter().all(|w| set.contains(w));
    let second_in = |set: &[&str]| rest.first().is_some_and(|w| set.contains(w));
    if SUM_WORDS.contains(&first) {
        return all(SUM_TAIL);
    }
    if TAX_WORDS.contains(&first) {
        return all(TAX_TAIL);
    }
    match first {
        "sprzedaz" => second_in(&["opodatkowana", "opodatkowane", "zwolniona", "zwolnione"]),
        "do" => second_in(&["zaplaty"]) && all(&["zaplaty", "pln", "zl"]),
        "nip" => rest.len() <= 1,
        f if ID_FIRST.contains(&f) => true,
        "forma" => second_in(&["platnosci", "platnosc"]),
        "nr" => second_in(NR_SECOND),
        "karta" => all(CARD_TAIL),
        f if CASH_FIRST.contains(&f) => all(CASH_TAIL),
        "paragon" | "niefiskalny" | "fiskalny" => all(&["paragon", "fiskalny", "niefiskalny"]),
        _ => false,
    }
}

// ---- wspólne --------------------------------------------------------------------------
/// O → 0 wewnątrz tokenów, które wyglądają jak kwota ("3,4O" → "3,40").
fn fix_ocr_digits(line: &str) -> String {
    re!(r"[\dO]+[.,][\dO]{2}(?![\dOa-z])")
        .replace_all(line, |m: &fancy_regex::Captures| {
            let tok = &m[0];
            if tok.chars().any(|c| c.is_ascii_digit()) { tok.replace('O', "0") } else { tok.to_string() }
        })
        .into_owned()
}

fn amounts(s: &str) -> Vec<i64> {
    re!(amount_re!()).find_iter(s).filter_map(Result::ok).filter_map(|m| parse_amount(m.as_str())).collect()
}

fn last_amount(s: &str) -> Option<i64> {
    amounts(s).pop()
}

fn lone_amount(line: &str) -> Option<i64> {
    let re = re!(concat!(r"^\s*(?P<amt>", amount_re!(), r")\s*(?P<ptu>[A-G])?\s*$"));
    captures(re, line).and_then(|c| parse_amount(&c["amt"]))
}

fn clean_name(name: &str) -> String {
    let name = replace_all(re!(r"^\s*\d{1,3}[.)]\s+"), name, ""); // numer porządkowy "1. "
    let name = replace_all(re!(r"\s+"), &name, " ");
    name.trim_matches([' ', '\t', '-', '–', '=', '*', '|', ':', ';']).to_string()
}

fn content_lines(text: &str) -> Vec<String> {
    split_lines(text)
        .iter()
        .map(|l| l.trim().to_string())
        .filter(|l| !l.is_empty() && !l.starts_with("<!--"))
        .collect()
}

fn sum(values: impl IntoIterator<Item = i64>) -> i64 {
    values.into_iter().fold(0, i64::saturating_add)
}

fn finish(items: Vec<Item>, total: Option<i64>) -> Parsed {
    let consistent = !items.is_empty()
        && total.is_some_and(|t| sum(items.iter().map(|i| i.amount)).abs_diff(t) <= TOLERANCE as u64);
    Parsed { items, total, consistent }
}

// ---- paragon --------------------------------------------------------------------------
fn receipt_total(lines: &[String]) -> Option<i64> {
    // Priorytet: pierwszy wzorzec, który coś znajdzie, wygrywa.
    let patterns = [
        re!(r"(?i)SUMA\s*PLN"),
        re!(r"(?i)^\s*SUMA\b(?!\s*PTU)"),
        re!(r"(?i)DO\s+ZAP[ŁL]ATY"),
        re!(r"(?i)^\s*RAZEM\b"),
    ];
    for rx in patterns {
        for (i, line) in lines.iter().enumerate() {
            if !matches(rx, line) || matches(re!(r"(?i)\bPTU\b"), line) {
                continue;
            }
            // kwota może być w następnej linii
            if let Some(a) = last_amount(line).or_else(|| lines.get(i + 1).and_then(|l| lone_amount(l))) {
                return Some(a);
            }
        }
    }
    None
}

fn has_letters(s: &str, n: usize) -> bool {
    let re = if n == 1 { re!(r"[^\W\d_]") } else { re!(r"[^\W\d_]{2}") };
    matches(re, s)
}

fn is_noise(line: &str) -> bool {
    matches(
        re!(r"(?i)\b(NIP|ul\.|al\.|tel\.?|kasa|kasjer|kasjerka|godz|data|www|sklep|nr\s*(sys|wydr|dok)|paragon|numer|op[łl]ata|reszta|got[óo]wka)\b|\d{2}-\d{3}\b|\d{1,2}[:.-]\d{2}[:.-]\d{2,4}"),
        line,
    )
}

fn starts_continuation(name: &str) -> bool {
    name.chars().next().is_some_and(|c| c.is_lowercase() || c.is_numeric())
}

/// ilość × cena (gdy w linii brak wartości pozycji)
fn quantity_value(qty: &str, price: &str) -> Option<i64> {
    let (q, scale) = match parse_amount(qty) {
        Some(cents) => (cents as i128, 2),
        None => decimal(&qty.replace(',', "."))?,
    };
    let p = parse_amount(price)? as i128;
    to_cents(q.checked_mul(p)?, scale + 2)
}

fn parse_receipt(text: &str) -> Parsed {
    let lines: Vec<String> = content_lines(text).iter().map(|l| fix_ocr_digits(l)).collect();
    let start_re = re!(r"(?i)PARAGON\s+FISKAL");
    let end_re = re!(r"(?i)SPRZEDA[ŻZ]\s+(OPODATKOWANA|ZWOLNIONA)|SUMA\s+PTU|^\s*(SUMA|RAZEM|DO\s+ZAP[ŁL]ATY)\b");
    let start = lines.iter().position(|l| matches(start_re, l)).map_or(0, |i| i + 1);
    let end = lines[start..].iter().position(|l| matches(end_re, l)).map_or(lines.len(), |i| i + start);
    let total = receipt_total(&lines[start..]);

    let qty_re = re!(r"(?<![\d.,])(\d+(?:[.,]\d+)?)\s*(?:szt\.?|kg|op\.?|opak\.?|l|m)?\s*[x*×X]\s*(\d+[.,]\d{2})(?!\d)");
    let trail_re = re!(concat!(r"^(?P<name>.*?\S)\s+(?P<amt>", amount_re!(), r")\s*(?P<ptu>[A-G])?\s*$"));
    let discount_re = re!(r"(?i)^\s*(rabat|opust|upust|zni[żz]ka|promocj\w*)\b");

    let mut items: Vec<Item> = Vec::new();
    // nazwa z poprzedniej linii (bez kwoty) i jej surowe linie
    let mut pending: Option<(String, String)> = None;
    for ln in &lines[start..end] {
        if matches(discount_re, ln) || (ln.trim_start().starts_with('-') && lone_amount(ln).is_some()) {
            if let (Some(amt), Some(last)) = (last_amount(ln), items.last_mut()) {
                last.amount = last.amount.saturating_sub(amt.saturating_abs());
                last.raw = format!("{}\n{ln}", last.raw);
            }
            pending = None;
            continue;
        }

        if let Some(qty) = qty_re.captures_iter(ln).filter_map(Result::ok).last() {
            let whole = qty.get(0).expect("match");
            let value = last_amount(&ln[whole.end()..]).or_else(|| quantity_value(&qty[1], &qty[2]));
            let mut name = clean_name(&ln[..whole.start()]);
            let mut raw = ln.clone();
            let prev = pending.take();
            if is_junk_line(&name) {
                continue;
            }
            if let Some((p, praw)) = prev {
                // „długa nazwa” + „ciąg dalszy 1 x 3,00 3,00A”: łączymy tylko gdy ciąg dalszy
                // nie wygląda na osobną nazwę (zaczyna się małą literą / cyfrą)
                if name.is_empty() {
                    name = clean_name(&p);
                    raw = format!("{praw}\n{ln}");
                } else if starts_continuation(&name) {
                    name = clean_name(&format!("{p} {name}"));
                    raw = format!("{praw}\n{ln}");
                }
            }
            if let Some(amount) = value
                && has_letters(&name, 1)
            {
                items.push(Item { name, amount, raw });
            }
            continue;
        }

        if let Some(m) = captures(trail_re, ln)
            && has_letters(&m["name"], 2)
            && !is_noise(ln)
        {
            let mut name = clean_name(&m["name"]);
            let mut raw = ln.clone();
            if let Some((p, praw)) = pending.take()
                && starts_continuation(&name)
            {
                name = clean_name(&format!("{p} {name}"));
                raw = format!("{praw}\n{ln}");
            }
            if !is_junk_line(&name)
                && let Some(amount) = parse_amount(&m["amt"])
            {
                items.push(Item { name, amount, raw });
            }
            continue;
        }

        if matches(re!(amount_re!()), ln) {
            pending = None; // kwota bez rozpoznanej nazwy — nie zgadujemy
        } else if has_letters(ln, 2) && !is_noise(ln) && !is_junk_line(ln) {
            pending = Some(match pending {
                Some((p, praw)) => (format!("{p} {ln}"), format!("{praw}\n{ln}")),
                None => (ln.clone(), ln.clone()),
            });
        } else {
            pending = None;
        }
    }
    finish(items, total)
}

// ---- faktura --------------------------------------------------------------------------
fn row_re() -> &'static fancy_regex::Regex {
    re!(r"^\s*(\d{1,3})[.)]?\s+(\S.*)$")
}

/// (linie nagłówka tabeli, wiersze tabeli — każdy sklejony z zawinięć)
fn invoice_rows(lines: &[String]) -> (Vec<String>, Vec<String>) {
    let header_re = re!(r"(?i)^\s*Lp\b|Nazwa\s+(towaru|us[łl]ugi)");
    let end_re = re!(r"(?i)^\s*(razem|og[óo][łl]em|podsumowanie|do\s+zap[łl]aty|warto[śs][ćc]\s+(razem|brutto|sprzeda[żz]y\s+(razem|brutto))|kwota\s+nale[żz]no[śs]ci|w\s+tym|suma|zap[łl]acono|s[łl]ownie)\b");
    let hdr = lines.iter().position(|l| matches(header_re, l));
    let mut header = Vec::new();
    let mut rows: Vec<Vec<&str>> = Vec::new();
    let mut expected: Option<u32> = None;
    for ln in &lines[hdr.map_or(0, |h| h + 1)..] {
        if !rows.is_empty() && matches(end_re, ln) {
            break;
        }
        let number = captures(row_re(), ln).and_then(|c| c[1].parse::<u32>().ok());
        match number {
            Some(n) if (expected.is_none() && rows.is_empty()) || Some(n) == expected => {
                if expected.is_none() && hdr.is_none() && n != 1 {
                    continue;
                }
                rows.push(vec![ln]);
                expected = Some(n + 1);
            }
            _ => {
                if let Some(row) = rows.last_mut() {
                    row.push(ln);
                } else if hdr.is_some() {
                    header.push(ln.clone());
                }
            }
        }
    }
    (header, rows.iter().map(|r| r.join(" ")).collect())
}

struct Row {
    name: String,
    before: Vec<i64>,
    /// stawka VAT jako (mantysa, liczba miejsc) procentów
    rate: Option<(i128, u32)>,
    after: Vec<i64>,
}

fn split_row(row: &str) -> Row {
    let mut body = captures(row_re(), row).map_or_else(|| row.to_string(), |c| c[2].to_string());
    if body.contains('|') {
        // kolumny rozdzielone kreską: [kod |] nazwa | ...
        let mut cells: Vec<&str> = body.split('|').map(str::trim).collect();
        if cells.len() > 1 && !cells[0].contains(' ') {
            cells.remove(0); // pierwsza komórka to kod/indeks, nie nazwa
        }
        body = cells.into_iter().filter(|c| !c.is_empty()).collect::<Vec<_>>().join(" ");
    }
    let first = re!(amount_re!()).find(&body).ok().flatten();
    let name = first.map_or(body.as_str(), |m| &body[..m.start()]);
    let name = replace_all(
        re!(r"(?i)\s+\d+(?:[.,]\d+)?\s*(?:szt|sztuk|kg|g|l|m|m2|m3|op|opak|kpl|godz|usł|h)\.?\s*$"),
        name,
        "",
    );
    let tail = &body[name.len()..];
    let rate_re = re!(r"(?i)(\d{1,2}(?:[.,]\d+)?)\s*%|(?<!\w)(zw|np|oo)\.?(?!\w)");
    let (before, rate, after) = match captures(rate_re, tail) {
        Some(c) => {
            let whole = c.get(0).expect("match");
            let pct = c.get(1).map_or(Some((0, 0)), |p| decimal(&p.as_str().replace(',', ".")));
            (amounts(&tail[..whole.start()]), pct, amounts(&tail[whole.end()..]))
        }
        None => (amounts(tail), None, Vec::new()),
    };
    Row { name: clean_name(&name), before, rate, after }
}

fn with_vat(net: i64, (pct, scale): (i128, u32)) -> Option<i64> {
    let hundred = 10i128.checked_pow(scale + 2)?;
    let factor = hundred.checked_add(pct)?;
    to_cents((net as i128).checked_mul(factor)?, scale + 4)
}

fn parse_invoice(text: &str) -> Parsed {
    let lines = content_lines(text);
    let (header, rows) = invoice_rows(&lines);
    let rows: Vec<String> = rows.into_iter().filter(|r| matches(re!(amount_re!()), r)).collect();
    // sumy: kandydaci w kolejności priorytetu; zgodny z sumą pozycji wygrywa
    let total_res = [
        re!(r"(?i)nale[żz]no[śs]ci\s+og[óo][łl]em"),
        re!(r"(?i)(razem|og[óo][łl]em|warto[śs][ćc]|suma)\s+(do\s+zap[łl]aty\s+)?brutto|warto[śs][ćc]\s+brutto"),
        re!(r"(?i)^\s*(razem|og[óo][łl]em)\b"),
        re!(r"(?i)do\s+zap[łl]aty(?!\s*:?\s*(s[łl]ownie))"),
    ];
    let mut totals: Vec<i64> = Vec::new();
    for rx in total_res {
        for (i, ln) in lines.iter().enumerate() {
            // „Razem netto” to nie suma brutto
            if !matches(rx, ln) || (matches(re!(r"(?i)netto|\bvat\b"), ln) && !ln.to_lowercase().contains("brutto")) {
                continue;
            }
            if let Some(a) = last_amount(ln).or_else(|| lines.get(i + 1).and_then(|l| lone_amount(l)))
                && !totals.contains(&a)
            {
                totals.push(a);
            }
        }
    }
    let none = |totals: &[i64]| Parsed { items: Vec::new(), total: totals.first().copied(), consistent: false };
    if rows.is_empty() {
        return none(&totals);
    }

    // kandydackie zestawy kwot wierszy (strategie wyboru kolumny brutto)
    let split: Vec<Row> = rows.iter().map(|r| split_row(r)).collect();
    let column = |f: fn(&Row) -> Option<i64>| split.iter().map(f).collect::<Option<Vec<i64>>>();
    let before = column(|s| s.before.last().copied());
    let last = column(|s| s.after.last().or(s.before.last()).copied());
    let after = column(|s| s.after.first().or(s.before.last()).copied());
    let calc = column(|s| with_vat(*s.before.last()?, s.rate?));
    let header = header.join(" ").to_lowercase();
    let order = if header.contains("netto") && header.contains("brutto") {
        [last, calc, before, after]
    } else {
        [after, before, last, calc]
    };
    let mut best: Option<Vec<i64>> = None;
    for vals in order.into_iter().flatten() {
        if totals.contains(&sum(vals.iter().copied())) {
            best = Some(vals);
            break;
        }
        best.get_or_insert(vals);
    }
    let Some(best) = best else { return none(&totals) };
    let items: Vec<Item> = split
        .into_iter()
        .zip(best)
        .zip(rows)
        .filter(|((s, _), _)| !s.name.is_empty())
        .map(|((s, amount), raw)| Item { name: s.name, amount, raw })
        .collect();
    let items_sum = sum(items.iter().map(|i| i.amount));
    let total = totals
        .iter()
        .find(|&&t| items_sum.abs_diff(t) <= TOLERANCE as u64)
        .or(totals.first())
        .copied();
    finish(items, total)
}

// ---------------------------------------------------------------------------------------
/// Pozycje + suma z dokumentu, rodzaj rozpoznawany automatycznie.
pub fn parse_items(text: &str) -> Parsed {
    parse_items_kind(text, Kind::Auto)
}

pub fn parse_items_kind(text: &str, kind: Kind) -> Parsed {
    match kind {
        Kind::Receipt => parse_receipt(text),
        Kind::Invoice => parse_invoice(text),
        Kind::Auto => {
            let (first, second): (fn(&str) -> Parsed, fn(&str) -> Parsed) =
                if matches(re!(r"(?i)PARAGON\s+FISKAL|\bPTU\b"), text) {
                    (parse_receipt, parse_invoice)
                } else {
                    (parse_invoice, parse_receipt)
                };
            let res = first(text);
            if !res.items.is_empty() {
                return res;
            }
            let alt = second(text); // rozpoznanie rodzaju zawiodło — próbujemy drugiego parsera
            if alt.items.is_empty() { res } else { alt }
        }
    }
}

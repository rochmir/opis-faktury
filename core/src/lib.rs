//! Czysta logika Generatora Opisu Faktury (natywnie i wasm32). Opis API: `core/README.md`.
//! Port z `legacy/app/` (receipt.py, items.py, core/matheval.py, ocr.py, buyers.py).

pub mod buyers;
pub mod fuzz;
mod imgproc;
pub mod items;
pub mod matheval;
pub mod ocr;
pub mod receipt;
#[cfg(feature = "wasm")]
mod wasm;

pub use buyers::{Buyer, BuyerCheck, Source, check_buyer};
pub use items::{Item, Kind, Parsed, fmt_amount, is_junk_line, parse_amount, parse_items, parse_items_kind};
pub use matheval::{eval_amount, to_amount, to_float};
pub use ocr::{ReceiptNumber, find_receipt_number, merge_photos};
pub use receipt::{Rect, layout_receipts, process_receipt};

/// Błąd z komunikatem do pokazania użytkownikowi (odpowiednik `UserError`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Error(pub String);

impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for Error {}

pub(crate) fn err<T>(msg: impl Into<String>) -> Result<T, Error> {
    Err(Error(msg.into()))
}

/// `re!(r"...")` — wyrażenie regularne kompilowane raz (fancy-regex: ma lookaround jak Python).
macro_rules! re {
    ($p:expr) => {{
        static R: std::sync::LazyLock<fancy_regex::Regex> =
            std::sync::LazyLock::new(|| fancy_regex::Regex::new($p).expect("regex"));
        &*R
    }};
}
pub(crate) use re;

/// Przekroczenie limitu backtrackingu traktujemy jak brak dopasowania.
pub(crate) fn matches(r: &fancy_regex::Regex, s: &str) -> bool {
    r.is_match(s).unwrap_or(false)
}

pub(crate) fn captures<'t>(r: &fancy_regex::Regex, s: &'t str) -> Option<fancy_regex::Captures<'t>> {
    r.captures(s).ok().flatten()
}

pub(crate) fn replace_all(r: &fancy_regex::Regex, s: &str, with: &str) -> String {
    r.replace_all(s, with).into_owned()
}

/// Jak `str.splitlines()` w Pythonie.
pub(crate) fn split_lines(text: &str) -> Vec<String> {
    let text = text.replace("\r\n", "\n");
    let mut lines: Vec<String> = text
        .split(['\n', '\r', '\x0b', '\x0c', '\x1c', '\x1d', '\x1e', '\u{85}', '\u{2028}', '\u{2029}'])
        .map(str::to_string)
        .collect();
    if lines.last().is_some_and(String::is_empty) {
        lines.pop();
    }
    lines
}

use std::io::Write;
use std::path::Path;

use base64::Engine;
use serde::Serialize;
use serde_json::Value;

use crate::Result;

#[macro_export]
macro_rules! log {
    ($($arg:tt)*) => {
        eprintln!("{} opisfv: {}", $crate::util::now("%Y-%m-%d %H:%M:%S"), format_args!($($arg)*))
    };
}

/// Czas lokalny (strefa z `TZ`) w podanym formacie.
pub fn now(format: &str) -> String {
    chrono::Local::now().format(format).to_string()
}

pub fn random_bytes<const N: usize>() -> [u8; N] {
    let mut buf = [0u8; N];
    getrandom::fill(&mut buf).expect("brak źródła losowości");
    buf
}

/// Jak `secrets.token_urlsafe(N)`.
pub fn token_urlsafe<const N: usize>() -> String {
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(random_bytes::<N>())
}

pub fn token_hex<const N: usize>() -> String {
    random_bytes::<N>().iter().map(|b| format!("{b:02x}")).collect()
}

/// Zapis atomowy: plik tymczasowy + podmiana.
pub fn write_atomic(path: &Path, data: &[u8]) -> Result<()> {
    let mut tmp = path.as_os_str().to_owned();
    tmp.push(".tmp");
    std::fs::File::create(&tmp)?.write_all(data)?;
    std::fs::rename(&tmp, path)?;
    Ok(())
}

/// JSON z wcięciami, bez escapowania znaków spoza ASCII.
pub fn pretty(value: &impl Serialize, indent: &[u8]) -> Result<Vec<u8>> {
    let mut out = Vec::new();
    let formatter = serde_json::ser::PrettyFormatter::with_indent(indent);
    value.serialize(&mut serde_json::Serializer::with_formatter(&mut out, formatter))?;
    Ok(out)
}

/// Grupa = maska ACL: dostęp dla admina hosta.
pub fn group_writable(path: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o660));
    }
}

pub fn read_json(path: &Path) -> Option<Value> {
    serde_json::from_slice(&std::fs::read(path).ok()?).ok()
}

/// Nazwa pliku / katalogu: tylko litery, cyfry i `_@.+-`.
pub fn safe_name(text: &str, limit: usize) -> String {
    let mut out = String::new();
    let mut replaced = false;
    for c in text.chars() {
        if c.is_alphanumeric() || "_@.+-".contains(c) {
            out.push(c);
            replaced = false;
        } else if !replaced {
            out.push('_');
            replaced = true;
        }
    }
    let name: String = out.trim_matches(['.', '_']).chars().take(limit).collect();
    if name.is_empty() { "x".into() } else { name }
}

pub fn truncate(text: &str, limit: usize) -> String {
    text.chars().take(limit).collect()
}

/// Białe znaki zwinięte do pojedynczych spacji.
pub fn squash_spaces(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

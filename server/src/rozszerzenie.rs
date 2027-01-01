//! Paczka ZIP rozszerzenia przeglądarki z wpisanym adresem tej instalacji.

use std::path::Path;

use crate::{Error, Result};

const PLACEHOLDER: &str = "__APP__";

/// Pliki z katalogu `dir` (bez podkatalogów, więc bez testów).
pub fn zip(dir: &Path, app_url: &str) -> Result<Vec<u8>> {
    let origin = url::Url::parse(app_url)
        .ok()
        .filter(|u| matches!(u.scheme(), "http" | "https") && u.has_host())
        .ok_or_else(|| Error::new(503, "Administrator musi ustawić APP_URL, żeby rozszerzenie znało adres aplikacji."))?
        .origin()
        .ascii_serialization();
    let mut files = Vec::new();
    for entry in std::fs::read_dir(dir)? {
        let entry = entry?;
        if entry.file_type()?.is_file() {
            files.push((entry.file_name().to_string_lossy().into_owned(), std::fs::read(entry.path())?));
        }
    }
    files.sort();
    let manifest = files.iter_mut().find(|f| f.0 == "manifest.json").ok_or_else(|| Error::internal("brak manifest.json rozszerzenia"))?;
    manifest.1 = String::from_utf8_lossy(&manifest.1).replace(PLACEHOLDER, &origin).into_bytes();
    Ok(store(&files))
}

/// ZIP bez kompresji: kilka małych plików, data stała (1980-01-01).
fn store(files: &[(String, Vec<u8>)]) -> Vec<u8> {
    let (mut out, mut directory) = (Vec::new(), Vec::new());
    for (name, data) in files {
        let offset = out.len() as u32;
        let size = (data.len() as u32).to_le_bytes();
        // Wspólna część obu nagłówków: wersja 2.0, nazwy UTF-8, bez kompresji, data, CRC, rozmiary, długości.
        let mut common = vec![20, 0, 0, 8, 0, 0, 0, 0, 0x21, 0];
        common.extend(crc32fast::hash(data).to_le_bytes());
        common.extend(size);
        common.extend(size);
        common.extend((name.len() as u16).to_le_bytes());
        common.extend([0, 0]);
        out.extend(b"PK\x03\x04");
        out.extend(&common);
        out.extend(name.as_bytes());
        out.extend(data);
        directory.extend(b"PK\x01\x02\x14\x00");
        directory.extend(&common);
        directory.extend([0; 10]); // komentarz, dysk, atrybuty
        directory.extend(offset.to_le_bytes());
        directory.extend(name.as_bytes());
    }
    let (count, start) = ((files.len() as u16).to_le_bytes(), out.len() as u32);
    out.extend(&directory);
    out.extend(b"PK\x05\x06\0\0\0\0");
    out.extend(count);
    out.extend(count);
    out.extend((directory.len() as u32).to_le_bytes());
    out.extend(start.to_le_bytes());
    out.extend([0, 0]);
    out
}

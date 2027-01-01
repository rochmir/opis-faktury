//! Paczka rozszerzenia: adres aplikacji w manifeście, bez testów, tylko po zalogowaniu.
mod common;

use common::*;

const EXT: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../extension");

#[tokio::test]
async fn zip_has_app_address() {
    let s = server(&[("EXT_DIR", EXT), ("APP_URL", "https://vatra.example.com/")]);
    assert_eq!(s.anon().get("/rozszerzenie.zip").await.status, 401);
    let reply = s.as_user(USER).get("/rozszerzenie.zip").await;
    assert_eq!((reply.status, reply.header("content-type")), (200, "application/zip"));
    let text = reply.text();
    assert!(reply.body.starts_with(b"PK\x03\x04") && text.contains("\"https://vatra.example.com/*\""));
    assert!(text.contains("tlo.js") && !text.contains("__APP__") && !text.contains("atrapa.mjs"));
}

#[tokio::test]
async fn missing_app_url_is_explained() {
    let s = server(&[("EXT_DIR", EXT)]);
    let reply = s.as_user(USER).get("/rozszerzenie.zip").await;
    assert_eq!(reply.status, 503);
    assert!(reply.text().contains("APP_URL"));
}

//! Część serwerowa `legacy/tests/test_buyers.py` (porównywanie z dokumentem testuje `core`).

mod common;

use common::*;
use serde_json::{Value, json};

const NIP: &str = "5271234567";

fn nip() -> String {
    let prefix = &NIP[..9];
    let total: u32 = prefix.bytes().zip([6, 5, 7, 2, 3, 4, 5, 6, 7]).map(|(b, w)| u32::from(b - b'0') * w).sum();
    format!("{prefix}{}", total % 11)
}

fn data() -> Value {
    json!({"name": "Związek Harcerstwa Rzeczypospolitej", "street": "ul. Felczaka 17/U1",
           "postal_code": "00-001", "city": "Warszawa", "nip": nip()})
}

#[tokio::test]
async fn invalid_data_is_400() {
    let s = server(&[]);
    let mut admin = s.as_user(ADMIN);
    for (field, value, message) in [
        ("nip", "1234567890".to_string(), "NIP"),
        ("nip", String::new(), "wymagane"),
        ("postal_code", "00001".into(), "Kod pocztowy"),
        ("name", " ".into(), "wymagane"),
        ("street", "Felczaka".into(), "numerem"),
        ("city", "x".repeat(200), "za długie"),
    ] {
        let mut body = data();
        body[field] = json!(value);
        let r = admin.post("/api/admin/buyers", body).await;
        assert_eq!(r.status, 400, "{field}");
        assert!(r.json()["detail"].as_str().unwrap().contains(message), "{}", r.text());
    }
}

#[tokio::test]
async fn crud_permissions_and_selection() {
    let s = server(&[]);
    let (mut admin, mut user) = (s.as_user(ADMIN), s.as_user(USER));
    assert_eq!(user.post("/api/admin/buyers", data()).await.status, 403);
    let mut spaced = data();
    spaced["nip"] = json!(format!("PL {}-{}", &nip()[..3], &nip()[3..]));
    let r = admin.post("/api/admin/buyers", spaced).await;
    assert_eq!(r.status, 200, "{}", r.text());
    let buyer = r.json();
    assert_eq!(buyer["nip"], nip());
    let id = buyer["id"].as_str().unwrap().to_string();
    assert_eq!(id.len(), 8);
    assert_eq!(admin.post("/api/admin/buyers", data()).await.status, 400);
    let path = format!("/api/admin/buyers/{id}");
    assert_eq!(user.put(&path, data()).await.status, 403);
    assert_eq!(user.delete(&path).await.status, 403);
    assert_eq!(user.get("/api/buyers").await.json(), json!({"items": [buyer], "selected": ""}));
    let mut moved = data();
    moved["city"] = json!("Kraków");
    let r = admin.put(&path, moved).await.json();
    assert_eq!((&r["city"], &r["id"]), (&json!("Kraków"), &json!(id)));
    assert_eq!(admin.put("/api/admin/buyers/nie-ma", data()).await.status, 404);

    assert_eq!(user.put("/api/settings", json!({"buyer_id": "zly-id"})).await.status, 400);
    assert_eq!(user.put("/api/settings", json!({"buyer_id": id})).await.json()["buyer_id"], id);
    assert_eq!(user.get("/api/buyers").await.json()["selected"], id);
    assert_eq!(admin.delete(&path).await.status, 200);
    assert_eq!(admin.delete(&path).await.status, 404);
    assert_eq!(user.get("/api/buyers").await.json(), json!({"items": [], "selected": ""}));
    assert_eq!(user.put("/api/settings", json!({"buyer_id": ""})).await.json()["buyer_id"], "");
}

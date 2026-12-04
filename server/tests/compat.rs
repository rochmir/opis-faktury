//! Zgodność z danymi wytworzonymi przez kod Pythona (`fixtures/gen_fixtures.py`).

mod common;

use std::path::Path;
use std::sync::Arc;

use chrono::NaiveDate;
use common::*;
use opis_server::{catmemory, service, session, util};
use serde_json::{Value, json};

fn fixtures() -> &'static Path {
    Path::new(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures"))
}

fn oracle() -> Value {
    util::read_json(&fixtures().join("oracle.json")).unwrap()
}

fn copy(from: &Path, to: &Path) {
    std::fs::create_dir_all(to).unwrap();
    for entry in std::fs::read_dir(from).unwrap() {
        let entry = entry.unwrap();
        let target = to.join(entry.file_name());
        if entry.file_type().unwrap().is_dir() {
            copy(&entry.path(), &target);
        } else {
            std::fs::copy(entry.path(), target).unwrap();
        }
    }
}

/// Serwer na kopii `DATA_DIR` z Pythona. Sesja w fixture jest ważna 876000 h.
fn python_server() -> Server {
    let dir = Arc::new(TempDir::new());
    copy(&fixtures().join("py"), &dir.0);
    server_in(dir, &[("SESSION_HOURS", "876000")])
}

#[tokio::test]
async fn python_passwords_and_users_file() {
    let s = python_server();
    assert!(s.app.users.verify("DRUH@example.com ", "zażółć-gęślą-jaźń").unwrap());
    assert!(!s.app.users.verify(USER, "złe-hasło-123").unwrap());
    let mut c = s.anon();
    let r = c.post("/auth/login", json!({"email": ADMIN, "password": "haslo-admina-123"})).await;
    assert_eq!(r.status, 200);
    assert_eq!(c.get("/auth/me").await.json()["role"], "admin");
    // parametry Argon2 jak w argon2-cffi — bez ponownego haszowania, plik nietknięty
    let before = std::fs::read_to_string(fixtures().join("py/users.json")).unwrap();
    assert_eq!(std::fs::read_to_string(s.dir.0.join("users.json")).unwrap(), before);
    // zapis zachowuje nieznane pola (dawne tokeny urządzeń) i układ pliku
    s.app.users.update_profile(ADMIN, Some("U"), None).unwrap();
    let after = std::fs::read_to_string(s.dir.0.join("users.json")).unwrap();
    assert_eq!(after, before.replacen("\"unit\": \"\"", "\"unit\": \"U\"", 1));
    assert!(after.contains("\"tokens\""));
    assert!(c.get("/api/admin/users").await.json().as_array().unwrap().iter().all(|u| u.get("tokens").is_none()));
}

#[tokio::test]
async fn python_session_cookie_is_accepted() {
    let s = python_server();
    let cookie = oracle()["cookie"].as_str().unwrap().to_string();
    let mut c = s.anon();
    c.cookie = Some(cookie.clone());
    assert_eq!(c.get("/auth/me").await.json()["email"], USER);
    // zepsuty podpis i inny klucz → brak sesji
    c.cookie = Some(format!("{}x", &cookie[..cookie.len() - 1]));
    assert_eq!(c.get("/auth/me").await.status, 401);
    assert!(session::unsign("inny-klucz", &cookie, i64::MAX, session::unix_time()).is_none());
    // nasz podpis ma ten sam format: ten sam czas i dane → ten sam podpis
    let data = session::unsign(&s.app.secret, &cookie, i64::MAX, session::unix_time()).unwrap();
    let signed = session::sign(&s.app.secret, &data, 1_800_000_000);
    assert_eq!(session::unsign(&s.app.secret, &signed, 10, 1_800_000_005), Some(data));
    assert!(session::unsign(&s.app.secret, &signed, 10, 1_800_000_011).is_none());
    // klucz z pliku został użyty, nie wygenerowany na nowo
    assert_eq!(s.app.secret, std::fs::read_to_string(fixtures().join("py/secret_key")).unwrap());
}

#[tokio::test]
async fn python_profile_history_buyers_dataset() {
    let s = python_server();
    let buyer = oracle()["buyer_id"].clone();
    let mut c = s.as_user(USER);
    let settings = c.get("/api/settings").await.json();
    assert_eq!(settings["refundacja"], "Tak, dla Zosi");
    assert_eq!(settings["buyer_id"], buyer);
    let meta = c.get("/api/meta").await.json();
    assert_eq!(meta["invoice_count"], 2);
    assert_eq!(meta["recent_units"], json!(["Dla Harcerzy z V ŚDH", "V ŚDH Patria"]));
    let mat = meta["categories"].as_array().unwrap().iter().find(|c| c["key"] == "MAT").unwrap();
    assert_eq!(mat["descriptions"], json!(["Zbiórka"]));
    assert_eq!(
        c.get("/api/invoices?q=319").await.json(),
        json!([{"nr": "WH/319090/2026", "link": "https://drive.google.com/b,c"}])
    );
    assert_eq!(c.get("/api/invoices?q=%C5%82%C3%B3d%C5%BA").await.json()[0]["nr"], "FV/ŁÓDŹ/1");
    let history = c.get("/api/history").await.json();
    assert_eq!(history[0]["invoice_number"], "FV/1/2026");
    assert_eq!(history[0]["total"], 15.0);
    let stats = c.get("/api/stats").await.json();
    assert_eq!((stats["count"].clone(), stats["sum"].clone()), (json!(1), json!(15.0)));
    let buyers = c.get("/api/buyers").await.json();
    assert_eq!(buyers["selected"], buyer);
    assert_eq!(buyers["items"][0]["nip"], "1234563218");
    assert_eq!(buyers["items"][0]["city"], "Łódź");
    let dataset = s.as_user(ADMIN).get("/api/admin/dataset.jsonl").await;
    assert!(dataset.text().contains("\"invoice_number\":\"FV/1/2026\""), "{}", dataset.text());

    // nowy wpis dopisuje się do starej historii i starych liczników
    let doc = history[0]["doc"].clone();
    assert_eq!(c.post("/api/documents", doc.clone()).await.status, 200);
    let history = c.get("/api/history").await.json();
    assert_eq!(history.as_array().unwrap().len(), 2);
    // `doc` w historii ma te same pola w tej samej kolejności co z Pythona
    let keys = |v: &Value| v.as_object().unwrap().keys().cloned().collect::<Vec<_>>();
    assert_eq!(keys(&history[0]["doc"]), keys(&history[1]["doc"]));
    assert_eq!(keys(&history[0]), keys(&history[1]));
    let stored = util::read_json(&s.dir.0.join("uzytkownicy/druh@example.com/ustawienia.json")).unwrap();
    assert_eq!(stored["category_descriptions"]["MAT"]["Zbiórka"], 2);
    assert_eq!(stored["theme"], "light");
}

#[test]
fn python_category_database() {
    let s = python_server();
    let memory = &s.app.memory;
    let stats = memory.stats().unwrap();
    assert_eq!(
        stats,
        json!({"total": 3, "verified": 2, "pending": 1, "rejected": 0, "admin_refs": 2, "with_embedding": 3})
    );
    let hit = memory.lookup("CHLEB ZYTNI").unwrap().unwrap();
    assert_eq!((hit.category.as_str(), hit.method, hit.matched_name.as_str()), ("ZYW", "exact", "Chleb żytni A"));
    assert_eq!(memory.lookup("ptu a 23%").unwrap().unwrap().category, "POMIN");
    let pending = memory.pending(10, 0).unwrap();
    assert_eq!(pending[0]["name"], "Pilarka spalinowa");
    assert_eq!(pending[0]["user"], USER);
    memory.resolve(pending[0]["id"].as_i64().unwrap(), ADMIN, Some("WYP")).unwrap();
    assert_eq!(memory.lookup("pilarka spalinowa").unwrap().unwrap().category, "WYP");
}

#[test]
fn same_results_as_python_helpers() {
    let o = oracle();
    let pairs = |key: &str| o[key].as_array().unwrap().clone();
    for p in pairs("normalize") {
        assert_eq!(catmemory::normalize(p[0].as_str().unwrap()), p[1].as_str().unwrap(), "{p}");
    }
    for p in pairs("token_sort") {
        let (a, b) = (catmemory::normalize(p[0].as_str().unwrap()), catmemory::normalize(p[1].as_str().unwrap()));
        let score = catmemory::token_sort_ratio(&a, &b);
        assert!((score - p[2].as_f64().unwrap()).abs() < 1e-9, "{p}: {score}");
    }
    for p in pairs("safe_name") {
        assert_eq!(util::safe_name(p[0].as_str().unwrap(), 120), p[1].as_str().unwrap(), "{p}");
    }
    for p in pairs("filename") {
        assert_eq!(service::output_filename(p[0].as_str().unwrap()), p[1].as_str().unwrap(), "{p}");
    }
    for p in pairs("sheet") {
        assert_eq!(service::sheet_export_url(p[0].as_str().unwrap()).ok().as_deref(), p[1].as_str(), "{p}");
    }
}

/// Dane szablonu identyczne z `service._context` + normalizacją `latexgen`.
#[test]
fn same_template_context_as_python() {
    for case in oracle()["context"].as_array().unwrap() {
        let doc: service::DocumentIn = serde_json::from_value(case["input"].clone()).unwrap();
        // fixture powstał 2026-12-04 — to „dzisiaj” dla pól bez daty
        let today: NaiveDate = case["context"]["options"]["DATA_WPLYWU"]
            .as_str()
            .filter(|_| case["input"]["data_wplywu"].is_null())
            .map_or("2026-12-04", |d| d)
            .parse()
            .unwrap();
        assert_eq!(service::context(&doc, today).unwrap(), case["context"], "{}", case["input"]);
    }
}

/// Przypadki z `legacy/tests/test_invoice_db.py`.
#[test]
fn invoice_db_search() {
    let mut csv = String::from("Numer faktury,Link do pliku\nWH/319090/2026,link-a\nWH/319121/2026,link-b\n2026/007/12368,link-c\n1002283449,link-d\n");
    for i in 0..50 {
        csv.push_str(&format!("FV/{i:04}/2026,x\n"));
    }
    let db = opis_server::profiles::InvoiceDb::parse(csv.as_bytes()).unwrap();
    assert!(db.search("wh", 30).is_empty());
    let hits: Vec<&str> = db.search("wh/319", 30).into_iter().map(|(nr, _)| nr).collect();
    assert_eq!(hits, ["WH/319090/2026", "WH/319121/2026"]);
    assert_eq!(db.search("FV/", 10).len(), 10);
    assert_eq!(db.search("  1002283449 ", 30), [("1002283449", "link-d")]);
    assert!(db.search("brak", 30).is_empty());
}

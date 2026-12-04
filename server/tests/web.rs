//! Przypadki z `legacy/tests/test_web.py` i `test_invoice_db.py` (oraz profile z `test_accounts.py`).

mod common;

use chrono::NaiveDate;
use common::*;
use opis_server::profiles::InvoiceDb;
use opis_server::{service, session};
use serde_json::{Value, json};

fn doc() -> Value {
    json!({"unit": "Dla Harcerzy z X DH \"Patria\"", "invoice_number": "FV/12/2026",
           "categories": [{"key": "MAT", "cel": "Zbiórki & zajęć 100%", "kwota": "10+2,5"}],
           "refundacja": "Nie dotyczy", "has_attachment": true, "source_text": "Faktura", "source": "pdf_text"})
}

#[tokio::test]
async fn pages_and_api_require_login() {
    let s = server(&[]);
    let mut c = s.anon();
    let r = c.get("/").await;
    assert_eq!((r.status, r.header("location")), (303, "/login"));
    for path in ["/api/meta", "/api/settings", "/api/invoices?q=abc", "/api/buyers", "/api/history"] {
        assert_eq!(c.get(path).await.status, 401, "{path}");
    }
    assert_eq!(c.post("/api/documents", doc()).await.status, 401);
    assert_eq!(c.post("/api/ai/categorize", json!({"source": "text", "text": "x"})).await.status, 401);
    // HTTP Basic już nie istnieje
    let basic = [("authorization", "Basic ZHJ1aEBleGFtcGxlLmNvbTpoYXNsby1kby10ZXN0b3ctMQ==")];
    assert_eq!(c.send_with("GET", "/api/meta", "", vec![], &basic).await.status, 401);
}

#[tokio::test]
async fn removed_endpoints_are_gone() {
    let s = server(&[]);
    let mut c = s.as_user(USER);
    for path in [
        "/api/generate", "/api/generate-with-invoice", "/api/receipt/scan", "/api/receipt/preview", "/auth/token",
        "/api/buyer/check", "/api/invoices/import",
    ] {
        assert!([404, 405].contains(&c.post(path, json!({})).await.status), "{path}");
    }
    assert_eq!(c.get("/auth/tokens").await.status, 404);
}

#[tokio::test]
async fn static_files_and_security_headers() {
    let s = server(&[]);
    let web = s.dir.0.join("web");
    std::fs::create_dir_all(web.join("pkg")).unwrap();
    std::fs::write(web.join("index.html"), "<p>app</p>").unwrap();
    std::fs::write(web.join("login.html"), "<p>login</p>").unwrap();
    std::fs::write(web.join("pkg/opis_core_bg.wasm"), b"\0asm").unwrap();
    std::fs::write(web.join("pkg/opis_core.js"), "export{}").unwrap();
    std::fs::write(s.dir.0.join("tajne.txt"), "tajne").unwrap();
    let mut c = s.anon();
    let r = c.get("/login").await;
    assert_eq!((r.status, r.text().as_str(), r.header("cache-control")), (200, "<p>login</p>", "no-cache"));
    let csp = r.header("content-security-policy");
    assert!(csp.contains("default-src 'self'") && csp.contains("'wasm-unsafe-eval'") && csp.contains("worker-src 'self' blob:"));
    assert!(!csp.contains("cloudflare"));
    assert_eq!(r.header("x-content-type-options"), "nosniff");
    let r = c.get("/static/pkg/opis_core_bg.wasm").await;
    assert_eq!((r.status, r.header("content-type"), r.header("cache-control")), (200, "application/wasm", "no-cache"));
    assert!(c.get("/static/pkg/opis_core.js").await.header("content-type").contains("javascript"));
    for path in ["/static/../tajne.txt", "/static/%2e%2e/tajne.txt", "/static/..%2ftajne.txt"] {
        let r = c.get(path).await;
        assert!(r.status != 200 && !r.text().contains("tajne"), "{path}");
    }
    assert_eq!(s.as_user(USER).get("/").await.text(), "<p>app</p>");
    assert_eq!(s.as_user(USER).get("/login").await.header("location"), "/");
    assert_eq!(c.get("/healthz").await.json(), json!({"ok": true}));
}

#[tokio::test]
async fn login_wrong_password_and_rate_limit() {
    let s = server(&[]);
    let mut c = s.anon();
    let login = |email: &str, password: &str| json!({"email": email, "password": password});
    assert_eq!(c.post("/auth/login", login("nikt@example.com", "zle")).await.status, 401);
    for _ in 0..session::MAX_FAILURES {
        assert_eq!(c.post("/auth/login", login(USER, "zle")).await.status, 401);
    }
    assert_eq!(c.post("/auth/login", login(USER, PW)).await.status, 429);
}

#[tokio::test]
async fn session_cookie_logout_and_removed_user() {
    let s = server(&[]);
    let mut c = s.anon();
    let r = c.post("/auth/login", json!({"email": " DRUH@example.com", "password": PW})).await;
    assert_eq!(r.json(), json!({"email": USER}));
    let cookie = r.header("set-cookie");
    assert!(cookie.ends_with("; path=/; Max-Age=43200; httponly; samesite=strict")
            || cookie.contains("; path=/; Max-Age=43200; httponly; samesite=strict"), "{cookie}");
    assert_eq!(c.get("/auth/me").await.json()["email"], USER);
    c.post("/auth/logout", json!({})).await;
    assert_eq!(c.get("/auth/me").await.status, 401);
    let mut c = s.as_user(USER);
    s.app.users.remove(USER).unwrap();
    assert_eq!(c.get("/auth/me").await.status, 401);
}

#[tokio::test]
async fn secure_cookie_by_default() {
    let s = server(&[("COOKIE_SECURE", "1")]);
    let mut c = s.anon();
    let r = c.post("/auth/login", json!({"email": USER, "password": PW})).await;
    assert!(r.header("set-cookie").ends_with("; secure"));
}

#[tokio::test]
async fn json_endpoints_reject_form_content_type() {
    let s = server(&[]);
    let mut c = s.as_user(USER);
    let r = c.send("PUT", "/api/settings", "text/plain", br#"{"refundacja":"x"}"#.to_vec()).await;
    assert_eq!(r.status, 422);
}

#[tokio::test]
async fn meta_and_calc() {
    let s = server(&[]);
    let mut c = s.as_user(USER);
    let meta = c.get("/api/meta").await.json();
    let keys: Vec<&str> = meta["categories"].as_array().unwrap().iter().map(|c| c["key"].as_str().unwrap()).collect();
    assert!(["WYP", "MAT", "KAC"].iter().all(|k| keys.contains(k)));
    assert!(meta["forma_zwrotu"].as_array().unwrap().contains(&json!("nie dotyczy")));
    // nowe konto: jednostka z rejestracji
    assert_eq!(meta["recent_units"], json!(["V ŚDH"]));
    assert_eq!(meta["defaults"]["unit"], "V ŚDH");
    assert!(meta["defaults"].get("arkusz").is_none());
    assert_eq!(c.post("/api/calc", json!({"expr": "12,50+7*2"})).await.json(), json!({"value": "26,50"}));
    assert_eq!(c.post("/api/calc", json!({"expr": "nie dotyczy"})).await.json(), json!({"value": "nie dotyczy"}));
}

#[tokio::test]
async fn settings_roundtrip_and_old_keys() {
    let s = server(&[]);
    let mut c = s.as_user(USER);
    let r = c.put("/api/settings", json!({"refundacja": "Tak", "forma_zwrotu": "coś złego", "ksef": "stary"})).await;
    assert_eq!(r.status, 200);
    assert_eq!((&r.json()["refundacja"], &r.json()["forma_zwrotu"]), (&json!("Tak"), &json!("nie dotyczy")));
    assert!(r.json().get("ksef").is_none());
    let p = s.app.profile(USER).unwrap();
    p.state.lock().unwrap().config.insert("ksef".into(), json!("KSEF-STARE"));
    assert!(c.get("/api/settings").await.json().get("ksef").is_none());
    assert!(c.get("/api/meta").await.json()["defaults"].get("ksef").is_none());
}

#[tokio::test]
async fn settings_and_invoice_db_are_per_user() {
    let s = server(&[]);
    let (mut admin, mut druh) = (s.as_user(ADMIN), s.as_user(USER));
    admin.put("/api/settings", json!({"refundacja": "REF-ADMINA"})).await;
    assert_eq!(druh.get("/api/settings").await.json()["refundacja"], "Nie dotyczy");
    assert_eq!(admin.get("/api/settings").await.json()["refundacja"], "REF-ADMINA");
    let csv = b"Numer faktury,Link do pliku\nFV/ADMIN/1,https://drive.google.com/a\n";
    service::import_csv(&*s.app.profile(ADMIN).unwrap(), csv).unwrap();
    assert_eq!(admin.get("/api/invoices?q=ADMIN").await.json()[0]["nr"], "FV/ADMIN/1");
    assert_eq!(druh.get("/api/invoices?q=ADMIN").await.json(), json!([]));
    assert_eq!(druh.get("/api/meta").await.json()["invoice_count"], 0);
}

#[tokio::test]
async fn sheet_sync_and_search() {
    let s = server(&[]);
    *s.net.sheet.lock().unwrap() =
        "\u{feff}Numer faktury,Link do pliku\nWH/319090/2026,https://drive.google.com/x\n".into();
    let mut c = s.as_user(USER);
    c.put("/api/settings", json!({"arkusz": "https://docs.google.com/spreadsheets/d/AbC/edit"})).await;
    let r = c.post("/api/invoices/sync", json!({})).await;
    assert_eq!((r.status, &r.json()["count"]), (200, &json!(1)));
    assert_ne!(r.json()["last_update"], "Nigdy");
    assert_eq!(*s.net.fetched.lock().unwrap(), ["https://docs.google.com/spreadsheets/d/AbC/export?format=csv"]);
    assert_eq!(
        c.get("/api/invoices?q=319").await.json(),
        json!([{"nr": "WH/319090/2026", "link": "https://drive.google.com/x"}])
    );
    *s.net.sheet.lock().unwrap() = b"a,b\n1,2\n".to_vec();
    assert_eq!(c.post("/api/invoices/sync", json!({})).await.status, 400);
    c.put("/api/settings", json!({"arkusz": "https://evil.com/spreadsheets/d/x"})).await;
    assert_eq!(c.post("/api/invoices/sync", json!({})).await.status, 400);
}

#[test]
fn invoice_search() {
    let mut db = InvoiceDb::default();
    for (nr, link) in [("WH/319090/2026", "a"), ("WH/319121/2026", "b"), ("2026/007/12368", "c"), ("1002283449", "d")] {
        db.entries.insert(nr.into(), link.into());
    }
    assert!(db.search("wh", 30).is_empty());
    assert_eq!(db.search("wh/319", 30).len(), 2);
    assert_eq!(db.search("202", 2).len(), 2);
}

#[tokio::test]
async fn document_returns_context_and_remembers() {
    let s = server(&[]);
    let mut c = s.as_user(USER);
    let r = c.post("/api/documents", doc()).await;
    assert_eq!(r.status, 200, "{}", r.text());
    let body = r.json();
    assert_eq!(body["ok"], true);
    let context = &body["context"];
    assert_eq!(context["unit"], "DLA HARCERZY Z X DH \"PATRIA\"");
    assert_eq!(context["categories"][0]["kwota"], "12,50");
    assert_eq!(context["categories"][0]["static_text"], "MATERIAŁY ZAKUPIONO I ZUŻYTO W CELU: ");
    assert_eq!(context["categories"][0]["cel"], "Zbiórki & zajęć 100%"); // bez escapowania — dane, nie źródło
    assert_eq!(context["filename"], "FV-12-2026-opisany.pdf");
    let meta = c.get("/api/meta").await.json();
    let mat = meta["categories"].as_array().unwrap().iter().find(|c| c["key"] == "MAT").unwrap().clone();
    assert!(mat["descriptions"].as_array().unwrap().contains(&json!("Zbiórki & zajęć 100%")));
    assert_eq!(meta["recent_units"][0], "Dla Harcerzy z X DH \"Patria\"");
    let history = c.get("/api/history").await.json();
    assert_eq!(history[0]["with_invoice"], true);
    assert!(history[0]["doc"].get("source_text").is_none() && history[0]["doc"].get("has_attachment").is_none());
    // bez zgody nic nie trafia do zbioru
    assert!(!s.app.profiles.user_dir(USER).join("zbior").exists());
}

#[tokio::test]
async fn document_validation() {
    let s = server(&[]);
    let mut c = s.as_user(USER);
    let with = |key: &str, value: Value| {
        let mut d = doc();
        d[key] = value;
        d
    };
    for (body, status, message) in [
        (with("categories", json!([{"key": "XXX", "cel": "a", "kwota": "1"}])), 400, "Nieznana kategoria"),
        (with("categories", json!([{"key": "POMIN", "cel": "a", "kwota": "1"}])), 400, "Nieznana kategoria"),
        (with("unit", json!("  ")), 400, "odbiorcy"),
        (with("forma_korekty", json!("blik")), 400, "korekty"),
        (with("uwagi", json!("x".repeat(1001))), 422, "uwagi"),
        (with("data_wplywu", json!("wczoraj")), 422, "Niepoprawne"),
    ] {
        let r = c.post("/api/documents", body).await;
        assert_eq!(r.status, status, "{}", r.text());
        assert!(r.json()["detail"].as_str().unwrap().contains(message), "{}", r.text());
    }
    assert_eq!(c.get("/api/history").await.json(), json!([]));
}

#[test]
fn optional_blocks() {
    let today: NaiveDate = "2026-05-05".parse().unwrap();
    let blocks = |changes: Value| {
        let mut d = doc();
        d.as_object_mut().unwrap().extend(changes.as_object().unwrap().clone());
        service::context(&serde_json::from_value(d).unwrap(), today).unwrap()["optional_blocks"].clone()
    };
    assert_eq!(blocks(json!({})), json!([]));
    assert_eq!(blocks(json!({"data_wplywu": "2026-05-05"})), json!([]));
    assert_eq!(blocks(json!({"data_wplywu": "2026-05-01"})), json!(["DATA_WPLYWU"]));
    assert_eq!(blocks(json!({"refundacja": "Zosia", "forma_zwrotu": "gotówką"})), json!(["FORMA_ZWROTU", "ZWROT_GOTOWKA"]));
    assert_eq!(blocks(json!({"forma_zwrotu": "gotówką"})), json!([])); // bez refundacji
    assert_eq!(blocks(json!({"kwota_15": "5", "poz_bank": "7"})), json!(["KWOTA_15", "KWOTA_BANK"]));
}

#[tokio::test]
async fn history_stats_and_admin_views() {
    let s = server(&[]);
    let (mut druh, mut admin) = (s.as_user(USER), s.as_user(ADMIN));
    let doc = json!({"unit": "V ŚDH", "invoice_number": "FV/1",
        "categories": [{"key": "MAT", "cel": "Opis druha", "kwota": "10,50"},
                       {"key": "ZYW", "cel": "Obiad", "kwota": "4,50"}]});
    assert_eq!(druh.post("/api/documents", doc.clone()).await.status, 200);
    let mut second = doc.clone();
    second["invoice_number"] = json!("FV/2");
    assert_eq!(druh.post("/api/documents", second).await.status, 200);
    let history = druh.get("/api/history").await.json();
    assert_eq!((&history[0]["invoice_number"], &history[1]["invoice_number"]), (&json!("FV/2"), &json!("FV/1")));
    assert_eq!((&history[0]["total"], &history[0]["with_invoice"]), (&json!(15.0), &json!(false)));
    let stats = druh.get("/api/stats").await.json();
    assert_eq!((&stats["count"], &stats["sum"]), (&json!(2), &json!(30.0)));
    for c in stats["by_category"].as_array().unwrap() {
        assert_eq!(c["count"], 2);
    }
    assert_eq!(stats["by_category"][0]["label"], "Materiały");
    assert_eq!(stats["top_descriptions"][0]["count"], 2);
    assert_eq!(admin.get("/api/history").await.json(), json!([]));
    let meta = admin.get("/api/meta").await.json();
    assert!(!meta.to_string().contains("Opis druha"));

    admin.post("/api/documents", json!({"unit": "Hufiec", "invoice_number": "A/1",
        "categories": [{"key": "ZYW", "cel": "b", "kwota": "5"}]})).await;
    let all = admin.get("/api/admin/history").await.json();
    assert_eq!(all.as_array().unwrap().len(), 3);
    assert!(all.as_array().unwrap().iter().any(|e| e["user"] == USER));
    let stats = admin.get("/api/admin/stats").await.json();
    assert_eq!((&stats["users"], &stats["sum"]), (&json!(2), &json!(35.0)));
    assert_eq!(stats["by_user"][0]["user"], USER);
    assert_eq!(stats["by_unit"].as_array().unwrap().len(), 2);
    assert_eq!(admin.get("/auth/me").await.json()["app_url"], "");

    let id = history[0]["id"].as_str().unwrap();
    druh.delete(&format!("/api/history/{id}")).await;
    assert_eq!(druh.get("/api/history").await.json().as_array().unwrap().len(), 1);
    druh.delete("/api/history").await;
    let stats = druh.get("/api/stats").await.json();
    assert_eq!((&stats["count"], &stats["sum"], &stats["first"]), (&json!(0), &json!(0.0), &Value::Null));
}

#[test]
fn filenames_and_sheet_urls() {
    assert_eq!(service::output_filename(""), "Gotowy_Opis_Faktury-opisana.pdf");
    assert_eq!(service::output_filename("FV/1\\2:3"), "FV-1-2-3-opisany.pdf");
    assert_eq!(service::output_filename("../.."), "faktura-opisany.pdf");
    let url = "https://docs.google.com/spreadsheets/d/AbC_123/edit?usp=sharing#gid=42";
    assert_eq!(service::sheet_export_url(url).unwrap(),
               "https://docs.google.com/spreadsheets/d/AbC_123/export?format=csv&gid=42");
    for bad in ["http://docs.google.com/spreadsheets/d/x/edit", "https://docs.google.com.evil.com/spreadsheets/d/x", ""] {
        assert!(service::sheet_export_url(bad).is_err(), "{bad}");
    }
}

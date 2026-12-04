//! Przypadki z `legacy/tests/test_accounts.py`.

mod common;

use common::*;
use opis_server::{session, users};
use serde_json::json;

#[test]
fn argon2id_256bit() {
    let hash = users::hash_password("cokolwiek-dlugiego").unwrap();
    assert!(hash.starts_with("$argon2id$v=19$m=65536,t=3,p=4$"), "{hash}");
    assert_eq!(hash.rsplit('$').next().unwrap().len(), 43); // 32 bajty w base64 bez „=”
    assert!(!users::needs_rehash(&hash));
}

#[tokio::test]
async fn domain_restriction_only_for_registration() {
    let s = server(&[]);
    let mut c = s.anon();
    let r = c.post("/auth/register", json!({"email": "ktos@gmail.com", "unit": "X", "consent": true})).await;
    assert_eq!(r.status, 400);
    let r = s.as_user(ADMIN).post("/api/admin/users", json!({"email": "ktos@gmail.com", "password": "x".repeat(12)})).await;
    assert_eq!(r.status, 200);
    assert_eq!(c.post("/auth/login", json!({"email": "ktos@gmail.com", "password": "x".repeat(12)})).await.status, 200);
    assert_eq!(c.get("/auth/me").await.json()["email"], "ktos@gmail.com");
    assert_eq!(c.post("/auth/reset-request", json!({"email": "ktos@gmail.com"})).await.status, 200);
}

#[tokio::test]
async fn register_approve_flow() {
    let s = server(&[]);
    let mut c = s.anon();
    let body = json!({"email": "nowy@example.com", "unit": "1 DH", "consent": true});
    assert_eq!(c.post("/auth/register", body).await.status, 200);
    assert!(!s.app.users.verify("nowy@example.com", "").unwrap());
    let again = json!({"email": "nowy@example.com", "unit": "1 DH"});
    assert_eq!(c.post("/auth/register", again).await.status, 200);
    let mut admin = s.as_user(ADMIN);
    let all = admin.get("/api/admin/users").await.json();
    let pending: Vec<_> = all.as_array().unwrap().iter().filter(|u| u["status"] == "pending").collect();
    assert_eq!(pending.len(), 1);
    assert_eq!((&pending[0]["email"], &pending[0]["collect"], &pending[0]["unit"]),
               (&json!("nowy@example.com"), &json!(true), &json!("1 DH")));
    assert_eq!(admin.get("/auth/me").await.json()["pending"], 1);
    let r = admin.post("/api/admin/users/nowy@example.com/approve", json!({"password": ""})).await;
    let password = r.json()["password"].as_str().unwrap().to_string();
    assert!(password.len() >= 10);
    assert_eq!(c.post("/auth/login", json!({"email": "nowy@example.com", "password": password})).await.status, 200);
    assert_eq!(c.get("/auth/me").await.json()["role"], "user");
}

#[tokio::test]
async fn register_requires_unit_and_valid_email() {
    let s = server(&[]);
    let mut c = s.anon();
    assert_eq!(c.post("/auth/register", json!({"email": "a@example.com", "unit": " "})).await.status, 400);
    assert_eq!(c.post("/auth/register", json!({"email": "nie-email", "unit": "U"})).await.status, 400);
    assert_eq!(c.post("/auth/register", json!({"email": "a@example.com"})).await.status, 422);
}

#[test]
fn user_validation() {
    let s = server(&[]);
    assert!(s.app.users.add("nie-email", PW, "user", "", None).is_err());
    assert!(s.app.users.add("krotkie@example.com", "abc", "user", "", None).is_err());
    assert!(s.app.users.add(&USER.to_uppercase(), PW, "user", "", None).is_err());
    let file = std::fs::read_to_string(s.dir.0.join("users.json")).unwrap();
    assert!(file.contains("$argon2id$") && !file.contains(PW));
}

#[tokio::test]
async fn user_cannot_use_admin_api() {
    let s = server(&[]);
    let mut c = s.as_user(USER);
    assert_eq!(c.get("/api/admin/users").await.status, 403);
    assert_eq!(c.delete(&format!("/api/admin/users/{ADMIN}")).await.status, 403);
    assert_eq!(c.get("/api/admin/history").await.status, 403);
    assert_eq!(c.get("/api/admin/stats").await.status, 403);
    assert_eq!(s.anon().get("/api/admin/users").await.status, 401);
    assert_eq!(c.get("/auth/me").await.json()["role"], "user");
}

#[tokio::test]
async fn admin_add_role_password_remove() {
    let s = server(&[]);
    let mut admin = s.as_user(ADMIN);
    let r = admin.post("/api/admin/users", json!({"email": "trzeci@example.com", "role": "user", "unit": "U"})).await;
    assert!(r.status == 200 && !r.json()["password"].as_str().unwrap().is_empty());
    let r = admin.post("/api/admin/users", json!({"email": "czwarty@example.com", "password": "reczne-haslo-1"})).await;
    assert_eq!(r.json()["password"], "");
    assert!(s.app.users.verify("czwarty@example.com", "reczne-haslo-1").unwrap());
    assert_eq!(admin.put("/api/admin/users/trzeci%40example.com/role", json!({"role": "admin"})).await.status, 200);
    assert_eq!(s.app.users.get("trzeci@example.com").unwrap().unwrap()["role"], "admin");
    assert_eq!(admin.put("/api/admin/users/trzeci@example.com/role", json!({"role": "szef"})).await.status, 422);
    let r = admin.post("/api/admin/users/czwarty@example.com/password", json!({"password": "inne-haslo-22"})).await;
    assert_eq!(r.status, 200);
    assert!(s.app.users.verify("czwarty@example.com", "inne-haslo-22").unwrap());
    assert!(!s.app.users.verify("czwarty@example.com", "reczne-haslo-1").unwrap());
    assert_eq!(admin.delete("/api/admin/users/czwarty@example.com").await.status, 200);
    assert!(s.app.users.get("czwarty@example.com").unwrap().is_none());
}

#[tokio::test]
async fn last_admin_protected() {
    let s = server(&[]);
    let mut admin = s.as_user(ADMIN);
    assert_eq!(admin.put(&format!("/api/admin/users/{ADMIN}/role"), json!({"role": "user"})).await.status, 400);
    assert_eq!(admin.delete(&format!("/api/admin/users/{ADMIN}")).await.status, 400);
    assert_eq!(admin.delete_json("/api/account", json!({"password": PW})).await.status, 400);
}

#[tokio::test]
async fn reset_request_visible_to_admin_and_cleared() {
    let s = server(&[]);
    let mut c = s.anon();
    assert_eq!(c.post("/auth/reset-request", json!({"email": USER})).await.status, 200);
    assert_eq!(c.post("/auth/reset-request", json!({"email": "nikt@example.com"})).await.status, 200);
    let mut admin = s.as_user(ADMIN);
    assert_eq!(admin.get("/auth/me").await.json()["reset_requests"], 1);
    admin.post(&format!("/api/admin/users/{USER}/password"), json!({"password": ""})).await;
    assert_eq!(admin.get("/auth/me").await.json()["reset_requests"], 0);
}

#[tokio::test]
async fn change_own_password() {
    let s = server(&[]);
    let mut c = s.as_user(USER);
    let r = c.post("/api/account/password", json!({"old": "zle-haslo-000", "new": "nowe-haslo-123"})).await;
    assert_eq!(r.status, 400);
    let r = c.post("/api/account/password", json!({"old": PW, "new": "nowe-haslo-123"})).await;
    assert_eq!(r.status, 200);
    assert!(s.app.users.verify(USER, "nowe-haslo-123").unwrap());
}

#[tokio::test]
async fn delete_own_account_removes_data() {
    let s = server(&[]);
    let mut c = s.as_user(USER);
    c.put("/api/settings", json!({"refundacja": "X"})).await;
    let dir = s.app.profiles.user_dir(USER);
    std::fs::create_dir_all(dir.join("zbior")).unwrap();
    std::fs::write(dir.join("zbior/x.md"), "x").unwrap();
    assert_eq!(c.delete_json("/api/account", json!({"password": "zle"})).await.status, 400);
    let r = c.delete_json("/api/account", json!({"password": PW})).await;
    assert_eq!(r.status, 200);
    assert!(r.header("set-cookie").starts_with("opisfv_session=null;"));
    assert!(s.app.users.get(USER).unwrap().is_none() && !dir.exists());
    assert_eq!(c.get("/auth/me").await.status, 401);
}

#[tokio::test]
async fn consent_needed_and_update() {
    let s = server(&[]);
    s.add("bez-zgody@example.com", "user", "", None);
    let mut c = s.as_user("bez-zgody@example.com");
    assert_eq!(c.get("/auth/me").await.json()["consent_needed"], true);
    let me = c.put("/api/account", json!({"collect": true, "unit": "Moja drużyna"})).await.json();
    assert_eq!((&me["consent_needed"], &me["collect"], &me["unit"]), (&json!(false), &json!(true), &json!("Moja drużyna")));
}

#[tokio::test]
async fn captcha_required_when_enabled() {
    let s = server(&[("TURNSTILE_SITE_KEY", "site"), ("TURNSTILE_SECRET_KEY", "secret")]);
    let mut c = s.anon();
    c.ip = Some("203.0.113.7".into());
    assert_eq!(c.get("/auth/config").await.json()["captcha_site_key"], "site");
    let login = |captcha: &str| json!({"email": USER, "password": PW, "captcha": captcha});
    assert_eq!(c.post("/auth/login", json!({"email": USER, "password": PW})).await.status, 400);
    assert_eq!(c.post("/auth/login", login("zly")).await.status, 400);
    assert_eq!(c.post("/auth/login", login("dobry")).await.status, 200);
    c.cookie = None;
    assert_eq!(c.post("/auth/register", json!({"email": "x@example.com", "unit": "U"})).await.status, 400);
    assert_eq!(*s.net.captcha_tokens.lock().unwrap(), ["zly", "dobry"]);
    let csp = c.get("/auth/config").await.header("content-security-policy").to_string();
    assert!(csp.contains("frame-src 'self' blob: https://challenges.cloudflare.com"));
    // LAN jest zwolniony
    c.ip = Some("10.1.10.61".into());
    assert_eq!(c.get("/auth/config").await.json()["captcha_site_key"], "");
    assert_eq!(c.post("/auth/login", json!({"email": USER, "password": PW})).await.status, 200);
    assert!(!session::captcha_exempt(&s.app.config, "testclient"));
}

#[tokio::test]
async fn forwarded_for_only_from_trusted_proxy() {
    let s = server(&[("FORWARDED_ALLOW_IPS", "172.16.0.0/12,127.0.0.1")]);
    let ip = |peer: &str, header: &str| session::client_ip(&s.app.config, Some(peer.parse().unwrap()), header);
    assert_eq!(ip("203.0.113.7", "10.0.0.1"), "203.0.113.7"); // obcy nie podrobi adresu LAN
    assert_eq!(ip("172.18.0.2", "10.0.0.1"), "10.0.0.1");
    assert_eq!(ip("127.0.0.1", "10.0.0.1, 198.51.100.4, 172.18.0.3"), "198.51.100.4");
    assert_eq!(ip("127.0.0.1", ""), "127.0.0.1");
}

#[tokio::test]
async fn request_throttle() {
    let s = server(&[]);
    let mut c = s.anon();
    for _ in 0..session::MAX_REQUESTS_PER_IP {
        assert_eq!(c.post("/auth/reset-request", json!({"email": USER})).await.status, 200);
    }
    assert_eq!(c.post("/auth/reset-request", json!({"email": USER})).await.status, 429);
}

//! Logowanie Google na atrapie sieci.
mod common;

use std::collections::HashMap;

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use common::*;
use opis_server::session::unix_time;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

const ON: [(&str, &str); 4] = [
    ("GOOGLE_LOGIN", "1"),
    ("GOOGLE_CLIENT_ID", "klient"),
    ("GOOGLE_CLIENT_SECRET", "sekret"),
    ("APP_URL", "https://vatra.example.com"),
];

/// Początek logowania: (parametry adresu Google, ciasteczko stanu).
async fn start(s: &Server) -> (HashMap<String, String>, String) {
    let reply = s.anon().get("/auth/google").await;
    assert_eq!(reply.status, 303);
    let url = url::Url::parse(reply.header("location")).unwrap();
    assert_eq!(url.host_str(), Some("accounts.google.com"));
    let cookie = reply.header("set-cookie");
    assert!(cookie.contains("httponly; samesite=lax") && cookie.contains("path=/auth/google;"));
    (url.query_pairs().into_owned().collect(), cookie.split(';').next().unwrap().to_string())
}

fn claims(nonce: &str) -> Value {
    json!({"iss": "https://accounts.google.com", "aud": "klient", "exp": unix_time() + 3600, "nonce": nonce,
           "email": USER, "email_verified": true, "hd": "example.com"})
}

async fn finish(s: &Server, claims: &Value, state: &str, cookie: &str) -> Reply {
    let token = format!("x.{}.y", URL_SAFE_NO_PAD.encode(claims.to_string()));
    *s.net.trasy.lock().unwrap() = vec![("/token", json!({"id_token": token}))];
    let path = format!("/auth/google/callback?code=kod&state={state}");
    s.anon().send_with("GET", &path, "", Vec::new(), &[("cookie", cookie)]).await
}

#[tokio::test]
async fn off_by_default_and_when_incomplete() {
    for vars in [&[][..], &ON[1..], &ON[..3]] {
        let s = server(vars);
        assert_eq!(s.anon().get("/auth/google").await.status, 404);
        assert_eq!(s.anon().get("/auth/google/callback?code=a&state=b").await.status, 404);
        assert_eq!(s.anon().get("/auth/config").await.json()["google"], false);
    }
}

#[tokio::test]
async fn existing_account_logs_in() {
    let s = server(&ON);
    assert_eq!(s.anon().get("/auth/config").await.json()["google"], true);
    let (query, cookie) = start(&s).await;
    assert_eq!(query["redirect_uri"], "https://vatra.example.com/auth/google/callback");
    let reply = finish(&s, &claims(&query["nonce"]), &query["state"], &cookie).await;
    assert_eq!(reply.status, 200);
    assert!(reply.text().contains("url=/"));
    let set: Vec<&str> = reply.headers.get_all("set-cookie").iter().map(|v| v.to_str().unwrap()).collect();
    assert!(set[0].starts_with("opisfv_session=") && set[0].contains("samesite=strict"));
    assert!(set[1].starts_with("opisfv_google=null") && set[1].contains("Max-Age=0"));
    let session = set[0].split(';').next().unwrap();
    let me = s.anon().send_with("GET", "/auth/me", "", Vec::new(), &[("cookie", session)]).await;
    assert_eq!(me.json()["email"], USER);

    let calls = s.net.wolania.lock().unwrap();
    let fields: HashMap<_, _> = calls[0].1.iter().cloned().collect();
    assert_eq!(fields["code"], "kod");
    assert_eq!(URL_SAFE_NO_PAD.encode(Sha256::digest(&fields["code_verifier"])), query["code_challenge"]);
}

#[tokio::test]
async fn account_must_exist_and_be_active() {
    let s = server(&ON);
    s.app.users.register("nowy@example.com", "V ŚDH", false).unwrap();
    for email in ["obcy@example.com", "nowy@example.com"] {
        let (query, cookie) = start(&s).await;
        let mut c = claims(&query["nonce"]);
        c["email"] = json!(email);
        let reply = finish(&s, &c, &query["state"], &cookie).await;
        assert_eq!((reply.status, reply.header("location")), (303, "/login?google=brak"));
        assert!(!reply.header("set-cookie").contains("opisfv_session"));
    }
    assert!(s.app.users.get("obcy@example.com").unwrap().is_none());
}

#[tokio::test]
async fn bad_claims_and_state_are_rejected() {
    let s = server(&ON);
    s.add("druh@gmail.com", "user", "", None);
    for (field, value) in [
        ("iss", json!("https://zly.example.com")),
        ("aud", json!("inny")),
        ("exp", json!(unix_time() - 1)),
        ("nonce", json!("inny")),
        ("email_verified", json!(false)),
        ("hd", Value::Null),
        ("email", json!("druh@gmail.com")),
    ] {
        let (query, cookie) = start(&s).await;
        let mut c = claims(&query["nonce"]);
        c[field] = value;
        let reply = finish(&s, &c, &query["state"], &cookie).await;
        assert_eq!(reply.header("location"), "/login?google=blad", "{field}");
        assert!(!reply.header("set-cookie").contains("opisfv_session"));
    }
    let (query, cookie) = start(&s).await;
    let c = claims(&query["nonce"]);
    let calls = s.net.wolania.lock().unwrap().len();
    let session = s.as_user(USER).cookie.unwrap();
    for (state, cookie) in [
        ("inny", cookie.as_str()),
        (query["state"].as_str(), ""),
        (query["state"].as_str(), "opisfv_google=podrobione.x.y"),
        ("", &format!("opisfv_google={session}")),
    ] {
        assert_eq!(finish(&s, &c, state, cookie).await.header("location"), "/login?google=blad");
    }
    assert_eq!(s.net.wolania.lock().unwrap().len(), calls, "zły stan nie może wysłać kodu do Google");
}

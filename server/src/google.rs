//! Logowanie Google (domyślnie wyłączone): kod autoryzacyjny + PKCE, stan w podpisanym ciasteczku.
//! Loguje tylko istniejące konta; zakładania i akceptacji kont nie zmienia.

use std::collections::HashMap;

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::config::GoogleConfig;
use crate::{App, Config, session, util};

const COOKIE: &str = "opisfv_google";
const PATH: &str = "/auth/google";
const MAX_AGE: i64 = 600;
const AUTH_URL: &str = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL: &str = "https://oauth2.googleapis.com/token";

/// `Lax`, bo powrót od Google to przejście z obcej strony.
fn cookie(config: &Config, value: &str, max_age: i64) -> String {
    let secure = if config.cookie_secure { "; secure" } else { "" };
    format!("{COOKIE}={value}; path={PATH}; Max-Age={max_age}; httponly; samesite=lax{secure}")
}

pub fn clear_cookie(config: &Config) -> String {
    cookie(config, "null", 0)
}

fn callback_url(config: &Config) -> String {
    format!("{}{PATH}/callback", config.app_url)
}

/// Adres strony Google i ciasteczko ze stanem.
pub fn start(app: &App, google: &GoogleConfig) -> (String, String) {
    let (state, nonce, verifier) = (util::token_urlsafe::<24>(), util::token_urlsafe::<24>(), util::token_urlsafe::<48>());
    let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(&verifier));
    let redirect = callback_url(&app.config);
    let mut params = vec![
        ("response_type", "code"),
        ("client_id", &google.client_id),
        ("redirect_uri", &redirect),
        ("scope", "openid email"),
        ("state", &state),
        ("nonce", &nonce),
        ("code_challenge", &challenge),
        ("code_challenge_method", "S256"),
        ("prompt", "select_account"),
    ];
    // Podpowiedź dla okna wyboru konta; o dostępie decyduje sprawdzenie w `claims_email`.
    if let [domain] = app.users.allowed_domains() {
        params.push(("hd", domain));
    }
    let url = url::Url::parse_with_params(AUTH_URL, params).expect("stały adres");
    let value = session::sign(&app.secret, &json!({"state": state, "nonce": nonce, "verifier": verifier}), session::unix_time());
    (url.into(), cookie(&app.config, &value, MAX_AGE))
}

/// E-mail potwierdzony przez Google albo powód odmowy (tylko do logu).
pub fn finish(app: &App, query: &HashMap<String, String>, cookies: &str) -> Result<String, &'static str> {
    let google = app.config.google.as_ref().ok_or("wyłączone")?;
    let saved = cookies
        .split(';')
        .filter_map(|part| part.trim().split_once('='))
        .find_map(|(name, value)| (name == COOKIE).then_some(value))
        .and_then(|value| session::unsign(&app.secret, value, MAX_AGE, session::unix_time()))
        .ok_or("brak ważnego ciasteczka stanu")?;
    let text = |name: &str| saved[name].as_str().filter(|s| !s.is_empty()).ok_or("niepełny stan");
    if query.get("state").map(String::as_str) != Some(text("state")?) {
        return Err("zły state");
    }
    let code = query.get("code").filter(|c| !c.is_empty()).ok_or("brak kodu")?;
    let redirect = callback_url(&app.config);
    let fields = [
        ("grant_type", "authorization_code"),
        ("code", code),
        ("client_id", &google.client_id),
        ("client_secret", &google.client_secret),
        ("redirect_uri", &redirect),
        ("code_verifier", text("verifier")?),
    ];
    let reply = app.net.post_form(TOKEN_URL, &fields).map_err(|_| "Google odrzucił kod albo nie odpowiada")?;
    // Token przyszedł wprost od Google po TLS, więc podpisu nie trzeba sprawdzać (OpenID Connect Core 3.1.3.7).
    let claims = reply["id_token"].as_str().and_then(claims).ok_or("nieczytelny id_token")?;
    claims_email(&claims, &google.client_id, text("nonce")?, app.users.allowed_domains())
}

fn claims(token: &str) -> Option<Value> {
    let payload = token.split('.').nth(1)?;
    serde_json::from_slice(&URL_SAFE_NO_PAD.decode(payload.trim_end_matches('=')).ok()?).ok()
}

fn claims_email(claims: &Value, client_id: &str, nonce: &str, domains: &[String]) -> Result<String, &'static str> {
    if !["https://accounts.google.com", "accounts.google.com"].contains(&claims["iss"].as_str().unwrap_or("")) {
        return Err("zły iss");
    }
    if claims["aud"] != client_id {
        return Err("zły aud");
    }
    if claims["exp"].as_i64().unwrap_or(0) <= session::unix_time() {
        return Err("token wygasł");
    }
    if claims["nonce"] != nonce {
        return Err("zły nonce");
    }
    if claims["email_verified"] != true {
        return Err("niepotwierdzony e-mail");
    }
    let email = crate::users::normalize_email(claims["email"].as_str().unwrap_or(""));
    let domain = email.rsplit_once('@').map_or("", |(_, d)| d);
    // `hd` = konto zarządzane przez tę domenę, a nie prywatne konto Google założone na służbowy adres.
    if domain.is_empty() || !domains.iter().any(|d| d == domain) || claims["hd"] != domain {
        return Err("domena spoza listy");
    }
    Ok(email)
}

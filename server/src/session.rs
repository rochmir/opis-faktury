//! Ciasteczko sesji zgodne z `starlette.SessionMiddleware` (itsdangerous `TimestampSigner`),
//! limity prób i captcha.

use std::collections::{HashMap, VecDeque};
use std::net::IpAddr;
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use base64::Engine;
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use hmac::{Hmac, Mac};
use serde_json::{Value, json};
use sha1::{Digest, Sha1};

use crate::{App, Config, Error, Result, util};

pub const COOKIE: &str = "opisfv_session";
pub const MAX_FAILURES: usize = 5;
pub const MAX_FAILURES_PER_IP: usize = 20;
/// Rejestracje + prośby o hasło z jednego IP w oknie czasowym.
pub const MAX_REQUESTS_PER_IP: usize = 10;
const FAILURE_WINDOW: Duration = Duration::from_secs(15 * 60);

/// `SECRET_KEY` ze środowiska albo losowy klucz trwale zapisany w `DATA_DIR`.
pub fn session_secret(config: &Config) -> Result<String> {
    if !config.secret_key.is_empty() {
        return Ok(config.secret_key.clone());
    }
    let path = config.data_dir.join("secret_key");
    if path.exists() {
        return Ok(std::fs::read_to_string(path)?.trim().to_string());
    }
    let key = util::token_urlsafe::<48>();
    std::fs::write(&path, &key)?;
    util::group_writable(&path);
    Ok(key)
}

pub fn unix_time() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs() as i64)
}

fn mac(secret: &str, message: &str) -> Hmac<Sha1> {
    // itsdangerous, „django-concat”: sha1(salt + "signer" + secret)
    let key = Sha1::new().chain_update(b"itsdangerous.Signersigner").chain_update(secret).finalize();
    let mut mac = Hmac::<Sha1>::new_from_slice(&key).expect("HMAC przyjmuje każdy klucz");
    mac.update(message.as_bytes());
    mac
}

/// Wartość ciasteczka: `base64(json).base64url(czas).base64url(hmac)`.
pub fn sign(secret: &str, session: &Value, now: i64) -> String {
    let data = STANDARD.encode(session.to_string());
    let bytes = (now as u64).to_be_bytes();
    let first = bytes.iter().position(|b| *b != 0).unwrap_or(bytes.len());
    let message = format!("{data}.{}", URL_SAFE_NO_PAD.encode(&bytes[first..]));
    let signature = URL_SAFE_NO_PAD.encode(mac(secret, &message).finalize().into_bytes());
    format!("{message}.{signature}")
}

pub fn unsign(secret: &str, cookie: &str, max_age: i64, now: i64) -> Option<Value> {
    let (message, signature) = cookie.rsplit_once('.')?;
    mac(secret, message).verify_slice(&URL_SAFE_NO_PAD.decode(signature).ok()?).ok()?;
    let (data, timestamp) = message.rsplit_once('.')?;
    let raw = URL_SAFE_NO_PAD.decode(timestamp).ok()?;
    if raw.len() > 8 {
        return None;
    }
    let signed_at = raw.iter().fold(0i64, |acc, b| (acc << 8) | i64::from(*b));
    let age = now - signed_at;
    if age < 0 || age > max_age {
        return None;
    }
    serde_json::from_slice(&STANDARD.decode(data).ok()?).ok()
}

pub(crate) fn cookie_flags(config: &Config) -> &'static str {
    if config.cookie_secure { "httponly; samesite=strict; secure" } else { "httponly; samesite=strict" }
}

/// `Set-Cookie` po udanym logowaniu.
pub fn login_cookie(app: &App, email: &str) -> String {
    let now = unix_time();
    let max_age = app.config.session_hours * 3600;
    let value = sign(&app.secret, &json!({"email": email, "exp": now + max_age}), now);
    format!("{COOKIE}={value}; path=/; Max-Age={max_age}; {}", cookie_flags(&app.config))
}

pub fn logout_cookie(config: &Config) -> String {
    format!("{COOKIE}=null; path=/; expires=Thu, 01 Jan 1970 00:00:00 GMT; {}", cookie_flags(config))
}

/// Zalogowany użytkownik z nagłówka `Cookie`.
pub fn session_user(app: &App, cookie_header: &str) -> Result<Option<String>> {
    let Some(value) = cookie_header
        .split(';')
        .filter_map(|part| part.trim().split_once('='))
        .find_map(|(name, value)| (name == COOKIE).then(|| value.trim_matches('"')))
    else {
        return Ok(None);
    };
    let now = unix_time();
    let Some(session) = unsign(&app.secret, value, app.config.session_hours * 3600, now) else {
        return Ok(None);
    };
    let email = session["email"].as_str().unwrap_or("");
    if email.is_empty() || session["exp"].as_f64().unwrap_or(0.0) < now as f64 {
        return Ok(None);
    }
    // Konto usunięte (albo nieaktywne) → sesja przestaje działać od razu.
    Ok(app.users.get_active(email)?.map(|_| email.to_string()))
}

/// Zdarzenia w oknie `FAILURE_WINDOW`.
#[derive(Default)]
pub struct RateLimiter {
    events: Mutex<HashMap<String, VecDeque<Instant>>>,
}

impl RateLimiter {
    pub fn count(&self, key: &str) -> usize {
        let mut events = self.events.lock().unwrap();
        let Some(queue) = events.get_mut(key) else { return 0 };
        while queue.front().is_some_and(|t| t.elapsed() > FAILURE_WINDOW) {
            queue.pop_front();
        }
        queue.len()
    }

    pub fn fail(&self, key: &str) {
        self.events.lock().unwrap().entry(key.to_string()).or_default().push_back(Instant::now());
    }

    pub fn reset(&self, key: &str) {
        self.events.lock().unwrap().remove(key);
    }
}

/// Zwróć znormalizowany e-mail albo błąd 401/429.
pub fn check_credentials(app: &App, ip: &str, email: &str, password: &str) -> Result<String> {
    let email = crate::users::normalize_email(email);
    let (email_key, ip_key) = (format!("email:{email}"), format!("ip:{ip}"));
    // Limit IP jest luźniejszy — kilka osób może logować się zza jednego NAT-u.
    if app.limiter.count(&email_key) >= MAX_FAILURES || app.limiter.count(&ip_key) >= MAX_FAILURES_PER_IP {
        return Err(Error::new(429, "Za dużo nieudanych prób. Spróbuj ponownie za kilkanaście minut."));
    }
    if !app.users.verify(&email, password)? {
        app.limiter.fail(&email_key);
        app.limiter.fail(&ip_key);
        return Err(Error::new(401, "Nieprawidłowy e-mail lub hasło."));
    }
    app.limiter.reset(&email_key);
    Ok(email)
}

/// Limit formularzy bez logowania — per IP.
pub fn throttle_requests(app: &App, ip: &str) -> Result<()> {
    let key = format!("req:{ip}");
    if app.limiter.count(&key) >= MAX_REQUESTS_PER_IP {
        return Err(Error::new(429, "Za dużo zgłoszeń. Spróbuj ponownie za kilkanaście minut."));
    }
    app.limiter.fail(&key);
    Ok(())
}

/// Adres klienta; `X-Forwarded-For` tylko od zaufanego proxy (pierwszy niezaufany od prawej).
pub fn client_ip(config: &Config, peer: Option<IpAddr>, forwarded_for: &str) -> String {
    let Some(peer) = peer else { return "?".into() };
    let trusted = |ip: &IpAddr| config.trust_all_proxies || config.trusted_proxies.iter().any(|n| n.contains(ip));
    if !trusted(&peer) || forwarded_for.trim().is_empty() {
        return peer.to_string();
    }
    let hops: Vec<&str> = forwarded_for.split(',').map(str::trim).collect();
    if config.trust_all_proxies {
        return hops[0].to_string();
    }
    hops.iter()
        .rev()
        .find(|h| h.parse::<IpAddr>().map_or(true, |ip| !trusted(&ip)))
        .unwrap_or(&hops[0])
        .to_string()
}

/// Czy klient jest w sieci zwolnionej z captchy (LAN).
pub fn captcha_exempt(config: &Config, ip: &str) -> bool {
    ip.parse::<IpAddr>().is_ok_and(|ip| config.captcha_exempt.iter().any(|n| n.contains(&ip)))
}

pub fn require_captcha(app: &App, token: Option<&str>, ip: &str) -> Result<()> {
    if !app.config.captcha_enabled() || captcha_exempt(&app.config, ip) {
        return Ok(());
    }
    let rejected = || Error::new(400, "Potwierdź, że nie jesteś robotem (captcha).");
    let token = token.filter(|t| !t.is_empty() && t.len() <= 2048).ok_or_else(rejected)?;
    let result = app.net.siteverify(&app.config.turnstile_secret_key, token, ip).map_err(|e| {
        crate::log!("Turnstile siteverify nie odpowiada: {e}");
        Error::new(503, "Nie udało się sprawdzić captchy. Spróbuj ponownie za chwilę.")
    })?;
    if result["success"].as_bool() != Some(true) {
        crate::log!("Turnstile odrzucił token: {}", result["error-codes"]);
        return Err(rejected());
    }
    Ok(())
}

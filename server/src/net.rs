//! Wszystkie wyjścia do sieci (Gemini, Turnstile, arkusz Google) — podmieniane w testach.

use std::io::Read;
use std::time::Duration;

use serde_json::Value;

pub trait Net: Send + Sync {
    /// POST JSON do Gemini; klucz idzie w nagłówku, nie w adresie (adresy lądują w logach).
    fn gemini(&self, url: &str, key: &str, body: &Value) -> Result<Value, NetError>;
    /// POST JSON do dostawcy AI z własnym kluczem użytkownika (klucz w nagłówkach). Bez przekierowań.
    fn post_json(&self, url: &str, headers: &[(&str, &str)], body: &Value) -> Result<Value, NetError>;
    /// GET z nagłówkami (token dostępu). Bez przekierowań.
    fn get(&self, url: &str, headers: &[(&str, &str)]) -> Result<Vec<u8>, NetError>;
    /// POST formularza z sekretem w treści. Bez przekierowań.
    fn post_form(&self, url: &str, fields: &[(&str, &str)]) -> Result<Value, NetError>;
    /// Cloudflare siteverify: surowa odpowiedź JSON.
    fn siteverify(&self, secret: &str, token: &str, remote_ip: &str) -> Result<Value, String>;
    /// GET z limitem: czyta najwyżej `limit` bajtów.
    fn fetch(&self, url: &str, limit: u64) -> Result<Vec<u8>, String>;
}

/// Celowo bez treści: odpowiedź dostawcy i komunikaty sieci nie mogą trafić do logów ani do użytkownika.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum NetError {
    Status(u16),
    /// 429 z dobowym limitem (darmowy plan Google): ponawianie dziś nic nie da.
    LimitDobowy,
    /// 429 z godzinowym limitem darmowego planu (AI/ML API).
    LimitGodzinowy,
    /// Dostawca przyjął połączenie, ale nie odpowiedział na czas.
    CzasMinal,
    Polaczenie,
}

impl From<ureq::Error> for NetError {
    fn from(e: ureq::Error) -> Self {
        let io = match &e {
            ureq::Error::Timeout(_) => return NetError::CzasMinal,
            ureq::Error::StatusCode(code) => return NetError::Status(*code),
            ureq::Error::Io(e) => Some(e.kind()),
            ureq::Error::Json(e) => e.io_error_kind(),
            _ => None,
        };
        if io == Some(std::io::ErrorKind::TimedOut) { NetError::CzasMinal } else { NetError::Polaczenie }
    }
}

pub const VERIFY_URL: &str = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

pub struct RealNet;

/// Żądania z kluczem: przekierowanie wyniosłoby klucz pod inny adres.
fn keyed_agent(timeout_s: u64) -> ureq::Agent {
    ureq::Agent::config_builder()
        .timeout_global(Some(Duration::from_secs(timeout_s)))
        .max_redirects(0)
        .http_status_as_error(false)
        .build()
        .into()
}

type Response = ureq::http::Response<ureq::Body>;

/// 3xx przy `max_redirects(0)` wraca jako zwykła odpowiedź, więc też jest tu błędem.
fn success(result: Result<Response, ureq::Error>) -> Result<Response, NetError> {
    match result {
        Ok(response) if response.status().is_success() => Ok(response),
        Ok(mut response) if response.status().as_u16() == 429 => {
            let body = response.body_mut().read_to_string().unwrap_or_default();
            Err(match () {
                _ if body.contains("PerDay") => NetError::LimitDobowy,
                _ if body.contains("limit for the hour") => NetError::LimitGodzinowy,
                _ => NetError::Status(429),
            })
        }
        Ok(response) => Err(NetError::Status(response.status().as_u16())),
        Err(e) => Err(e.into()),
    }
}

fn agent(timeout_s: u64) -> ureq::Agent {
    ureq::Agent::config_builder().timeout_global(Some(Duration::from_secs(timeout_s))).build().into()
}

impl Net for RealNet {
    fn gemini(&self, url: &str, key: &str, body: &Value) -> Result<Value, NetError> {
        let response = keyed_agent(90).post(url).header("x-goog-api-key", key).send_json(body);
        success(response)?.body_mut().read_json().map_err(NetError::from)
    }

    fn post_json(&self, url: &str, headers: &[(&str, &str)], body: &Value) -> Result<Value, NetError> {
        // Długi limit: wyciąg to do 200 000 znaków.
        let mut request = keyed_agent(150).post(url);
        for (name, value) in headers {
            request = request.header(*name, *value);
        }
        success(request.send_json(body))?.body_mut().read_json().map_err(NetError::from)
    }

    fn get(&self, url: &str, headers: &[(&str, &str)]) -> Result<Vec<u8>, NetError> {
        let mut request = keyed_agent(30).get(url);
        for (name, value) in headers {
            request = request.header(*name, *value);
        }
        success(request.call())?.body_mut().read_to_vec().map_err(NetError::from)
    }

    fn post_form(&self, url: &str, fields: &[(&str, &str)]) -> Result<Value, NetError> {
        let fields = fields.iter().copied();
        success(keyed_agent(15).post(url).send_form(fields))?.body_mut().read_json().map_err(NetError::from)
    }

    fn siteverify(&self, secret: &str, token: &str, remote_ip: &str) -> Result<Value, String> {
        let form = [("secret", secret), ("response", token), ("remoteip", remote_ip)];
        let mut response = agent(10).post(VERIFY_URL).send_form(form).map_err(|e| e.to_string())?;
        response.body_mut().read_json().map_err(|e| e.to_string())
    }

    fn fetch(&self, url: &str, limit: u64) -> Result<Vec<u8>, String> {
        let response = agent(20).get(url).header("User-Agent", "VATra").call().map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        response.into_body().into_reader().take(limit).read_to_end(&mut out).map_err(|e| e.to_string())?;
        Ok(out)
    }
}

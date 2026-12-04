//! Wszystkie wyjścia do sieci (Gemini, Turnstile, arkusz Google) — podmieniane w testach.

use std::io::Read;
use std::time::Duration;

use serde_json::Value;

pub trait Net: Send + Sync {
    /// POST JSON do Gemini; klucz idzie w nagłówku, nie w adresie (adresy lądują w logach).
    fn gemini(&self, url: &str, key: &str, body: &Value) -> Result<Value, String>;
    /// Cloudflare siteverify: surowa odpowiedź JSON.
    fn siteverify(&self, secret: &str, token: &str, remote_ip: &str) -> Result<Value, String>;
    /// GET z limitem: czyta najwyżej `limit` bajtów.
    fn fetch(&self, url: &str, limit: u64) -> Result<Vec<u8>, String>;
}

pub const VERIFY_URL: &str = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

pub struct RealNet;

fn agent(timeout_s: u64) -> ureq::Agent {
    ureq::Agent::config_builder().timeout_global(Some(Duration::from_secs(timeout_s))).build().into()
}

impl Net for RealNet {
    fn gemini(&self, url: &str, key: &str, body: &Value) -> Result<Value, String> {
        let mut response = agent(30).post(url).header("x-goog-api-key", key).send_json(body).map_err(|e| e.to_string())?;
        response.body_mut().read_json().map_err(|e| e.to_string())
    }

    fn siteverify(&self, secret: &str, token: &str, remote_ip: &str) -> Result<Value, String> {
        let form = [("secret", secret), ("response", token), ("remoteip", remote_ip)];
        let mut response = agent(10).post(VERIFY_URL).send_form(form).map_err(|e| e.to_string())?;
        response.body_mut().read_json().map_err(|e| e.to_string())
    }

    fn fetch(&self, url: &str, limit: u64) -> Result<Vec<u8>, String> {
        let response = agent(20).get(url).header("User-Agent", "GeneratorOpisuFV").call().map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        response.into_body().into_reader().take(limit).read_to_end(&mut out).map_err(|e| e.to_string())?;
        Ok(out)
    }
}

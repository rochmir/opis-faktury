#![allow(dead_code)]

use std::collections::HashMap;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use axum::Router;
use axum::body::Body;
use axum::extract::ConnectInfo;
use axum::http::{HeaderMap, Request};
use opis_server::net::{Net, NetError};
use opis_server::{App, Config, http};
use serde_json::{Value, json};
use tower::ServiceExt;

pub const PW: &str = "haslo-do-testow-1";
pub const ADMIN: &str = "szef@example.com";
pub const USER: &str = "druh@example.com";

/// Wywołanie dostawcy z własnym kluczem użytkownika.
#[derive(Clone)]
pub struct Post {
    pub url: String,
    pub headers: Vec<(String, String)>,
    pub body: Value,
}

/// Sieć w pamięci: Gemini odpowiada wg zadania, arkusz i captcha wg pól.
pub struct FakeNet {
    pub calls: Mutex<Vec<(String, Value)>>,
    pub posts: Mutex<Vec<Post>>,
    /// Odpowiedź `post_json`.
    pub post_reply: Mutex<Result<Value, NetError>>,
    pub keys: Mutex<Vec<String>>,
    pub extract: Mutex<Value>,
    pub assign: Mutex<Value>,
    pub number: Mutex<Value>,
    pub opis: Mutex<Value>,
    /// Surowa odpowiedź zamiast powyższych.
    pub raw: Mutex<Option<Value>>,
    pub fail: Mutex<bool>,
    /// Model nie zna poziomu „minimal”: odpowiada 400.
    pub bez_minimal: AtomicBool,
    /// Odpowiedzi czekają, aż test zdejmie blokadę.
    pub wstrzymaj: AtomicBool,
    pub sheet: Mutex<Vec<u8>>,
    pub fetched: Mutex<Vec<String>>,
    pub captcha_tokens: Mutex<Vec<String>>,
    /// Odpowiedzi `get`, `post_form` i `post_json` wg końcówki adresu (bez parametrów).
    pub trasy: Mutex<Vec<(&'static str, Value)>>,
    /// Zapytania `get` i `post_form`: adres, nagłówki albo pola.
    pub wolania: Mutex<Vec<(String, Vec<(String, String)>)>>,
}

impl Default for FakeNet {
    fn default() -> Self {
        FakeNet {
            calls: Default::default(),
            posts: Default::default(),
            post_reply: Mutex::new(Err(NetError::Polaczenie)),
            keys: Default::default(),
            extract: Mutex::new(json!({"items": [], "total": ""})),
            assign: Mutex::new(json!({"assignments": []})),
            number: Mutex::new(json!({"invoice_number": "", "document_type": "inny", "confidence": 0.0})),
            opis: Mutex::new(json!({"propozycje": []})),
            raw: Default::default(),
            fail: Default::default(),
            bez_minimal: Default::default(),
            wstrzymaj: Default::default(),
            sheet: Default::default(),
            fetched: Default::default(),
            captcha_tokens: Default::default(),
            trasy: Default::default(),
            wolania: Default::default(),
        }
    }
}

pub fn reply(payload: &Value) -> Value {
    json!({"candidates": [{"content": {"parts": [{"text": payload.to_string()}]}}]})
}

pub fn instruction(body: &Value) -> &str {
    body["systemInstruction"]["parts"][0]["text"].as_str().unwrap_or("")
}

pub fn poziom(body: &Value) -> &str {
    body["generationConfig"]["thinkingConfig"]["thinkingLevel"].as_str().unwrap_or("")
}

fn pary(list: &[(&str, &str)]) -> Vec<(String, String)> {
    list.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect()
}

impl FakeNet {
    fn odrzuca(&self, body: &Value) -> bool {
        while self.wstrzymaj.load(Ordering::SeqCst) {
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        self.bez_minimal.load(Ordering::SeqCst) && poziom(body) == "minimal"
    }

    fn trasa(&self, url: &str) -> Option<Value> {
        let path = url.split('?').next().unwrap();
        self.trasy.lock().unwrap().iter().find(|t| path.ends_with(t.0)).map(|t| t.1.clone())
    }

    /// Wywołania generateContent poza odczytem numeru.
    pub fn item_calls(&self) -> Vec<Value> {
        self.calls
            .lock()
            .unwrap()
            .iter()
            .filter(|(url, b)| url.contains("generateContent") && !instruction(b).starts_with("Odczytaj"))
            .map(|(_, b)| b.clone())
            .collect()
    }

    pub fn number_calls(&self) -> Vec<Value> {
        let calls = self.calls.lock().unwrap();
        calls.iter().filter(|(_, b)| instruction(b).starts_with("Odczytaj")).map(|(_, b)| b.clone()).collect()
    }
}

impl Net for FakeNet {
    fn gemini(&self, url: &str, key: &str, body: &Value) -> Result<Value, NetError> {
        self.calls.lock().unwrap().push((url.into(), body.clone()));
        self.keys.lock().unwrap().push(key.into());
        if url.contains("batchEmbedContents") {
            let n = body["requests"].as_array().unwrap().len();
            return Ok(json!({"embeddings": vec![json!({"values": [0.1, 0.2]}); n]}));
        }
        if self.odrzuca(body) {
            return Err(NetError::Status(400));
        }
        if *self.fail.lock().unwrap() {
            return Err(NetError::Polaczenie);
        }
        if let Some(raw) = self.raw.lock().unwrap().clone() {
            return Ok(raw);
        }
        let text = instruction(body);
        let field = if text.starts_with("Odczytaj") {
            &self.number
        } else if text.starts_with("Wypisz") {
            &self.extract
        } else if text.starts_with("Zaproponuj") {
            &self.opis
        } else {
            &self.assign
        };
        Ok(reply(&field.lock().unwrap()))
    }

    fn post_json(&self, url: &str, headers: &[(&str, &str)], body: &Value) -> Result<Value, NetError> {
        let headers = headers.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
        self.posts.lock().unwrap().push(Post { url: url.into(), headers, body: body.clone() });
        if self.odrzuca(body) {
            return Err(NetError::Status(400));
        }
        if let Some(reply) = self.trasa(url) {
            return Ok(reply);
        }
        match &*self.post_reply.lock().unwrap() {
            Ok(value) => Ok(value.clone()),
            Err(NetError::Status(code)) => Err(NetError::Status(*code)),
            Err(NetError::Polaczenie) => Err(NetError::Polaczenie),
            Err(NetError::LimitDobowy) => Err(NetError::LimitDobowy),
        }
    }

    fn get(&self, url: &str, headers: &[(&str, &str)]) -> Result<Vec<u8>, NetError> {
        self.wolania.lock().unwrap().push((url.into(), pary(headers)));
        self.trasa(url).map(|v| v.to_string().into_bytes()).ok_or(NetError::Status(404))
    }

    fn post_form(&self, url: &str, fields: &[(&str, &str)]) -> Result<Value, NetError> {
        self.wolania.lock().unwrap().push((url.into(), pary(fields)));
        self.trasa(url).ok_or(NetError::Status(400))
    }

    fn siteverify(&self, _secret: &str, token: &str, _ip: &str) -> Result<Value, String> {
        self.captcha_tokens.lock().unwrap().push(token.into());
        Ok(json!({"success": token == "dobry"}))
    }

    fn fetch(&self, url: &str, _limit: u64) -> Result<Vec<u8>, String> {
        self.fetched.lock().unwrap().push(url.into());
        Ok(self.sheet.lock().unwrap().clone())
    }
}

pub struct TempDir(pub PathBuf);

impl TempDir {
    pub fn new() -> TempDir {
        static N: AtomicUsize = AtomicUsize::new(0);
        let id = format!("opis_test_{}_{}", std::process::id(), N.fetch_add(1, Ordering::SeqCst));
        let path = std::path::Path::new(env!("CARGO_TARGET_TMPDIR")).join(id);
        let _ = std::fs::remove_dir_all(&path);
        std::fs::create_dir_all(&path).unwrap();
        TempDir(path)
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

pub struct Server {
    pub app: Arc<App>,
    pub router: Router,
    pub net: Arc<FakeNet>,
    pub dir: Arc<TempDir>,
}

pub fn server_in(dir: Arc<TempDir>, vars: &[(&str, &str)]) -> Server {
    let mut env: HashMap<String, String> = [
        ("DATA_DIR", dir.0.to_str().unwrap()),
        ("WEB_DIR", dir.0.join("web").to_str().unwrap()),
        ("COOKIE_SECURE", "0"),
        ("ALLOWED_EMAIL_DOMAIN", "example.com"),
    ]
    .iter()
    .map(|(k, v)| (k.to_string(), v.to_string()))
    .collect();
    env.extend(vars.iter().map(|(k, v)| (k.to_string(), v.to_string())));
    let net = Arc::new(FakeNet::default());
    let app = App::new(Config::from_vars(|k| env.get(k).cloned()), net.clone()).unwrap();
    Server { router: http::router(app.clone()), app, net, dir }
}

/// Serwer z kontami ADMIN (bez zgody) i USER (bez zgody, jednostka „V ŚDH”).
pub fn server(vars: &[(&str, &str)]) -> Server {
    let s = server_in(Arc::new(TempDir::new()), vars);
    s.add(ADMIN, "admin", "", Some(false));
    s.add(USER, "user", "V ŚDH", Some(false));
    s
}

pub struct Reply {
    pub status: u16,
    pub headers: HeaderMap,
    pub body: Vec<u8>,
}

impl Reply {
    pub fn json(&self) -> Value {
        serde_json::from_slice(&self.body).unwrap_or_else(|_| panic!("nie JSON: {}", self.text()))
    }
    pub fn text(&self) -> String {
        String::from_utf8_lossy(&self.body).into_owned()
    }
    pub fn header(&self, name: &str) -> &str {
        self.headers.get(name).and_then(|v| v.to_str().ok()).unwrap_or("")
    }
}

/// „Przeglądarka” z własnym ciasteczkiem.
pub struct Client<'a> {
    pub server: &'a Server,
    pub cookie: Option<String>,
    /// Ciasteczko z otwartym kluczem konta.
    pub sejf: Option<String>,
    pub ip: Option<String>,
}

impl Client<'_> {
    pub async fn send(&mut self, method: &str, path: &str, content_type: &str, body: Vec<u8>) -> Reply {
        self.send_with(method, path, content_type, body, &[]).await
    }

    pub async fn send_with(
        &mut self,
        method: &str,
        path: &str,
        content_type: &str,
        body: Vec<u8>,
        headers: &[(&str, &str)],
    ) -> Reply {
        let mut request = Request::builder().method(method).uri(path);
        if !content_type.is_empty() {
            request = request.header("content-type", content_type);
        }
        let named = [("opisfv_session", &self.cookie), (opis_server::sejf::COOKIE, &self.sejf)];
        let sent: Vec<String> = named.iter().filter_map(|(n, v)| Some(format!("{n}={}", v.as_ref()?))).collect();
        if !sent.is_empty() {
            request = request.header("cookie", sent.join("; "));
        }
        for (k, v) in headers {
            request = request.header(*k, *v);
        }
        if let Some(ip) = &self.ip {
            request = request.extension(ConnectInfo(SocketAddr::new(ip.parse().unwrap(), 1234)));
        }
        let response = self.server.router.clone().oneshot(request.body(Body::from(body)).unwrap()).await.unwrap();
        let status = response.status().as_u16();
        let headers = response.headers().clone();
        for set in headers.get_all("set-cookie").iter().filter_map(|v| v.to_str().ok()) {
            let (name, value) = set.split(';').next().unwrap().split_once('=').unwrap();
            let value = (value != "null" && !value.is_empty()).then(|| value.to_string());
            match name {
                "opisfv_session" => self.cookie = value,
                opis_server::sejf::COOKIE => self.sejf = value,
                _ => {}
            }
        }
        let body = axum::body::to_bytes(response.into_body(), usize::MAX).await.unwrap().to_vec();
        Reply { status, headers, body }
    }

    pub async fn get(&mut self, path: &str) -> Reply {
        self.send("GET", path, "", Vec::new()).await
    }
    pub async fn post(&mut self, path: &str, body: Value) -> Reply {
        self.send("POST", path, "application/json", body.to_string().into_bytes()).await
    }
    pub async fn put(&mut self, path: &str, body: Value) -> Reply {
        self.send("PUT", path, "application/json", body.to_string().into_bytes()).await
    }
    pub async fn delete(&mut self, path: &str) -> Reply {
        self.send("DELETE", path, "", Vec::new()).await
    }
    pub async fn delete_json(&mut self, path: &str, body: Value) -> Reply {
        self.send("DELETE", path, "application/json", body.to_string().into_bytes()).await
    }

    /// multipart: `(nazwa pola, nazwa pliku albo "", dane)`.
    pub async fn multipart(&mut self, path: &str, fields: &[(&str, &str, &[u8])]) -> Reply {
        let mut body = Vec::new();
        for (name, file, data) in fields {
            let file = if file.is_empty() { String::new() } else { format!("; filename=\"{file}\"") };
            body.extend(format!("--XX\r\nContent-Disposition: form-data; name=\"{name}\"{file}\r\n\r\n").bytes());
            body.extend_from_slice(data);
            body.extend(b"\r\n");
        }
        body.extend(b"--XX--\r\n");
        self.send("POST", path, "multipart/form-data; boundary=XX", body).await
    }
}

impl Server {
    pub fn add(&self, email: &str, role: &str, unit: &str, collect: Option<bool>) {
        self.app.users.add(email, PW, role, unit, collect).unwrap();
    }

    pub fn anon(&self) -> Client<'_> {
        Client { server: self, cookie: None, sejf: None, ip: None }
    }

    /// Zalogowany klient — ciasteczko podpisane bez liczenia Argon2.
    pub fn as_user(&self, email: &str) -> Client<'_> {
        let set = opis_server::session::login_cookie(&self.app, email);
        let cookie = set.split(';').next().unwrap().split_once('=').unwrap().1.to_string();
        let key = opis_server::sejf::otworz(&self.app, email, PW).unwrap();
        let sejf = key.map(|k| {
            let set = opis_server::sejf::ciasteczko(&self.app.config, Some(&k));
            set.split(';').next().unwrap().split_once('=').unwrap().1.to_string()
        });
        Client { server: self, cookie: Some(cookie), sejf, ip: None }
    }

    /// Poczekaj na naukę pamięci kategorii w tle.
    pub async fn settle(&self) {
        while self.app.background.load(Ordering::SeqCst) > 0 {
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
    }
}

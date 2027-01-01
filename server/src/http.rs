//! Trasy i kształty JSON jak w `legacy/app/main.py` (bez tokenów, Basic i endpointów PDF).

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::Arc;
use std::sync::atomic::Ordering;

use axum::Router;
use axum::body::Bytes;
use axum::extract::{ConnectInfo, DefaultBodyLimit, FromRequest, FromRequestParts, Multipart, Path, Query, Request, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header, request::Parts};
use axum::middleware::{self, Next};
use axum::response::{AppendHeaders, IntoResponse, Response};
use axum::routing::{delete, get, post, put};
use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use tower_http::services::ServeDir;

use crate::ai::{self, Input};
use crate::buyers::BuyerData;
use crate::categorize::{self, LearnItem};
use crate::druzyna::{self, DruzynaIn};
use crate::modele::{self, ModelIn, Wybor, ZadaniaIn};
use crate::service::{self, DocumentIn};
use crate::{App, Error, Result, collect, google, ksef, prace, profiles, rozszerzenie, sejf, session, users, util};

const MAX_AI_TEXT_CHARS: usize = 100_000;
const MIB: usize = 1024 * 1024;

type Shared = State<Arc<App>>;
type Reply = Result<axum::Json<Value>>;

impl IntoResponse for Error {
    fn into_response(self) -> Response {
        let status = StatusCode::from_u16(self.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
        (status, axum::Json(json!({"detail": self.message}))).into_response()
    }
}

fn ok(value: Value) -> Reply {
    Ok(axum::Json(value))
}

/// Originy modeli lokalnych do `connect-src`; ustawia je strona `/`, czyta `security_headers`.
#[derive(Clone)]
struct ConnectOrigins(Vec<String>);

/// Praca z dyskiem, Argon2 i siecią poza pętlą asynchroniczną.
async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T> + Send + 'static) -> Result<T> {
    tokio::task::spawn_blocking(f).await.map_err(Error::internal)?
}

fn header_str<'a>(headers: &'a HeaderMap, name: header::HeaderName) -> &'a str {
    headers.get(name).and_then(|v| v.to_str().ok()).unwrap_or("")
}

fn cookies(headers: &HeaderMap) -> String {
    headers.get_all(header::COOKIE).iter().filter_map(|v| v.to_str().ok()).collect::<Vec<_>>().join("; ")
}

async fn session_user(app: &Arc<App>, headers: &HeaderMap) -> Result<Option<String>> {
    let (app, cookie) = (app.clone(), cookies(headers));
    blocking(move || session::session_user(&app, &cookie)).await
}

/// Zalogowany użytkownik.
struct User(String);
/// Zalogowany administrator.
struct Admin(String);
struct ClientIp(String);

impl FromRequestParts<Arc<App>> for User {
    type Rejection = Error;
    async fn from_request_parts(parts: &mut Parts, app: &Arc<App>) -> Result<Self> {
        session_user(app, &parts.headers).await?.map(User).ok_or_else(|| Error::new(401, "Wymagane logowanie."))
    }
}

/// Otwarty klucz konta z ciasteczka (`sejf.rs`).
struct Sejf(Option<sejf::Klucz>);

impl FromRequestParts<Arc<App>> for Sejf {
    type Rejection = Error;
    async fn from_request_parts(parts: &mut Parts, _: &Arc<App>) -> Result<Self> {
        Ok(Sejf(sejf::z_ciasteczka(&cookies(&parts.headers))))
    }
}

impl FromRequestParts<Arc<App>> for Admin {
    type Rejection = Error;
    async fn from_request_parts(parts: &mut Parts, app: &Arc<App>) -> Result<Self> {
        let User(email) = User::from_request_parts(parts, app).await?;
        let account = app.users.get_active(&email)?;
        if account.is_none_or(|a| a["role"] != "admin") {
            return Err(Error::new(403, "Tylko dla administratora."));
        }
        Ok(Admin(email))
    }
}

impl FromRequestParts<Arc<App>> for ClientIp {
    type Rejection = Error;
    async fn from_request_parts(parts: &mut Parts, app: &Arc<App>) -> Result<Self> {
        let peer = parts.extensions.get::<ConnectInfo<SocketAddr>>().map(|c| c.0.ip().to_canonical());
        let forwarded: Vec<&str> =
            parts.headers.get_all("x-forwarded-for").iter().filter_map(|v| v.to_str().ok()).collect();
        Ok(ClientIp(session::client_ip(&app.config, peer, &forwarded.join(","))))
    }
}

/// Ciało JSON; błąd kształtu → 422. Inny `Content-Type` niż JSON też (ochrona przed CSRF z formularza).
struct Json<T>(T);

impl<T: DeserializeOwned> FromRequest<Arc<App>> for Json<T> {
    type Rejection = Error;
    async fn from_request(request: Request, app: &Arc<App>) -> Result<Self> {
        let kind = header_str(request.headers(), header::CONTENT_TYPE).split(';').next().unwrap_or("").trim().to_lowercase();
        if !(kind.is_empty() || kind == "application/json" || (kind.starts_with("application/") && kind.ends_with("+json"))) {
            return Err(Error::new(422, "Oczekiwano danych JSON."));
        }
        let bytes = Bytes::from_request(request, app).await.map_err(|e| Error::new(e.status().as_u16(), "Za duże żądanie."))?;
        serde_json::from_slice(&bytes).map(Json).map_err(|e| Error::new(422, format!("Niepoprawne dane: {e}")))
    }
}

/// Limity długości pól (422, jak w modelach pydantic).
fn max_len(fields: &[(&str, &str, usize)]) -> Result<()> {
    match fields.iter().find(|(_, value, max)| value.chars().count() > *max) {
        Some((name, _, max)) => Err(Error::new(422, format!("Pole „{name}” jest za długie (maks. {max} znaków)."))),
        None => Ok(()),
    }
}

fn opt(value: &Option<String>) -> &str {
    value.as_deref().unwrap_or("")
}

fn query_int(query: &HashMap<String, String>, name: &str, default: i64) -> Result<i64> {
    match query.get(name) {
        None => Ok(default),
        Some(v) => v.parse().map_err(|_| Error::new(422, format!("Parametr „{name}” musi być liczbą."))),
    }
}

// --- strony ---------------------------------------------------------------------
async fn file(app: &App, name: &str, content_type: &'static str) -> Response {
    match tokio::fs::read(app.config.web_dir.join(name)).await {
        Ok(data) => ([(header::CONTENT_TYPE, content_type)], data).into_response(),
        Err(_) => Error::new(404, "Not Found").into_response(),
    }
}

fn not_found() -> Error {
    Error::new(404, "Not Found")
}

fn redirect(to: &'static str) -> Response {
    (StatusCode::SEE_OTHER, [(header::LOCATION, to)]).into_response()
}

async fn index(State(app): Shared, headers: HeaderMap) -> Result<Response> {
    let Some(user) = session_user(&app, &headers).await? else { return Ok(redirect("/login")) };
    let worker = app.clone();
    // Uszkodzony plik modeli nie może zablokować strony.
    let origins = blocking(move || Ok(modele::local_origins(&worker, &user).unwrap_or_default())).await?;
    let mut response = file(&app, "index.html", "text/html; charset=utf-8").await;
    response.extensions_mut().insert(ConnectOrigins(origins));
    Ok(response)
}

async fn login_page(State(app): Shared, headers: HeaderMap) -> Result<Response> {
    Ok(match session_user(&app, &headers).await? {
        Some(_) => redirect("/"),
        None => file(&app, "login.html", "text/html; charset=utf-8").await,
    })
}

async fn icon(State(app): Shared) -> Response {
    file(&app, "icon.png", "image/png").await
}

// --- logowanie ------------------------------------------------------------------
async fn auth_config(State(app): Shared, ClientIp(ip): ClientIp) -> Reply {
    let needs = app.config.captcha_enabled() && !session::captcha_exempt(&app.config, &ip);
    ok(json!({
        "captcha_site_key": if needs { app.config.turnstile_site_key.as_str() } else { "" },
        "domains": app.users.allowed_domains(),
        "min_password": users::MIN_PASSWORD_LEN,
        "notice": collect::NOTICE,
        "google": app.config.google.is_some(),
    }))
}

#[derive(Deserialize)]
struct LoginIn {
    email: String,
    password: String,
    #[serde(default)]
    captcha: Option<String>,
}

async fn login(State(app): Shared, ClientIp(ip): ClientIp, Json(body): Json<LoginIn>) -> Result<Response> {
    max_len(&[("email", &body.email, 300), ("password", &body.password, 500), ("captcha", opt(&body.captcha), 2048)])?;
    blocking(move || {
        session::require_captcha(&app, body.captcha.as_deref(), &ip)?;
        let email = session::check_credentials(&app, &ip, &body.email, &body.password)?;
        crate::log!("login ok: {email} ({ip})");
        // Kłopot z sejfem nie może zablokować logowania.
        let key = sejf::otworz(&app, &email, &body.password).unwrap_or_else(|e| {
            crate::log!("sejf: {email}: {e}");
            None
        });
        let cookies = [session::login_cookie(&app, &email), sejf::ciasteczko(&app.config, key.as_ref())];
        Ok((AppendHeaders(cookies.map(|c| (header::SET_COOKIE, c))), axum::Json(json!({"email": email}))).into_response())
    })
    .await
}

// Logowanie Google: bez `GOOGLE_LOGIN=1` obie trasy odpowiadają 404.
fn to_login(app: &App, reason: &str) -> Response {
    let headers = [(header::LOCATION, format!("/login?google={reason}")), (header::SET_COOKIE, google::clear_cookie(&app.config))];
    (StatusCode::SEE_OTHER, headers).into_response()
}

async fn google_start(State(app): Shared) -> Result<Response> {
    let config = app.config.google.as_ref().ok_or_else(not_found)?;
    let (url, cookie) = google::start(&app, config);
    Ok((StatusCode::SEE_OTHER, [(header::LOCATION, url), (header::SET_COOKIE, cookie)]).into_response())
}

async fn google_callback(
    State(app): Shared,
    ClientIp(ip): ClientIp,
    Query(query): Query<HashMap<String, String>>,
    headers: HeaderMap,
) -> Result<Response> {
    if app.config.google.is_none() {
        return Err(not_found());
    }
    let cookie = cookies(&headers);
    blocking(move || {
        let limit = format!("google:{ip}");
        if app.limiter.count(&limit) >= session::MAX_FAILURES_PER_IP {
            return Ok(to_login(&app, "blad"));
        }
        let email = match google::finish(&app, &query, &cookie) {
            Ok(email) => email,
            Err(reason) => {
                app.limiter.fail(&limit);
                crate::log!("google: odrzucono ({reason}, {ip})");
                return Ok(to_login(&app, "blad"));
            }
        };
        let Some(account) = app.users.get_active(&email)? else {
            crate::log!("google: brak aktywnego konta {email} ({ip})");
            return Ok(to_login(&app, "brak"));
        };
        let email = account["email"].as_str().unwrap_or(&email).to_string();
        crate::log!("login google: {email} ({ip})");
        // Strona zamiast 303: ciasteczko `Strict` nie poszłoby w przekierowaniu zaczętym u Google.
        let page = "<!doctype html><html lang=\"pl\"><meta charset=\"utf-8\"><meta http-equiv=\"refresh\" content=\"0;url=/\">\
                    <title>Logowanie</title><p>Zalogowano. <a href=\"/\">Przejdź do aplikacji</a>";
        let mut response = ([(header::CONTENT_TYPE, "text/html; charset=utf-8")], page).into_response();
        // Bez hasła nie ma czym otworzyć sejfu z kluczami API.
        for cookie in [session::login_cookie(&app, &email), google::clear_cookie(&app.config), sejf::ciasteczko(&app.config, None)] {
            response.headers_mut().append(header::SET_COOKIE, HeaderValue::from_str(&cookie).map_err(Error::internal)?);
        }
        Ok(response)
    })
    .await
}

// --- rozszerzenie przeglądarki ------------------------------------------------------
async fn extension_page(State(app): Shared) -> Response {
    file(&app, "rozszerzenie.html", "text/html; charset=utf-8").await
}

async fn extension_zip(State(app): Shared, User(_): User) -> Result<Response> {
    let data = blocking(move || rozszerzenie::zip(&app.config.ext_dir, &app.config.app_url)).await?;
    let headers = [
        (header::CONTENT_TYPE, "application/zip"),
        (header::CONTENT_DISPOSITION, "attachment; filename=\"vatra-ziher.zip\""),
        (header::CACHE_CONTROL, "no-store"),
    ];
    Ok((headers, data).into_response())
}

// --- KSeF: bez `KSEF_API=1` odpowiada 404. Token widzi wszystkie faktury NIP-u, więc tylko administrator.
async fn ksef_list(State(app): Shared, Admin(_): Admin, Query(query): Query<HashMap<String, String>>) -> Result<Response> {
    let config = app.config.ksef.clone().ok_or_else(not_found)?;
    let get = |name: &str| query.get(name).cloned().unwrap_or_default();
    let (from, to) = (get("od"), get("do"));
    blocking(move || Ok(axum::Json(ksef::faktury(app.net.as_ref(), &config, &from, &to)?).into_response())).await
}

fn logged_out(app: &App) -> Response {
    let cookies = [session::logout_cookie(&app.config), sejf::ciasteczko(&app.config, None)];
    (AppendHeaders(cookies.map(|c| (header::SET_COOKIE, c))), axum::Json(json!({"ok": true}))).into_response()
}

async fn logout(State(app): Shared) -> Response {
    logged_out(&app)
}

#[derive(Deserialize)]
struct RegisterIn {
    email: String,
    unit: String,
    #[serde(default)]
    consent: bool,
    #[serde(default)]
    captcha: Option<String>,
}

async fn register(State(app): Shared, ClientIp(ip): ClientIp, Json(body): Json<RegisterIn>) -> Reply {
    max_len(&[("email", &body.email, 300), ("unit", &body.unit, 300), ("captcha", opt(&body.captcha), 2048)])?;
    blocking(move || {
        session::throttle_requests(&app, &ip)?;
        session::require_captcha(&app, body.captcha.as_deref(), &ip)?;
        if app.users.register(&body.email, &body.unit, body.consent)? {
            crate::log!("register: {} ({ip})", users::normalize_email(&body.email));
        }
        // Ta sama odpowiedź, gdy konto już istnieje.
        ok(json!({"ok": true}))
    })
    .await
}

#[derive(Deserialize)]
struct ResetRequestIn {
    email: String,
    #[serde(default)]
    captcha: Option<String>,
}

async fn reset_request(State(app): Shared, ClientIp(ip): ClientIp, Json(body): Json<ResetRequestIn>) -> Reply {
    max_len(&[("email", &body.email, 300), ("captcha", opt(&body.captcha), 2048)])?;
    blocking(move || {
        session::throttle_requests(&app, &ip)?;
        session::require_captcha(&app, body.captcha.as_deref(), &ip)?;
        app.users.request_reset(&body.email)?;
        crate::log!("reset request: {} ({ip})", users::normalize_email(&body.email));
        ok(json!({"ok": true}))
    })
    .await
}

fn me_data(app: &App, email: &str) -> Result<Value> {
    let account = app.users.get_active(email)?.unwrap_or_else(|| json!({}));
    let role = account["role"].as_str().unwrap_or("user");
    let mut data = json!({
        "email": email,
        "role": role,
        "unit": account["unit"].as_str().unwrap_or(""),
        "collect": account["collect"],
        "consent_needed": account["collect"].is_null(),
        "notice": collect::NOTICE,
        "app_url": app.config.app_url,
    });
    if role == "admin" {
        let everyone = app.users.all()?;
        data["pending"] = json!(everyone.iter().filter(|u| u["status"] == "pending").count());
        data["reset_requests"] =
            json!(everyone.iter().filter(|u| u["reset_requested"].as_str().is_some_and(|s| !s.is_empty())).count());
    }
    Ok(data)
}

async fn me(State(app): Shared, User(user): User) -> Reply {
    blocking(move || me_data(&app, &user).and_then(ok)).await
}

// --- moje konto -------------------------------------------------------------------
#[derive(Deserialize)]
struct AccountIn {
    #[serde(default)]
    unit: Option<String>,
    #[serde(default)]
    collect: Option<bool>,
}

async fn update_account(State(app): Shared, User(user): User, Json(body): Json<AccountIn>) -> Reply {
    max_len(&[("unit", opt(&body.unit), 300)])?;
    blocking(move || {
        app.users.update_profile(&user, body.unit.as_deref(), body.collect)?;
        if let Some(collect) = body.collect {
            crate::log!("consent: {user} -> {collect}");
        }
        me_data(&app, &user).and_then(ok)
    })
    .await
}

#[derive(Deserialize)]
struct PasswordChangeIn {
    old: String,
    new: String,
}

async fn change_password(State(app): Shared, User(user): User, Json(body): Json<PasswordChangeIn>) -> Reply {
    max_len(&[("old", &body.old, 500), ("new", &body.new, 500)])?;
    blocking(move || {
        let verified = app.users.verify(&user, &body.old)?;
        let key = if verified { sejf::otworz(&app, &user, &body.old)? } else { None };
        app.users.change_password(&user, &body.old, &body.new)?;
        if let Some(key) = key {
            sejf::przeloz(&app, &user, &body.new, &key)?;
        }
        crate::log!("password change: {user}");
        ok(json!({"ok": true}))
    })
    .await
}

#[derive(Deserialize)]
struct DeleteAccountIn {
    password: String,
}

async fn delete_account(State(app): Shared, User(user): User, Json(body): Json<DeleteAccountIn>) -> Result<Response> {
    max_len(&[("password", &body.password, 500)])?;
    blocking(move || {
        if !app.users.verify(&user, &body.password)? {
            return Err(Error::user("Nieprawidłowe hasło."));
        }
        app.users.remove(&user)?;
        app.forget(&user);
        crate::log!("account deleted by owner: {user}");
        Ok(logged_out(&app))
    })
    .await
}

// --- panel administratora -----------------------------------------------------------
async fn admin_list_users(State(app): Shared, _admin: Admin) -> Reply {
    blocking(move || ok(json!(app.users.all()?))).await
}

#[derive(Deserialize)]
struct AdminUserIn {
    email: String,
    #[serde(default)]
    role: Option<String>,
    #[serde(default)]
    unit: String,
    #[serde(default)]
    password: String,
}

fn check_role(role: &str) -> Result<()> {
    if !users::ROLES.contains(&role) {
        return Err(Error::new(422, "Pole „role” musi mieć wartość user albo admin."));
    }
    Ok(())
}

/// Hasło z żądania albo wygenerowane; w odpowiedzi tylko wygenerowane.
fn password_or_generated(given: &str) -> (String, String) {
    if given.is_empty() {
        let generated = util::token_urlsafe::<12>();
        (generated.clone(), generated)
    } else {
        (given.to_string(), String::new())
    }
}

async fn admin_add_user(State(app): Shared, Admin(admin): Admin, Json(body): Json<AdminUserIn>) -> Reply {
    max_len(&[("email", &body.email, 300), ("unit", &body.unit, 300), ("password", &body.password, 500)])?;
    let role = body.role.clone().unwrap_or_else(|| "user".into());
    check_role(&role)?;
    blocking(move || {
        let (password, shown) = password_or_generated(&body.password);
        app.users.add(&body.email, &password, &role, &body.unit, None)?;
        let email = users::normalize_email(&body.email);
        crate::log!("admin {admin}: add {email} ({role})");
        ok(json!({"email": email, "password": shown}))
    })
    .await
}

#[derive(Deserialize)]
struct AdminPasswordIn {
    #[serde(default)]
    password: String,
}

async fn set_password(app: Arc<App>, admin: String, email: String, body: AdminPasswordIn, approve: bool) -> Reply {
    max_len(&[("password", &body.password, 500)])?;
    blocking(move || {
        let (password, shown) = password_or_generated(&body.password);
        if approve {
            app.users.approve(&email, &password)?;
        } else {
            app.users.set_password(&email, &password)?;
        }
        crate::log!("admin {admin}: {} {email}", if approve { "approve" } else { "password" });
        ok(json!({"email": users::normalize_email(&email), "password": shown}))
    })
    .await
}

async fn admin_approve(State(app): Shared, Admin(admin): Admin, Path(email): Path<String>, Json(body): Json<AdminPasswordIn>) -> Reply {
    set_password(app, admin, email, body, true).await
}

async fn admin_set_password(State(app): Shared, Admin(admin): Admin, Path(email): Path<String>, Json(body): Json<AdminPasswordIn>) -> Reply {
    set_password(app, admin, email, body, false).await
}

#[derive(Deserialize)]
struct RoleIn {
    role: String,
}

async fn admin_set_role(State(app): Shared, Admin(admin): Admin, Path(email): Path<String>, Json(body): Json<RoleIn>) -> Reply {
    check_role(&body.role)?;
    blocking(move || {
        app.users.set_role(&email, &body.role)?;
        crate::log!("admin {admin}: role {email} -> {}", body.role);
        ok(json!({"ok": true}))
    })
    .await
}

async fn admin_remove_user(State(app): Shared, Admin(admin): Admin, Path(email): Path<String>) -> Reply {
    blocking(move || {
        app.users.remove(&email)?;
        app.forget(&email);
        crate::log!("admin {admin}: remove {email}");
        ok(json!({"ok": true}))
    })
    .await
}

async fn admin_dataset(State(app): Shared, Admin(admin): Admin) -> Result<Response> {
    blocking(move || {
        let records = collect::dataset_records(&app)?;
        crate::log!("admin {admin}: dataset export ({})", records.len());
        let body: String = records.iter().map(|r| format!("{r}\n")).collect();
        let headers = [
            (header::CONTENT_TYPE, "application/x-ndjson"),
            (header::CONTENT_DISPOSITION, "attachment; filename=\"zbior.jsonl\""),
        ];
        Ok((headers, body).into_response())
    })
    .await
}

// --- pamięć kategorii (administracja) -----------------------------------------------
async fn categories_pending(State(app): Shared, _admin: Admin, Query(q): Query<HashMap<String, String>>) -> Reply {
    let limit = query_int(&q, "limit", 100)?.clamp(1, 500);
    let offset = query_int(&q, "offset", 0)?.max(0);
    blocking(move || ok(json!({"items": app.memory.pending(limit, offset)?, "stats": app.memory.stats()?}))).await
}

#[derive(Deserialize)]
struct ResolveIn {
    #[serde(default)]
    category: Option<String>,
}

async fn categories_resolve(State(app): Shared, Admin(admin): Admin, Path(id): Path<String>, Json(body): Json<ResolveIn>) -> Reply {
    let id: i64 = id.parse().map_err(|_| Error::new(422, "Niepoprawny identyfikator."))?;
    max_len(&[("category", opt(&body.category), 10)])?;
    blocking(move || ok(app.memory.resolve(id, &admin, body.category.as_deref())?)).await
}

#[derive(Deserialize)]
struct CategoryLabelIn {
    name: String,
    category: String,
}

async fn categories_add(State(app): Shared, Admin(admin): Admin, Json(body): Json<CategoryLabelIn>) -> Reply {
    max_len(&[("name", &body.name, 300), ("category", &body.category, 10)])?;
    blocking(move || ok(app.memory.add(&body.name, &body.category, &admin, true)?)).await
}

// --- formularz ----------------------------------------------------------------------
async fn meta(State(app): Shared, User(user): User) -> Reply {
    blocking(move || ok(service::meta(&*app.profile(&user)?))).await
}

#[derive(Deserialize)]
struct CalcIn {
    expr: String,
}

async fn calc(_user: User, Json(body): Json<CalcIn>) -> Reply {
    max_len(&[("expr", &body.expr, 200)])?;
    blocking(move || ok(json!({"value": opis_core::eval_amount(&body.expr)}))).await
}

#[derive(Deserialize)]
struct DocumentRequest {
    #[serde(flatten)]
    doc: DocumentIn,
    #[serde(default)]
    ai_suggestion_id: String,
    #[serde(default)]
    categorization_id: String,
    #[serde(default)]
    items: Vec<LearnItem>,
    #[serde(default)]
    has_attachment: bool,
    #[serde(default)]
    source_text: String,
    #[serde(default)]
    source: String,
}

fn check_document(body: &DocumentRequest) -> Result<()> {
    let d = &body.doc;
    max_len(&[
        ("unit", &d.unit, 300),
        ("invoice_number", &d.invoice_number, 300),
        ("uwagi", &d.uwagi, 1000),
        ("refundacja", &d.refundacja, 300),
        ("forma_zwrotu", &d.forma_zwrotu, 300),
        ("forma_korekty", &d.forma_korekty, 300),
        ("kwota_15", &d.kwota_15, 300),
        ("zaksiegowano", &d.zaksiegowano, 300),
        ("zawyzona", &d.zawyzona, 300),
        ("poz_bank", &d.poz_bank, 300),
        ("lp", &d.lp, 20),
        ("ziher_ksiazka", &d.ziher_ksiazka, 20),
        ("ziher_wpis", &d.ziher_wpis, 20),
        ("ai_suggestion_id", &body.ai_suggestion_id, 64),
        ("categorization_id", &body.categorization_id, 64),
    ])?;
    if d.categories.len() > 20 || body.items.len() > 300 {
        return Err(Error::new(422, "Za dużo kategorii lub pozycji."));
    }
    for c in &d.categories {
        max_len(&[("key", &c.key, 10), ("cel", &c.cel, 300), ("kwota", &c.kwota, 100)])?;
    }
    for it in &body.items {
        max_len(&[
            ("name", &it.name, 200),
            ("raw_name", &it.raw_name, 200),
            ("amount", &it.amount, 50),
            ("category", opt(&it.category), 10),
            ("ai_category", opt(&it.ai_category), 10),
        ])?;
    }
    Ok(())
}

fn item_json(it: &LearnItem) -> Value {
    json!({"name": it.name, "raw_name": it.raw_name, "amount": it.amount, "category": it.category,
           "ai_category": it.ai_category})
}

/// Dawne generowanie bez PDF-a: walidacja, historia, liczniki opisów, zbiór danych, nauka.
async fn documents(State(app): Shared, User(user): User, Json(body): Json<DocumentRequest>) -> Reply {
    check_document(&body)?;
    let (worker, email) = (app.clone(), user.clone());
    let (context, items) = blocking(move || {
        let (app, user) = (worker, email);
        let mut context = service::context(&body.doc, chrono::Local::now().date_naive())?;
        let profile = app.profile(&user)?;
        service::remember_usage(&profile, &body.doc)?;
        let filename = service::output_filename(&body.doc.invoice_number);
        let doc = serde_json::to_value(&body.doc)?;
        profile.add_history(&doc, body.has_attachment, &filename)?;
        context["filename"] = json!(filename);
        if app.users.get_active(&user)?.is_some_and(|a| a["collect"] == true) {
            let find = |id: &str| if id.is_empty() { None } else { app.ai.suggestion(&user, id) };
            // Dane z ZiHeR nie trafiają do zbioru.
            let mut labels = doc.clone();
            if let Some(fields) = labels.as_object_mut() {
                for key in ["lp", "ziher_ksiazka", "ziher_wpis"] {
                    fields.shift_remove(key);
                }
            }
            let record = collect::Record {
                doc: &labels,
                has_attachment: body.has_attachment,
                source: &body.source,
                source_text: &body.source_text,
                suggestion: find(&body.ai_suggestion_id),
                categorization: find(&body.categorization_id).filter(|c| c.task == "categorize"),
                items: body.items.iter().map(item_json).collect(),
            };
            // Błąd zapisu zbioru nie może zepsuć generowania.
            if let Err(e) = collect::save(&app, &user, &record) {
                crate::log!("Nie udało się zapisać danych do zbioru ({user}): {e}");
            }
        }
        crate::log!("document: {user} ({filename})");
        Ok((context, body.items))
    })
    .await?;
    if !items.is_empty() {
        // W tle: embedding bywa wolny.
        app.background.fetch_add(1, Ordering::SeqCst);
        tokio::task::spawn_blocking(move || {
            if let Err(e) = categorize::learn(&app, &user, &items) {
                crate::log!("Nauka kategorii nie powiodła się: {e}");
            }
            app.background.fetch_sub(1, Ordering::SeqCst);
        });
    }
    ok(json!({"ok": true, "context": context}))
}

// --- AI -----------------------------------------------------------------------------
async fn ai_status(State(app): Shared, User(user): User, Sejf(sejf): Sejf) -> Reply {
    let worker = app.clone();
    let own = blocking(move || modele::for_invoices(&worker, &user, sejf.as_ref())).await?;
    ok(json!({
        "enabled": app.ai.enabled_for(own.as_ref()),
        "tasks": ai::TASKS.iter().map(|t| t.name).collect::<Vec<_>>(),
        "categorize": true,
        "min_confidence": app.ai.config.category_min_confidence,
    }))
}

/// Pola `invoice` (plik) i `text` z multipart albo urlencoded.
async fn invoice_form(app: &Arc<App>, request: Request) -> Result<(Option<Vec<u8>>, Option<String>)> {
    let kind = header_str(request.headers(), header::CONTENT_TYPE).to_lowercase();
    let bad = |_| Error::user("Niepoprawny formularz.");
    let (mut pdf, mut text) = (None, None);
    if kind.starts_with("multipart/form-data") {
        let mut form = Multipart::from_request(request, app).await.map_err(|_| Error::user("Niepoprawny formularz."))?;
        while let Some(field) = form.next_field().await.map_err(bad)? {
            match field.name() {
                Some("invoice") => {
                    let named = field.file_name().is_some_and(|n| !n.is_empty());
                    let data = field.bytes().await.map_err(bad)?;
                    if named || !data.is_empty() {
                        pdf = Some(data.to_vec());
                    }
                }
                Some("text") => text = Some(field.text().await.map_err(bad)?),
                _ => {}
            }
        }
    } else if kind.starts_with("application/x-www-form-urlencoded") {
        let body = Bytes::from_request(request, app).await.map_err(|e| Error::new(e.status().as_u16(), "Za duże żądanie."))?;
        text = url::form_urlencoded::parse(&body).find(|(k, _)| k == "text").map(|(_, v)| v.into_owned());
    }
    Ok((pdf, text.filter(|t| !t.trim().is_empty())))
}

async fn ai_invoice_number(State(app): Shared, User(user): User, Sejf(sejf): Sejf, request: Request) -> Reply {
    let (pdf, text) = invoice_form(&app, request).await?;
    blocking(move || {
        // Serwer nie czyta PDF-ów: plik idzie do modelu w całości.
        let input = match (&pdf, &text) {
            (Some(pdf), None) => {
                service::check_invoice_pdf(pdf)?;
                Input::PdfScan(pdf)
            }
            (None, Some(text)) => {
                if text.chars().count() > MAX_AI_TEXT_CHARS {
                    return Err(Error::user("Tekst jest za długi (limit 100 000 znaków)."));
                }
                Input::Text(text)
            }
            _ => return Err(Error::user("Podaj plik PDF albo tekst faktury (dokładnie jedno z nich).")),
        };
        let own = modele::for_invoices(&app, &user, sejf.as_ref())?;
        if own.as_ref().is_some_and(ai::Wlasny::lokalny) {
            return Err(Error::new(409, "Do faktur wybrano model lokalny — wywołuje go przeglądarka."));
        }
        let out = app.ai.run(&user, own.as_ref(), &ai::INVOICE_NUMBER, input, None, true)?;
        let mut result = out.data;
        result["suggestion_id"] = json!(out.suggestion_id);
        result["model"] = json!(app.ai.model_name(own.as_ref()));
        crate::log!("ai invoice-number: {user}");
        ok(result)
    })
    .await
}

#[derive(Deserialize)]
struct Tlo {
    /// `?tlo=1`: odpowiedź to numer pracy, a wynik odbiera się z `/api/ai/praca/{id}`.
    #[serde(default)]
    tlo: u8,
}

async fn ai_work(
    app: Arc<App>,
    user: String,
    tlo: &Tlo,
    f: impl FnOnce(&App, &str, &prace::Postep) -> Result<Value> + Send + 'static,
) -> Reply {
    let (worker, name) = (app.clone(), user.clone());
    if tlo.tlo == 1 {
        return ok(prace::zacznij(&app, &user, move |p| f(&worker, &name, p))?);
    }
    blocking(move || ok(f(&worker, &name, &prace::Postep::default())?)).await
}

async fn ai_work_state(State(app): Shared, User(user): User, Path(id): Path<String>) -> Reply {
    ok(prace::stan(&app, &user, &id)?)
}

async fn ai_work_stop(State(app): Shared, User(user): User, Path(id): Path<String>) -> Reply {
    prace::usun(&app, &user, &id);
    ok(json!({"ok": true}))
}

async fn ai_categorize(
    State(app): Shared,
    User(user): User,
    Sejf(sejf): Sejf,
    Query(tlo): Query<Tlo>,
    Json(body): Json<categorize::Request>,
) -> Reply {
    ai_work(app, user, &tlo, move |app, user, p| categorize::run(app, user, sejf.as_ref(), p, body)).await
}

#[derive(Deserialize)]
struct ForwardIn {
    model_id: String,
    instrukcja: String,
    tekst: String,
}

async fn ai_forward(State(app): Shared, User(user): User, Sejf(sejf): Sejf, Query(tlo): Query<Tlo>, Json(body): Json<ForwardIn>) -> Reply {
    max_len(&[("model_id", &body.model_id, 64), ("instrukcja", &body.instrukcja, 20_000), ("tekst", &body.tekst, 200_000)])?;
    if body.instrukcja.trim().is_empty() || body.tekst.trim().is_empty() {
        return Err(Error::user("Podaj instrukcję i tekst."));
    }
    ai_work(app, user, &tlo, move |app, user, _| {
        let own = modele::cloud(app, user, sejf.as_ref(), &body.model_id)?;
        let text = app.ai.forward(user, &own, &body.instrukcja, &body.tekst)?;
        crate::log!("ai przekaz: {user}");
        Ok(json!({"tekst": text}))
    })
    .await
}

#[derive(Deserialize)]
struct DescribeIn {
    haslo: String,
    kategoria: String,
    #[serde(default)]
    pozycje: Vec<String>,
}

async fn ai_describe(State(app): Shared, User(user): User, Sejf(sejf): Sejf, Query(tlo): Query<Tlo>, Json(body): Json<DescribeIn>) -> Reply {
    max_len(&[("haslo", &body.haslo, 300), ("kategoria", &body.kategoria, 10)])?;
    if body.pozycje.len() > ai::MAX_ITEMS {
        return Err(Error::new(422, "Za dużo pozycji."));
    }
    for name in &body.pozycje {
        max_len(&[("pozycje", name, ai::MAX_ITEM_NAME_CHARS)])?;
    }
    let (label, _, start) = service::CATEGORIES
        .iter()
        .find(|c| c.1 == body.kategoria)
        .ok_or_else(|| Error::user("Nieznana kategoria."))?;
    if body.haslo.trim().is_empty() {
        return Err(Error::user("Wpisz hasło, z którego AI ma ułożyć opis."));
    }
    let mut text = format!(
        "Kategoria: {label}\nPoczątek zdania: {start}\nHasło autora: {}",
        util::squash_spaces(&body.haslo)
    );
    if !body.pozycje.is_empty() {
        text.push_str("\nPozycje:");
        for name in &body.pozycje {
            text.push_str("\n- ");
            text.push_str(&util::squash_spaces(name));
        }
    }
    ai_work(app, user, &tlo, move |app, user, _| {
        let own = match modele::for_descriptions(app, user, sejf.as_ref())? {
            Wybor::Wspolny => None,
            Wybor::Wlasny(own) => Some(own),
            Wybor::Lokalny(_) => {
                return Err(Error::new(409, "Do opisów wybrano model lokalny — wywołuje go przeglądarka."));
            }
        };
        let out = app.ai.run(user, own.as_ref(), &ai::OPIS, Input::Text(&text), None, false)?;
        crate::log!("ai opis: {user}");
        Ok(out.data)
    })
    .await
}

async fn ai_describe_instruction(_user: User) -> Reply {
    ok(json!({"instrukcja": ai::with_schema(&ai::OPIS)}))
}

// --- własne modele i drużyna ----------------------------------------------------------
async fn get_models(State(app): Shared, User(user): User) -> Reply {
    blocking(move || ok(modele::list(&app, &user)?)).await
}

async fn add_model(State(app): Shared, User(user): User, Sejf(sejf): Sejf, Json(body): Json<ModelIn>) -> Reply {
    blocking(move || {
        let model = modele::save(&app, &user, sejf.as_ref(), None, &body)?;
        crate::log!("model add: {user}");
        ok(model)
    })
    .await
}

async fn update_model(State(app): Shared, User(user): User, Sejf(sejf): Sejf, Path(id): Path<String>, Json(body): Json<ModelIn>) -> Reply {
    blocking(move || {
        let model = modele::save(&app, &user, sejf.as_ref(), Some(&id), &body)?;
        crate::log!("model update: {user}");
        ok(model)
    })
    .await
}

async fn remove_model(State(app): Shared, User(user): User, Path(id): Path<String>) -> Reply {
    blocking(move || {
        modele::remove(&app, &user, &id)?;
        crate::log!("model remove: {user}");
        ok(json!({"ok": true}))
    })
    .await
}

async fn set_model_tasks(State(app): Shared, User(user): User, Json(body): Json<ZadaniaIn>) -> Reply {
    blocking(move || ok(modele::set_tasks(&app, &user, body)?)).await
}

async fn get_team(State(app): Shared, User(user): User) -> Reply {
    blocking(move || ok(druzyna::get(&app, &user)?)).await
}

async fn put_team(State(app): Shared, User(user): User, Json(body): Json<DruzynaIn>) -> Reply {
    blocking(move || ok(druzyna::put(&app, &user, body)?)).await
}

// --- baza faktur i ustawienia -------------------------------------------------------
async fn search_invoices(State(app): Shared, User(user): User, Query(q): Query<HashMap<String, String>>) -> Reply {
    let limit = query_int(&q, "limit", 30)?.clamp(1, 100) as usize;
    let text = q.get("q").cloned().unwrap_or_default();
    blocking(move || ok(service::search_invoices(&*app.profile(&user)?, &text, limit))).await
}

async fn sync_invoices(State(app): Shared, User(user): User) -> Reply {
    blocking(move || {
        let p = app.profile(&user)?;
        let count = service::sync_from_sheet(&app, &p)?;
        crate::log!("csv sync: {user} ({count})");
        ok(json!({"count": count, "last_update": service::settings(&p)["last_update"]}))
    })
    .await
}

async fn get_settings(State(app): Shared, User(user): User) -> Reply {
    blocking(move || ok(service::settings(&*app.profile(&user)?))).await
}

async fn put_settings(State(app): Shared, User(user): User, Json(body): Json<HashMap<String, Value>>) -> Reply {
    let mut changes = Vec::new();
    for key in service::SETTINGS_KEYS {
        match body.get(key) {
            None | Some(Value::Null) => {}
            Some(Value::String(v)) => {
                max_len(&[(key, v, if key == "arkusz" { 500 } else { 300 })])?;
                changes.push((key, v.clone()));
            }
            Some(_) => return Err(Error::new(422, format!("Pole „{key}” musi być tekstem."))),
        }
    }
    blocking(move || {
        crate::log!("settings: {user}");
        ok(service::update_settings(&app, &*app.profile(&user)?, &changes)?)
    })
    .await
}

// --- nabywcy ------------------------------------------------------------------------
async fn get_buyers(State(app): Shared, User(user): User) -> Reply {
    blocking(move || {
        let p = app.profile(&user)?;
        let selected = p.state.lock().unwrap().config.get("buyer_id").and_then(Value::as_str).unwrap_or("").to_string();
        // Id usuniętego nabywcy = brak wyboru.
        let selected = if app.buyers.get(&selected).is_some() { selected } else { String::new() };
        ok(json!({"items": app.buyers.list(), "selected": selected}))
    })
    .await
}

fn check_buyer_len(b: &BuyerData) -> Result<()> {
    max_len(&[("name", &b.name, 300), ("street", &b.street, 300), ("postal_code", &b.postal_code, 30),
              ("city", &b.city, 300), ("nip", &b.nip, 30)])
}

fn no_buyer() -> Error {
    Error::new(404, "Nie ma takiego nabywcy.")
}

async fn admin_add_buyer(State(app): Shared, Admin(admin): Admin, Json(body): Json<BuyerData>) -> Reply {
    check_buyer_len(&body)?;
    blocking(move || {
        let buyer = app.buyers.add(&body)?;
        crate::log!("admin {admin}: buyer add {}", buyer["id"]);
        ok(buyer)
    })
    .await
}

async fn admin_update_buyer(State(app): Shared, Admin(admin): Admin, Path(id): Path<String>, Json(body): Json<BuyerData>) -> Reply {
    check_buyer_len(&body)?;
    blocking(move || {
        let buyer = app.buyers.update(&id, &body)?.ok_or_else(no_buyer)?;
        crate::log!("admin {admin}: buyer update {id}");
        ok(buyer)
    })
    .await
}

async fn admin_remove_buyer(State(app): Shared, Admin(admin): Admin, Path(id): Path<String>) -> Reply {
    blocking(move || {
        if !app.buyers.remove(&id)? {
            return Err(no_buyer());
        }
        crate::log!("admin {admin}: buyer remove {id}");
        ok(json!({"ok": true}))
    })
    .await
}

// --- historia i statystyki ------------------------------------------------------------
async fn get_history(State(app): Shared, User(user): User, Query(q): Query<HashMap<String, String>>) -> Reply {
    let limit = query_int(&q, "limit", 200)?.clamp(1, profiles::HISTORY_LIMIT as i64) as usize;
    blocking(move || {
        let mut items = app.profile(&user)?.history();
        items.truncate(limit);
        ok(json!(items))
    })
    .await
}

async fn clear_history(State(app): Shared, User(user): User) -> Reply {
    blocking(move || {
        app.profile(&user)?.delete_history(None)?;
        crate::log!("history cleared: {user}");
        ok(json!({"ok": true}))
    })
    .await
}

async fn delete_history_entry(State(app): Shared, User(user): User, Path(id): Path<String>) -> Reply {
    blocking(move || {
        app.profile(&user)?.delete_history(Some(&id))?;
        ok(json!({"ok": true}))
    })
    .await
}

async fn get_stats(State(app): Shared, User(user): User) -> Reply {
    blocking(move || ok(app.profile(&user)?.stats(service::category_label))).await
}

fn global_history(app: &App) -> Result<Vec<Value>> {
    let mut items = Vec::new();
    for account in app.users.all()? {
        let email = account["email"].as_str().unwrap_or("");
        for mut entry in app.profiles.history_of(email) {
            entry["user"] = json!(email);
            items.push(entry);
        }
    }
    items.sort_by(|a, b| b["at"].as_str().cmp(&a["at"].as_str()));
    Ok(items)
}

async fn admin_history(State(app): Shared, _admin: Admin, Query(q): Query<HashMap<String, String>>) -> Reply {
    let limit = query_int(&q, "limit", 500)?.clamp(1, 5000) as usize;
    blocking(move || {
        let mut items = global_history(&app)?;
        items.truncate(limit);
        ok(json!(items))
    })
    .await
}

async fn admin_stats(State(app): Shared, _admin: Admin) -> Reply {
    blocking(move || ok(profiles::compute_stats(global_history(&app)?, service::category_label, None, true))).await
}

// --- router -------------------------------------------------------------------------
async fn security_headers(State(app): Shared, request: Request, next: Next) -> Response {
    let path = request.uri().path().to_string();
    let mut response = next.run(request).await;
    // Turnstile ładuje skrypt i ramkę z challenges.cloudflare.com — tylko gdy captcha jest włączona.
    let captcha = if app.config.captcha_enabled() { " https://challenges.cloudflare.com" } else { "" };
    // Tylko strona `/`: przeglądarka sama woła modele lokalne użytkownika.
    let connect = response
        .extensions()
        .get::<ConnectOrigins>()
        .map(|o| format!("connect-src {}; ", std::iter::once("'self'").chain(o.0.iter().map(String::as_str)).collect::<Vec<_>>().join(" ")))
        .unwrap_or_default();
    let csp = format!(
        "default-src 'self'; {connect}script-src 'self' 'wasm-unsafe-eval'{captcha}; worker-src 'self' blob:; \
         img-src 'self' data: blob:; frame-src 'self' blob:{captcha}; \
         object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'self'"
    );
    let headers = response.headers_mut();
    headers.insert(header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    headers.insert(header::REFERRER_POLICY, HeaderValue::from_static("no-referrer"));
    headers.insert(header::X_FRAME_OPTIONS, HeaderValue::from_static("SAMEORIGIN"));
    if let Ok(csp) = HeaderValue::from_str(&csp) {
        headers.insert(header::CONTENT_SECURITY_POLICY, csp);
    }
    if path.starts_with("/api") || path.starts_with("/auth") {
        headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    } else if path.starts_with("/static/") || path == "/" || path == "/login" {
        // Zawsze rewaliduj, żeby po aktualizacji nie został stary JS/CSS.
        headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"));
    }
    response
}

pub fn router(app: Arc<App>) -> Router {
    Router::new()
        .route("/", get(index))
        .route("/login", get(login_page))
        .route("/icon.png", get(icon))
        .route("/healthz", get(|| async { axum::Json(json!({"ok": true})) }))
        .route("/rozszerzenie", get(extension_page))
        .route("/rozszerzenie.zip", get(extension_zip))
        .route("/api/ksef/faktury", get(ksef_list))
        .route("/auth/config", get(auth_config))
        .route("/auth/google", get(google_start))
        .route("/auth/google/callback", get(google_callback))
        .route("/auth/login", post(login))
        .route("/auth/logout", post(logout))
        .route("/auth/register", post(register))
        .route("/auth/reset-request", post(reset_request))
        .route("/auth/me", get(me))
        .route("/api/account", put(update_account).delete(delete_account))
        .route("/api/account/password", post(change_password))
        .route("/api/admin/users", get(admin_list_users).post(admin_add_user))
        .route("/api/admin/users/{email}", delete(admin_remove_user))
        .route("/api/admin/users/{email}/approve", post(admin_approve))
        .route("/api/admin/users/{email}/password", post(admin_set_password))
        .route("/api/admin/users/{email}/role", put(admin_set_role))
        .route("/api/admin/dataset.jsonl", get(admin_dataset))
        .route("/api/admin/categories", post(categories_add))
        .route("/api/admin/categories/pending", get(categories_pending))
        .route("/api/admin/categories/{id}/resolve", post(categories_resolve))
        .route("/api/admin/buyers", post(admin_add_buyer))
        .route("/api/admin/buyers/{id}", put(admin_update_buyer).delete(admin_remove_buyer))
        .route("/api/admin/history", get(admin_history))
        .route("/api/admin/stats", get(admin_stats))
        .route("/api/meta", get(meta))
        .route("/api/calc", post(calc))
        .route("/api/documents", post(documents).layer(DefaultBodyLimit::max(4 * MIB)))
        .route("/api/ai/status", get(ai_status))
        .route("/api/ai/invoice-number", post(ai_invoice_number).layer(DefaultBodyLimit::max(27 * MIB)))
        .route("/api/ai/categorize", post(ai_categorize).layer(DefaultBodyLimit::max(36 * MIB)))
        .route("/api/ai/przekaz", post(ai_forward).layer(DefaultBodyLimit::max(4 * MIB)))
        .route("/api/ai/opis", post(ai_describe))
        .route("/api/ai/praca/{id}", get(ai_work_state).delete(ai_work_stop))
        .route("/api/ai/opis/instrukcja", get(ai_describe_instruction))
        .route("/api/modele", get(get_models).post(add_model))
        .route("/api/modele/zadania", put(set_model_tasks))
        .route("/api/modele/{id}", put(update_model).delete(remove_model))
        .route("/api/druzyna", get(get_team).put(put_team))
        .route("/api/invoices", get(search_invoices))
        .route("/api/invoices/sync", post(sync_invoices))
        .route("/api/settings", get(get_settings).put(put_settings))
        .route("/api/buyers", get(get_buyers))
        .route("/api/history", get(get_history).delete(clear_history))
        .route("/api/history/{id}", delete(delete_history_entry))
        .route("/api/stats", get(get_stats))
        .nest_service("/static", ServeDir::new(&app.config.web_dir))
        .fallback(|| async { not_found() })
        .layer(middleware::from_fn_with_state(app.clone(), security_headers))
        .with_state(app)
}

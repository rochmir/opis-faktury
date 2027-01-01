//! Konta w `DATA_DIR/users.json` (format jak w wersji pythonowej; nieznane pola, np. dawne
//! `tokens`, są zachowywane). Hasła: Argon2id z parametrami `argon2-cffi`.

use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use argon2::password_hash::{PasswordHash, PasswordHasher, PasswordVerifier, SaltString};
use argon2::{Algorithm, Argon2, Params, Version};
use serde_json::{Map, Value, json};

use crate::{Error, Result, util};

pub const MIN_PASSWORD_LEN: usize = 10;
pub const MAX_PENDING: usize = 50;
pub const MAX_UNIT_LEN: usize = 200;
pub const ROLES: [&str; 2] = ["user", "admin"];
const M_COST: u32 = 65536;
const T_COST: u32 = 3;
const P_COST: u32 = 4;
const HASH_LEN: usize = 32;

pub type User = Map<String, Value>;

pub struct Users {
    path: PathBuf,
    domains: Vec<String>,
    lock: Mutex<()>,
}

pub fn normalize_email(email: &str) -> String {
    email.trim().to_lowercase()
}

/// `^[^@\s]+@[^@\s]+\.[^@\s]+$`
fn email_valid(email: &str) -> bool {
    let Some((local, domain)) = email.split_once('@') else { return false };
    let inner_dot = domain.char_indices().any(|(i, c)| c == '.' && i > 0 && i + 1 < domain.len());
    !local.is_empty() && !domain.contains('@') && !email.chars().any(char::is_whitespace) && inner_dot
}

pub fn validate_password(password: &str) -> Result<()> {
    if password.chars().count() < MIN_PASSWORD_LEN {
        return Err(Error::user(format!("Hasło musi mieć co najmniej {MIN_PASSWORD_LEN} znaków.")));
    }
    Ok(())
}

pub(crate) fn hasher() -> Argon2<'static> {
    let params = Params::new(M_COST, T_COST, P_COST, Some(HASH_LEN)).expect("stałe parametry Argon2");
    Argon2::new(Algorithm::Argon2id, Version::V0x13, params)
}

pub fn hash_password(password: &str) -> Result<String> {
    let salt = SaltString::encode_b64(&util::random_bytes::<16>()).map_err(Error::internal)?;
    Ok(hasher().hash_password(password.as_bytes(), &salt).map_err(Error::internal)?.to_string())
}

/// Parametry bierzemy z samego hasha.
fn password_matches(stored: &str, password: &str) -> bool {
    PasswordHash::new(stored).is_ok_and(|hash| Argon2::default().verify_password(password.as_bytes(), &hash).is_ok())
}

pub fn needs_rehash(stored: &str) -> bool {
    let Ok(hash) = PasswordHash::new(stored) else { return true };
    let Ok(params) = Params::try_from(&hash) else { return true };
    hash.algorithm.as_str() != "argon2id"
        || hash.version != Some(19)
        || (params.m_cost(), params.t_cost(), params.p_cost()) != (M_COST, T_COST, P_COST)
        || hash.hash.is_none_or(|h| h.len() != HASH_LEN)
}

/// Hash do weryfikacji, gdy konta nie ma: czas odpowiedzi nie zdradza, które adresy istnieją.
fn dummy_hash() -> &'static str {
    static DUMMY: OnceLock<String> = OnceLock::new();
    DUMMY.get_or_init(|| hash_password("nieistniejace-konto").expect("Argon2"))
}

fn text<'a>(user: &'a User, key: &str) -> &'a str {
    user.get(key).and_then(Value::as_str).unwrap_or("")
}

fn find(data: &[User], email: &str) -> Option<usize> {
    let email = normalize_email(email);
    data.iter().position(|u| normalize_email(text(u, "email")) == email)
}

fn require(data: &[User], email: &str) -> Result<usize> {
    find(data, email).ok_or_else(|| Error::user(format!("Brak użytkownika {}.", normalize_email(email))))
}

fn public(user: &User) -> Value {
    let mut out = user.clone();
    out.retain(|k, _| k != "password_hash" && k != "tokens");
    Value::Object(out)
}

fn ensure_admin_left(data: &[User], losing: &str) -> Result<()> {
    let admins: Vec<&str> = data
        .iter()
        .filter(|u| text(u, "role") == "admin" && text(u, "status") == "active")
        .map(|u| text(u, "email"))
        .collect();
    if admins == [normalize_email(losing)] {
        return Err(Error::user("To ostatni administrator — najpierw nadaj rolę admina komuś innemu."));
    }
    Ok(())
}

fn clean_unit(unit: &str) -> String {
    util::truncate(unit.trim(), MAX_UNIT_LEN)
}

fn now() -> String {
    util::now("%Y-%m-%d %H:%M")
}

#[allow(clippy::too_many_arguments)]
fn new_user(email: &str, hash: Value, role: &str, status: &str, unit: String, collect: Option<bool>) -> User {
    let Value::Object(user) = json!({
        "email": email, "password_hash": hash, "role": role, "status": status, "unit": unit,
        "collect": collect, "consent_at": collect.map(|_| now()), "reset_requested": null, "created": now(),
    }) else {
        unreachable!()
    };
    user
}

impl Users {
    pub fn new(data_dir: &Path, domains: Vec<String>) -> Users {
        Users { path: data_dir.join("users.json"), domains, lock: Mutex::new(()) }
    }

    pub fn allowed_domains(&self) -> &[String] {
        &self.domains
    }

    fn load(&self) -> Result<Vec<User>> {
        if !self.path.exists() {
            return Ok(Vec::new());
        }
        let mut file: Value = serde_json::from_slice(&std::fs::read(&self.path)?)?;
        let list = file.get_mut("users").map(Value::take).unwrap_or_else(|| json!([]));
        let mut users: Vec<User> = serde_json::from_value(list)?;
        for user in &mut users {
            // Starsze wpisy (sprzed ról) — domyślne wartości.
            for (key, value) in [
                ("role", json!("user")),
                ("status", json!("active")),
                ("unit", json!("")),
                ("collect", Value::Null),
                ("consent_at", Value::Null),
                ("reset_requested", Value::Null),
            ] {
                user.entry(key).or_insert(value);
            }
        }
        Ok(users)
    }

    fn save(&self, users: &[User]) -> Result<()> {
        util::write_atomic(&self.path, &util::pretty(&json!({"users": users}), b"  ")?)?;
        util::group_writable(&self.path);
        Ok(())
    }

    /// Odczyt-zmiana-zapis pod blokadą; zapis tylko, gdy `change` zwróci `true`.
    fn modify(&self, change: impl FnOnce(&mut Vec<User>) -> Result<bool>) -> Result<bool> {
        let _guard = self.lock.lock().unwrap();
        let mut data = self.load()?;
        let changed = change(&mut data)?;
        if changed {
            self.save(&data)?;
        }
        Ok(changed)
    }

    /// Wszystkie konta bez hashy haseł.
    pub fn all(&self) -> Result<Vec<Value>> {
        Ok(self.load()?.iter().map(public).collect())
    }

    pub fn get(&self, email: &str) -> Result<Option<Value>> {
        let data = self.load()?;
        Ok(find(&data, email).map(|i| public(&data[i])))
    }

    pub fn get_active(&self, email: &str) -> Result<Option<Value>> {
        Ok(self.get(email)?.filter(|u| u["status"] == "active"))
    }

    pub fn has_users(&self) -> Result<bool> {
        Ok(!self.load()?.is_empty())
    }

    /// Aktywne konto (admin / CLI).
    pub fn add(&self, email: &str, password: &str, role: &str, unit: &str, collect: Option<bool>) -> Result<()> {
        let email = normalize_email(email);
        if !email_valid(&email) {
            return Err(Error::user(format!("Niepoprawny adres e-mail: '{email}'")));
        }
        validate_password(password)?;
        if !ROLES.contains(&role) {
            return Err(Error::user(format!("Nieznana rola: {role}")));
        }
        self.modify(|data| {
            if find(data, &email).is_some() {
                return Err(Error::user(format!("Użytkownik {email} już istnieje.")));
            }
            let hash = json!(hash_password(password)?);
            data.push(new_user(&email, hash, role, "active", clean_unit(unit), collect));
            Ok(true)
        })?;
        Ok(())
    }

    /// Zgłoszenie z formularza (czeka na akceptację). `false`, gdy konto istnieje albo kolejka pełna.
    pub fn register(&self, email: &str, unit: &str, consent: bool) -> Result<bool> {
        let email = normalize_email(email);
        if !email_valid(&email) {
            return Err(Error::user(format!("Niepoprawny adres e-mail: '{email}'")));
        }
        let domain = email.rsplit('@').next().unwrap_or("");
        if !self.domains.iter().any(|d| d == domain) {
            let list: Vec<String> = self.domains.iter().map(|d| format!("@{d}")).collect();
            return Err(Error::user(format!("Dozwolone są tylko adresy w domenie: {}", list.join(", "))));
        }
        let unit = clean_unit(unit);
        if unit.is_empty() {
            return Err(Error::user("Podaj swoją jednostkę."));
        }
        self.modify(|data| {
            if find(data, &email).is_some() || data.iter().filter(|u| text(u, "status") == "pending").count() >= MAX_PENDING {
                return Ok(false);
            }
            let mut user = new_user(&email, Value::Null, "user", "pending", unit, Some(consent));
            user.insert("consent_at".into(), json!(now()));
            data.push(user);
            Ok(true)
        })
    }

    pub fn approve(&self, email: &str, password: &str) -> Result<()> {
        validate_password(password)?;
        self.modify(|data| {
            let i = require(data, email)?;
            if text(&data[i], "status") != "pending" {
                return Err(Error::user("To konto jest już aktywne."));
            }
            data[i].insert("status".into(), json!("active"));
            data[i].insert("password_hash".into(), json!(hash_password(password)?));
            Ok(true)
        })?;
        Ok(())
    }

    /// Ustaw hasło (admin / CLI). Zamyka prośbę o nowe hasło.
    pub fn set_password(&self, email: &str, password: &str) -> Result<()> {
        validate_password(password)?;
        self.modify(|data| {
            let i = require(data, email)?;
            if text(&data[i], "status") != "active" {
                return Err(Error::user("Konto czeka na akceptację — użyj „Akceptuj”."));
            }
            data[i].insert("password_hash".into(), json!(hash_password(password)?));
            data[i].insert("reset_requested".into(), Value::Null);
            data[i].shift_remove("tokens");
            Ok(true)
        })?;
        Ok(())
    }

    pub fn change_password(&self, email: &str, old: &str, new: &str) -> Result<()> {
        if !self.verify(email, old)? {
            return Err(Error::user("Obecne hasło jest nieprawidłowe."));
        }
        if old == new {
            return Err(Error::user("Nowe hasło musi się różnić od obecnego."));
        }
        self.set_password(email, new)
    }

    pub fn request_reset(&self, email: &str) -> Result<()> {
        self.modify(|data| match find(data, email) {
            Some(i) if text(&data[i], "status") == "active" => {
                data[i].insert("reset_requested".into(), json!(now()));
                Ok(true)
            }
            _ => Ok(false),
        })?;
        Ok(())
    }

    pub fn set_role(&self, email: &str, role: &str) -> Result<()> {
        if !ROLES.contains(&role) {
            return Err(Error::user(format!("Nieznana rola: {role}")));
        }
        self.modify(|data| {
            let i = require(data, email)?;
            if text(&data[i], "role") == "admin" && role != "admin" {
                ensure_admin_left(data, email)?;
            }
            data[i].insert("role".into(), json!(role));
            Ok(true)
        })?;
        Ok(())
    }

    pub fn update_profile(&self, email: &str, unit: Option<&str>, collect: Option<bool>) -> Result<()> {
        self.modify(|data| {
            let i = require(data, email)?;
            if let Some(unit) = unit {
                data[i].insert("unit".into(), json!(clean_unit(unit)));
            }
            if let Some(collect) = collect {
                data[i].insert("collect".into(), json!(collect));
                data[i].insert("consent_at".into(), json!(now()));
            }
            Ok(true)
        })?;
        Ok(())
    }

    pub fn remove(&self, email: &str) -> Result<()> {
        self.modify(|data| {
            let i = require(data, email)?;
            if text(&data[i], "role") == "admin" {
                ensure_admin_left(data, email)?;
            }
            data.remove(i);
            Ok(true)
        })?;
        Ok(())
    }

    /// Dane logowania aktywnego konta; odświeża hash, gdy zmieniły się parametry Argon2.
    /// Blokada przez cały czas: naraz liczy się tylko jeden Argon2 (64 MiB).
    pub fn verify(&self, email: &str, password: &str) -> Result<bool> {
        let _guard = self.lock.lock().unwrap();
        let mut data = self.load()?;
        let account = find(&data, email)
            .filter(|&i| text(&data[i], "status") == "active" && !text(&data[i], "password_hash").is_empty());
        let stored = match account {
            Some(i) => text(&data[i], "password_hash").to_string(),
            None => dummy_hash().to_string(),
        };
        let matches = password_matches(&stored, password);
        let Some(i) = account.filter(|_| matches) else { return Ok(false) };
        if needs_rehash(&stored) {
            data[i].insert("password_hash".into(), json!(hash_password(password)?));
            self.save(&data)?;
        }
        Ok(true)
    }

    /// Pierwsze konto (admin), gdy lista jest pusta.
    pub fn bootstrap(&self, email: &str, password: &str) -> Result<()> {
        if !email.trim().is_empty() && !password.is_empty() && !self.has_users()? {
            self.add(email.trim(), password, "admin", "", None)?;
            crate::log!("Utworzono pierwsze konto (admin): {}", normalize_email(email));
        }
        Ok(())
    }
}

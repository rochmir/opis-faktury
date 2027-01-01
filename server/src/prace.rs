//! Praca AI w tle. Proxy (np. Cloudflare po 100 s, błąd 524) zrywa długie żądania, więc przeglądarka dostaje numer
//! pracy i co chwilę pyta o stan. Dzięki temu widać też etap i da się pracę zatrzymać.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use crate::{App, Error, Result, util};

const TTL: Duration = Duration::from_secs(30 * 60);
const MAX_RUNNING: usize = 5;

/// Etap widoczny dla użytkownika i znak zatrzymania.
#[derive(Default)]
pub struct Postep {
    etap: Mutex<String>,
    stop: AtomicBool,
}

impl Postep {
    pub fn etap(&self, text: impl Into<String>) {
        *self.etap.lock().unwrap() = text.into();
    }

    /// Przed każdym płatnym zapytaniem: po zatrzymaniu następne już nie wychodzi.
    pub fn sprawdz(&self) -> Result<()> {
        if self.stop.load(Ordering::SeqCst) { Err(Error::new(409, "Zatrzymano.")) } else { Ok(()) }
    }
}

struct Praca {
    user: String,
    postep: Arc<Postep>,
    wynik: Option<Result<Value>>,
    start: Instant,
}

#[derive(Default)]
pub struct Prace(Mutex<HashMap<String, Praca>>);

pub fn zacznij(app: &Arc<App>, user: &str, f: impl FnOnce(&Postep) -> Result<Value> + Send + 'static) -> Result<Value> {
    let (id, postep) = (util::token_urlsafe::<18>(), Arc::new(Postep::default()));
    let mut all = app.prace.0.lock().unwrap();
    all.retain(|_, p| p.start.elapsed() < TTL);
    if all.values().filter(|p| p.user == user && p.wynik.is_none()).count() >= MAX_RUNNING {
        return Err(Error::new(429, "Za dużo zadań AI naraz. Poczekaj, aż któreś się skończy."));
    }
    all.insert(id.clone(), Praca { user: user.into(), postep: postep.clone(), wynik: None, start: Instant::now() });
    drop(all);
    let (app, key) = (app.clone(), id.clone());
    let work = tokio::task::spawn_blocking(move || f(&postep));
    tokio::spawn(async move {
        let wynik = work.await.unwrap_or_else(|e| Err(Error::internal(e)));
        if let Some(praca) = app.prace.0.lock().unwrap().get_mut(&key) {
            praca.wynik = Some(wynik);
        }
    });
    Ok(json!({"praca": id}))
}

/// Błąd pracy wraca jako dane: proxy potrafi podmienić treść odpowiedzi 502 i 503.
pub fn stan(app: &App, user: &str, id: &str) -> Result<Value> {
    let all = app.prace.0.lock().unwrap();
    let praca = all.get(id).filter(|p| p.user == user).ok_or_else(|| {
        Error::new(404, "Serwer zgubił to zadanie (mógł się uruchomić ponownie). Spróbuj jeszcze raz.")
    })?;
    Ok(match &praca.wynik {
        None => json!({"gotowe": false, "etap": *praca.postep.etap.lock().unwrap()}),
        Some(Ok(wynik)) => json!({"gotowe": true, "wynik": wynik}),
        Some(Err(e)) => json!({"gotowe": true, "blad": {"status": e.status, "tresc": e.message}}),
    })
}

/// Zatrzymuje trwającą pracę i zapomina wynik. Powtórzenie nie szkodzi.
pub fn usun(app: &App, user: &str, id: &str) {
    let mut all = app.prace.0.lock().unwrap();
    if all.get(id).is_some_and(|p| p.user == user) {
        all.remove(id).unwrap().postep.stop.store(true, Ordering::SeqCst);
    }
}

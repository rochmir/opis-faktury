//! Serwer aplikacji VATra — port `legacy/app` bez obróbki zdjęć i PDF-ów
//! (to robi przeglądarka). Dane w `DATA_DIR` są w tym samym formacie co w wersji pythonowej.

pub mod ai;
pub mod buyers;
pub mod categorize;
pub mod catmemory;
pub mod collect;
pub mod config;
pub mod druzyna;
pub mod error;
pub mod google;
pub mod http;
pub mod ksef;
pub mod modele;
pub mod net;
pub mod prace;
pub mod profiles;
pub mod rozszerzenie;
pub mod sejf;
pub mod service;
pub mod session;
pub mod users;
pub mod util;

use std::sync::{Arc, Mutex};
use std::sync::atomic::AtomicUsize;

pub use config::Config;
pub use error::{Error, Result};

/// Cały stan procesu.
pub struct App {
    pub config: Config,
    pub net: Arc<dyn net::Net>,
    pub users: users::Users,
    pub profiles: profiles::Profiles,
    pub buyers: buyers::Buyers,
    pub memory: catmemory::CategoryMemory,
    pub ai: ai::Ai,
    pub limiter: session::RateLimiter,
    pub secret: String,
    /// Chroni odczyt-zmianę-zapis `modele.json` i `druzyna.json`.
    pub files: Mutex<()>,
    pub prace: prace::Prace,
    /// Liczba zadań w tle (nauka pamięci kategorii), które jeszcze trwają.
    pub background: AtomicUsize,
}

impl App {
    pub fn new(config: Config, net: Arc<dyn net::Net>) -> Result<Arc<App>> {
        std::fs::create_dir_all(&config.data_dir)?;
        let ai = ai::Ai::new(config.ai.clone(), net.clone());
        let embedder = ai.embedder();
        let memory = catmemory::CategoryMemory::open(
            &config.data_dir.join(catmemory::DB_FILENAME),
            Some(embedder),
            &config.ai.embed_model,
        )?;
        let secret = session::session_secret(&config)?;
        Ok(Arc::new(App {
            users: users::Users::new(&config.data_dir, config.allowed_domains.clone()),
            profiles: profiles::Profiles::new(&config.data_dir),
            buyers: buyers::Buyers::new(&config.data_dir),
            memory,
            ai,
            limiter: Default::default(),
            files: Default::default(),
            prace: Default::default(),
            secret,
            background: AtomicUsize::new(0),
            net,
            config,
        }))
    }

    /// Ustawienia, baza i historia użytkownika (jednostka z konta dla nowych profili).
    pub fn profile(&self, email: &str) -> Result<Arc<profiles::Profile>> {
        let account = self.users.get(email)?;
        let unit = account.as_ref().and_then(|a| a["unit"].as_str()).unwrap_or("");
        self.profiles.get(email, unit)
    }

    /// Usunięcie danych po skasowaniu konta.
    pub fn forget(&self, email: &str) {
        let email = users::normalize_email(email);
        self.profiles.remove(&email);
        if let Err(e) = self.memory.forget_user(&email) {
            log!("Nie udało się wyczyścić pamięci kategorii po usunięciu konta: {e}");
        }
    }
}

/// Błąd z kodem HTTP i komunikatem dla użytkownika.
#[derive(Debug, Clone)]
pub struct Error {
    pub status: u16,
    pub message: String,
    /// Błąd usługi AI (rozpoznawanie pozycji umie go obejść częściowym wynikiem).
    pub ai: bool,
}

pub type Result<T> = std::result::Result<T, Error>;

impl Error {
    pub fn new(status: u16, message: impl Into<String>) -> Self {
        Error { status, message: message.into(), ai: false }
    }
    /// Błąd po stronie danych wejściowych (400).
    pub fn user(message: impl Into<String>) -> Self {
        Self::new(400, message)
    }
    pub fn ai(status: u16, message: impl Into<String>) -> Self {
        Error { status, message: message.into(), ai: true }
    }
    /// Błąd wewnętrzny: szczegóły tylko w logu.
    pub fn internal(detail: impl std::fmt::Display) -> Self {
        crate::log!("błąd wewnętrzny: {detail}");
        Self::new(500, "Błąd serwera.")
    }
}

impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for Error {}

impl From<std::io::Error> for Error {
    fn from(e: std::io::Error) -> Self {
        Error::internal(e)
    }
}
impl From<rusqlite::Error> for Error {
    fn from(e: rusqlite::Error) -> Self {
        Error::internal(e)
    }
}
impl From<serde_json::Error> for Error {
    fn from(e: serde_json::Error) -> Self {
        Error::internal(e)
    }
}

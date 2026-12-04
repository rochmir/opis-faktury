use std::path::PathBuf;

use ipnet::IpNet;

#[derive(Clone, Debug)]
pub struct AiConfig {
    pub key: String,
    pub model: String,
    pub embed_model: String,
    pub rate_per_hour: usize,
    pub category_min_confidence: f64,
    pub name_fix_min_confidence: f64,
}

impl Default for AiConfig {
    fn default() -> Self {
        AiConfig {
            key: String::new(),
            model: "gemini-2.5-flash".into(),
            embed_model: "gemini-embedding-001".into(),
            rate_per_hour: 60,
            category_min_confidence: 0.9,
            name_fix_min_confidence: 0.85,
        }
    }
}

/// Konfiguracja ze zmiennych środowiskowych (te same nazwy co w wersji pythonowej).
#[derive(Clone, Debug)]
pub struct Config {
    pub data_dir: PathBuf,
    pub web_dir: PathBuf,
    pub cookie_secure: bool,
    pub app_url: String,
    pub secret_key: String,
    pub session_hours: i64,
    pub allowed_domains: Vec<String>,
    pub turnstile_site_key: String,
    pub turnstile_secret_key: String,
    pub captcha_exempt: Vec<IpNet>,
    /// Proxy, którym ufamy w `X-Forwarded-For` (jak `--forwarded-allow-ips` uvicorna).
    pub trusted_proxies: Vec<IpNet>,
    /// `*` w `FORWARDED_ALLOW_IPS`.
    pub trust_all_proxies: bool,
    pub ai: AiConfig,
}

/// Lista sieci lub pojedynczych adresów po przecinku.
pub fn parse_networks(raw: &str) -> Vec<IpNet> {
    raw.split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .filter_map(|s| {
            let net = s.parse::<IpNet>().ok().or_else(|| s.parse::<std::net::IpAddr>().ok().map(IpNet::from));
            if net.is_none() && s != "*" {
                crate::log!("Niepoprawna sieć: {s:?}");
            }
            net
        })
        .collect()
}

pub fn parse_domains(raw: &str) -> Vec<String> {
    raw.split(',')
        .map(|d| d.trim().to_lowercase().trim_start_matches('@').to_string())
        .filter(|d| !d.is_empty())
        .collect()
}

pub fn confidence(raw: &str, default: f64) -> f64 {
    match raw.trim().parse::<f64>() {
        Ok(v) if !v.is_nan() => v.clamp(0.0, 1.0),
        _ => default,
    }
}

impl Config {
    pub fn from_env() -> Config {
        Self::from_vars(|name| std::env::var(name).ok())
    }

    pub fn from_vars(var: impl Fn(&str) -> Option<String>) -> Config {
        let get = |name: &str| var(name).unwrap_or_default().trim().to_string();
        let or = |name: &str, default: &str| {
            let v = get(name);
            if v.is_empty() { default.to_string() } else { v }
        };
        let defaults = AiConfig::default();
        let forwarded = var("FORWARDED_ALLOW_IPS").unwrap_or_else(|| "127.0.0.1".into());
        Config {
            data_dir: or("DATA_DIR", "/data").into(),
            web_dir: or("WEB_DIR", "web").into(),
            cookie_secure: !["0", "false", "no"].contains(&var("COOKIE_SECURE").unwrap_or_else(|| "1".into()).as_str()),
            app_url: get("APP_URL").trim_end_matches('/').to_string(),
            secret_key: get("SECRET_KEY"),
            session_hours: or("SESSION_HOURS", "12").parse().unwrap_or(12),
            allowed_domains: parse_domains(&var("ALLOWED_EMAIL_DOMAIN").unwrap_or_else(|| "zhr.pl".into())),
            turnstile_site_key: get("TURNSTILE_SITE_KEY"),
            turnstile_secret_key: get("TURNSTILE_SECRET_KEY"),
            captcha_exempt: parse_networks(&var("CAPTCHA_EXEMPT_NETWORKS").unwrap_or_else(|| "10.0.0.0/8".into())),
            trusted_proxies: parse_networks(&forwarded),
            trust_all_proxies: forwarded.split(',').any(|s| s.trim() == "*"),
            ai: AiConfig {
                key: get("GEMINI_API_KEY"),
                model: or("GEMINI_MODEL", &defaults.model),
                embed_model: or("GEMINI_EMBED_MODEL", &defaults.embed_model),
                rate_per_hour: or("AI_RATE_PER_HOUR", "60").parse::<i64>().map_or(60, |n| n.max(1) as usize),
                category_min_confidence: confidence(&get("AI_CATEGORY_MIN_CONFIDENCE"), defaults.category_min_confidence),
                name_fix_min_confidence: confidence(&get("AI_NAME_FIX_MIN_CONFIDENCE"), defaults.name_fix_min_confidence),
            },
        }
    }

    pub fn captcha_enabled(&self) -> bool {
        !self.turnstile_site_key.is_empty() && !self.turnstile_secret_key.is_empty()
    }
}

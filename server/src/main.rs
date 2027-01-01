//! `opis-server` — serwer; `opis-server users …` — zarządzanie kontami.

use std::net::SocketAddr;
use std::process::ExitCode;
use std::sync::Arc;

use opis_server::{App, Config, Error, Result, http, log, net::RealNet, users};

const USAGE: &str = "Użycie:
  opis-server                      uruchom serwer (BIND, domyślnie 0.0.0.0:8000)
  opis-server users list
  opis-server users add EMAIL [--admin] [--unit \"...\"]
  opis-server users approve EMAIL
  opis-server users passwd EMAIL
  opis-server users role EMAIL user|admin
  opis-server users remove EMAIL
  opis-server users hash           tylko wygeneruj hash hasła";

fn ask(prompt: &str) -> Result<String> {
    Ok(rpassword::prompt_password(prompt)?)
}

/// Hasło z terminala; puste = wygeneruj (i pokaż po zapisaniu).
fn password_or_generated() -> Result<(String, bool)> {
    let first = ask("Hasło (puste = wygeneruj): ")?;
    if first.is_empty() {
        return Ok((opis_server::util::token_urlsafe::<12>(), true));
    }
    if ask("Powtórz hasło: ")? != first {
        return Err(Error::user("Hasła się różnią."));
    }
    Ok((first, false))
}

fn users_cli(config: &Config, args: &[&str]) -> Result<()> {
    std::fs::create_dir_all(&config.data_dir)?;
    let store = users::Users::new(&config.data_dir, config.allowed_domains.clone());
    let show = |password: &str, generated: bool| {
        if generated {
            println!("Wygenerowane hasło (przekaż użytkownikowi, nie jest nigdzie zapisane): {password}");
        }
    };
    match args {
        ["list"] => {
            let all = store.all()?;
            for u in &all {
                let s = |k: &str| u[k].as_str().unwrap_or("");
                let flags = if s("reset_requested").is_empty() { "" } else { " [prośba o hasło]" };
                println!("{:<35} {:<6} {:<8} {}{flags}", s("email"), s("role"), s("status"), s("unit"));
            }
            if all.is_empty() {
                println!("(brak kont)");
            }
        }
        ["add", email, options @ ..] => {
            let (mut role, mut unit, mut rest) = ("user", "", options);
            while let Some((first, tail)) = rest.split_first() {
                match (*first, tail) {
                    ("--admin", _) => (role, rest) = ("admin", tail),
                    ("--unit", [value, tail @ ..]) => (unit, rest) = (value, tail),
                    _ => return Err(Error::user(USAGE)),
                }
            }
            let (password, generated) = password_or_generated()?;
            store.add(email, &password, role, unit, None)?;
            println!("Dodano {}.", users::normalize_email(email));
            show(&password, generated);
        }
        [command @ ("approve" | "passwd"), email] => {
            let (password, generated) = password_or_generated()?;
            if *command == "approve" {
                store.approve(email, &password)?;
                println!("Zaakceptowano {}.", users::normalize_email(email));
            } else {
                store.set_password(email, &password)?;
                println!("Zmieniono hasło dla {}.", users::normalize_email(email));
            }
            show(&password, generated);
        }
        ["role", email, role] => {
            store.set_role(email, role)?;
            println!("{}: rola {role}.", users::normalize_email(email));
        }
        ["remove", email] => {
            store.remove(email)?;
            println!("Usunięto {}.", users::normalize_email(email));
        }
        ["hash"] => {
            let password = ask("Hasło: ")?;
            users::validate_password(&password)?;
            println!("{}", users::hash_password(&password)?);
        }
        _ => return Err(Error::user(USAGE)),
    }
    Ok(())
}

#[cfg(unix)]
async fn shutdown() {
    use tokio::signal::unix::{SignalKind, signal};
    let mut term = signal(SignalKind::terminate()).expect("SIGTERM");
    tokio::select! {
        _ = term.recv() => {}
        _ = tokio::signal::ctrl_c() => {}
    }
}

#[cfg(not(unix))]
async fn shutdown() {
    let _ = tokio::signal::ctrl_c().await;
}

async fn serve(config: Config) -> Result<()> {
    let app = App::new(config, Arc::new(RealNet))?;
    let var = |name: &str| std::env::var(name).unwrap_or_default();
    app.users.bootstrap(&var("ADMIN_EMAIL"), &var("ADMIN_PASSWORD"))?;
    if !app.users.has_users()? {
        log!("Brak kont! Dodaj: docker compose exec app opis-server users add EMAIL --admin");
    }
    if !app.config.captcha_enabled() {
        log!("Captcha wyłączona — ustaw TURNSTILE_SITE_KEY i TURNSTILE_SECRET_KEY w .env.");
    }
    let bind = Some(var("BIND")).filter(|b| !b.is_empty()).unwrap_or_else(|| "0.0.0.0:8000".into());
    let listener = tokio::net::TcpListener::bind(&bind).await?;
    log!("nasłuchuję na {bind}");
    let service = http::router(app).into_make_service_with_connect_info::<SocketAddr>();
    axum::serve(listener, service).with_graceful_shutdown(shutdown()).await?;
    Ok(())
}

#[tokio::main]
async fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    let config = Config::from_env();
    let result = match args.as_slice() {
        [] | ["serve"] => serve(config).await,
        ["users", rest @ ..] => users_cli(&config, rest),
        _ => Err(Error::user(USAGE)),
    };
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("Błąd: {e}");
            ExitCode::FAILURE
        }
    }
}

"use strict";

const $ = (id) => document.getElementById(id);
const cfg = { captcha_site_key: "", domains: [], min_password: 10, notice: "" };
let captchaWidget = null;

function setMsg(text, cls = "error") {
  $("login-msg").textContent = text;
  $("login-msg").className = "status " + cls;
}

// ---------------------------------------------------------------- captcha (Cloudflare Turnstile)
function loadCaptcha() {
  if (!cfg.captcha_site_key) return;
  window.onTurnstileLoad = () => {
    captchaWidget = window.turnstile.render("#captcha", { sitekey: cfg.captcha_site_key, language: "pl" });
  };
  const s = document.createElement("script");
  s.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit&onload=onTurnstileLoad";
  s.async = true;
  document.head.append(s);
}

function captchaToken() {
  return captchaWidget !== null ? window.turnstile.getResponse(captchaWidget) || null : null;
}

function resetCaptcha() {
  // Token jest jednorazowy — po każdej próbie potrzebny nowy.
  if (captchaWidget !== null) window.turnstile.reset(captchaWidget);
}

// ---------------------------------------------------------------- walidacja
function checkDomain(email) {
  const domain = email.trim().toLowerCase().split("@")[1] || "";
  if (cfg.domains.length && !cfg.domains.includes(domain)) {
    setMsg("Dozwolone są tylko adresy " + cfg.domains.map((d) => "@" + d).join(", ") + ".");
    return false;
  }
  return true;
}

async function post(path, data) {
  const resp = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...data, captcha: captchaToken() }),
  });
  const body = await resp.json().catch(() => ({}));
  return { resp, body };
}

async function submit(ev, path, data, onOk) {
  ev.preventDefault();
  const btn = ev.target.querySelector("button[type=submit]");
  // Domena sprawdzana tylko przy rejestracji — konta od admina mogą mieć dowolny adres.
  if (path === "/auth/register" && !checkDomain(data.email)) return;
  if (cfg.captcha_site_key && !captchaToken()) {
    setMsg("Zaznacz captchę poniżej.");
    return;
  }
  setMsg("", "");
  btn.disabled = true;
  try {
    const { resp, body } = await post(path, data);
    if (resp.ok) { onOk(body); return; }
    const detail = typeof body.detail === "string" ? body.detail : `Błąd (${resp.status}).`;
    setMsg(detail);
  } catch (e) {
    setMsg("Brak połączenia z serwerem.");
  } finally {
    btn.disabled = false;
    resetCaptcha();
  }
}

// ---------------------------------------------------------------- widoki
function showView(name) {
  for (const b of document.querySelectorAll(".login-tabs button")) b.classList.toggle("active", b.dataset.view === name);
  for (const f of document.querySelectorAll("form[data-view]")) f.hidden = f.dataset.view !== name;
  setMsg("", "");
  const first = document.querySelector(`form[data-view="${name}"] input`);
  if (first) first.focus();
}

document.querySelectorAll(".login-tabs button").forEach((b) => b.addEventListener("click", () => showView(b.dataset.view)));

$("login-form").addEventListener("submit", (ev) => submit(ev, "/auth/login", {
  email: $("email").value, password: $("password").value,
}, () => { location.href = "/"; }));

$("register-form").addEventListener("submit", (ev) => submit(ev, "/auth/register", {
  email: $("r-email").value, unit: $("r-unit").value, consent: $("r-consent").checked,
}, () => {
  ev.target.reset();
  setMsg("Zgłoszenie wysłane. Gdy administrator je zaakceptuje, przekaże Ci hasło.", "ok");
}));

$("reset-form").addEventListener("submit", (ev) => submit(ev, "/auth/reset-request", {
  email: $("p-email").value,
}, () => {
  ev.target.reset();
  setMsg("Jeśli konto istnieje, administrator dostał prośbę o nowe hasło.", "ok");
}));

// „Opisz FV” z ZiHeR: dane są po „#”. Zapamiętaj je do zalogowania.
if (location.hash.startsWith("#ziher=")) {
  try { sessionStorage.setItem("ziher", location.hash.slice(7)); } catch (e) { /* ignoruj */ }
  history.replaceState(null, "", location.pathname);
}

const GOOGLE_MSG = {
  brak: "To konto Google nie ma dostępu. Załóż konto albo poczekaj na akceptację administratora.",
  blad: "Logowanie przez Google nie udało się. Spróbuj ponownie albo użyj hasła.",
};

(async function init() {
  const google = GOOGLE_MSG[new URLSearchParams(location.search).get("google")];
  if (google) setMsg(google);
  // Przejście z innej strony nie wysyła ciasteczka sesji (SameSite=Strict), a zapytanie stąd już tak.
  else if (await fetch("/auth/me").then((r) => r.ok, () => false)) { location.replace("/"); return; }
  try {
    Object.assign(cfg, await (await fetch("/auth/config")).json());
  } catch (e) { /* bez konfiguracji: brak captchy i sprawdzania domeny po stronie przeglądarki */ }
  $("r-notice").textContent = cfg.notice;
  if (cfg.domains.length) {
    $("r-email").placeholder = "…@" + cfg.domains[0];
  }
  $("btn-google").hidden = !cfg.google;
  loadCaptcha();
})();

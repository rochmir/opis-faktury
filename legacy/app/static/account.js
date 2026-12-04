"use strict";
// Moje konto, zgoda na zbieranie danych i panel administratora.
// Korzysta z $, api, getJSON, sendJSON i state z app.js.

function statusIn(id, text, cls = "") {
  $(id).textContent = text;
  $(id).className = "status small " + cls;
}

// ---------------------------------------------------------------- zgoda
function askConsent(me) {
  $("consent-notice").textContent = me.notice;
  const dlg = $("consent");
  dlg.addEventListener("close", async () => {
    // Zamknięcie Esc = brak odpowiedzi; zapytamy przy następnym logowaniu.
    if (dlg.returnValue !== "yes" && dlg.returnValue !== "no") return;
    try {
      state.me = await sendJSON("/api/account", "PUT", { collect: dlg.returnValue === "yes" });
      setStatus(state.me.collect ? "Dziękujemy — zbieranie danych włączone." : "Zbieranie danych wyłączone.");
    } catch (e) { setStatus(e.message, "error"); }
  }, { once: true });
  dlg.showModal();
}

// ---------------------------------------------------------------- moje konto
function openAccount() {
  const me = state.me;
  $("a-email").textContent = me.email;
  $("a-unit").value = me.unit || "";
  $("a-notice").textContent = me.notice;
  $("a-collect").checked = !!me.collect;
  for (const id of ["a-old", "a-new", "a-new2", "d-password"]) $(id).value = "";
  for (const id of ["a-status", "p-status", "d-status", "t-status"]) statusIn(id, "");
  $("devices-body").replaceChildren();
  $("account").showModal();
  loadDevices();
}

// ---------------------------------------------------------------- urządzenia (tokeny API)
const fmtTime = (iso) => (iso ? new Date(iso).toLocaleString("pl-PL", { dateStyle: "short", timeStyle: "short" }) : "—");

async function loadDevices() {
  try {
    const list = await getJSON("/auth/tokens");
    const body = $("devices-body");
    if (!list.length) {
      const tr = document.createElement("tr");
      const td = cell("Brak zalogowanych urządzeń.", "muted");
      td.colSpan = 5;
      tr.append(td);
      body.replaceChildren(tr);
      return;
    }
    body.replaceChildren(...list.map((t) => {
      const tr = document.createElement("tr");
      const actions = document.createElement("td");
      actions.className = "actions-cell";
      actions.append(actionButton("Unieważnij", () => revokeDevice(t), "danger"));
      tr.append(cell(t.name), cell(fmtTime(t.created)), cell(fmtTime(t.last_used)), cell(fmtTime(t.expires)), actions);
      return tr;
    }));
  } catch (e) { statusIn("t-status", e.message, "error"); }
}

async function revokeDevice(t) {
  if (!confirm(`Unieważnić „${t.name}”? Urządzenie będzie musiało zalogować się ponownie.`)) return;
  try {
    await sendJSON(`/auth/tokens/${encodeURIComponent(t.id)}`, "DELETE");
    statusIn("t-status", `Unieważniono „${t.name}”.`, "ok");
  } catch (e) { statusIn("t-status", e.message, "error"); }
  await loadDevices();
}

async function saveAccount() {
  try {
    state.me = await sendJSON("/api/account", "PUT", { unit: $("a-unit").value, collect: $("a-collect").checked });
    statusIn("a-status", "Zapisano.", "ok");
  } catch (e) { statusIn("a-status", e.message, "error"); }
}

async function changePassword() {
  if ($("a-new").value !== $("a-new2").value) { statusIn("p-status", "Nowe hasła się różnią.", "error"); return; }
  try {
    await sendJSON("/api/account/password", "POST", { old: $("a-old").value, new: $("a-new").value });
    for (const id of ["a-old", "a-new", "a-new2"]) $(id).value = "";
    statusIn("p-status", "Hasło zmienione. Zalogowane urządzenia zostały wylogowane.", "ok");
    loadDevices();
  } catch (e) { statusIn("p-status", e.message, "error"); }
}

async function deleteAccount() {
  if (!confirm("Na pewno usunąć konto i wszystkie zebrane dane? Tego nie da się cofnąć.")) return;
  try {
    await sendJSON("/api/account", "DELETE", { password: $("d-password").value });
    location.href = "/login";
  } catch (e) { statusIn("d-status", e.message, "error"); }
}

// ---------------------------------------------------------------- panel admina
const enc = encodeURIComponent;

// Gotowy e-mail z hasłem: "reset" (nowe hasło) albo "welcome" (nowe / zaakceptowane konto).
// Hasło pokazujemy tylko tutaj — nie jest nigdzie zapisywane jawnym tekstem.
function mailTemplate(kind, email, password) {
  const url = (state.me && state.me.app_url) || location.origin;
  const access = `Adres: ${url}\nLogin: ${email}\nHasło: ${password}`;
  if (kind === "reset") {
    return {
      subject: "Nowe hasło do Generatora Opisu Faktury",
      body: `Czuwaj!\n\nNa Twoją prośbę ustawiono nowe hasło do Generatora Opisu Faktury.\n\n${access}\n\n`
        + "Po zalogowaniu zmień hasło w „Moje konto” → „Zmiana hasła”.\n\nPozdrawiam",
    };
  }
  return {
    subject: "Konto w Generatorze Opisu Faktury",
    body: `Czuwaj!\n\nTwoje konto w Generatorze Opisu Faktury jest aktywne.\n\n${access}\n\n`
      + "Po pierwszym zalogowaniu zmień hasło w „Moje konto” → „Zmiana hasła”.\n\nPozdrawiam",
  };
}

function showMail(kind, email, password) {
  if (!password) { hideMail(); return; }
  const { subject, body } = mailTemplate(kind, email, password);
  $("mail-title").textContent = kind === "reset" ? `Nowe hasło dla ${email}` : `Dane logowania dla ${email}`;
  $("mail-to").value = email;
  $("mail-subject").value = subject;
  $("mail-body").value = body;
  $("mail-link").href = `mailto:${encodeURIComponent(email)}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
  $("mail-box").hidden = false;
  $("mail-box").scrollIntoView({ block: "nearest" });
}

function hideMail() {
  $("mail-box").hidden = true;
  for (const id of ["mail-to", "mail-subject", "mail-body"]) $(id).value = "";
  $("mail-link").href = "#";
}

async function copyMail() {
  const text = $("mail-body").value;
  try {
    await navigator.clipboard.writeText(text);
  } catch (e) {
    // Bez HTTPS (np. http://10.1.10.21:8000) API schowka nie działa — zaznacz i skopiuj po staremu.
    $("mail-body").select();
    document.execCommand("copy");
  }
  statusIn("admin-status", "Skopiowano treść maila.", "ok");
}

function cell(text, cls = "") {
  const td = document.createElement("td");
  td.textContent = text;
  if (cls) td.className = cls;
  return td;
}

function actionButton(label, handler, cls = "") {
  const b = document.createElement("button");
  b.type = "button";
  b.textContent = label;
  if (cls) b.className = cls;
  b.addEventListener("click", handler);
  return b;
}

// mail: {kind, password} — password to hasło wpisane ręcznie (puste = wygenerowane przez serwer).
async function adminAction(fn, okText, mail = null) {
  try {
    const result = await fn();
    if (mail && result && result.email) showMail(mail.kind, result.email, mail.password || result.password);
    statusIn("admin-status", okText, "ok");
  } catch (e) {
    statusIn("admin-status", e.message, "error");
  }
  await loadUsers();
}

function askPassword(email) {
  const value = prompt(`Hasło dla ${email}\n(zostaw puste, żeby wygenerować losowe)`, "");
  return value === null ? null : value;
}

async function loadUsers() {
  const list = await getJSON("/api/admin/users");
  const body = $("users-body");
  body.replaceChildren(...list.map((u) => {
    const tr = document.createElement("tr");
    if (u.status === "pending" || u.reset_requested) tr.className = "attention";

    const emailTd = cell(u.email);
    if (u.reset_requested) {
      const flag = document.createElement("div");
      flag.className = "flag";
      flag.textContent = `prosi o nowe hasło (${u.reset_requested})`;
      emailTd.append(flag);
    }

    const roleTd = document.createElement("td");
    const role = document.createElement("select");
    role.append(new Option("user", "user"), new Option("admin", "admin"));
    role.value = u.role;
    role.addEventListener("change", () => adminAction(
      () => sendJSON(`/api/admin/users/${enc(u.email)}/role`, "PUT", { role: role.value }),
      `${u.email}: rola ${role.value}.`));
    roleTd.append(role);

    const actions = document.createElement("td");
    actions.className = "actions-cell";
    if (u.status === "pending") {
      actions.append(
        actionButton("Akceptuj", () => {
          const pw = askPassword(u.email);
          if (pw === null) return;
          adminAction(() => sendJSON(`/api/admin/users/${enc(u.email)}/approve`, "POST", { password: pw }),
            `Zaakceptowano ${u.email}.`, { kind: "welcome", password: pw });
        }, "primary"),
        actionButton("Odrzuć", () => {
          if (!confirm(`Odrzucić zgłoszenie ${u.email}?`)) return;
          adminAction(() => sendJSON(`/api/admin/users/${enc(u.email)}`, "DELETE"), `Odrzucono ${u.email}.`);
        }),
      );
    } else {
      actions.append(
        actionButton("Nowe hasło", () => {
          const pw = askPassword(u.email);
          if (pw === null) return;
          adminAction(() => sendJSON(`/api/admin/users/${enc(u.email)}/password`, "POST", { password: pw }),
            `Zmieniono hasło ${u.email}.`, { kind: "reset", password: pw });
        }, u.reset_requested ? "primary" : ""),
        actionButton("Usuń", () => {
          if (!confirm(`Usunąć konto ${u.email} razem z zebranymi danymi?`)) return;
          adminAction(() => sendJSON(`/api/admin/users/${enc(u.email)}`, "DELETE"), `Usunięto ${u.email}.`);
        }, "danger"),
      );
    }

    const consent = u.collect === null ? "—" : (u.collect ? "tak" : "nie");
    tr.append(emailTd, cell(u.unit || ""), roleTd,
      cell(u.status === "pending" ? "czeka" : "aktywne"), cell(consent), actions);
    return tr;
  }));
  await refreshBadge();
}

let catPending = 0;   // liczba przypisań kategorii czekających na admina

function paintBadges() {
  const n = (state.me.pending || 0) + (state.me.reset_requests || 0) + catPending;
  $("admin-badge").hidden = n === 0;
  $("admin-badge").textContent = n;
  $("cat-badge").hidden = catPending === 0;
  $("cat-badge").textContent = catPending;
}

async function refreshBadge() {
  state.me = await getJSON("/auth/me");
  paintBadges();
}

// ---------------------------------------------------------------- kategorie do weryfikacji
const CAT_REASONS = { conflict: "sprzeczne z przypisaniem admina", unknown: "nieznana nazwa" };

function hintText(h) {
  if (!h) return "—";
  if (typeof h === "string") return h;
  const name = h.name || h.matched_name || "";
  const cat = h.category ? catNameOf(h.category) : "";
  return [name, cat && `→ ${cat}`].filter(Boolean).join(" ") || "—";
}

const IGNORE_KEY = "POMIN", IGNORE_NAME = "Pominięte (to nie pozycja)";

function catNameOf(key) {
  if (key === IGNORE_KEY) return IGNORE_NAME;
  const c = ((state.meta && state.meta.categories) || []).find((x) => x.key === key);
  return c ? c.label : key;
}

function catSelect(current) {
  const sel = document.createElement("select");
  sel.setAttribute("aria-label", "Kategoria do przypisania");
  for (const c of state.meta.categories) sel.append(new Option(c.label, c.key));
  sel.append(new Option(IGNORE_NAME, IGNORE_KEY));
  if (current) sel.value = current;
  return sel;
}

async function loadCatPending() {
  const r = await getJSON("/api/admin/categories/pending?limit=200&offset=0");
  const items = r.items || [];
  catPending = r.stats && typeof r.stats.pending === "number" ? r.stats.pending : items.length;
  const body = $("cat-pending-body");
  if (!items.length) {
    const tr = document.createElement("tr");
    const td = cell("Brak przypisań do weryfikacji.", "muted");
    td.colSpan = 7;
    tr.append(td);
    body.replaceChildren(tr);
  } else {
    body.replaceChildren(...items.map((p) => {
      const tr = document.createElement("tr");
      tr.className = "attention";
      const sel = catSelect(p.category);
      const actions = document.createElement("td");
      actions.className = "actions-cell";
      actions.append(
        actionButton("Zatwierdź", () => resolveCat(p, sel.value), "primary"),
        actionButton("Odrzuć", () => resolveCat(p, null)),
      );
      const selTd = document.createElement("td");
      selTd.append(sel);
      tr.append(cell(p.name || ""), cell(catNameOf(p.category)), cell(p.user || ""),
        cell(CAT_REASONS[p.reason] || p.reason || ""), cell(hintText(p.admin_hint)), selTd, actions);
      return tr;
    }));
  }
  if (state.me) paintBadges();
}

async function resolveCat(p, category) {
  try {
    await sendJSON(`/api/admin/categories/${enc(p.id)}/resolve`, "POST", { category });
    statusIn("cat-status", category ? `Zatwierdzono: ${p.name} → ${catNameOf(category)}.` : `Odrzucono: ${p.name}.`, "ok");
  } catch (e) { statusIn("cat-status", e.message, "error"); }
  await loadCatPending().catch(() => {});
}

async function addCategoryLabel() {
  const name = $("ac-name").value.trim();
  if (!name) { statusIn("cat-status", "Wpisz nazwę pozycji.", "error"); return; }
  try {
    await sendJSON("/api/admin/categories", "POST", { name, category: $("ac-cat").value });
    $("ac-name").value = "";
    statusIn("cat-status", `Dodano: ${name} → ${catNameOf($("ac-cat").value)}.`, "ok");
  } catch (e) { statusIn("cat-status", e.message, "error"); }
  await loadCatPending().catch(() => {});
}

async function openAdmin() {
  hideMail();
  statusIn("admin-status", "");
  statusIn("cat-status", "");
  try {
    await loadUsers();
    const sel = catSelect($("ac-cat").value);
    $("ac-cat").replaceChildren(...sel.options);
    try { await loadCatPending(); } catch (e) { statusIn("cat-status", e.message, "error"); }
    resetBuyerForm();
    statusIn("buyer-status", "");
    try { await loadBuyers(); } catch (e) { statusIn("buyer-status", e.message, "error"); }
    $("admin").showModal();
  } catch (e) { setStatus(e.message, "error"); }
}

function addUser() {
  const data = {
    email: $("n-email").value.trim(), unit: $("n-unit").value.trim(),
    role: $("n-role").value, password: $("n-password").value,
  };
  adminAction(async () => {
    const r = await sendJSON("/api/admin/users", "POST", data);
    for (const id of ["n-email", "n-unit", "n-password"]) $(id).value = "";
    return r;
  }, `Dodano ${data.email}.`, { kind: "welcome", password: data.password });
}

// ---------------------------------------------------------------- nabywcy
let buyerEditId = "";   // id edytowanego nabywcy; "" = formularz dodawania
const BUYER_INPUTS = { name: "b-name", street: "b-street", postal_code: "b-postal", city: "b-city", nip: "b-nip" };

function resetBuyerForm() {
  buyerEditId = "";
  for (const id of Object.values(BUYER_INPUTS)) $(id).value = "";
  $("buyer-form-title").textContent = "Dodaj nabywcę";
  $("btn-buyer-save").textContent = "Dodaj";
  $("btn-buyer-cancel").hidden = true;
}

function editBuyer(b) {
  buyerEditId = b.id;
  for (const [key, id] of Object.entries(BUYER_INPUTS)) $(id).value = b[key] || "";
  $("buyer-form-title").textContent = `Edytuj nabywcę: ${b.name}`;
  $("btn-buyer-save").textContent = "Zapisz zmiany";
  $("btn-buyer-cancel").hidden = false;
  statusIn("buyer-status", "");
  $("b-name").focus();
}

async function loadBuyers() {
  const r = await getJSON("/api/buyers");
  const items = r.items || [];
  const body = $("buyers-body");
  if (!items.length) {
    const tr = document.createElement("tr");
    const td = cell("Brak nabywców.", "muted");
    td.colSpan = 4;
    tr.append(td);
    body.replaceChildren(tr);
    return;
  }
  body.replaceChildren(...items.map((b) => {
    const tr = document.createElement("tr");
    const actions = document.createElement("td");
    actions.className = "actions-cell";
    actions.append(
      actionButton("Edytuj", () => editBuyer(b)),
      actionButton("Usuń", () => removeBuyer(b), "danger"),
    );
    tr.append(cell(b.name), cell(b.nip), cell(`${b.street}, ${b.postal_code} ${b.city}`), actions);
    return tr;
  }));
}

async function saveBuyer() {
  const data = {};
  for (const [key, id] of Object.entries(BUYER_INPUTS)) data[key] = $(id).value.trim();
  const editing = buyerEditId;
  try {
    const url = editing ? `/api/admin/buyers/${enc(editing)}` : "/api/admin/buyers";
    const saved = await sendJSON(url, editing ? "PUT" : "POST", data);
    resetBuyerForm();
    statusIn("buyer-status", editing ? `Zapisano: ${saved.name}.` : `Dodano: ${saved.name}.`, "ok");
  } catch (e) { statusIn("buyer-status", e.message, "error"); return; }   // formularz zostaje, błąd widać przy nim
  await loadBuyers().catch((e) => statusIn("buyer-status", e.message, "error"));
}

async function removeBuyer(b) {
  if (!confirm(`Usunąć nabywcę „${b.name}”? Użytkownicy, którzy go wybrali, nie będą mieli sprawdzania dokumentów.`)) return;
  try {
    await sendJSON(`/api/admin/buyers/${enc(b.id)}`, "DELETE");
    if (buyerEditId === b.id) resetBuyerForm();
    statusIn("buyer-status", `Usunięto: ${b.name}.`, "ok");
  } catch (e) { statusIn("buyer-status", e.message, "error"); }
  await loadBuyers().catch(() => {});
}

// ---------------------------------------------------------------- start
function initAccount(me) {
  $("btn-account").addEventListener("click", openAccount);
  $("btn-account-save").addEventListener("click", saveAccount);
  $("btn-password").addEventListener("click", changePassword);
  $("btn-delete-account").addEventListener("click", deleteAccount);
  $("btn-account-close").addEventListener("click", () => $("account").close());

  if (me.role === "admin") {
    $("btn-admin").hidden = false;
    $("btn-admin").addEventListener("click", openAdmin);
    $("btn-admin-close").addEventListener("click", () => $("admin").close());
    $("admin").addEventListener("close", hideMail);  // hasło znika razem z oknem
    $("btn-add-user").addEventListener("click", addUser);
    $("btn-mail-copy").addEventListener("click", copyMail);
    $("btn-add-cat").addEventListener("click", addCategoryLabel);
    $("btn-buyer-save").addEventListener("click", saveBuyer);
    $("btn-buyer-cancel").addEventListener("click", () => { resetBuyerForm(); statusIn("buyer-status", ""); });
    for (const id of Object.values(BUYER_INPUTS)) {
      $(id).addEventListener("keydown", (ev) => { if (ev.key === "Enter") { ev.preventDefault(); saveBuyer(); } });
    }
    $("ac-name").addEventListener("keydown", (ev) => { if (ev.key === "Enter") { ev.preventDefault(); addCategoryLabel(); } });
    paintBadges();
    // Licznik przy przycisku panelu; brak endpointu / błąd nie przeszkadza w pracy.
    getJSON("/api/admin/categories/pending?limit=200&offset=0").then((r) => {
      catPending = r.stats && typeof r.stats.pending === "number" ? r.stats.pending : (r.items || []).length;
      paintBadges();
    }).catch(() => {});
  }
  if (me.consent_needed) askConsent(me);
}

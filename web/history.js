"use strict";
// Historia wygenerowanych opisów i statystyki: własne albo (admin) globalne.
// Korzysta z $, api, getJSON, fillForm, setStatus i state z app.js.

let historyScope = "me";  // "me" | "all"

const money = (n) => (n || 0).toFixed(2).replace(".", ",");

// Polska odmiana liczebnika: 1 opis, 2-4 opisy, 5+ opisów, 12-14 opisów.
function odmiana(n, jeden, kilka, wielu) {
  if (n === 1) return jeden;
  return n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 12 || n % 100 > 14) ? kilka : wielu;
}

function td(text, cls = "") {
  const el = document.createElement("td");
  el.textContent = text;
  if (cls) el.className = cls;
  return el;
}

// Tabela statystyk: pusta lista chowa cały blok (div z h3 i tabelą).
function fillStat(tbodyId, items, render) {
  const body = $(tbodyId);
  body.replaceChildren(...items.map((it) => {
    const tr = document.createElement("tr");
    tr.append(...render(it));
    return tr;
  }));
  body.closest("div").hidden = !items.length;
}

function renderStats(s) {
  const czesci = [`${s.count} ${odmiana(s.count, "opis", "opisy", "opisów")}`, `${money(s.sum)} zł`];
  if (s.users !== undefined) czesci.push(`${s.users} ${odmiana(s.users, "użytkownik", "użytkowników", "użytkowników")}`);
  $("stat-skrot").textContent = czesci.join(" · ");
  fillStat("stat-users", s.by_user || [], (u) => [td(u.user), td(u.count, "num"), td(money(u.sum), "num"),
    td(u.last.slice(0, 10))]);
  fillStat("stat-units", s.by_unit || [], (u) => [td(u.unit), td(u.count, "num"), td(money(u.sum), "num")]);
  fillStat("stat-cats", s.by_category || [], (c) => [td(c.label), td(c.count, "num"), td(money(c.sum), "num")]);
  fillStat("stat-months", s.by_month || [], (m) => [td(m.month), td(m.count, "num"), td(money(m.sum), "num")]);
  fillStat("stat-desc", s.top_descriptions || [], (d) => [td(`${d.text} (${d.category})`), td(d.count, "num")]);
}

function renderHistory(items) {
  const global = historyScope === "all";
  const pusta = !items.length;
  document.querySelector("#history thead").hidden = pusta;
  for (const th of document.querySelectorAll("#history .col-user")) th.hidden = !global;
  $("stat-box").hidden = pusta;
  $("btn-history-clear").hidden = global || pusta;
  const body = $("history-body");
  if (pusta) {
    const tr = document.createElement("tr");
    const cell = td("Jeszcze nic nie wygenerowano.", "muted");
    cell.colSpan = 6;
    tr.append(cell);
    body.replaceChildren(tr);
    return;
  }
  body.replaceChildren(...items.map((e) => {
    const tr = document.createElement("tr");
    const actions = document.createElement("td");
    actions.className = "actions-cell";
    const load = document.createElement("button");
    load.type = "button";
    load.textContent = "Wczytaj";
    load.addEventListener("click", () => { fillForm(e.doc || {}); $("history").close(); });
    actions.append(load);
    // W widoku globalnym admin może wczytać opis, ale nie usuwa cudzej historii.
    if (!global) {
      const del = document.createElement("button");
      del.type = "button";
      del.className = "icon danger";
      del.textContent = "✕";
      del.setAttribute("aria-label", `Usuń opis ${e.invoice_number || e.at.slice(0, 10)}`);
      del.addEventListener("click", async () => {
        if (!confirm("Usunąć opis z historii? Tego nie da się cofnąć.")) return;
        try {
          await api(`/api/history/${encodeURIComponent(e.id)}`, { method: "DELETE" });
          await loadHistory();
        } catch (err) { $("history-status").textContent = err.message; }
      });
      actions.append(del);
    }

    const data = td(e.at.slice(0, 10));
    data.title = e.at;
    tr.append(data, ...(global ? [td(e.user)] : []), td(e.invoice_number || "—"),
      td(e.unit || "", "col-odbiorca"), td(money(e.total), "num"), actions);
    return tr;
  }));
}

async function loadHistory() {
  const base = historyScope === "all" ? "/api/admin" : "/api";
  const [stats, items] = await Promise.all([getJSON(`${base}/stats`), getJSON(`${base}/history`)]);
  renderStats(stats);
  renderHistory(items);
}

function setScope(scope) {
  historyScope = scope;
  for (const b of document.querySelectorAll("#scope-tabs button")) b.classList.toggle("active", b.dataset.scope === scope);
}

async function openHistory() {
  $("history-status").textContent = "";
  $("scope-tabs").hidden = !(state.me && state.me.role === "admin");
  if ($("scope-tabs").hidden) setScope("me");
  try {
    await loadHistory();
    $("history").showModal();
  } catch (e) { setStatus(e.message, "error"); }
}

$("btn-history").addEventListener("click", openHistory);
for (const b of document.querySelectorAll("#scope-tabs button")) {
  b.addEventListener("click", async () => {
    setScope(b.dataset.scope);
    try { await loadHistory(); } catch (e) { $("history-status").textContent = e.message; }
  });
}
$("btn-history-clear").addEventListener("click", async () => {
  if (!confirm("Wyczyścić całą historię? Statystyki też się wyzerują (podpowiedzi opisów zostają).")) return;
  try {
    await api("/api/history", { method: "DELETE" });
    await loadHistory();
  } catch (e) { $("history-status").textContent = e.message; }
});

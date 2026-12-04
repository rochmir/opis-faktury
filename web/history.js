"use strict";
// Historia wygenerowanych opisów i statystyki: własne albo (admin) globalne.
// Korzysta z $, api, getJSON, sendJSON, fillForm, setStatus i state z app.js.

let historyScope = "me";  // "me" | "all"

const money = (n) => (n || 0).toFixed(2).replace(".", ",");

function td(text, cls = "") {
  const el = document.createElement("td");
  el.textContent = text;
  if (cls) el.className = cls;
  return el;
}

function rows(tbodyId, items, render, emptyText) {
  const body = $(tbodyId);
  if (!items.length) {
    const tr = document.createElement("tr");
    const cell = td(emptyText, "muted");
    cell.colSpan = 7;
    tr.append(cell);
    body.replaceChildren(tr);
    return;
  }
  body.replaceChildren(...items.map((it) => {
    const tr = document.createElement("tr");
    tr.append(...render(it));
    return tr;
  }));
}

function renderStats(s) {
  const tiles = [
    ...(s.users !== undefined ? [[s.users, "aktywnych użytkowników"]] : []),
    [s.count, "wygenerowanych opisów"],
    [money(s.sum) + " zł", "łączna kwota"],
    [s.with_invoice, "z dołączoną fakturą"],
    [s.last ? s.last.slice(0, 10) : "—", "ostatni opis"],
  ];
  $("stat-tiles").replaceChildren(...tiles.map(([v, l]) => {
    const d = document.createElement("div");
    d.className = "stat-tile";
    const vEl = document.createElement("div"); vEl.className = "v"; vEl.textContent = v;
    const lEl = document.createElement("div"); lEl.className = "l"; lEl.textContent = l;
    d.append(vEl, lEl);
    return d;
  }));
  $("stat-users-box").hidden = !s.by_user;
  if (s.by_user) {
    rows("stat-users", s.by_user, (u) => [td(u.user), td(u.count, "num"), td(money(u.sum), "num"),
      td(u.last.slice(0, 10))], "Brak danych.");
  }
  rows("stat-units", s.by_unit, (u) => [td(u.unit), td(u.count, "num"), td(money(u.sum), "num")], "Brak danych.");
  rows("stat-cats", s.by_category, (c) => [td(c.label), td(c.count, "num"), td(money(c.sum), "num")], "Brak danych.");
  rows("stat-months", s.by_month, (m) => [td(m.month), td(m.count, "num"), td(money(m.sum), "num")], "Brak danych.");
  rows("stat-desc", s.top_descriptions, (d) => [td(`${d.text} (${d.category})`), td(d.count, "num")], "Brak danych.");
}

function renderHistory(items) {
  const global = historyScope === "all";
  for (const th of document.querySelectorAll("#history .col-user")) th.hidden = !global;
  rows("history-body", items, (e) => {
    const actions = document.createElement("td");
    actions.className = "actions-cell";
    const load = document.createElement("button");
    load.type = "button";
    load.textContent = "Wczytaj";
    load.addEventListener("click", () => { fillForm(e.doc || {}); $("history").close(); });
    const del = document.createElement("button");
    del.type = "button";
    del.textContent = "Usuń";
    del.addEventListener("click", async () => {
      try {
        await api(`/api/history/${encodeURIComponent(e.id)}`, { method: "DELETE" });
        await loadHistory();
      } catch (err) { $("history-status").textContent = err.message; }
    });
    // W widoku globalnym admin może wczytać opis, ale nie usuwa cudzej historii.
    actions.append(...(global ? [load] : [load, del]));
    return [td(e.at.slice(0, 16)), ...(global ? [td(e.user)] : []), td(e.invoice_number || "—"),
      td(e.unit || ""), td(money(e.total), "num"), td(e.with_invoice ? "tak" : "nie"), actions];
  }, "Jeszcze nic nie wygenerowano.");
}

async function loadHistory() {
  const base = historyScope === "all" ? "/api/admin" : "/api";
  const [stats, items] = await Promise.all([getJSON(`${base}/stats`), getJSON(`${base}/history`)]);
  $("btn-history-clear").hidden = historyScope === "all";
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
$("btn-history-close").addEventListener("click", () => $("history").close());
$("btn-history-clear").addEventListener("click", async () => {
  if (!confirm("Wyczyścić całą historię? Statystyki też się wyzerują (podpowiedzi opisów zostają).")) return;
  try {
    await api("/api/history", { method: "DELETE" });
    await loadHistory();
  } catch (e) { $("history-status").textContent = e.message; }
});

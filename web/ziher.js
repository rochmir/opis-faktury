"use strict";
// Rozmowa z rozszerzeniem przeglądarki, wejście z ZiHeR („Opisz FV”) i opis z hasła.

// ---------------------------------------------------------------- rozszerzenie
let mostSeq = 0;
const mostCzeka = new Map();

window.addEventListener("message", (ev) => {
  if (ev.source !== window || ev.origin !== location.origin || ev.data?.zrodlo !== "opisfv-rozszerzenie") return;
  const czeka = mostCzeka.get(ev.data.id);
  if (!czeka) return;
  mostCzeka.delete(ev.data.id);
  clearTimeout(czeka.timer);
  if (typeof ev.data.blad === "string") czeka.reject(new Error(ev.data.blad));
  else czeka.resolve(ev.data.ok);
});

function rozszerzenie(op, args = {}, limit = 90000) {
  return new Promise((resolve, reject) => {
    const id = ++mostSeq;
    const timer = setTimeout(() => {
      mostCzeka.delete(id);
      reject(new Error("Rozszerzenie ZiHeR nie odpowiada. Sprawdź, czy jest zainstalowane, i odśwież stronę."));
    }, limit);
    mostCzeka.set(id, { resolve, reject, timer });
    window.postMessage({ zrodlo: "opisfv", id, op, args }, location.origin);
  });
}
const maRozszerzenie = () => rozszerzenie("wersja", {}, 1500).then(() => true, () => false);

// ---------------------------------------------------------------- „Opisz FV” z ZiHeR
const ZIHER_KATEGORIE = {
  "wyposażenie": "WYP", "materiały": "MAT", "wyżywienie": "ZYW", "usługi": "USL", "transport": "TRANS",
  "czynsz, energia": "CZY", "ubezpieczenia": "UBE", "wynagrodzenia": "WYN", "składki do okręgu": "SKL",
  "kaucja": "KAC", "inne": "INNE",
};

// Dane są po „#”, więc nie trafiają na serwer. Zapamiętane, bo logowanie zmienia adres.
if (location.hash.startsWith("#ziher=")) {
  try { sessionStorage.setItem("ziher", location.hash.slice(7)); } catch (e) { /* ignoruj */ }
  history.replaceState(null, "", location.pathname);
}

function openFromZiher() {
  let dane = null;
  try {
    dane = JSON.parse(decodeURIComponent(sessionStorage.getItem("ziher") || "null"));
    sessionStorage.removeItem("ziher");
  } catch (e) { /* uszkodzone dane = zwykły formularz */ }
  if (!dane || dane.v !== 1) return;
  const tekst = (v, max = 300) => String(v ?? "").slice(0, max);
  const obce = [];
  for (const [nazwa, kwota] of Object.entries(dane.kwoty || {})) {
    const key = ZIHER_KATEGORIE[nazwa.trim().toLowerCase()];
    const row = key && [...document.querySelectorAll(".cat-row")].find((r) => r.key === key);
    if (!row || !Number.isInteger(kwota)) { obce.push(tekst(nazwa, 60)); continue; }
    row.chk.checked = row.manual = true;
    row.cel.disabled = row.kwota.disabled = row.aiBtn.disabled = false;
    row.cel.value = tekst(dane.opis);
    row.kwota.value = fmt(kwota / 100);
  }
  const numer = tekst(dane.numer, 100);
  $("invoice-number").value = /brakuje/i.test(numer) ? "" : numer;
  $("lp").value = tekst(dane.lp, 12);
  if (dane.bank) $("poz_bank").value = tekst(dane.lp, 12);
  state.ziher = { ksiazka: tekst(dane.ksiazka, 20), wpis: tekst(dane.wpis, 20) };
  recalcTotal();
  renderItems();
  setStatus(`Otwarto z ZiHeR: poz. ${tekst(dane.lp, 12)}. Sprawdź opis i wybierz PDF faktury.`
    + (obce.length ? ` Tych kategorii nie ma w opisie: ${obce.join(", ")}.` : ""));
}

async function showKsefNumber(file) {
  try {
    const { numerKsef } = await import("/static/pdfmd.mjs");
    const { md } = await pdfContent(file);
    const numer = numerKsef(md);
    if (numer && state.invoiceFile === file) $("file-label").textContent = `${file.name} · KSeF ${numer}`;
  } catch (e) { /* numer jest tylko informacją */ }
}

// ---------------------------------------------------------------- opis z krótkiego hasła (zawsze wybiera użytkownik)
async function suggestDescription(row) {
  const haslo = row.cel.value.trim();
  const box = row.propozycje;
  const pokaz = (...co) => { box.replaceChildren(...co); box.hidden = false; };
  const info = (tekst, cls = "muted") => el("span", { className: `small ${cls}`, role: "status" }, tekst);
  if (!haslo) { pokaz(info("Wpisz najpierw krótkie hasło, np. „chleb i masło, biwak”.")); row.cel.focus(); return; }
  row.aiBtn.disabled = true;
  pokaz();
  const p = praca("AI układa opis", { host: box });
  p.etap("Czekam na model");
  try {
    let propozycje = await p.wykonaj(async () => {
      const modele = await pobierzModele();
      const wlasny = modele.modele.find((m) => m.id === modele.zadania.opis);
      if (!wlasny?.lokalny) return (await pracaAi("/api/ai/opis", { haslo, kategoria: row.key }, p)).propozycje;
      const { instrukcja } = await getJSON("/api/ai/opis/instrukcja");
      const kat = state.meta.categories.find((c) => c.key === row.key);
      const odp = await zapytajModel(p, wlasny, instrukcja, `Kategoria: ${kat.label}\nHasło autora: ${haslo}`);
      return JSON.parse(odp.slice(odp.indexOf("{"), odp.lastIndexOf("}") + 1)).propozycje;
    });
    propozycje = (Array.isArray(propozycje) ? propozycje : []).filter((p) => typeof p === "string" && p.trim()).slice(0, 3);
    if (!propozycje.length) throw new Error("Brak propozycji. Spróbuj innego hasła.");
    pokaz(...propozycje.map((p) => el("button", { type: "button", onclick: () => { row.cel.value = p.trim().slice(0, 200); box.hidden = true; row.cel.focus(); } }, p.trim().slice(0, 200))));
  } catch (e) {
    if (p.signal.aborted) pokaz(info("Zatrzymano."));
    else pokaz(info(e instanceof SyntaxError ? "Model zwrócił nieczytelną odpowiedź. Spróbuj ponownie." : e.message, "error"));
  } finally {
    p.koniec();
    row.aiBtn.disabled = !row.chk.checked;
  }
}

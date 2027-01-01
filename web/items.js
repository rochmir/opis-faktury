"use strict";
// Pozycje paragonu / faktury: rozpoznawanie (OCR i parser w przeglądarce, kategorie z /api/ai/categorize), lista pod wierszami kategorii
// (siatka #cats z app.js), sekcja „Nieprzypisane”, sumy kategorii liczone z pozycji.
// Korzysta z $, api, setStatus, parseAmount, fmt, normalizeAmount, recalcTotal i state z app.js
// oraz z receipts i receiptPayloads z receipt.js; OCR i tekst PDF: documents.js. Dla app.js: renderItems, clearItems, collectItems,
// itemsCategorizationId, resetCategorization.

const cat = {
  list: [],          // { id, name, raw_name, original_name, amount, category|null, ai_category|null, suggested, confidence, method, el }
  seq: 0,
  id: "",            // categorization_id z serwera
  docTotal: null,    // suma z dokumentu (tekst) albo null
  source: "",
  warning: "",
  shown: false,      // czy pokazywać listy pozycji (po rozpoznaniu)
  open: new Set(),   // klucze rozwiniętych list ("" = Nieprzypisane)
};

const ITEMS_MAX = 300, ITEM_NAME_MAX = 200;
// Pseudo-kategoria „to nie pozycja” (podatek, suma, płatność…): poza sumami i PDF, wysyłana do nauki.
const IGNORE = "POMIN", IGNORE_OPTION = "Pomiń (to nie pozycja)", IGNORE_SECTION = "Pominięte";
const catRows = () => [...document.querySelectorAll(".cat-row")];
const catLabel = (key) => key === IGNORE ? IGNORE_SECTION : (state.meta.categories.find((c) => c.key === key) || {}).label || key;
const activeItems = () => cat.list.filter((it) => it.category !== IGNORE);
const itemsOf = (key) => cat.list.filter((it) => (it.category || null) === key);
const sumOf = (list) => list.reduce((s, it) => s + (parseAmount(it.amount) || 0), 0);

// ---------------------------------------------------------------- sumy
function syncRow(row) {
  const list = itemsOf(row.key);
  if (list.length && !row.manual) {
    row.chk.checked = true;
    row.cel.disabled = row.kwota.disabled = row.aiBtn.disabled = false;
    row.kwota.value = fmt(sumOf(list));
    row.autoSet = true;
  } else if (!list.length && row.autoSet && !row.manual) {
    row.chk.checked = false;
    row.cel.disabled = row.kwota.disabled = row.aiBtn.disabled = true;
    row.kwota.value = "";
    row.autoSet = false;
  }
}

function paintHead(box) {
  if (!box || !box.head) return;
  const key = box.itemKey;
  const list = itemsOf(key);
  const open = cat.open.has(key === null ? "" : key);
  const title = key === null ? "Nieprzypisane" : key === IGNORE ? IGNORE_SECTION : "Pozycje";
  box.head.toggle.textContent = key === IGNORE
    ? `${open ? "▾" : "▸"} ${title} (${list.length})`
    : `${open ? "▾" : "▸"} ${title} (${list.length}) · ${fmt(sumOf(list))} zł`;
  box.head.toggle.setAttribute("aria-expanded", String(open));
  const note = box.head.note, fix = box.head.fix;
  note.textContent = ""; fix.hidden = true;
  const row = key === null || key === IGNORE ? null : catRows().find((r) => r.key === key);
  if (row && row.manual && list.length) {
    note.textContent = `kwota wpisana ręcznie (suma pozycji: ${fmt(sumOf(list))} zł)`;
    fix.hidden = false;
  } else if (row && list.length) {
    note.textContent = "kwota = suma pozycji";
  }
}

function paintSummary() {
  const el = $("items-summary");
  el.replaceChildren();
  el.hidden = !cat.shown;
  if (!cat.shown) return;
  const add = (text, cls = "") => { const p = document.createElement("p"); p.textContent = text; if (cls) p.className = cls; el.append(p); };
  const total = sumOf(activeItems());
  if (!cat.list.length) { add("Nie rozpoznano żadnych pozycji."); }
  else {
    const doc = cat.docTotal === null ? null : parseAmount(cat.docTotal);
    if (doc === null) add(`Suma pozycji: ${fmt(total)} zł (brak sumy odczytanej z dokumentu).`);
    else if (Math.abs(doc - total) > 0.005) add(`Suma z dokumentu: ${fmt(doc)} zł, suma pozycji: ${fmt(total)} zł — różnica ${fmt(total - doc)} zł. Sprawdź pozycje.`, "warn");
    else add(`Suma pozycji zgadza się z dokumentem: ${fmt(total)} zł.`);
    const ign = itemsOf(IGNORE).length;
    if (ign) add(`Pominięte (${ign}) nie wchodzą do sum ani do opisu.`);
    const un = itemsOf(null).length;
    if (un) add(`Nieprzypisane pozycje (${un}) nie trafią do opisu — wybierz im kategorię.`);
    if (catRows().some((r) => r.autoSet && r.chk.checked && !r.cel.value.trim())) add("Uzupełnij „Opis celu” przy zaznaczonych kategoriach.");
  }
  if (cat.warning) add(cat.warning, "warn");
}

function updateSums() {
  for (const row of catRows()) syncRow(row);
  for (const box of document.querySelectorAll(".cat-items")) paintHead(box);
  paintSummary();
  recalcTotal();
}

// ---------------------------------------------------------------- widok
function categorySelect(it) {
  const sel = document.createElement("select");
  sel.setAttribute("aria-label", `Kategoria pozycji ${it.name || ""}`.trim());
  sel.append(new Option("Nieprzypisane", ""));
  for (const c of state.meta.categories) sel.append(new Option(c.label, c.key));
  sel.append(new Option(IGNORE_OPTION, IGNORE));
  sel.value = it.category || "";
  if (it.method && it.method !== "none" && it.ai_category) sel.title = `Rozpoznano: ${it.method}, pewność ${Math.round((it.confidence || 0) * 100)}%`;
  sel.addEventListener("change", () => {
    it.category = sel.value || null;
    setStatus(`Przeniesiono „${it.name || "pozycję"}” do: ${it.category ? catLabel(it.category) : "Nieprzypisane"}.`);
    renderItems();
  });
  return sel;
}

function itemRow(it) {
  const div = document.createElement("div");
  div.className = "item-row";
  const name = document.createElement("input");
  name.className = "i-name";
  name.value = it.name;
  name.maxLength = ITEM_NAME_MAX;
  name.autocomplete = "off";
  name.setAttribute("aria-label", "Nazwa pozycji");
  if (it.original_name) name.title = `Poprawione przez AI. Z OCR: ${it.original_name}`;
  name.addEventListener("input", () => { it.name = name.value; });
  const amount = document.createElement("input");
  amount.className = "num";
  amount.value = it.amount;
  amount.inputMode = "decimal";
  amount.autocomplete = "off";
  amount.setAttribute("aria-label", `Kwota brutto pozycji ${it.name || ""}`.trim());
  amount.addEventListener("input", () => { it.amount = amount.value; updateSums(); });
  amount.addEventListener("blur", async () => { await normalizeAmount(amount); it.amount = amount.value; updateSums(); });
  amount.addEventListener("keydown", (ev) => { if (ev.key === "Enter") { ev.preventDefault(); amount.blur(); } });
  const del = document.createElement("button");
  del.type = "button";
  del.className = "icon";
  del.textContent = "✕";
  del.title = "Usuń pozycję";
  del.setAttribute("aria-label", `Usuń pozycję ${it.name || ""}`.trim());
  del.addEventListener("click", () => { cat.list = cat.list.filter((x) => x !== it); renderItems(); setStatus("Usunięto pozycję."); });
  it.el = { name, amount };
  div.append(name, amount, categorySelect(it), del);
  if (!it.category && it.suggested) {
    const hint = document.createElement("div");
    hint.className = "hint";
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = `AI: ${catLabel(it.suggested)}? ${Math.round((it.confidence || 0) * 100)}% — przypisz`;
    b.addEventListener("click", () => { it.category = it.suggested; renderItems(); });
    hint.append(b);
    div.append(hint);
  }
  return div;
}

function renderBox(box, key) {
  const list = itemsOf(key);
  box.itemKey = key;
  box.hidden = !cat.shown || ((key === null || key === IGNORE) && !list.length);
  box.replaceChildren();
  if (box.hidden) { box.head = null; return; }
  const openKey = key === null ? "" : key;
  const head = document.createElement("div");
  head.className = "items-head";
  const toggle = document.createElement("button");
  toggle.type = "button";
  toggle.className = "item-toggle";
  toggle.addEventListener("click", () => {
    if (cat.open.has(openKey)) cat.open.delete(openKey); else cat.open.add(openKey);
    renderBox(box, key);
    updateSums();
  });
  const note = document.createElement("span");
  note.className = "note";
  const fix = document.createElement("button");
  fix.type = "button";
  fix.className = "link";
  fix.textContent = "użyj sumy pozycji";
  fix.hidden = true;
  fix.addEventListener("click", () => {
    const row = catRows().find((r) => r.key === key);
    if (row) { row.manual = false; updateSums(); }
  });
  head.append(toggle, note, fix);
  box.head = { toggle, note, fix };
  box.append(head);
  if (cat.open.has(openKey)) {
    const body = document.createElement("div");
    body.className = "items-body";
    body.append(...list.map(itemRow));
    if (key !== null && key !== IGNORE) {
      const add = document.createElement("button");
      add.type = "button";
      add.className = "add-item";
      add.textContent = "+ Dodaj pozycję";
      add.addEventListener("click", () => addItem(key));
      body.append(add);
    }
    box.append(body);
  }
}

function renderItems() {
  for (const row of catRows()) if (row.itemsBox) renderBox(row.itemsBox, row.key);
  const un = $("items-unassigned");
  if (un) renderBox(un, null);
  const ig = $("items-ignored");
  if (ig) renderBox(ig, IGNORE);
  updateSums();
}

function addItem(key) {
  if (cat.list.length >= ITEMS_MAX) { setStatus(`Maksymalnie ${ITEMS_MAX} pozycji.`, "error"); return; }
  const it = { id: ++cat.seq, name: "", raw_name: "", amount: "", category: key, ai_category: null, suggested: null, confidence: 0, method: "none", added: true };
  cat.list.push(it);
  cat.open.add(key);
  renderItems();
  if (it.el) it.el.name.focus();
}

// ---------------------------------------------------------------- stan
function clearItems() {
  cat.list = [];
  cat.id = "";
  cat.docTotal = null;
  cat.warning = "";
  cat.shown = false;
  cat.open.clear();
  for (const row of catRows()) {
    if (row.autoSet && !row.manual) { row.chk.checked = false; row.cel.disabled = row.kwota.disabled = row.aiBtn.disabled = true; row.kwota.value = ""; }
    row.autoSet = false;
    row.manual = false;
  }
  if (state.meta) renderItems();
}

const resetCategorization = () => { cat.id = ""; };
const itemsCategorizationId = () => cat.id;

// Pozycje do wysłania przy generowaniu (także nieprzypisane — do nauki i zbioru danych).
function collectItems() {
  return cat.list
    .filter((it) => it.name.trim())
    .slice(0, ITEMS_MAX)
    .map((it) => {
      const name = it.name.trim().slice(0, ITEM_NAME_MAX);
      // Nazwa z OCR (przed poprawką AI) tylko gdy użytkownik zmienił kategorię — wtedy pamięć uczy się obu nazw;
      // inaczej raw_name = nazwa pokazana po rozpoznaniu, więc niezmienione przypisanie AI nie trafia do nauki.
      const raw = it.added ? name : (it.original_name && it.category !== it.ai_category ? it.original_name : it.raw_name) || name;
      return {
        name,
        raw_name: raw.slice(0, ITEM_NAME_MAX),
        amount: String(it.amount || "").trim(),
        category: it.category || null,
        ai_category: it.ai_category || null,
      };
    });
}

// Ujednolić kwoty pozycji (jak pozostałe pola kwot) przed wysyłką.
async function normalizeItemAmounts() {
  await Promise.all(cat.list.map(async (it) => {
    const tmp = { value: String(it.amount || "").trim() };
    await normalizeAmount(tmp);
    it.amount = tmp.value;
    if (it.el) it.el.amount.value = tmp.value;
  }));
  if (cat.list.length) updateSums();
}

// ---------------------------------------------------------------- rozpoznawanie
// Dokument → wynik /api/ai/categorize. Serwer prowadzi rozpoznawanie, ale modelu lokalnego nie dosięga:
// wtedy odsyła pytanie (`zapytaj`), a my ponawiamy żądanie z odpowiedzią. null = użytkownik anulował.
async function rozpoznajAi(doc, p) {
  const { modele, zadania } = await pobierzModele();
  const model = modele.find((m) => m.id === zadania.fv);
  const utajniacz = modele.find((m) => m.id === zadania.utajnianie && m.lokalny);
  const ukrywaj = utajniacz && (!model || (!model.lokalny && model.ukrywaj));
  const dodatki = {}, mapa = new Map();
  let obrazy = [], { text, md } = doc;
  if (doc.skan && ukrywaj) {   // obrazu nie da się utajnić, więc wychodzi tylko tekst
    p.etap("Odczytuję tekst ze skanu");
    text = md = doc.md = await tekstSkanu(doc.skan);
    if (text.replace(/\s/g, "").length < MIN_PDF_TEXT_CHARS) throw new Error("Nie udało się odczytać tekstu ze skanu, a obrazu z danymi osobowymi nie wysyłam.");
  } else if (doc.skan && (!model || model.dostawca === "gemini")) {
    dodatki.pdf_base64 = await toBase64(doc.skan);
  } else if (doc.skan) {
    obrazy = await obrazySkanu(doc.skan);
    if (model.lokalny) dodatki.skan = true; else dodatki.obrazy = obrazy;
  }
  if (ukrywaj) {
    const [{ wskazDane }, { ukryj }] = await Promise.all([import("/static/utajnij.mjs"), import("/static/ukryj.mjs")]);
    let fragmenty;
    try {
      fragmenty = await wskazDane(md, (i, t) => zapytajModel(p, utajniacz, i, t), (i, n) => p.etap(`Model lokalny szuka danych osobowych (${i} z ${n})`));
    } catch (e) { throw new Error(`Nic nie wysłano, bo utajnianie się nie udało: ${e.message}`); }
    p.etap("Sprawdź, co zostanie wysłane");
    const zgoda = await podgladWysylki(model, md, { fragmenty, faktura: true, mapa });
    if (!zgoda) return null;
    md = zgoda.tekst;
    ({ tekst: text } = ukryj(text, zgoda.opcje));
  }
  const cialo = { ...(await categorizeRequest(doc.source, text, md)), ...dodatki, odpowiedzi: {} };
  let blad = "", r;
  p.etap("Wysyłam dokument");
  for (let i = 0; i < 4; i++) {
    try { r = await pracaAi("/api/ai/categorize", cialo, p); } catch (e) { throw blad ? new Error(blad) : e; }
    if (!r.zapytaj) break;
    const q = r.zapytaj;
    p.etap({ categorize_items: "Model lokalny przypisuje kategorie", invoice_number: "Model lokalny czyta numer dokumentu" }[q.zadanie] || "Model lokalny czyta pozycje");
    try { cialo.odpowiedzi[q.zadanie] = await zapytajModel(p, model, q.instrukcja, q.tekst, q.obrazy ? obrazy : []); }
    catch (e) { blad = e.message; cialo.odpowiedzi[q.zadanie] = ""; }
  }
  if (r.zapytaj) throw new Error("Ustawienia modeli zmieniły się w trakcie. Spróbuj ponownie.");
  if (blad) r.warning = `${r.warning || ""} ${blad}`.trim();
  if (mapa.size) {
    const { odkryj } = await import("/static/ukryj.mjs");
    const pokaz = (t) => t && odkryj(t, mapa);
    r.document_number = pokaz(r.document_number);
    for (const it of r.items || []) { it.name = pokaz(it.name); it.original_name = pokaz(it.original_name); }
  }
  return r;
}

async function recognizeItems() {
  if (state.busy) return;
  if (receipts.busy) { setStatus("Poczekaj, aż zdjęcia paragonu się wczytają.", "error"); return; }
  const photos = receiptPayloads();
  const file = photos.length ? null : state.invoiceFile;
  if (!photos.length && !file) { setStatus("Dodaj zdjęcia paragonu albo wybierz PDF faktury, z którego mam odczytać pozycje.", "error"); return; }
  if (cat.list.length && !confirm("Zastąpić obecne pozycje nowo rozpoznanymi?")) return;

  state.busy = true;
  $("btn-categorize").disabled = true;
  $("btn-categorize").classList.add("loading");
  const p = praca("Rozpoznaję pozycje");
  const koniec = (tekst, cls) => { setStatus(tekst, cls); p.koniec(tekst, cls); };
  setStatus("Rozpoznaję pozycje…");
  try {
    const r = await p.wykonaj(async () => {
      p.etap("Czytam dokument");
      const doc = photos.length ? await readReceipts(photos, p.etap) : await readInvoice(file);
      const r = await rozpoznajAi(doc, p);
      if (!r) return null;
      if (!r.document_number && doc.number) {
        r.document_number = doc.number;
        r.number_source = "ocr";
      }
      r.buyer_check = await buyerCheckFor(doc.md, photos.length ? "receipt" : "pdf").catch(() => null);
      return r;
    });
    if (!r) { koniec("Anulowano. Nic nie wysłano."); return; }
    cat.list = (r.items || []).map((x) => ({
      id: ++cat.seq, name: x.name || "", raw_name: x.name || "", original_name: x.original_name || "", amount: x.amount || "",
      category: x.category || null, ai_category: x.category || null,
      suggested: x.suggested || null, confidence: x.confidence || 0, method: x.method || "none",
    }));
    cat.id = r.categorization_id || "";
    cat.docTotal = r.total || null;
    cat.source = r.source || "";
    cat.warning = r.warning || "";
    cat.shown = true;
    cat.open = new Set([""]);   // Nieprzypisane od razu widoczne, kategorie zwinięte
    // Numer: tylko do pustego pola albo zastępując wcześniej wstawiony automatycznie (ręcznego nie ruszamy).
    const numEl = $("invoice-number");
    if (r.document_number && (!numEl.value.trim() || numEl.value === state.autoNumber)) {
      numEl.value = state.autoNumber = r.document_number;
      state.aiSuggestionId = r.number_source === "ai" ? (r.number_suggestion_id || "") : "";
    }
    if (r.buyer_check) showBuyerCheck(r.buyer_check);   // app.js; dokument = to, z czego rozpoznano
    renderItems();
    const un = itemsOf(null).length;
    let msg = cat.list.length
      ? `Rozpoznano pozycje: ${cat.list.length}, do sprawdzenia: ${un}.`
      : "Nie rozpoznano żadnych pozycji.";
    if (r.document_number && $("invoice-number").value.trim() === r.document_number) msg += ` Numer dokumentu: ${r.document_number}.`;
    if (r.consistent === false && cat.list.length) msg += " Suma pozycji różni się od sumy z dokumentu.";
    msg += r.warning ? ` ${r.warning}` : " Sprawdź przed wygenerowaniem opisu.";   // np. wyczerpany limit klucza
    koniec(msg, r.warning || un || r.consistent === false || !cat.list.length ? "error" : "ok");
  } catch (e) {
    if (p.signal.aborted) koniec("Zatrzymano. Formularz bez zmian.");
    else koniec(e.message || "Nie udało się rozpoznać pozycji.", "error");
  } finally {
    state.busy = false;
    $("btn-categorize").disabled = false;
    $("btn-categorize").classList.remove("loading");
  }
}

$("btn-categorize").addEventListener("click", recognizeItems);

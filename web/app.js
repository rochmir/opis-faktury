"use strict";

const $ = (id) => document.getElementById(id);

const state = {
  me: null,            // /auth/me: e-mail, rola, jednostka, zgoda
  meta: null,
  invoiceFile: null,   // File z PDF faktury
  invoiceUrl: null,    // blob: do podglądu faktury
  tab: "invoice",      // aktywna zakładka podglądu
  resultBlob: null,
  resultUrl: null,
  resultName: "",
  zaksAuto: "",        // ostatnia automatycznie wstawiona suma
  searchHits: [],
  searchIndex: -1,
  busy: false,
  autoNumber: "",      // numer wpisany automatycznie (można go nadpisać kolejnym rozpoznaniem)
  ziher: null,         // { ksiazka, wpis }: wpis ZiHeR, z którego otwarto opis
  aiSuggestionId: "",  // ID ostatniej podpowiedzi AI (trafia do zbioru danych)
};

// ---------------------------------------------------------------- API
async function api(path, opts = {}) {
  const resp = await fetch(path, opts);
  if (resp.status === 401) {
    location.href = "/login";
    throw new Error("Sesja wygasła.");
  }
  if (!resp.ok) {
    const body = await resp.json().catch(() => ({}));
    const opis = [502, 504, 522, 524].includes(resp.status) ? `Serwer nie odpowiedział na czas (błąd ${resp.status}). Spróbuj ponownie.` : `Błąd ${resp.status}`;
    const err = new Error(typeof body.detail === "string" ? body.detail : opis);
    err.status = resp.status;
    throw err;
  }
  return resp;
}
const getJSON = async (path) => (await api(path)).json();
const sendJSON = async (path, method, data) =>
  (await api(path, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(data) })).json();

function setStatus(text, cls = "") {
  const el = $("status");
  el.textContent = text;
  el.className = "status " + cls;
}

// ---------------------------------------------------------------- kwoty
function parseAmount(text) {
  const clean = String(text || "").toLowerCase().replace("zł", "").replace(/\s/g, "")
    .replace(/(\d)\.(?=\d{3}(?!\d))/g, "$1").replace(",", ".");
  if (!/^-?\d+(\.\d+)?$/.test(clean)) return null;
  return parseFloat(clean);
}
const fmt = (n) => n.toFixed(2).replace(".", ",");

async function normalizeAmount(input) {
  const val = input.value.trim();
  if (!val) return;
  try {
    const value = await core("eval_amount", val);
    if (value !== input.value) input.value = value;
  } catch (e) { /* zostaw wpisaną wartość */ }
}

function sumSelected() {
  let total = 0;
  for (const row of document.querySelectorAll(".cat-row")) {
    if (!row.chk.checked) continue;
    const v = parseAmount(row.kwota.value);
    if (v !== null) total += v;
  }
  return total;
}

function recalcTotal(force = false) {
  const formatted = fmt(sumSelected());
  $("total").textContent = `${formatted} zł`;
  odswiezWidok();
  const zaks = $("zaksiegowano");
  // Aktualizuj automatycznie tylko dopóki użytkownik nie zmienił pola ręcznie.
  if (force || zaks.value.trim() === "" || zaks.value.trim() === state.zaksAuto) {
    zaks.value = formatted;
    state.zaksAuto = formatted;
  }
}

// ---------------------------------------------------------------- budowa formularza
function fillSelect(sel, values, current) {
  sel.replaceChildren(...values.map((v) => new Option(v, v)));
  sel.value = values.includes(current) ? current : "nie dotyczy";
}

function fillDatalist(list, values) {
  list.replaceChildren(...values.map((v) => { const o = document.createElement("option"); o.value = v; return o; }));
}

function buildCategories() {
  const box = $("cats");
  box.replaceChildren();
  for (const cat of state.meta.categories) {
    const label = document.createElement("label");
    label.className = "cat-cell";
    const chk = document.createElement("input");
    chk.type = "checkbox";
    label.append(chk, document.createTextNode(cat.label));

    const listId = `desc-${cat.key}`;
    const cel = document.createElement("input");
    cel.setAttribute("aria-label", `Opis celu: ${cat.label}`);
    cel.setAttribute("list", listId);
    cel.autocomplete = "off";
    cel.disabled = true;
    const celBox = document.createElement("div");
    celBox.className = "cat-cell desc cel-box";
    const aiBtn = document.createElement("button");
    aiBtn.type = "button";
    aiBtn.className = "icon";
    aiBtn.textContent = "AI";
    aiBtn.disabled = true;
    aiBtn.title = "Wpisz krótkie hasło, a AI zaproponuje opis";
    aiBtn.setAttribute("aria-label", `Zaproponuj opis: ${cat.label}`);
    aiBtn.addEventListener("click", () => suggestDescription(label));
    celBox.append(cel, aiBtn);
    const propozycje = document.createElement("div");
    propozycje.className = "cel-propozycje";
    propozycje.hidden = true;
    const dl = document.createElement("datalist");
    dl.id = listId;
    dl.className = "cat-cell";
    fillDatalist(dl, cat.descriptions);

    const kwota = document.createElement("input");
    kwota.className = "cat-cell num";
    kwota.disabled = true;
    kwota.inputMode = "decimal";
    kwota.placeholder = "0,00 zł";
    kwota.setAttribute("aria-label", `Kwota: ${cat.label}`);

    // Obiekt wiersza trzymamy na etykiecie (klasa cat-row = jeden na kategorię).
    label.classList.add("cat-row");
    Object.assign(label, { key: cat.key, chk, cel, kwota, aiBtn, propozycje });

    chk.addEventListener("change", () => {
      cel.disabled = kwota.disabled = aiBtn.disabled = !chk.checked;
      propozycje.hidden = true;
      if (chk.checked) cel.focus();
      label.manual = true;   // użytkownik przejął kontrolę nad wierszem (items.js)
      renderItems();
    });
    kwota.addEventListener("input", () => { label.manual = true; renderItems(); });
    kwota.addEventListener("blur", async () => { await normalizeAmount(kwota); renderItems(); });

    // Lista pozycji tej kategorii (items.js), pod wierszem siatki.
    const itemsBox = document.createElement("div");
    itemsBox.className = "cat-items";
    itemsBox.hidden = true;
    label.itemsBox = itemsBox;

    // Bez zaznaczenia widać samą nazwę (style.css, .kat:has).
    const kat = document.createElement("div");
    kat.className = "kat";
    kat.append(label, celBox, dl, kwota, propozycje, itemsBox);
    box.append(kat);
  }
  const un = document.createElement("div");
  un.className = "cat-items unassigned";
  un.id = "items-unassigned";
  un.hidden = true;
  box.append(un);
  const ign = document.createElement("div");   // „Pominięte” — zwinięta sekcja na samym dole
  ign.className = "cat-items ignored";
  ign.id = "items-ignored";
  ign.hidden = true;
  box.append(ign);
  renderItems();
}

// Chowa to, co w tej chwili nic nie mówi.
const POLA_WIECEJ = { uwagi: "", refundacja: "nie dotyczy", forma_zwrotu: "nie dotyczy", poz_bank: "nie dotyczy", zawyzona: "nie dotyczy", forma_korekty: "nie dotyczy", kwota_15: "nie dotyczy" };
function odswiezWidok() {
  const dokument = !!state.invoiceFile || receipts.items.length > 0;
  $("btn-categorize").hidden = !dokument;
  $("btn-clear").hidden = !dokument && !state.resultBlob && !$("invoice-number").value.trim() && !$("lp").value.trim() && !document.querySelector(".cat-row input:checked");
  const wpisane = Object.entries(POLA_WIECEJ).filter(([id, puste]) => ![puste, ""].includes($(id).value.trim().toLowerCase()));
  $("wiecej-opis").textContent = wpisane.map(([id]) => `${document.querySelector(`label:has(#${id})`).firstChild.textContent}: ${$(id).value}`).join(" · ");
}

function applyDefaults() {
  const d = state.meta.defaults;
  // Odbiorca z konta użytkownika ma pierwszeństwo przed wspólnymi podpowiedziami.
  $("unit").value = (state.me && state.me.unit) || state.meta.recent_units[0] || d.unit || "";
  fillDatalist($("units-list"), state.meta.recent_units);
  $("refundacja").value = d.refundacja || "Nie dotyczy";
  fillSelect($("forma_zwrotu"), state.meta.forma_zwrotu, d.forma_zwrotu);
  fillSelect($("forma_korekty"), state.meta.forma_korekty, d.forma_korekty);
  $("kwota_15").value = d.kwota_15 || "nie dotyczy";
  $("zaksiegowano").value = d.zaksiegowano || "0,00";
  state.zaksAuto = $("zaksiegowano").value;
  $("zawyzona").value = d["zawyżona"] || "nie dotyczy";
  $("poz_bank").value = d.poz_bank || "nie dotyczy";
  $("data_wplywu").value = new Date().toLocaleDateString("sv-SE");  // RRRR-MM-DD, czas lokalny
  $("uwagi").value = "";
  togglePaymentForm();
}

function togglePaymentForm() {
  const refund = $("refundacja").value.trim().toLowerCase();
  const sel = $("forma_zwrotu");
  const active = refund !== "" && refund !== "nie dotyczy";
  sel.disabled = !active;
  if (!active) sel.value = "nie dotyczy";
}

async function loadMeta() {
  state.meta = await getJSON("/api/meta");
}

function refreshSuggestions() {
  fillDatalist($("units-list"), state.meta.recent_units);
  for (const row of document.querySelectorAll(".cat-row")) {
    const cat = state.meta.categories.find((c) => c.key === row.key);
    fillDatalist($(`desc-${row.key}`), cat ? cat.descriptions : []);
  }
}

// ---------------------------------------------------------------- monit: dane nabywcy na dokumencie
// Tylko ostrzeżenie (nic nie blokuje). Znika przy zmianie/usunięciu dokumentu, resecie i wczytaniu z historii.
const BUYER_FIELDS = { nip: "NIP", postal_code: "kod pocztowy", city: "miasto", street: "ulica i numer", name: "nazwa" };
let buyerSeq = 0;   // numer ostatniego sprawdzenia; spóźniona odpowiedź dla starego dokumentu jest ignorowana

function hideBuyerCheck() {
  buyerSeq++;
  $("buyer-check").replaceChildren();
}

function showBuyerCheck(res) {
  buyerSeq++;
  const box = $("buyer-check");
  const status = res && res.status;
  const note = (cls, text) => {
    const p = document.createElement("div");
    p.className = cls;
    p.textContent = text;
    box.replaceChildren(p);
  };
  if (status === "ok") { note("bc-ok", "✓ Dane nabywcy zgodne"); return; }
  if (status === "unknown") { note("bc-note", "Nie da się sprawdzić danych nabywcy (skan bez tekstu)"); return; }
  if (status !== "mismatch") { box.replaceChildren(); return; }

  const wrap = document.createElement("div");
  wrap.className = "bc-warn";
  const head = document.createElement("div");
  head.className = "bc-head";
  const icon = document.createElement("span");
  icon.className = "bc-icon";
  icon.setAttribute("aria-hidden", "true");
  icon.textContent = "⚠";
  const msg = document.createElement("span");
  msg.className = "bc-msg";
  msg.textContent = res.message || "Dokument może nie zawierać danych nabywcy.";
  const more = document.createElement("button");
  more.type = "button";
  more.textContent = "Szczegóły";
  more.setAttribute("aria-expanded", "false");
  const close = document.createElement("button");
  close.type = "button";
  close.className = "icon";
  close.textContent = "×";
  close.setAttribute("aria-label", "Ukryj ostrzeżenie o danych nabywcy");
  close.title = "Ukryj dla tego dokumentu";
  head.append(icon, msg, more, close);

  const list = document.createElement("ul");
  list.hidden = true;
  const who = res.buyer && res.buyer.name;
  if (who) {
    const li = document.createElement("li");
    li.className = "bc-note";
    li.textContent = `Nabywca: ${who}`;
    list.append(li);
  }
  for (const c of res.checks || []) {
    const li = document.createElement("li");
    li.className = c.ok ? "ok" : "bad";
    li.textContent = `${BUYER_FIELDS[c.field] || c.field}: ${c.ok ? "znaleziono" : "nie znaleziono"}`;
    list.append(li);
  }
  more.addEventListener("click", () => {
    list.hidden = !list.hidden;
    more.setAttribute("aria-expanded", String(!list.hidden));
  });
  close.addEventListener("click", hideBuyerCheck);
  wrap.append(head, list);
  box.replaceChildren(wrap);
}

// Dane nabywcy sprawdza przeglądarka (check_buyer z core). Brak wybranego nabywcy → nic nie pokazujemy.
async function buyerCheckFor(text, source) {
  const r = await getJSON("/api/buyers");
  const buyer = (r.items || []).find((b) => b.id === r.selected);
  if (!buyer) return { status: "none" };
  return { ...(await core("check_buyer", text, buyer, source)), buyer };
}

async function checkInvoiceBuyer(file) {
  const seq = ++buyerSeq;
  try {
    const res = await buyerCheckFor((await invoiceText(file)), "pdf");
    if (seq === buyerSeq && state.invoiceFile === file) showBuyerCheck(res);
  } catch (e) { /* ostrzeżenie pomocnicze — błąd nie przeszkadza w pracy */ }
}

// ---------------------------------------------------------------- podgląd PDF
function showPdf(which) {
  const urls = { invoice: state.invoiceUrl, result: state.resultUrl };
  const layout = which === "receipt";   // zakładka „Paragon” to układ strony A4 (receipt.js), nie PDF
  const url = layout ? null : urls[which];
  state.tab = which;
  for (const tab of ["invoice", "receipt", "result"]) {
    $(`tab-${tab}`).classList.toggle("active", tab === which);
    $(`tab-${tab}`).setAttribute("aria-pressed", String(tab === which));
  }
  $("pdf-frame").hidden = !url;
  $("pdf-empty").hidden = layout || !!url;
  $("receipt-layout").hidden = !layout;
  if (url) $("pdf-frame").src = `${url}#navpanes=0`;
  else $("pdf-frame").removeAttribute("src");
  if (layout) layoutReceipts();
}

// Zdjęcia → paragon, PDF → faktura.
function przyjmijPliki(pliki) {
  const zdjecia = pliki.filter(isImageFile), inne = pliki.filter((f) => !isImageFile(f));
  if (inne.length) setInvoiceFile(inne[0]);
  if (inne.length > 1) setStatus(`Opisuję jedną fakturę naraz, więc wczytuję tylko: ${inne[0].name}`);
  if (zdjecia.length) addReceiptFiles(zdjecia);
}

function setInvoiceFile(file) {
  if (file && !/\.pdf$/i.test(file.name) && file.type !== "application/pdf") {
    setStatus("To nie jest plik PDF.", "error");
    return;
  }
  if (state.invoiceUrl) URL.revokeObjectURL(state.invoiceUrl);
  state.invoiceFile = file || null;
  hideBuyerCheck();
  state.invoiceUrl = file ? URL.createObjectURL(file) : null;
  $("file-label").textContent = file ? file.name : "";
  $("file-label").hidden = !file;
  odswiezWidok();
  showPdf("invoice");
  if (file) {
    state.aiSuggestionId = "";
    setStatus("");
    checkInvoiceBuyer(file);
    showKsefNumber(file);
  }
}

function setResult(blob, name) {
  if (state.resultUrl) URL.revokeObjectURL(state.resultUrl);
  state.resultBlob = blob;
  state.resultUrl = blob ? URL.createObjectURL(blob) : null;
  state.resultName = name || "";
  for (const id of ["tab-result", "btn-download", "btn-print"]) $(id).disabled = !blob;
  showPdf(blob ? "result" : "invoice");
}

// ---------------------------------------------------------------- baza faktur
let searchTimer = null;

function renderSearch() {
  const ul = $("search-list");
  ul.replaceChildren(...state.searchHits.map((hit, i) => {
    const li = document.createElement("li");
    li.textContent = hit.nr;
    li.classList.toggle("active", i === state.searchIndex);
    li.addEventListener("mousedown", (ev) => { ev.preventDefault(); pickSearch(i); });
    return li;
  }));
  ul.hidden = state.searchHits.length === 0;
}

function pickSearch(i) {
  const hit = state.searchHits[i];
  if (!hit) return;
  $("search").value = hit.nr;
  state.searchHits = [];
  renderSearch();
  openInvoiceLink();
}

async function runSearch() {
  const q = $("search").value.trim();
  if (q.length < 3) { state.searchHits = []; renderSearch(); return; }
  try {
    state.searchHits = await getJSON(`/api/invoices?q=${encodeURIComponent(q)}`);
    state.searchIndex = -1;
    renderSearch();
  } catch (e) { setStatus(e.message, "error"); }
}

async function openInvoiceLink() {
  const nr = $("search").value.trim();
  if (!nr) return;
  let hits = state.searchHits.filter((h) => h.nr === nr);
  if (!hits.length) hits = (await getJSON(`/api/invoices?q=${encodeURIComponent(nr)}`)).filter((h) => h.nr === nr);
  if (!hits.length) { setStatus("Nie znaleziono takiego numeru faktury w bazie.", "error"); return; }
  const link = hits[0].link;
  if (/^https?:\/\//i.test(link)) window.open(link, "_blank", "noopener");
  $("invoice-number").value = nr;
  setStatus(`Otwarto link do faktury ${nr}. Pobierz plik i upuść go na podgląd.`);
  odswiezWidok();
}

// ---------------------------------------------------------------- generowanie
function collect() {
  const categories = [];
  for (const row of document.querySelectorAll(".cat-row")) {
    if (row.chk.checked) categories.push({ key: row.key, cel: row.cel.value.trim(), kwota: row.kwota.value.trim() });
  }
  return {
    unit: $("unit").value.trim(),
    invoice_number: $("invoice-number").value.trim(),
    categories,
    uwagi: $("uwagi").value.trim(),
    refundacja: $("refundacja").value.trim(),
    forma_zwrotu: $("forma_zwrotu").value,
    // Dzisiejsza data = pole niezmienione (serwer może mieć inną strefę czasową).
    data_wplywu: $("data_wplywu").value === new Date().toLocaleDateString("sv-SE") ? null : $("data_wplywu").value || null,
    forma_korekty: $("forma_korekty").value,
    kwota_15: $("kwota_15").value.trim(),
    zaksiegowano: $("zaksiegowano").value.trim(),
    zawyzona: $("zawyzona").value.trim(),
    poz_bank: $("poz_bank").value.trim(),
    lp: $("lp").value.trim(),
    ziher_ksiazka: state.ziher?.ksiazka || "",
    ziher_wpis: state.ziher?.wpis || "",
    ai_suggestion_id: state.aiSuggestionId || "",
    items: collectItems(),
    categorization_id: itemsCategorizationId(),
  };
}

// Kolejność w wyniku: paragon, faktura, opis. Najpierw załączniki (błąd = nic nie trafia do historii),
// potem serwer (walidacja, historia, nauka), na końcu strona opisu z Typsta.
async function generate() {
  if (state.busy) return;
  if (receipts.busy) { setStatus("Poczekaj, aż zdjęcia paragonu się wczytają.", "error"); return; }
  state.busy = true;
  $("btn-generate").disabled = true;
  setStatus("Generuję opis…");
  const p = praca("Generuję opis", { stop: false });
  p.etap("Przygotowuję załączniki");
  try {
    const amountInputs = [...document.querySelectorAll(".amount")];
    for (const row of document.querySelectorAll(".cat-row")) if (row.chk.checked) amountInputs.push(row.kwota);
    await Promise.all([...amountInputs.map(normalizeAmount), normalizeItemAmounts()]);
    recalcTotal();

    const data = collect();
    const file = state.invoiceFile;
    const photos = receiptPayloads();
    const receiptPdf = photos.length ? await receiptPage(photos) : null;
    const invoice = file ? await openInvoice(file) : null;
    let source = "", sourceText = "";
    if (file) {
      source = "pdf_text";
      sourceText = await invoiceText(file).catch(() => "");
    } else if (photos.length) {
      source = "receipt_ocr";
      sourceText = await cachedReceiptText(photos);
    }
    p.etap("Zapisuję w historii");
    const { context } = await sendJSON("/api/documents", "POST", {
      ...data,
      has_attachment: !!(file || photos.length),
      source,
      source_text: sourceText.slice(0, MAX_TEXT_CHARS),
    });
    p.etap("Składam stronę opisu (pierwszy raz trwa dłużej)");
    const strona = await renderDescription(context);
    p.etap("Łączę PDF");
    const blob = await mergePdf(receiptPdf, invoice, strona, data.lp);
    const name = outputFilename(data.invoice_number);
    setResult(blob, name);
    setStatus(`Wygenerowano: ${name}`, "ok");
    p.koniec(`Wygenerowano: ${name}`, "ok");
    state.aiSuggestionId = "";
    resetCategorization();   // nauka zapisana przy generowaniu; kolejne generowanie bez powiązania
    await loadMeta();
    refreshSuggestions();
  } catch (e) {
    const tekst = e.message || "Nie udało się wygenerować opisu.";
    setStatus(tekst, "error");
    p.koniec(tekst, "error");
  } finally {
    state.busy = false;
    $("btn-generate").disabled = false;
  }
}

function download() {
  if (!state.resultUrl) return;
  const a = document.createElement("a");
  a.href = state.resultUrl;
  a.download = state.resultName || "opis.pdf";
  document.body.append(a);
  a.click();
  a.remove();
}

// Wypełnij formularz danymi z historii (plik faktury trzeba wybrać ponownie).
function fillForm(doc) {
  clearItems();
  hideBuyerCheck();
  const byKey = Object.fromEntries((doc.categories || []).map((c) => [c.key, c]));
  for (const row of document.querySelectorAll(".cat-row")) {
    const c = byKey[row.key];
    row.chk.checked = !!c;
    row.cel.value = c ? c.cel || "" : "";
    row.kwota.value = c ? c.kwota || "" : "";
    row.cel.disabled = row.kwota.disabled = row.aiBtn.disabled = !c;
    row.propozycje.hidden = true;
    row.manual = !!c;   // kwoty z historii nie są nadpisywane przez pozycje
  }
  const set = (id, v, fallback = "") => { $(id).value = v ?? fallback; };
  set("unit", doc.unit);
  set("invoice-number", doc.invoice_number);
  set("uwagi", doc.uwagi);
  set("refundacja", doc.refundacja, "Nie dotyczy");
  togglePaymentForm();
  fillSelect($("forma_zwrotu"), state.meta.forma_zwrotu, doc.forma_zwrotu);
  fillSelect($("forma_korekty"), state.meta.forma_korekty, doc.forma_korekty);
  set("data_wplywu", doc.data_wplywu, new Date().toLocaleDateString("sv-SE"));
  set("kwota_15", doc.kwota_15, "nie dotyczy");
  set("zawyzona", doc.zawyzona, "nie dotyczy");
  set("poz_bank", doc.poz_bank, "nie dotyczy");
  set("lp", doc.lp);
  state.ziher = doc.ziher_wpis ? { ksiazka: doc.ziher_ksiazka, wpis: doc.ziher_wpis } : null;
  recalcTotal();
  set("zaksiegowano", doc.zaksiegowano || $("zaksiegowano").value);
  $("wiecej").open = !!$("wiecej-opis").textContent;
  state.aiSuggestionId = "";
  setStatus(`Wczytano opis ${doc.invoice_number || "(bez numeru)"} z historii. Wybierz ponownie PDF faktury, jeśli ma być dołączony.`);
}

function clearWorkspace() {
  hideBuyerCheck();
  clearItems();
  clearReceipts();
  setInvoiceFile(null);
  setResult(null);
  $("search").value = "";
  $("invoice-number").value = $("lp").value = "";
  state.ziher = null;
  for (const row of document.querySelectorAll(".cat-row")) {
    row.chk.checked = false;
    row.cel.value = row.kwota.value = "";
    row.cel.disabled = row.kwota.disabled = row.aiBtn.disabled = true;
    row.propozycje.hidden = true;
  }
  state.aiSuggestionId = "";
  applyDefaults();
  recalcTotal();
  setStatus("");
}

// ---------------------------------------------------------------- ustawienia
// Karta „Ogólne” zapisuje się sama po każdej zmianie.
async function openSettings() {
  const s = await getJSON("/api/settings");
  $("s-unit").value = state.me.unit || s.unit || "";
  $("s-arkusz").value = s.arkusz || "";
  $("s-refundacja").value = s.refundacja || "";
  await fillBuyerSelect();
  for (const [nazwa, klucz] of [["s-theme", "theme"], ["s-ruch", "ruch"]]) {
    let zapamietane = "";
    try { zapamietane = localStorage.getItem(klucz) || ""; } catch (e) { /* ignoruj */ }
    for (const r of document.getElementsByName(nazwa)) r.checked = r.value === zapamietane;
  }
  $("csv-status").textContent = s.last_update === "Nigdy" ? "" : `Pobrano: ${s.last_update}`;
  pokazPrzyciskiArkusza();
  statusIn("s-status", "");
  pokazKarte("k-ogolne");
  $("settings").showModal();
  import("/static/aktualizacja.mjs").then(async ({ stanRozszerzenia, starsza }) => {
    const r = await stanRozszerzenia();
    if (r.zainstalowana) $("s-rozszerzenie").textContent = starsza(r.zainstalowana, r.nowy.version) ? `Rozszerzenie ZiHeR: zaktualizuj do ${r.nowy.version}` : `Rozszerzenie ZiHeR ${r.zainstalowana}`;
  }).catch(() => {});   // tylko podpowiedź
}

function pokazPrzyciskiArkusza() {
  $("btn-sync").hidden = $("btn-open-sheet").hidden = !/^https:\/\//i.test($("s-arkusz").value.trim());
}

// Lista nabywców do selecta w ustawieniach; błąd albo pusta lista = pole schowane.
async function fillBuyerSelect() {
  const sel = $("s-buyer");
  $("s-buyer-pole").hidden = true;
  const r = await getJSON("/api/buyers").catch(() => null);
  if (!r?.items?.length) return;
  sel.replaceChildren(new Option("nie sprawdzaj", ""), ...r.items.map((b) => new Option(`${b.name} (NIP ${b.nip})`, b.id)));
  sel.value = r.selected || "";
  $("s-buyer-pole").hidden = false;
}

// Zapisy idą po kolei; okno czeka na ostatni (dialog.zapis w okna.js).
function autozapis(zapisz) {
  const poprzedni = $("settings").zapis || Promise.resolve();
  const ten = $("settings").zapis = poprzedni.then(async () => {
    statusIn("s-status", "Zapisuję…");
    try { await zapisz(); statusIn("s-status", "Zapisano", "ok"); return true; }
    catch (e) {
      statusIn("s-status", `Nie zapisano: ${e.message}`, "error");
      setTimeout(() => { if ($("settings").zapis === ten) $("settings").zapis = null; });   // następne zamknięcie już nie czeka na ten błąd
      return false;
    }
  });
  return ten;
}

const zapiszPole = (id, klucz, poZapisie) => autozapis(async () => {
  const stara = state.meta.defaults[klucz], nowa = $(id).value.trim();
  await sendJSON("/api/settings", "PUT", { [klucz]: nowa });
  await loadMeta();
  refreshSuggestions();
  poZapisie?.(stara, nowa);
});

// Nowa wartość domyślna wchodzi też do otwartego formularza, o ile nikt jej tam nie zmienił.
const podmienDomyslna = (id) => (stara, nowa) => { if ($(id).value.trim() === (stara || "").trim()) $(id).value = nowa; };

function bindSettings() {
  $("s-unit").addEventListener("change", () => autozapis(async () => {
    const stara = state.me.unit || "";
    state.me = await sendJSON("/api/account", "PUT", { unit: $("s-unit").value.trim() });
    podmienDomyslna("unit")(stara, state.me.unit);
  }));
  $("s-refundacja").addEventListener("change", () => zapiszPole("s-refundacja", "refundacja", (stara, nowa) => {
    podmienDomyslna("refundacja")(stara, nowa);
    togglePaymentForm();
    odswiezWidok();
  }));
  $("s-arkusz").addEventListener("input", pokazPrzyciskiArkusza);
  $("s-arkusz").addEventListener("change", () => zapiszPole("s-arkusz", "arkusz"));
  $("s-buyer").addEventListener("change", () => zapiszPole("s-buyer", "buyer_id", () => {
    hideBuyerCheck();
    if (state.invoiceFile) checkInvoiceBuyer(state.invoiceFile);
  }));
  for (const [nazwa, klucz] of [["s-theme", "theme"], ["s-ruch", "ruch"]]) for (const r of document.getElementsByName(nazwa)) {
    r.addEventListener("change", () => {
      try { r.value ? localStorage.setItem(klucz, r.value) : localStorage.removeItem(klucz); } catch (e) { /* ignoruj */ }
      if (r.value) document.documentElement.dataset[klucz] = r.value; else delete document.documentElement.dataset[klucz];
    });
  }
}

async function pobierzArkusz() {
  if ((await $("settings").zapis) === false) return;   // najpierw musi się zapisać wklejony link
  $("csv-status").textContent = "Pobieram…";
  try {
    const r = await sendJSON("/api/invoices/sync", "POST", {});
    $("csv-status").textContent = `Pobrano faktur: ${r.count} (${r.last_update})`;
    await loadMeta();
    pokazBaze();
  } catch (e) {
    $("csv-status").textContent = e.message;
  }
}

const pokazBaze = () => { $("baza").hidden = !state.meta.invoice_count; };

// ---------------------------------------------------------------- zdarzenia
function bind() {
  $("btn-pick").addEventListener("click", () => $("file-input").click());
  $("file-input").addEventListener("change", (ev) => { przyjmijPliki([...ev.target.files]); ev.target.value = ""; });
  $("btn-clear").addEventListener("click", clearWorkspace);

  const drop = $("drop-zone");
  drop.addEventListener("dragover", (ev) => { ev.preventDefault(); });
  drop.addEventListener("drop", (ev) => {
    ev.preventDefault();
    przyjmijPliki([...ev.dataTransfer.files]);
  });

  $("search").addEventListener("input", () => { clearTimeout(searchTimer); searchTimer = setTimeout(runSearch, 200); });
  $("search").addEventListener("keydown", (ev) => {
    const n = state.searchHits.length;
    if (ev.key === "ArrowDown" && n) { state.searchIndex = (state.searchIndex + 1) % n; renderSearch(); ev.preventDefault(); }
    else if (ev.key === "ArrowUp" && n) { state.searchIndex = (state.searchIndex - 1 + n) % n; renderSearch(); ev.preventDefault(); }
    else if (ev.key === "Enter") {
      ev.preventDefault();
      if (state.searchIndex >= 0) pickSearch(state.searchIndex); else openInvoiceLink();
    } else if (ev.key === "Escape") { state.searchHits = []; renderSearch(); }
  });
  $("search").addEventListener("blur", () => { state.searchHits = []; renderSearch(); });

  $("pdf-empty").addEventListener("click", () => $("file-input").click());
  for (const typ of ["input", "change"]) document.querySelector(".form-col").addEventListener(typ, odswiezWidok);
  $("refundacja").addEventListener("input", togglePaymentForm);
  for (const el of document.querySelectorAll(".amount")) el.addEventListener("blur", () => normalizeAmount(el));
  $("btn-sum").addEventListener("click", () => { recalcTotal(true); setStatus(`Przeliczono sumę: ${state.zaksAuto} zł`); });

  $("btn-generate").addEventListener("click", generate);
  $("tab-invoice").addEventListener("click", () => showPdf("invoice"));
  $("tab-result").addEventListener("click", () => showPdf("result"));
  $("btn-download").addEventListener("click", download);
  $("btn-print").addEventListener("click", () => state.resultUrl && window.open(state.resultUrl, "_blank"));

  $("btn-settings").addEventListener("click", () => openSettings().catch((e) => setStatus(e.message, "error")));
  bindSettings();
  $("btn-sync").addEventListener("click", pobierzArkusz);
  $("btn-open-sheet").addEventListener("click", () => {
    const url = $("s-arkusz").value.trim();
    if (/^https:\/\//i.test(url)) window.open(url, "_blank", "noopener");
  });

  $("btn-logout").addEventListener("click", async () => {
    await fetch("/auth/logout", { method: "POST" });
    location.href = "/login";
  });
}

async function init() {
  bind();
  try {
    const me = await getJSON("/auth/me");
    state.me = me;
    $("user-email").textContent = me.email;
    initAccount(me);
    await loadMeta();
    buildCategories();
    applyDefaults();
    pokazBaze();
    recalcTotal();
    openFromZiher();
    initModele();
    initWyciagi();
  } catch (e) {
    setStatus(e.message, "error");
  }
}

init();

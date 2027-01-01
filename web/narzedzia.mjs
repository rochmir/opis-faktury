// Narzędzia dla agentów AI: WebMCP (document.modelContext) i to samo jako window.vatra.
// Celowo bez: kluczy i ustawień modeli, konta i administracji, zapisu do ZiHeR, treści wyciągów i książki (ominęłyby podgląd utajniania).

const HISTORIA_MAX = 500;   // HISTORY_LIMIT na serwerze

// [przycisk, karta, okno]
const WIDOKI = {
  settings: ["btn-settings", "btn-ogolne", "settings"],
  models: ["btn-settings", "btn-modele", "settings"],
  team: ["btn-settings", "btn-druzyna", "settings"],
  account: ["btn-settings", "btn-account", "settings"],
  statements: ["btn-wyciagi", null, "wyciagi"],
  history: ["btn-history", null, "history"],
};

// nazwa w narzędziu → id pola w formularzu
const POLA = {
  invoice_number: "invoice-number", lp: "lp", recipient: "unit", notes: "uwagi", refund: "refundacja",
  payment_method: "forma_zwrotu", date_received: "data_wplywu", bank_book_position: "poz_bank",
  booked_amount: "zaksiegowano", overstated_amount: "zawyzona", correction_form: "forma_korekty", amount_1_5_percent: "kwota_15",
};
const PODSTAWOWE = ["invoice_number", "lp", "recipient"];
const KWOTOWE = ["booked_amount", "overstated_amount", "amount_1_5_percent"];

const obiekt = (properties = {}, required = []) => ({ type: "object", properties, required, additionalProperties: false });
const tekst = (maxLength, description) => ({ type: "string", maxLength, ...(description && { description }) });
const kwota = (description) => ({ type: ["number", "string"], maxLength: 100, ...(description && { description }) });

// window.vatra omija walidację przeglądarki, więc schemat sprawdzamy sami.
export function sprawdz(schemat, v, gdzie = "dane") {
  const typ = Array.isArray(v) ? "array" : v === null ? "null" : typeof v;
  const dozwolone = [].concat(schemat.type);
  if (!dozwolone.includes(typ) && !(typ === "number" && Number.isInteger(v) && dozwolone.includes("integer"))) throw new Error(`Zły typ: ${gdzie}`);
  if (typ === "number" && !(Number.isFinite(v) && Math.abs(v) < 1e9)) throw new Error(`Niepoprawna liczba: ${gdzie}`);
  if (typ === "number" && (v < schemat.minimum || v > schemat.maximum)) throw new Error(`Liczba poza zakresem: ${gdzie}`);
  if (typ === "string" && v.length > schemat.maxLength) throw new Error(`Za długi tekst: ${gdzie}`);
  if (typ === "string" && v.trim().length < schemat.minLength) throw new Error(`Za krótki tekst: ${gdzie}`);
  if (schemat.enum && !schemat.enum.includes(v)) throw new Error(`Niedozwolona wartość: ${gdzie}`);
  if (typ === "array") {
    if (v.length > schemat.maxItems) throw new Error(`Za dużo elementów: ${gdzie}`);
    v.forEach((x, i) => sprawdz(schemat.items, x, `${gdzie}[${i}]`));
  }
  if (typ === "object") {
    for (const k of schemat.required || []) if (v[k] === undefined) throw new Error(`Brakuje pola: ${k}`);
    for (const [k, x] of Object.entries(v)) {
      if (!Object.hasOwn(schemat.properties, k)) throw new Error(`Nieznane pole: ${k}`);
      if (x !== undefined) sprawdz(schemat.properties[k], x, k);
    }
  }
}

export function zrobNarzedzia(strona) {
  const { $, state, receipts, cat } = strona;
  let wToku = false;

  const zajete = () => { if (state.busy || receipts.busy) throw new Error("Trwa inna praca"); };
  const etykieta = (key) => state.meta.categories.find((c) => c.key === key)?.label || key;

  function formularz() {
    const wartosc = (nazwa) => $(POLA[nazwa]).value.trim();
    const categories = strona.wiersze().filter((r) => r.chk.checked)
      .map((r) => ({ key: r.key, label: etykieta(r.key), description: r.cel.value.trim(), amount: r.kwota.value.trim() }));
    const required = wartosc("recipient") ? [] : ["recipient"];
    const recommended = [
      ...(wartosc("invoice_number") ? [] : ["invoice_number"]),
      ...(categories.length ? [] : ["categories"]),
      ...categories.flatMap((c) => ["description", "amount"].filter((p) => !c[p]).map((p) => `categories.${c.key}.${p}`)),
    ];
    return {
      document_file: state.invoiceFile?.name || null,
      receipt_photos: receipts.items.length,
      ...Object.fromEntries(PODSTAWOWE.map((n) => [n, wartosc(n)])),
      categories,
      more_fields: Object.fromEntries(Object.keys(POLA).filter((n) => !PODSTAWOWE.includes(n)).map((n) => [n, wartosc(n)])),
      total: $("total").textContent,
      status: $("status").textContent,
      result_ready: !!state.resultBlob,
      result_file: state.resultBlob ? state.resultName : null,
      all_categories: state.meta.categories.map(({ key, label }) => ({ key, label })),
      allowed_values: { payment_method: state.meta.forma_zwrotu, correction_form: state.meta.forma_korekty },
      missing: { required, recommended },
    };
  }

  function kwotaTekstem(v, gdzie, takzeNieDotyczy) {
    if (typeof v === "number") return strona.fmt(v);
    const t = v.trim();
    if (!t || (takzeNieDotyczy && t.toLowerCase() === "nie dotyczy")) return t.toLowerCase();
    const n = strona.parseAmount(t);
    if (n === null) throw new Error(`Niepoprawna kwota: ${gdzie}`);
    return strona.fmt(n);
  }

  // Najpierw wszystko sprawdzamy, potem wpisujemy bez żadnego await: błąd nie zostawia formularza w połowie.
  function wypelnij(dane) {
    const pola = {};
    for (const nazwa of Object.keys(POLA)) {
      if (dane[nazwa] === undefined) continue;
      pola[nazwa] = KWOTOWE.includes(nazwa) ? kwotaTekstem(dane[nazwa], nazwa, true) : dane[nazwa].trim();
    }
    for (const [nazwa, lista] of [["payment_method", state.meta.forma_zwrotu], ["correction_form", state.meta.forma_korekty]]) {
      if (nazwa in pola && !lista.includes(pola[nazwa])) throw new Error(`Niedozwolona wartość: ${nazwa}. Możliwe: ${lista.join(", ")}`);
    }
    const data = pola.date_received;
    if (data !== undefined && !(/^\d{4}-\d{2}-\d{2}$/.test(data) && !Number.isNaN(Date.parse(data)) && new Date(data).toISOString().startsWith(data))) {
      throw new Error("Niepoprawna data: date_received (RRRR-MM-DD)");
    }
    const zwrot = (pola.refund ?? $("refundacja").value).trim().toLowerCase();
    if ((pola.payment_method ?? "nie dotyczy") !== "nie dotyczy" && ["", "nie dotyczy"].includes(zwrot)) {
      throw new Error("payment_method wymaga wypełnionego pola refund");
    }
    const wiersze = strona.wiersze();
    const nowe = new Map();
    for (const c of dane.categories || []) {
      if (!wiersze.some((r) => r.key === c.key)) throw new Error(`Nieznana kategoria: ${c.key}`);
      if (nowe.has(c.key)) throw new Error(`Kategoria podana dwa razy: ${c.key}`);
      nowe.set(c.key, { cel: c.description?.trim(), kwota: c.amount === undefined ? undefined : kwotaTekstem(c.amount, `${c.key}.amount`) });
    }

    const { booked_amount, refund, ...reszta } = pola;
    if (refund !== undefined) { $("refundacja").value = refund; strona.togglePaymentForm(); }
    for (const [nazwa, v] of Object.entries(reszta)) $(POLA[nazwa]).value = v;
    for (const row of wiersze) {
      const c = nowe.get(row.key);
      if (!c && !(dane.replace_categories && row.chk.checked)) continue;
      row.chk.checked = !!c;
      row.cel.disabled = row.kwota.disabled = row.aiBtn.disabled = !c;
      row.propozycje.hidden = true;
      if (!c) {
        row.cel.value = row.kwota.value = "";
        row.autoSet = false;
        row.manual = cat.list.some((it) => it.category === row.key);   // inaczej pozycje zaznaczyłyby go z powrotem
        continue;
      }
      if (c.cel !== undefined) row.cel.value = c.cel;
      if (c.kwota !== undefined) { row.kwota.value = c.kwota; row.manual = true; }
    }
    strona.recalcTotal();
    strona.renderItems();
    if (booked_amount !== undefined) $("zaksiegowano").value = booked_amount;
    strona.odswiezWidok();
    if (Object.keys(pola).some((n) => !PODSTAWOWE.includes(n))) $("wiecej").open = true;
    return formularz();
  }

  async function rozpoznaj() {
    const przed = cat.list;
    strona.setStatus("");
    await strona.recognizeItems();
    const message = $("status").textContent;
    // Udane rozpoznanie też bywa oznaczone jako „error” (ostrzeżenia), więc rozstrzyga nowa lista pozycji.
    if (cat.list === przed) {
      if ($("status").className.includes("error")) throw new Error(message);
      return { recognized: false, cancelled: true, message };
    }
    return {
      recognized: true,
      invoice_number: $("invoice-number").value.trim(),
      total_from_document: cat.docTotal,
      items: cat.list.map(({ name, amount, category }) => ({ name, amount, category })),
      unassigned: cat.list.filter((it) => !it.category).length,
      message,
    };
  }

  async function generuj() {
    const przed = state.resultBlob;
    strona.setStatus("");
    await strona.generate();
    // Nowy PDF = opis jest już w historii, nawet gdy coś zawiodło później.
    if (state.resultBlob === przed) throw new Error($("status").textContent || "Nie udało się wygenerować opisu.");
    return { file: state.resultName, message: $("status").textContent };
  }

  const wlasnaHistoria = () => strona.getJSON(`/api/history?limit=${HISTORIA_MAX}`);

  async function szukajHistorii({ query = "", limit = 20 }) {
    const q = query.trim().toLowerCase();
    const wpisy = (await wlasnaHistoria()).map((e) => ({
      id: e.id, date: e.at, invoice_number: e.invoice_number || "", recipient: e.unit || "", total: e.total,
      categories: (e.doc?.categories || []).map((c) => ({ key: c.key, label: etykieta(c.key), description: c.cel || "", amount: c.kwota || "" })),
    }));
    const pasuje = (e) => [e.invoice_number, e.recipient, ...e.categories.map((c) => c.description)].some((t) => t.toLowerCase().includes(q));
    return { results: wpisy.filter(pasuje).slice(0, limit) };
  }

  async function wczytaj({ id }) {
    const wpis = (await wlasnaHistoria()).find((e) => e.id === id);
    if (!wpis?.doc) throw new Error("Nie ma takiego wpisu w historii.");
    zajete();   // mogło się coś zacząć w trakcie pobierania
    strona.fillForm(wpis.doc);
    return formularz();
  }

  async function otworz({ view }) {
    const [przycisk, karta, okno] = WIDOKI[view];
    const inne = strona.otwarteOkno();
    if (inne && inne !== okno) throw new Error("Najpierw zamknij otwarte okno.");
    if (!$(okno).open) {
      const przed = $("status").textContent;
      $(przycisk).click();
      // Okno otwiera się po pobraniu danych i samo wraca na pierwszą kartę, więc kartę klikamy dopiero potem.
      const koniec = Date.now() + (strona.limitOkna ?? 10000);
      while (!$(okno).open) {
        const powod = $("status").textContent === przed ? "" : $("status").textContent;   // stary status nic nie wyjaśnia
        if (Date.now() > koniec) throw new Error(`Nie udało się otworzyć widoku. ${powod}`.trim());
        await new Promise((r) => setTimeout(r, 50));
      }
    }
    if (karta) $(karta).click();
    return { opened: view };
  }

  // tryb: "czytaj" działa zawsze, "zmien" tylko gdy nic innego nie trwa.
  const narzedzie = (tryb, name, description, inputSchema, annotations, fn) => ({
    name, description, inputSchema, annotations,
    async execute(input) {
      const dane = input ?? {};
      sprawdz(inputSchema, dane);
      if (tryb === "czytaj") return fn(dane);
      if (wToku) throw new Error("Trwa inna praca");
      zajete();
      wToku = true;
      try { return await fn(dane); } finally { wToku = false; }
    },
  });
  const odczyt = { readOnlyHint: true, untrustedContentHint: true };
  const zmiana = { readOnlyHint: false, untrustedContentHint: true };
  const wazne = { ...zmiana, consequentialHint: true };

  return [
    narzedzie("czytaj", "get_form",
      "Read the current invoice description form, including status text, available categories and what is still missing. Call it first and after the user changes something.",
      obiekt(), odczyt, formularz),
    narzedzie("zmien", "fill_form",
      "Use to enter or correct data in the form; omitted fields and categories stay unchanged (replace_categories: true unselects categories not listed). Returns the form as get_form does; nothing changes if any value is invalid.",
      obiekt({
        invoice_number: tekst(300), lp: tekst(12, "Position number in ZiHeR"), recipient: tekst(300, "Odbiorca"), notes: tekst(1000),
        refund: tekst(300, "Refundacja, 'Nie dotyczy' if none"), payment_method: tekst(300, "Only with a refund; see allowed_values"),
        date_received: tekst(10, "YYYY-MM-DD"), bank_book_position: tekst(300), booked_amount: kwota(), overstated_amount: kwota(),
        correction_form: tekst(300, "See allowed_values"), amount_1_5_percent: kwota("1.5% tax funds"),
        categories: { type: "array", maxItems: 20, items: obiekt({ key: tekst(10, "Key from all_categories"), description: tekst(300, "Purpose of the purchase"), amount: kwota("PLN") }, ["key"]) },
        replace_categories: { type: "boolean" },
      }), zmiana, wypelnij),
    narzedzie("zmien", "recognize_document",
      "Read items, categories and invoice number from the attached PDF or receipt photos with AI (the document may be sent to a cloud model). The user may have to answer a confirmation or a preview of the data in the page before it finishes.",
      obiekt(), zmiana, rozpoznaj),
    narzedzie("zmien", "generate_pdf",
      "Generate the description PDF from the form and save it in the user's history. Use only when the form is complete and the user wants the document.",
      obiekt(), wazne, generuj),
    narzedzie("zmien", "download_pdf",
      "Download the already generated PDF to the user's computer. Use after generate_pdf when the user wants the file.",
      obiekt(), zmiana, () => {
        if (!state.resultBlob) throw new Error("Nie ma jeszcze wygenerowanego PDF.");
        strona.download();
        return { file: state.resultName };
      }),
    narzedzie("czytaj", "search_history",
      "Search the user's own earlier descriptions by invoice number, description or recipient; an empty query lists the newest. Use to find a past document or how something was described before.",
      obiekt({ query: tekst(300), limit: { type: "integer", minimum: 1, maximum: 100, description: "Default 20" } }), odczyt, szukajHistorii),
    narzedzie("zmien", "load_from_history",
      "Replace the form with an earlier description (id from search_history). The attached file is not changed, so check document_file afterwards.",
      obiekt({ id: tekst(64) }, ["id"]), zmiana, wczytaj),
    narzedzie("czytaj", "search_invoices",
      "Find invoice numbers and file links in the user's imported invoice spreadsheet (at least 3 characters). Use to look up an exact invoice number or its file.",
      obiekt({ query: { type: "string", minLength: 3, maxLength: 300 } }, ["query"]), odczyt, async ({ query }) => ({
        results: (await strona.getJSON(`/api/invoices?q=${encodeURIComponent(query.trim())}`)).map(({ nr, link }) => ({ invoice_number: nr, link })),
      })),
    narzedzie("zmien", "clear_form",
      "Discard the whole form, attached files and the generated PDF to start a new document. Unsaved work is lost.",
      obiekt(), wazne, () => { strona.clearWorkspace(); return formularz(); }),
    narzedzie("zmien", "open_view",
      "Open a window of the app for the user to see and use; its contents are not returned. Use when the user has to do something there themselves.",
      obiekt({ view: { type: "string", enum: Object.keys(WIDOKI) } }, ["view"]), { readOnlyHint: false }, otworz),
  ];
}

// ---------------------------------------------------------------- przeglądarka
async function start() {
  // Formularz powstaje po pobraniu /api/meta; bez niego nie ma czego udostępniać.
  for (let i = 0; !(state.meta && document.querySelector(".cat-row")); i++) {
    if (i > 600) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  // Globalne z klasycznych skryptów: const nie trafia na window, więc po nazwie.
  const narzedzia = zrobNarzedzia({
    $, state, receipts, cat, fmt, parseAmount, getJSON, setStatus, recalcTotal, renderItems, odswiezWidok, togglePaymentForm,
    recognizeItems, generate, download, fillForm, clearWorkspace,
    wiersze: () => [...document.querySelectorAll(".cat-row")],
    otwarteOkno: () => document.querySelector("dialog[open]")?.id || "",
  });
  window.vatra = {
    narzedzia: narzedzia.map((n) => ({ nazwa: n.name, opis: n.description, parametry: n.inputSchema })),
    async wywolaj(nazwa, argumenty) {
      const n = narzedzia.find((x) => x.name === nazwa);
      if (!n) throw new Error(`Nie ma narzędzia: ${nazwa}`);
      return n.execute(argumenty);
    },
  };
  const mc = document.modelContext || navigator.modelContext;
  if (!mc?.registerTool) return;
  for (const n of narzedzia) {
    try { await mc.registerTool(n); } catch (e) { console.warn(`WebMCP: nie zarejestrowano ${n.name}:`, e.message); }
  }
}

if (typeof document !== "undefined") start();

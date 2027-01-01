import test from "node:test";
import assert from "node:assert/strict";
import { zrobNarzedzia } from "../narzedzia.mjs";

// Udawana strona: tylko to, czego używają narzędzia.
function strona(nadpisz = {}) {
  const pola = {};
  const $ = (id) => pola[id] ||= { value: "", textContent: "", className: "", open: false, click() {} };
  $("refundacja").value = "Nie dotyczy";
  $("forma_zwrotu").value = "nie dotyczy";
  $("total").textContent = "0,00 zł";
  const wiersze = ["ZYW", "MAT"].map((key) => ({ key, chk: { checked: false }, cel: { value: "", disabled: true }, kwota: { value: "", disabled: true }, aiBtn: { disabled: true }, propozycje: { hidden: true } }));
  const wywolania = [];
  const slad = (nazwa) => () => { wywolania.push(nazwa); };
  const s = {
    $, wywolania, pola,
    state: { busy: false, meta: { categories: [{ key: "ZYW", label: "Wyżywienie" }, { key: "MAT", label: "Materiały" }], forma_zwrotu: ["nie dotyczy", "przelew"], forma_korekty: ["nie dotyczy"] }, invoiceFile: null, resultBlob: null, resultName: "", ziher: null },
    receipts: { busy: false, items: [] },
    cat: { list: [], docTotal: null },
    wiersze: () => wiersze,
    fmt: (n) => n.toFixed(2).replace(".", ","),
    parseAmount: (t) => { const c = String(t).replace(/\s/g, "").replace(",", "."); return /^-?\d+(\.\d+)?$/.test(c) ? Number(c) : null; },
    setStatus: (t, cls = "") => { $("status").textContent = t; $("status").className = "status " + cls; },
    recalcTotal: slad("recalcTotal"), renderItems: slad("renderItems"), odswiezWidok: slad("odswiezWidok"), togglePaymentForm: slad("togglePaymentForm"),
    fillForm: slad("fillForm"), clearWorkspace: slad("clearWorkspace"), download: slad("download"),
    otwarteOkno: () => "",
    ...nadpisz,
  };
  const narzedzia = zrobNarzedzia(s);
  s.wywolaj = (nazwa, dane) => narzedzia.find((n) => n.name === nazwa).execute(dane);
  s.narzedzia = narzedzia;
  return s;
}

const stan = (s) => JSON.stringify([s.wiersze(), Object.entries(s.pola).map(([id, p]) => [id, p.value])]);

test("lista narzędzi jest dokładnie taka, ze ścisłymi schematami", () => {
  const { narzedzia } = strona();
  assert.deepEqual(narzedzia.map((n) => n.name), ["get_form", "fill_form", "recognize_document", "generate_pdf", "download_pdf",
    "search_history", "load_from_history", "search_invoices", "clear_form", "open_view"]);
  const sprawdzObiekt = (s) => {
    if (s.type === "object") { assert.equal(s.additionalProperties, false); Object.values(s.properties).forEach(sprawdzObiekt); }
    if (s.items) sprawdzObiekt(s.items);
  };
  for (const n of narzedzia) {
    assert.equal(n.inputSchema.type, "object");
    sprawdzObiekt(JSON.parse(JSON.stringify(n.inputSchema)));
    assert.ok(n.description.length > 20);
  }
  assert.deepEqual(narzedzia.filter((n) => n.annotations.consequentialHint).map((n) => n.name), ["generate_pdf", "clear_form"]);
  assert.deepEqual(narzedzia.filter((n) => n.annotations.readOnlyHint).map((n) => n.name), ["get_form", "search_history", "search_invoices"]);
});

test("fill_form wpisuje, przejmuje wiersz i przelicza", async () => {
  const s = strona();
  const r = await s.wywolaj("fill_form", { invoice_number: " FV/1 ", recipient: "X DH", refund: "tak", payment_method: "przelew", booked_amount: 5, categories: [{ key: "ZYW", description: "biwak", amount: "12,5" }] });
  const [zyw, mat] = s.wiersze();
  assert.equal(zyw.chk.checked, true);
  assert.equal(zyw.manual, true);
  assert.equal(zyw.kwota.disabled, false);
  assert.equal(mat.chk.checked, false);
  assert.deepEqual(r.categories, [{ key: "ZYW", label: "Wyżywienie", description: "biwak", amount: "12,50" }]);
  assert.equal(r.invoice_number, "FV/1");
  assert.equal(r.more_fields.booked_amount, "5,00");
  assert.deepEqual(r.missing, { required: [], recommended: [] });
  assert.deepEqual(s.wywolania, ["togglePaymentForm", "recalcTotal", "renderItems", "odswiezWidok"]);
});

test("sam opis nie odłącza kwoty od pozycji; replace_categories odznacza resztę", async () => {
  const s = strona();
  await s.wywolaj("fill_form", { categories: [{ key: "ZYW", description: "a" }] });
  assert.equal(s.wiersze()[0].manual, undefined);
  s.cat.list = [{ category: "ZYW" }];
  await s.wywolaj("fill_form", { categories: [{ key: "MAT", amount: 1 }], replace_categories: true });
  const [zyw, mat] = s.wiersze();
  assert.deepEqual([zyw.chk.checked, zyw.manual, mat.chk.checked], [false, true, true]);
});

test("fill_form z błędem nie zmienia niczego", async () => {
  const s = strona();
  await s.wywolaj("fill_form", { invoice_number: "stary", categories: [{ key: "ZYW", amount: 1 }] });
  const przed = stan(s);
  const zle = [
    { categories: [{ key: "XXX" }] }, { categories: [{ key: "ZYW", amount: "dużo" }] }, { categories: [{ key: "ZYW", amount: NaN }] },
    { categories: [{ key: "ZYW" }, { key: "ZYW" }] }, { categories: [{ key: "MAT", extra: 1 }] }, { lp: "1".repeat(13) },
    { notes: "a".repeat(1001) }, { refund: "tak", payment_method: "czek" }, { payment_method: "przelew" }, { correction_form: "x" },
    { date_received: "2026-02-30" }, { date_received: "jutro" }, { booked_amount: "abc" }, { api_key: "x" }, { recipient: 5 },
  ];
  for (const dane of zle) {
    await assert.rejects(s.wywolaj("fill_form", { invoice_number: "nowy", ...dane }), undefined, JSON.stringify(dane));
    assert.equal(stan(s), przed, JSON.stringify(dane));
  }
});

test("zajęta strona: zmiany odrzucone, odczyt działa", async () => {
  const s = strona();
  s.state.busy = true;
  for (const [n, d] of [["fill_form", {}], ["clear_form"], ["generate_pdf"], ["open_view", { view: "history" }]]) {
    await assert.rejects(s.wywolaj(n, d), /Trwa inna praca/);
  }
  assert.ok(await s.wywolaj("get_form"));
  s.state.busy = false;
  s.receipts.busy = true;
  await assert.rejects(s.wywolaj("clear_form"), /Trwa inna praca/);
  assert.deepEqual(s.wywolania, []);
});

test("dwa narzędzia naraz się nie wykonają", async () => {
  let pusc;
  const s = strona({ generate: () => new Promise((r) => { pusc = r; }) });
  const pierwsze = s.wywolaj("generate_pdf").catch((e) => e.message);
  await assert.rejects(s.wywolaj("clear_form"), /Trwa inna praca/);
  pusc();
  assert.match(await pierwsze, /Nie udało się/);
  await s.wywolaj("clear_form");
});

test("generate_pdf: błąd ze statusu, sukces po nowym pliku", async () => {
  const s = strona({ generate: async () => s.setStatus("Podaj dane odbiorcy.", "error") });
  await assert.rejects(s.wywolaj("generate_pdf"), /Podaj dane odbiorcy/);
  await assert.rejects(s.wywolaj("download_pdf"), /Nie ma jeszcze/);
  const ok = strona({ generate: async () => { Object.assign(ok.state, { resultBlob: {}, resultName: "a.pdf" }); ok.setStatus("błąd po zapisie", "error"); } });
  assert.equal((await ok.wywolaj("generate_pdf")).file, "a.pdf");
  assert.deepEqual(await ok.wywolaj("download_pdf"), { file: "a.pdf" });
});

test("recognize_document: sukces mimo klasy error, błąd i rezygnacja", async () => {
  const udane = strona({ recognizeItems: async () => { udane.cat.list = [{ name: "chleb", amount: "3,00", category: null, el: {} }]; udane.setStatus("do sprawdzenia: 1", "error"); } });
  const r = await udane.wywolaj("recognize_document");
  assert.deepEqual([r.recognized, r.unassigned, r.items], [true, 1, [{ name: "chleb", amount: "3,00", category: null }]]);
  const zle = strona({ recognizeItems: async () => zle.setStatus("Dodaj zdjęcia", "error") });
  await assert.rejects(zle.wywolaj("recognize_document"), /Dodaj zdjęcia/);
  const rezygnacja = strona({ recognizeItems: async () => {} });
  rezygnacja.setStatus("stary błąd", "error");
  assert.equal((await rezygnacja.wywolaj("recognize_document")).cancelled, true);
});

test("identyfikatory z ZiHeR nie wychodzą", async () => {
  const wpis = { id: "a1", at: "2026-01-01 10:00:00", invoice_number: "FV/9", unit: "X DH", total: 5, doc: { ziher_ksiazka: "TAJNA-K", ziher_wpis: "TAJNY-W", categories: [{ key: "ZYW", cel: "chleb na biwak", kwota: "5,00" }] } };
  const s = strona({ getJSON: async (url) => { assert.equal(url, "/api/history?limit=500"); return [wpis]; } });
  s.state.ziher = { ksiazka: "TAJNA-K", wpis: "TAJNY-W" };
  const historia = await s.wywolaj("search_history", { query: "BIWAK" });
  assert.equal(historia.results.length, 1);
  assert.equal((await s.wywolaj("search_history", { query: "brak" })).results.length, 0);
  const wyniki = JSON.stringify([historia, await s.wywolaj("get_form"), await s.wywolaj("load_from_history", { id: "a1" })]);
  assert.doesNotMatch(wyniki, /TAJN/);
  assert.deepEqual(s.wywolania, ["fillForm"]);
  await assert.rejects(s.wywolaj("load_from_history", { id: "zz" }), /Nie ma takiego/);
});

test("open_view: czeka na okno, potem klika kartę", async () => {
  const klikniecia = [];
  const s = strona();
  s.$("btn-settings").click = () => { klikniecia.push("przycisk"); setTimeout(() => { s.$("settings").open = true; }, 60); };
  s.$("btn-modele").click = () => klikniecia.push(`karta po otwarciu: ${s.$("settings").open}`);
  assert.deepEqual(await s.wywolaj("open_view", { view: "models" }), { opened: "models" });
  assert.deepEqual(klikniecia, ["przycisk", "karta po otwarciu: true"]);
  await assert.rejects(s.wywolaj("open_view", { view: "admin" }), /Niedozwolona/);
  const inne = strona({ otwarteOkno: () => "admin" });
  await assert.rejects(inne.wywolaj("open_view", { view: "history" }), /zamknij/);
  const martwe = strona({ limitOkna: 10 });
  await assert.rejects(martwe.wywolaj("open_view", { view: "history" }), /Nie udało się otworzyć/);
});

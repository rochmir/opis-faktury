"use strict";
// Praca na dokumentach w przeglądarce: core (WASM w wątku roboczym), OCR (tesseract.js),
// tekst PDF (pdf.js), strona opisu (Typst, WASM) i łączenie PDF (pdf-lib).
// Biblioteki leżą w /static/vendor (web/vendor.sh) i ładują się dopiero przy pierwszym użyciu.

const VENDOR = "/static/vendor";
const MAX_INVOICE_BYTES = 25 * 1024 * 1024;
const MAX_TEXT_CHARS = 100000;     // tyle tekstu przyjmuje serwer
const MAX_ITEMS = 300;
const MIN_PDF_TEXT_CHARS = 20;     // mniej = skan bez warstwy tekstu
const MAX_SCAN_PAGES = 10;         // jak na serwerze
const OCR_PAD = 30;                // biała ramka: Tesseract gubi znaki przy krawędzi
const A4_PT = [595.28, 841.89];
const A4_PX = [2480, 3508];

// Zapamiętaj obietnicę; po błędzie (np. zerwane pobieranie) następne wywołanie próbuje od nowa.
function once(load) {
  let promise = null;
  return () => promise || (promise = load().catch((e) => { promise = null; throw e; }));
}

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = src;
    s.onload = resolve;
    s.onerror = () => { s.remove(); reject(new Error(`Nie udało się wczytać ${src}.`)); };
    document.head.append(s);
  });
}

async function fetchStatic(url) {
  const resp = await fetch(url);
  if (!resp.ok) throw new Error(`Nie udało się pobrać ${url} (${resp.status}).`);
  return resp;
}

// ---------------------------------------------------------------- core (WASM)
let coreWorker = null;
let coreSeq = 0;
const coreCalls = new Map();

function startCore() {
  const w = new Worker("/static/core-worker.js", { type: "module" });
  w.onmessage = ({ data }) => {
    const call = coreCalls.get(data.id);
    if (!call) return;
    coreCalls.delete(data.id);
    if (data.error === undefined) call.resolve(data.ok);
    else call.reject(new Error(data.error));
  };
  w.onerror = () => {
    for (const call of coreCalls.values()) call.reject(new Error("Nie udało się uruchomić modułu przetwarzania (WASM)."));
    coreCalls.clear();
    w.terminate();
    coreWorker = null;
  };
  return w;
}

function core(fn, ...args) {
  coreWorker = coreWorker || startCore();
  return new Promise((resolve, reject) => {
    const id = ++coreSeq;
    coreCalls.set(id, { resolve, reject });
    coreWorker.postMessage({ id, fn, args });
  });
}

const processReceipt = async (blob, corners, scale) =>
  core("process_receipt", new Uint8Array(await blob.arrayBuffer()), corners, scale);

// ---------------------------------------------------------------- OCR paragonu
const ocrWorker = once(async () => {
  await loadScript(`${VENDOR}/tesseract/tesseract.min.js`);
  const worker = await Tesseract.createWorker(["pol", "eng"], 1, {   // 1 = tylko LSTM
    workerPath: `${VENDOR}/tesseract/worker.min.js`,
    corePath: `${VENDOR}/tesseract/core`,
    langPath: `${VENDOR}/tessdata`,
    workerBlobURL: false,
  });
  // Paragon to jedna wąska kolumna tekstu o różnych wielkościach (jak w ocr.py).
  await worker.setParameters({ tessedit_pageseg_mode: "4" });
  return worker;
});

const ocrCache = new WeakMap();    // Blob → { key: narożniki, text }

async function ocrPhoto({ blob, corners }) {
  const key = JSON.stringify(corners);
  const hit = ocrCache.get(blob);
  if (hit && hit.key === key) return hit.text;
  const scan = await processReceipt(blob, corners, 1);
  const bitmap = await createImageBitmap(new Blob([scan.png], { type: "image/png" }));
  const canvas = document.createElement("canvas");
  canvas.width = bitmap.width + 2 * OCR_PAD;
  canvas.height = bitmap.height + 2 * OCR_PAD;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(bitmap, OCR_PAD, OCR_PAD);
  bitmap.close();
  const { data } = await (await ocrWorker()).recognize(canvas);
  canvas.width = canvas.height = 0;
  const text = data.text.split("\n").map((l) => l.trim()).filter(Boolean).join("\n");
  ocrCache.set(blob, { key, text });
  return text;
}

// Teksty zdjęć → tekst do parsera i (ze znacznikami zdjęć, jak dotąd) tekst dla serwera.
async function mergeTexts(texts) {
  const merged = await core("merge_photos", texts);
  return {
    plain: merged.filter(Boolean).join("\n"),
    marked: merged.map((t, i) => `<!-- zdjęcie ${i + 1} -->\n${t}`).join("\n\n"),
  };
}

// Tekst z ostatniego OCR tych samych zdjęć ("" gdy nie było rozpoznawania) — bez uruchamiania OCR.
async function cachedReceiptText(photos) {
  const texts = photos.map(({ blob, corners }) => {
    const hit = ocrCache.get(blob);
    return hit && hit.key === JSON.stringify(corners) ? hit.text : null;
  });
  return texts.includes(null) ? "" : (await mergeTexts(texts)).marked;
}

async function categorizeRequest(source, text, serverText = text) {
  const parsed = await core("parse_items", text.slice(0, MAX_TEXT_CHARS));
  return {
    source,
    text: serverText.slice(0, MAX_TEXT_CHARS),
    items: parsed.items.slice(0, MAX_ITEMS),
    items_total: parsed.total ?? null,
  };
}

// Zdjęcia → { source, text: dla parsera, md: dla AI, number: numer paragonu z OCR }.
async function readReceipts(photos, progress) {
  const texts = [];
  for (let i = 0; i < photos.length; i++) {
    progress(`Odczytuję tekst ze zdjęcia ${i + 1} z ${photos.length}…`);
    texts.push(await ocrPhoto(photos[i]));
  }
  const { number } = await core("find_receipt_number", texts[0]);
  const { plain, marked } = await mergeTexts(texts);
  return { source: "receipt_ocr", text: plain, md: marked, number: number || "" };
}

// ---------------------------------------------------------------- PDF faktury: tekst
const pdfjsLib = once(async () => {
  const pdfjs = await import(`${VENDOR}/pdfjs/pdf.min.mjs`);
  pdfjs.GlobalWorkerOptions.workerSrc = `${VENDOR}/pdfjs/pdf.worker.min.mjs`;
  return pdfjs;
});

const LOCKED_PDF = "PDF faktury jest zabezpieczony hasłem. Zapisz go bez hasła i wgraj ponownie.";

async function invoiceBytes(file) {
  if (file.size > MAX_INVOICE_BYTES) throw new Error("Plik faktury jest za duży (limit 25 MB).");
  const bytes = new Uint8Array(await file.arrayBuffer());
  const head = new TextDecoder("latin1").decode(bytes.subarray(0, 1024)).trimStart();
  if (!head.startsWith("%PDF-")) throw new Error("Przesłany plik nie jest PDF-em.");
  return bytes;
}

// Fragmenty tekstu strony → linie od góry, w linii od lewej.
function pageText(items) {
  const lines = [];
  for (const it of items) {
    if (!it.str || !it.str.trim()) continue;
    const x = it.transform[4], y = it.transform[5], h = it.height || 10;
    let line = lines.find((l) => Math.abs(l.y - y) < h * 0.5);
    if (!line) lines.push((line = { y, parts: [] }));
    line.parts.push({ x, end: x + it.width, h, str: it.str });
  }
  lines.sort((a, b) => b.y - a.y);
  return lines.map((line) => {
    let out = "", end = null;
    for (const p of line.parts.sort((a, b) => a.x - b.x)) {
      if (end !== null && p.x - end > p.h * 0.15 && !/\s$/.test(out) && !/^\s/.test(p.str)) out += " ";
      out += p.str;
      end = p.end;
    }
    return out.trim();
  }).join("\n");
}

const textCache = new WeakMap();   // File → Promise<{ text, md }>; md (z tabelami) idzie do AI

async function otworzPdf(file) {
  const bytes = await invoiceBytes(file);
  const pdfjs = await pdfjsLib();
  return pdfjs.getDocument({
    data: bytes,
    cMapUrl: `${VENDOR}/pdfjs/cmaps/`,
    cMapPacked: true,
    standardFontDataUrl: `${VENDOR}/pdfjs/standard_fonts/`,
    wasmUrl: `${VENDOR}/pdfjs/wasm/`,
    isEvalSupported: false,
  });
}

async function extractText(file) {
  const task = await otworzPdf(file);
  try {
    const doc = await task.promise;
    const { pdfMd } = await import("/static/pdfmd.mjs");
    const pages = [], strony = [];
    for (let n = 1; n <= doc.numPages; n++) {
      const { items } = await (await doc.getPage(n)).getTextContent();
      pages.push(pageText(items));
      strony.push({ items: items.filter((i) => i.str).map((i) => ({ str: i.str, x: i.transform[4], y: i.transform[5], w: i.width })) });
    }
    return { text: pages.join("\n\n").trim(), md: pdfMd(strony), strony };
  } catch (e) {
    throw new Error(e.name === "PasswordException" ? LOCKED_PDF : `Nie udało się odczytać tekstu z PDF: ${e.message}`);
  } finally {
    await task.destroy();
  }
}

function pdfContent(file) {
  if (!textCache.has(file)) {
    textCache.set(file, extractText(file).catch((e) => { textCache.delete(file); throw e; }));
  }
  return textCache.get(file);
}
const invoiceText = async (file) => (await pdfContent(file)).text;

function toBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result.slice(reader.result.indexOf(",") + 1));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

// Strony skanu jako obrazy: `uzyj(canvas)` dla każdej po kolei.
async function stronySkanu(file, bok, uzyj) {
  const task = await otworzPdf(file);
  try {
    const doc = await task.promise;
    if (doc.numPages > MAX_SCAN_PAGES) throw new Error(`Skan ma za dużo stron (${doc.numPages}, maks. ${MAX_SCAN_PAGES}). Podziel plik.`);
    const wynik = [];
    for (let n = 1; n <= doc.numPages; n++) {
      const page = await doc.getPage(n);
      const { width, height } = page.getViewport({ scale: 1 });
      const viewport = page.getViewport({ scale: bok / Math.max(width, height) });
      const canvas = document.createElement("canvas");
      canvas.width = Math.round(viewport.width);
      canvas.height = Math.round(viewport.height);
      await page.render({ canvas, viewport }).promise;
      wynik.push(await uzyj(canvas));
      canvas.width = canvas.height = 0;
    }
    return wynik;
  } finally {
    await task.destroy();
  }
}
const obrazySkanu = (file) => stronySkanu(file, 1568, async (c) => c.toDataURL("image/jpeg", 0.85).split(",")[1]);
const tekstSkanu = async (file) => (await stronySkanu(file, A4_PX[1], async (c) => (await (await ocrWorker()).recognize(c)).data.text)).join("\n\n").trim();

// PDF faktury → jak readReceipts; skan bez warstwy tekstu → { skan: plik }.
async function readInvoice(file) {
  const { text, md } = await pdfContent(file);
  if (text.replace(/\s/g, "").length >= MIN_PDF_TEXT_CHARS) {
    return { source: "pdf_text", text, md, number: "" };
  }
  return { source: "pdf_text", text: "", md: "", number: "", skan: file };
}

// ---------------------------------------------------------------- wynikowy PDF
const pdfLib = once(async () => {
  await loadScript(`${VENDOR}/pdf-lib/pdf-lib.min.js`);
  return PDFLib;
});

// Otwórz fakturę (także zaszyfrowaną pustym hasłem — częste w programach księgowych).
async function openInvoice(file) {
  const bytes = await invoiceBytes(file);
  const { PDFDocument } = await pdfLib();
  try {
    const doc = await PDFDocument.load(bytes, { password: "", updateMetadata: false });
    doc.getPageCount();   // wymusza odczyt struktury
    return doc;
  } catch (e) {
    throw new Error(/password|encrypt/i.test(e.message) ? LOCKED_PDF : `Nie udało się odczytać PDF faktury: ${e.message}`);
  }
}

// Zdjęcia paragonu → dokument z jedną stroną A4 „ze skanera”.
async function receiptPage(photos) {
  const sizes = [];
  for (const p of photos) {
    const natural = await processReceipt(p.blob, p.corners, 1);
    sizes.push([natural.width, natural.height]);
  }
  const boxes = await core("layout_receipts", sizes, photos.map((p) => p.scale));
  const { PDFDocument } = await pdfLib();
  const doc = await PDFDocument.create();
  const page = doc.addPage(A4_PT);
  const kx = A4_PT[0] / A4_PX[0], ky = A4_PT[1] / A4_PX[1];
  for (let i = 0; i < photos.length; i++) {
    const b = boxes[i];
    // Binaryzacja od razu w rozmiarze docelowym (nie skalujemy gotowej bitmapy czarno-białej).
    const scan = await processReceipt(photos[i].blob, photos[i].corners, b.w / sizes[i][0]);
    page.drawImage(await doc.embedPng(scan.png), {
      x: b.x * kx, y: A4_PT[1] - (b.y + b.h) * ky, width: b.w * kx, height: b.h * ky,
    });
  }
  return doc;
}

const typst = once(async () => {
  const mod = await import(`${VENDOR}/typst/typst_ts_web_compiler.mjs`);
  await mod.default({ module_or_path: `${VENDOR}/typst/typst_ts_web_compiler_bg.wasm` });
  const builder = new mod.TypstCompilerBuilder();
  for (const name of ["lmsans10-regular.otf", "lmsans10-bold.otf"]) {
    await builder.add_raw_font(new Uint8Array(await (await fetchStatic(`${VENDOR}/fonts/${name}`)).arrayBuffer()));
  }
  const compiler = await builder.build();
  compiler.add_source("/main.typ", await (await fetchStatic("/static/template/main.typ")).text());
  return compiler;
});

// `context` z POST /api/documents → bajty PDF strony opisu. Dane tylko jako JSON w sys.inputs.
async function renderDescription(context) {
  const compiler = await typst();
  const out = compiler.compile("/main.typ", [["data", JSON.stringify(context)]], "pdf", 1);
  const pdf = out instanceof Uint8Array ? out : out && out.result;
  if (!pdf) {
    console.error("typst", out && out.diagnostics);
    throw new Error("Błąd kompilacji strony opisu (Typst).");
  }
  return pdf;
}

// Kolejność: paragon, faktura, opis.
// Całość wychodzi w szarości; czerwona jest tylko l.p. z ZiHeR na pierwszej stronie.
async function mergePdf(receipt, invoice, description, lp = "") {
  const lib = await pdfLib();
  const { PDFDocument } = lib;
  const out = await PDFDocument.create();
  for (const src of [receipt, invoice, await PDFDocument.load(description)]) {
    if (!src) continue;
    // Dokument utworzony w pamięci trzeba najpierw zapisać, żeby dało się kopiować jego strony.
    const doc = src === receipt ? await PDFDocument.load(await src.save()) : src;
    for (const page of await out.copyPages(doc, doc.getPageIndices())) out.addPage(page);
  }
  const { pieczetuj } = await import("/static/pieczec.mjs");
  await pieczetuj(lib, out, { lp, szary: true });
  return new Blob([await out.save()], { type: "application/pdf" });
}

// Jak output_filename w service.py.
function outputFilename(invoiceNumber) {
  const nr = (invoiceNumber || "").trim();
  if (!nr) return "Gotowy_Opis_Faktury-opisana.pdf";
  const safe = nr.replace(/[\\/:*?"<>|\x00-\x1f]/g, "-").replace(/^[ .-]+|[ .-]+$/g, "") || "faktura";
  return `${safe.slice(0, 120)}-opisany.pdf`;
}

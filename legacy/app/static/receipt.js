"use strict";
// Zdjęcia paragonu: dodawanie (galeria / aparat), edytor narożników z podglądem skanu,
// kolejność i układ strony A4 z ręczną zmianą rozmiaru zdjęć.
// Korzysta z $, api, setStatus, showPdf i state z app.js.
// Dla app.js udostępnia: addReceiptFiles, appendReceipts, clearReceipts, isImageFile, layoutReceipts.

const RECEIPT_MAX = 10;          // limit zdjęć (serwer ma ten sam)
const RECEIPT_MAX_SIDE = 4000;   // dłuższy bok wysyłanego JPEG-a
const RECEIPT_QUALITY = 0.92;
const RECEIPT_INSET = 0.08;      // domyślna ramka: 8% od każdej krawędzi
const THUMB_SIDE = 240;
const PREVIEW_DELAY = 400;       // ms po puszczeniu narożnika, zanim zapytamy o podgląd

// Strona A4 przy 300 DPI — te same liczby i wzór układu co na serwerze (receipt.py).
const PAGE_W = 2480, PAGE_H = 3508;
const PAGE_MARGIN = 118;         // 10 mm
const PAGE_GAP = 59;             // 5 mm między zdjęciami
const MIN_SCALE = 0.05;
const MAX_SCALE = 20;   // jak receipt.MAX_SCALE na serwerze
const PX_MM = 25.4 / 300;

const receipts = {
  items: [],       // { id, ver, blob (JPEG), width, height, corners: [[x,y]×4] 0..1, thumb: canvas,
                   //   scale: null | (0..MAX_SCALE], scan: { key, url, nw, nh } | null,
                   //   pending: { key, ctl } | null, failed: { key, msg } | null }
  seq: 0,
  busy: false,     // trwa dodawanie lub edycja
};

const RED = getComputedStyle(document.documentElement).getPropertyValue("--red").trim() || "#D4213D";
const coarsePointer = () => window.matchMedia("(pointer: coarse)").matches;

function photosWord(n) {
  if (n === 1) return "zdjęcie";
  const d = n % 10, t = n % 100;
  return d >= 2 && d <= 4 && (t < 12 || t > 14) ? "zdjęcia" : "zdjęć";
}

function isImageFile(file) {
  return /^image\//.test(file.type) || /\.(jpe?g|png|webp|gif|bmp|heic|heif|avif)$/i.test(file.name);
}

function defaultCorners() {
  const a = RECEIPT_INSET, b = 1 - a;
  return [[a, a], [b, a], [b, b], [a, b]];
}

// Kolejność TL, TR, BR, BL: sortowanie po kącie względem środka czworokąta.
function sortCorners(c) {
  const cx = c.reduce((s, p) => s + p[0], 0) / 4;
  const cy = c.reduce((s, p) => s + p[1], 0) / 4;
  const ang = (p) => Math.atan2(p[1] - cy, p[0] - cx);
  return [...c].sort((p, q) => ang(p) - ang(q));
}

// Pole czworokąta (wzór Gaussa) we współrzędnych 0..1.
function quadArea(c) {
  let s = 0;
  for (let i = 0; i < 4; i++) {
    const [x1, y1] = c[i], [x2, y2] = c[(i + 1) % 4];
    s += x1 * y2 - x2 * y1;
  }
  return Math.abs(s) / 2;
}

// Czworokąt wypukły (po sortCorners) — serwer odrzuca wklęsły.
function isConvex(c) {
  for (let i = 0; i < 4; i++) {
    const [a, b, d] = [c[i], c[(i + 1) % 4], c[(i + 2) % 4]];
    if ((b[0] - a[0]) * (d[1] - b[1]) - (b[1] - a[1]) * (d[0] - b[0]) <= 0) return false;
  }
  return true;
}

// Narożniki w postaci wysyłanej na serwer + komunikat, jeśli zaznaczenie jest niepoprawne.
function checkCorners(raw) {
  const corners = sortCorners(raw).map(([x, y]) => [+x.toFixed(5), +y.toFixed(5)]);
  if (quadArea(corners) < 0.02) return { corners, error: "Zaznaczony obszar jest za mały — rozciągnij narożniki na cały paragon." };
  if (!isConvex(corners)) return { corners, error: "Narożniki tworzą wklęsły kształt — ustaw je w czterech rogach paragonu." };
  return { corners, error: "" };
}

const mm = (px) => Math.round(px * PX_MM);

// ---------------------------------------------------------------- obrazy
const srcSize = (src) => [src.naturalWidth || src.width, src.naturalHeight || src.height];

function newCanvas(w, h) {
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  return c;
}

// Zwolnij pamięć bitmapy / płótna (duże zdjęcia na telefonie szybko ją zjadają).
function freeSource(src) {
  if (!src) return;
  if (typeof src.close === "function") src.close();
  else if (src instanceof HTMLCanvasElement) { src.width = 0; src.height = 0; }
}

// Dekodowanie z uwzględnieniem orientacji EXIF; <img> jako zapas dla starszych przeglądarek.
async function decodeImage(blob) {
  if (typeof createImageBitmap === "function") {
    try { return await createImageBitmap(blob, { imageOrientation: "from-image" }); } catch (e) { /* spróbuj <img> */ }
  }
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    return img;
  } finally {
    URL.revokeObjectURL(url);
  }
}

function scaledCanvas(src, maxSide, white = false) {
  const [w, h] = srcSize(src);
  const k = Math.min(1, maxSide / Math.max(w, h));
  const c = newCanvas(Math.max(1, Math.round(w * k)), Math.max(1, Math.round(h * k)));
  const ctx = c.getContext("2d");
  if (white) { ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, c.width, c.height); }  // przezroczystość PNG → biel
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(src, 0, 0, c.width, c.height);
  return c;
}

function toJpeg(canvas) {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error("Nie udało się zapisać zdjęcia jako JPEG.")),
      "image/jpeg", RECEIPT_QUALITY);
  });
}

// Plik → JPEG (dłuższy bok ≤ 4000 px). Zwraca element listy i płótno dla edytora.
async function prepareReceipt(file) {
  let src;
  try {
    src = await decodeImage(file);
  } catch (e) {
    const heic = /\.(heic|heif)$/i.test(file.name) || /hei[cf]/i.test(file.type);
    throw new Error(`Nie udało się odczytać zdjęcia „${file.name}”.` +
      (heic ? " Ta przeglądarka nie obsługuje formatu HEIC — zapisz zdjęcie jako JPEG." : ""));
  }
  const canvas = scaledCanvas(src, RECEIPT_MAX_SIDE, true);
  freeSource(src);
  const blob = await toJpeg(canvas);
  const item = {
    id: ++receipts.seq, ver: 0, blob, width: canvas.width, height: canvas.height,
    corners: defaultCorners(), thumb: scaledCanvas(canvas, THUMB_SIDE),
    scale: null, scan: null, pending: null, failed: null,
  };
  return { item, canvas };
}

// Wyprostowany, czarno-biały skan jednego zdjęcia (PNG) + rozmiar naturalny przy 300 DPI.
async function fetchPreview(blob, corners, signal) {
  const form = new FormData();
  form.append("receipt", blob, "paragon.jpg");
  form.append("corners", JSON.stringify(corners));
  const resp = await api("/api/receipt/preview", { method: "POST", body: form, signal });
  const nw = parseFloat(resp.headers.get("X-Natural-Width"));
  const nh = parseFloat(resp.headers.get("X-Natural-Height"));
  const png = await resp.blob();
  if (!(nw > 0 && nh > 0)) throw new Error("Serwer nie podał rozmiaru skanu.");
  return { url: URL.createObjectURL(png), nw, nh };
}

// ---------------------------------------------------------------- lista miniatur
function drawThumb(canvas, item) {
  const t = item.thumb;
  canvas.width = t.width;
  canvas.height = t.height;
  const ctx = canvas.getContext("2d");
  ctx.drawImage(t, 0, 0);
  const pts = item.corners.map(([x, y]) => [x * t.width, y * t.height]);
  ctx.beginPath();
  ctx.rect(0, 0, t.width, t.height);
  pts.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
  ctx.closePath();
  ctx.fillStyle = "rgba(0,0,0,.45)";
  ctx.fill("evenodd");
  ctx.beginPath();
  pts.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
  ctx.closePath();
  ctx.lineWidth = Math.max(2, Math.max(t.width, t.height) / 80);
  ctx.strokeStyle = RED;
  ctx.stroke();
}

function toolButton(text, title, onClick, disabled = false) {
  const b = document.createElement("button");
  b.type = "button";
  b.textContent = text;
  b.title = title;
  b.setAttribute("aria-label", title);
  b.disabled = disabled;
  b.addEventListener("click", onClick);
  return b;
}

function renderReceipts() {
  const items = receipts.items;
  const n = items.length;
  const box = $("receipt-list");
  box.hidden = n === 0;
  box.replaceChildren(...items.map((item, i) => {
    const el = document.createElement("div");
    el.className = "receipt-item";
    const canvas = document.createElement("canvas");
    canvas.title = "Edytuj narożniki";
    drawThumb(canvas, item);
    canvas.addEventListener("click", () => editReceipt(item.id));
    const num = document.createElement("span");
    num.className = "badge receipt-num";
    num.textContent = String(i + 1);
    const tools = document.createElement("div");
    tools.className = "receipt-tools";
    tools.append(
      toolButton("←", "Przesuń w lewo", () => moveReceipt(item.id, -1), i === 0),
      toolButton("→", "Przesuń w prawo", () => moveReceipt(item.id, 1), i === n - 1),
      toolButton("✎", "Edytuj narożniki", () => editReceipt(item.id)),
      toolButton("✕", "Usuń zdjęcie", () => removeReceipt(item.id)),
    );
    tools.lastChild.classList.add("danger");
    el.append(canvas, num, tools);
    return el;
  }));
  $("receipt-label").textContent = n
    ? `${n} ${photosWord(n)} paragonu` + (n >= RECEIPT_MAX ? ` (limit ${RECEIPT_MAX})` : "")
    : "Brak zdjęć paragonu";
  const full = n >= RECEIPT_MAX || receipts.busy;
  $("btn-receipt-pick").disabled = full;
  $("btn-receipt-camera").disabled = full;
}

const findReceipt = (id) => receipts.items.findIndex((it) => it.id === id);

function moveReceipt(id, delta) {
  const i = findReceipt(id), j = i + delta;
  if (i < 0 || j < 0 || j >= receipts.items.length || receipts.busy) return;
  const items = receipts.items;
  [items[i], items[j]] = [items[j], items[i]];
  renderReceipts();
  updateLayout();
}

function removeReceipt(id) {
  const i = findReceipt(id);
  if (i < 0 || receipts.busy) return;
  dropScan(receipts.items[i]);
  receipts.items.splice(i, 1);
  hideBuyerCheck();   // monit dotyczył poprzedniego zestawu zdjęć
  renderReceipts();
  setStatus(`Usunięto zdjęcie ${i + 1} paragonu.`);
  updateLayout();
}

async function editReceipt(id) {
  const i = findReceipt(id);
  if (i < 0 || receipts.busy) return;
  receipts.busy = true;
  renderReceipts();
  try {
    if (await openEditor(receipts.items[i], null, `zdjęcie ${i + 1}`)) updateLayout(true);
  } catch (e) {
    setStatus(e.message, "error");
  } finally {
    receipts.busy = false;
    renderReceipts();
  }
}

async function addReceiptFiles(files) {
  if (receipts.busy) return;
  const list = [...files].filter(isImageFile);
  if (!list.length) { setStatus("Wybrane pliki nie są zdjęciami.", "error"); return; }
  const free = RECEIPT_MAX - receipts.items.length;
  if (free <= 0) { setStatus(`Można dodać najwyżej ${RECEIPT_MAX} zdjęć paragonu.`, "error"); return; }
  const take = list.slice(0, free);
  const errors = [];
  if (list.length > free) {
    const skipped = list.length - free;
    errors.push(`Pominięto ${skipped} ${photosWord(skipped)} — można dodać najwyżej ${RECEIPT_MAX}.`);
  }
  let added = 0;
  receipts.busy = true;
  renderReceipts();
  try {
    for (let i = 0; i < take.length; i++) {
      setStatus(`Wczytuję zdjęcie paragonu${take.length > 1 ? ` ${i + 1} z ${take.length}` : ""}…`);
      let prepared;
      try { prepared = await prepareReceipt(take[i]); } catch (e) { errors.push(e.message); continue; }
      const sub = take.length > 1 ? `nowe zdjęcie ${i + 1} z ${take.length}` : "nowe zdjęcie";
      if (await openEditor(prepared.item, prepared.canvas, sub)) {
        receipts.items.push(prepared.item);
        added++;
        renderReceipts();
      }
    }
  } finally {
    receipts.busy = false;
    renderReceipts();
  }
  // Nowe zdjęcie zmienia cały rząd — wracamy do układu automatycznego.
  const manual = added && receipts.items.some((it) => it.scale !== null);
  if (manual) for (const it of receipts.items) it.scale = null;
  if (errors.length) setStatus(errors.join("\n"), "error");
  else if (added) setStatus(`Dodano ${added} ${photosWord(added)} paragonu.` + (manual ? " Rozmiary na stronie ustawiono od nowa automatycznie." : ""));
  else setStatus("Nie dodano zdjęć paragonu.");
  if (added) { hideBuyerCheck(); updateLayout(true); }
}

function clearReceipts() {
  hideBuyerCheck();
  endResize();
  for (const it of receipts.items) dropScan(it);
  receipts.items = [];
  renderReceipts();
  updateLayout();
}

// Dopisz zdjęcia (w kolejności wyświetlania), narożniki i rozmiary do formularza wysyłki.
function appendReceipts(form) {
  const items = receipts.items;
  if (!items.length) return false;
  const manual = items.some((it) => it.scale !== null);
  items.forEach((it, i) => form.append("receipts", it.blob, `paragon-${i + 1}.jpg`));
  form.append("receipts_meta", JSON.stringify(items.map((it) =>
    manual ? { corners: it.corners, scale: wireScale(it.scale ?? 1) } : { corners: it.corners })));
  return true;
}

// Skala w (0, MAX_SCALE], zaokrąglona w dół, żeby zaokrąglenie nie przepełniło strony.
const wireScale = (s) => Math.min(MAX_SCALE, Math.max(0.0001, Math.floor(s * 10000) / 10000));

// ---------------------------------------------------------------- układ strony A4
const scanKey = (it) => `${it.ver}|${JSON.stringify(it.corners)}`;

// Zwolnij skan zdjęcia (adres blob:) i przerwij zapytanie w toku.
function dropScan(it) {
  if (it.pending) it.pending.ctl.abort();
  it.pending = null;
  if (it.scan) URL.revokeObjectURL(it.scan.url);
  it.scan = null;
  it.failed = null;
}

// Przybliżony rozmiar przed odpowiedzią serwera: dłuższe z przeciwległych boków zaznaczenia.
function estimateSize(it) {
  const p = it.corners.map(([x, y]) => [x * it.width, y * it.height]);
  const d = (a, b) => Math.hypot(p[a][0] - p[b][0], p[a][1] - p[b][1]);
  return [Math.max(d(0, 1), d(3, 2)), Math.max(d(0, 3), d(1, 2))];
}

const naturalSize = (it) => (it.scan ? [it.scan.nw, it.scan.nh] : estimateSize(it));

// Ten sam wzór co na serwerze: rząd od lewej, wyrównany do górnego marginesu, wyśrodkowany
// w poziomie; rozmiar = naturalny × skala, a gdy się nie mieści — wszystko × wspólny czynnik.
function pageLayout(sizes, scales) {
  const n = sizes.length;
  if (!n) return { k: 1, boxes: [] };
  const gaps = PAGE_GAP * (n - 1);
  const base = sizes.map(([w, h], i) => [w * (scales[i] ?? 1), h * (scales[i] ?? 1)]);
  const k = Math.min(1, (PAGE_W - 2 * PAGE_MARGIN - gaps) / base.reduce((s, b) => s + b[0], 0),
    (PAGE_H - 2 * PAGE_MARGIN) / Math.max(...base.map((b) => b[1])));
  const dims = base.map(([w, h]) => [Math.max(1, Math.floor(w * k)), Math.max(1, Math.floor(h * k))]);
  let x = Math.floor((PAGE_W - dims.reduce((s, d) => s + d[0], 0) - gaps) / 2);
  const boxes = dims.map(([w, h]) => {
    const b = { x, y: PAGE_MARGIN, w, h };
    x += w + PAGE_GAP;
    return b;
  });
  return { k, boxes };
}

function currentLayout() {
  const items = receipts.items;
  return pageLayout(items.map(naturalSize), items.map((it) => it.scale));
}

const lay = {
  k: 1,              // px ekranu na px strony
  els: new Map(),    // id → { root, img, size, handle }
  resize: null,      // { id, pointer, x0, y0, w0, h0, s0, max, min }
};

// Wywoływane po każdej zmianie listy: pokaż/ukryj zakładkę, dociągnij brakujące skany.
function updateLayout(show = false) {
  const n = receipts.items.length;
  $("tab-receipt").hidden = !n;
  if (!n && state.tab === "receipt") showPdf("invoice");
  else if (n && show && state.tab !== "receipt") showPdf("receipt");
  else layoutReceipts();
  fetchScans();
}

// Skany po kolei (serwer obrabia najwyżej 2 naraz, a jedno miejsce zostaje dla edytora).
async function fetchScans() {
  for (const it of receipts.items) {
    if (it.pending && it.pending.key !== scanKey(it)) { it.pending.ctl.abort(); it.pending = null; }
  }
  if (receipts.items.some((it) => it.pending)) return;
  const it = receipts.items.find((x) => (!x.scan || x.scan.key !== scanKey(x)) && !(x.failed && x.failed.key === scanKey(x)));
  if (!it) return;
  const key = scanKey(it);
  const ctl = new AbortController();
  it.pending = { key, ctl };
  it.failed = null;
  layoutReceipts();
  try {
    const res = await fetchPreview(it.blob, it.corners, ctl.signal);
    if (it.pending && it.pending.ctl === ctl && receipts.items.includes(it)) {
      if (it.scan) URL.revokeObjectURL(it.scan.url);
      it.scan = { key, ...res };
    } else {
      URL.revokeObjectURL(res.url);   // w międzyczasie zmienione albo usunięte
    }
  } catch (e) {
    if (e.name !== "AbortError" && it.pending && it.pending.ctl === ctl) it.failed = { key, msg: e.message };
  }
  if (it.pending && it.pending.ctl === ctl) it.pending = null;
  layoutReceipts();
  fetchScans();
}

function photoEl(it) {
  let el = lay.els.get(it.id);
  if (el) return el;
  const root = document.createElement("div");
  root.className = "rl-photo";
  const img = document.createElement("img");
  img.alt = "";
  img.draggable = false;
  const msg = document.createElement("div");
  msg.className = "rl-msg";
  const size = document.createElement("span");
  size.className = "rl-size";
  const handle = document.createElement("button");
  handle.type = "button";
  handle.className = "rl-handle";
  handle.title = "Przeciągnij, aby zmienić rozmiar (strzałki: co 1%)";
  handle.addEventListener("pointerdown", (ev) => startResize(ev, it.id));
  handle.addEventListener("keydown", (ev) => keyResize(ev, it.id));
  root.append(img, msg, size, handle);
  el = { root, img, msg, size, handle };
  lay.els.set(it.id, el);
  return el;
}

function sizeText(box, it) {
  const [nw] = naturalSize(it);
  return `${mm(box.w)} × ${mm(box.h)} mm · ${Math.round((box.w / nw) * 100)}%`;
}

// Rysuje stronę: rozmiar kartki w panelu i prostokąty zdjęć (również w trakcie przeciągania).
function layoutReceipts() {
  const box = $("receipt-layout");
  if (box.hidden) return;
  const items = receipts.items;
  const pane = $("rl-pane"), page = $("rl-page");
  const pad = 24;
  const k = Math.max(0.02, Math.min((pane.clientWidth - 2 * pad) / PAGE_W, (pane.clientHeight - 2 * pad) / PAGE_H));
  lay.k = k;
  page.style.width = `${PAGE_W * k}px`;
  page.style.height = `${PAGE_H * k}px`;
  const m = $("rl-margin");
  Object.assign(m.style, { left: `${PAGE_MARGIN * k}px`, top: `${PAGE_MARGIN * k}px`,
    width: `${(PAGE_W - 2 * PAGE_MARGIN) * k}px`, height: `${(PAGE_H - 2 * PAGE_MARGIN) * k}px` });

  const { k: fit, boxes } = currentLayout();
  const live = new Set(items.map((it) => it.id));
  for (const [id, el] of lay.els) if (!live.has(id)) { el.root.remove(); lay.els.delete(id); }
  items.forEach((it, i) => {
    const el = photoEl(it), b = boxes[i];
    if (el.root.parentNode !== page) page.append(el.root);
    Object.assign(el.root.style, { left: `${b.x * k}px`, top: `${b.y * k}px`, width: `${b.w * k}px`, height: `${b.h * k}px` });
    const fresh = it.scan && it.scan.key === scanKey(it);
    const failed = it.failed && it.failed.key === scanKey(it);
    if (it.scan) { if (el.img.getAttribute("src") !== it.scan.url) el.img.src = it.scan.url; }
    else el.img.removeAttribute("src");
    el.img.hidden = !it.scan;
    el.root.classList.toggle("loading", !fresh && !failed);
    el.root.classList.toggle("failed", !!failed);
    el.root.classList.toggle("active", !!lay.resize && lay.resize.id === it.id);
    el.msg.textContent = failed ? it.failed.msg : fresh ? "" : "Przetwarzam…";
    el.msg.title = failed ? "Kliknij, aby spróbować ponownie" : "";
    el.msg.onclick = failed ? () => { it.failed = null; fetchScans(); } : null;
    el.size.textContent = sizeText(b, it);
    el.handle.setAttribute("aria-label", `Rozmiar zdjęcia ${i + 1}: ${sizeText(b, it)}`);
    el.handle.hidden = !it.scan;
  });
  page.classList.toggle("resizing", !!lay.resize);
  page.parentNode.parentNode.classList.toggle("resizing", !!lay.resize);

  // pasek informacji
  const waiting = items.filter((it) => !(it.scan && it.scan.key === scanKey(it)) && !(it.failed && it.failed.key === scanKey(it))).length;
  const failedNo = items.flatMap((it, i) => (it.failed && it.failed.key === scanKey(it) ? [i + 1] : []));
  const failed = failedNo.length;
  const manual = items.some((it) => it.scale !== null);
  const info = $("rl-info");
  let text;
  if (lay.resize) {
    const i = findReceipt(lay.resize.id);
    text = `Zdjęcie ${i + 1}: ${sizeText(boxes[i], items[i])} (100% = 1:1)`;
  } else if (failed) {
    text = `Nie udało się przetworzyć ${failed > 1 ? "zdjęć" : "zdjęcia"} nr ${failedNo.join(", ")} — kliknij komunikat na stronie, aby ponowić.`;
  } else if (waiting) {
    text = `Przetwarzam ${waiting} ${photosWord(waiting)}…`;
  } else if (manual) {
    text = fit < 0.9999 ? `Rozmiary ręczne, zmniejszone wspólnie do ${Math.round(fit * 100)}%, żeby się zmieściły.`
      : "Rozmiary ustawione ręcznie. Przeciągnij róg zdjęcia, aby zmienić.";
  } else {
    text = `Układ automatyczny${fit < 0.9999 ? ` (zmniejszone do ${Math.round(fit * 100)}%)` : " (1:1)"}. Przeciągnij róg zdjęcia, aby zmienić rozmiar.`;
  }
  info.textContent = text;
  info.className = "small grow " + (failed && !lay.resize ? "error" : "muted");
  $("btn-rl-auto").disabled = !manual || !!lay.resize;
}

// --- zmiana rozmiaru przeciąganiem prawego dolnego rogu
// Na starcie wszystkie zdjęcia dostają swoją bieżącą (efektywną) skalę, więc wspólny czynnik
// to 1, a przeciągane zdjęcie może urosnąć tylko do miejsca, które zostało na stronie.
function beginResize(id) {
  const i = findReceipt(id);
  const items = receipts.items;
  if (i < 0 || !items[i].scan) return null;
  const sizes = items.map(naturalSize);
  const { k, boxes } = currentLayout();
  if (k < 1 || items.some((it) => it.scale === null)) {
    items.forEach((it, j) => { it.scale = Math.min(MAX_SCALE, boxes[j].w / sizes[j][0]); });
  }
  const gaps = PAGE_GAP * (items.length - 1);
  const others = items.reduce((s, it, j) => (j === i ? s : s + sizes[j][0] * it.scale), 0);
  const [nw, nh] = sizes[i];
  const s0 = items[i].scale;
  const max = Math.max(s0, Math.min(MAX_SCALE, (PAGE_W - 2 * PAGE_MARGIN - gaps - others) / nw, (PAGE_H - 2 * PAGE_MARGIN) / nh));
  return { id, s0, max, min: Math.min(MIN_SCALE, s0), w0: nw * s0, h0: nh * s0 };
}

function startResize(ev, id) {
  if (lay.resize || ev.button > 0 || receipts.busy) return;
  const r = beginResize(id);
  if (!r) return;
  ev.preventDefault();
  try { ev.currentTarget.setPointerCapture(ev.pointerId); } catch (e) { /* wskaźnik już nieaktywny */ }
  lay.resize = { ...r, pointer: ev.pointerId, x0: ev.clientX, y0: ev.clientY, target: ev.currentTarget };
  layoutReceipts();
}

function moveResize(ev) {
  const r = lay.resize;
  if (!r || ev.pointerId !== r.pointer) return;
  ev.preventDefault();
  // Rząd jest wyśrodkowany: prawa krawędź przesuwa się o połowę przyrostu szerokości,
  // dolna o cały przyrost wysokości — tak uchwyt zostaje pod palcem.
  const dx = (ev.clientX - r.x0) / lay.k, dy = (ev.clientY - r.y0) / lay.k;
  const t = ((r.w0 + 2 * dx) * r.w0 + (r.h0 + dy) * r.h0) / (r.w0 * r.w0 + r.h0 * r.h0);
  const it = receipts.items[findReceipt(r.id)];
  if (!it) return;
  it.scale = Math.min(r.max, Math.max(r.min, r.s0 * t));
  layoutReceipts();
}

function endResize(ev) {
  const r = lay.resize;
  if (!r || (ev && ev.pointerId !== r.pointer)) return;
  lay.resize = null;
  layoutReceipts();
  if (ev) {
    const i = findReceipt(r.id);
    if (i >= 0) setStatus(`Zdjęcie ${i + 1} paragonu: ${sizeText(currentLayout().boxes[i], receipts.items[i])}.`);
  }
}

function keyResize(ev, id) {
  const step = { ArrowUp: 0.01, ArrowRight: 0.01, ArrowDown: -0.01, ArrowLeft: -0.01 }[ev.key];
  if (!step || lay.resize) return;
  ev.preventDefault();
  const r = beginResize(id);
  if (!r) return;
  receipts.items[findReceipt(id)].scale = Math.min(r.max, Math.max(r.min, r.s0 + step));
  layoutReceipts();
}

function autoLayout() {
  for (const it of receipts.items) it.scale = null;
  layoutReceipts();
  setStatus("Rozmiary zdjęć paragonu: układ automatyczny.");
}

// ---------------------------------------------------------------- edytor narożników
const ed = {
  item: null,
  src: null,          // bitmapa / płótno w bieżącej orientacji
  w: 0, h: 0,
  rot: 0,             // obrót względem wejścia (×90°)
  rotBlob: null,      // { rot, blob } — JPEG obróconego zdjęcia (do podglądu i zapisu)
  corners: null,      // [[x,y]×4] 0..1 względem src
  drag: null,         // { i, id, dx, dy }
  hover: -1,
  view: { cw: 0, ch: 0, dpr: 1, s: 1, ox: 0, oy: 0 },
  mode: "corners",    // "corners" | "preview" (zapamiętane między otwarciami)
  pv: { key: "", url: null, nw: 0, nh: 0, ctl: null, timer: null },
  zoom: { corners: { z: 1, tx: 0, ty: 0 }, preview: { z: 1, tx: 0, ty: 0 } },   // screen = z*base + t
  zt: "corners",      // który widok obsługują klawisze +/−/0 (ostatnio dotknięty)
  result: false,
  saving: false,      // trwa zapis obróconego zdjęcia — nie zamykaj okna
  resolve: null,
};

// Otwiera edytor; zwraca true po „Zatwierdź”. Przejmuje src (zwalnia je po zamknięciu).
async function openEditor(item, src = null, subtitle = "") {
  if (!src) src = await decodeImage(item.blob);
  const [w, h] = srcSize(src);
  Object.assign(ed, {
    item, src, w, h, rot: 0, rotBlob: null, corners: item.corners.map((p) => [...p]),
    drag: null, hover: -1, result: false,
  });
  resetZoom();
  // Skan zatwierdzonego zdjęcia już jest — pokaż go od razu (bez pytania serwera).
  resetPreview();
  if (item.scan && item.scan.key === scanKey(item)) {
    Object.assign(ed.pv, { key: previewKey(), nw: item.scan.nw, nh: item.scan.nh, shared: item.scan.url });
  }
  $("crop-sub").textContent = subtitle;
  setEditorHint();
  setEditorBusy(false);
  $("crop-editor").showModal();
  setEditorMode(ed.mode);
  layoutEditor();
  const ok = await new Promise((resolve) => { ed.resolve = resolve; });
  resetPreview();
  freeSource(ed.src);
  ed.src = null;
  ed.item = null;
  ed.rotBlob = null;
  resetZoom();
  return ok;
}

function setEditorHint(text = "", error = false) {
  const el = $("crop-hint");
  const previewOnly = ed.mode === "preview" && !$("crop-stage").clientWidth;   // telefon: sam podgląd
  el.textContent = text || (previewOnly
    ? "Tak będzie wyglądać skan. Jeśli coś jest nie tak, wróć do „Narożniki”."
    : coarsePointer()
      ? "Przeciągnij czerwone punkty w rogi paragonu. Lupa pokaże miejsce pod palcem."
      : "Przeciągnij czerwone punkty w rogi paragonu.");
  el.className = "small " + (error ? "error" : "muted");
}

function setEditorBusy(busy) {
  ed.saving = busy;
  for (const id of ["btn-crop-left", "btn-crop-right", "btn-crop-reset", "btn-crop-cancel", "btn-crop-ok"]) $(id).disabled = busy;
}

// --- podgląd skanu w edytorze
const previewKey = () => `${ed.rot}|${JSON.stringify(checkCorners(ed.corners).corners)}`;

function resetPreview() {
  const pv = ed.pv;
  clearTimeout(pv.timer);
  if (pv.ctl) pv.ctl.abort();
  if (pv.url) URL.revokeObjectURL(pv.url);
  ed.pv = { key: "", url: null, shared: null, nw: 0, nh: 0, ctl: null, timer: null, error: "" };
  renderPreview();
}

function setEditorMode(mode) {
  ed.mode = mode;
  ed.zt = mode;
  resetZoom(false);
  const dlg = $("crop-editor");
  dlg.classList.toggle("show-preview", mode === "preview");
  $("btn-crop-view-corners").classList.toggle("active", mode === "corners");
  $("btn-crop-view-preview").classList.toggle("active", mode === "preview");
  $("btn-crop-view-corners").setAttribute("aria-pressed", String(mode === "corners"));
  $("btn-crop-view-preview").setAttribute("aria-pressed", String(mode === "preview"));
  $("crop-preview").hidden = mode !== "preview";
  if (mode === "preview") schedulePreview(0);
  layoutEditor();
  if (!$("crop-hint").classList.contains("error")) setEditorHint();
}

// Po zmianie narożników / obrocie: podgląd jest nieaktualny; dociągnij nowy (jeśli widoczny).
function schedulePreview(delay = PREVIEW_DELAY) {
  clearTimeout(ed.pv.timer);
  renderPreview();
  if (ed.mode !== "preview" || !ed.src) return;
  ed.pv.timer = setTimeout(refreshPreview, delay);
}

async function editorBlob() {
  if (ed.rot === 0) return ed.item.blob;
  if (!ed.rotBlob || ed.rotBlob.rot !== ed.rot) ed.rotBlob = { rot: ed.rot, blob: await toJpeg(ed.src) };
  return ed.rotBlob.blob;
}

async function refreshPreview() {
  const pv = ed.pv;
  if (!ed.src || ed.drag) return;
  const key = previewKey();
  if (key === pv.key && (pv.url || pv.shared)) { renderPreview(); return; }
  const { corners, error } = checkCorners(ed.corners);
  if (pv.ctl) pv.ctl.abort();
  pv.ctl = null;
  if (error) { pv.error = error; pv.errorKey = key; renderPreview(); return; }
  const ctl = new AbortController();
  pv.ctl = ctl;
  pv.error = "";
  renderPreview();
  try {
    const blob = await editorBlob();
    if (ed.pv !== pv || pv.ctl !== ctl) return;
    const res = await fetchPreview(blob, corners, ctl.signal);
    if (ed.pv !== pv || pv.ctl !== ctl) { URL.revokeObjectURL(res.url); return; }
    if (pv.url) URL.revokeObjectURL(pv.url);
    Object.assign(pv, { key, url: res.url, shared: null, nw: res.nw, nh: res.nh, ctl: null });
  } catch (e) {
    if (e.name === "AbortError" || ed.pv !== pv || pv.ctl !== ctl) return;
    Object.assign(pv, { ctl: null, error: e.message, errorKey: key });
  }
  renderPreview();
}

function renderPreview() {
  const pv = ed.pv;
  const img = $("crop-preview-img"), msg = $("crop-preview-msg"), size = $("crop-preview-size");
  const src = pv.url || pv.shared;
  const stale = !!ed.src && pv.key !== previewKey();
  const showError = pv.error && pv.errorKey === previewKey() && !pv.ctl;
  if (src) { if (img.getAttribute("src") !== src) img.src = src; } else img.removeAttribute("src");
  img.hidden = !src;
  img.classList.toggle("stale", stale || !!pv.ctl);
  const busy = !!pv.ctl || (stale && !showError);
  msg.className = "crop-preview-msg" + (showError ? " error" : "") + (busy ? " busy" : "");
  msg.textContent = showError ? pv.error : busy ? "Przetwarzam…" : "";
  msg.hidden = !showError && !busy;
  size.textContent = src && !stale ? `Rozmiar 1:1: ${mm(pv.nw)} × ${mm(pv.nh)} mm` : "";
}

function layoutEditor() {
  if (!ed.src) return;
  const stage = $("crop-stage");
  const canvas = $("crop-canvas");
  const cw = stage.clientWidth, ch = stage.clientHeight;
  if (!cw || !ch) return;
  const dpr = window.devicePixelRatio || 1;
  // Przypisanie width/height czyści płótno i kosztuje — przy samym przesuwaniu pomijamy.
  if (canvas.width !== Math.round(cw * dpr) || canvas.height !== Math.round(ch * dpr)) {
    canvas.width = Math.round(cw * dpr);
    canvas.height = Math.round(ch * dpr);
  }
  const pad = coarsePointer() ? 26 : 18;   // miejsce na uchwyty przy krawędzi
  const s0 = Math.max(0.01, Math.min((cw - 2 * pad) / ed.w, (ch - 2 * pad) / ed.h));
  // Powiększenie: położenie dopasowane (ox0, oy0) skalowane o z i przesunięte o t. Narożniki
  // zostają w 0..1 względem obrazu, więc przeliczają się same przez toView / odwrotność w onCropMove.
  const zs = ed.zoom.corners, z = zs.z;
  const ox0 = (cw - ed.w * s0) / 2, oy0 = (ch - ed.h * s0) / 2;
  const s = s0 * z;
  const ox = clampAxis(ox0 * z + zs.tx, ed.w * s, cw, pad);
  const oy = clampAxis(oy0 * z + zs.ty, ed.h * s, ch, pad);
  zs.tx = ox - ox0 * z;
  zs.ty = oy - oy0 * z;
  ed.view = { cw, ch, dpr, s, ox, oy };
  updateZoomUi();
  drawEditor();
}

// --- powiększanie (oba widoki: narożniki i podgląd skanu)
const ZOOM_MAX = 8, ZOOM_DBL = 2.5;
const ZOOM_VIEWS = { corners: "crop-stage", preview: "crop-preview" };
const clampNum = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

// Pozycja początku obrazu na osi: mniejszy od widoku → wyśrodkowany, większy → nie ucieka poza margines m.
function clampAxis(pos, size, view, m) {
  if (size + 2 * m <= view) return (view - size) / 2;
  return clampNum(pos, view - m - size, m);
}

function applyZoom(name) {
  if (name === "corners") { layoutEditor(); return; }
  const img = $("crop-preview-img"), box = $("crop-preview"), zs = ed.zoom.preview;
  const z = zs.z;
  if (img.hidden || !img.offsetWidth || !box.clientWidth) {
    img.style.transform = "";
  } else {
    // Obraz leży w siatce (środek, bez przesunięcia); transform-origin 0 0, więc: ekran = b + a + z*lokalnie.
    const bx = img.offsetLeft, by = img.offsetTop;
    const left = clampAxis(z * bx + zs.tx, img.offsetWidth * z, box.clientWidth, 16);
    const top = clampAxis(z * by + zs.ty, img.offsetHeight * z, box.clientHeight, 16);
    zs.tx = left - z * bx;
    zs.ty = top - z * by;
    img.style.transform = z === 1 && !zs.tx && !zs.ty ? "" : `translate(${zs.tx + (z - 1) * bx}px, ${zs.ty + (z - 1) * by}px) scale(${z})`;
  }
  updateZoomUi();
}

function resetZoom(apply = true) {
  for (const zs of Object.values(ed.zoom)) Object.assign(zs, { z: 1, tx: 0, ty: 0 });
  if (apply) { if (ed.src) layoutEditor(); applyZoom("preview"); }
  else applyZoom("preview");
}

// Mnoży powiększenie z punktem (cx, cy) (współrzędne widoku) nieruchomym pod kursorem / palcami.
function zoomAt(name, z2, cx, cy) {
  const zs = ed.zoom[name];
  z2 = clampNum(z2, 1, ZOOM_MAX);
  if (Math.abs(z2 - zs.z) < 1e-6) return;
  const bx = (cx - zs.tx) / zs.z, by = (cy - zs.ty) / zs.z;
  zs.tx = cx - bx * z2;
  zs.ty = cy - by * z2;
  zs.z = z2;
  if (z2 === 1) { zs.tx = 0; zs.ty = 0; }
  applyZoom(name);
}

function zoomCenter(name, factor) {
  const box = $(ZOOM_VIEWS[name]);
  const z = ed.zoom[name].z;
  zoomAt(name, factor === 0 ? 1 : z * factor, box.clientWidth / 2, box.clientHeight / 2);
}

function updateZoomUi() {
  for (const [name, id] of Object.entries(ZOOM_VIEWS)) {
    const box = $(id), z = ed.zoom[name].z;
    box.classList.toggle("zoomed", z > 1.0001);
    const ctl = box.querySelector(".zoom-ctl");
    if (!ctl) continue;
    ctl.querySelector('[data-zoom="in"]').disabled = z >= ZOOM_MAX - 1e-6;
    ctl.querySelector('[data-zoom="out"]').disabled = z <= 1.0001;
    ctl.querySelector('[data-zoom="fit"]').disabled = z <= 1.0001;
    ctl.querySelector(".zoom-level").textContent = `${Math.round(z * 100) / 100}×`.replace(".", ",");
  }
}

// Gesty na jednym widoku: kółko, pinch (2 wskaźniki), przesuwanie tła, podwójne kliknięcie/stuknięcie.
// skip(ev) → true, gdy zdarzenie należy do czegoś innego (uchwyt narożnika, przyciski).
function attachZoom(name, skip) {
  const box = $(ZOOM_VIEWS[name]);
  const ptrs = new Map();   // id → {x, y} we współrzędnych widoku
  let g = null;             // { type: "pan"|"pinch", ... }
  let lastTap = null;
  let lastType = "mouse";   // pointerType ostatniego pointerdown: po dotyku przeglądarka może dodatkowo wysłać dblclick
  const pos = (ev) => { const r = box.getBoundingClientRect(); return { x: ev.clientX - r.left, y: ev.clientY - r.top }; };
  const zs = () => ed.zoom[name];
  const toggle = (p) => zoomAt(name, zs().z > 1.0001 ? 1 : ZOOM_DBL, p.x, p.y);
  const startPan = (id) => {
    const p = ptrs.get(id), s = zs();
    g = { type: "pan", id, x0: p.x, y0: p.y, tx0: s.tx, ty0: s.ty, moved: false, t0: performance.now() };
  };
  const startPinch = () => {
    const [a, b] = [...ptrs.values()], s = zs();
    const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    g = { type: "pinch", d0: Math.max(10, Math.hypot(a.x - b.x, a.y - b.y)), z0: s.z, bx: (mid.x - s.tx) / s.z, by: (mid.y - s.ty) / s.z };
  };

  box.addEventListener("wheel", (ev) => {
    if (!ed.src || skip(ev, true)) return;
    ev.preventDefault();
    ed.zt = name;
    const dy = ev.deltaMode === 1 ? ev.deltaY * 16 : ev.deltaMode === 2 ? ev.deltaY * 400 : ev.deltaY;
    const p = pos(ev);
    zoomAt(name, zs().z * Math.exp(-dy * (ev.ctrlKey ? 0.01 : 0.0015)), p.x, p.y);
  }, { passive: false });

  box.addEventListener("pointerdown", (ev) => {
    lastType = ev.pointerType;
    if (!ed.src || ev.button > 0 || skip(ev)) return;
    ed.zt = name;
    ptrs.set(ev.pointerId, pos(ev));
    try { box.setPointerCapture(ev.pointerId); } catch (e) { /* wskaźnik już nieaktywny */ }
    if (ptrs.size === 2) startPinch();
    else if (ptrs.size === 1) startPan(ev.pointerId);
    else g = null;
    box.classList.toggle("panning", !!g && zs().z > 1.0001);
  });

  box.addEventListener("pointermove", (ev) => {
    if (!ptrs.has(ev.pointerId) || !g) return;
    const p = pos(ev);
    ptrs.set(ev.pointerId, p);
    const s = zs();
    if (g.type === "pinch") {
      const [a, b] = [...ptrs.values()];
      const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      const z2 = clampNum(g.z0 * Math.hypot(a.x - b.x, a.y - b.y) / g.d0, 1, ZOOM_MAX);
      s.z = z2;
      s.tx = mid.x - g.bx * z2;
      s.ty = mid.y - g.by * z2;
      if (z2 === 1) { s.tx = 0; s.ty = 0; }
      applyZoom(name);
    } else if (g.id === ev.pointerId) {
      if (Math.hypot(p.x - g.x0, p.y - g.y0) > 8) g.moved = true;
      if (g.moved && s.z > 1.0001) {
        s.tx = g.tx0 + p.x - g.x0;
        s.ty = g.ty0 + p.y - g.y0;
        applyZoom(name);
      }
    }
    if (g.type === "pinch" || g.moved) ev.preventDefault();
  });

  const end = (ev, cancelled) => {
    if (!ptrs.has(ev.pointerId)) return;
    const p = ptrs.get(ev.pointerId);
    ptrs.delete(ev.pointerId);
    const was = g;
    g = null;
    if (ptrs.size === 1) {   // po pinchu został jeden palec → dalej przesuwa
      startPan([...ptrs.keys()][0]);
      g.moved = true;
    } else if (!ptrs.size) {
      box.classList.remove("panning");
      // Podwójne stuknięcie (dotyk/rysik); mysz ma zdarzenie dblclick.
      if (!cancelled && ev.pointerType !== "mouse" && was && was.type === "pan" && !was.moved && performance.now() - was.t0 < 400) {
        const now = performance.now();
        if (lastTap && now - lastTap.t < 350 && Math.hypot(p.x - lastTap.x, p.y - lastTap.y) < 30) { lastTap = null; toggle(p); }
        else lastTap = { t: now, x: p.x, y: p.y };
      } else lastTap = null;
    }
  };
  box.addEventListener("pointerup", (ev) => end(ev, false));
  box.addEventListener("pointercancel", (ev) => end(ev, true));
  box.addEventListener("lostpointercapture", (ev) => end(ev, true));

  box.addEventListener("dblclick", (ev) => {
    // Po dotyku/rysiku podwójne stuknięcie obsługuje `end` — dblclick by przełączył powiększenie drugi raz.
    if (lastType !== "mouse" || !ed.src || skip(ev)) return;
    ev.preventDefault();
    ed.zt = name;
    toggle(pos(ev));
  });

  box.querySelector(".zoom-ctl").addEventListener("click", (ev) => {
    const b = ev.target.closest("button[data-zoom]");
    if (!b) return;
    ed.zt = name;
    const k = b.dataset.zoom;
    zoomCenter(name, k === "in" ? 1.5 : k === "out" ? 1 / 1.5 : 0);
  });
}

// Klawiatura: + / − / 0 w otwartym edytorze (nie przy Ctrl/Alt/Meta — to zoom przeglądarki).
function onEditorKey(ev) {
  if (!ed.src || ev.ctrlKey || ev.metaKey || ev.altKey) return;
  const k = ev.key;
  const name = ed.mode === "preview" && !$("crop-stage").clientWidth ? "preview" : ed.zt;
  if (k === "+" || k === "=") zoomCenter(name, 1.5);
  else if (k === "-" || k === "_") zoomCenter(name, 1 / 1.5);
  else if (k === "0") zoomCenter(name, 0);
  else return;
  ev.preventDefault();
}

const toView = ([x, y]) => ({ x: ed.view.ox + x * ed.w * ed.view.s, y: ed.view.oy + y * ed.h * ed.view.s });

function quadPath(ctx, pts) {
  ctx.moveTo(pts[0].x, pts[0].y);
  for (let i = 1; i < 4; i++) ctx.lineTo(pts[i].x, pts[i].y);
  ctx.closePath();
}

function drawEditor() {
  if (!ed.src) return;
  const v = ed.view;
  const ctx = $("crop-canvas").getContext("2d");
  ctx.setTransform(v.dpr, 0, 0, v.dpr, 0, 0);
  ctx.clearRect(0, 0, v.cw, v.ch);
  ctx.imageSmoothingQuality = "high";
  const iw = ed.w * v.s, ih = ed.h * v.s;
  ctx.drawImage(ed.src, v.ox, v.oy, iw, ih);

  const pts = ed.corners.map(toView);
  // przyciemnienie poza zaznaczeniem
  ctx.beginPath();
  ctx.rect(v.ox, v.oy, iw, ih);
  quadPath(ctx, pts);
  ctx.fillStyle = "rgba(0,0,0,.55)";
  ctx.fill("evenodd");
  // obrys
  ctx.beginPath();
  quadPath(ctx, pts);
  ctx.lineWidth = 2;
  ctx.strokeStyle = RED;
  ctx.stroke();
  // uchwyty
  const coarse = coarsePointer();
  pts.forEach((p, i) => {
    const active = (ed.drag && ed.drag.i === i) || ed.hover === i;
    if (coarse || active) {
      ctx.beginPath();
      ctx.arc(p.x, p.y, coarse ? 22 : 14, 0, Math.PI * 2);
      ctx.fillStyle = "rgba(212,33,61,.25)";
      ctx.fill();
    }
    ctx.beginPath();
    ctx.arc(p.x, p.y, active ? 9 : 7, 0, Math.PI * 2);
    ctx.fillStyle = "#fff";
    ctx.fill();
    ctx.lineWidth = 2.5;
    ctx.strokeStyle = RED;
    ctx.stroke();
  });
  if (ed.drag) drawLoupe(ctx, pts, ed.drag.i);
}

// Lupa: powiększony fragment wokół przeciąganego narożnika, poza palcem.
function drawLoupe(ctx, pts, i) {
  const v = ed.view;
  const p = pts[i];
  const coarse = coarsePointer();
  const R = coarse ? 62 : 52, gap = coarse ? 40 : 26, z = 3, m = 4;
  let cx = p.x, cy = p.y - R - gap;          // nad punktem
  if (cy - R < m) {                          // brak miejsca u góry → z boku, dalej od krawędzi
    cy = p.y;
    cx = p.x > v.cw / 2 ? p.x - R - gap : p.x + R + gap;
  }
  cx = Math.min(Math.max(cx, R + m), v.cw - R - m);
  cy = Math.min(Math.max(cy, R + m), v.ch - R - m);

  ctx.save();
  ctx.beginPath();
  ctx.arc(cx, cy, R, 0, Math.PI * 2);
  ctx.fillStyle = "#000";
  ctx.fill();
  ctx.clip();
  ctx.translate(cx, cy);
  ctx.scale(z, z);
  ctx.translate(-p.x, -p.y);
  ctx.drawImage(ed.src, v.ox, v.oy, ed.w * v.s, ed.h * v.s);
  ctx.beginPath();
  quadPath(ctx, pts);
  ctx.lineWidth = 1.5 / z;
  ctx.strokeStyle = RED;
  ctx.stroke();
  ctx.restore();

  // celownik
  ctx.beginPath();
  for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
    ctx.moveTo(cx + dx * 4, cy + dy * 4);
    ctx.lineTo(cx + dx * 14, cy + dy * 14);
  }
  ctx.lineWidth = 3.5;
  ctx.strokeStyle = "rgba(255,255,255,.9)";
  ctx.stroke();
  ctx.lineWidth = 1.5;
  ctx.strokeStyle = RED;
  ctx.stroke();
  // ramka
  ctx.beginPath();
  ctx.arc(cx, cy, R, 0, Math.PI * 2);
  ctx.lineWidth = 3;
  ctx.strokeStyle = "#fff";
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(cx, cy, R + 2, 0, Math.PI * 2);
  ctx.lineWidth = 1;
  ctx.strokeStyle = "rgba(0,0,0,.5)";
  ctx.stroke();
}

// Czy zdarzenie trafia w uchwyt narożnika (wtedy zamiast przesuwania tła przeciągamy narożnik).
const overHandle = (ev) => !!ed.src && (!!ed.drag || hitHandle(localPoint(ev), ev.pointerType || "mouse") >= 0);

function localPoint(ev) {
  const r = $("crop-canvas").getBoundingClientRect();
  return { x: ev.clientX - r.left, y: ev.clientY - r.top };
}

function hitHandle(p, pointerType) {
  const radius = pointerType === "mouse" ? 14 : 28;   // dotyk: ~56 px średnicy
  let best = -1, bestD = radius;
  ed.corners.forEach((c, i) => {
    const h = toView(c);
    const d = Math.hypot(h.x - p.x, h.y - p.y);
    if (d <= bestD) { best = i; bestD = d; }
  });
  return best;
}

function onCropDown(ev) {
  if (!ed.src || ed.drag || ev.button > 0) return;
  const p = localPoint(ev);
  const i = hitHandle(p, ev.pointerType);
  if (i < 0) return;
  ev.preventDefault();
  try { ev.currentTarget.setPointerCapture(ev.pointerId); } catch (e) { /* wskaźnik już nieaktywny */ }
  const h = toView(ed.corners[i]);
  ed.drag = { i, id: ev.pointerId, dx: h.x - p.x, dy: h.y - p.y };   // bez skoku uchwytu pod kursor
  clearTimeout(ed.pv.timer);
  drawEditor();
}

function onCropMove(ev) {
  if (!ed.src) return;
  const p = localPoint(ev);
  if (ed.drag && ed.drag.id === ev.pointerId) {
    ev.preventDefault();
    const v = ed.view;
    const clamp = (n) => Math.min(1, Math.max(0, n));
    ed.corners[ed.drag.i] = [
      clamp((p.x + ed.drag.dx - v.ox) / (ed.w * v.s)),
      clamp((p.y + ed.drag.dy - v.oy) / (ed.h * v.s)),
    ];
    drawEditor();
  } else if (!ed.drag && ev.pointerType === "mouse") {
    const hover = hitHandle(p, "mouse");
    ev.currentTarget.style.cursor = hover >= 0 ? "grab" : "";
    if (hover !== ed.hover) { ed.hover = hover; drawEditor(); }
  }
}

function onCropUp(ev) {
  if (!ed.drag || ed.drag.id !== ev.pointerId) return;
  ed.drag = null;
  if (ev.pointerType !== "mouse") ed.hover = -1;
  drawEditor();
  schedulePreview();
}

// Obrót pikseli o 90° (dir = 1 w prawo, -1 w lewo); narożniki obracają się razem z obrazem.
function rotateEditor(dir) {
  if (!ed.src) return;
  const { w, h } = ed;
  const c = newCanvas(h, w);
  const ctx = c.getContext("2d");
  if (dir > 0) { ctx.translate(h, 0); ctx.rotate(Math.PI / 2); } else { ctx.translate(0, w); ctx.rotate(-Math.PI / 2); }
  ctx.drawImage(ed.src, 0, 0);
  freeSource(ed.src);
  ed.src = c;
  ed.w = h;
  ed.h = w;
  ed.rot = (ed.rot + dir + 4) % 4;
  ed.rotBlob = null;
  ed.corners = ed.corners.map(([x, y]) => (dir > 0 ? [1 - y, x] : [y, 1 - x]));
  resetZoom(false);
  layoutEditor();
  schedulePreview();
}

async function confirmEditor() {
  const item = ed.item;
  if (!item) return;
  const { corners, error } = checkCorners(ed.corners);
  if (error) { setEditorHint(error, true); return; }
  const key = previewKey();
  if (ed.rot !== 0) {   // wysyłamy obrócone piksele, więc narożniki odnoszą się do nowego obrazu
    setEditorBusy(true);
    setEditorHint("Zapisuję obrócone zdjęcie…");
    let blob;
    try {
      blob = await editorBlob();
    } catch (e) {
      setEditorBusy(false);
      setEditorHint(e.message, true);
      return;
    }
    setEditorBusy(false);
    if (!ed.item) return;   // okno zamknięte w międzyczasie
    item.blob = blob;
    item.ver++;
    item.width = ed.w;
    item.height = ed.h;
    item.thumb = scaledCanvas(ed.src, THUMB_SIDE);
  }
  item.corners = corners;
  // Gotowy podgląd z edytora zostaje skanem zdjęcia na stronie — bez ponownego zapytania.
  const pv = ed.pv;
  if (pv.url && pv.key === key) {
    if (item.pending) item.pending.ctl.abort();
    item.pending = null;
    if (item.scan) URL.revokeObjectURL(item.scan.url);
    item.scan = { key: scanKey(item), url: pv.url, nw: pv.nw, nh: pv.nh };
    item.failed = null;
    pv.url = null;   // przejęty — resetPreview go nie zwolni
  }
  ed.result = true;
  $("crop-editor").close();
}

function bindReceipts() {
  $("btn-receipt-pick").addEventListener("click", () => $("receipt-input").click());
  $("btn-receipt-camera").addEventListener("click", () => $("receipt-camera").click());
  for (const id of ["receipt-input", "receipt-camera"]) {
    $(id).addEventListener("change", (ev) => {
      const files = [...ev.target.files];
      ev.target.value = "";
      if (files.length) addReceiptFiles(files);
    });
  }

  const canvas = $("crop-canvas");
  canvas.addEventListener("pointerdown", onCropDown);
  canvas.addEventListener("pointermove", onCropMove);
  canvas.addEventListener("pointerup", onCropUp);
  canvas.addEventListener("pointercancel", onCropUp);
  canvas.addEventListener("lostpointercapture", onCropUp);
  canvas.addEventListener("pointerleave", () => { if (!ed.drag && ed.hover >= 0) { ed.hover = -1; drawEditor(); } });
  if (typeof ResizeObserver === "function") {
    new ResizeObserver(layoutEditor).observe($("crop-stage"));
    new ResizeObserver(() => applyZoom("preview")).observe($("crop-preview"));
    new ResizeObserver(() => { if (!lay.resize) layoutReceipts(); }).observe($("rl-pane"));
  } else {
    window.addEventListener("resize", () => { layoutEditor(); layoutReceipts(); });
  }

  const overCtl = (ev) => !!ev.target.closest && !!ev.target.closest(".zoom-ctl");
  attachZoom("corners", (ev, wheel) => overCtl(ev) || (!wheel && overHandle(ev)));
  attachZoom("preview", (ev) => overCtl(ev));
  $("crop-preview-img").addEventListener("load", () => applyZoom("preview"));
  $("crop-editor").addEventListener("keydown", onEditorKey);
  $("btn-crop-left").addEventListener("click", () => rotateEditor(-1));
  $("btn-crop-right").addEventListener("click", () => rotateEditor(1));
  $("btn-crop-reset").addEventListener("click", () => { ed.corners = defaultCorners(); setEditorHint(); drawEditor(); schedulePreview(0); });
  $("btn-crop-view-corners").addEventListener("click", () => setEditorMode("corners"));
  $("btn-crop-view-preview").addEventListener("click", () => setEditorMode("preview"));
  $("btn-crop-cancel").addEventListener("click", () => { ed.result = false; $("crop-editor").close(); });
  $("btn-crop-ok").addEventListener("click", confirmEditor);
  $("crop-editor").addEventListener("cancel", (ev) => { if (ed.saving) ev.preventDefault(); });
  // Esc też zamyka okno (wynik = false); „close” kończy openEditor.
  $("crop-editor").addEventListener("close", () => {
    const resolve = ed.resolve;
    ed.resolve = null;
    ed.drag = null;
    if (resolve) resolve(ed.result);
  });

  // układ strony
  const page = $("rl-page");
  page.addEventListener("pointermove", moveResize);
  page.addEventListener("pointerup", endResize);
  page.addEventListener("pointercancel", endResize);
  page.addEventListener("lostpointercapture", endResize);
  $("btn-rl-auto").addEventListener("click", autoLayout);
  $("tab-receipt").addEventListener("click", () => showPdf("receipt"));
  renderReceipts();
}

bindReceipts();

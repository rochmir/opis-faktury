import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import * as pdfjs from "../vendor/pdfjs/pdf.min.mjs";
import { pieczetuj } from "../pieczec.mjs";

const PDFLib = createRequire(import.meta.url)("../vendor/pdf-lib/pdf-lib.min.js");
pdfjs.GlobalWorkerOptions.workerSrc = new URL("../vendor/pdfjs/pdf.worker.min.mjs", import.meta.url).href;

const {
  PDFDocument, PDFName, PDFDict, PDFArray, PDFNumber, PDFRawStream, PDFContentStream,
  PDFStream, StandardFonts, rgb, degrees, decodePDFRawStream,
  concatTransformationMatrix, setFillingRgbColor, rectangle, fill,
} = PDFLib;

async function odczytajStronePdfjs(bytes, nrStrony = 1) {
  const task = pdfjs.getDocument({
    data: new Uint8Array(bytes),
    verbosity: pdfjs.VerbosityLevel.ERRORS,
  });
  const pdf = await task.promise;
  try {
    const strona = await pdf.getPage(nrStrony);
    const viewport = strona.getViewport({ scale: 1 });
    const tekst = await strona.getTextContent();
    const elementy = tekst.items
      .filter((it) => typeof it.str === "string" && it.str.length > 0)
      .map((it) => {
        const m = pdfjs.Util.transform(viewport.transform, it.transform);
        return { str: it.str, x: m[4], y: m[5], m, width: it.width, height: it.height };
      });
    return { viewport, elementy, liczbaStron: pdf.numPages };
  } finally {
    await task.destroy();
  }
}

function tekstStrumieniStrony(doc, strona) {
  const raw = strona.node.get(PDFName.of("Contents"));
  if (!raw) return "";
  const obj = doc.context.lookup(raw);
  const dekoduj = (s) => {
    if (s instanceof PDFRawStream) return new TextDecoder("latin1").decode(decodePDFRawStream(s).decode());
    if (s instanceof PDFContentStream) return new TextDecoder("latin1").decode(s.getUnencodedContents());
    if (s instanceof PDFStream) return new TextDecoder("latin1").decode(s.getContents());
    return "";
  };
  if (obj instanceof PDFArray) {
    const czesci = [];
    for (let i = 0; i < obj.size(); i++) czesci.push(dekoduj(obj.lookup(i)));
    return czesci.join("\n");
  }
  return dekoduj(obj);
}

async function stworzKolorowyPdf({ obrot = 0, dziedziczObrot = false, cropBox = null, dwieStrony = true } = {}) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);

  const p1 = doc.addPage([595, 842]);
  p1.drawRectangle({ x: 40, y: 650, width: 150, height: 100, color: rgb(0.9, 0.1, 0.1) });
  p1.drawRectangle({ x: 220, y: 650, width: 150, height: 100, color: rgb(0.1, 0.8, 0.2) });
  p1.drawRectangle({ x: 400, y: 650, width: 150, height: 100, color: rgb(0.1, 0.2, 0.9) });
  p1.drawText("Tresc strony 1", { x: 60, y: 400, size: 18, font, color: rgb(0.2, 0.4, 0.8) });

  if (cropBox) p1.setCropBox(cropBox.x, cropBox.y, cropBox.width, cropBox.height);
  if (obrot !== 0 && !dziedziczObrot) p1.setRotation(degrees(obrot));

  if (dwieStrony) {
    const p2 = doc.addPage([595, 842]);
    p2.drawRectangle({ x: 50, y: 500, width: 200, height: 120, color: rgb(0.95, 0.6, 0.1) });
    p2.drawText("Tresc strony 2", { x: 60, y: 400, size: 18, font, color: rgb(0, 0.5, 0) });
  }

  if (dziedziczObrot) {
    doc.catalog.Pages().set(PDFName.of("Rotate"), PDFNumber.of(obrot));
  }

  return doc;
}

function sprawdzPrawyGorny(element, viewport, oczekiwanyTekst, opis = "") {
  assert.ok(element, `Brak napisu "${oczekiwanyTekst}" (${opis})`);
  assert.equal(element.str, oczekiwanyTekst);
  assert.ok(element.m[0] > 10 && element.m[0] < 12, `Oczekiwano prostego tekstu ~11pt, m[0]=${element.m[0]} (${opis})`);
  assert.ok(Math.abs(element.m[1]) < 0.1, `Oczekiwano tekstu poziomego, m[1]=${element.m[1]} (${opis})`);
  assert.ok(element.m[3] < -10 && element.m[3] > -12, `Oczekiwano tekstu nieodwroconego, m[3]=${element.m[3]} (${opis})`);

  const odPrawej = viewport.width - (element.x + element.width);
  assert.ok(odPrawej > 20 && odPrawej < 45, `Odleglosc od prawej krawedzi=${odPrawej} (${opis})`);
  assert.ok(element.y > 28 && element.y < 60, `Odleglosc bazowej od gornej krawedzi=${element.y} (${opis})`);
}

test("brak zmian przy pustym lp i szary=false", async () => {
  const doc = await stworzKolorowyPdf();
  const przed = await doc.save();
  const zaladowany = await PDFDocument.load(przed);
  await pieczetuj(PDFLib, zaladowany, { lp: "", szary: false });
  const po = await zaladowany.save();

  const refDoc = await PDFDocument.load(przed);
  const poDoc = await PDFDocument.load(po);
  assert.equal(poDoc.getPageCount(), refDoc.getPageCount());
  assert.equal(poDoc.getPage(0).node.get(PDFName.of("Group")), undefined);
  assert.equal(tekstStrumieniStrony(poDoc, poDoc.getPage(0)), tekstStrumieniStrony(refDoc, refDoc.getPage(0)));
});

test("szary=true dodaje grupe RGB, ExtGState /Color, chroni przed wyciekiem CTM i zachowuje tekst wektorowy", async () => {
  const doc = await stworzKolorowyPdf();
  // Symulujemy niezamkniety operator cm zmieniajacy CTM na koncu tresci strony 1
  doc.getPage(0).pushOperators(concatTransformationMatrix(0.5, 0, 0, 0.5, 100, 100));

  await pieczetuj(PDFLib, doc, { lp: "7/2026", szary: true });
  const bytes = await doc.save();
  const po = await PDFDocument.load(bytes);

  for (const strona of po.getPages()) {
    const group = strona.node.lookup(PDFName.of("Group"), PDFDict);
    assert.equal(group.lookup(PDFName.of("S")), PDFName.of("Transparency"));
    assert.equal(group.lookup(PDFName.of("CS")), PDFName.of("DeviceRGB"));

    const res = strona.node.Resources();
    const gsDict = res.lookup(PDFName.of("ExtGState"), PDFDict);
    const maTrybSzary = gsDict.values().some((v) => {
      const d = po.context.lookup(v);
      const bm = d instanceof PDFDict ? d.lookup(PDFName.of("BM")) : undefined;
      return bm === PDFName.of("Color") || bm === PDFName.of("Saturation");
    });
    assert.ok(maTrybSzary, "Brak ExtGState z /BM /Color lub /Saturation");
  }

  // Kolejnosc na stronie 1: nakladka szara (gs) przed czerwonym kolorem pieczeci (0.85 0 0 rg)
  const strumien1 = tekstStrumieniStrony(po, po.getPage(0));
  const idxGs = strumien1.indexOf(" gs");
  const idxCzerwony = strumien1.indexOf("0.85 0 0 rg");
  assert.ok(idxGs > -1 && idxCzerwony > idxGs, "Czerwony lp musi byc rysowany po warstwie szarej");

  // Po warstwie szarej nie ma juz wypelnien: numer lezy na tresci bez bialego tla
  const poSzarym = strumien1.slice(strumien1.indexOf("Q", idxGs));
  assert.ok(!/\bre\b|1 1 1 rg/.test(poSzarym), "Numer lp nie moze miec tla");

  // Wektorowy tekst nadal wybieralny, a numer lp w prawym gornym rogu mimo wycieku CTM
  const s1 = await odczytajStronePdfjs(bytes, 1);
  assert.ok(s1.elementy.some((e) => e.str.includes("Tresc strony 1")));
  sprawdzPrawyGorny(s1.elementy.find((e) => e.str === "7/2026"), s1.viewport, "7/2026", "wyciek CTM");

  const s2 = await odczytajStronePdfjs(bytes, 2);
  assert.ok(s2.elementy.some((e) => e.str.includes("Tresc strony 2")));
  assert.equal(s2.elementy.find((e) => e.str === "7/2026"), undefined, "lp nie moze pojawic sie na stronie 2");
});

test("lp znajduje sie w wizualnym prawym gornym rogu dla wszystkich obrotow (0, 90, 180, 270, ujemne, dziedziczone)", async () => {
  const przypadki = [
    { obrot: 0, dziedziczObrot: false },
    { obrot: 90, dziedziczObrot: false },
    { obrot: 180, dziedziczObrot: false },
    { obrot: 270, dziedziczObrot: false },
    { obrot: -90, dziedziczObrot: false },
    { obrot: -180, dziedziczObrot: false },
    { obrot: -270, dziedziczObrot: false },
    { obrot: 90, dziedziczObrot: true },
    { obrot: 180, dziedziczObrot: true },
    { obrot: 270, dziedziczObrot: true },
  ];

  for (const { obrot, dziedziczObrot } of przypadki) {
    const doc = await stworzKolorowyPdf({ obrot, dziedziczObrot });
    await pieczetuj(PDFLib, doc, { lp: "NR-99", szary: true });
    const bytes = await doc.save();

    const s1 = await odczytajStronePdfjs(bytes, 1);
    sprawdzPrawyGorny(
      s1.elementy.find((e) => e.str === "NR-99"),
      s1.viewport,
      "NR-99",
      `obrot=${obrot}, dziedzicz=${dziedziczObrot}`
    );
    const s2 = await odczytajStronePdfjs(bytes, 2);
    assert.equal(s2.elementy.find((e) => e.str === "NR-99"), undefined);
  }
});

test("CropBox z niezerowym poczatkiem i roznymi obrotami", async () => {
  const cropBox = { x: 80, y: 120, width: 400, height: 600 };
  for (const obrot of [0, 90, 180, 270]) {
    const doc = await stworzKolorowyPdf({ obrot, cropBox, dwieStrony: false });
    await pieczetuj(PDFLib, doc, { lp: "CB-12", szary: true });
    const bytes = await doc.save();

    const s1 = await odczytajStronePdfjs(bytes, 1);
    sprawdzPrawyGorny(
      s1.elementy.find((e) => e.str === "CB-12"),
      s1.viewport,
      "CB-12",
      `CropBox obrot=${obrot}`
    );
  }
});

test("sanityzacja lp: usuniecie znakow spoza WinAnsi oraz limit 12 znakow", async () => {
  const doc = await stworzKolorowyPdf({ dwieStrony: false });
  await pieczetuj(PDFLib, doc, { lp: "ą1ć2ę3ł4ń5ó6ś7ź8ż9😀0123456", szary: false });
  const bytes = await doc.save();
  const s1 = await odczytajStronePdfjs(bytes, 1);
  const el = s1.elementy.find((e) => e.str === "12345ó678901");
  sprawdzPrawyGorny(el, s1.viewport, "12345ó678901", "sanityzacja WinAnsi + limit 12");

  // Samo nie-WinAnsi przy szary=false nie powinno rzucac ani modyfikowac dokumentu
  const doc2 = await stworzKolorowyPdf({ dwieStrony: false });
  const przed = tekstStrumieniStrony(doc2, doc2.getPage(0));
  await pieczetuj(PDFLib, doc2, { lp: "日本語😀", szary: false });
  assert.equal(tekstStrumieniStrony(doc2, doc2.getPage(0)), przed);
});

test("strona bez Contents oraz strona z tablica Contents", async () => {
  // 1. Strona bez wpisu /Contents
  const pustyDoc = await PDFDocument.create();
  const p = pustyDoc.addPage([595, 842]);
  p.node.delete(PDFName.of("Contents"));
  await pieczetuj(PDFLib, pustyDoc, { lp: "PUSTA", szary: true });
  const bytes1 = await pustyDoc.save();
  const s1 = await odczytajStronePdfjs(bytes1, 1);
  sprawdzPrawyGorny(s1.elementy.find((e) => e.str === "PUSTA"), s1.viewport, "PUSTA", "bez Contents");

  // 2. Strona z tablica dwoch strumieni w /Contents
  const tabDoc = await PDFDocument.create();
  const font = await tabDoc.embedFont(StandardFonts.Helvetica);
  await font.embed();
  const strona = tabDoc.addPage([595, 842]);
  const fk = strona.node.newFontDictionary(font.name, font.ref);
  const sA = tabDoc.context.register(tabDoc.context.contentStream([
    PDFLib.beginText(), PDFLib.setFontAndSize(fk, 14), PDFLib.setTextMatrix(1, 0, 0, 1, 50, 700),
    PDFLib.showText(font.encodeText("Strumien A")), PDFLib.endText(),
  ]));
  const sB = tabDoc.context.register(tabDoc.context.contentStream([
    PDFLib.beginText(), PDFLib.setFontAndSize(fk, 14), PDFLib.setTextMatrix(1, 0, 0, 1, 50, 650),
    PDFLib.showText(font.encodeText("Strumien B")), PDFLib.endText(),
  ]));
  strona.node.set(PDFName.of("Contents"), tabDoc.context.obj([sA, sB]));

  await pieczetuj(PDFLib, tabDoc, { lp: "TAB-2", szary: true });
  const bytes2 = await tabDoc.save();
  const s2 = await odczytajStronePdfjs(bytes2, 1);
  assert.ok(s2.elementy.some((e) => e.str.includes("Strumien A")));
  assert.ok(s2.elementy.some((e) => e.str.includes("Strumien B")));
  sprawdzPrawyGorny(s2.elementy.find((e) => e.str === "TAB-2"), s2.viewport, "TAB-2", "tablica Contents");
});

test("dziedziczone Resources z rodzica nie sa modyfikowane", async () => {
  async function stworzZDziedziczonymiZasobami() {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    await font.embed();
    const p1 = doc.addPage([595, 842]);
    const p2 = doc.addPage([595, 842]);

    const wspolneZasoby = doc.context.obj({ Font: { F1: font.ref } });
    doc.catalog.Pages().set(PDFName.of("Resources"), wspolneZasoby);
    p1.node.delete(PDFName.of("Resources"));
    p2.node.delete(PDFName.of("Resources"));

    const s1 = doc.context.register(doc.context.contentStream([
      PDFLib.beginText(), PDFLib.setFontAndSize(PDFName.of("F1"), 14), PDFLib.setTextMatrix(1, 0, 0, 1, 50, 500),
      PDFLib.showText(font.encodeText("Dziedziczony 1")), PDFLib.endText(),
    ]));
    const s2 = doc.context.register(doc.context.contentStream([
      PDFLib.beginText(), PDFLib.setFontAndSize(PDFName.of("F1"), 14), PDFLib.setTextMatrix(1, 0, 0, 1, 50, 500),
      PDFLib.showText(font.encodeText("Dziedziczony 2")), PDFLib.endText(),
    ]));
    p1.node.set(PDFName.of("Contents"), s1);
    p2.node.set(PDFName.of("Contents"), s2);
    return { doc, wspolneZasoby };
  }

  // Tylko lp na stronie 1 - rodzic i strona 2 pozostaja bez zmian
  const { doc: d1, wspolneZasoby: res1 } = await stworzZDziedziczonymiZasobami();
  await pieczetuj(PDFLib, d1, { lp: "A1", szary: false });
  assert.equal(res1.lookup(PDFName.of("Font"), PDFDict).keys().length, 1);
  assert.equal(res1.get(PDFName.of("ExtGState")), undefined);
  assert.equal(d1.getPage(1).node.get(PDFName.of("Resources")), undefined);
  const b1 = await d1.save();
  const r1p1 = await odczytajStronePdfjs(b1, 1);
  const r1p2 = await odczytajStronePdfjs(b1, 2);
  assert.ok(r1p1.elementy.some((e) => e.str.includes("Dziedziczony 1")));
  assert.ok(r1p2.elementy.some((e) => e.str.includes("Dziedziczony 2")));
  sprawdzPrawyGorny(r1p1.elementy.find((e) => e.str === "A1"), r1p1.viewport, "A1", "dziedziczone lp");

  // szary=true + lp - rodzic nadal niemodyfikowany
  const { doc: d2, wspolneZasoby: res2 } = await stworzZDziedziczonymiZasobami();
  await pieczetuj(PDFLib, d2, { lp: "A2", szary: true });
  assert.equal(res2.lookup(PDFName.of("Font"), PDFDict).keys().length, 1);
  assert.equal(res2.get(PDFName.of("ExtGState")), undefined);
  const b2 = await d2.save();
  const r2p1 = await odczytajStronePdfjs(b2, 1);
  sprawdzPrawyGorny(r2p1.elementy.find((e) => e.str === "A2"), r2p1.viewport, "A2", "dziedziczone szary+lp");
});

test("adnotacje: splaszczanie formularza, adnotacji z /AP i odbarwianie /C oraz /IC", async () => {
  const doc = await stworzKolorowyPdf({ dwieStrony: false });
  const strona = doc.getPage(0);

  // 1. Pole formularza AcroForm z kolorowym tlem i tekstem
  const form = doc.getForm();
  const pole = form.createTextField("uwaga");
  pole.setText("Pole kolorowe");
  pole.addToPage(strona, {
    x: 50, y: 200, width: 180, height: 30,
    backgroundColor: rgb(1, 0.9, 0.2), textColor: rgb(0.9, 0, 0), borderColor: rgb(0, 0, 0.9),
  });

  // 2. Adnotacja nieformularzowa (/Square) ze strumieniem wygladu /AP /N
  const apStream = doc.context.formXObject(
    [setFillingRgbColor(0, 0.8, 0), rectangle(0, 0, 60, 40), fill()],
    { BBox: doc.context.obj([0, 0, 60, 40]) }
  );
  const apRef = doc.context.register(apStream);
  const annotZAp = doc.context.register(doc.context.obj({
    Type: "Annot", Subtype: "Square", Rect: [300, 200, 360, 240], AP: { N: apRef },
  }));
  strona.node.addAnnot(annotZAp);

  // 3. Adnotacja bez /AP z kolorami /C i /IC
  const annotBezAp = doc.context.register(doc.context.obj({
    Type: "Annot", Subtype: "Square", Rect: [400, 200, 460, 240], C: [1, 0, 0], IC: [0, 1, 0],
  }));
  strona.node.addAnnot(annotBezAp);

  await pieczetuj(PDFLib, doc, { lp: "AD-1", szary: true });
  const bytes = await doc.save();
  const po = await PDFDocument.load(bytes);
  const p = po.getPage(0);

  // Zostaje tylko adnotacja bez /AP, ze zdesaturowanymi tablicami /C i /IC (1-elementowe DeviceGray)
  const annots = p.node.Annots();
  assert.equal(annots.size(), 1);
  const pozostala = annots.lookup(0, PDFDict);
  const cArr = pozostala.lookup(PDFName.of("C"), PDFArray);
  const icArr = pozostala.lookup(PDFName.of("IC"), PDFArray);
  assert.equal(cArr.size(), 1);
  assert.equal(icArr.size(), 1);
  assert.ok(Math.abs(cArr.lookup(0, PDFNumber).asNumber() - 0.3) < 0.01);
  assert.ok(Math.abs(icArr.lookup(0, PDFNumber).asNumber() - 0.59) < 0.01);

  // Splaszczone XObjecty adnotacji zostaly wywolane przed nakladka szara
  const strumien = tekstStrumieniStrony(po, p);
  assert.ok(strumien.includes(" Do"), "Splaszczona adnotacja powinna byc wywolana operatorem Do");
  assert.ok(strumien.lastIndexOf(" Do") < strumien.indexOf(" gs"), "Adnotacje musza byc pod warstwa szara");
});

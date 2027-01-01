// Pieczętowanie PDF: konwersja do skali szarości bez rasteryzacji oraz czerwony numer lp.

const MARGINES = (10 * 72) / 25.4; // ~10 mm w punktach PDF
const ROZMIAR_CZCIONKI = 16;
const PAD_X = 4;
const PAD_Y = 3;

const WINANSI_DODATKOWE = new Set([
  0x20ac, 0x201a, 0x0192, 0x201e, 0x2026, 0x2020, 0x2021, 0x02c6, 0x2030,
  0x0160, 0x2039, 0x0152, 0x017d, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022,
  0x2013, 0x2014, 0x02dc, 0x2122, 0x0161, 0x203a, 0x0153, 0x017e, 0x0178,
]);

function oczyscLp(tekst) {
  return Array.from(String(tekst ?? ""))
    .filter((zn) => {
      const cp = zn.codePointAt(0);
      return (
        (cp >= 0x20 && cp <= 0x7e) ||
        (cp >= 0xa0 && cp <= 0xff && cp !== 0xad) ||
        WINANSI_DODATKOWE.has(cp)
      );
    })
    .slice(0, 12)
    .join("");
}

function widocznyObszar(strona) {
  const m = strona.getMediaBox();
  const c = strona.getCropBox();
  const x0 = Math.max(m.x, c.x);
  const y0 = Math.max(m.y, c.y);
  const x1 = Math.min(m.x + m.width, c.x + c.width);
  const y1 = Math.min(m.y + m.height, c.y + c.height);
  return x1 > x0 && y1 > y0 ? { x: x0, y: y0, width: x1 - x0, height: y1 - y0 } : m;
}

function pelnyObszar(strona) {
  const m = strona.getMediaBox();
  const c = strona.getCropBox();
  const x0 = Math.min(m.x, c.x);
  const y0 = Math.min(m.y, c.y);
  const x1 = Math.max(m.x + m.width, c.x + c.width);
  const y1 = Math.max(m.y + m.height, c.y + c.height);
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

function macierzWizualna(obszar, kat) {
  const { x, y, width: w, height: h } = obszar;
  const x1 = x + w;
  const y1 = y + h;
  if (kat === 90) return { macierz: [0, 1, -1, 0, x1, y], szer: h, wys: w };
  if (kat === 180) return { macierz: [-1, 0, 0, -1, x1, y1], szer: w, wys: h };
  if (kat === 270) return { macierz: [0, -1, 1, 0, x, y1], szer: h, wys: w };
  return { macierz: [1, 0, 0, 1, x, y], szer: w, wys: h };
}

function izolujZasoby(strona, ctx, { PDFName, PDFDict }) {
  const attr = strona.node.getInheritableAttribute(PDFName.of("Resources"));
  const orig = attr ? ctx.lookup(attr) : undefined;
  const res = orig instanceof PDFDict ? orig.clone(ctx) : ctx.obj({});
  for (const nazwa of ["Font", "XObject", "ExtGState"]) {
    const klucz = PDFName.of(nazwa);
    const pod = ctx.lookup(res.get(klucz));
    res.set(klucz, pod instanceof PDFDict ? pod.clone(ctx) : ctx.obj({}));
  }
  strona.node.set(PDFName.of("Resources"), res);
  return res;
}

function owinTresc(strona, ctx, { PDFName, PDFArray, PDFStream, PDFRef }) {
  const raw = strona.node.get(PDFName.of("Contents"));
  if (raw) {
    const obj = ctx.lookup(raw);
    const qRef = ctx.getPushGraphicsStateContentStream();
    const QRef = ctx.getPopGraphicsStateContentStream();
    if (obj instanceof PDFStream) {
      const ref = raw instanceof PDFRef ? raw : ctx.register(obj);
      strona.node.set(PDFName.of("Contents"), ctx.obj([qRef, ref, QRef]));
    } else if (obj instanceof PDFArray && obj.size() > 0) {
      const arr = ctx.obj([qRef]);
      for (let i = 0; i < obj.size(); i++) arr.push(obj.get(i));
      arr.push(QRef);
      strona.node.set(PDFName.of("Contents"), arr);
    }
  }
  strona.contentStream = undefined;
  strona.contentStreamRef = undefined;
}

function dodajStrumien(strona, ctx, ops, { PDFName, PDFArray, PDFStream, PDFRef }) {
  const ref = ctx.register(ctx.contentStream(ops));
  const raw = strona.node.get(PDFName.of("Contents"));
  if (!raw) {
    strona.node.set(PDFName.of("Contents"), ctx.obj([ref]));
  } else {
    const obj = ctx.lookup(raw);
    if (obj instanceof PDFArray) {
      const arr = raw instanceof PDFRef ? obj.clone(ctx) : obj;
      arr.push(ref);
      if (raw instanceof PDFRef) strona.node.set(PDFName.of("Contents"), arr);
    } else if (obj instanceof PDFStream) {
      const stary = raw instanceof PDFRef ? raw : ctx.register(obj);
      strona.node.set(PDFName.of("Contents"), ctx.obj([stary, ref]));
    } else {
      strona.node.set(PDFName.of("Contents"), ctx.obj([ref]));
    }
  }
  strona.contentStream = undefined;
  strona.contentStreamRef = undefined;
}

function odbarwTabliceKoloru(dict, klucz, ctx, { PDFName, PDFArray, PDFNumber }) {
  const arr = ctx.lookup(dict.get(PDFName.of(klucz)));
  if (!(arr instanceof PDFArray)) return;
  const n = arr.size();
  if (n !== 3 && n !== 4) return;
  const skl = [];
  for (let i = 0; i < n; i++) {
    const num = ctx.lookup(arr.get(i));
    if (!(num instanceof PDFNumber)) return;
    skl.push(num.asNumber());
  }
  const lum =
    n === 3
      ? 0.3 * skl[0] + 0.59 * skl[1] + 0.11 * skl[2]
      : (0.3 * (1 - skl[0]) + 0.59 * (1 - skl[1]) + 0.11 * (1 - skl[2])) * (1 - skl[3]);
  dict.set(PDFName.of(klucz), ctx.obj([lum]));
}

function obsluzAdnotacje(strona, res, ctx, PDFLib) {
  const {
    PDFName, PDFDict, PDFArray, PDFNumber, PDFStream, PDFRef,
    pushGraphicsState, popGraphicsState, concatTransformationMatrix, drawObject,
  } = PDFLib;
  const annots = strona.node.Annots();
  if (!annots || annots.size() === 0) return;

  const ops = [];
  const pozostale = [];
  let zmieniono = false;

  for (let i = 0; i < annots.size(); i++) {
    const raw = annots.get(i);
    const annot = ctx.lookup(raw);
    if (!(annot instanceof PDFDict)) {
      pozostale.push(raw);
      continue;
    }

    const flagiObj = ctx.lookup(annot.get(PDFName.of("F")));
    const flagi = flagiObj instanceof PDFNumber ? flagiObj.asNumber() : 0;
    const ukryta = (flagi & 2) !== 0 || (flagi & 32) !== 0;
    const czyLink = ctx.lookup(annot.get(PDFName.of("Subtype"))) === PDFName.of("Link");

    const ap = ctx.lookup(annot.get(PDFName.of("AP")));
    let nRaw = ap instanceof PDFDict ? ap.get(PDFName.of("N")) : undefined;
    let nObj = nRaw ? ctx.lookup(nRaw) : undefined;
    if (nObj instanceof PDFDict) {
      const asObj = ctx.lookup(annot.get(PDFName.of("AS")));
      if (asObj instanceof PDFName && nObj.has(asObj)) {
        nRaw = nObj.get(asObj);
        nObj = ctx.lookup(nRaw);
      } else {
        const wpis = nObj.entries().find(([, v]) => ctx.lookup(v) instanceof PDFStream);
        nRaw = wpis?.[1];
        nObj = nRaw ? ctx.lookup(nRaw) : undefined;
      }
    }

    if (nObj instanceof PDFStream) {
      if (!ukryta) {
        const rectArr = ctx.lookup(annot.get(PDFName.of("Rect")));
        if (rectArr instanceof PDFArray && rectArr.size() === 4) {
          const rect = rectArr.asRectangle();
          if (rect.width > 0 && rect.height > 0) {
            if (!nObj.dict.has(PDFName.of("Type"))) nObj.dict.set(PDFName.of("Type"), PDFName.of("XObject"));
            if (!nObj.dict.has(PDFName.of("Subtype"))) nObj.dict.set(PDFName.of("Subtype"), PDFName.of("Form"));
            const bboxArr = ctx.lookup(nObj.dict.get(PDFName.of("BBox")));
            const bbox =
              bboxArr instanceof PDFArray && bboxArr.size() === 4
                ? bboxArr.asRectangle()
                : { x: 0, y: 0, width: rect.width, height: rect.height };
            const matArr = ctx.lookup(nObj.dict.get(PDFName.of("Matrix")));
            const m =
              matArr instanceof PDFArray && matArr.size() >= 6
                ? [0, 1, 2, 3, 4, 5].map((k) => {
                    const num = ctx.lookup(matArr.get(k));
                    return num instanceof PDFNumber ? num.asNumber() : k === 0 || k === 3 ? 1 : 0;
                  })
                : [1, 0, 0, 1, 0, 0];
            const rogi = [
              [bbox.x, bbox.y],
              [bbox.x + bbox.width, bbox.y],
              [bbox.x, bbox.y + bbox.height],
              [bbox.x + bbox.width, bbox.y + bbox.height],
            ].map(([px, py]) => [m[0] * px + m[2] * py + m[4], m[1] * px + m[3] * py + m[5]]);
            const tx0 = Math.min(...rogi.map((p) => p[0]));
            const tx1 = Math.max(...rogi.map((p) => p[0]));
            const ty0 = Math.min(...rogi.map((p) => p[1]));
            const ty1 = Math.max(...rogi.map((p) => p[1]));
            const tw = tx1 - tx0;
            const th = ty1 - ty0;
            if (tw > 0 && th > 0) {
              const sx = rect.width / tw;
              const sy = rect.height / th;
              const apRef = nRaw instanceof PDFRef ? nRaw : ctx.register(nObj);
              const xobjDict = res.lookup(PDFName.of("XObject"), PDFDict);
              const xobjKey = xobjDict.uniqueKey("Annot");
              xobjDict.set(xobjKey, apRef);
              ops.push(
                pushGraphicsState(),
                concatTransformationMatrix(sx, 0, 0, sy, rect.x - sx * tx0, rect.y - sy * ty0),
                drawObject(xobjKey),
                popGraphicsState()
              );
            }
          }
        }
        zmieniono = true;
        if (czyLink) {
          annot.delete(PDFName.of("AP"));
          odbarwTabliceKoloru(annot, "C", ctx, PDFLib);
          pozostale.push(raw);
        }
      } else {
        pozostale.push(raw);
      }
    } else {
      // Adnotacje bez strumienia wyglądu (/AP) (np. /RC, ikony przeglądarki, 3D/multimedia) mają odbarwiane tylko /C i /IC i nie mogą być w pełni spłaszczone.
      odbarwTabliceKoloru(annot, "C", ctx, PDFLib);
      odbarwTabliceKoloru(annot, "IC", ctx, PDFLib);
      pozostale.push(raw);
    }
  }

  if (ops.length > 0) dodajStrumien(strona, ctx, ops, PDFLib);
  if (zmieniono) {
    if (pozostale.length === 0) strona.node.delete(PDFName.of("Annots"));
    else strona.node.set(PDFName.of("Annots"), ctx.obj(pozostale));
  }
}

export async function pieczetuj(PDFLib, doc, { lp = "", szary = false } = {}) {
  const tekst = oczyscLp(lp);
  if (!szary && !tekst) return;

  const strony = doc.getPages();
  if (strony.length === 0) return;

  const {
    PDFName, PDFDict, StandardFonts,
    pushGraphicsState, popGraphicsState, setGraphicsState,
    setFillingRgbColor, rectangle, fill, concatTransformationMatrix,
    beginText, endText, setFontAndSize, setTextMatrix, showText,
  } = PDFLib;
  const ctx = doc.context;
  let zasobyStron = null;

  if (szary) {
    zasobyStron = strony.map((strona) => {
      owinTresc(strona, ctx, PDFLib);
      return izolujZasoby(strona, ctx, PDFLib);
    });

    if (doc.catalog.AcroForm()) {
      try {
        doc.getForm().flatten();
      } catch {
        // Pomijamy błędy spłaszczania nietypowych pól formularza (np. podpisy)
      }
      for (const strona of strony) {
        strona.contentStream = undefined;
        strona.contentStreamRef = undefined;
      }
    }

    const gsRef = ctx.register(ctx.obj({ Type: "ExtGState", BM: "Color", ca: 1, CA: 1 }));

    for (let i = 0; i < strony.length; i++) {
      const strona = strony[i];
      const res = zasobyStron[i];
      obsluzAdnotacje(strona, res, ctx, PDFLib);

      strona.node.set(
        PDFName.of("Group"),
        ctx.obj({ Type: "Group", S: "Transparency", CS: "DeviceRGB" })
      );

      const gsDict = res.lookup(PDFName.of("ExtGState"), PDFDict);
      const gsKey = gsDict.uniqueKey("Szary");
      gsDict.set(gsKey, gsRef);

      const obszar = pelnyObszar(strona);
      dodajStrumien(
        strona,
        ctx,
        [
          pushGraphicsState(),
          setGraphicsState(gsKey),
          setFillingRgbColor(1, 1, 1),
          rectangle(obszar.x, obszar.y, obszar.width, obszar.height),
          fill(),
          popGraphicsState(),
        ],
        PDFLib
      );
    }
  }

  if (tekst) {
    const strona = strony[0];
    const res = szary
      ? zasobyStron[0]
      : (owinTresc(strona, ctx, PDFLib), izolujZasoby(strona, ctx, PDFLib));

    const czcionka = await doc.embedFont(StandardFonts.HelveticaBold);
    await czcionka.embed();
    const fontDict = res.lookup(PDFName.of("Font"), PDFDict);
    const fontKey = fontDict.uniqueKey("Lp");
    fontDict.set(fontKey, czcionka.ref);

    const rawKat = strona.getRotation().angle;
    const kat = (((Math.round(rawKat / 90) * 90) % 360) + 360) % 360;
    const { macierz, szer, wys } = macierzWizualna(widocznyObszar(strona), kat);

    const szerTekstu = czcionka.widthOfTextAtSize(tekst, ROZMIAR_CZCIONKI);
    const wysBezDolnych = czcionka.heightAtSize(ROZMIAR_CZCIONKI, { descender: false });
    const wysPelna = czcionka.heightAtSize(ROZMIAR_CZCIONKI);
    const dolne = wysPelna - wysBezDolnych;

    const boxW = szerTekstu + 2 * PAD_X;
    const boxH = wysPelna + 2 * PAD_Y;
    const boxX = szer - MARGINES - boxW;
    const boxY = wys - MARGINES - boxH;
    const textX = boxX + PAD_X;
    const textY = boxY + PAD_Y + dolne;

    dodajStrumien(
      strona,
      ctx,
      [
        pushGraphicsState(),
        concatTransformationMatrix(...macierz),
        setFillingRgbColor(1, 1, 1),
        rectangle(boxX, boxY, boxW, boxH),
        fill(),
        beginText(),
        setFillingRgbColor(0.85, 0, 0),
        setFontAndSize(fontKey, ROZMIAR_CZCIONKI),
        setTextMatrix(1, 0, 0, 1, textX, textY),
        showText(czcionka.encodeText(tekst)),
        endText(),
        popGraphicsState(),
      ],
      PDFLib
    );
  }
}

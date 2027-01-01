// Wyciąg PKO (PDF) → operacje. Kwoty w groszach. Bez DOM, działa też w Node.
import { czysty, komorkaMd, wierszeStrony } from "./pdfmd.mjs";

const DATA = /^(\d\d)\.(\d\d)\.(\d{4})$/;
const KWOTA = /^-?\d{1,3}(?: ?\d{3})*,\d\d$/;
const iso = (s) => s.replace(DATA, "$3-$2-$1");
export const grosze = (s) => {
  const t = czysty(s).replace("−", "-");
  if (!KWOTA.test(t)) throw new Error(`Nieczytelna kwota: ${s}`);
  return Number(t.replace(/[ ,]/g, ""));
};
export const zl = (g) => `${g < 0 ? "-" : ""}${Math.floor(Math.abs(g) / 100)},${String(Math.abs(g) % 100).padStart(2, "0")}`;

export function czytajWyciag(strony) {
  const wiersze = strony.map((s) => wierszeStrony(s, 4));
  const calosc = wiersze.flat().map((w) => w.komorki.map((k) => k.str).join(" ")).join("\n");
  const pole = (wzor, nazwa) => {
    const m = calosc.match(wzor);
    if (!m) throw new Error(`To nie wygląda na wyciąg PKO (brak pola: ${nazwa}).`);
    return m;
  };
  const [, od, doDnia] = pole(/za okres (\d\d\.\d\d\.\d{4}) ?- ?(\d\d\.\d\d\.\d{4})/, "okres");
  const nr = pole(/Nr: ?(\d+\/\d{4})/, "numer")[1];
  const konto = pole(/Nr rachunku\/karty: ?([\d ]{26,})/, "rachunek")[1].replace(/ /g, "");
  const saldoPocz = grosze(pole(/Saldo poprzednie (-?[\d ]+,\d\d)/, "saldo poprzednie")[1]);

  const operacje = [];
  let saldoKon = null;
  for (const strona of wiersze) {
    let tabela = false;
    for (const w of strona) {
      const tekst = w.komorki.map((k) => k.str).join(" ");
      if (/^Data operacji Identyfikator/.test(tekst)) { tabela = true; continue; }
      if (!tabela || /^Data waluty Opis operacji$/.test(tekst)) continue;
      const koniec = tekst.match(/^Saldo (do przeniesienia|końcowe) (-?[\d ]+,\d\d)$/);
      if (koniec) {
        if (koniec[1] === "końcowe") saldoKon = grosze(koniec[2]);
        tabela = false;
        continue;
      }
      const lewa = w.komorki.filter((k) => k.x < 400);
      const kwoty = w.komorki.filter((k) => k.x >= 400).map((k) => k.str);
      const data = lewa[0]?.x < 100 && DATA.test(lewa[0].str) ? iso(lewa.shift().str) : "";
      if (data && kwoty.length === 2 && kwoty.every((k) => KWOTA.test(k))) {
        operacje.push({
          nr: `${nr}-${operacje.length + 1}`, wyciag: nr, data, data_waluty: "",
          id: lewa.filter((k) => k.x < 215).map((k) => k.str).join(" "),
          typ: lewa.filter((k) => k.x >= 215).map((k) => k.str).join(" "),
          kwota: grosze(kwoty[0]), saldo: grosze(kwoty[1]), opis: "",
        });
        continue;
      }
      const o = operacje.at(-1);
      if (!o) throw new Error("Nie umiem odczytać tabeli operacji w tym wyciągu.");
      let opis = w.komorki.map((k) => k.str);
      if (data) {
        if (o.data_waluty) throw new Error(`Nie umiem odczytać operacji po ${o.nr}.`);
        o.data_waluty = data;
        opis = opis.slice(1);
      }
      o.opis = czysty(`${o.opis} ${opis.join(" ")}`);
    }
  }
  if (saldoKon === null) {
    const m = calosc.match(/Saldo końcowe (-?[\d ]+,\d\d)/);
    if (!m) throw new Error("Wyciąg jest niepełny: brak salda końcowego.");
    saldoKon = grosze(m[1]);
  }
  let saldo = saldoPocz;
  for (const o of operacje) {
    saldo += o.kwota;
    if (saldo !== o.saldo) throw new Error(`Saldo nie zgadza się przy operacji ${o.nr}: wyliczone ${zl(saldo)}, na wyciągu ${zl(o.saldo)}.`);
  }
  if (saldo !== saldoKon) throw new Error(`Saldo końcowe nie zgadza się: wyliczone ${zl(saldo)}, na wyciągu ${zl(saldoKon)}.`);
  return { bank: "PKO", nr, konto, od: iso(od), do: iso(doDnia), saldo_poczatkowe: saldoPocz, saldo_koncowe: saldoKon, operacje };
}

/** Łączy wyciągi jednego rachunku po kolei. `luki` mówi, między którymi czegoś brakuje. */
export function polaczWyciagi(wyciagi) {
  if (new Set(wyciagi.map((w) => w.konto)).size > 1) throw new Error("Wyciągi są z różnych rachunków.");
  const po = [...new Map(wyciagi.map((w) => [w.nr, w])).values()]
    .sort((a, b) => a.od.localeCompare(b.od) || parseInt(a.nr, 10) - parseInt(b.nr, 10));
  if (!po.length) throw new Error("Brak wyciągów.");
  const luki = [];
  po.slice(1).forEach((w, i) => {
    if (w.saldo_poczatkowe !== po[i].saldo_koncowe) luki.push(`Między wyciągiem ${po[i].nr} a ${w.nr} saldo się nie zgadza, pewnie brakuje wyciągu.`);
  });
  return {
    operacje: po.flatMap((w) => w.operacje), luki,
    okres: { od: po[0].od, do: po.at(-1).do },
    saldo_poczatkowe: po[0].saldo_poczatkowe, saldo_koncowe: po.at(-1).saldo_koncowe,
  };
}

export function wyciagMd(w) {
  return [`# Wyciąg ${w.nr}, ${w.od} - ${w.do}`, "", "| nr | data | typ | kwota | opis |", "|---|---|---|---|---|",
    ...w.operacje.map((o) => `| ${[o.nr, o.data, o.typ, zl(o.kwota), o.opis].map(komorkaMd).join(" | ")} |`)].join("\n");
}

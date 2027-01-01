import test from "node:test";
import assert from "node:assert/strict";
import { czytajWyciag, polaczWyciagi, wyciagMd, grosze, zl } from "../wyciag.mjs";
import { numerKsef, pdfMd } from "../pdfmd.mjs";

const i = (x, y, str, w = str.length * 4) => ({ x, y, str, w });
const KONTO = "11 2222 3333 4444 5555 6666 7777";
const naglowek = (nr, y = 679) => [i(62, 792, "WYCIĄG za okres 01.03.2030 - 31.03.2030", 173), i(62, 781, `Nr: ${nr}`), i(62, y, "Nr rachunku/karty:", 62), i(126, y, KONTO, 150)];
const tabela = (y) => [i(62, y, "Data operacji", 49), i(122, y, "Identyfikator operacji", 78), i(221, y, "TYP OPERACJI", 51), i(432, y, "Kwota operacji", 54), i(549, y, "Saldo", 21),
  i(62, y - 17, "Data waluty", 44), i(122, y - 17, "Opis operacji", 48)];
const op = (y, data, id, typ, kwota, saldo, opis) => [i(62, y, data, 41), i(122, y, id, 78), i(221, y, typ, 98), i(461, y, kwota, 25), i(534, y, saldo, 36), i(62, y - 17, data, 41), ...opis];
export const strony = (nr = "3/2030", saldo2 = "1 360,00") => [
  { items: [...naglowek(nr), i(424, 508, "Saldo poprzednie", 62), i(534, 508, "1 000,00", 36), ...tabela(491),
    ...op(456, "04.03.2030", "1000FE1", "PRZELEW PRZYCHODZĄCY", "450,00", "1 450,00", [i(122, 439, "składka roczna Zenobiusz", 100), i(122, 431, "Wymyślony", 40), i(170, 431, "Data dokumentu:", 60),
      i(122, 422, "04.03.2030", 41)]), i(405, 106, "Saldo do przeniesienia", 81), i(534, 106, "1 450,00", 36), i(62, 48, "Niniejszy dokument nie jest dowodem", 300)] },
  { items: [i(411, 730, "Saldo z przeniesienia", 75), i(534, 730, "1 450,00", 36), ...tabela(713),
    ...op(679, "07.03.2030", "1000MX2", "ZAKUP PRZY UŻYCIU KARTY", "-90,00", saldo2, [i(122, 662, "Karta: sklep", 60)]), i(431, 627, "Saldo końcowe", 55), i(538, 627, "1 360,00", 32), ...naglowek(nr, 755)] }];

test("czyta operacje, także z opisem w kilku wierszach i datą w opisie", () => {
  const w = czytajWyciag(strony());
  assert.equal(w.konto, KONTO.replace(/ /g, ""));
  assert.deepEqual([w.nr, w.od, w.do, w.saldo_poczatkowe, w.saldo_koncowe], ["3/2030", "2030-03-01", "2030-03-31", 100000, 136000]);
  assert.deepEqual(w.operacje.map((o) => [o.data, o.data_waluty, o.id, o.typ, o.kwota, o.saldo, o.opis]), [
    ["2030-03-04", "2030-03-04", "1000FE1", "PRZELEW PRZYCHODZĄCY", 45000, 145000, "składka roczna Zenobiusz Wymyślony Data dokumentu: 04.03.2030"],
    ["2030-03-07", "2030-03-07", "1000MX2", "ZAKUP PRZY UŻYCIU KARTY", -9000, 136000, "Karta: sklep"]]);
  assert.match(wyciagMd(w), /\| 2030-03-07 \| ZAKUP PRZY UŻYCIU KARTY \| -90,00 \| Karta: sklep \|/);
});

test("odrzuca niezgodne saldo, obcy PDF i brak ostatniej strony", () => {
  assert.throws(() => czytajWyciag(strony("3/2030", "1 361,00")), /Saldo nie zgadza się/);
  assert.throws(() => czytajWyciag([{ items: [i(0, 0, "Faktura")] }]), /nie wygląda na wyciąg PKO/);
  assert.throws(() => czytajWyciag([strony()[0]]), /niepełny/);
});

test("łączy wyciągi bez powtórzeń i zgłasza lukę", () => {
  const a = czytajWyciag(strony());
  const b = { ...a, nr: "5/2030", od: "2030-05-01", do: "2030-05-31", saldo_poczatkowe: 1, operacje: [] };
  const p = polaczWyciagi([b, a, a]);
  assert.equal(p.operacje.length, 2);
  assert.equal(p.luki.length, 1);
  assert.deepEqual(p.okres, { od: "2030-03-01", do: "2030-05-31" });
  assert.throws(() => polaczWyciagi([a, { ...b, konto: "1" }]), /różnych rachunków/);
});

test("kwoty w groszach", () => {
  assert.equal(grosze("-12 345,67"), -1234567);
  assert.equal(zl(-5), "-0,05");
  assert.throws(() => grosze("12.30"));
});

test("numer KSeF: suma kontrolna i złamanie wiersza", () => {
  assert.equal(numerKsef("Nr KSeF: 5265877635-20250826-0100001AF629-AF"), "5265877635-20250826-0100001AF629-AF");
  assert.equal(numerKsef("5265877635-20250826-\n0100001AF629-AF"), "5265877635-20250826-0100001AF629-AF");
  assert.equal(numerKsef("5265877635-20250826-0100001AF628-AF"), "");
});

test("tabela z PDF jako markdown, kreska w treści nie psuje kolumn", () => {
  assert.equal(pdfMd([{ items: [i(10, 100, "Faktura"), i(10, 80, "Chleb|bułka", 40), i(200, 80, "2 szt.", 20)] }]), "Faktura\n| Chleb/bułka | 2 szt. |");
});

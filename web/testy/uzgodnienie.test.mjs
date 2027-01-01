import test from "node:test";
import assert from "node:assert/strict";
import { uzgodnij, ustawKategorie } from "../uzgodnienie.mjs";

let saldo;
const op = (nr, data, kwota, opis, inne = {}) => ({ nr, wyciag: "3/2030", data, data_waluty: data, id: `1000FE${nr}`, typ: "PRZELEW", kwota, saldo: (saldo += kwota), opis, ...inne });
const wpis = (lp, data, opis, kwoty, inne = {}) => ({ lp, id: String(100 + lp), data, opis, numer: `${lp}/30`, wydatek: false, kwoty, suma: Object.values(kwoty).reduce((a, b) => a + b, 0), ...inne });
const ksiazka = (wpisy) => ({ id: "1", rok: 2030, saldo_poczatkowe: 100000, wpisy });
const stawki = { wplata: 45000, skladka: 30000 };
const SKL = { "Składki organizacyjne": 30000, Darowizny: 15000 };
test.beforeEach(() => { saldo = 100000; });

test("zgodna książka: żadnych propozycji, saldo zero", () => {
  const r = uzgodnij({ ksiazka: ksiazka([wpis(1, "2030-03-04", "składka roczna, Zenobiusz Wymyślony", SKL)]), operacje: [op("1", "2030-03-04", 45000, "skladka Wymyślony")], stawki });
  assert.deepEqual(r.zmiany, []);
  assert.deepEqual(r.saldo, { ksiazka: 145000, bank: 145000, roznica: 0 });
});

test("data, podział i numer poprawiane jednym wpisem z powodem", () => {
  const r = uzgodnij({ ksiazka: ksiazka([wpis(1, "2030-03-05", "składka, Zenobiusz Wymyślony", { "Składki organizacyjne": 31800, Darowizny: 13200 }, { numer: "xx" })]),
    operacje: [op("1", "2030-03-04", 45000, "Wymyślony Zenobiusz")], stawki });
  const [z] = r.zmiany;
  assert.equal(z.rodzaj, "zmien");
  assert.deepEqual([z.jest.data, z.jest.numer, z.jest.kwoty], ["2030-03-04", "3/2030", SKL]);
  assert.match(z.powod, /04\.03\.2030.*300,00 \+ 150,00.*numer/);
});

test("bez ustawionych stawek podział zostaje", () => {
  const w = wpis(1, "2030-03-04", "składka, Wymyślony", { "Składki organizacyjne": 31800, Darowizny: 13200 });
  assert.deepEqual(uzgodnij({ ksiazka: ksiazka([w]), operacje: [op("1", "2030-03-04", 45000, "Wymyślony")] }).zmiany, []);
});

test("ta sama kwota i data kilku osób: bez zmyślonych zmian", () => {
  const w = [1, 2, 3].map((n) => wpis(n, "2030-03-04", `składka uczestnik ${n}`, SKL));
  const o = [1, 2, 3].map((n) => op(String(n), "2030-03-04", 45000, "przelew rodzica"));
  assert.deepEqual(uzgodnij({ ksiazka: ksiazka(w), operacje: o, stawki }).zmiany, []);
  saldo = 100000;
  const inne = [1, 2].map((n) => op(String(n), "2030-03-07", 45000, "przelew rodzica"));
  const r = uzgodnij({ ksiazka: ksiazka(w), operacje: inne, okres: { od: "2030-03-01", do: "2030-03-31" }, stawki });
  assert.ok(r.zmiany.length && r.zmiany.every((z) => z.rodzaj === "uwaga" && z.jest === null));
});

test("jedyna taka kwota, ale bez wspólnego słowa: uwaga zamiast zmiany daty", () => {
  const r = uzgodnij({ ksiazka: ksiazka([wpis(1, "2030-03-06", "zakup chleba", { Wyżywienie: 1234 }, { wydatek: true, numer: "F1" })]), operacje: [op("1", "2030-03-04", -1234, "Karta: sklep")] });
  assert.deepEqual(r.zmiany.map((z) => z.rodzaj), ["uwaga"]);
});

test("brakująca operacja: propozycja bez kopiowania tytułu, z ostrzeżeniem o l.p.", () => {
  const r = uzgodnij({ ksiazka: ksiazka([wpis(1, "2030-03-09", "dotacja gminna", { Pozostałe: 100 })]),
    operacje: [op("1", "2030-03-04", 45000, "skladka Wymyślony"), op("2", "2030-03-05", -500, "Karta"), op("3", "2030-03-09", 100, "dotacja gminna")], stawki });
  const [a, b] = r.zmiany;
  assert.deepEqual([a.rodzaj, a.wydatek, a.jest.kwoty, a.jest.numer], ["dodaj", false, SKL, "3/2030"]);
  assert.ok(!/Wymyślony/.test(a.jest.opis));
  assert.match(a.powod, /przesunie l\.p\. od poz\. 1/);
  assert.deepEqual([b.wydatek, b.jest.kwoty, b.jest.numer], [true, { Inne: 500 }, "brakuje numeru"]);
});

test("ujemna operacja może być wpływem z minusem; wpisany numer zostaje", () => {
  const r = uzgodnij({ ksiazka: ksiazka([]), operacje: [op("1", "2030-03-05", -45000, "zwrot skladki")] });
  const [z] = r.zmiany;
  ustawKategorie(z, "Darowizny", false);
  assert.deepEqual([z.wydatek, z.jest.kwoty, z.jest.numer], [false, { Darowizny: -45000 }, "3/2030"]);
  ustawKategorie(z, "Inne", true);
  assert.deepEqual([z.wydatek, z.jest.kwoty, z.jest.numer], [true, { Inne: 45000 }, "brakuje numeru"]);
  z.jest.numer = "KP 1";
  ustawKategorie(z, "Darowizny", false);
  assert.equal(z.jest.numer, "KP 1");
  // zapisany tak wpis pasuje potem do tej samej operacji
  saldo = 100000;
  const po = uzgodnij({ ksiazka: ksiazka([wpis(1, "2030-03-05", "zwrot składki", { Darowizny: -45000 }, { numer: "3/2030" })]), operacje: [op("1", "2030-03-05", -45000, "zwrot skladki")] });
  assert.deepEqual([po.zmiany, po.saldo.roznica], [[], 0]);
});

test("wpływ bez numeru i bez operacji na wyciągu: numeru nie zmyślamy", () => {
  const r = uzgodnij({ ksiazka: ksiazka([wpis(1, "2030-07-01", "wpłata", { Darowizny: 100 }, { numer: "" })]), operacje: [], okres: { od: "2030-03-01", do: "2030-03-31" } });
  assert.deepEqual(r.zmiany, []);
});

test("zwrot błędnego przelewu: oba wpisy w Pozostałe z przeciwnym znakiem", () => {
  const r = uzgodnij({ ksiazka: ksiazka([wpis(1, "2030-03-04", "wpłata Wymyślony", { Pozostałe: 20000 })]),
    operacje: [op("12345678", "2030-03-04", 20000, "Wymyślony"), op("2", "2030-03-06", -20000, "ZWROT PRZELEWU NR 100012345678")] });
  const [z] = r.zmiany;
  assert.deepEqual([z.rodzaj, z.wydatek, z.jest.kwoty, z.jest.opis], ["dodaj", false, { Pozostałe: -20000 }, "zwrot błędnego przelewu, dotyczy poz. 1"]);
});

test("zaliczka netto łączy wypłatę ze zwrotem, otwarta trafia na listę z terminem", () => {
  const r = uzgodnij({ ksiazka: ksiazka([wpis(1, "2030-03-04", "ZALICZKA 1/2030 biwak", { Inne: 30000 }, { wydatek: true, numer: "Z1" })]),
    operacje: [op("1", "2030-03-04", -50000, "zaliczka"), op("2", "2030-03-20", 20000, "rozliczenie zaliczki"), op("3", "2030-04-01", -7000, "zaliczka rajd")] });
  assert.deepEqual(r.zmiany, []);
  assert.deepEqual(r.zaliczki.map((z) => [z.stan, z.operacje.length, z.termin]), [["rozliczona", 2, undefined], ["nierozliczona", 1, "2030-12-30"]]);
});

test("zamknięty wpis, braki, duplikat faktury i powtórzony wyciąg", () => {
  const fv = { wydatek: true, numer: "FV 1/A" };
  const o = [op("1", "2030-03-04", -700, "FV 1/A"), op("2", "2030-03-05", -700, "FV 1/A"), op("3", "2030-03-06", 999, "Wymyślony")];
  const r = uzgodnij({ ksiazka: ksiazka([wpis(1, "2030-03-04", "chleb", { Wyżywienie: 700 }, fv), wpis(2, "2030-03-05", "chleb (BRAK: umowa)", { Wyżywienie: 700 }, { ...fv, numer: "fv1/a" }),
    wpis(3, "2030-03-07", "Wymyślony", { Pozostałe: 999 }, { id: null })]), operacje: [...o, ...o] });
  assert.deepEqual(r.duplikaty, [{ numer: "FV 1/A", suma: 700, lp: [1, 2] }]);
  assert.deepEqual(r.braki.map((b) => b.czego), [["BRAK: umowa"]]);
  assert.deepEqual(r.zmiany.map((z) => z.rodzaj), ["uwaga"]);
  assert.match(r.zmiany[0].powod, /zamknięty/);
});

import test from "node:test";
import assert from "node:assert/strict";
import { ukryj, odkryj } from "../ukryj.mjs";

const KONTO = "11 2222 3333 4444 5555 6666 7777";

test("nazwiska, adres i konto znikają, sens zostaje", () => {
  const { tekst } = ukryj(`składka roczna Zenobiusz Wymyślony ${KONTO} JAN PŁATNIK UL. KRZYWA 3 | 450,00 | 2030-03-04`);
  assert.equal(tekst, "składka roczna [OSOBA_2] [KONTO_1] | 450,00 | 2030-03-04");
});

test("nieznane słowo jest ukrywane także małymi literami i złamane między wierszami", () => {
  for (const t of ["wymyślony", "Wymy\nślony", "WYMYŚ LONY", "Wymyślony-Zmyślony", "składka;wymyślony", "Wymy\u00adślony"]) {
    const w = ukryj(t).tekst.toLowerCase();
    for (const c of ["wymy", "ślony", "lony"]) assert.ok(!w.includes(c), `${t} -> ${w}`);
  }
});

test("ta sama osoba ma ten sam znacznik w całej rozmowie, kolejność imienia bez znaczenia", () => {
  const mapa = new Map();
  const a = ukryj("Jan Zmyślony", { mapa }).tekst;
  assert.equal(ukryj("przelew ZMYŚLONY JAN", { mapa }).tekst, `przelew ${a}`);
  assert.equal(odkryj(`składka, ${a}, [OSOBA_99]`, mapa), "składka, Jan Zmyślony, [OSOBA_99]");
});

test("miesiąc obok nazwiska jest ukryty, sam zostaje", () => {
  assert.equal(ukryj("składka marzec 2030").tekst, "składka marzec 2030");
  assert.ok(!/marzec/i.test(ukryj("składka Jan Marzec").tekst));
});

test("telefon, e-mail, PESEL, karta i kod pocztowy", () => {
  const { tekst } = ukryj("tel +48 600 700 800, a.b@przyklad.pl, 30030412345, 4111-1111-1111-1111, 00-999");
  assert.ok(!/600|przyklad|3003|4111|999/.test(tekst), tekst);
});

test("daty, kwoty i numery faktur zostają", () => {
  const t = "FV 12/03/2030, 1 234,56 zł, 04.03.2030, 2030-03-04 | 2030-03-05 | 450,00";
  assert.equal(ukryj(t).tekst, t);
});

test("słowo odsłonięte przez użytkownika przechodzi", () => {
  assert.equal(ukryj("rajd Jesienny", { slowa: new Set(["jesienny"]) }).tekst, "rajd Jesienny");
});

test("lista ukrytych pokazuje oryginały", () => {
  assert.deepEqual(ukryj("dla Jan Zmyślony").ukryte, [{ znacznik: "[OSOBA_1]", oryginal: "Jan Zmyślony" }]);
});

test("nazwa operacji kartą nie jest brana za nazwisko", () => {
  assert.equal(ukryj("ZAKUP PRZY UŻYCIU KARTY", { slowa: new Set(), mapa: new Map() }).tekst, "ZAKUP PRZY UŻYCIU KARTY");
});

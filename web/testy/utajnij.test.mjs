import test from "node:test";
import assert from "node:assert/strict";
import { ukryj, odkryj } from "../ukryj.mjs";
import { fragmenty, kawalki, wskazDane } from "../utajnij.mjs";

const KONTO = "11 2222 3333 4444 5555 6666 7777";
const json = (...f) => JSON.stringify({ ukryj: f });

test("ukrywa wskazane osoby i stałe wzorce, a nieznane słowa zostawia do sprawdzenia", () => {
  const { tekst, widoczne } = ukryj(`składka rajd Jesienny Zenobiusz Wymyślony | tel 600 700 800 | ${KONTO} JAN PŁATNIK | 450,00\nzwrot WYMYŚLONY`,
    { fragmenty: ["Zenobiusz Wymyślony"] });
  assert.ok(!/wymyślony|zenobiusz|600|2222|płatnik/i.test(tekst), tekst);
  assert.match(tekst, /rajd Jesienny \[OSOBA_\d\].*450,00\nzwrot \[OSOBA_\d\]/s);
  assert.deepEqual(widoczne, ["jesienny", "tel"]);
});

test("słowo odsłonięte zostaje, a adres z numerem nie zabiera innych liczb", () => {
  const f = ["ul. Krzywa 3", "Jesienny"];
  assert.equal(ukryj("ul. Krzywa 3 | Jesienny | 3 szt. | 3,49", { fragmenty: f, slowa: new Set(["jesienny"]) }).tekst,
    "[OSOBA_1] | Jesienny | 3 szt. | 3,49");
});

test("faktura: kwoty, NIP i numery zostają, telefon, e-mail i konto znikają", () => {
  const zostaje = "Faktura FV/12/2026/000123 NIP 1234567890 123-456-78-90 | 2 x 3.49 6.98 12.00 1 234,56 2026-05-04 5901234123457";
  assert.equal(ukryj(zostaje, { fragmenty: [], faktura: true }).tekst, zostaje);
  const mapa = new Map();
  const { tekst } = ukryj(`Jan Zmyślony tel. +48 600-700-800, 600700800, tel.600700800, tel.600 700 800, a@b.pl, ${KONTO} do zapłaty 12,00`, { fragmenty: ["Jan Zmyślony"], faktura: true, mapa });
  assert.ok(!/600|a@b|2222|zmyślony/i.test(tekst), tekst);
  assert.match(tekst, /do zapłaty 12,00$/);
  assert.match(odkryj(tekst, mapa), /^Jan Zmyślony tel/);
});

test("długi tekst idzie w częściach i nazwisko z końca też znika", async () => {
  const tekst = `${"| zakup materiałów | 10,00 |\n".repeat(400)}Zenobiusz Wymyślony`;
  let pytania = 0;
  const f = await wskazDane(tekst, async (_, cz) => { pytania++; assert.ok(cz.length <= 3000); return json(...(cz.match(/Zenobiusz Wymyślony/g) || [])); });
  assert.ok(pytania > 3);
  assert.ok(!/wymyślony/i.test(ukryj(tekst, { fragmenty: f }).tekst));
});

test("części zawierają cały tekst, także bez znaków nowego wiersza", () => {
  const t = "wyraz ".repeat(50) + "x".repeat(90);
  const c = kawalki(t, 40);
  assert.ok(c.every((x) => x.length <= 41));
  assert.equal(c.join("").replace(/\s/g, ""), t.replace(/\s/g, ""));
});

test("nieczytelna, przekręcona albo przerwana odpowiedź przerywa utajnianie", async () => {
  assert.throws(() => fragmenty("nie wiem", "x"), /nieczytelną/);
  assert.throws(() => fragmenty('{"ukryj":"Jan"}', "Jan"), /nieczytelną/);
  assert.throws(() => fragmenty(json("Jan Zmyslony"), "Jan Zmyślony"), /przekręcił/);
  assert.deepEqual(fragmenty(`Oto: ${json("JAN", "450,00")}`, "Jan 450,00"), ["JAN"]);
  await assert.rejects(wskazDane("Jan", async () => { throw new Error("brak połączenia"); }), /brak połączenia/);
});

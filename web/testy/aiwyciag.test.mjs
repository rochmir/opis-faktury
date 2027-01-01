import test from "node:test";
import assert from "node:assert/strict";
import { zapytanie, odczytaj } from "../aiwyciag.mjs";
import { ukryj, odkryj } from "../ukryj.mjs";

const op = (kwota, opis) => ({ data: "2030-03-04", kwota, typ: "PRZELEW PRZYCHODZĄCY", opis });
const ksiazka = { kategorie: { wplywy: [{ nazwa: "Składki programowe" }, { nazwa: "Pozostałe" }], wydatki: [{ nazwa: "Inne" }] },
  wpisy: [{ lp: 7, data: "2030-03-01", opis: "składka programowa, Zenobiusz Wymyślony" }] };
const zmiany = [
  { id: "a", rodzaj: "dodaj", wydatek: false, operacja: op(10000, "biwak Zenobiusz Wymyślony") },
  { id: "b", rodzaj: "zmien", operacja: op(1, "pomijana") },
  { id: "c", rodzaj: "uwaga", kandydaci: [7], operacja: op(500, "x") }];

test("zapytanie po ukryciu nie zawiera nazwisk, a odpowiedź wraca z nimi", () => {
  const { tekst } = zapytanie(zmiany, ksiazka);
  const mapa = new Map(), u = ukryj(tekst, { mapa }).tekst;
  assert.ok(!/Zenobiusz|Wymyślony/i.test(u) && /wpływ \| 2030-03-04 \| 100,00/.test(u) && /poz 7/.test(u), u);
  const osoba = u.match(/biwak (\[OSOBA_\d+\])/)[1];
  const w = odczytaj(`Oto wynik:\n\`\`\`json\n[{"nr":1,"opis":"składka za biwak, ${osoba}","kategoria":"Składki programowe"},{"nr":2,"poz":7}]\n\`\`\``, zmiany, ksiazka);
  assert.equal(odkryj(w.get("a").opis, mapa), "składka za biwak, Zenobiusz Wymyślony");
  assert.equal(w.get("a").kategoria, "Składki programowe");
  assert.equal(w.get("c").poz, 7);
});

test("odrzuca obce kategorie, pozycje i numery oraz śmieci", () => {
  const w = odczytaj('[{"nr":1,"opis":5,"kategoria":"Inne","kwota":1},{"nr":2,"poz":99},{"nr":9,"opis":"x"}]', zmiany, ksiazka);
  assert.deepEqual([...w], [["a", { opis: "", kategoria: "", poz: null }], ["c", { opis: "", kategoria: "", poz: null }]]);
  assert.throws(() => odczytaj("nie wiem", zmiany, ksiazka), /nieczytelną/);
});

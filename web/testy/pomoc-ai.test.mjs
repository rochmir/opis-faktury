import test from "node:test";
import assert from "node:assert/strict";
import { POMOC } from "../pomoc-ai.mjs";

const DOSTAWCY = [
  "gemini",
  "openai",
  "anthropic",
  "mistral",
  "openrouter",
  "aimlapi",
  "lokalny",
];

test("POMOC zawiera wszystkich wymaganych dostawców", () => {
  assert.deepEqual(Object.keys(POMOC).sort(), [...DOSTAWCY].sort());
});

for (const klucz of DOSTAWCY) {
  test(`dostawca ${klucz} ma poprawne dane`, () => {
    const wpis = POMOC[klucz];
    assert.ok(wpis, `brak wpisu dla ${klucz}`);

    assert.equal(typeof wpis.tytul, "string");
    assert.ok(wpis.tytul.trim().length > 0, `${klucz}: tytuł nie może być pusty`);

    assert.ok(Array.isArray(wpis.kroki), `${klucz}: kroki muszą być tablicą`);
    assert.ok(
      wpis.kroki.length >= 3 && wpis.kroki.length <= 6,
      `${klucz}: liczba kroków powinna być między 3 a 6, jest ${wpis.kroki.length}`,
    );
    for (const krok of wpis.kroki) {
      assert.equal(typeof krok, "string");
      assert.ok(krok.trim().length > 0, `${klucz}: krok nie może być pusty`);
      assert.doesNotMatch(krok, /<[^>]+>/, `${klucz}: krok nie może zawierać HTML`);
    }

    assert.equal(typeof wpis.adres, "string");
    if (klucz === "lokalny") {
      assert.ok(
        wpis.adres === "" || wpis.adres.startsWith("https://"),
        "lokalny: adres musi być pusty albo zaczynać się od https://",
      );
    } else {
      assert.ok(
        wpis.adres.startsWith("https://"),
        `${klucz}: adres musi zaczynać się od https://`,
      );
    }

    assert.ok(Array.isArray(wpis.uwagi), `${klucz}: uwagi muszą być tablicą`);
    assert.ok(wpis.uwagi.length > 0, `${klucz}: uwagi nie mogą być puste`);
    for (const uwaga of wpis.uwagi) {
      assert.equal(typeof uwaga, "string");
      assert.ok(uwaga.trim().length > 0, `${klucz}: uwaga nie może być pusta`);
      assert.doesNotMatch(uwaga, /<[^>]+>/, `${klucz}: uwaga nie może zawierać HTML`);
    }

    assert.ok(Array.isArray(wpis.modele), `${klucz}: modele muszą być tablicą`);
    assert.equal(wpis.modele.length, 0, `${klucz}: modele powinny być puste`);
  });
}

import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

// w przeglądarce moduły są pod /static/
register("data:text/javascript," + encodeURIComponent(`export const resolve = (s, c, n) => n(s.startsWith("/static/") ? new URL("../" + s.slice(8), ${JSON.stringify(import.meta.url)}).href : s, c);`));
const { starsza, zlyFolder } = await import("../aktualizacja.mjs");

test("porównanie wersji liczbami, nie tekstem", () => {
  assert.equal(starsza("1.9.0", "1.10.0"), true);
  assert.equal(starsza("1.3", "1.3.0"), false);
  assert.equal(starsza("2.0.0", "1.9.9"), false);
});

test("pisać wolno tylko do folderu tego rozszerzenia", () => {
  const m = (version, adres = "https://a.pl/*", name = "VATra dla ZiHeR") => ({ name, version, content_scripts: [{ js: ["ziher.js"] }, { js: ["most.js"], matches: [adres] }] });
  assert.equal(zlyFolder(m("1.3.0"), "1.3.0", m("1.4.0")), "");
  assert.equal(zlyFolder(m("1.4.0"), "1.3.0", m("1.4.0")), "");   // przerwana poprzednia próba
  assert.match(zlyFolder(null, "1.3.0", m("1.4.0")), /nie ma rozszerzenia/);
  assert.match(zlyFolder(m("1.3.0", "https://a.pl/*", "Inne"), "1.3.0", m("1.4.0")), /nie ma rozszerzenia/);
  assert.match(zlyFolder(m("1.3.0", "https://b.pl/*"), "1.3.0", m("1.4.0")), /innego adresu/);
  assert.match(zlyFolder(m("1.2.0"), "1.3.0", m("1.4.0")), /1\.2\.0/);
});

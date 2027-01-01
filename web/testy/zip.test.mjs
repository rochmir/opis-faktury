import test from "node:test";
import assert from "node:assert/strict";
import { deflateRawSync } from "node:zlib";
import { pdfyZZip } from "../zip.mjs";

function zip(wpisy, komentarz = "") {
  const lokalne = [], katalog = [];
  let poz = 0;
  for (const { nazwa, dane, metoda = 8, flagi = 0, surowe } of wpisy) {
    const n = Buffer.from(nazwa), d = surowe || (metoda ? deflateRawSync(dane) : Buffer.from(dane));
    const l = Buffer.alloc(30);
    l.writeUInt32LE(0x04034b50, 0); l.writeUInt16LE(metoda, 8); l.writeUInt16LE(n.length, 26); l.writeUInt16LE(4, 28);
    const k = Buffer.alloc(46);
    k.writeUInt32LE(0x02014b50, 0); k.writeUInt16LE(flagi, 8); k.writeUInt16LE(metoda, 10);
    k.writeUInt32LE(d.length, 20); k.writeUInt16LE(n.length, 28); k.writeUInt32LE(poz, 42);
    const caly = Buffer.concat([l, n, Buffer.alloc(4), d]);
    lokalne.push(caly); katalog.push(k, n); poz += caly.length;
  }
  const kat = Buffer.concat(katalog), e = Buffer.alloc(22);
  e.writeUInt32LE(0x06054b50, 0); e.writeUInt16LE(wpisy.length, 10); e.writeUInt32LE(kat.length, 12);
  e.writeUInt32LE(poz, 16); e.writeUInt16LE(komentarz.length, 20);
  return new Blob([...lokalne, kat, e, komentarz]);
}

test("wyciąga tylko PDF-y: z folderu, spakowane i niespakowane, mimo komentarza", async () => {
  const { pliki, bledy } = await pdfyZZip(zip([
    { nazwa: "2026/wyciąg 1.PDF", dane: "%PDF-jeden" }, { nazwa: "b.pdf", dane: "%PDF-dwa", metoda: 0 },
    { nazwa: "czytaj.txt", dane: "x" }, { nazwa: "__MACOSX/._b.pdf", dane: "x" },
  ], "z banku"));
  assert.deepEqual(bledy, []);
  assert.deepEqual(pliki.map((p) => p.name), ["wyciąg 1.PDF", "b.pdf"]);
  assert.deepEqual(await Promise.all(pliki.map((p) => p.text())), ["%PDF-jeden", "%PDF-dwa"]);
});

test("zły plik nie przekreśla reszty: hasło, uszkodzony, bomba", async () => {
  const { pliki, bledy } = await pdfyZZip(zip([
    { nazwa: "haslo.pdf", dane: "x", flagi: 1 }, { nazwa: "zly.pdf", surowe: Buffer.from([255, 255, 255, 255]) },
    { nazwa: "bomba.pdf", dane: Buffer.alloc(31 * 1024 * 1024) }, { nazwa: "ok.pdf", dane: "%PDF" },
  ]));
  assert.deepEqual(pliki.map((p) => p.name), ["ok.pdf"]);
  assert.match(bledy[0], /haslo\.pdf: .*hasło/);
  assert.match(bledy[1], /zly\.pdf: .*uszkodzony/);
  assert.match(bledy[2], /bomba\.pdf: .*za duży/);
});

test("nie ZIP, bez PDF, ucięty", async () => {
  await assert.rejects(pdfyZZip(new Blob(["nic takiego"])), /poprawne archiwum/);
  await assert.rejects(pdfyZZip(zip([{ nazwa: "a.txt", dane: "x" }])), /nie ma plików PDF/);
  const caly = zip([{ nazwa: "a.pdf", dane: "x" }]);
  await assert.rejects(pdfyZZip(caly.slice(40)), /uszkodzone/);
});

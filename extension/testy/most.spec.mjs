// Most strona <-> rozszerzenie, czytanie książek i zachowanie widoku w ZiHeR.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { start } from './wspolne.mjs';

let t;
before(async () => { t = await start(); });
after(() => t?.stop());

test('wersja i stawki działają bez karty ZiHeR', async () => {
  assert.deepEqual((await t.op('wersja')).ok, { wersja: '1.0.0' });
  assert.deepEqual((await t.op('druzyna', { rok: 2026, podzial: { wplata: 45000, skladka: 31800 } })).ok, { ok: true });
  assert.match((await t.op('druzyna', { rok: 2026, podzial: { wplata: 1, skladka: 2 } })).blad, /stawki/);
  assert.match((await t.op('cokolwiek')).blad, /Nieznana/);
});

const zamknijKarty = () => Promise.all(t.ctx.pages().filter((p) => p.url().includes('localhost')).map((p) => p.close()));

test('brak karty ZiHeR: otwiera ją w tle i czeka na wolną stronę', async () => {
  await zamknijKarty();
  t.stan.opoznienie = (_m, sciezka) => (sciezka === '' ? 1500 : 0);
  const { ok, blad } = await t.op('ksiazka', { id: '1234' });
  t.stan.opoznienie = null;
  assert.equal(blad, undefined);
  assert.equal(ok.wpisy.length, 4);
  const aktywne = await t.tlo.evaluate(() => chrome.tabs.query({ active: true }));
  assert.equal(aktywne[0].url, undefined); // na wierzchu została aplikacja (adresów spoza ZiHeR tło nie widzi)
});

test('wylogowany: komunikat logowania i karta ZiHeR na wierzchu', async () => {
  await zamknijKarty();
  t.stan.zalogowany = false;
  assert.equal((await t.op('ksiazka', { id: '1234' })).blad, 'Zaloguj się do ZiHeR w otwartej karcie.');
  const aktywne = await t.tlo.evaluate(() => chrome.tabs.query({ active: true }));
  assert.match(aktywne[0].url, /localhost/);
  // po zalogowaniu ta sama, stara karta logowania wystarcza
  const karta = t.ctx.pages().find((p) => p.url().includes('localhost'));
  t.stan.zalogowany = true;
  await karta.goto(`${t.ziher}ksiazka_finansowa`);
  await t.strona.bringToFront();
});

test('filtr okresu: cały rok, l.p. od początku, a widok użytkownika bez zmian', async () => {
  t.stan.sesja = { rok: 2026, okres: { rok: 2026, from: '2026-06-01', to: '2026-06-30' } };
  const { ok: k, blad } = await t.op('ksiazka', { id: '1234' });
  assert.equal(blad, undefined);
  assert.deepEqual([k.id, k.tytul, k.jednostka, k.rok, k.bank, k.saldo_poczatkowe], ['1234', 'Książka bankowa', '311 - V ŚDH', 2026, true, 123456]);
  assert.deepEqual(k.wpisy.map((w) => w.lp), [1, 2, 3, 4]);
  assert.deepEqual(k.wpisy[0], { lp: 1, id: '101', data: '2026-01-10', opis: 'Składka za obóz', numer: '1/26', wydatek: false, kwoty: { 'Składki organizacyjne': 31800, Darowizny: 13200 }, suma: 45000 });
  assert.deepEqual(k.wpisy[1].kwoty, { 'Wyposażenie': 45000 }); // bez dopisków 1,5% i dotacji
  assert.equal(k.wpisy[1].opis, 'Namiot "duży" <b>x</b>');
  assert.deepEqual(k.kategorie.wydatki[0], { id: '335', nazwa: 'Wyposażenie' });
  assert.deepEqual(t.stan.sesja, { rok: 2026, okres: { rok: 2026, from: '2026-06-01', to: '2026-06-30' } });
});

test('lista książek sięga 2026 i nie gubi okresu ani roku z 2027', async () => {
  const okres = { rok: 2027, from: '2027-01-01', to: '2027-01-31' };
  t.stan.sesja = { rok: 2027, okres: { ...okres } };
  const { ok } = await t.op('ksiazki');
  assert.deepEqual(ok.map((k) => `${k.id}:${k.rok}:${k.bank}`), ['3002:2027:false', '3001:2027:true', '1235:2026:false', '1234:2026:true']);
  assert.deepEqual(t.stan.sesja, { rok: 2027, okres });
  assert.equal((await t.op('ksiazka', { id: '1234' })).ok.wpisy.length, 4);
  assert.deepEqual(t.stan.sesja, { rok: 2027, okres });
});

test('zamknięty wpis ma id null, a obca książka daje komunikat ZiHeR', async () => {
  t.stan.zamknieteDo[1234] = '2026-03-31';
  const { ok } = await t.op('ksiazka', { id: '1234' });
  assert.deepEqual(ok.wpisy.map((w) => w.id), [null, null, '103', '104']);
  delete t.stan.zamknieteDo[1234];
  assert.equal((await t.op('ksiazka', { id: '9999' })).blad, 'Nie masz dostępu do tej książki.');
  assert.match((await t.op('ksiazka', { id: '../users' })).blad, /identyfikator/);
});

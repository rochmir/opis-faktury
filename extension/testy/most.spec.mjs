// Most strona <-> rozszerzenie, czytanie książek i zachowanie widoku w ZiHeR.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { start } from './wspolne.mjs';
import { nowyStan } from './atrapa.mjs';

let t;
before(async () => { t = await start(); });
after(() => t?.stop());

test('wersja i stawki działają bez karty ZiHeR', async () => {
  assert.deepEqual((await t.op('wersja')).ok, { wersja: '1.3.0', przeladuj: true });
  assert.deepEqual((await t.op('druzyna', { rok: 2026, podzial: { wplata: 45000, skladka: 31800 } })).ok, { ok: true });
  assert.match((await t.op('druzyna', { rok: 2026, podzial: { wplata: 1, skladka: 2 } })).blad, /stawki/);
  assert.match((await t.op('cokolwiek')).blad, /Nieznana/);
});

test('motyw wybrany w aplikacji przechodzi do ZiHeR', async () => {
  const karta = await t.ctx.newPage();
  await karta.goto(`${t.ziher}ksiazka_bankowa`);
  const ustaw = (m) => t.strona.evaluate((x) => { if (x) document.documentElement.dataset.theme = x; else delete document.documentElement.dataset.theme; }, m);
  const tlo = () => karta.evaluate(() => getComputedStyle(document.body).backgroundColor);
  await ustaw('dark');
  await karta.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
  assert.equal(await tlo(), 'rgb(18, 21, 18)');
  await karta.reload();
  await karta.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
  await ustaw('');
  await karta.waitForFunction(() => !('theme' in document.documentElement.dataset));
  assert.equal(await tlo(), 'rgb(232, 235, 230)');
  await karta.close();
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

test('lista: wszystkie jednostki, lata wybranej, widok bez zmian, nic nie powstaje', async () => {
  Object.assign(t.stan, nowyStan());
  const teraz = new Date().getFullYear();
  const okres = { rok: 2026, from: '2026-01-01', to: '2026-01-31' };
  t.stan.sesja = { rok: 2026, okres: { ...okres } };
  const ksiazki = Object.keys(t.stan.ksiazki);
  const widok = () => assert.deepEqual([t.stan.jednostka, t.stan.sesja], [5, { rok: 2026, okres }]);
  const lata = (...l) => [...new Set([...l, teraz])].sort((a, b) => b - a);
  const jednostki = [{ id: '5', nazwa: '311 - V ŚDH' }, { id: '6', nazwa: '312 - VI DH' }]; // bez nieaktywnej 7

  assert.deepEqual((await t.op('ksiazki')).ok, { jednostki, jednostka: '5', lata: lata(2026, 2027) });
  widok();
  assert.deepEqual((await t.op('ksiazki', { jednostka: '6' })).ok, { jednostki, jednostka: '6', lata: lata(teraz - 3, teraz - 2, 2026) });
  widok();
  assert.equal((await t.op('ksiazki', { jednostka: '99' })).ok.jednostka, '5'); // zapamiętana, już niedostępna

  const { ok: stara, blad } = await t.op('ksiazka', { jednostka: '6', rok: teraz - 3 });
  assert.equal(blad, undefined);
  assert.deepEqual([stara.id, stara.rok, stara.jednostka, stara.saldo_poczatkowe], ['4001', teraz - 3, '312 - VI DH', 7000]);
  widok();
  assert.equal((await t.op('ksiazka', { jednostka: '5', rok: 2026 })).ok.wpisy.length, 4); // mimo okresu: cały rok
  widok();
  assert.match((await t.op('ksiazka', { jednostka: '7', rok: 2026 })).blad, /dostępu do tej jednostki/);
  assert.match((await t.op('ksiazka', { jednostka: '6&x=1', rok: 2026 })).blad, /identyfikator/);
  widok();
  assert.deepEqual(Object.keys(t.stan.ksiazki), ksiazki);
  assert.match((await t.op('ksiazka', { jednostka: '6', rok: 2001 })).blad, /nie ma książki bankowej.*2001/);
  widok();
});

test('lista działa przy innych nazwach funkcji, a bez list błąd mówi, co było na stronie', async () => {
  Object.assign(t.stan, nowyStan(), { inneNazwy: true });
  const { ok } = await t.op('ksiazki', { jednostka: '6' });
  assert.deepEqual([ok.jednostki.length, ok.jednostka, ok.lata.includes(2026)], [2, '6', true]);
  assert.equal((await t.op('ksiazka', { jednostka: '6', rok: 2026 })).ok.id, '4003');
  Object.assign(t.stan, nowyStan(), { bezList: true });
  assert.match((await t.op('ksiazki')).blad, /wygląda inaczej.*książka otwarta, rok 2027, listy: brak list/);
  Object.assign(t.stan, nowyStan());
});

test('zamknięty wpis ma id null, a obca książka daje komunikat ZiHeR', async () => {
  t.stan.zamknieteDo[1234] = '2026-03-31';
  const { ok } = await t.op('ksiazka', { id: '1234' });
  assert.deepEqual(ok.wpisy.map((w) => w.id), [null, null, '103', '104']);
  delete t.stan.zamknieteDo[1234];
  assert.equal((await t.op('ksiazka', { id: '9999' })).blad, 'Nie masz dostępu do tej książki.');
  assert.match((await t.op('ksiazka', { id: '../users' })).blad, /identyfikator/);
});

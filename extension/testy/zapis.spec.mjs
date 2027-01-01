// Zapisy: zmien i dodaj.
import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { start } from './wspolne.mjs';
import { nowyStan } from './atrapa.mjs';

let t;
before(async () => { t = await start(); });
after(() => t?.stop());
beforeEach(() => { Object.assign(t.stan, nowyStan()); });

const wpis = (id) => t.stan.wpisy.find((w) => w.id === id);
const namiot = { data: '2026-03-05', opis: 'Namiot "duży" <b>x</b>', numer: '2/26', kwoty: { 'Wyposażenie': 45000 } };
const chleb = { data: '2026-06-20', opis: 'Chleb', numer: '3/26', kwoty: { 'Wyżywienie': 1250 } };
const zmien = (id, bylo, jest) => t.op('zmien', { ksiazka: '1234', wpis: String(id), bylo, jest: { ...bylo, ...jest } });
const ile = (m) => t.stan.zadania.filter((z) => z.startsWith(m)).length;

test('zmiana opisu zostawia id pozycji, 1,5% i dotacje', async () => {
  const przed = structuredClone(wpis(102).pozycje);
  assert.deepEqual((await zmien(102, namiot, { opis: 'Namiot 4-osobowy' })).ok, { stan: 'zapisano' });
  assert.equal(wpis(102).opis, 'Namiot 4-osobowy');
  assert.deepEqual(wpis(102).pozycje.filter((p) => p.kwota), przed);
});

test('zmiana kwoty, także ujemnej, i odmowa przy części 1,5%', async () => {
  assert.deepEqual((await zmien(103, chleb, { kwoty: { 'Wyposażenie': -305 } })).ok, { stan: 'zapisano' });
  assert.deepEqual(wpis(103).pozycje.filter((p) => p.kwota).map((p) => [p.kat, p.kwota]), [[335, -305]]);
  assert.match((await zmien(102, namiot, { kwoty: { 'Wyposażenie': 100 } })).blad, /ręcznie w ZiHeR/);
  assert.equal(wpis(102).pozycje[0].kwota, 45000);
  assert.match((await zmien(104, { data: '2026-09-01', opis: 'Linka', numer: '4/26', kwoty: { 'Wyposażenie': 999 } }, { kwoty: { Darowizny: 999 } })).blad, /Nie ma kategorii/);
});

test('wpis zmieniony w ZiHeR po wczytaniu: konflikt i brak zapisu', async () => {
  wpis(103).opis = 'Chleb i masło';
  const { ok } = await zmien(103, chleb, { numer: '9/26' });
  assert.equal(ok.stan, 'konflikt');
  assert.equal(ok.teraz.opis, 'Chleb i masło');
  assert.equal(wpis(103).numer, '3/26');
  assert.equal(ile('PUT'), 0);
});

test('przerwane zatwierdzanie: po ponowieniu nic się nie dubluje i nie ma fałszywych konfliktów', async () => {
  t.stan.zgubOdpowiedz = 'PUT';
  assert.match((await zmien(103, chleb, { numer: '30/26' })).blad, /HTTP 502/);
  assert.deepEqual((await zmien(103, chleb, { numer: '30/26' })).ok, { stan: 'zapisano' });
  assert.equal(ile('PUT'), 1);

  const nowy = { ksiazka: '1234', wydatek: false, jest: { data: '2026-10-02', opis: 'Darowizna', numer: '5/26', kwoty: { Darowizny: 12345 } } };
  t.stan.zgubOdpowiedz = 'POST';
  assert.match((await t.op('dodaj', nowy)).blad, /HTTP 502/);
  const [a, b] = await Promise.all([t.op('dodaj', nowy), t.op('dodaj', nowy)]);
  assert.deepEqual([a.ok, b.ok], [{ stan: 'zapisano', id: '201' }, { stan: 'zapisano', id: '201' }]);
  assert.equal(t.stan.wpisy.filter((w) => w.numer === '5/26').length, 1);
  assert.equal(ile('POST'), 1);
});

test('dwa równoległe dodania tego samego tworzą jeden wpis; okres użytkownika zostaje', async () => {
  const okres = { rok: 2026, from: '2026-01-01', to: '2026-01-31' };
  t.stan.sesja = { rok: 2026, okres: { ...okres } };
  const nowy = { ksiazka: '1234', wydatek: true, jest: { data: '2026-11-11', opis: 'Farby', numer: '6/26', kwoty: { 'Wyposażenie': 2000 } } };
  t.stan.opoznienie = (metoda) => (metoda === 'POST' ? 1500 : 0);
  const pierwsze = t.op('dodaj', nowy);
  while (!ile('POST')) await new Promise((r) => setTimeout(r, 20)); // pierwszy POST jest w drodze
  const [a, b] = await Promise.all([pierwsze, t.op('dodaj', nowy)]);
  assert.equal(a.ok.stan, 'zapisano');
  assert.deepEqual(a.ok, b.ok);
  assert.equal(ile('POST'), 1);
  assert.equal(t.stan.wpisy.filter((w) => w.numer === '6/26').length, 1);
  assert.deepEqual(t.stan.sesja.okres, okres);
});

test('zamknięta książka, brak dostępu, wpis połączony i walidacja: komunikat, brak zapisu', async () => {
  t.stan.zamknieteDo[1234] = '2026-12-31';
  assert.match((await zmien(103, chleb, { opis: 'x' })).blad, /książka musi być otwarta/);
  assert.match((await t.op('dodaj', { ksiazka: '1234', wydatek: true, jest: { data: '2026-12-01', opis: 'a', numer: '7/26', kwoty: { 'Wyżywienie': 1 } } })).blad, /otwarta/);
  t.stan.zamknieteDo = {};
  t.stan.zablokowane.add(103);
  assert.match((await zmien(103, chleb, { opis: 'x' })).blad, /not authorized/);
  t.stan.zablokowane.clear();
  wpis(103).powiazany = 55;
  assert.match((await zmien(103, chleb, { opis: 'x' })).blad, /połączony/);
  wpis(103).powiazany = null;
  assert.match((await zmien(103, chleb, { opis: '' })).blad, /Opis nie może być puste/);
  assert.equal(wpis(103).opis, 'Chleb');
  assert.equal(t.stan.wpisy.length, 4);
  t.stan.zalogowany = false;
  assert.equal((await zmien(103, chleb, { opis: 'x' })).blad, 'Zaloguj się do ZiHeR w otwartej karcie.');
});

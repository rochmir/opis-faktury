// Nakładka na stronach ZiHeR.
import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { start } from './wspolne.mjs';
import { nowyStan } from './atrapa.mjs';

let t, p;
before(async () => { t = await start(); p = await t.ctx.newPage(); });
after(() => t?.stop());
beforeEach(async () => {
  Object.assign(t.stan, nowyStan());
  if (p.url().startsWith('http')) await p.evaluate(() => sessionStorage.clear());
});

const idz = (s) => p.goto(`${t.ziher}${s}`);
const zapisz = () => p.click('input[type=submit]');
const rozwinPanel = async () => {
  await p.locator('#zp').waitFor(); // stan zwinięcia panelu jest zapamiętany
  if (!(await p.locator('#zp .zbody').isVisible())) await p.locator('#zp .zh').click();
};

test('po zapisie wraca do książki; nieudana walidacja zostaje; zwykłe otwarcie wpisu też', async () => {
  await idz('entries/103/edit');
  await p.fill('#entry_name', '');
  await zapisz();
  await p.waitForSelector('#error_explanation');
  assert.match(p.url(), /entries\/103$/);
  await p.fill('#entry_name', 'Chleb razowy');
  await zapisz();
  await p.waitForURL(/journals\/1234$/);
  await idz('entries/103');
  await p.waitForSelector('text=Nazwa:');
  await p.waitForTimeout(300);
  assert.match(p.url(), /entries\/103$/);
});

test('ostrzeżenie o wpisie poza okresem jest widoczne w książce', async () => {
  t.stan.sesja = { rok: 2026, okres: { rok: 2026, from: '2026-01-01', to: '2026-01-31' } };
  await idz('entries/103/edit');
  await zapisz();
  await p.waitForURL(/journals\/1234$/);
  const box = p.locator('#opisfv-ostrzezenie');
  assert.match(await box.textContent(), /Wpis ma datę 2026-06-20/);
  assert.match(await box.locator('a').getAttribute('href'), /from=2026-01-01/);
});

test('numer: przy części książki (okres albo stronicowanie) nic nie podpowiada', async () => {
  const numer = async () => { await idz('entries/new?is_expense=true&journal_id=1234'); return p.inputValue('#entry_document_number'); };
  assert.equal(await numer(), ''); // książka jeszcze nieoglądana
  for (const widok of ['journals/1234?from=2026-01-01&to=2026-01-31', 'journals/1234?items=10']) {
    t.stan.sesja.okres = null;
    await idz('journals/1234?from=2026-01-01&to=2026-12-31');
    await p.waitForSelector('.opisfv-opisz');
    assert.equal(await numer(), '5/26');
    await idz(widok);
    await p.waitForSelector('.opisfv-opisz, table.table');
    assert.equal(await numer(), '', widok);
  }
});

test('inwentarz: sortowanie nie rusza nagłówka i sumy; import jednego wiersza z CSV', async () => {
  await idz('inventory_entries');
  await p.getByText('Od najstarszych').click();
  const wiersze = await p.locator('table.table tr').allTextContents();
  assert.match(wiersze[0], /Data/);
  assert.match(wiersze[2], /Saperka/);
  assert.match(wiersze[3], /Kociołek/);
  assert.match(wiersze[4], /Razem/);
  await p.getByText('Od najnowszych').click();

  await rozwinPanel();
  await p.locator('#zp [data-a="dry"]').uncheck();
  await p.locator('#zp input[type=file]').setInputFiles({ name: 'inw.csv', mimeType: 'text/csv', buffer: Buffer.from('data;nr;nazwa;dok;źródło;ilość;wartość;uwagi\n2026-05-05;I/1;Siekiera;7/26;zakup;2;1 234,50;nowa') });
  await p.getByRole('button', { name: 'Importuj' }).click();
  await p.locator('#zp .zs', { hasText: 'Import zakończony' }).waitFor();
  assert.deepEqual(t.stan.inwentarz[2], { data: '2026-05-05', nazwa: 'Siekiera', zrodlo: '4', wartosc: '1234.50' });
});

test('panel: import CSV z 1,5% i dotacją, potem kopia i wyczyszczenie całej książki mimo filtra', async () => {
  t.stan.sesja = { rok: 2026, okres: { rok: 2026, from: '2026-06-01', to: '2026-06-30' } };
  const okna = [];
  const odpowiedz = (d) => { okna.push(d.type()); return d.accept(d.type() === 'prompt' ? 'USUŃ' : undefined); };
  p.on('dialog', odpowiedz);
  await idz('journals/1234');
  await rozwinPanel();
  await p.locator('#zp [data-a="dry"]').uncheck();
  const csv = 'Data;Opis;Numer dokumentu;Wyposażenie;Wyposażenie 1,5%;Wyposażenie ROHiS\n2026-07-07;Plandeka;8/26;100,00;30,00;20,00';
  await p.locator('#zp input[type=file]').setInputFiles({ name: 'k.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });
  await p.getByRole('button', { name: 'Importuj' }).click();
  await p.locator('#zp .zs', { hasText: 'Import zakończony' }).waitFor();
  const nowy = t.stan.wpisy.find((w) => w.numer === '8/26');
  assert.deepEqual(nowy.pozycje.filter((x) => x.kwota).map((x) => [x.kat, x.kwota, x.procent, x.dotacja]), [[335, 10000, 3000, 2000]]);

  await p.getByRole('button', { name: '1. Kopia' }).click();
  await p.locator('#zp .zs', { hasText: '(5 wpisów)' }).waitFor();
  await p.getByRole('button', { name: '2. Wyczyść' }).click();
  await p.locator('#zp .zs', { hasText: 'Książka wyczyszczona' }).waitFor();
  p.off('dialog', odpowiedz);
  assert.equal(t.stan.wpisy.length, 0);
  assert.deepEqual(okna, ['confirm', 'prompt']);
  assert.deepEqual(t.stan.sesja.okres, { rok: 2026, from: '2026-06-01', to: '2026-06-30' });
});

test('numer: następny w książce, a pusta książka 2027 zaczyna od 1/27', async () => {
  await idz('journals/1234');
  await p.waitForSelector('.opisfv-opisz');
  await idz('entries/new?is_expense=true&journal_id=1234');
  assert.equal(await p.inputValue('#entry_document_number'), '5/26');
  assert.equal(await p.inputValue('#entry_date'), ''); // dzisiejsza data nie pasuje do 2026
  await idz('journals/3001');
  await idz('entries/new?is_expense=false&journal_id=3001');
  assert.equal(await p.inputValue('#entry_document_number'), '1/27');
});

test('podział składki tylko ze stawkami drużyny dla roku książki', async () => {
  await t.op('druzyna', { rok: 2026, podzial: { wplata: 40000, skladka: 30000 } });
  await idz('entries/new?is_expense=false&journal_id=1234');
  await p.getByLabel(/Podział: składka roczna \(300:400/).check();
  await p.fill('#entry_items_attributes_0_amount', '100,01');
  await p.locator('#entry_items_attributes_0_amount').dispatchEvent('change');
  await p.locator('#entry_name').focus();
  assert.deepEqual([await p.inputValue('#entry_items_attributes_0_amount'), await p.inputValue('#entry_items_attributes_2_amount')], ['75,01', '25,00']);
  await idz('entries/new?is_expense=false&journal_id=3001');
  assert.match(await p.locator('.opisfv-podpowiedz').textContent(), /rok 2027/);
  assert.equal(await p.getByLabel(/Podział/).count(), 0);
  await t.op('druzyna', { rok: 2026, podzial: null });
});

test('książka: Opisz FV (K3), sortowanie, puste kolumny, stopka i panel z kopią całego roku', async () => {
  t.stan.sesja = { rok: 2026, okres: { rok: 2026, from: '2026-06-01', to: '2026-06-30' } };
  await idz('journals/1234');
  const href = await p.locator('.opisfv-opisz').first().getAttribute('href');
  assert.ok(href.startsWith(`${t.appUrl}/#ziher=`));
  assert.deepEqual(JSON.parse(decodeURIComponent(href.split('#ziher=')[1])),
    { v: 1, ksiazka: '1234', wpis: '103', lp: 3, bank: true, data: '2026-06-20', numer: '3/26', opis: 'Chleb', kwoty: { 'Wyżywienie': 1250 }, jednostka: '311 - V ŚDH', rok: 2026 });
  assert.equal(await p.locator('th.income_333').isVisible(), false);
  await p.getByText(/Pokaż puste kolumny/).click();
  assert.equal(await p.locator('th.income_333').isVisible(), true);
  assert.match(await p.locator('.well-small').textContent(), /Roch Rupar/);

  await rozwinPanel();
  const pliki = [];
  p.on('download', (d) => pliki.push(d.suggestedFilename()));
  await p.getByRole('button', { name: '1. Kopia' }).click();
  await p.locator('#zp .zs', { hasText: '(4 wpisów)' }).waitFor();
  assert.equal(pliki.length, 2);
  assert.deepEqual(t.stan.sesja.okres, { rok: 2026, from: '2026-06-01', to: '2026-06-30' });

  await p.getByText('Od najstarszych').click();
  await idz('journals/1234?from=2026-01-01&to=2026-12-31');
  assert.equal(await p.locator('table.table tbody tr span[title="Opis dokumentu"]').first().textContent(), 'Linka');
});

// Czytanie stron ZiHeR: same funkcje przyjmujące Document, bez sieci i bez zmian na stronie.
(function () {
  'use strict';

  const norm = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

  // „-1 234,50”, „318.0”, „” i „-” na grosze; null, gdy to nie kwota
  function grosze(tekst) {
    let s = String(tekst ?? '').replace(/[\s  ]|zł/g, '');
    if (s === '' || s === '-') return 0;
    if (s.includes(',') && s.includes('.')) s = s.replace(s.lastIndexOf(',') > s.lastIndexOf('.') ? /\./g : /,/g, '');
    const m = s.match(/^([-+])?(\d+)(?:[.,](\d*))?$/);
    if (!m || /[1-9]/.test((m[3] || '').slice(2))) return null;
    const v = Number(m[2]) * 100 + Number((m[3] || '').padEnd(2, '0').slice(0, 2));
    return m[1] === '-' && v ? -v : v;
  }
  const kwotaTekst = (gr) => `${gr < 0 ? '-' : ''}${Math.floor(Math.abs(gr) / 100)},${String(Math.abs(gr) % 100).padStart(2, '0')}`;

  // Adres oddziału (np. https://…/polnocny-zachod/) z menu, które widzi tylko zalogowany
  function baza(doc, url) {
    const a = doc.querySelector('a[href$="/ksiazka_finansowa"]');
    return a ? new URL(a.getAttribute('href'), url).href.replace(/ksiazka_finansowa$/, '') : null;
  }

  const flash = (doc, rodzaj) => norm(doc.getElementById(`flash_${rodzaj}`)?.textContent);

  // Okres zapamiętany przez ZiHeR (książka pokazuje część roku)
  function filtr(doc) {
    const f = doc.querySelector('form.report-period.alert-warning');
    if (!f) return null;
    return { from: f.querySelector('input[name="from"]')?.value || '', to: f.querySelector('input[name="to"]')?.value || '' };
  }

  // Kwota z komórki to tylko pierwszy tekst; niżej są dopiski „1,5%: …” i dotacje
  function kwotaKomorki(td) {
    const el = td.querySelector('small') || td;
    let tekst = '';
    for (const n of el.childNodes) {
      if (n.nodeType === 1) break;
      tekst += n.textContent;
    }
    return grosze(tekst) ?? 0;
  }

  function naglowek(doc) {
    const m = (doc.querySelector('th.balance-label[title]')?.getAttribute('title') || '').match(/^(.*?) dla (.*), (\d{4})$/);
    if (!m) return null;
    const jednostka = norm(doc.querySelector('select[onchange^="selectedUnitChanged"] option[selected]')?.textContent) || m[2];
    return { tytul: m[1], jednostka, rok: Number(m[3]), bank: /bankow/i.test(m[1]) };
  }

  function kategorie(tabela, rodzaj) {
    return [...tabela.querySelectorAll(`thead th[class*="${rodzaj}_"]`)].map((th) => {
      const m = [...th.classList].map((c) => c.match(/^(?:income|expense)_(\d+)$/)).find(Boolean);
      return m && { id: m[1], nazwa: norm(th.textContent) };
    }).filter(Boolean);
  }

  // Wiersz książki -> Wpis (K1)
  function wpis(tr, kat) {
    const td = tr.cells;
    const opisy = td[2].querySelectorAll(':scope > small > span');
    const kwoty = {};
    let wydatki = 0;
    for (const [rodzaj, lista] of [['income', kat.wplywy], ['expense', kat.wydatki]]) {
      for (const k of lista) {
        const komorka = tr.querySelector(`td.${rodzaj}_${k.id}`);
        const v = komorka ? kwotaKomorki(komorka) : 0;
        if (!v) continue;
        kwoty[k.nazwa] = v;
        if (rodzaj === 'expense') wydatki++;
      }
    }
    const razem = (klasa) => norm(tr.querySelector(`td.${klasa}`)?.textContent);
    const wydatek = wydatki > 0 || (razem('income_all') === '-' && razem('expense_all') !== '-');
    const edycja = td[0].querySelector('a[href$="/edit"]')?.getAttribute('href').match(/\/entries\/(\d+)\/edit$/);
    return {
      lp: parseInt(norm(td[0].querySelector('span')?.textContent), 10),
      id: edycja ? edycja[1] : null,
      data: norm(td[1].textContent),
      opis: norm(opisy[0]?.textContent),
      numer: norm(opisy[1]?.textContent),
      wydatek,
      kwoty,
      suma: Object.values(kwoty).reduce((a, b) => a + b, 0),
    };
  }

  // Strona /journals/<id> -> Ksiazka (K1) albo null
  function ksiazka(doc, id) {
    const tabela = doc.querySelector('table.table');
    const nag = naglowek(doc);
    if (!tabela || !nag) return null;
    const kat = { wplywy: kategorie(tabela, 'income'), wydatki: kategorie(tabela, 'expense') };
    return {
      id: String(id), ...nag,
      saldo_poczatkowe: grosze(doc.getElementById('initial-balance')?.textContent) ?? 0,
      kategorie: kat,
      wpisy: [...(tabela.tBodies[0]?.rows || [])].map((tr) => wpis(tr, kat)),
    };
  }

  // Czy strona może nie pokazywać wszystkich wpisów (okres albo „Na stronie: N”)
  const niepelna = (doc) => !!(filtr(doc) || doc.querySelector('tr.report-period-hidden')
    || doc.querySelector('select[onchange^="selectedItemsNumberChanged"] option[selected]')?.value);

  // Wybór jednostki i roku nad książką. Po zawartości, a nie po nazwach funkcji: te na serwerze mogą być inne.
  function lata(doc) {
    const listy = [...doc.querySelectorAll('select')];
    const same = (wzor) => (s) => s.options.length > 0 && [...s.options].every((o) => wzor.test(o.value));
    const i = listy.findIndex(same(/^20\d\d$/));
    const jedn = listy[i - 1];
    if (!jedn || !same(/^\d+$/)(jedn)) return null;
    return {
      jednostka: jedn.value,
      jednostki: [...jedn.options].map((o) => ({ id: o.value, nazwa: norm(o.textContent) })),
      lata: [...listy[i].options].map((o) => Number(o.value)),
    };
  }

  // Układ list na stronie, bez nazw jednostek: do komunikatu, gdy strona wygląda inaczej
  const opisList = (doc) => [...doc.querySelectorAll('select')]
    .map((s) => `${(s.getAttribute('onchange') || s.name || '?').slice(0, 30)}:${s.options.length}`).join(', ') || 'brak list';

  // Formularz wpisu (nowy albo edycja)
  function formularz(doc) {
    const form = doc.querySelector('form#new_entry, form.new_entry, form.edit_entry');
    if (!form) return null;
    const pole = (nazwa) => form.querySelector(`[name="${nazwa}"]`);
    const pozycje = [...form.querySelectorAll('input[name^="entry[items_attributes]"][name$="[category_id]"]')].map((inp) => {
      const p = inp.name.replace(/\[category_id\]$/, '');
      const kwota = pole(`${p}[amount]`);
      return {
        p, kategoria: inp.value, kwota,
        nazwa: norm(form.querySelector(`label[for="${kwota.id}"]`)?.textContent),
        procent: pole(`${p}[amount_one_percent]`),
        dotacje: [...form.querySelectorAll(`input[name^="${p}[item_grants_attributes]"][name$="[amount]"]`)],
      };
    });
    return {
      form, pozycje,
      ksiazka: pole('entry[journal_id]')?.value,
      wydatek: pole('entry[is_expense]')?.value === 'true',
      data: pole('entry[date]'),
      numer: pole('entry[document_number]'),
      opis: pole('entry[name]'),
    };
  }

  // Obecny stan wpisu z formularza edycji, w postaci jak `bylo` z K2
  function stanFormularza(f) {
    const kwoty = {};
    for (const p of f.pozycje) {
      const v = grosze(p.kwota.value);
      if (v) kwoty[p.nazwa] = v;
    }
    return { data: f.data.value, opis: f.opis.value, numer: f.numer.value, kwoty };
  }

  function teSameKwoty(a = {}, b = {}) {
    return [...new Set([...Object.keys(a), ...Object.keys(b)])].every((k) => (a[k] || 0) === (b[k] || 0));
  }
  const tenSamStan = (a, b) => norm(a.data) === norm(b.data) && norm(a.opis) === norm(b.opis)
    && norm(a.numer) === norm(b.numer) && teSameKwoty(a.kwoty, b.kwoty);

  globalThis.ZiherDane = { norm, grosze, kwotaTekst, baza, flash, filtr, ksiazka, niepelna, lata, opisList, formularz, stanFormularza, teSameKwoty, tenSamStan };
})();

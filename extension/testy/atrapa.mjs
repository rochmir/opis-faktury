// Atrapa ZiHeR: układ stron i zachowanie sesji jak w prawdziwych szablonach, dane zmyślone.
import http from 'node:http';

export const P = '/polnocny-zachod';
const CSRF = 'token-atrapy';
export const KAT = { // id kategorii w obu latach
  wplywy: [[332, 'Składki organizacyjne'], [333, 'Akcje zarobkowe'], [334, 'Darowizny']],
  wydatki: [[335, 'Wyposażenie'], [336, 'Wyżywienie']],
};
const GRANT = { id: 7, nazwa: 'ROHiS' };
// jednostka 7 jest nieaktywna: ZiHeR nie pozwala otworzyć jej książek
const JEDNOSTKI = { 5: ['311 - V ŚDH', 'V ŚDH'], 6: ['312 - VI DH', 'VI DH'], 7: ['313 - VII DH', 'VII DH'] };
const TERAZ = new Date().getFullYear();
const OSTATNI = (r) => `${r}-12-31`;
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const zl = (gr) => (gr / 100).toFixed(2);
const grosze = (s) => Math.round(Number(String(s).replace(/\s/g, '').replace(',', '.')) * 100);
const kropka = (gr) => (gr % 10 ? (gr / 100).toFixed(2) : (gr / 100).toFixed(1)); // jak BigDecimal w formularzu

export function nowyStan() {
  const ksiazki = {
    1234: { rok: 2026, typ: 2, saldo: 123456 },
    1235: { rok: 2026, typ: 1, saldo: 10000 },
    3001: { rok: 2027, typ: 2, saldo: 500000 },
    3002: { rok: 2027, typ: 1, saldo: 0 },
    4001: { rok: TERAZ - 3, typ: 2, saldo: 7000, jednostka: 6 },
    4002: { rok: TERAZ - 2, typ: 2, saldo: 8000, jednostka: 6 },
    4003: { rok: 2026, typ: 2, saldo: 9000, jednostka: 6 }, // rok wspólny z V ŚDH
    7001: { rok: 2026, typ: 2, saldo: 0, jednostka: 7 },
  };
  let item = 900;
  const wpis = (id, ksiazka, data, opis, numer, wydatek, kwoty, dodatki = {}) => ({
    id, ksiazka, data, opis, numer, wydatek, powiazany: null,
    pozycje: Object.entries(kwoty).map(([kat, kwota]) => ({ id: ++item, kat: Number(kat), kwota, procent: 0, dotacja: 0, ...dodatki[kat] })),
  });
  return {
    zalogowany: true,
    sesja: { rok: 2027, okres: null },
    jednostka: 5, // bieżąca jednostka w sesji
    ksiazki,
    wpisy: [
      wpis(101, 1234, '2026-01-10', 'Składka za obóz', '1/26', false, { 332: 31800, 334: 13200 }),
      wpis(102, 1234, '2026-03-05', 'Namiot  "duży" <b>x</b>', '2/26', true, { 335: 45000 }, { 335: { procent: 10000, dotacja: 5000 } }),
      wpis(103, 1234, '2026-06-20', 'Chleb', '3/26', true, { 336: 1250 }),
      wpis(104, 1234, '2026-09-01', 'Linka', '4/26', true, { 335: 999 }),
    ],
    nastepny: 200,
    zamknieteDo: {}, // ksiazka -> data
    zablokowane: new Set(), // wpisy, do których brak dostępu
    zgubOdpowiedz: null, // 'PUT' | 'POST': zapisz, ale odpowiedz błędem
    opoznienie: null, // (metoda, sciezka) => ms
    inwentarz: [{ data: '2026-02-01', nazwa: 'Kociołek' }, { data: '2026-04-01', nazwa: 'Saperka' }],
    zadania: [],
    inneNazwy: false, // listy nad książką bez znanych nazw funkcji
    bezList: false,
    pozycjaId: () => ++item,
  };
}

const otwarta = (s, ks, data = OSTATNI(s.ksiazki[ks].rok)) => !s.zamknieteDo[ks] || s.zamknieteDo[ks] < data;
const jednostkaKsiazki = (k) => k.jednostka ?? 5;
const znajdz = (s, jednostka, typ, rok) => Object.entries(s.ksiazki).find(([, k]) => jednostkaKsiazki(k) === jednostka && k.typ === typ && k.rok === rok);
// jak Journal.get_default / get_current_for_type: brakująca książka zostaje ZAŁOŻONA
function zaloz(s, jednostka, typ, rok) {
  const jest = znajdz(s, jednostka, typ, rok);
  if (jest) return jest;
  const id = Math.max(...Object.keys(s.ksiazki).map(Number)) + 1;
  s.ksiazki[id] = { rok, typ, saldo: 0, jednostka };
  return [String(id), s.ksiazki[id]];
}
const wpisyKsiazki = (s, id) => s.wpisy.filter((w) => w.ksiazka === id).sort((a, b) => a.data.localeCompare(b.data) || a.id - b.id);
const kategoria = (id) => [...KAT.wplywy, ...KAT.wydatki].find((k) => k[0] === id)[1];

function uklad(s, tresc, flash = {}) {
  const menu = s.zalogowany ? `<a href="${P}/ksiazka_finansowa">Książka finansowa</a> <a href="${P}/ksiazka_bankowa">Książka bankowa</a>` : '';
  const komunikaty = Object.entries(flash).map(([n, m]) => `<div class="alert alert-${{ notice: 'success', warning: 'warning' }[n] || 'danger'}"><a class="close">&#215;</a><div id="flash_${n}">${m}</div></div>`).join('');
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>ZiHeR</title>
<meta name="csrf-param" content="authenticity_token" /><meta name="csrf-token" content="${CSRF}" /></head>
<body><div class="container"><div class="navbar navbar-default"><div class="navbar-brand"><a href="${P}/">ZiHeR</a></div>${menu}</div>
${komunikaty}${tresc}
<div class="well well-small"><div class="col-md-4 text-center"><a href="http://www.zhr.pl">ZHR</a></div></div></div></body></html>`;
}

function stronaKsiazki(s, id, okres, flash, naStronie = '') {
  const ks = s.ksiazki[id];
  const wszystkie = wpisyKsiazki(s, id);
  const widoczne = wszystkie.filter((w) => !okres || (w.data >= okres.from && w.data <= okres.to));
  const typ = ks.typ === 2 ? 'Książka bankowa' : 'Książka finansowa';
  const suma = (w) => w.pozycje.reduce((a, p) => a + p.kwota, 0);
  let poz = okres ? wszystkie.filter((w) => w.data < okres.from).length : 0;
  let saldo = ks.saldo;
  const komorki = (w, lista, rodzaj) => lista.map(([k]) => {
    const p = w.pozycje.find((x) => x.kat === k);
    let tekst = p?.kwota ? zl(p.kwota) : '-';
    if (p?.procent && rodzaj === 'expense') tekst += `<br/><small><small><span class="text-muted">1,5%: ${zl(p.procent)}</span></small></small>`;
    if (p?.dotacja) tekst += `<br/><small><small><span class="text-muted">${GRANT.nazwa}: ${zl(p.dotacja)}</span></small></small>`;
    return `<td class="${rodzaj} ${rodzaj}_${k} text-right"><small>\n  ${tekst}\n</small></td>`;
  }).join('');
  const wiersze = widoczne.slice(0, Number(naStronie) || undefined).map((w) => {
    saldo += w.wydatek ? -suma(w) : suma(w);
    const ikony = otwarta(s, id, w.data)
      ? `<a href="${P}/entries/${w.id}/edit"><span class="glyphicon glyphicon-pencil">E</span></a><a data-confirm="Na pewno usunąć wpis?" data-method="delete" href="${P}/entries/${w.id}">U</a>`
      : '<span class="glyphicon glyphicon-pencil text-muted">E</span>';
    return `<tr><td><small><span style="display: block;">${++poz}.</span>${ikony}</small></td><td><small>${w.data}</small></td>
<td><small><span title='Opis dokumentu'>${esc(w.opis)}</span><hr/><span title='Numer dokumentu'>${esc(w.numer)}</span></small></td>
${komorki(w, KAT.wplywy, 'income')}<td class="income income_all text-right"><small>${w.wydatek ? '-' : zl(suma(w))}</small></td>
<td class="balance text-right"><small>${zl(saldo)}</small></td>
<td class="expense expense_all text-right"><small>${w.wydatek ? zl(suma(w)) : '-'}</small></td>${komorki(w, KAT.wydatki, 'expense')}</tr>`;
  }).join('');
  const nowe = otwarta(s, id)
    ? `<a class="btn btn-sm btn-success" href="${P}/entries/new?is_expense=false&journal_id=${id}">Nowy wpływ</a>
<a class="btn btn-sm btn-success" href="${P}/entries/new?is_expense=true&journal_id=${id}">Nowy wydatek</a>`
    : '<a href="javascript:alert(1)">Nowy wpływ</a>';
  const q = okres ? `?from=${okres.from}&to=${okres.to}` : '';
  const jednostka = jednostkaKsiazki(ks);
  // jak Unit.find_journal_years: lata z książkami i zawsze bieżący
  const lata = [...new Set([...Object.values(s.ksiazki).filter((k) => k.typ === ks.typ && jednostkaKsiazki(k) === jednostka).map((k) => k.rok), TERAZ])].sort();
  const pelna = JEDNOSTKI[jednostka][1];
  const th = (lista, r) => lista.map(([k, n]) => `<th class="${r}_${k}"><small><small>${n}</small></small></th>`).join('');
  return uklad(s, `<div class="row"><div class="col-md-6">${nowe}
<a class="btn btn-sm btn-primary" href="${P}/journals/${id}.csv${q}">CSV</a></div>
<div class="col-md-6"><script type="text/javascript">
function selectedUnitChanged(u) { location.href = "${P}/journals?unit_id=" + u + "&journal_type_id=${ks.typ}&year=${s.sesja.rok}"; }
function selectedYearChanged(y) { location.href = "${P}/journals?unit_id=${jednostka}&journal_type_id=${ks.typ}&year=" + y; }
</script><select onchange="selectedUnitChanged(this.value)">${Object.entries(JEDNOSTKI).filter(([j]) => j !== '7').map(([j, [n]]) => `<option value="${j}" ${Number(j) === jednostka ? "selected='selected'" : ''}>${n}</option>`).join('')}</select>
<select onchange="selectedYearChanged(this.value)">${lata.map((r) => `<option value="${r}" ${r === ks.rok ? "selected='selected'" : ''}>${r}</option>`).join('')}</select></div></div>
<form class="report-period${okres ? ' alert alert-warning' : ''}" action="${P}/journals/${id}" method="get">
<input type="text" name="from" value="${okres?.from || `${ks.rok}-01-01`}" readonly><input type="text" name="to" value="${okres?.to || `${ks.rok}-12-31`}" readonly></form>
<select onchange="selectedItemsNumberChanged(this.value)">${['10', '20', '50', ''].map((v) => `<option value="${v}" ${v === naStronie ? "selected='selected'" : ''}>${v || 'wszystkie'}</option>`).join('')}</select>
<table class="table table-condensed"><thead>
<tr><th colspan="7" class="balance-label" title="${typ} dla ${pelna}, ${ks.rok}">Saldo początkowe:</th><th colspan="4" class="balance" id="initial-balance"><span><small>\n ${zl(ks.saldo).replace('.', ',')} zł\n</small></span></th></tr>
<tr><th rowspan="2">#</th><th rowspan="2">Data</th><th rowspan="2">Opis</th><th colspan="3">Wpływy szczegółowo</th><th rowspan="2" class="income income_all">Razem</th><th rowspan="2" class="balance">Saldo</th><th rowspan="2" class="expense expense_all">Razem</th><th colspan="2">Wydatki szczegółowo</th></tr>
<tr>${th(KAT.wplywy, 'income')}${th(KAT.wydatki, 'expense')}</tr></thead>
${widoczne.length ? `<tbody class="border-top-bold">${wiersze}</tbody>` : ''}
<tfoot><tr><td colspan="3">Suma</td></tr>
${widoczne.length < wszystkie.length ? `<tr class="report-period-hidden"><td colspan="11">Nie pokazano ${wszystkie.length - widoczne.length} wpisów</td></tr>` : ''}</tfoot></table>`, flash);
}

function formularz(s, w, bledy = []) {
  const ks = s.ksiazki[w.ksiazka];
  const lista = w.wydatek ? KAT.wydatki : KAT.wplywy;
  const pola = lista.map(([k, nazwa], i) => {
    const p = w.pozycje.find((x) => x.kat === k);
    const n = `entry[items_attributes][${i}]`, idn = `entry_items_attributes_${i}`;
    const v = (x) => (p && x ? kropka(x) : '');
    const wyd = w.wydatek ? `<label for="${idn}_amount_one_percent">w tym 1,5%</label><input class="amount-input-one-percent" type="text" name="${n}[amount_one_percent]" id="${idn}_amount_one_percent" value="${v(p?.procent)}">
<label for='${idn}_item_grants_attributes_0_grant_name'>w tym ${GRANT.nazwa}</label>
<input class='amount-input-grants' type='text' value='${v(p?.dotacja)}' name='${n}[item_grants_attributes][0][amount]' id='${idn}_item_grants_attributes_0_amount'>
<input type='hidden' value='${GRANT.id}' name='${n}[item_grants_attributes][0][grant_id]'>
<input type='hidden' value='${p?.id ?? ''}' name='${n}[item_grants_attributes][0][item_id]'>
<input type='hidden' value='${p?.dotacja ? p.id + 5000 : ''}' name='${n}[item_grants_attributes][0][id]'>` : '';
    return `<div class="row"><div class="col-md-2"><label for="${idn}_amount">${nazwa}</label><input class="category form-control amount-input" type="text" name="${n}[amount]" id="${idn}_amount" value="${v(p?.kwota)}"></div>${wyd}
<input class="category_id" type="hidden" value="${k}" name="${n}[category_id]" id="${idn}_category_id"></div>${p?.id ? `<input type="hidden" value="${p.id}" name="${n}[id]" id="${idn}_id">` : ''}`;
  }).join('');
  const edycja = !!w.id;
  return `<div id="journal-year" data-source="${ks.rok}"></div>
<form class="${edycja ? 'edit_entry' : 'new_entry'}" id="${edycja ? `edit_entry_${w.id}` : 'new_entry'}" action="${P}/entries${edycja ? `/${w.id}` : ''}" accept-charset="UTF-8" method="post">
${edycja ? '<input type="hidden" name="_method" value="patch" autocomplete="off" />' : ''}<input type="hidden" name="authenticity_token" value="${CSRF}" autocomplete="off" />
${bledy.length ? `<div id="error_explanation"><ul>${bledy.map((b) => `<li>${esc(b)}</li>`).join('')}</ul></div>` : ''}
<input class="form-control" type="text" name="entry[date]" id="entry_date" value="${esc(w.data)}">
<input class="form-control" type="text" name="entry[document_number]" id="entry_document_number" value="${esc(w.numer)}">
<input class="form-control" type="text" name="entry[name]" id="entry_name" value="${esc(w.opis)}">
${pola}
<input type="hidden" value="${w.ksiazka}" name="entry[journal_id]" id="entry_journal_id"><input type="hidden" value="${w.wydatek}" name="entry[is_expense]" id="entry_is_expense">
<input type="text" id="total-sum" readonly><input type="submit" name="commit" value="Zapisz" class="btn btn-sm btn-success"></form>`;
}
const stronaNowego = (s, w, bledy) => uklad(s, `<h1>Nowy ${w.wydatek ? 'wydatek' : 'wpływ'}</h1>${formularz(s, w, bledy)}<a href="${P}/journals/${w.ksiazka}">Powrót do książki</a>`);
const stronaEdycji = (s, w, bledy) => uklad(s, `<h1>Edycja wpisu</h1>${formularz(s, w, bledy)}<a href="${P}/journals/${w.ksiazka}">Powrót do książki</a>`);
const stronaWpisu = (s, w, flash) => uklad(s, `<a class="btn btn-sm btn-primary" href="${P}/journals/${w.ksiazka}">Wyświetl książkę</a>
<strong>Nazwa:</strong> ${esc(w.opis)} <a href="${P}/entries/${w.id}/edit">Edytuj</a> <a href="${P}/journals/${w.ksiazka}">Wstecz</a>`, flash);

// jak w szablonie: tabela bez thead/tbody, więc nagłówki i „Razem” trafiają do jednego tbody
const stronaInwentarza = (s) => uklad(s, `<div class="row"><div class="col-md-6"><a href="${P}/inventory_entries/new?is_expense=false">Nowy przychód</a>
<ul class="dropdown-menu" style="display:none"><li><a href="${P}/inventory_entries.csv">CSV</a></li></ul></div></div>
<table class="table table-condensed"><tr><th rowspan="2">#</th><th>Data</th><th>Nazwa</th></tr><tr><th>Przychód</th></tr>
${s.inwentarz.map((w, i) => `<tr><td>${i + 1}.</td><td>${w.data}</td><td>${esc(w.nazwa)}</td></tr>`).join('')}
<tr><td class="text-right" colspan="2"><b>Razem: </b></td><td>0.00</td></tr></table>`);
const nowyInwentarz = (s) => uklad(s, `<form class="new_inventory_entry" action="${P}/inventory_entries" method="post"><input type="hidden" name="authenticity_token" value="${CSRF}">
${['date', 'document_number', 'remark', 'amount', 'total_value', 'stock_number', 'name'].map((n) => `<input type="text" name="inventory_entry[${n}]" id="inventory_entry_${n}">`).join('')}
<select name="inventory_entry[inventory_source_id]" id="inventory_entry_inventory_source_id"><option value="">Wybierz</option><option value="4">Zakup</option></select>
<input type="hidden" name="inventory_entry[is_expense]" value="false"><input type="submit" value="Zapisz"></form>`);

// ciało formularza -> nowy stan wpisu i błędy walidacji
function przyjmij(s, dane, stary) {
  const w = {
    id: stary?.id, powiazany: stary?.powiazany ?? null,
    ksiazka: Number(dane.get('entry[journal_id]')), wydatek: dane.get('entry[is_expense]') === 'true',
    data: dane.get('entry[date]'), opis: dane.get('entry[name]'), numer: dane.get('entry[document_number]'), pozycje: [],
  };
  for (let i = 0; dane.has(`entry[items_attributes][${i}][category_id]`); i++) {
    const n = `entry[items_attributes][${i}]`;
    const id = Number(dane.get(`${n}[id]`)) || s.pozycjaId();
    w.pozycje.push({ id, kat: Number(dane.get(`${n}[category_id]`)), kwota: grosze(dane.get(`${n}[amount]`) || 0), procent: grosze(dane.get(`${n}[amount_one_percent]`) || 0), dotacja: grosze(dane.get(`${n}[item_grants_attributes][0][amount]`) || 0) });
  }
  const bledy = [];
  if (!w.opis) bledy.push('Opis nie może być puste');
  if (!w.numer) bledy.push('Numer dokumentu nie może być puste');
  if (!w.data || Number(w.data.slice(0, 4)) !== s.ksiazki[w.ksiazka]?.rok) bledy.push('Wpis nie moze byc z innego roku');
  else if (!otwarta(s, w.ksiazka, w.data)) bledy.push('Aby zmieniać wpisy książka musi być otwarta');
  return { w, bledy };
}

export async function uruchomZiher(stan = nowyStan()) {
  let flash = {};
  const serwer = http.createServer(async (req, res) => {
    const s = stan;
    const url = new URL(req.url, `http://${req.headers.host}`);
    let tresc = '';
    for await (const c of req) tresc += c;
    const dane = new URLSearchParams(tresc);
    const metoda = req.method === 'POST' && dane.get('_method') === 'patch' ? 'PUT' : req.method;
    const sciezka = url.pathname.replace(P, '').replace(/^\//, '');
    const json = sciezka.endsWith('.json');
    const csv = sciezka.endsWith('.csv');
    if (sciezka === 'favicon.ico') { res.writeHead(404); return res.end(); }
    const czesci = sciezka.replace(/\.(json|csv)$/, '').split('/');
    s.zadania.push(`${metoda} ${sciezka}${url.search}`);

    const ms = s.opoznienie?.(metoda, sciezka);
    if (ms) await new Promise((r) => setTimeout(r, ms));

    const html = (body, status = 200) => { res.writeHead(status, { 'content-type': 'text/html; charset=utf-8' }); res.end(body); };
    const js = (obiekt, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(obiekt)); };
    const idz = (gdzie, nowe = {}) => { Object.assign(flash, nowe); res.writeHead(302, { location: `${P}/${gdzie}` }); res.end(); };
    const pobierzFlash = () => { const f = flash; flash = {}; return f; };

    if (req.method !== 'GET' && req.headers.origin !== `http://${req.headers.host}`) return js({ error: 'zły Origin' }, 422);
    if (sciezka === 'users/sign_in') return html(uklad(s, '<form><input type="password"></form>'));
    if (!s.zalogowany) return json ? js({ error: 'Zaloguj się' }, 401) : idz('users/sign_in');
    if (req.method !== 'GET' && (req.headers['x-csrf-token'] || dane.get('authenticity_token')) !== CSRF) return js({ error: 'zły token' }, 422);

    if (czesci[0] === 'ksiazka_finansowa' || czesci[0] === 'ksiazka_bankowa') {
      const typ = czesci[0] === 'ksiazka_bankowa' ? 2 : 1;
      return idz(`journals/${zaloz(s, s.jednostka, typ, s.sesja.rok)[0]}`);
    }
    if (czesci[0] === 'journals' && !czesci[1]) {
      const jednostka = Number(url.searchParams.get('unit_id'));
      const typ = Number(url.searchParams.get('journal_type_id'));
      const [id, k] = znajdz(s, jednostka, typ, Number(url.searchParams.get('year'))) || zaloz(s, jednostka, typ, TERAZ);
      s.sesja.rok = k.rok;
      s.jednostka = jednostka;
      return idz(`journals/${id}`);
    }
    if (czesci[0] === 'journals') {
      const id = Number(czesci[1]);
      const k = s.ksiazki[id];
      if (!k || k.jednostka === 7) return idz('ksiazka_finansowa', { alert: 'Nie masz dostępu do tej książki.' });
      if (csv) {
        res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8' });
        return res.end(['Data;Opis;Numer dokumentu', ...wpisyKsiazki(s, id).map((w) => `${w.data};${w.opis};${w.numer}`)].join('\n'));
      }
      // jak PeriodFilter: parametry zapisują okres w sesji, cały rok go kasuje
      let okres = null;
      const from = url.searchParams.get('from'), to = url.searchParams.get('to');
      if (from || to) {
        okres = from === `${k.rok}-01-01` && to === OSTATNI(k.rok) ? null : { from, to };
        s.sesja.okres = okres && { rok: k.rok, ...okres };
      } else if (s.sesja.okres?.rok === k.rok) okres = { from: s.sesja.okres.from, to: s.sesja.okres.to };
      s.sesja.rok = k.rok;
      s.jednostka = jednostkaKsiazki(k);
      if (s.sesja.okres && s.sesja.okres.rok !== k.rok) s.sesja.okres = null;
      const str = stronaKsiazki(s, id, okres, pobierzFlash(), url.searchParams.get('items') || '');
      if (s.bezList) return html(str.replace(/<select[\s\S]*?<\/select>/g, ''));
      return html(s.inneNazwy ? str.replace(/selected(Unit|Year)Changed/g, 'zmien$1') : str);
    }
    if (czesci[0] === 'inventory_entries') {
      if (czesci[1] === 'new') return html(nowyInwentarz(s));
      if (metoda === 'POST') {
        s.inwentarz.push({ data: dane.get('inventory_entry[date]'), nazwa: dane.get('inventory_entry[name]'), zrodlo: dane.get('inventory_entry[inventory_source_id]'), wartosc: dane.get('inventory_entry[total_value]') });
        return idz(`inventory_entries/${s.inwentarz.length}`);
      }
      return html(stronaInwentarza(s));
    }
    if (czesci[0] !== 'entries') return idz('ksiazka_finansowa');

    if (czesci[1] === 'new') {
      const ksiazka = Number(url.searchParams.get('journal_id'));
      return html(stronaNowego(s, { ksiazka, wydatek: url.searchParams.get('is_expense') === 'true', data: '', opis: '', numer: '', pozycje: [] }));
    }
    const zapisane = (w, komunikat) => {
      if (s.zgubOdpowiedz === metoda) { s.zgubOdpowiedz = null; return js({}, 502); }
      if (json) return metoda === 'POST' ? js({ id: w.id }, 201) : (res.writeHead(200), res.end());
      const nowe = { notice: komunikat };
      const o = s.sesja.okres;
      if (o && (w.data < o.from || w.data > o.to)) nowe.warning = `Wpis ma datę ${w.data}, a książka pokazuje część roku - po powrocie do książki nie będzie go widać. <a class="report-period-whole-year" href="${P}/journals/${w.ksiazka}?from=${o.rok}-01-01&to=${o.rok}-12-31">Pokaż książkę za cały rok</a>`;
      return idz(`entries/${w.id}`, nowe);
    };
    if (!czesci[1] && metoda === 'POST') {
      const { w, bledy } = przyjmij(s, dane);
      if (bledy.length) return json ? js({ base: bledy }, 422) : html(stronaNowego(s, w, bledy));
      w.id = ++s.nastepny;
      s.wpisy.push(w);
      return zapisane(w, 'Wpis dodany');
    }
    const w = s.wpisy.find((x) => x.id === Number(czesci[1]));
    if (!w) return js({ error: 'brak' }, 404);
    if (s.zablokowane.has(w.id)) return idz('ksiazka_finansowa', { alert: 'You are not authorized to access this page.' });
    if (czesci[2] === 'edit') return html(stronaEdycji(s, w));
    if (metoda === 'GET') return json ? js({ id: w.id, linked_entry_id: w.powiazany }) : html(stronaWpisu(s, w, pobierzFlash()));
    if (metoda === 'DELETE') { s.wpisy.splice(s.wpisy.indexOf(w), 1); return js({}); }
    const p = przyjmij(s, dane, w);
    if (p.bledy.length) return json ? js({ journal: p.bledy }, 422) : html(stronaEdycji(s, p.w, p.bledy));
    Object.assign(w, p.w);
    return zapisane(w, 'Zmiany zapisane');
  });
  await new Promise((r) => serwer.listen(0, '127.0.0.1', r));
  // „localhost” dla ZiHeR i „127.0.0.1” dla aplikacji: różne pochodzenia
  return { stan, port: serwer.address().port, url: `http://localhost:${serwer.address().port}${P}/`, stop: () => { serwer.closeAllConnections(); serwer.close(); } };
}

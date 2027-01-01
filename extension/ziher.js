// Skrypt w karcie ZiHeR: przeniesiona nakładka oraz operacje dla VATry (K2, K3).
// Wszystko, co zmienia ZiHeR, idzie stąd (ten sam origin i token CSRF).
(function () {
  'use strict';
  const api = globalThis.browser ?? chrome;
  const D = globalThis.ZiherDane;
  const { norm } = D;

  const DELAY_MS = 300; // przerwa między żądaniami importu/usuwania
  const LOGOWANIE = 'Zaloguj się do ZiHeR w otwartej karcie.';
  const POWROT_WAZNY_MS = 60000;
  const app = () => { // adres aplikacji z manifestu (wpisuje go serwer)
    const w = api.runtime.getManifest().content_scripts.find((s) => s.js.includes('most.js')).matches[0];
    return new URL(w.replace(/\*$/, '')).origin;
  };

  // ---------- narzędzia ----------
  const ls = {
    get(k, d = null) { try { const v = localStorage.getItem(k); return v === null ? d : JSON.parse(v); } catch { return d; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
    del(k) { try { localStorage.removeItem(k); } catch {} },
  };
  const prefs = { // ustawienia zapamiętane między odświeżeniami
    get: (k, d) => ls.get('ziher:prefs', {})[k] ?? d,
    set: (k, v) => ls.set('ziher:prefs', { ...ls.get('ziher:prefs', {}), [k]: v }),
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const isZero = (s) => { const v = norm(s); return v === '' || v === '-' || Number(v.replace(',', '.')) === 0; };
  const toNum = (s) => (isZero(s) ? 0 : Number(norm(s).replace(/\s/g, '').replace(',', '.')));
  const csrf = (doc = document) => doc.querySelector('meta[name="csrf-token"]')?.content;
  const parseHtml = (html) => new DOMParser().parseFromString(html, 'text/html');
  function el(tag, props = {}, ...dzieci) {
    const { attrs = {}, ...reszta } = props;
    const e = Object.assign(document.createElement(tag), reszta);
    for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
    e.append(...dzieci);
    return e;
  }
  // W Firefoksie tylko content.fetch wysyła Origin strony
  const pobierz = (url, opcje = {}) => {
    const o = { credentials: 'same-origin', ...opcje };
    return globalThis.content?.fetch ? globalThis.content.fetch(url, o) : fetch(url, o);
  };
  // jedna operacja naraz (także między kartami): chroni filtr w sesji i ponowienia zapisu
  let kolejka = Promise.resolve();
  function poKolei(fn) {
    if (navigator.locks) return navigator.locks.request('opisfv-ziher', fn);
    const wynik = kolejka.then(fn);
    kolejka = wynik.catch(() => {});
    return wynik;
  }

  // ---------- sieć: strony i zapisy ZiHeR ----------
  class Niezalogowany extends Error { constructor() { super(LOGOWANIE); this.niezalogowany = true; } }
  const wylogowanie = (r) => r.status === 401 || /\/users\/sign_in/.test(r.url);

  async function adresBazy() {
    const zeStrony = document.body && D.baza(document, location.href);
    if (zeStrony) return zeStrony;
    const { 'opisfv:baza': zapisana } = await api.storage.local.get('opisfv:baza');
    if (!zapisana || new URL(zapisana).origin !== location.origin) throw new Niezalogowany();
    return zapisana;
  }

  async function strona(baza, sciezka) {
    const url = new URL(sciezka, baza).href;
    const r = await pobierz(url);
    if (wylogowanie(r)) throw new Niezalogowany();
    if (!r.ok) throw new Error(`ZiHeR odpowiedział błędem HTTP ${r.status}.`);
    const doc = parseHtml(await r.text());
    if (!D.baza(doc, r.url)) throw new Niezalogowany();
    return { doc, url: r.url, chciany: url };
  }
  // odmowa dostępu to przekierowanie z komunikatem, a nie błąd HTTP
  function bezPrzekierowania(s) {
    if (new URL(s.url).pathname !== new URL(s.chciany).pathname) {
      throw new Error(D.flash(s.doc, 'alert') || 'ZiHeR nie pozwolił otworzyć tej strony.');
    }
    return s;
  }

  async function zapisz(url, metoda, body, token) {
    const r = await pobierz(url, {
      method: metoda, body,
      headers: { 'X-CSRF-Token': token, Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' },
    });
    if (wylogowanie(r)) throw new Niezalogowany();
    if (r.redirected) throw new Error('ZiHeR odmówił zapisu. Sprawdź uprawnienia i stan konta w karcie ZiHeR.');
    if (!r.ok) {
      let opis = '';
      try { opis = Object.values(await r.json()).flat(2).join('; '); } catch {}
      throw new Error(opis || `ZiHeR nie zapisał wpisu (HTTP ${r.status}).`);
    }
    return r;
  }

  // Czytanie książek zmienia w sesji ZiHeR wybraną jednostkę, rok i okres. Zapamiętaj i przywróć.
  async function zachowajWidok(fn) {
    const baza = await adresBazy();
    const s = await strona(baza, 'ksiazka_finansowa');
    const id = new URL(s.url).pathname.match(/\/journals\/(\d+)$/)?.[1];
    const widok = { baza, doc: s.doc, id, filtr: D.filtr(s.doc), zmieniony: false };
    try {
      return await fn(widok);
    } finally {
      if (widok.zmieniony && id) {
        const okres = widok.filtr ? `?${new URLSearchParams(widok.filtr)}` : '';
        await strona(baza, `journals/${id}${okres}`).catch(() => {});
      }
    }
  }

  // Książka za cały rok, niezależnie od zapamiętanego okresu
  async function calaKsiazka(widok, id) {
    let doc = widok.doc;
    if (id !== widok.id || widok.filtr) {
      widok.zmieniony = true;
      doc = bezPrzekierowania(await strona(widok.baza, `journals/${id}`)).doc;
      if (D.filtr(doc)) {
        const rok = D.ksiazka(doc, id)?.rok;
        doc = bezPrzekierowania(await strona(widok.baza, `journals/${id}?from=${rok}-01-01&to=${rok}-12-31`)).doc;
      }
    }
    const k = D.ksiazka(doc, id);
    if (!k || D.niepelna(doc)) throw new Error('Nie udało się odczytać całej książki z ZiHeR.');
    return { k, doc };
  }

  // ---------- operacje K2 ----------
  const numerId = (v) => {
    if (!/^\d+$/.test(String(v))) throw new Error('Zły identyfikator.');
    return String(v);
  };

  function sprawdzDane(jest) {
    if (jest.data !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(jest.data)) throw new Error('Zła data.');
    for (const v of Object.values(jest.kwoty || {})) if (!Number.isInteger(v)) throw new Error('Kwoty muszą być w groszach.');
  }

  // Wpisuje kwoty w pola formularza; reszta pól zostaje bez zmian
  function wpiszKwoty(f, przed, po) {
    for (const nazwa of new Set([...Object.keys(przed), ...Object.keys(po)])) {
      const nowa = po[nazwa] || 0;
      if (nowa === (przed[nazwa] || 0)) continue;
      const p = f.pozycje.find((x) => x.nazwa === nazwa);
      if (!p) throw new Error(`Nie ma kategorii „${nazwa}” wśród ${f.wydatek ? 'wydatków' : 'wpływów'} tej książki.`);
      if ([p.procent, ...p.dotacje].some((x) => x && D.grosze(x.value) !== 0)) {
        throw new Error(`Kategoria „${nazwa}” ma część 1,5% lub dotacji. Popraw ten wpis ręcznie w ZiHeR.`);
      }
      p.kwota.value = nowa ? D.kwotaTekst(nowa) : '';
    }
  }

  function cialo(form) {
    const dane = new URLSearchParams(new FormData(form));
    dane.delete('_method');
    dane.delete('authenticity_token');
    return dane.toString();
  }

  async function zmien({ ksiazka, wpis, bylo, jest }) {
    const kid = numerId(ksiazka), id = numerId(wpis);
    if (!bylo || !jest) throw new Error('Brak danych do zmiany.');
    sprawdzDane(jest);
    const baza = await adresBazy();
    const s = bezPrzekierowania(await strona(baza, `entries/${id}/edit`));
    const f = D.formularz(s.doc);
    if (!f) throw new Error(D.flash(s.doc, 'alert') || 'Nie znaleziono formularza wpisu w ZiHeR.');
    if (f.ksiazka !== kid) throw new Error('Ten wpis należy do innej książki.');
    const teraz = D.stanFormularza(f);
    const cel = { ...teraz, ...jest };
    if (D.tenSamStan(teraz, cel)) return { stan: 'zapisano' }; // ponowienie po zgubionej odpowiedzi
    if (!D.tenSamStan(teraz, bylo)) return { stan: 'konflikt', teraz };

    // wpis połączony z drugą książką widać tylko w JSON
    const r = await pobierz(new URL(`entries/${id}.json`, baza).href, { headers: { Accept: 'application/json' } });
    if (wylogowanie(r)) throw new Niezalogowany();
    if (!r.ok || r.redirected) throw new Error('Nie udało się sprawdzić wpisu w ZiHeR.');
    if ((await r.json()).linked_entry_id != null) throw new Error('Ten wpis jest połączony z innym. Popraw go ręcznie w ZiHeR.');

    for (const k of ['data', 'opis', 'numer']) if (norm(cel[k]) !== norm(teraz[k])) f[k].value = cel[k];
    wpiszKwoty(f, teraz.kwoty, cel.kwoty);
    await zapisz(new URL(`entries/${id}.json`, baza).href, 'PUT', cialo(f.form), csrf(s.doc));
    return { stan: 'zapisano' };
  }

  async function dodaj({ ksiazka, wydatek, jest }) {
    const kid = numerId(ksiazka);
    if (typeof wydatek !== 'boolean' || !jest?.data || !jest.kwoty) throw new Error('Brak danych nowego wpisu.');
    sprawdzDane(jest);
    return zachowajWidok(async (widok) => {
      const { k } = await calaKsiazka(widok, kid);
      const juz = k.wpisy.find((w) => w.wydatek === wydatek && D.tenSamStan(w, jest));
      if (juz) return { stan: 'zapisano', id: juz.id };
      const s = bezPrzekierowania(await strona(widok.baza, `entries/new?is_expense=${wydatek}&journal_id=${kid}`));
      const f = D.formularz(s.doc);
      if (!f) throw new Error(D.flash(s.doc, 'alert') || 'Nie znaleziono formularza wpisu w ZiHeR.');
      f.data.value = jest.data;
      f.opis.value = jest.opis ?? '';
      f.numer.value = jest.numer ?? '';
      wpiszKwoty(f, {}, jest.kwoty);
      const r = await zapisz(new URL('entries.json', widok.baza).href, 'POST', cialo(f.form), csrf(s.doc));
      const nowy = r.status === 201 ? (await r.json()).id : null;
      if (!nowy) throw new Error('ZiHeR nie potwierdził zapisu. Sprawdź książkę.');
      return { stan: 'zapisano', id: String(nowy) };
    });
  }

  const TYP_BANKOWA = 2; // JournalType::BANK_TYPE_ID w ZiHeR

  // To samo, co wybór jednostki i roku nad książką. Gdy brakuje książki, ZiHeR zakłada pustą na bieżący rok.
  async function otworzBankowa(widok, jednostka, rok) {
    if (!D.lata(widok.doc)?.jednostki.some((j) => j.id === jednostka)) throw new Error('Nie masz w ZiHeR dostępu do tej jednostki.');
    widok.zmieniony = true;
    const s = await strona(widok.baza, `journals?unit_id=${jednostka}&journal_type_id=${TYP_BANKOWA}&year=${rok}`);
    const id = new URL(s.url).pathname.match(/\/journals\/(\d+)$/)?.[1];
    const k = id && D.ksiazka(s.doc, id);
    const wybor = D.lata(s.doc);
    if (!k?.bank || wybor?.jednostka !== jednostka) throw new Error(D.flash(s.doc, 'alert') || 'ZiHeR nie otworzył książki bankowej tej jednostki.');
    return { id, rok: k.rok, wybor };
  }

  async function wczytajKsiazke({ id, jednostka, rok }) {
    if (id !== undefined) {
      const kid = numerId(id);
      return zachowajWidok(async (widok) => (await calaKsiazka(widok, kid)).k);
    }
    const jid = numerId(jednostka), r = Number(numerId(rok));
    return zachowajWidok(async (widok) => {
      const b = await otworzBankowa(widok, jid, r);
      if (b.rok !== r) throw new Error(`W ZiHeR nie ma książki bankowej tej jednostki za ${r} rok.`);
      return (await calaKsiazka(widok, b.id)).k;
    });
  }

  // Wszystkie dostępne jednostki oraz lata książki bankowej jednej z nich (domyślnie bieżącej w ZiHeR)
  async function ksiazki({ jednostka } = {}) {
    return zachowajWidok(async (widok) => {
      const biezaca = D.lata(widok.doc);
      const rok = widok.id && D.ksiazka(widok.doc, widok.id)?.rok;
      if (!biezaca || !rok) {
        const co = `książka ${widok.id ? 'otwarta' : 'nieotwarta'}, rok ${rok || '?'}, listy: ${D.opisList(widok.doc)}`;
        throw new Error(`${D.flash(widok.doc, 'alert') || 'Strona książki finansowej w ZiHeR wygląda inaczej, niż się spodziewam.'} (${co})`);
      }
      const { jednostki } = biezaca;
      const wybrana = jednostki.some((j) => j.id === jednostka) ? jednostka : biezaca.jednostka;
      const { wybor } = await otworzBankowa(widok, wybrana, rok);
      return { jednostki, jednostka: wybrana, lata: wybor.lata.sort((a, b) => b - a) };
    });
  }

  const OPERACJE = { ksiazki, ksiazka: wczytajKsiazke, zmien, dodaj };

  // jest zalogowanie? Stara karta logowania może już mieć ważną sesję, więc sprawdzamy na serwerze
  async function zalogowany() {
    if (D.baza(document, location.href)) return true;
    // pod blokadą, bo to żądanie czyta sesję, którą w tej chwili może zmieniać trwająca operacja
    try { await poKolei(async () => strona(await adresBazy(), 'ksiazka_finansowa')); return true; } catch { return false; }
  }

  const gotowa = new Promise((r) => {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', r, { once: true });
    else r();
  });

  api.runtime.onMessage.addListener((m, nadawca, odpowiedz) => {
    if (nadawca.id !== api.runtime.id) return false;
    if (m?.typ === 'ping') {
      gotowa.then(zalogowany).then((z) => odpowiedz({ zalogowany: z }));
      return true;
    }
    if (m?.typ !== 'op' || !Object.hasOwn(OPERACJE, m.op)) return false;
    gotowa.then(() => poKolei(() => OPERACJE[m.op](m.args || {})))
      .then((ok) => odpowiedz({ ok }), (e) => odpowiedz({ blad: e.message, niezalogowany: !!e.niezalogowany }));
    return true;
  });

  // ---------- motyw wybrany w aplikacji (zapisuje go most.js); brak = jak w systemie ----------
  const ustawMotyw = (m) => { if (m) document.documentElement.dataset.theme = m; else delete document.documentElement.dataset.theme; };
  api.storage.local.get('opisfv:motyw').then((o) => ustawMotyw(o['opisfv:motyw']));
  api.storage.onChanged.addListener((z) => { if (z['opisfv:motyw']) ustawMotyw(z['opisfv:motyw'].newValue); });

  // ---------- panel (wspólny dla API książek i inwentarza) ----------
  function createPanel(title, przyciski) {
    const arrow = el('span');
    const head = el('div', { className: 'zh' }, title, arrow);
    const stop = el('button', { className: 'zb', type: 'button', disabled: true }, 'Stop');
    const dry = el('input', { type: 'checkbox', attrs: { 'data-a': 'dry', style: 'margin:0' } });
    const status = el('div', { className: 'zs' });
    const logEl = el('pre');
    const body = el('div', { className: 'zbody' },
      el('div', { className: 'zrow' }, ...przyciski, stop),
      el('label', { className: 'zc' }, dry, ' tylko próba (nic nie wysyłaj)'),
      status, logEl);
    document.body.appendChild(el('div', { id: 'zp' }, head, body));
    const setMin = (min) => { body.style.display = min ? 'none' : ''; arrow.textContent = min ? '▲ rozwiń' : '▼ zwiń'; };
    setMin(prefs.get('panelMin', true));
    dry.checked = prefs.get('dryRun', true);
    head.onclick = () => { const min = body.style.display !== 'none'; setMin(min); prefs.set('panelMin', min); };
    dry.onchange = () => prefs.set('dryRun', dry.checked);
    const ui = {
      stopped: false,
      get dry() { return dry.checked; },
      log(m) { logEl.append(m + '\n'); logEl.scrollTop = logEl.scrollHeight; },
      status(m) { status.textContent = m; },
      busy(on) { stop.disabled = !on; ui.stopped = false; },
    };
    stop.onclick = () => { ui.stopped = true; ui.log('Zatrzymywanie po bieżącym żądaniu...'); };
    return ui;
  }
  const przycisk = (klasa, napis, props = {}) => el('button', { type: 'button', className: `zb ${klasa}`, ...props }, napis);
  const wyborPliku = (napis, akceptuj, klasa) => {
    const input = el('input', { type: 'file', accept: akceptuj });
    return { input, label: el('label', { className: `zb ${klasa}` }, napis, input) };
  };

  function download(name, content, type) {
    const a = el('a', { href: URL.createObjectURL(new Blob([content], { type })), download: name });
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  }
  function readCsv(text, sep) {
    const lines = text.replace(/^﻿/, '').split(/\r?\n/).filter((l) => l.trim() !== '');
    sep = sep || (lines[0]?.includes('\t') ? '\t' : ';');
    return lines.map((l) => l.split(sep));
  }

  // Kolejka z zapamiętanym postępem: po przerwaniu wybierz ten sam plik, import ruszy od miejsca przerwania
  async function runJobs(ui, key, file, jobs, send) {
    const p = ls.get(key);
    const start = p && p.file === file && p.total === jobs.length ? p.done : 0;
    if (start) ui.log(`Wznawiam od pozycji ${start + 1}/${jobs.length}.`);
    ui.busy(true);
    for (let i = start; i < jobs.length; i++) {
      if (ui.stopped) { ui.log(`Zatrzymano po ${i} pozycjach.`); return ui.busy(false); }
      if (ui.dry) { ui.log(`[próba] ${i + 1}. ${jobs[i].label}`); continue; }
      const err = await send(jobs[i]).catch((e) => e.message);
      if (err) {
        ui.log(`BŁĄD pozycja ${i + 1} (${jobs[i].label}): ${err}`);
        ui.log('Import wstrzymany. Popraw dane i wybierz plik ponownie, aby wznowić.');
        ui.status('Import wstrzymany na błędzie');
        return ui.busy(false);
      }
      ls.set(key, { file, total: jobs.length, done: i + 1 });
      ui.status(`Import: ${i + 1}/${jobs.length}`);
      await sleep(DELAY_MS);
    }
    if (!ui.dry) { ls.del(key); ui.log('Import zakończony. Odśwież stronę i sprawdź saldo.'); ui.status('Import zakończony'); }
    ui.busy(false);
  }

  // ---------- moduł API: książka finansowa / bankowa ----------
  function initJournalApi() {
    const newLink = document.querySelector('a[href*="entries/new?"][href*="journal_id="]');
    if (!newLink) return;
    const u = new URL(newLink.href);
    const journalId = u.searchParams.get('journal_id');
    if (!/^\d+$/.test(journalId)) return;
    const base = u.origin + u.pathname.replace(/\/entries\/new$/, '');
    const KEY_BACKUP = `ziherapi:backup:${journalId}`, KEY_PROGRESS = `ziherapi:progress:${journalId}`;
    const IGNORED = ['Data', 'Opis', 'Numer dokumentu', 'Wpływy razem', 'Wydatki razem', 'Wydatki razem 1,5%'];

    const bBackup = przycisk('p', '1. Kopia'), bClear = przycisk('d', '2. Wyczyść');
    const plik = wyborPliku('3. Plik CSV', '.csv,.tsv,.txt', '');
    const importBtn = przycisk('s', 'Importuj', { disabled: true });
    const ui = createPanel(`ZiHeR API · książka #${journalId}`, [bBackup, bClear, plik.label, importBtn]);
    const refresh = () => { const b = ls.get(KEY_BACKUP); ui.status(b ? `Kopia zapisana: ${b.at} (${b.count} wpisów)` : 'Brak kopii: najpierw krok 1.'); };
    refresh();
    const pr = ls.get(KEY_PROGRESS);
    if (pr) ui.log(`Niedokończony import: ${pr.done}/${pr.total} (plik ${pr.file}). Wybierz ten sam plik, aby wznowić.`);

    // cały rok, także gdy na ekranie jest tylko wybrany okres
    const entryIds = () => poKolei(() => zachowajWidok(async (widok) => {
      const { doc } = await calaKsiazka(widok, journalId);
      const ids = [...doc.querySelectorAll('a[data-method="delete"][href*="/entries/"]')]
        .map((a) => (a.getAttribute('href').match(/\/entries\/(\d+)$/) || [])[1]).filter(Boolean);
      return { ids, html: `<!DOCTYPE html>\n${doc.documentElement.outerHTML}` };
    }));

    bBackup.onclick = async () => {
      try {
        ui.status('Zapisywanie kopii...');
        const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
        const r = await pobierz(`${base}/journals/${journalId}.csv`); // CSV bez parametrów to cały rok
        if (!r.ok || r.redirected) throw new Error(`nie udało się pobrać CSV (HTTP ${r.status})`);
        const csv = await r.text();
        const { ids, html } = await entryIds();
        download(`ziher_kopia_${journalId}_${stamp}.csv`, csv, 'text/csv;charset=utf-8');
        download(`ziher_kopia_${journalId}_${stamp}.html`, html, 'text/html;charset=utf-8');
        ls.set(KEY_BACKUP, { at: new Date().toLocaleString('pl-PL'), count: ids.length });
        ui.log(`Kopia: ${csv.trim().split('\n').length - 1} wierszy CSV, ${ids.length} wpisów. Sprawdź oba pliki w Pobranych.`);
        refresh();
      } catch (e) { ui.log('BŁĄD kopii: ' + e.message); ui.status('Kopia nieudana'); }
    };

    bClear.onclick = async () => {
      const b = ls.get(KEY_BACKUP);
      if (!b) return alert('Najpierw zapisz kopię (krok 1).');
      try {
        const { ids } = await entryIds();
        if (!ids.length) return ui.log('Książka jest już pusta.');
        if (prompt(`Usunąć WSZYSTKIE ${ids.length} wpisów z książki #${journalId}?\nKopia: ${b.at}\n\nWpisz USUŃ, aby potwierdzić.`) !== 'USUŃ') return ui.log('Czyszczenie anulowane.');
        ui.busy(true);
        let ok = 0;
        for (const id of ids) {
          if (ui.stopped) break;
          try {
            await zapisz(`${base}/entries/${id}.json`, 'DELETE', undefined, csrf());
            ok++;
          } catch (e) { ui.log(`  wpis ${id}: ${e.message}`); }
          ui.status(`Usuwanie: ${ok}/${ids.length}`);
          await sleep(DELAY_MS);
        }
        const left = (await entryIds()).ids.length;
        ui.log(`Usunięto ${ok}/${ids.length}. Zostało w książce: ${left}.`);
        ui.status(left ? `Uwaga: zostało ${left} wpisów` : 'Książka wyczyszczona');
        ls.del(KEY_BACKUP); // kolejne czyszczenie wymaga nowej kopii
      } catch (e) { ui.log('BŁĄD czyszczenia: ' + e.message); }
      ui.busy(false);
    };

    async function categoryMap(isExpense) {
      const r = await pobierz(`${base}/entries/new?is_expense=${isExpense}&journal_id=${journalId}`);
      const doc = parseHtml(await r.text());
      const map = {};
      doc.querySelectorAll('input[name^="entry[items_attributes]"][name$="[category_id]"]').forEach((inp) => {
        const idx = inp.name.match(/\[items_attributes\]\[(\d+)\]/)[1];
        const label = doc.querySelector(`label[for="entry_items_attributes_${idx}_amount"]`);
        if (!label) return;
        // dotacje (np. „w tym ROHiS”): kolumna CSV „<kategoria> <dotacja>”, np. „Wyżywienie ROHiS”
        const grants = [...doc.querySelectorAll(`input[name^="entry[items_attributes][${idx}][item_grants_attributes]"][name$="[amount]"]`)].map((g) => {
          const k = g.name.match(/\[item_grants_attributes\]\[(\d+)\]/)[1];
          const gl = doc.querySelector(`label[for="entry_items_attributes_${idx}_item_grants_attributes_${k}_grant_name"]`);
          const gid = doc.querySelector(`input[name="entry[items_attributes][${idx}][item_grants_attributes][${k}][grant_id]"]`);
          return { k, name: norm(gl ? gl.textContent : '').replace(/^w tym /i, ''), grantId: gid ? gid.value : '' };
        }).filter((g) => g.name && g.grantId);
        map[norm(label.textContent)] = { idx, categoryId: inp.value, onePct: !!doc.getElementById(`entry_items_attributes_${idx}_amount_one_percent`), grants };
      });
      return map;
    }

    let plan = null;
    plik.input.onchange = async (ev) => {
      const file = ev.target.files[0]; ev.target.value = '';
      if (!file) return;
      plan = null; importBtn.disabled = true;
      try {
        const [head, ...rows] = readCsv(await file.text());
        const header = head.map(norm);
        for (const c of ['Data', 'Opis', 'Numer dokumentu']) if (!header.includes(c)) throw new Error(`brak kolumny "${c}"`);
        const [inc, exp] = await Promise.all([categoryMap(false), categoryMap(true)]);
        const grantCols = {};
        for (const [label, c] of Object.entries(exp)) for (const g of c.grants) grantCols[`${label} ${g.name}`] = label;
        const expKey = (h) => (exp[h] ? h : exp[h.replace(/ 1,5%$/, '')] ? h.replace(/ 1,5%$/, '') : grantCols[h] || null);
        const errors = [], warns = [], jobs = [];
        let sumIn = 0, sumOut = 0;
        rows.forEach((cells, i) => {
          const line = i + 2;
          const rec = Object.fromEntries(header.map((h, j) => [h, (cells[j] ?? '').trim()]));
          const amounts = header.filter((h) => !IGNORED.includes(h) && !isZero(rec[h]));
          const incCols = amounts.filter((h) => inc[h]), expCols = amounts.filter(expKey);
          const unknown = amounts.filter((h) => !inc[h] && !expKey(h));
          if (unknown.length) return errors.push(`wiersz ${line}: nieznane kolumny ${unknown.join(', ')}`);
          if (incCols.length && expCols.length) return errors.push(`wiersz ${line}: kwoty i we wpływach, i w wydatkach`);
          if (!incCols.length && !expCols.length) return errors.push(`wiersz ${line}: brak kwot`);
          if (!/^\d{4}-\d{2}-\d{2}$/.test(rec['Data'])) return errors.push(`wiersz ${line}: zła data "${rec['Data']}"`);
          const isExpense = expCols.length > 0, map = isExpense ? exp : inc;
          const body = new URLSearchParams({
            'entry[date]': rec['Data'], 'entry[document_number]': rec['Numer dokumentu'], 'entry[name]': rec['Opis'],
            'entry[journal_id]': journalId, 'entry[is_expense]': String(isExpense),
          });
          let total = 0;
          for (const [label, c] of Object.entries(map)) {
            const p = `entry[items_attributes][${c.idx}]`, amt = isZero(rec[label]) ? '' : rec[label];
            body.set(`${p}[amount]`, amt);
            if (c.onePct) body.set(`${p}[amount_one_percent]`, isZero(rec[`${label} 1,5%`]) ? '' : rec[`${label} 1,5%`]);
            for (const g of c.grants || []) {
              const gv = rec[`${label} ${g.name}`];
              if (!isZero(gv) && toNum(gv) - toNum(amt) > 0.005) errors.push(`wiersz ${line}: ${label} ${g.name} ${gv} > ${label} ${amt || 0}`);
              body.set(`${p}[item_grants_attributes][${g.k}][amount]`, isZero(gv) ? '' : gv);
              body.set(`${p}[item_grants_attributes][${g.k}][grant_id]`, g.grantId);
            }
            body.set(`${p}[category_id]`, c.categoryId);
            total += toNum(amt);
          }
          const declared = toNum(rec[isExpense ? 'Wydatki razem' : 'Wpływy razem']);
          if (header.includes('Wpływy razem') && Math.abs(declared - total) > 0.005) warns.push(`wiersz ${line}: suma kolumn ${total.toFixed(2)} ≠ razem ${declared.toFixed(2)} (wysłane zostaną kolumny)`);
          if (isExpense) sumOut += total; else sumIn += total;
          jobs.push({ body: body.toString(), label: `${rec['Data']} ${isExpense ? 'wydatek' : 'wpływ'} ${total.toFixed(2)} ${rec['Opis'].slice(0, 50)}` });
        });
        ui.log(`Plik ${file.name}: ${jobs.length} wpisów, wpływy ${sumIn.toFixed(2)}, wydatki ${sumOut.toFixed(2)}, netto ${(sumIn - sumOut).toFixed(2)}.`);
        [...errors, ...warns].forEach((e) => ui.log('  ! ' + e));
        if (errors.length) return ui.status('Popraw plik: są wiersze z błędami');
        plan = { file: file.name, jobs };
        importBtn.disabled = false;
        ui.status('Gotowe do importu');
      } catch (e) { ui.log('BŁĄD odczytu CSV: ' + e.message); }
    };

    importBtn.onclick = async () => {
      if (!plan) return;
      const p = ls.get(KEY_PROGRESS);
      const resuming = p && p.file === plan.file && p.total === plan.jobs.length;
      if (!ui.dry && !resuming) {
        let ids;
        try { ({ ids } = await entryIds()); } catch (e) { return ui.log('BŁĄD: ' + e.message); }
        if (ids.length && !confirm(`Książka nie jest pusta (${ids.length} wpisów). Importować mimo to? Powstaną duplikaty.`)) return;
      }
      importBtn.disabled = true;
      await runJobs(ui, KEY_PROGRESS, plan.file, plan.jobs, async (job) => {
        await zapisz(`${base}/entries.json`, 'POST', job.body, csrf());
        return null;
      });
      importBtn.disabled = false;
    };
  }

  // ---------- import inwentarza (w tle, bez przeładowań) ----------
  // CSV: data;nr inw.;nazwa;nr dok.;źródło;ilość;wartość;uwagi
  function initInventoryImport() {
    const base = location.origin + location.pathname.replace(/\/inventory_entries.*$/, '');
    const NEW_URL = `${base}/inventory_entries/new?is_expense=false`;
    const KEY = 'ziher:inv:progress';
    const FIELDS = { date: 'date', docNum: 'document_number', invNum: 'stock_number', name: 'name', qty: 'amount', price: 'total_value', desc: 'remark' };

    const plik = wyborPliku('Plik CSV', '.csv', 'p');
    const importBtn = przycisk('s', 'Importuj', { disabled: true });
    const ui = createPanel('Import inwentarza', [plik.label, importBtn]);
    const pr = ls.get(KEY);
    if (pr) ui.log(`Niedokończony import: ${pr.done}/${pr.total} (plik ${pr.file}). Wybierz ten sam plik, aby wznowić.`);

    let plan = null;
    plik.input.onchange = async (ev) => {
      const file = ev.target.files[0]; ev.target.value = '';
      if (!file) return;
      let rows = readCsv(await file.text(), ';');
      if (rows.length && !/^\d{4}-\d{2}-\d{2}$/.test(norm(rows[0][0]))) rows = rows.slice(1); // pomiń nagłówek
      const jobs = rows.map((c) => {
        const [date, invNum, name, docNum, source, qty, price, desc] = c.map(norm);
        const it = { date, invNum, name, docNum, source, qty, price: (price || '').replace(/\s/g, '').replace(',', '.'), desc };
        return { it, label: `${it.date} ${it.invNum || '-'} ${(it.name || '').slice(0, 40)}` };
      });
      plan = { file: file.name, jobs };
      ui.log(`Plik ${file.name}: ${jobs.length} pozycji.`);
      importBtn.disabled = !jobs.length;
      ui.status('Gotowe do importu');
    };

    importBtn.onclick = async () => {
      if (!plan) return;
      importBtn.disabled = true;
      await runJobs(ui, KEY, plan.file, plan.jobs, async ({ it }) => {
        const doc = parseHtml(await (await pobierz(NEW_URL)).text()); // świeży token i aktualna lista źródeł
        const form = doc.querySelector('form[action*="inventory_entries"]');
        if (!form) return 'nie znaleziono formularza';
        for (const [k, id] of Object.entries(FIELDS)) {
          const f = doc.getElementById(`inventory_entry_${id}`);
          if (it[k] && !f) return `brak pola ${id} w formularzu`;
          if (f && it[k]) f.value = it[k];
        }
        if (it.source) {
          const sel = doc.getElementById('inventory_entry_inventory_source_id');
          const opt = sel && [...sel.options].find((o) => o.text.toLowerCase().includes(it.source.toLowerCase()));
          if (!opt) return `nie znaleziono źródła "${it.source}"`;
          sel.value = opt.value;
        }
        const r = await pobierz(new URL(form.getAttribute('action'), location.origin).href, {
          method: 'POST', body: new URLSearchParams(new FormData(form)).toString(),
          headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' },
        });
        if (!r.ok) return `HTTP ${r.status}`;
        if (/\/inventory_entries\/\d+/.test(r.url)) return null; // przekierowanie na zapisany wpis
        const err = parseHtml(await r.text()).querySelector('.alert-danger, #error_explanation');
        return err ? norm(err.textContent).slice(0, 300) : 'brak potwierdzenia zapisu: sprawdź w książce, czy pozycja jest';
      });
      importBtn.disabled = false;
    };
  }

  // ---------- dopasowanie tabeli do szerokości okna (bez przewijania w poziomie) ----------
  // Pomniejsza tabelę (CSS zoom), jeśli po zwężeniu nadal nie mieści się w oknie.
  function fitToWidth(table) {
    const fit = () => {
      table.style.zoom = '';
      const avail = table.parentElement.clientWidth;
      const need = table.scrollWidth;
      if (need > avail) table.style.zoom = Math.max(0.6, avail / need).toFixed(3);
    };
    fit();
    let t; window.addEventListener('resize', () => { clearTimeout(t); t = setTimeout(fit, 150); });
    return fit;
  }

  // Książka finansowa/bankowa: ukrywa kategorie bez żadnej kwoty (zapamiętane), potem dopasowuje szerokość.
  function fitJournalTable(table, controls) {
    const cats = [...table.querySelectorAll('thead th[class*="income_"], thead th[class*="expense_"]')]
      .map((th) => [...th.classList].find((c) => /^(income|expense)_\d+$/.test(c))).filter(Boolean);
    const empty = cats.filter((c) => [...table.querySelectorAll(`tbody td.${c}, tfoot td.${c}`)].every((td) => /^-?$/.test(td.textContent.trim())));
    const style = document.head.appendChild(el('style'));
    const groups = [...table.querySelectorAll('thead th')].filter((th) => /szczegółowo/i.test(th.textContent));
    const groupCount = (g) => cats.filter((c) => c.startsWith(/wpływy/i.test(g.textContent) ? 'income_' : 'expense_'));
    let hide = prefs.get('hideEmptyCols', true);
    let fit = () => {};
    const btn = el('a', { className: 'btn btn-sm btn-default', attrs: { style: 'margin-left:8px' } });
    const apply = () => {
      const hidden = hide ? empty : [];
      style.textContent = hidden.map((c) => `table.table .${c}`).join(',') + (hidden.length ? '{display:none!important}' : '');
      groups.forEach((g) => {
        const n = groupCount(g).filter((c) => !hidden.includes(c)).length;
        g.colSpan = Math.max(n, 1);
        g.style.display = n ? '' : 'none';
      });
      btn.textContent = hide ? `Pokaż puste kolumny (${empty.length})` : 'Ukryj puste kolumny';
      fit();
    };
    btn.onclick = (e) => { e.preventDefault(); hide = !hide; prefs.set('hideEmptyCols', hide); apply(); };
    if (empty.length && controls) controls.appendChild(btn);
    apply();
    fit = fitToWidth(table);
    apply();
  }

  // ---------- przycisk „Opisz FV” przy wydatkach (K3) ----------
  function initOpiszFv(id) {
    const k = D.ksiazka(document, id);
    if (!k) return;
    const rows = document.querySelector('table.table').tBodies[0]?.rows;
    k.wpisy.forEach((w, i) => {
      if (!w.wydatek) return;
      const dane = { v: 1, ksiazka: k.id, wpis: w.id, lp: w.lp, bank: k.bank, data: w.data, numer: w.numer, opis: w.opis, kwoty: w.kwoty, jednostka: k.jednostka, rok: k.rok };
      rows[i].cells[0].append(el('a', {
        className: 'opisfv-opisz', href: `${app()}/#ziher=${encodeURIComponent(JSON.stringify(dane))}`,
        target: '_blank', rel: 'noopener noreferrer',
      }, 'Opisz FV'));
    });
  }

  // Następny numer dokumentu osobno dla każdej książki
  const kluczNumeru = (id) => `ziher_next_doc_number:${id}`;
  function zapamietajNumer(id) {
    let max = 0, suffix = '';
    for (const s of document.querySelectorAll("table.table tbody span[title='Numer dokumentu']")) {
      const [n, y] = s.textContent.trim().split('/');
      const v = parseInt(n, 10);
      if (y && v > max) { max = v; suffix = y; }
    }
    const k = D.ksiazka(document, id);
    // przy części książki nie znamy ostatniego numeru: lepiej nie podpowiadać nic niż zajęty
    if (!k || D.niepelna(document)) sessionStorage.removeItem(kluczNumeru(id));
    else if (max) sessionStorage.setItem(kluczNumeru(id), `${max + 1}/${suffix}`);
    else if (!k.wpisy.length) sessionStorage.setItem(kluczNumeru(id), `1/${String(k.rok).slice(-2)}`);
    else sessionStorage.removeItem(kluczNumeru(id));
  }

  // ---------- tabela: sortowanie (zapamiętane), następny nr dokumentu ----------
  function initTablePage() {
    const isInventory = location.pathname.includes('inventory_entries');
    const journalId = location.pathname.match(/\/journals\/(\d+)$/)?.[1];
    if (journalId) {
      zapamietajNumer(journalId);
      initOpiszFv(journalId); // przed sortowaniem: wiersze w kolejności ze strony
    }

    const tbody = document.querySelector('table.table tbody');
    // w inwentarzu odnośniki CSV siedzą w zwiniętym menu, więc przycisk idzie obok „Nowy przychód”
    const controls = (!isInventory && document.querySelector('a[href*=".csv"]')?.parentNode) || document.querySelector('.col-md-6');
    if (tbody && controls) {
      // Wiersze w ZiHeR są od najstarszych; "od najnowszych" = odwrócenie kolejności (jedna operacja na DOM)
      // Inwentarz nie ma thead: nagłówki i „Razem” są w tym samym tbody i zostają na swoich miejscach
      const wszystkie = [...tbody.rows];
      const rows = wszystkie.filter((r) => !r.querySelector('th, td[colspan]'));
      const gora = wszystkie.filter((r) => r.querySelector('th'));
      const dol = wszystkie.filter((r) => !rows.includes(r) && !gora.includes(r));
      let desc = prefs.get('sortDesc', false);
      const btn = el('a', { className: 'btn btn-sm btn-default', attrs: { style: 'margin-left:8px' } });
      const render = () => {
        tbody.append(...gora, ...(desc ? [...rows].reverse() : rows), ...dol);
        btn.textContent = desc ? '↓ Od najnowszych' : '↑ Od najstarszych';
      };
      btn.onclick = (e) => { e.preventDefault(); desc = !desc; prefs.set('sortDesc', desc); render(); };
      controls.appendChild(btn);
      if (desc) render(); else btn.textContent = '↑ Od najstarszych';
    }

    const table = document.querySelector('table.table');
    if (table && !isInventory) fitJournalTable(table, controls);
    else if (table) fitToWidth(table);

    if (isInventory) initInventoryImport();
    else initJournalApi();
  }

  // ---------- formularz: domyślna data, nr dokumentu, podział składki ----------
  async function initFormPage() {
    const rok = Number(document.getElementById('journal-year')?.getAttribute('data-source')) || new Date().getFullYear();
    const date = document.getElementById('inventory_entry_date') || document.getElementById('entry_date');
    const dzis = new Date().toLocaleDateString('sv-SE'); // RRRR-MM-DD
    if (date && !date.value && dzis.startsWith(`${rok}-`)) date.value = dzis;

    const doc = document.getElementById('entry_document_number');
    const ksiazka = document.getElementById('entry_journal_id')?.value
      || document.querySelector('[name="entry[journal_id]"]')?.value;
    if (doc && !doc.value.trim()) doc.value = sessionStorage.getItem(kluczNumeru(ksiazka)) || '';

    const f = D.formularz(document);
    if (!f) return;
    const isIncome = /wpływ/i.test(document.querySelector('h1')?.textContent || '');
    const org = f.pozycje.find((p) => p.nazwa === 'Składki organizacyjne')?.kwota;
    const don = f.pozycje.find((p) => p.nazwa === 'Darowizny')?.kwota;
    if (!isIncome || !org || !don) return;

    const klucz = `opisfv:podzial:${rok}`;
    const stawki = (await api.storage.local.get(klucz))[klucz];
    if (!stawki) {
      org.parentNode.appendChild(el('span', { className: 'opisfv-podpowiedz' },
        `Podział składki: ustaw stawki na rok ${rok} w aplikacji VATra (Ustawienia → Składki).`));
      return;
    }
    const { wplata, skladka } = stawki;
    const zl = (gr) => D.kwotaTekst(gr).replace(/,00$/, '');
    const cb = el('input', { type: 'checkbox' });
    org.parentNode.appendChild(el('label', { attrs: { style: 'display:block;margin-top:6px;cursor:pointer' } },
      cb, ` Podział: składka roczna (${zl(skladka)}:${zl(wplata)} - Org/Darowizny)`));
    cb.checked = prefs.get('splitFee', false);
    const applySplit = () => {
      if (!cb.checked) return;
      const a = D.grosze(org.value), b = D.grosze(don.value);
      if (a === null || b === null || !(a + b)) return;
      const total = a + b, o = Math.round((total * skladka) / wplata);
      org.value = D.kwotaTekst(o);
      don.value = D.kwotaTekst(total - o); // reszta, żeby suma zgadzała się co do grosza
      don.dispatchEvent(new Event('input', { bubbles: true })); // przelicza pole "Suma" w ZiHeR
    };
    org.addEventListener('change', (e) => { if (e.isTrusted) { don.value = ''; applySplit(); } });
    cb.addEventListener('change', () => { prefs.set('splitFee', cb.checked); applySplit(); });
  }

  // ---------- po zapisie wpisu powrót do książki ----------
  const KLUCZ_POWROTU = 'opisfv:powrot', KLUCZ_OSTRZEZENIA = 'opisfv:ostrzezenie';

  function powrotDoKsiazki() {
    const od = Number(sessionStorage.getItem(KLUCZ_POWROTU));
    sessionStorage.removeItem(KLUCZ_POWROTU);
    // tylko strona potwierdzenia; nieudany zapis też ma adres /entries/<id>, ale z formularzem
    if (!od || Date.now() - od > POWROT_WAZNY_MS) return false;
    if (!/\/entries\/\d+$/.test(location.pathname) || !document.getElementById('flash_notice') || D.formularz(document)) return false;
    // odnośnik bez parametrów: ten z ostrzeżenia („cały rok”) skasowałby okres użytkownika
    const link = [...document.querySelectorAll('a[href*="/journals/"]')]
      .map((a) => new URL(a.href)).find((u) => u.origin === location.origin && !u.search && /\/journals\/\d+$/.test(u.pathname));
    if (!link) return false;
    const ostrzezenie = document.getElementById('flash_warning');
    if (ostrzezenie) {
      const a = ostrzezenie.querySelector('a');
      const tekstLinku = norm(a?.textContent);
      sessionStorage.setItem(KLUCZ_OSTRZEZENIA, JSON.stringify({
        tekst: norm(ostrzezenie.textContent).replace(tekstLinku, '').trim(), link: a?.href, tekstLinku,
      }));
    }
    location.replace(link.href);
    return true;
  }

  function pokazOstrzezenie() {
    let o = null;
    try { o = JSON.parse(sessionStorage.getItem(KLUCZ_OSTRZEZENIA)); } catch {}
    sessionStorage.removeItem(KLUCZ_OSTRZEZENIA);
    if (!o || !/\/journals\/\d+$/.test(location.pathname)) return;
    const box = el('div', { className: 'alert alert-warning', id: 'opisfv-ostrzezenie' }, o.tekst);
    if (o.link && new URL(o.link).origin === location.origin) box.append(' ', el('a', { href: o.link }, o.tekstLinku));
    const tabela = document.querySelector('table.table');
    (tabela ? tabela.parentNode : document.body).insertBefore(box, tabela);
  }

  // ---------- start ----------
  function route() {
    const baza = D.baza(document, location.href);
    if (baza) api.storage.local.set({ 'opisfv:baza': baza });
    if (powrotDoKsiazki()) return;
    pokazOstrzezenie();
    document.addEventListener('submit', (e) => {
      if (e.target.matches('form.new_entry, form.edit_entry, form#new_entry')) sessionStorage.setItem(KLUCZ_POWROTU, String(Date.now()));
    });
    const footer = document.querySelector('.well-small .text-center');
    if (footer) footer.append(el('span', { attrs: { style: 'opacity:.7' } }, ' | autorem wtyczki jest ', el('b', {}, 'Roch Rupar')));
    if (document.getElementById('entry_date') || document.getElementById('inventory_entry_date')) initFormPage();
    else if (document.querySelector('table.table')) initTablePage();
  }
  gotowa.then(route);
})();

// Tło: przekazuje operacje ze strony VATry do karty ZiHeR.
// Przeglądarka może uśpić ten proces w każdej chwili, więc nic ważnego nie trzymamy w pamięci.
'use strict';
const api = globalThis.browser ?? chrome;

const manifest = api.runtime.getManifest();
const pochodzenie = (wzorzec) => { try { return new URL(wzorzec.replace(/\*$/, '')).origin; } catch { return null; } };
const ZIHER = pochodzenie(manifest.host_permissions[0]);
const APP = pochodzenie(manifest.content_scripts.find((s) => s.js.includes('most.js')).matches[0]);

const LOGOWANIE = 'Zaloguj się do ZiHeR w otwartej karcie.';
const CZEKANIE_NA_KARTE_MS = 20000;
const W_KARCIE = ['ksiazki', 'ksiazka', 'zmien', 'dodaj'];

const spij = (ms) => new Promise((r) => setTimeout(r, ms));
const ping = (id) => api.tabs.sendMessage(id, { typ: 'ping' }).catch(() => null);
const pokaz = (id) => api.tabs.update(id, { active: true }).catch(() => {});

async function znajdzKarte() {
  let wylogowana = null;
  for (const karta of await api.tabs.query({ url: `${ZIHER}/*` })) {
    const odp = await ping(karta.id);
    if (odp?.zalogowany) return karta.id;
    if (odp) wylogowana = karta.id;
  }
  if (wylogowana === null) {
    const { 'opisfv:baza': baza } = await api.storage.local.get('opisfv:baza');
    const karta = await api.tabs.create({ url: baza ? `${baza}ksiazka_finansowa` : `${ZIHER}/`, active: false });
    const koniec = Date.now() + CZEKANIE_NA_KARTE_MS;
    let odp = null;
    while (!(odp = await ping(karta.id)) && Date.now() < koniec) await spij(200);
    if (odp?.zalogowany) return karta.id;
    wylogowana = karta.id;
  }
  await pokaz(wylogowana);
  throw new Error(LOGOWANIE);
}

// jedno szukanie naraz, żeby dwa zapytania nie otworzyły dwóch kart
let szukanie = null;
const karta = () => (szukanie ??= znajdzKarte().finally(() => { szukanie = null; }));

async function druzyna(args) {
  const rok = args?.rok, p = args?.podzial;
  if (!Number.isInteger(rok) || rok < 2000 || rok > 2200) throw new Error('Zły rok.');
  const klucz = `opisfv:podzial:${rok}`;
  if (p === null) await api.storage.local.remove(klucz);
  else {
    const { wplata, skladka } = p || {};
    if (!Number.isInteger(wplata) || !Number.isInteger(skladka) || skladka <= 0 || wplata < skladka) throw new Error('Złe stawki składki.');
    await api.storage.local.set({ [klucz]: { wplata, skladka } });
  }
  return { ok: true };
}

// Strona wgrała nowe pliki do folderu rozszerzenia (web/aktualizacja.mjs).
let wToku = 0;
function przeladuj() {
  if (wToku) throw new Error('Rozszerzenie właśnie pracuje z ZiHeR. Spróbuj za chwilę.');
  setTimeout(() => api.runtime.reload(), 300); // najpierw odpowiedź
  return { ok: true };
}

async function wykonaj({ op, args }) {
  if (op === 'wersja') return { ok: { wersja: manifest.version, przeladuj: true } };
  if (op === 'przeladuj') return { ok: przeladuj() };
  if (op === 'druzyna') return { ok: await druzyna(args) };
  if (!W_KARCIE.includes(op)) throw new Error(`Nieznana operacja: ${op}`);
  wToku++;
  try { return await wKarcie(op, args); } finally { wToku--; }
}

async function wKarcie(op, args) {
  const id = await karta();
  let odp;
  try {
    odp = await api.tabs.sendMessage(id, { typ: 'op', op, args });
  } catch {
    throw new Error('Karta ZiHeR została przeładowana lub zamknięta w trakcie operacji. Spróbuj ponownie.');
  }
  if (odp?.niezalogowany) await pokaz(id);
  return odp;
}

api.runtime.onMessage.addListener((wiadomosc, nadawca, odpowiedz) => {
  let skad = null;
  try { skad = new URL(nadawca.url).origin; } catch {}
  if (nadawca.id !== api.runtime.id || skad !== APP || wiadomosc?.typ !== 'op') return false;
  wykonaj(wiadomosc).then(odpowiedz, (e) => odpowiedz({ blad: e.message }));
  return true; // odpowiedź przyjdzie później
});

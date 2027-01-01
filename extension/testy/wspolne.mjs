// Wspólne przygotowanie testów: atrapa ZiHeR, strona aplikacji i Chromium z rozpakowanym rozszerzeniem.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { uruchomZiher } from './atrapa.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright'); // przez NODE_PATH
const ZRODLO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

function przegladarka() {
  if (process.env.CHROMIUM) return process.env.CHROMIUM;
  try { if (fs.existsSync(chromium.executablePath())) return undefined; } catch {}
  const dir = path.join(process.env.LOCALAPPDATA || '', 'ms-playwright');
  const nazwa = fs.readdirSync(dir).filter((d) => /^chromium-\d+$/.test(d)).sort().pop();
  return path.join(dir, nazwa, 'chrome-win64', 'chrome.exe');
}

export async function start() {
  const ziher = await uruchomZiher();
  const app = http.createServer((_req, res) => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end('<!DOCTYPE html><title>VATra</title><p>atrapa aplikacji'); });
  await new Promise((r) => app.listen(0, '127.0.0.1', r));
  const appUrl = `http://127.0.0.1:${app.address().port}`;

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'opisfv-ext-'));
  const ext = path.join(tmp, 'ext');
  fs.cpSync(ZRODLO, ext, { recursive: true, filter: (p) => path.basename(p) !== 'testy' });
  const plik = path.join(ext, 'manifest.json');
  fs.writeFileSync(plik, fs.readFileSync(plik, 'utf8')
    .replaceAll('https://ziher.zhr.pl', `http://localhost:${ziher.port}`)
    .replaceAll('__APP__', appUrl));

  const ctx = await chromium.launchPersistentContext(path.join(tmp, 'profil'), {
    headless: true, executablePath: przegladarka(), viewport: { width: 1300, height: 900 },
    args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`],
    ignoreDefaultArgs: ['--disable-extensions'],
  });
  ctx.setDefaultTimeout(8000);
  const tlo = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const strona = await ctx.newPage();
  await strona.goto(appUrl);

  // wywołanie K2 tak jak z aplikacji
  const op = (nazwa, args) => strona.evaluate(([nazwa, args]) => new Promise((ok, blad) => {
    const id = Math.random().toString(36).slice(2);
    const t = setTimeout(() => blad(new Error(`brak odpowiedzi: ${nazwa}`)), 25000);
    addEventListener('message', function odbierz(e) {
      if (e.data?.zrodlo !== 'opisfv-rozszerzenie' || e.data.id !== id) return;
      clearTimeout(t); removeEventListener('message', odbierz); ok(e.data);
    });
    postMessage({ zrodlo: 'opisfv', id, op: nazwa, args }, location.origin);
  }), [nazwa, args]);

  const stop = async () => { await ctx.close(); ziher.stop(); app.close(); app.closeAllConnections(); fs.rmSync(tmp, { recursive: true, force: true }); };
  return { ctx, tlo, strona, op, stan: ziher.stan, ziher: ziher.url, appUrl, stop };
}

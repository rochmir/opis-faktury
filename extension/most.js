// Most między stroną VATry a tłem rozszerzenia (K2). Działa tylko na stronie aplikacji.
(function () {
  'use strict';
  const api = globalThis.browser ?? chrome;

  // jasny/ciemny wybrany w aplikacji obowiązuje też w ZiHeR (ziher.js)
  const html = document.documentElement;
  const motyw = () => api.storage.local.set({ 'opisfv:motyw': html.dataset.theme || '' });
  new MutationObserver(motyw).observe(html, { attributeFilter: ['data-theme'] });
  document.addEventListener('DOMContentLoaded', motyw, { once: true });

  window.addEventListener('message', async (e) => {
    if (e.source !== window || e.origin !== location.origin) return;
    const d = e.data;
    if (!d || d.zrodlo !== 'opisfv' || typeof d.op !== 'string') return;
    let odp;
    try {
      odp = await api.runtime.sendMessage({ typ: 'op', op: d.op, args: d.args });
    } catch {
      odp = { blad: 'Rozszerzenie nie odpowiada. Odśwież stronę.' };
    }
    const wynik = odp && 'ok' in odp ? { ok: odp.ok } : { blad: odp?.blad || 'Rozszerzenie nie odpowiada. Odśwież stronę.' };
    window.postMessage({ zrodlo: 'opisfv-rozszerzenie', id: d.id, ...wynik }, location.origin);
  });
})();

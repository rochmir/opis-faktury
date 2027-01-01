"use strict";
// Panel pracy: co się teraz dzieje, od kiedy, co już zrobione, i przycisk „Zatrzymaj”.

const DLUGO_S = 60;
const czasTekst = (ms) => {
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, "0")} s`;
};
let panelDolny = null;   // w rogu strony mieści się jeden panel

// Bez `host` panel jest przypięty do dołu strony i na koniec pokazuje wynik; w `host` po prostu znika.
function praca(tytul, { host = null, stop = true } = {}) {
  const przerwanie = new AbortController(), { signal } = przerwanie;
  const start = Date.now();
  let etapOd = start, obecny = "", zegar = 0;
  const teraz = el("span", { role: "status" }), czas = el("span", { className: "praca-czas", ariaHidden: "true" });
  const zrobione = el("ol", {}), naglowek = el("strong", {}, tytul), dlugo = el("p", { className: "small muted", hidden: true }, "Trwa dłużej niż zwykle, ale nadal działa.");
  const przycisk = el("button", { type: "button", hidden: !stop, onclick: () => przerwanie.abort(new Error("Zatrzymano.")) }, "Zatrzymaj");
  const krecik = el("span", { className: "praca-krecik", ariaHidden: "true" });
  const panel = el("section", { className: `praca${host ? "" : " dolna"}`, ariaLabel: tytul },
    el("div", { className: "praca-glowa" }, krecik, naglowek, czas, przycisk), zrobione, el("p", { className: "praca-teraz" }, teraz), dlugo);
  if (!host) { panelDolny?.remove(); panelDolny = panel; }
  (host || document.body).append(panel);

  const tik = () => {
    czas.textContent = czasTekst(Date.now() - start);
    dlugo.hidden = Date.now() - etapOd < DLUGO_S * 1000;
  };
  tik();
  zegar = setInterval(tik, 1000);

  return {
    signal,
    // Po zatrzymaniu rzuca, więc przerwana praca nie przechodzi do następnego kroku.
    etap(tekst) {
      signal.throwIfAborted();
      if (tekst === obecny) return;
      // „1 z 5” → „2 z 5” to ten sam krok.
      if (obecny && tekst.replace(/\d+/g, "") !== obecny.replace(/\d+/g, "")) {
        zrobione.append(el("li", {}, `${obecny.replace(/…$/, "")} (${czasTekst(Date.now() - etapOd)})`));
        etapOd = Date.now();
      }
      teraz.textContent = obecny = tekst;
    },
    // Zatrzymanie odrzuca od razu, nawet gdy trwający krok (np. OCR) jeszcze się kończy w tle.
    wykonaj: (fn) => Promise.race([fn(), new Promise((_, odrzuc) => signal.addEventListener("abort", () => odrzuc(signal.reason), { once: true }))]),
    koniec(tekst = "", cls = "") {
      clearInterval(zegar);
      if (host || !tekst) { panel.remove(); return; }
      krecik.remove(); zrobione.remove(); dlugo.remove();
      naglowek.textContent = cls === "ok" ? "Gotowe" : cls === "error" ? "Nie udało się" : tytul;
      panel.classList.add("koniec", cls || "zwykla");
      czas.textContent = czasTekst(Date.now() - start);
      teraz.textContent = tekst;
      Object.assign(przycisk, { textContent: "✕", ariaLabel: "Zamknij", hidden: false, className: "icon", onclick: () => panel.remove() });
      if (cls === "ok") setTimeout(() => panel.remove(), 8000);
    },
  };
}

// AI przez serwer: zlecenie od razu wraca z numerem, a o stan pytamy co chwilę. Długiego żądania nie zerwie więc proxy (błąd 524).
async function pracaAi(path, body, p) {
  p.signal.throwIfAborted();
  const { praca: id } = await sendJSON(`${path}?tlo=1`, "POST", body);
  const adres = `/api/ai/praca/${id}`;
  try {
    for (let bledy = 0; ;) {
      p.signal.throwIfAborted();
      let s = null;
      try { s = await getJSON(adres); bledy = 0; }
      catch (e) { if ((e.status && e.status < 500) || ++bledy > 5) throw e; }   // chwilowy brak sieci nie przerywa pracy
      if (s?.gotowe) {
        if (s.blad) throw Object.assign(new Error(s.blad.tresc), { status: s.blad.status });
        return s.wynik;
      }
      if (s?.etap) p.etap(s.etap);
      await new Promise((r) => setTimeout(r, 600));
    }
  } finally {
    fetch(adres, { method: "DELETE" }).catch(() => {});   // zatrzymuje albo sprząta wynik
  }
}

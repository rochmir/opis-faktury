"use strict";
// Wspólne zachowanie okien: karty, niezapisane zmiany, zamykanie kliknięciem obok.
// [data-zapis="id przycisku"]: pola z osobnym zapisem. Po udanym zapisie (i po wczytaniu danych od nowa) wołaj zapisane(element).
// dialog.zapis: obietnica trwającego autozapisu (false = nie udał się, okno zostaje).
// dialog.blokada(): true = nie zamykaj teraz. dialog.niezapisane(): tekst ostrzeżenia, gdy jest co stracić.

const oznaczZmiane = (element) => element.closest("[data-zapis]")?.setAttribute("data-zmienione", "");

function zapisane(element) {
  element.removeAttribute("data-zmienione");
  const okno = element.closest("dialog");
  if (okno?.zamknijPoZapisie) { okno.zamknijPoZapisie = false; zamknijOkno(okno); }
}

function pokazKarte(id) {
  const karta = document.getElementById(id), okno = karta.closest("dialog");
  for (const k of okno.querySelectorAll(":scope > .karta")) k.hidden = k !== karta;
  for (const b of okno.querySelectorAll(":scope > .karty button")) {
    if (b.dataset.karta === id) b.setAttribute("aria-current", "true"); else b.removeAttribute("aria-current");
  }
  karta.dispatchEvent(new CustomEvent("karta"));
}

async function zamknijOkno(okno) {
  document.activeElement?.blur?.();   // pole z autozapisem zapisuje się przy wyjściu
  if (okno.blokada?.() || (await okno.zapis) === false || !okno.open) return;
  const sekcja = okno.querySelector("[data-zmienione]"), tekst = sekcja ? "Masz niezapisane zmiany." : okno.niezapisane?.();
  okno.querySelector(":scope > .niezapisane")?.remove();
  if (!tekst) { okno.close(); return; }
  const guzik = (napis, cls, klik) => Object.assign(document.createElement("button"), { type: "button", textContent: napis, className: cls, onclick: klik });
  const pasek = Object.assign(document.createElement("div"), { className: "niezapisane" });
  pasek.setAttribute("role", "alert");
  const zostan = guzik("Wróć", "", () => pasek.remove());
  pasek.append(Object.assign(document.createElement("strong"), { textContent: tekst }), zostan, guzik("Zamknij bez zapisywania", "", () => {
    pasek.remove();
    for (const s of okno.querySelectorAll("[data-zmienione]")) s.removeAttribute("data-zmienione");
    okno.close();
  }));
  if (sekcja) pasek.append(guzik("Zapisz i zamknij", "primary", () => {
    pasek.remove();
    const karta = sekcja.closest(".karta");
    if (karta?.hidden) pokazKarte(karta.id);
    okno.zamknijPoZapisie = true;
    document.getElementById(sekcja.dataset.zapis).click();
  }));
  okno.append(pasek);
  zostan.focus();
}

for (const okno of document.querySelectorAll("dialog")) {
  const obok = (ev) => {
    const r = okno.getBoundingClientRect();
    return ev.target === okno && (ev.clientX < r.left || ev.clientX > r.right || ev.clientY < r.top || ev.clientY > r.bottom);
  };
  let nacisnieteObok = false;   // zaznaczanie tekstu zakończone poza oknem nie może go zamknąć
  okno.addEventListener("pointerdown", (ev) => { nacisnieteObok = obok(ev); });
  okno.addEventListener("click", (ev) => {
    if (nacisnieteObok && obok(ev) && !("tylkoPrzycisk" in okno.dataset)) zamknijOkno(okno);
    nacisnieteObok = false;
  });
  // „cancel” da się zatrzymać tylko raz z rzędu, dlatego Esc łapiemy wcześniej.
  okno.addEventListener("keydown", (ev) => { if (ev.key === "Escape") { ev.preventDefault(); ev.stopPropagation(); zamknijOkno(okno); } });
  okno.addEventListener("cancel", (ev) => { if (ev.target === okno) { ev.preventDefault(); zamknijOkno(okno); } });
  okno.addEventListener("close", () => { okno.zamknijPoZapisie = false; okno.querySelector(":scope > .niezapisane")?.remove(); });
  for (const typ of ["input", "change"]) okno.addEventListener(typ, (ev) => { okno.zamknijPoZapisie = false; oznaczZmiane(ev.target); });
  for (const b of okno.querySelectorAll("[data-zamknij]")) b.addEventListener("click", () => zamknijOkno(okno));
  for (const b of okno.querySelectorAll(":scope > .karty button")) b.addEventListener("click", () => pokazKarte(b.dataset.karta));
}

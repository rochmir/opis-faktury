"use strict";
// Wyciągi bankowe (PDF) a książka ZiHeR. Wszystko w pamięci tej karty.

const W = { wyciagi: [], ksiazka: null, wynik: null, zajete: false, zapisuje: false, dobierzRok: false, kolejka: Promise.resolve(), czeka: 0 };
const wyciagModul = () => import("/static/wyciag.mjs");

const wStatus = (tekst, cls = "") => statusIn("w-status", tekst, cls);

async function otworzWyciagi() {
  pokazKsiazke();
  $("wyciagi").showModal();
  const jest = await maRozszerzenie();
  $("w-brak-rozszerzenia").hidden = jest;
  if (jest && !W.zajete) await pracuj(() => przelicz({ lista: true }));
  pokazKsiazke(jest);
}

const pokazKsiazke = (jest = true) => { $("w-ksiazka").hidden = !jest || !$("w-jednostka").options.length; };

const wybor = () => `${$("w-jednostka").value}:${$("w-rok").value}`;
const zapamietaj = () => { try { localStorage.setItem("w-ksiazka", wybor()); } catch {} };

// Jedna robota naraz: kolejne czekają, a kontrolki są wyłączone do końca ostatniej.
function pracuj(robota) {
  zajmij(true);
  const p = W.kolejka.then(robota).finally(() => zajmij(false));
  W.kolejka = p.catch(() => {});
  return p;
}

// Jedyna droga do porównania: (lista książek) → rok z wyciągów → porównanie, gdy jest co porównać.
async function przelicz({ lista = false, jednostka, bledy = [] } = {}) {
  let blad = "", bezListy = false;
  if (lista) try { await pobierzListe(jednostka); } catch (e) { blad = e.message; bezListy = true; }
  if (!blad) try {
    dobierzRok();
    if (!W.wynik && W.wyciagi.length && $("w-jednostka").value && $("w-rok").value) await porownaj();
  } catch (e) { blad = e.message; }
  pokazKsiazke();
  const tekst = [...bledy, blad].filter(Boolean).join("\n");
  wStatus(tekst, tekst ? "error" : "");
  // bez listy nie widać „Odśwież”, więc ponowienie musi być przy komunikacie
  if (bezListy && $("w-ksiazka").hidden) $("w-status").append(" ", el("button", { type: "button", onclick: odswiez }, "Spróbuj ponownie"));
}

async function pobierzListe(jednostka) {
  const poprzedni = wybor();
  let cel = poprzedni;
  if (cel === ":") try { cel = localStorage.getItem("w-ksiazka") || cel; } catch {}
  const [celJednostka, celRok] = cel.split(":");
  wStatus("Pobieram listę książek z ZiHeR…");
  try {
    const lista = await rozszerzenie("ksiazki", { jednostka: jednostka || celJednostka || undefined });
    if (!lista.jednostki) throw new Error("Masz starszą wersję rozszerzenia ZiHeR. Pobierz nową (Ustawienia → Ogólne).");
    $("w-jednostka").replaceChildren(...lista.jednostki.map((j) => new Option(j.nazwa, j.id)));
    $("w-jednostka").value = lista.jednostka;
    $("w-rok").replaceChildren(...lista.lata.map((r) => new Option(r, r)));
    if (lista.lata.includes(Number(celRok))) $("w-rok").value = celRok;
    else W.dobierzRok = true;
  } catch (e) {
    // lata poprzedniej jednostki nie mogą zostać przy nowej
    if (jednostka) $("w-rok").replaceChildren();
    throw e;
  } finally {
    if (wybor() !== poprzedni) uniewaznij();
  }
}

// lata, które obejmują wczytane wyciągi
function lataWyciagow() {
  const od = W.wyciagi.map((w) => w.od).sort()[0].slice(0, 4);
  const doRoku = W.wyciagi.map((w) => w.do).sort().at(-1).slice(0, 4);
  return [od, doRoku];
}

// Po dodaniu wyciągów rok wybiera się sam; ręczny wybór go nie nadpisuje.
function dobierzRok() {
  if (!W.dobierzRok || !W.wyciagi.length) return;
  const [od, doRoku] = lataWyciagow();
  const pasuje = (r) => r >= od && r <= doRoku;
  const lata = [...$("w-rok").options].map((o) => o.value).filter(pasuje).sort();
  if (!lata.length) return;
  W.dobierzRok = false;
  if (pasuje($("w-rok").value)) return;
  $("w-rok").value = lata.at(-1);
  zapamietaj();
  uniewaznij();
}

// wynik dotyczy innej książki niż wybrana: nie wolno go zatwierdzić
function uniewaznij() {
  W.ksiazka = W.wynik = null;
  pokazWynik();
}

function odswiez() {
  uniewaznij();
  return pracuj(() => przelicz({ lista: true }));
}

async function dodajWyciagi(wybrane) {
  const [{ czytajWyciag }, { czyZip, pdfyZZip }] = await Promise.all([wyciagModul(), import("/static/zip.mjs")]);
  const bledy = [], pliki = [];
  let dodane = 0;
  wStatus("Czytam wyciągi…");
  for (const plik of wybrane) {
    if (!czyZip(plik)) { pliki.push(plik); continue; }
    try {
      const paczka = await pdfyZZip(plik);
      pliki.push(...paczka.pliki);
      bledy.push(...paczka.bledy.map((b) => `${plik.name}, ${b}`));
    } catch (e) { bledy.push(`${plik.name}: ${e.message}`); }
  }
  for (const plik of pliki) {
    try {
      const { strony } = await pdfContent(plik);
      const w = czytajWyciag(strony);
      W.wyciagi = [...W.wyciagi.filter((x) => x.nr !== w.nr || x.konto !== w.konto), w];
      dodane++;
    } catch (e) { bledy.push(`${plik.name}: ${e.message}`); }
  }
  const n = W.wyciagi.reduce((s, w) => s + w.operacje.length, 0);
  $("w-pliki-opis").textContent = W.wyciagi.length ? `Wyciągi: ${W.wyciagi.map((w) => w.nr).join(", ")} (operacji: ${n})` : "";
  if (dodane) { W.dobierzRok = true; uniewaznij(); }
  // lista mogła się wcześniej nie pobrać
  const lista = !$("w-jednostka").options.length && await maRozszerzenie();
  await przelicz({ lista, bledy });
}

async function porownaj() {
  const [jednostka, rok] = [$("w-jednostka").value, $("w-rok").value];
  wStatus("Pobieram książkę z ZiHeR…");
  const [{ polaczWyciagi }, { uzgodnij, ustawKategorie }] = await Promise.all([wyciagModul(), import("/static/uzgodnienie.mjs")]);
  const polaczone = polaczWyciagi(W.wyciagi);
  const [od, doRoku] = lataWyciagow();
  if (rok < od || rok > doRoku) {
    const za = od === doRoku ? od : `${od}–${doRoku}`;
    const brak = ![...$("w-rok").options].some((o) => o.value >= od && o.value <= doRoku);
    throw new Error(brak ? `Wyciągi są za ${za}, a ta jednostka nie ma książki za ${za}.` : `Wyciągi są za ${za}, a wybrana książka za ${rok}. Wybierz właściwy rok.`);
  }
  const [ksiazka, druzyna] = await Promise.all([rozszerzenie("ksiazka", { jednostka, rok }), getJSON("/api/druzyna")]);
  W.ksiazka = ksiazka;
  W.ustawKategorie = ustawKategorie;
  W.stawki = druzyna.skladki[ksiazka.rok] || null;
  W.polaczone = polaczone;
  W.wynik = uzgodnij({ ksiazka, operacje: polaczone.operacje, okres: polaczone.okres, stawki: W.stawki });
  pokazWynik();
}

// Licznik: koniec jednej roboty nie może odblokować kontrolek, póki trwa druga (np. AI po ponownym otwarciu okna).
function zajmij(tak) {
  W.czeka += tak ? 1 : -1;
  W.zajete = W.czeka > 0;
  for (const id of ["btn-w-pliki", "w-jednostka", "w-rok", "btn-w-odswiez", "btn-w-ai"]) $(id).disabled = W.zajete;
  odswiezPrzycisk();
}

// ---------------------------------------------------------------- wynik
const zlW = (g) => (g === null ? "–" : `${fmt(g / 100)} zł`);
const kwotyTekst = (kwoty) => Object.entries(kwoty).map(([n, g]) => `${n} ${fmt(g / 100)}`).join(", ");
const POLA = { data: "Data", opis: "Opis", numer: "Numer", kwoty: "Kwoty" };

function roznice(z) {
  const box = el("div", {});
  for (const [pole, nazwa] of Object.entries(POLA)) {
    const tekst = (w) => (pole === "kwoty" ? kwotyTekst(w.kwoty) : w[pole]);
    if (tekst(z.bylo) === tekst(z.jest)) continue;
    box.append(el("div", {}, el("span", { className: "muted" }, `${nazwa}: `), el("del", {}, tekst(z.bylo) || "(puste)"), " → ", el("ins", {}, tekst(z.jest))));
  }
  return box;
}

function polaNowego(z) {
  const pole = (klucz, opis, max) => el("input", { value: z.jest[klucz], maxLength: max, ariaLabel: opis, title: opis, oninput: (ev) => { z.jest[klucz] = ev.target.value; } });
  const numer = pole("numer", "Numer dokumentu", 60);
  const box = el("div", { className: "w-nowy" }, pole("opis", "Opis wpisu", 250), numer);
  const nazwy = Object.keys(z.jest.kwoty);
  if (nazwy.length > 1) return (box.append(el("span", { className: "small" }, kwotyTekst(z.jest.kwoty))), box);
  const { wydatki, wplywy } = W.ksiazka.kategorie;
  const opcje = (lista, rodzaj) => lista.map((k) => new Option(k.nazwa, `${rodzaj}:${k.nazwa}`));
  const wybor = el("select", { ariaLabel: "Kategoria", onchange: (ev) => {
    const [rodzaj] = ev.target.value.split(":", 1);
    W.ustawKategorie(z, ev.target.value.slice(rodzaj.length + 1), rodzaj === "wydatek");
    numer.value = z.jest.numer;
  } }, ...(z.operacja.kwota < 0
    ? [el("optgroup", { label: "Wydatki" }, ...opcje(wydatki, "wydatek")), el("optgroup", { label: "Wpływy (kwota ujemna)" }, ...opcje(wplywy, "wplyw"))]
    : opcje(wplywy, "wplyw")));
  wybor.value = `${z.wydatek ? "wydatek" : "wplyw"}:${nazwy[0]}`;
  // żadna kategoria nie pasuje: pokaż to od razu, nie dopiero po „Zatwierdź”
  if (wybor.selectedIndex < 0) {
    wybor.prepend(Object.assign(new Option("wybierz kategorię", ""), { disabled: true }));
    wybor.selectedIndex = 0;
    wybor.setAttribute("aria-invalid", "true");
    wybor.addEventListener("change", () => wybor.removeAttribute("aria-invalid"));
  }
  box.append(wybor);
  return box;
}

const STANY = { zapisano: ["zapisano", "ok"], konflikt: ["zmienione w ZiHeR, wczytaj książkę ponownie", "error"], trwa: ["zapisuję…", "muted"] };

function wierszZmiany(z) {
  const tr = el("tr", {});
  if (z.rodzaj !== "uwaga") {
    const gotowe = z.stan === "zapisano" || z.stan === "konflikt";
    tr.append(el("td", {}, el("input", { type: "checkbox", checked: !!z.wybrane, disabled: gotowe, ariaLabel: `Zaznacz: ${z.powod}`,
      onchange: (ev) => { z.wybrane = ev.target.checked; odswiezPrzycisk(); } })));
  }
  const o = z.operacja;
  tr.append(el("td", { className: "num" }, z.lp ?? "–"),
    el("td", {}, o ? el("div", {}, `${o.data} `, el("strong", {}, zlW(o.kwota)), el("div", { className: "small muted" }, `${o.typ}: ${o.opis}`)) : el("span", { className: "small" }, z.bylo?.opis || "")));
  if (z.rodzaj === "zmien") tr.append(el("td", {}, roznice(z)));
  if (z.rodzaj === "dodaj") tr.append(el("td", {}, polaNowego(z)));
  const dlaczego = el("td", { className: "small" }, z.powod);
  if (z.ai) dlaczego.append(el("div", { className: "muted" }, z.ai));
  if (z.stan) dlaczego.append(el("div", { className: STANY[z.stan][1] }, STANY[z.stan][0]));
  if (z.blad) dlaczego.append(el("div", { className: "error", role: "alert" }, z.blad));
  tr.append(dlaczego);
  // błąd wiersza znika, gdy tylko ktoś go poprawia
  const poprawiono = () => { z.blad = ""; dlaczego.querySelector("[role=alert]")?.remove(); };
  for (const typ of ["input", "change"]) tr.querySelector(".w-nowy")?.addEventListener(typ, poprawiono);
  return tr;
}

function grupa(tytul, zmiany, naglowki, zaznaczanie) {
  if (!zmiany.length) return [];
  const wszystkie = el("input", { type: "checkbox", ariaLabel: `Zaznacz wszystkie: ${tytul}`, checked: zmiany.every((z) => z.wybrane),
    onchange: (ev) => { for (const z of zmiany) if (!z.stan) z.wybrane = ev.target.checked; pokazWynik(); } });
  return [el("h3", {}, `${tytul} (${zmiany.length})`),
    el("div", { className: "table-wrap" }, el("table", { className: "users w-tabela" },
      el("thead", {}, el("tr", {}, ...(zaznaczanie ? [el("th", {}, wszystkie)] : []), ...naglowki.map((n) => el("th", {}, n)))),
      el("tbody", {}, ...zmiany.map(wierszZmiany))))];
}

function lista(tytul, pozycje) {
  return pozycje.length ? [el("h3", {}, `${tytul} (${pozycje.length})`), el("ul", { className: "small" }, ...pozycje.map((p) => el("li", {}, p)))] : [];
}

function pokazWynik() {
  const w = W.wynik;
  $("w-wynik").replaceChildren();
  $("btn-w-ai").hidden = !w || !w.zmiany.some((z) => !z.stan && (z.rodzaj === "dodaj" || z.kandydaci));
  $("btn-w-zatwierdz").hidden = !w || !w.zmiany.some((z) => !z.stan && z.rodzaj !== "uwaga");
  $("w-foot").hidden = $("btn-w-ai").hidden && $("btn-w-zatwierdz").hidden;
  odswiezPrzycisk();
  if (!w) return;
  const kafel = (opis, tekst, cls = "") => el("div", { className: "stat-tile" }, el("div", { className: `v ${cls}` }, tekst), el("div", { className: "l" }, opis));
  const jakie = (r) => w.zmiany.filter((z) => z.rodzaj === r);
  const dzien = W.polaczone.okres.do;
  $("w-wynik").append(
    // null = brak operacji w tym roku, to nie jest „zgadza się”
    el("div", { className: "stat-tiles" }, ...(w.saldo.roznica === 0
      ? [el("div", { className: "stat-tile ok" }, `Książka zgadza się z bankiem: ${zlW(w.saldo.bank)} na ${dzien}`)]
      : [kafel(`Książka na ${dzien}`, zlW(w.saldo.ksiazka)), kafel(`Bank na ${dzien}`, zlW(w.saldo.bank)),
        kafel("Różnica", zlW(w.saldo.roznica), w.saldo.roznica ? "error" : "ok")])),
    ...lista("Uwagi do wyciągów", [...W.polaczone.luki,
      ...(W.stawki ? [] : [`Brak podziału składki na rok ${W.ksiazka.rok}. Ustaw go w: Ustawienia → Składki.`])]),
    ...(w.zmiany.length ? [] : [el("p", { className: "ok" }, w.saldo.roznica === 0 ? "Nie ma czego poprawiać." : "Książka zgadza się z wyciągami. Nie ma czego poprawiać.")]),
    ...grupa("Poprawki we wpisach", jakie("zmien"), ["Poz.", "Operacja", "Było → jest", "Dlaczego"], true),
    ...grupa("Brakujące wpisy", jakie("dodaj"), ["Poz.", "Operacja", "Nowy wpis", "Dlaczego"], true),
    ...grupa("Do sprawdzenia ręcznie", jakie("uwaga"), ["Poz.", "Operacja", "Dlaczego"], false),
    ...lista("Nierozliczone zaliczki", w.zaliczki.filter((z) => z.stan === "nierozliczona")
      .map((z) => `${z.operacje[0].data}, ${zlW(z.operacje[0].kwota)}: rozlicz do ${z.termin}.`)),
    ...lista("Możliwe podwójne faktury", w.duplikaty.map((d) => `${d.numer}, ${zlW(d.suma)}: poz. ${d.lp.join(", ")}.`)),
    ...lista("Do uzupełnienia w książce", w.braki.map((b) => `poz. ${b.lp}: ${b.czego.join("; ")}.`)));
}

function odswiezPrzycisk() {
  const n = W.wynik?.zmiany.filter((z) => z.wybrane && !z.stan).length || 0;
  $("btn-w-zatwierdz").textContent = `Zatwierdź zaznaczone (${n})`;
  $("btn-w-zatwierdz").disabled = W.zajete || !n;
}

// ---------------------------------------------------------------- zapis do ZiHeR
const kluczWpisu = (wydatek, w) => JSON.stringify([wydatek, w.data, w.opis.trim(), w.numer.trim(), Object.entries(w.kwoty).sort()]);

async function zatwierdz() {
  const wybrane = W.wynik.zmiany.filter((z) => z.wybrane && !z.stan);
  if (!wybrane.length) { wStatus("Zaznacz, co mam zapisać w ZiHeR.", "error"); return; }
  // Dwóch identycznych wpisów rozszerzenie nie odróżni od ponowienia, więc opisy muszą się różnić.
  const znane = new Set(W.ksiazka.wpisy.map((w) => kluczWpisu(w.wydatek, w)));
  for (const z of wybrane) z.blad = "";
  for (const z of wybrane.filter((x) => x.rodzaj === "dodaj")) {
    const k = kluczWpisu(z.wydatek, z.jest);
    const kategorie = z.wydatek ? W.ksiazka.kategorie.wydatki : W.ksiazka.kategorie.wplywy;
    if (!z.jest.opis.trim()) z.blad = "Wpisz opis.";
    else if (!Object.keys(z.jest.kwoty).every((n) => kategorie.some((kat) => kat.nazwa === n))) z.blad = "Wybierz kategorię.";
    else if (znane.has(k)) z.blad = "Taki sam wpis już jest. Zmień opis, żeby dało się je odróżnić.";
    znane.add(k);
  }
  if (wybrane.some((z) => z.blad)) { pokazWynik(); wStatus("Popraw zaznaczone wpisy z błędem. Nic nie zapisano.", "error"); return; }
  zajmij(true);
  W.zapisuje = true;
  let zapisane = 0, przerwane = "";
  // Najpierw poprawki: dopisanie przesuwa l.p.
  for (const z of [...wybrane.filter((x) => x.rodzaj === "zmien"), ...wybrane.filter((x) => x.rodzaj === "dodaj")]) {
    wStatus(`Zapisuję w ZiHeR: ${zapisane + 1} z ${wybrane.length}…`);
    try {
      const odp = z.rodzaj === "zmien"
        ? await rozszerzenie("zmien", { ksiazka: W.ksiazka.id, wpis: z.wpis, bylo: z.bylo, jest: z.jest })
        : await rozszerzenie("dodaj", { ksiazka: W.ksiazka.id, wydatek: z.wydatek, jest: z.jest });
      z.stan = odp.stan === "konflikt" ? "konflikt" : "zapisano";
      if (z.stan === "zapisano") zapisane++;
    } catch (e) { z.blad = przerwane = e.message; break; }
  }
  W.zapisuje = false;
  zajmij(false);
  const konflikty = wybrane.filter((z) => z.stan === "konflikt").length;
  if (przerwane || konflikty) {
    pokazWynik();
    wStatus(`Zapisano ${zapisane} z ${wybrane.length}.${konflikty ? ` Zmienione w międzyczasie w ZiHeR: ${konflikty}, kliknij „Odśwież”.` : ""}${przerwane ? ` Przerwano: ${przerwane} Reszta nadal jest zaznaczona, możesz zatwierdzić ponownie.` : ""}`, "error");
    return;
  }
  pokazWynik();   // gdyby ponowne wczytanie padło, zapisane wiersze nie mogą dalej wyglądać na niezapisane
  await pracuj(async () => {
    try {
      await porownaj();
      wStatus(`Zapisano w ZiHeR: ${zapisane}. Książka wczytana ponownie.`, "ok");
    } catch (e) { wStatus(`Zapisano w ZiHeR: ${zapisane}. ${e.message}`, "error"); }
  });
}

// ---------------------------------------------------------------- podgląd tego, co idzie do AI (też dla faktur, items.js)
// `model` = null to wspólny klucz; `opcje` idą do ukryj(), null = bez ukrywania. Zwraca { tekst, opcje } albo null po anulowaniu.
async function podgladWysylki(model, tekst, opcje, uwaga = "") {
  const [{ ukryj }, druzyna] = await Promise.all([import("/static/ukryj.mjs"), getJSON("/api/druzyna")]);
  const slowa = new Set(druzyna.slowa), stare = slowa.size;
  if (opcje) opcje = { ...opcje, slowa };
  let wysylany = tekst;
  const slowo = (t, onclick) => el("button", { type: "button", onclick }, t);
  const przygotuj = () => {
    let ukryte = [], widoczne = [];
    if (opcje) { opcje.mapa.clear(); ({ tekst: wysylany, ukryte, widoczne } = ukryj(tekst, opcje)); }
    $("w-podglad-tekst").textContent = wysylany;
    $("w-ukryte").replaceChildren(...ukryte.filter((u) => u.znacznik.startsWith("[OSOBA_")).map((u) => slowo(u.oryginal,
      () => { for (const s of u.oryginal.toLowerCase().match(/[\p{L}\p{N}]+/gu)) slowa.add(s); przygotuj(); })));
    $("w-widoczne").replaceChildren(...widoczne.map((w) => slowo(w, () => { opcje.fragmenty.push(w); przygotuj(); })));
    $("w-widoczne-ile").textContent = widoczne.length;
  };
  przygotuj();
  $("w-ukryte-box").hidden = !opcje;
  $("w-widoczne-box").hidden = !opcje?.fragmenty;
  $("w-widoczne-box").open = !opcje?.faktura;
  $("w-podglad-opis").textContent = `Model: ${model ? model.nazwa : "wspólny klucz (Google Gemini)"}. ` + (model?.lokalny ? "Działa u Ciebie, dane nie wychodzą do chmury."
    : opcje?.fragmenty ? "Dane osobowe wskazał Twój model lokalny. Mógł coś przeoczyć, więc przejrzyj tekst przed wysłaniem."
    : opcje ? "Dane osobowe są zastąpione znacznikami. Przejrzyj tekst przed wysłaniem."
    : "UWAGA: ukrywanie danych jest wyłączone, nazwiska i numery kont trafią do dostawcy.") + (uwaga && ` ${uwaga}`);
  const dialog = $("w-podglad");
  const zgoda = await new Promise((resolve) => {
    $("btn-w-wyslij").onclick = () => { dialog.close("tak"); };
    dialog.onclose = () => resolve(dialog.returnValue === "tak");
    dialog.returnValue = "";
    dialog.showModal();
  });
  if (slowa.size !== stare) await sendJSON("/api/druzyna", "PUT", { slowa: [...slowa].slice(-500) });
  return zgoda ? { tekst: wysylany, opcje } : null;
}

// ---------------------------------------------------------------- AI: opisy, kategorie, niejednoznaczne dopasowania
async function zaproponujAi() {
  const modele = await pobierzModele();
  const model = modele.modele.find((m) => m.id === modele.zadania.wyciagi);
  if (!model) {
    wStatus("Wybierz model do wyciągów. Wspólny klucz nie obsługuje wyciągów. ", "error");
    $("w-status").append(el("button", { type: "button", onclick: () => openSettings().then(() => $("btn-modele").click()).catch((e) => wStatus(e.message, "error")) }, "Ustawienia → Modele AI"));
    return;
  }
  const utajniacz = modele.modele.find((m) => m.id === modele.zadania.utajnianie && m.lokalny);
  const [{ zapytanie, odczytaj }, { odkryj }, { wskazDane }] = await Promise.all([
    import("/static/aiwyciag.mjs"), import("/static/ukryj.mjs"), import("/static/utajnij.mjs")]);
  const zmiany = W.wynik.zmiany.filter((z) => !z.stan);
  const { instrukcja, tekst } = zapytanie(zmiany, W.ksiazka);
  const mapa = new Map();
  const p = praca("AI układa propozycje", { host: $("w-praca") });
  zajmij(true);
  wStatus("");
  try {
    const odpowiedz = await p.wykonaj(async () => {
      let fragmenty = null, uwaga = "";
      if (model.ukrywaj && utajniacz) {
        try {
          fragmenty = await wskazDane(tekst, (i, t) => zapytajModel(p, utajniacz, i, t), (i, n) => p.etap(`Model lokalny szuka danych osobowych (${i} z ${n})`));
        } catch (e) {
          p.signal.throwIfAborted();
          uwaga = `Model lokalny nie pomógł (${e.message}), więc działa ostrzejsza wbudowana lista słów.`;
        }
      }
      p.etap("Sprawdź, co zostanie wysłane");
      const zgoda = await podgladWysylki(model, tekst, model.ukrywaj ? { fragmenty, mapa } : null, uwaga);
      if (!zgoda) return null;
      p.etap(`Model ${model.nazwa} układa opisy i kategorie`);
      return zapytajModel(p, model, instrukcja, zgoda.tekst);
    });
    if (odpowiedz === null) return;
    const propozycje = odczytaj(odpowiedz, zmiany, W.ksiazka);
    for (const z of zmiany) {
      const prop = propozycje.get(z.id);
      if (!prop) continue;
      if (z.rodzaj === "uwaga") { z.ai = prop.poz ? `AI: najbardziej pasuje poz. ${prop.poz}.` : ""; continue; }
      if (prop.opis) z.jest.opis = odkryj(prop.opis, mapa).slice(0, 250);
      const nazwy = Object.keys(z.jest.kwoty);
      if (prop.kategoria && nazwy.length === 1) W.ustawKategorie(z, prop.kategoria, prop.wydatek);
      z.blad = "";
      z.ai = "Opis i kategoria od AI, sprawdź przed zatwierdzeniem.";
    }
    pokazWynik();
    wStatus(`AI opisało ${propozycje.size} z ${zmiany.filter((z) => z.rodzaj === "dodaj" || z.kandydaci).length} operacji. Nic nie zostało jeszcze zapisane.`, "ok");
  } catch (e) {
    if (p.signal.aborted) wStatus("Zatrzymano. Propozycje bez zmian.");
    else wStatus(e.message, "error");
  } finally { p.koniec(); zajmij(false); }
}

function initWyciagi() {
  const blad = (e) => wStatus(e.message, "error");
  $("wyciagi").blokada = () => W.zapisuje;
  $("btn-wyciagi").addEventListener("click", otworzWyciagi);
  $("btn-w-pliki").addEventListener("click", () => $("w-pliki").click());
  $("w-pliki").addEventListener("change", (ev) => {
    const pliki = [...ev.target.files];
    ev.target.value = "";
    pracuj(() => dodajWyciagi(pliki)).catch(blad);
  });
  $("w-jednostka").addEventListener("change", () => {
    const jednostka = $("w-jednostka").value;
    uniewaznij();
    pracuj(async () => {
      await przelicz({ lista: true, jednostka });
      if ($("w-rok").value) zapamietaj();
    }).catch(blad);
  });
  $("w-rok").addEventListener("change", () => {
    W.dobierzRok = false;
    zapamietaj();
    uniewaznij();
    pracuj(() => przelicz()).catch(blad);
  });
  $("btn-w-odswiez").addEventListener("click", () => odswiez().catch(blad));
  $("btn-w-zatwierdz").addEventListener("click", () => zatwierdz().catch(blad));
  $("btn-w-ai").addEventListener("click", () => zaproponujAi().catch(blad));
}

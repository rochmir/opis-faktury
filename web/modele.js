"use strict";
// Własne modele AI i ustawienia drużyny.

function el(tag, props = {}, ...dzieci) {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...dzieci);
  return e;
}

const pobierzModele = () => getJSON("/api/modele");

// Model w chmurze woła serwer (tam jest klucz), lokalny tylko przeglądarka.
// `p`: panel z praca(); `obrazy`: strony JPEG w base64, tylko dla modelu lokalnego.
async function zapytajModel(p, model, instrukcja, tekst, obrazy = []) {
  if (!model.lokalny) return (await pracaAi("/api/ai/przekaz", { model_id: model.id, instrukcja, tekst }, p)).tekst;
  const content = obrazy.length
    ? [{ type: "text", text: tekst }, ...obrazy.map((o) => ({ type: "image_url", image_url: { url: `data:image/jpeg;base64,${o}` } }))]
    : tekst;
  let resp;
  try {
    resp = await fetch(`${model.adres.replace(/\/+$/, "")}/chat/completions`, {
      method: "POST", signal: p.signal, headers: { "Content-Type": "application/json" }, credentials: "omit", referrerPolicy: "no-referrer",
      body: JSON.stringify({ model: model.model, messages: [{ role: "system", content: instrukcja }, { role: "user", content }] }),
    });
  } catch (e) {
    p.signal.throwIfAborted();
    throw new Error("Nie mogę połączyć się z modelem lokalnym. Sprawdź, czy działa, czy ma włączone CORS dla tej strony i czy po dodaniu modelu strona została odświeżona.");
  }
  if (!resp.ok) throw new Error(`Model lokalny zwrócił błąd ${resp.status}.${obrazy.length ? " To skan: potrzebny jest model, który czyta obrazy." : ""}`);
  const wybor = (await resp.json().catch(() => null))?.choices?.[0];
  if (wybor?.finish_reason === "length") throw new Error("Odpowiedź modelu lokalnego została ucięta. Zwiększ mu kontekst.");
  const tresc = wybor?.message?.content;
  if (typeof tresc !== "string") throw new Error("Model lokalny zwrócił nieczytelną odpowiedź.");
  return tresc.replace(/<think>[\s\S]*?<\/think>/g, "");
}

// ---------------------------------------------------------------- lista modeli
// Funkcja → nazwa i to, co się dzieje, gdy żaden model nie jest wybrany. Jedną funkcję pełni jeden model.
const FUNKCJE = {
  fv: ["Faktury i paragony", "wspólny klucz"],
  opis: ["Opisy z hasła", "wspólny klucz"],
  wyciagi: ["Wyciągi bankowe", "wyłączone"],
  utajnianie: ["Utajnianie danych", "wbudowana lista słów (tylko wyciągi)"],
};
let modeleDane = null;
let edytowany = null;   // model w formularzu albo null (nowy)
let adresyPrzyStarcie = null;   // lokalne adresy, na które pozwala wczytana strona (CSP)

const brudne = (id) => $(id).hasAttribute("data-zmienione");
const nazwaDostawcy = (id) => modeleDane.dostawcy.find((d) => d.id === id)?.nazwa || id;

function pokazPoleDostawcy() {
  const lokalny = $("m-dostawca").value === "lokalny";
  $("m-adres-pole").hidden = !lokalny;
  $("m-klucz-pole").hidden = lokalny;
  $("m-adres").required = lokalny;
  $("m-adres").disabled = !lokalny;   // ukryte, niepełne pole adresu nie może blokować wysłania
  $("m-ukrywaj").closest("label").hidden = lokalny;
  $("m-ostrzezenie").hidden = lokalny || $("m-ukrywaj").checked;
  const saved = edytowany?.klucz && edytowany.dostawca === $("m-dostawca").value;
  $("m-klucz").placeholder = saved ? `zapisany: ${edytowany.klucz} (puste = bez zmian)` : "";
}

async function pokazPomoc() {
  const { POMOC } = await import("/static/pomoc-ai.mjs");
  const p = POMOC[$("m-dostawca").value];
  $("m-info").replaceChildren(
    el("strong", {}, p.tytul),
    el("ol", {}, ...p.kroki.map((k) => el("li", {}, k))),
    ...(p.adres ? [el("p", {}, el("a", { href: p.adres, target: "_blank", rel: "noopener" }, "Otwórz stronę z kluczami"))] : []),
    el("ul", {}, ...p.uwagi.map((u) => el("li", {}, u))));
}

function zamknijFormularz() {
  $("m-form").hidden = true;
  $("btn-m-dodaj").hidden = false;
  zapisane($("m-form"));
}

// „Zmień” i „Usuń” nie mogą po cichu wyrzucić wpisanych danych.
function formularzZajety() {
  if (brudne("m-form")) statusIn("m-status", "Najpierw zapisz albo anuluj zmiany w formularzu.", "error");
  return brudne("m-form");
}

function edytujModel(m) {
  edytowany = m;
  statusIn("m-status", "");
  $("m-tytul").textContent = m ? `Zmień: ${m.nazwa}` : "Nowy model";
  $("m-dostawca").value = m?.dostawca || modeleDane.dostawcy[0].id;
  $("m-nazwa").value = m?.nazwa || "";
  $("m-model").value = m?.model || "";
  $("m-adres").value = m?.adres || "";
  $("m-klucz").value = "";
  $("m-ukrywaj").checked = m ? m.ukrywaj : $("m-dostawca").value !== "lokalny";
  pokazPoleDostawcy();
  pokazPomoc().catch(() => {});
  $("m-form").hidden = false;
  $("btn-m-dodaj").hidden = true;
  zapisane($("m-form"));
  $("m-dostawca").focus({ preventScroll: true });
  $("m-form").scrollIntoView({ block: "start" });
}

function wyborZadania(f) {
  const [nazwa, bez] = FUNKCJE[f];
  const modele = modeleDane.modele.filter((m) => f !== "utajnianie" || m.lokalny);
  const sel = el("select", {}, new Option(bez, ""), ...modele.map((m) => new Option(m.nazwa, m.id)));
  sel.value = modeleDane.zadania[f] || "";
  sel.onchange = async () => {
    const id = sel.value;
    const ok = await autozapis(async () => { modeleDane.zadania = await sendJSON("/api/modele/zadania", "PUT", { [f]: id }); });
    if (!ok) sel.value = modeleDane.zadania[f] || "";
  };
  return el("label", {}, el("span", {}, nazwa), sel);
}

function wierszModelu(m) {
  const opis = [nazwaDostawcy(m.dostawca), m.model, ...(m.lokalny ? [] : [m.klucz ? `klucz ${m.klucz}` : "brak klucza"])].join(" · ");
  return el("li", {},
    el("div", {}, el("strong", {}, m.nazwa), el("span", { className: "small muted" }, opis),
      ...(m.ukrywaj || m.lokalny ? [] : [el("span", { className: "small error" }, "dostaje pełne dane")])),
    el("div", { className: "wiersz-akcje" },
      el("button", { type: "button", onclick: () => { if (!formularzZajety()) edytujModel(m); } }, "Zmień"),
      el("button", { type: "button", className: "danger", onclick: () => usunModel(m) }, "Usuń")));
}

async function wczytajModele() {
  modeleDane = await pobierzModele();
  // Tylko raz: podmiana opcji wyzerowałaby wybór w otwartym formularzu.
  if (!$("m-dostawca").options.length) $("m-dostawca").append(...modeleDane.dostawcy.map((d) => new Option(d.nazwa, d.id)));
  $("m-zadania").replaceChildren(...Object.keys(FUNKCJE).map(wyborZadania));
  $("m-lista").replaceChildren(...modeleDane.modele.map(wierszModelu));
  for (const e of [$("m-zadania"), $("m-lista")]) e.hidden = e.previousElementSibling.hidden = !modeleDane.modele.length;
}

async function otworzModele() {
  statusIn("m-status", "");
  if (brudne("m-form")) return;
  zamknijFormularz();
  $("btn-m-dodaj").disabled = true;
  try {
    await $("settings").zapis;
    await wczytajModele();
    $("btn-m-dodaj").disabled = false;
  } catch (e) { statusIn("m-status", e.message, "error"); }
}

// Nazwa z formularza albo dostawcy; zajętą przez inny model rozróżnia identyfikator.
function nazwaModelu(dostawca, model) {
  const wpisana = $("m-nazwa").value.trim();
  if (wpisana) return wpisana;
  const nazwa = nazwaDostawcy(dostawca);
  const zajeta = modeleDane.modele.some((m) => m.id !== edytowany?.id && m.nazwa === nazwa);
  return (zajeta ? `${nazwa} ${model}` : nazwa).slice(0, 100);
}

async function zapiszModel(ev) {
  ev.preventDefault();
  const dostawca = $("m-dostawca").value, klucz = $("m-klucz").value.trim(), model = $("m-model").value.trim();
  const lokalny = dostawca === "lokalny", nowy = !edytowany;
  const body = { nazwa: nazwaModelu(dostawca, model), dostawca, model, ukrywaj: $("m-ukrywaj").checked };
  if (lokalny) body.adres = $("m-adres").value;
  else if (klucz) body.klucz = klucz;
  $("btn-m-zapisz").disabled = true;
  try {
    await sendJSON(nowy ? "/api/modele" : `/api/modele/${edytowany.id}`, nowy ? "POST" : "PUT", body);
    zamknijFormularz();
    await wczytajModele();
    const wolne = nowy && Object.keys(FUNKCJE).some((f) => !modeleDane.zadania[f] && (lokalny || f !== "utajnianie"));
    const nowyAdres = lokalny && !adresyPrzyStarcie.has(new URL(body.adres).origin);
    const odswiez = nowyAdres ? "Odśwież stronę, żeby przeglądarka mogła łączyć się z tym adresem." : "";
    statusIn("m-status", `${wolne ? "Dodano. Wybierz wyżej, czym ma się zajmować." : "Zapisano."} ${odswiez}`.trim(), "ok");
    if (odswiez && !$("settings").open) setStatus(odswiez);   // „Zapisz i zamknij”: komunikat w oknie by przepadł
  } catch (e) {
    $("settings").zamknijPoZapisie = false;
    statusIn("m-status", e.message, "error");
  } finally { $("btn-m-zapisz").disabled = false; }
}

async function usunModel(m) {
  if (formularzZajety() || !confirm(`Usunąć model „${m.nazwa}” razem z zapisanym kluczem?`)) return;
  try {
    await api(`/api/modele/${m.id}`, { method: "DELETE" });
    zamknijFormularz();
    await wczytajModele();
    statusIn("m-status", "Usunięto.", "ok");
  } catch (e) { statusIn("m-status", e.message, "error"); }
}

// ---------------------------------------------------------------- ustawienia drużyny
const naGrosze = (tekst) => { const n = parseAmount(tekst); return n === null ? null : Math.round(n * 100); };

function wierszRoku(rok = "", s = null) {
  const pole = (wartosc, opis) => el("input", { className: "num", inputMode: "decimal", value: wartosc, ariaLabel: opis });
  const r = el("input", { value: rok, maxLength: 4, inputMode: "numeric", ariaLabel: "Rok" });
  const wplata = pole(s ? fmt(s.wplata / 100) : "", "Wpłata"), skladka = pole(s ? fmt(s.skladka / 100) : "", "Składka");
  const reszta = el("td", { className: "num" });
  const licz = () => {
    const a = naGrosze(wplata.value), b = naGrosze(skladka.value);
    reszta.textContent = a === null || b === null ? "" : fmt((a - b) / 100);
  };
  wplata.oninput = skladka.oninput = licz;
  licz();
  const tr = el("tr", {}, el("td", {}, r), el("td", {}, wplata), el("td", {}, skladka), reszta);
  const usun = () => { oznaczZmiane(tr); tr.remove(); };   // po remove() wiersz nie ma już sekcji
  tr.append(el("td", {}, el("button", { type: "button", className: "icon", ariaLabel: "Usuń rok", title: "Usuń rok", onclick: usun }, "✕")));
  tr.odczytaj = () => [r.value.trim(), naGrosze(wplata.value), naGrosze(skladka.value)];
  return tr;
}

// Nowy rok zaczyna od kwot z ostatniego, bo zwykle zmieniają się niewiele.
function dodajRok() {
  const ostatni = [...$("d-lata").children].map((tr) => tr.odczytaj()).filter(([rok]) => /^\d{4}$/.test(rok))
    .sort((a, b) => b[0] - a[0])[0];
  const [rok, wplata, skladka] = ostatni || ["", null, null];
  const tr = wierszRoku(ostatni ? String(Number(rok) + 1) : "", wplata === null || skladka === null ? null : { wplata, skladka });
  $("d-lata").append(tr);
  oznaczZmiane(tr);
  tr.querySelector("input").focus();
}

async function otworzDruzyne() {
  statusIn("dr-status", "");
  if (brudne("k-druzyna")) return;
  // Do udanego wczytania bez zapisu: puste pola skasowałyby stawki na serwerze.
  $("btn-d-dodaj").disabled = $("btn-d-zapisz").disabled = true;
  try {
    await $("settings").zapis;
    const d = await getJSON("/api/druzyna");
    const lata = Object.entries(d.skladki);
    $("d-lata").replaceChildren(...(lata.length ? lata : [[String(new Date().getFullYear()), null]]).map(([rok, s]) => wierszRoku(rok, s)));
    $("d-slowa").value = d.slowa.join(" ");
    zapisane($("k-druzyna"));
    $("btn-d-dodaj").disabled = $("btn-d-zapisz").disabled = false;
  } catch (e) { statusIn("dr-status", e.message, "error"); }
}

// Stawki dla formularza w ZiHeR; bez rozszerzenia nic się nie dzieje.
async function wyslijStawki(skladki, usuniete = []) {
  for (const rok of usuniete) await rozszerzenie("druzyna", { rok: Number(rok), podzial: null }, 3000);
  for (const [rok, podzial] of Object.entries(skladki)) await rozszerzenie("druzyna", { rok: Number(rok), podzial }, 3000);
}

async function zapiszDruzyne() {
  const blad = (tekst) => { $("settings").zamknijPoZapisie = false; statusIn("dr-status", tekst, "error"); };
  const skladki = {};
  let naSerwerze = false;
  for (const tr of $("d-lata").children) {
    const [rok, wplata, skladka] = tr.odczytaj();
    if (wplata === null && skladka === null) continue;
    if (!/^\d{4}$/.test(rok) || wplata === null || skladka === null || skladka > wplata) {
      return blad(`Sprawdź rok ${rok || "(pusty)"}: potrzebna wpłata i składka, a składka nie może być większa.`);
    }
    if (skladki[rok]) return blad(`Rok ${rok} jest wpisany dwa razy.`);
    skladki[rok] = { wplata, skladka };
  }
  try {
    const stare = (await getJSON("/api/druzyna")).skladki;
    await sendJSON("/api/druzyna", "PUT", { skladki, slowa: $("d-slowa").value.toLowerCase().split(/[\s,;]+/).filter(Boolean) });
    naSerwerze = true;
    zapisane($("k-druzyna"));   // od razu: rozszerzenie odpowiada z opóźnieniem, a w tym czasie można dalej pisać
    const jest = await maRozszerzenie();
    if (jest) await wyslijStawki(skladki, Object.keys(stare).filter((r) => !skladki[r]));
    statusIn("dr-status", jest ? "Zapisano, także dla formularza w ZiHeR." : "Zapisano.", "ok");
  } catch (e) {
    const tekst = naSerwerze ? `Zapisano, ale nie w ZiHeR: ${e.message}` : e.message;
    blad(tekst);
    if (!$("settings").open) setStatus(tekst, "error");
  }
}

function initModele() {
  $("k-modele").addEventListener("karta", otworzModele);
  $("m-form").addEventListener("submit", zapiszModel);
  // Przeglądarka nie wysłała formularza, więc „Zapisz i zamknij” przestaje obowiązywać.
  $("m-form").addEventListener("invalid", () => { $("settings").zamknijPoZapisie = false; }, true);
  $("btn-m-dodaj").addEventListener("click", () => edytujModel(null));
  $("btn-m-anuluj").addEventListener("click", () => {
    $("settings").zamknijPoZapisie = false;   // po nieudanym „Zapisz i zamknij” Anuluj zamyka tylko formularz
    statusIn("m-status", "");
    zamknijFormularz();
  });
  $("m-dostawca").addEventListener("change", () => {
    $("m-ukrywaj").checked = $("m-dostawca").value !== "lokalny";
    pokazPoleDostawcy();
    pokazPomoc().catch(() => {});
  });
  $("m-ukrywaj").addEventListener("change", pokazPoleDostawcy);
  $("k-druzyna").addEventListener("karta", otworzDruzyne);
  $("btn-d-dodaj").addEventListener("click", dodajRok);
  $("btn-d-zapisz").addEventListener("click", zapiszDruzyne);
  pobierzModele().then((d) => {
    adresyPrzyStarcie = new Set(d.modele.filter((m) => m.lokalny).map((m) => new URL(m.adres).origin));
  }).catch(() => { adresyPrzyStarcie = new Set(); });
  // Nowa przeglądarka albo świeżo zainstalowane rozszerzenie dostaje stawki od razu.
  maRozszerzenie().then(async (jest) => { if (jest) await wyslijStawki((await getJSON("/api/druzyna")).skladki); }).catch(() => {});
}

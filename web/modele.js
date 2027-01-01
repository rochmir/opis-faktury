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
// Funkcja → nazwa na liście i kto ją pełni, gdy żaden model nie jest wybrany. Jedną funkcję pełni jeden model.
const FUNKCJE = {
  fv: ["faktury i paragony", "wspólny klucz"],
  opis: ["opisy z hasła", "wspólny klucz"],
  wyciagi: ["wyciągi bankowe", "wyłączone"],
  utajnianie: ["utajnianie danych", "wbudowana lista słów, tylko wyciągi"],
};
let modeleDane = null;
let edytowany = null;   // model w formularzu albo null (nowy)
let adresyPrzyStarcie = null;   // lokalne adresy, na które pozwala wczytana strona (CSP)

function pokazPoleDostawcy() {
  const lokalny = $("m-dostawca").value === "lokalny";
  for (const id of ["m-adres", "m-klucz"]) {
    const ukryj = id === "m-adres" ? !lokalny : lokalny;
    $(id).hidden = document.querySelector(`label[for="${id}"]`).hidden = ukryj;
  }
  $("m-adres").required = lokalny;
  $("m-f-utajnianie").disabled = !lokalny;
  if (!lokalny) $("m-f-utajnianie").checked = false;
  $("m-f-info").hidden = lokalny;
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

function edytujModel(m) {
  edytowany = m;
  $("m-tytul").textContent = m ? `Zmień: ${m.nazwa}` : "Dodaj model";
  $("btn-m-zapisz").textContent = m ? "Zapisz" : "Dodaj";
  $("btn-m-anuluj").hidden = !m;
  $("m-dostawca").value = m?.dostawca || modeleDane.dostawcy[0].id;
  $("m-nazwa").value = m?.nazwa || "";
  $("m-model").value = m?.model || "";
  $("m-adres").value = m?.adres || "";
  $("m-klucz").value = "";
  $("m-ukrywaj").checked = m ? m.ukrywaj : $("m-dostawca").value !== "lokalny";
  for (const f of Object.keys(FUNKCJE)) {
    const ma = modeleDane.zadania[f], inny = ma !== m?.id && modeleDane.modele.find((x) => x.id === ma);
    $(`m-f-${f}`).checked = !!m && ma === m.id;
    $(`m-f-${f}`).parentElement.querySelector(".muted").textContent = inny ? `(teraz: ${inny.nazwa})` : "";
  }
  pokazPoleDostawcy();
  pokazPomoc().catch(() => {});
}

async function wczytajModele() {
  modeleDane = await pobierzModele();
  const nazwaDostawcy = (id) => modeleDane.dostawcy.find((d) => d.id === id)?.nazwa || id;
  $("m-dostawca").replaceChildren(...modeleDane.dostawcy.map((d) => new Option(d.nazwa, d.id)));
  $("m-lista").replaceChildren(...modeleDane.modele.map((m) => el("tr", {},
    el("td", {}, m.nazwa), el("td", {}, nazwaDostawcy(m.dostawca)), el("td", {}, m.model),
    el("td", {}, m.lokalny ? "niepotrzebny" : m.klucz || "brak"),
    el("td", {}, Object.keys(FUNKCJE).filter((f) => modeleDane.zadania[f] === m.id).map((f) => FUNKCJE[f][0]).join(", ") || "niczym"),
    el("td", { className: m.ukrywaj || m.lokalny ? "" : "error" }, m.ukrywaj ? "utajnione" : "pełne"),
    el("td", { className: "actions-cell" },
      el("button", { type: "button", onclick: () => edytujModel(m) }, "Zmień"),
      el("button", { type: "button", className: "danger", onclick: () => usunModel(m) }, "Usuń")))));
  if (!modeleDane.modele.length) $("m-lista").append(el("tr", {}, el("td", { colSpan: 7, className: "muted" }, "Nie masz jeszcze własnych modeli.")));
  const wolne = Object.keys(FUNKCJE).filter((f) => !modeleDane.zadania[f]).map((f) => `${FUNKCJE[f][0]}: ${FUNKCJE[f][1]}`);
  $("m-wolne").textContent = wolne.length ? `Bez własnego modelu: ${wolne.join("; ")}.` : "";
  edytujModel(null);
}

async function zapiszModel(ev) {
  ev.preventDefault();
  const dostawca = $("m-dostawca").value, klucz = $("m-klucz").value.trim();
  const body = { nazwa: $("m-nazwa").value, dostawca, model: $("m-model").value, ukrywaj: $("m-ukrywaj").checked };
  if (dostawca === "lokalny") body.adres = $("m-adres").value;
  else if (klucz) body.klucz = klucz;
  $("btn-m-zapisz").disabled = true;
  try {
    const { id } = await sendJSON(edytowany ? `/api/modele/${edytowany.id}` : "/api/modele", edytowany ? "PUT" : "POST", body);
    const zadania = {};
    for (const f of Object.keys(FUNKCJE)) {
      if ($(`m-f-${f}`).checked) zadania[f] = id;
      else if (modeleDane.zadania[f] === id) zadania[f] = "";
    }
    await sendJSON("/api/modele/zadania", "PUT", zadania);
    await wczytajModele();
    const nowyAdres = dostawca === "lokalny" && !adresyPrzyStarcie.has(new URL(body.adres).origin);
    statusIn("m-status", nowyAdres ? "Zapisano. Odśwież stronę, żeby przeglądarka mogła łączyć się z tym adresem." : "Zapisano.", "ok");
  } catch (e) { statusIn("m-status", e.message, "error"); } finally { $("btn-m-zapisz").disabled = false; }
}

async function usunModel(m) {
  if (!confirm(`Usunąć model „${m.nazwa}” razem z zapisanym kluczem?`)) return;
  try {
    await api(`/api/modele/${m.id}`, { method: "DELETE" });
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
  tr.append(el("td", {}, el("button", { type: "button", className: "icon", ariaLabel: "Usuń rok", title: "Usuń rok", onclick: () => tr.remove() }, "×")));
  tr.odczytaj = () => [r.value.trim(), naGrosze(wplata.value), naGrosze(skladka.value)];
  return tr;
}

async function otworzDruzyne() {
  const d = await getJSON("/api/druzyna");
  const lata = Object.entries(d.skladki);
  $("d-lata").replaceChildren(...(lata.length ? lata : [[String(new Date().getFullYear()), null]]).map(([rok, s]) => wierszRoku(rok, s)));
  $("d-slowa").value = d.slowa.join(" ");
  statusIn("dr-status", "");
  $("druzyna").showModal();
}

// Stawki dla formularza w ZiHeR; bez rozszerzenia nic się nie dzieje.
async function wyslijStawki(skladki, usuniete = []) {
  for (const rok of usuniete) await rozszerzenie("druzyna", { rok: Number(rok), podzial: null }, 3000);
  for (const [rok, podzial] of Object.entries(skladki)) await rozszerzenie("druzyna", { rok: Number(rok), podzial }, 3000);
}

async function zapiszDruzyne() {
  const skladki = {};
  for (const tr of $("d-lata").children) {
    const [rok, wplata, skladka] = tr.odczytaj();
    if (wplata === null && skladka === null) continue;
    if (!/^\d{4}$/.test(rok) || wplata === null || skladka === null || skladka > wplata) {
      statusIn("dr-status", `Sprawdź rok ${rok || "(pusty)"}: potrzebna wpłata i składka, a składka nie może być większa.`, "error");
      return;
    }
    if (skladki[rok]) { statusIn("dr-status", `Rok ${rok} jest wpisany dwa razy.`, "error"); return; }
    skladki[rok] = { wplata, skladka };
  }
  try {
    const stare = (await getJSON("/api/druzyna")).skladki;
    await sendJSON("/api/druzyna", "PUT", { skladki, slowa: $("d-slowa").value.toLowerCase().split(/[\s,;]+/).filter(Boolean) });
    const jest = await maRozszerzenie();
    if (jest) await wyslijStawki(skladki, Object.keys(stare).filter((r) => !skladki[r]));
    $("druzyna").close();
    setStatus(jest ? "Zapisano ustawienia drużyny, także dla formularza w ZiHeR." : "Zapisano ustawienia drużyny.", "ok");
  } catch (e) { statusIn("dr-status", e.message, "error"); }
}

function initModele() {
  const blad = (e) => setStatus(e.message, "error");
  for (const b of document.querySelectorAll("[data-zamknij]")) b.addEventListener("click", () => b.closest("dialog").close());
  $("btn-modele").addEventListener("click", () => {
    statusIn("m-status", "");
    wczytajModele().then(() => $("modele").showModal()).catch(blad);
  });
  $("m-form").addEventListener("submit", zapiszModel);
  $("btn-m-anuluj").addEventListener("click", () => edytujModel(null));
  $("m-dostawca").addEventListener("change", () => {
    $("m-ukrywaj").checked = $("m-dostawca").value !== "lokalny";
    pokazPoleDostawcy();
    pokazPomoc().catch(() => {});
  });
  $("m-ukrywaj").addEventListener("change", pokazPoleDostawcy);
  $("btn-m-info").addEventListener("click", () => {
    $("m-info").hidden = !$("m-info").hidden;
    $("btn-m-info").setAttribute("aria-expanded", String(!$("m-info").hidden));
  });
  $("btn-druzyna").addEventListener("click", () => otworzDruzyne().catch(blad));
  $("btn-d-dodaj").addEventListener("click", () => $("d-lata").append(wierszRoku()));
  $("btn-d-zapisz").addEventListener("click", zapiszDruzyne);
  pobierzModele().then((d) => {
    adresyPrzyStarcie = new Set(d.modele.filter((m) => m.lokalny).map((m) => new URL(m.adres).origin));
  }).catch(() => { adresyPrzyStarcie = new Set(); });
  // Nowa przeglądarka albo świeżo zainstalowane rozszerzenie dostaje stawki od razu.
  maRozszerzenie().then(async (jest) => { if (jest) await wyslijStawki((await getJSON("/api/druzyna")).skladki); }).catch(() => {});
}

// Porównanie książki ZiHeR z wyciągiem. Zwraca propozycje, niczego nie zapisuje. Kwoty w groszach.
import { zl } from "./wyciag.mjs";

const SKLADKI = "Składki organizacyjne", DAROWIZNY = "Darowizny", POZOSTALE = "Pozostałe", INNE = "Inne";
const BRAK_NUMERU = "brakuje numeru";
const proste = (s) => s.toLowerCase().replace(/ł/g, "l").normalize("NFD").replace(/\p{M}/gu, "");
const wyrazy = (s) => new Set(proste(s).split(/[^a-z0-9]+/).filter((w) => w.length > 2));
const dni = (a, b) => Math.abs(Date.parse(a) - Date.parse(b)) / 864e5;
const zeZnakiem = (w) => (w.wydatek ? -w.suma : w.suma);
const pl = (data) => data.split("-").reverse().join(".");
const grupuj = (lista, klucz) => lista.reduce((m, x) => m.set(klucz(x), [...(m.get(klucz(x)) || []), x]), new Map());
const pustyNumer = (n) => /^(x+|-*|brakuje numeru)$/i.test(n.trim());
// Wpływ nie ma własnego dokumentu: jego numerem jest numer wyciągu.
const numerDomyslny = (o, wydatek) => (wydatek ? BRAK_NUMERU : o.wyciag);

/** Kategoria nowego wpisu. Ujemna operacja to wydatek albo wpływ z minusem (np. zwrot składki). */
export function ustawKategorie(z, nazwa, wydatek) {
  const o = z.operacja;
  if (z.jest.numer === numerDomyslny(o, z.wydatek)) z.jest.numer = numerDomyslny(o, wydatek);
  z.wydatek = wydatek;
  z.jest.kwoty = { [nazwa]: wydatek ? -o.kwota : o.kwota };
}

/** Pary wpis–operacja. Sama kwota z datą nie wystarcza, gdy pasuje więcej niż jedna para. */
function dopasuj(wpisy, operacje) {
  const slowa = new Map([...wpisy.map((w) => [w, wyrazy(`${w.opis} ${/^\d+\/\d{4}$/.test(w.numer) ? "" : w.numer}`)]), ...operacje.map((o) => [o, wyrazy(o.opis)])]);
  const ile = new Map();
  for (const zbior of slowa.values()) for (const s of zbior) ile.set(s, (ile.get(s) || 0) + 1);
  // Rzadkie słowo (nazwisko, numer FV) waży dużo, „składka” prawie nic.
  const wynik = (w, o) => [...slowa.get(w)].reduce((n, s) => n + (slowa.get(o).has(s) ? 1 / ile.get(s) : 0), 0);
  const pary = new Map(), zajete = new Set();
  const lacz = (w, o, pewne) => { pary.set(w, { o, pewne }); zajete.add(o); };
  const wolne = () => [wpisy.filter((w) => !pary.has(w)), operacje.filter((o) => !zajete.has(o))];

  const kandydaci = [];
  const poKwocie = grupuj(operacje, (o) => o.kwota);
  for (const w of wpisy) for (const o of poKwocie.get(zeZnakiem(w)) || []) {
    const punkty = wynik(w, o);
    if (punkty >= 0.1) kandydaci.push({ w, o, punkty, dni: dni(w.data, o.data) });
  }
  kandydaci.sort((a, b) => b.punkty - a.punkty || a.dni - b.dni);
  const poTresci = (lista) => {
    for (const k of lista) {
      if (pary.has(k.w) || zajete.has(k.o)) continue;
      const remis = lista.some((i) => (i.w === k.w) !== (i.o === k.o) && !pary.has(i.w) && !zajete.has(i.o)
        && i.punkty === k.punkty && i.dni === k.dni);
      lacz(k.w, k.o, !remis);
    }
  };
  // Najpierw pary bez żadnej zmiany (ta sama data), dopiero potem przesunięte w czasie.
  poTresci(kandydaci.filter((k) => !k.dni));
  // Tyle samo wpisów co operacji z tą samą kwotą i datą: nie ma czego zmieniać.
  const klucz = (kwota, data) => `${kwota}|${data}`;
  let [w, o] = wolne();
  const opDnia = grupuj(o, (x) => klucz(x.kwota, x.data));
  for (const [k, grupa] of grupuj(w, (x) => klucz(zeZnakiem(x), x.data))) {
    const op = opDnia.get(k) || [];
    if (op.length === grupa.length) grupa.forEach((x, i) => lacz(x, op[i], false));
  }
  poTresci(kandydaci);
  // Jedyna taka kwota po obu stronach w ciągu dwóch tygodni: para, ale niepewna.
  [w, o] = wolne();
  const opKwoty = grupuj(o, (x) => x.kwota);
  for (const [kwota, grupa] of grupuj(w, zeZnakiem)) {
    const op = opKwoty.get(kwota) || [];
    if (grupa.length === 1 && op.length === 1 && dni(grupa[0].data, op[0].data) <= 14) lacz(grupa[0], op[0], false);
  }
  return pary;
}

/** Zaliczka w książce jest netto: wypłata i 1–2 późniejsze zwroty albo dopłaty. */
function znajdzZaliczke(wpis, operacje) {
  const cel = zeZnakiem(wpis), wyniki = [];
  for (const wyplata of operacje.filter((o) => o.kwota < 0 && o.data === wpis.data)) {
    const dalej = operacje.filter((o) => o !== wyplata && o.data >= wyplata.data);
    dalej.forEach((a, i) => {
      if (wyplata.kwota + a.kwota === cel) wyniki.push([wyplata, a]);
      for (const b of dalej.slice(i + 1)) if (wyplata.kwota + a.kwota + b.kwota === cel) wyniki.push([wyplata, a, b]);
    });
  }
  const para = wyniki.filter((x) => x.length === 2);
  const wybor = para.length ? para : wyniki;
  return wybor.length === 1 ? wybor[0] : null;
}

/**
 * stawki: {wplata, skladka} jednostki na rok książki albo null.
 * okres: {od, do} z wyciągów; bez niego liczy się od pierwszej do ostatniej operacji.
 */
export function uzgodnij({ ksiazka, operacje, stawki = null, okres }) {
  operacje = [...new Map(operacje.map((o) => [`${o.id}|${o.data}|${o.kwota}|${o.saldo}`, o])).values()];
  const daty = operacje.map((o) => o.data).sort();
  okres ??= { od: daty[0] ?? "", do: daty.at(-1) ?? "" };
  const zRoku = operacje.filter((o) => o.data.startsWith(String(ksiazka.rok)));
  const zmiany = [], zaliczki = [];
  const migawka = (w) => ({ data: w.data, opis: w.opis, numer: w.numer, kwoty: { ...w.kwoty } });
  const uwaga = (id, powod, { wpis = null, operacja = null, kandydaci = null } = {}) =>
    zmiany.push({ id: `uwaga-${id}`, rodzaj: "uwaga", lp: wpis?.lp ?? null, wpis: wpis?.id ?? null, wydatek: wpis?.wydatek ?? operacja?.kwota < 0, operacja, bylo: wpis && migawka(wpis), jest: null, kandydaci, powod });

  const pary = dopasuj(ksiazka.wpisy, zRoku);
  const wpisOperacji = new Map([...pary].map(([w, { o }]) => [o, w]));
  const wolneOp = () => zRoku.filter((o) => !wpisOperacji.has(o));

  for (const w of ksiazka.wpisy) {
    if (pary.has(w) || !/zaliczk/i.test(w.opis)) continue;
    const z = znajdzZaliczke(w, wolneOp());
    if (!z) continue;
    z.forEach((o) => wpisOperacji.set(o, w));
    pary.set(w, { o: z[0], pewne: true });
    zaliczki.push({ stan: "rozliczona", lp: w.lp, wpis: w.id, opis: w.opis, operacje: z });
  }

  // Zwroty: numer pierwotnego przelewu w tytule albo anulowanie tej samej kwoty.
  const zwroty = new Map();
  for (const o of zRoku) {
    const nr = o.opis.match(/ZWROT PRZELEWU NR ?(\d{8,})/i)?.[1];
    const wczesniej = zRoku.filter((p) => p !== o && p.kwota === -o.kwota && p.data <= o.data && !zwroty.has(p));
    const oryginal = nr ? wczesniej.filter((p) => p.id.replace(/\D/g, "").endsWith(nr) || nr.endsWith(p.id.replace(/\D/g, "")))
      : /ANUL|KOREKTA/i.test(o.typ) ? wczesniej.filter((p) => !/ANUL|KOREKTA/i.test(p.typ)) : [];
    if (oryginal.length === 1) zwroty.set(o, oryginal[0]);
  }

  for (const w of ksiazka.wpisy) {
    const para = pary.get(w);
    const jest = migawka(w), powody = [];
    let niepewne = false;
    if (para && para.o.data !== w.data) {
      jest.data = para.o.data;
      powody.push(`data operacji na wyciągu to ${pl(para.o.data)}`);
      niepewne = !para.pewne;
    }
    if (!para && w.data >= okres.od && w.data <= okres.do) {
      uwaga(`wpis-${w.id ?? w.lp}`, `Nie ma takiej operacji na wyciągu (${zl(zeZnakiem(w))} zł). Sprawdź kwotę albo czy wpis nie jest podwójny.`, { wpis: w });
    }
    const skladka = w.kwoty[SKLADKI] || 0, darowizna = w.kwoty[DAROWIZNY] || 0;
    if (stawki && !w.wydatek && skladka > 0 && w.suma === stawki.wplata && skladka + darowizna === w.suma && skladka !== stawki.skladka) {
      jest.kwoty = { [SKLADKI]: stawki.skladka, [DAROWIZNY]: stawki.wplata - stawki.skladka };
      if (!jest.kwoty[DAROWIZNY]) delete jest.kwoty[DAROWIZNY];
      powody.push(`podział składki z ustawień drużyny: ${zl(stawki.skladka)} + ${zl(stawki.wplata - stawki.skladka)}`);
    }
    if (pustyNumer(w.numer)) {
      const numer = w.wydatek ? BRAK_NUMERU : para?.o.wyciag;
      if (numer && numer !== w.numer) {
        jest.numer = numer;
        powody.push(w.wydatek ? "wydatek bez numeru dokumentu" : "wpływ bez numeru dostaje numer wyciągu");
      }
    }
    if (!powody.length) continue;
    const powod = `${powody.join("; ")}.`;
    if (!w.id) uwaga(`zamkniety-${w.lp}`, `Wpis jest zamknięty w ZiHeR, popraw ręcznie: ${powod}`, { wpis: w, operacja: para?.o ?? null });
    else if (niepewne) uwaga(`para-${w.id}`, `Niepewne dopasowanie, sprawdź: ${powod}`, { wpis: w, operacja: para.o });
    else zmiany.push({ id: `zmien-${w.id}`, rodzaj: "zmien", lp: w.lp, wpis: w.id, wydatek: w.wydatek, operacja: para?.o ?? null, bylo: migawka(w), jest, powod });
  }

  const wolneWpisy = ksiazka.wpisy.filter((w) => !pary.has(w));
  for (const o of wolneOp()) {
    const wydatek = o.kwota < 0, zl_ = `${zl(o.kwota)} zł z ${pl(o.data)}`;
    const kandydaci = wolneWpisy.filter((w) => zeZnakiem(w) === o.kwota).map((w) => w.lp);
    if (kandydaci.length) {
      uwaga(`op-${o.nr}`, `Operacja ${zl_} pasuje kwotą do wpisów: poz. ${kandydaci.join(", ")}. Sprawdź, który to.`, { operacja: o, kandydaci });
      continue;
    }
    if (/zaliczk/i.test(o.opis) && !/rozliczeni/i.test(o.opis)) {
      zaliczki.push({ stan: "nierozliczona", termin: `${ksiazka.rok}-12-30`, lp: null, wpis: null, opis: "", operacje: [o] });
      continue;
    }
    const oryginal = zwroty.get(o), zwrot = [...zwroty].find(([, p]) => p === o)?.[0];
    let kwoty, opis, kierunek = wydatek, powod = `Operacji ${zl_} nie ma w książce.`;
    if (oryginal || zwrot) {
      // Zwrot i jego oryginał to wpływy w „Pozostałe” z przeciwnym znakiem.
      const druga = wpisOperacji.get(oryginal ?? zwrot);
      const poz = druga ? `poz. ${druga.lp}` : `operacji z ${pl((oryginal ?? zwrot).data)}`;
      kierunek = false;
      kwoty = { [POZOSTALE]: o.kwota };
      opis = oryginal ? `zwrot błędnego przelewu, dotyczy ${poz}` : `błędny przelew, zwrócono ${poz}`;
      if (druga && (druga.wydatek || !druga.kwoty[POZOSTALE])) powod += ` Druga połowa pary (${poz}) powinna być we wpływach w kolumnie „Pozostałe”, popraw ją ręcznie.`;
    } else if (!wydatek && stawki && o.kwota === stawki.wplata && /sk[lł]adk/i.test(o.opis)) {
      kwoty = { [SKLADKI]: stawki.skladka, ...(stawki.wplata > stawki.skladka && { [DAROWIZNY]: stawki.wplata - stawki.skladka }) };
      opis = "składka związkowa + darowizna (BRAK: okres, imię i nazwisko)";
    } else {
      kwoty = { [wydatek ? INNE : POZOSTALE]: Math.abs(o.kwota) };
      opis = "(DO WYJAŚNIENIA: czego dotyczy)";
    }
    const dalsze = ksiazka.wpisy.filter((w) => w.data > o.data);
    if (dalsze.length) powod += ` Dopisanie przesunie l.p. od poz. ${Math.min(...dalsze.map((w) => w.lp))}.`;
    zmiany.push({ id: `dodaj-${o.nr}`, rodzaj: "dodaj", lp: null, wpis: null, wydatek: kierunek, operacja: o, bylo: null,
      jest: { data: o.data, opis, numer: numerDomyslny(o, kierunek), kwoty }, powod });
  }

  const braki = ksiazka.wpisy.flatMap((w) => {
    const czego = [...w.opis.matchAll(/\(((?:BRAK|DO WYJAŚNIENIA)[^)]*)\)/g)].map((m) => m[1]);
    if (w.wydatek && pustyNumer(w.numer)) czego.unshift("brak numeru dokumentu");
    return czego.length ? [{ lp: w.lp, wpis: w.id, opis: w.opis, czego }] : [];
  });
  const duplikaty = [...grupuj(ksiazka.wpisy.filter((w) => w.wydatek && !pustyNumer(w.numer)),
    (w) => `${proste(w.numer).replace(/[^a-z0-9]/g, "")}|${w.suma}`).values()]
    .filter((g) => g.length > 1).map((g) => ({ numer: g[0].numer, suma: g[0].suma, lp: g.map((w) => w.lp) }));

  const ostatnia = zRoku.at(-1);
  const wKsiazce = ksiazka.saldo_poczatkowe + ksiazka.wpisy.filter((w) => w.data <= okres.do).reduce((n, w) => n + zeZnakiem(w), 0);
  const saldo = { ksiazka: wKsiazce, bank: ostatnia?.saldo ?? null, roznica: ostatnia ? wKsiazce - ostatnia.saldo : null };
  return { zmiany, saldo, braki, zaliczki, duplikaty };
}

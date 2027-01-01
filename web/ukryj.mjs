// Ukrywanie danych przed wysłaniem do AI. Zasada: przechodzą tylko słowa znane jako bezpieczne,
// każde inne staje się znacznikiem. Nieznane słowo jest ukrywane, nawet gdy to nie nazwisko.
const s = (t) => t.trim().split(/\s+/);

const BEZPIECZNE = new Set(s(`
a i o u w z za na do od dla po pod nad przy bez ze we oraz lub albo nr no numer numery numeru poz pozycja kandydaci dot dotyczy tytułem tytul tytuł tyt
ii iii iv v vi vii viii ix x xi xii szt os osoba osoby osób osob zł zl pln eur brutto netto vat nip kwota kwoty suma razem saldo data dnia dzień dzien
przelew przelewy przelewu przychodzący przychodzacy wychodzący wychodzacy przychodz wychodz wewnętrzny wewnetrzny zewnętrzny zewnetrzny środków srodkow środki
użyciu użycia użycie uzyciu płatność platnosc płatności platnosci web mobile kod kodem telefon zakup zakupy zakupu terminalu terminal karta karty kartą karta: blik operacja operacji transakcja transakcji
zwrot zwroty zwrotu zwrócono korekta anul anulowanie anulowany nadpłata nadplata nadpłaty dopłata doplata dopłaty błędny bledny błędnego błędnie omyłkowy pomyłka pomylka
opłata oplata opłaty oplaty prowizja prowizje prowizji odsetki podatek obciążenie obciazenie uznanie wpłata wplata wpłaty wplaty wypłata wyplata wypłaty gotówka gotowka bankomat
składka skladka składki skladki składkę skladke składek skladek związkowa zwiazkowa związkowe członkowska czlonkowska członkowskie czlonkowskie programowa programowe organizacyjna organizacyjne zuchowa harcerska harcerskie
darowizna darowizny darowiznę darowizne statutowe statutowa cele cel rata raty ratę rate zaliczka zaliczki zaliczkę zaliczke rozliczenie rozliczenia refundacja refundacje
roczna roczne rok roku kwartał kwartal kwartału kwartalu kwartały półrocze polrocze miesiąc miesiac miesiące miesięczna
obóz oboz obozu obozy obozowa obozowe biwak biwaku biwaki zimowisko zimowiska zimowy zimowa letni letnia kolonia kolonii kurs kursu kursy szkolenie szkolenia rajd rajdu rajdy wyjazd wyjazdu wyjazdy zlot zlotu wędrówka zbiórka zbiorka gra wycieczka wycieczki ognisko
drużyna druzyna drużyny druzyny gromada gromady hufiec hufca szczep szczepu chorągiew okręg okręgu zhr zastęp zastępu harcerz harcerze harcerka harcerki zuch zuchy wilczek wilczki
faktura faktury fakturę fakture fv fvs fs pf proforma paragon rachunek rachunku rachunki umowa umowy nota dokument dokumentu dokumenty wb wz brakuje brak wyjaśnienia uwaga
wyżywienie wyzywienie żywność zywnosc jedzenie spożywcze spozywcze materiały materialy materiał usługa uslugi usługi usluga transport transportu bilet bilety autokar autobus pociąg paliwo nocleg noclegi noclegu
czynsz wynajem najem energia prąd woda gaz ubezpieczenie ubezpieczenia wyposażenie wyposazenie namiot namioty sprzęt sprzet narzędzia leki apteka apteczka mundur mundury mundurki koszulki koszulka naszywki plakietki książki ksiazki papier druk wydruk
inne pozostałe pozostale wynagrodzenie wynagrodzenia kaucja dotacja dotacje grant grantu akcja akcje zarobkowa zarobkowe wpływ wpływy wplyw wydatek wydatki bank bankowa finansowa książka
biedronka lidl kaufland auchan carrefour netto dino żabka zabka rossmann decathlon ikea castorama leroy merlin obi allegro orlen shell circle pkp intercity flixbus poczta inpost pepco action stokrotka makro selgros
pko wyciąg wyciag typ opis sklep hotel schronisko restauracja pizzeria piekarnia
`));
// Miesiące bywają nazwiskami (Marzec, Maj), więc obok ukrytego słowa też znikają.
const DWUZNACZNE = new Set(s(`styczeń styczen stycznia luty lutego marzec marca kwiecień kwiecien kwietnia maj maja czerwiec czerwca lipiec lipca sierpień sierpien sierpnia
wrzesień wrzesien września wrzesnia październik pazdziernik października pazdziernika listopad listopada grudzień grudzien grudnia`));

const znacznik = (mapa, rodzaj, oryginal, klucz) => {
  for (const [z, w] of mapa) if (w.klucz === klucz) return z;
  const z = `[${rodzaj}_${mapa.size + 1}]`;
  mapa.set(z, { oryginal, klucz });
  return z;
};

const SLOWA = /[\p{L}\p{N}][\p{L}\p{N}\p{M}]*/gu;
const wSlowach = (t) => t.normalize("NFC").toLowerCase().match(SLOWA) || [];

/** `slowa`: słowa odsłonięte przez użytkownika (małe litery). `mapa` jest wspólna dla całej rozmowy i zostaje w przeglądarce.
 *  `fragmenty`: wskazane przez model lokalny (utajnij.mjs). Ukrywane są wtedy one i stałe wzorce, a nieznane słowa
 *  zostają i wracają w `widoczne`. `faktura`: łagodniejsze wzorce, żeby nie ginęły kwoty i numery dokumentów. */
export function ukryj(tekst, { slowa = new Set(), mapa = new Map(), fragmenty = null, faktura = false } = {}) {
  const ukryte = new Map();
  const wstaw = (rodzaj, oryginal, klucz = oryginal.toLowerCase()) => {
    const z = znacznik(mapa, rodzaj, oryginal, klucz);
    ukryte.set(z, mapa.get(z).oryginal);
    return z;
  };
  // Części gotowe ("\0n\0") omijają dalsze reguły.
  const gotowe = [];
  const odloz = (z) => `\0${gotowe.push(z) - 1}\0`;
  let t = tekst.normalize("NFC").replace(/[\0\u00ad\u200b-\u200d\ufeff]/g, "");
  // Numer konta i wszystko za nim w tej komórce: na wyciągu dalej jest nadawca i jego adres.
  const konto = faktura ? /(?:PL ?)?(?<!\d)\d{2}(?: ?\d{4}){6}(?!\d)/gi : /(?:PL ?)?(?<!\d)\d{2}(?: ?\d{4}){6}(?!\d)[^|\n]*/gi;
  t = t.replace(konto, (m) => odloz(wstaw("KONTO", m.trim())) + m.match(/\s*$/)[0]);
  t = t.replace(/[^\s|@]+@[^\s|@]+/g, (m) => odloz(wstaw("EMAIL", m)));
  t = t.replace(/(?<!\d)\d{2}-\d{3}(?!\d)/g, (m) => odloz(wstaw("ADRES", m)));
  // Daty i kwoty zostają; inne ciągi z co najmniej 9 cyframi (telefon, PESEL, karta) znikają.
  // Na fakturze tylko telefon i PESEL: dłuższe ciągi to kwoty w kolumnach, NIP, kody towarów i numery dokumentów.
  if (faktura) t = t.replace(/(?<![\d,/-]|\d\.)(?:(?:\+|00)48[ -]?)?(?:\d{3}([ -]?)\d{3}\1\d{3}|\d{11})(?![\d/]|[.,-]\d)/g, (m) => odloz(wstaw("NUMER", m)));
  else t = t.replace(/\+?\d(?:[ \-./()]{0,2}\d){8,}/g, (m) => reszta(m));
  function reszta(m) {
    const czesci = m.split(/((?<!\d)(?:\d{4}-\d\d-\d\d|\d{1,2}\.\d{1,2}\.\d{4})(?!\d))/);
    return czesci.map((c, i) => i % 2 === 0 && (c.match(/\d/g) || []).length >= 9 ? odloz(wstaw("NUMER", c)) : c).join("");
  }

  if (fragmenty) {
    const klucz = (f) => wSlowach(f).sort().join(" ");
    const pokazane = (f) => wSlowach(f).every((w) => slowa.has(w));
    const wzor = (f) => new RegExp(`(?<![\\p{L}\\p{N}])${f.normalize("NFC").match(SLOWA).join("[^\\p{L}\\p{N}\\0]{1,6}")}(?![\\p{L}\\p{N}\\p{M}])`, "giu");
    const cale = fragmenty.filter((f) => /\p{L}/u.test(f) && !pokazane(f)).sort((a, b) => b.length - a.length);
    // Nazwisko bywa gdzie indziej samo, więc znikają też pojedyncze słowa (bez tych ogólnych, jak „ul” czy „sklep”).
    const same = cale.flatMap(wSlowach).filter((w) => /^\p{L}{3,}$/u.test(w) && !BEZPIECZNE.has(w) && !slowa.has(w));
    for (const f of [...cale, ...new Set(same)]) t = t.replace(wzor(f), (m) => odloz(wstaw("OSOBA", m, klucz(m))));
    const widoczne = [...new Set(wSlowach(t))].filter((w) => /\p{L}{2}/u.test(w) && !BEZPIECZNE.has(w) && !DWUZNACZNE.has(w) && !slowa.has(w));
    return wynikowo(t, widoczne);
  }

  const SLOWO = /\0\d+\0|[\p{L}\p{N}][\p{L}\p{N}\p{M}]*/gu;
  const czesci = [];
  let koniec = 0;
  for (const m of t.matchAll(SLOWO)) {
    const male = m[0].toLowerCase();
    const wolne = m[0][0] === "\0" || /^\d+$/.test(male) || slowa.has(male) || BEZPIECZNE.has(male);
    czesci.push({ przed: t.slice(koniec, m.index), str: m[0], male,
      stan: wolne ? "wolne" : DWUZNACZNE.has(male) ? "dwuznaczne" : "ukryte" });
    koniec = m.index + m[0].length;
  }
  const obok = (a, b) => a && b && /^[\s.'’\-]*$/.test(b.przed) && !b.przed.includes("\n");
  for (const kierunek of [1, -1]) {
    for (let i = kierunek === 1 ? 1 : czesci.length - 2; czesci[i]; i += kierunek) {
      const sasiad = czesci[i - kierunek];
      const lacza = kierunek === 1 ? obok(sasiad, czesci[i]) : obok(czesci[i], sasiad);
      if (czesci[i].stan === "dwuznaczne" && sasiad.stan === "ukryte" && lacza) czesci[i].stan = "ukryte";
    }
  }
  let wynik = "";
  for (let i = 0; i < czesci.length; i++) {
    const c = czesci[i];
    wynik += c.przed;
    if (c.stan !== "ukryte") { wynik += c.str; continue; }
    let oryginal = c.str;
    const klucz = [c.male];
    while (czesci[i + 1]?.stan === "ukryte" && obok(czesci[i], czesci[i + 1])) {
      i++;
      oryginal += czesci[i].przed + czesci[i].str;
      klucz.push(czesci[i].male);
    }
    // „Jan Kowalski” i „KOWALSKI JAN” to ten sam znacznik.
    wynik += wstaw("OSOBA", oryginal, klucz.sort().join(" "));
  }
  return wynikowo(wynik + t.slice(koniec), []);

  function wynikowo(surowy, widoczne) {
    return { tekst: surowy.replace(/\0(\d+)\0/g, (_, n) => gotowe[n]), ukryte: [...ukryte].map(([z, oryginal]) => ({ znacznik: z, oryginal })), widoczne };
  }
}

export const odkryj = (tekst, mapa) => tekst.replace(/\[[A-Z]+_\d+\]/g, (z) => mapa.get(z)?.oryginal ?? z);

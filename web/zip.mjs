// Pliki z archiwum ZIP (wyciągi z banku, paczka rozszerzenia), w całości w przeglądarce.

const MAX_PLIKOW = 200;
const MAX_ROZMIAR = 30 * 1024 * 1024; // po rozpakowaniu, na jeden plik

export const czyZip = (plik) => /\.zip$/i.test(plik.name);

async function rozpakuj(dane) {
  const czytnik = new Blob([dane]).stream().pipeThrough(new DecompressionStream("deflate-raw")).getReader();
  const czesci = [];
  for (let razem = 0; ;) {
    const { done, value } = await czytnik.read();
    if (done) return new Blob(czesci);
    razem += value.length; // rozmiarowi z nagłówka nie można ufać
    if (razem > MAX_ROZMIAR) {
      czytnik.cancel().catch(() => {});
      throw new Error("plik w archiwum jest za duży (limit 30 MB)");
    }
    czesci.push(value);
  }
}

// Zwraca { pliki: File[], bledy: string[] }; jeden zepsuty plik nie przekreśla reszty.
export async function pdfyZZip(archiwum, wzor = /\.pdf$/i) {
  const b = new Uint8Array(await archiwum.arrayBuffer());
  const v = new DataView(b.buffer);
  let koniec = b.length - 22; // rekord końca katalogu, za nim może być komentarz
  while (koniec >= 0 && v.getUint32(koniec, true) !== 0x06054b50) koniec--;
  if (koniec < 0) throw new Error("to nie jest poprawne archiwum ZIP");
  const pliki = [], bledy = [];
  const ile = v.getUint16(koniec + 10, true);
  if (ile > MAX_PLIKOW) throw new Error(`za dużo plików w archiwum (limit ${MAX_PLIKOW})`);
  try {
    for (let i = 0, p = v.getUint32(koniec + 16, true); i < ile; i++) {
      if (v.getUint32(p, true) !== 0x02014b50) throw new RangeError();
      const [flagi, metoda] = [v.getUint16(p + 8, true), v.getUint16(p + 10, true)];
      const rozmiar = v.getUint32(p + 20, true), poczatek = v.getUint32(p + 42, true);
      const dlNazwy = v.getUint16(p + 28, true);
      const nazwa = new TextDecoder().decode(b.subarray(p + 46, p + 46 + dlNazwy)).split(/[\\/]/).pop();
      p += 46 + dlNazwy + v.getUint16(p + 30, true) + v.getUint16(p + 32, true);
      if (!wzor.test(nazwa) || nazwa.startsWith("._")) continue; // „._”: śmieci z macOS
      const od = poczatek + 30 + v.getUint16(poczatek + 26, true) + v.getUint16(poczatek + 28, true);
      const dane = b.subarray(od, od + rozmiar);
      try {
        if (flagi & 1) throw new Error("archiwum jest na hasło, rozpakuj je najpierw u siebie");
        if (metoda !== 0 && metoda !== 8) throw new Error("nieobsługiwany sposób kompresji");
        if (metoda === 0 && rozmiar > MAX_ROZMIAR) throw new Error("plik w archiwum jest za duży (limit 30 MB)");
        pliki.push(new File([metoda ? await rozpakuj(dane) : dane], nazwa, { type: "application/pdf" }));
      } catch (e) {
        bledy.push(`${nazwa}: ${e instanceof TypeError ? "plik w archiwum jest uszkodzony" : e.message}`);
      }
    }
  } catch (e) {
    if (e instanceof RangeError) throw new Error("archiwum ZIP jest uszkodzone");
    throw e;
  }
  if (!pliki.length && !bledy.length) throw new Error("w archiwum nie ma plików PDF");
  return { pliki, bledy };
}

// Aktualizacja rozszerzenia ze strony: nowe pliki trafiają do folderu wskazanego przez użytkownika,
// a rozszerzenie przeładowuje się samo. Chrome i Edge na komputerze; gdzie indziej zostaje ZIP.
import { pdfyZZip as rozpakujZip } from "/static/zip.mjs";

const NAZWA = "VATra dla ZiHeR";
const PO_AKTUALIZACJI = "rozszerzenie-aktualizacja";

export function starsza(a, b) {
  const [x, y] = [a, b].map((w) => w.split(".").map(Number));
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) < (y[i] || 0);
  return false;
}

const adresAplikacji = (m) => JSON.stringify(m.content_scripts?.find((s) => s.js?.includes("most.js"))?.matches);

// Pusty tekst = do tego folderu wolno pisać.
export function zlyFolder(wFolderze, zainstalowana, nowy) {
  if (wFolderze?.name !== NAZWA) return "W tym folderze nie ma rozszerzenia VATra. Wskaż folder, w którym leży jego plik manifest.json.";
  if (adresAplikacji(wFolderze) !== adresAplikacji(nowy)) return "To rozszerzenie dla innego adresu aplikacji. Wskaż folder tego, które działa na tej stronie.";
  // nowa wersja w folderze = poprzednia próba przerwana przed przeładowaniem
  if (![zainstalowana, nowy.version].includes(wFolderze.version)) return `W folderze jest wersja ${wFolderze.version}, a przeglądarka używa ${zainstalowana}. Wskaż folder, z którego rozszerzenie jest wczytane.`;
  return "";
}

// nowy = manifest z paczki; umie = rozszerzenie przeładuje się na polecenie (od 1.3.0)
export async function stanRozszerzenia() {
  const jest = await rozszerzenie("wersja", {}, 1500).catch(() => null);
  if (!jest) return { zainstalowana: null };
  const odp = await fetch("/rozszerzenie.zip");
  if (!odp.ok) throw new Error(odp.status === 401 ? "Zaloguj się, żeby sprawdzić wersję." : "Nie udało się pobrać nowej wersji.");
  const { pliki, bledy } = await rozpakujZip(await odp.blob(), /./);
  const manifest = pliki.find((p) => p.name === "manifest.json");
  if (bledy.length || !manifest) throw new Error("Paczka z rozszerzeniem jest uszkodzona.");
  return { zainstalowana: jest.wersja, umie: !!jest.przeladuj, pliki, nowy: JSON.parse(await manifest.text()) };
}

// ---------------------------------------------------------------- zapamiętany folder (uchwyt mieści się tylko w IndexedDB)
function baza(tryb, robota) {
  return new Promise((ok, blad) => {
    const o = indexedDB.open("rozszerzenie", 1);
    o.onupgradeneeded = () => o.result.createObjectStore("folder");
    o.onerror = () => blad(o.error);
    o.onsuccess = () => {
      const t = o.result.transaction("folder", tryb), z = robota(t.objectStore("folder"));
      t.oncomplete = () => { o.result.close(); ok(z.result); };
      t.onerror = t.onabort = () => { o.result.close(); blad(t.error); };
    };
  });
}
const pamietany = () => baza("readonly", (s) => s.get("uchwyt")).catch(() => null);
const zapamietaj = (u) => baza("readwrite", (s) => s.put(u, "uchwyt")).catch(() => {});
const zapomnij = () => baza("readwrite", (s) => s.delete("uchwyt")).catch(() => {});

const manifestZ = async (folder) => {
  try { return JSON.parse(await (await (await folder.getFileHandle("manifest.json")).getFile()).text()); } catch { return null; }
};

async function zapisz(folder, pliki) {
  // manifest na końcu: przerwany zapis nie udaje gotowej nowej wersji
  for (const p of [...pliki].sort((a, b) => (a.name === "manifest.json") - (b.name === "manifest.json"))) {
    const w = await (await folder.getFileHandle(p.name, { create: true })).createWritable();
    await w.write(p);
    await w.close();
  }
}

async function aktualizuj(stan, uchwyt) {
  // pytanie o dostęp i wybór folderu muszą być pierwsze, póki trwa kliknięcie
  const folder = uchwyt || await showDirectoryPicker({ id: "vatra", mode: "readwrite" });
  if ((await folder.requestPermission({ mode: "readwrite" })) !== "granted") throw new Error("Bez zgody na zapis w folderze nie mogę podmienić plików.");
  const powod = zlyFolder(await manifestZ(folder), stan.zainstalowana, stan.nowy);
  if (powod) { await zapomnij(); throw new Error(powod); }
  await zapisz(folder, stan.pliki);
  await zapamietaj(folder);
  await rozszerzenie("przeladuj", {}, 5000);
  sessionStorage.setItem(PO_AKTUALIZACJI, stan.nowy.version);
  // stary most na tej stronie już nie działa: dopiero po odświeżeniu widać prawdziwą wersję
  setTimeout(() => location.reload(), 1500);
}

export async function pokazStan() {
  const $ = (id) => document.getElementById(id);
  const status = (tekst, cls = "") => { $("r-status").textContent = tekst; $("r-status").className = `status ${cls}`; };
  const po = sessionStorage.getItem(PO_AKTUALIZACJI);
  sessionStorage.removeItem(PO_AKTUALIZACJI);
  let stan;
  try { stan = await stanRozszerzenia(); } catch (e) { status(e.message, "error"); return; }
  if (!stan.zainstalowana) { if (po) status("Rozszerzenie się nie zgłasza. Sprawdź w chrome://extensions, czy jest włączone razem z trybem dewelopera, i odśwież stronę.", "error"); return; }
  const nowa = stan.nowy.version;
  if (!starsza(stan.zainstalowana, nowa)) {
    status(po ? `Zaktualizowano do wersji ${stan.zainstalowana}. Odśwież otwarte karty ZiHeR.` : `Masz aktualną wersję ${stan.zainstalowana}.`, "ok");
    return;
  }
  if (!stan.umie || !window.showDirectoryPicker) {
    status(`Masz wersję ${stan.zainstalowana}, a jest już ${nowa}. Pobierz ją i podmień pliki.`);
    $("r-recznie").open = true;
    return;
  }
  let uchwyt = await pamietany();
  if (po) { await zapomnij(); uchwyt = null; }
  status(po ? `Pliki są zapisane, ale przeglądarka nadal używa wersji ${stan.zainstalowana}. Wskaż folder, z którego rozszerzenie jest wczytane.`
    : uchwyt ? `Masz wersję ${stan.zainstalowana}.` : `Masz wersję ${stan.zainstalowana}. Za pierwszym razem wskaż folder z rozszerzeniem.`, po ? "error" : "");
  const b = $("btn-r-aktualizuj");
  b.textContent = `Aktualizuj do ${nowa}`;
  b.hidden = false;
  $("r-pobierz").classList.remove("primary");
  b.addEventListener("click", async () => {
    b.disabled = true;
    try {
      status("Aktualizuję…");
      await aktualizuj(stan, uchwyt);
    } catch (e) {
      uchwyt = await pamietany();
      b.disabled = false;
      if (e.name === "AbortError") status("Nie wybrano folderu.");
      else status(e.message, "error");
    }
  });
}

if (typeof document !== "undefined" && document.getElementById("r-status")) pokazStan();

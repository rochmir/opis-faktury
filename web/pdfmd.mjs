// Tekst z PDF (pozycje pdf.js) jako wiersze i prosty markdown. Bez DOM, działa też w Node.

/** Składa fragmenty w komórki: mała przerwa = spacja, duża = nowa kolumna. */
export function wierszeStrony(strona, przerwa = 12) {
  const wiersze = [];
  for (const i of strona.items.filter((i) => i.str.trim()).sort((a, b) => b.y - a.y || a.x - b.x)) {
    const w = wiersze.at(-1);
    if (w && Math.abs(w.y - i.y) <= 2) w.items.push(i);
    else wiersze.push({ y: i.y, items: [i] });
  }
  for (const w of wiersze) {
    w.items.sort((a, b) => a.x - b.x);
    w.komorki = [];
    let koniec = -Infinity;
    for (const i of w.items) {
      const k = w.komorki.at(-1);
      if (k && i.x - koniec < przerwa) k.str += (i.x - koniec > 1 ? " " : "") + i.str;
      else w.komorki.push({ x: i.x, str: i.str });
      koniec = Math.max(koniec, i.x + i.w);
    }
    for (const k of w.komorki) k.str = czysty(k.str);
  }
  return wiersze;
}

export const czysty = (s) => s.normalize("NFC").replace(/[\u00ad\u200b-\u200d\ufeff]/g, "").replace(/\s+/g, " ").trim();
export const komorkaMd = (s) => czysty(String(s)).replace(/\|/g, "/");

export function pdfMd(strony) {
  return strony.map((s) => wierszeStrony(s).map((w) => w.komorki.length > 1
    ? `| ${w.komorki.map((k) => komorkaMd(k.str)).join(" | ")} |`
    : w.komorki[0].str).join("\n")).join("\n\n");
}

function crc8(tekst) {
  let crc = 0;
  for (const b of new TextEncoder().encode(tekst)) {
    crc ^= b;
    for (let i = 0; i < 8; i++) crc = crc & 0x80 ? ((crc << 1) ^ 0x07) & 0xff : crc << 1;
  }
  return crc.toString(16).toUpperCase().padStart(2, "0");
}

/** Numer KSeF z tekstu faktury (także złamany między wierszami) albo "". */
export function numerKsef(tekst) {
  const wzor = /(?<!\d)\d{10}-\d{8}-[0-9A-F]{12}-[0-9A-F]{2}(?![0-9A-F])/gi;
  for (const t of [tekst, tekst.replace(/[\s|]+/g, "")]) {
    for (const [n] of t.matchAll(wzor)) {
      const numer = n.toUpperCase();
      if (crc8(numer.slice(0, -3)) === numer.slice(-2)) return numer;
    }
  }
  return "";
}

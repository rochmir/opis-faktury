"""Tekst paragonu / faktury → pozycje (nazwa + kwota brutto) i suma z dokumentu.

Czysta logika, bez sieci i OCR-a: wejściem jest tekst (z ``ocr.read_receipt`` albo
``service.pdf_text``), więc musi znosić typowe błędy OCR — przecinek/kropkę w kwotach,
``O`` zamiast ``0``, spacje w liczbach, zgubioną literę PTU.

Dlaczego ``consistent``: parser regułowy kosztuje 0 tokenów, ale na krzywym tekście potrafi
się pomylić. Suma pozycji zgodna z sumą z dokumentu (±0,01) to tani i dość pewny dowód,
że pozycje są dobre; gdy się nie zgadza, wywołujący oddaje tekst do LLM-a.

Kwoty wewnętrznie jako ``Decimal`` (zawsze 2 miejsca), na zewnątrz tekst „12,34”.
"""
from __future__ import annotations

import difflib
import re
import unicodedata
from dataclasses import dataclass, field
from decimal import ROUND_HALF_UP, Decimal, InvalidOperation

TOLERANCE = Decimal("0.01")
_CENT = Decimal("0.01")

# Kwota w tekście dokumentu: dokładnie 2 miejsca po separatorze, opcjonalnie spacje
# jako separator tysięcy ("1 234,50"). Lookbehind chroni przed ucięciem dłuższej liczby.
_AMOUNT = r"(?<![\d.,])-?\d+(?: \d{3})*[.,]\d{2}(?!\d)"
_AMOUNT_RE = re.compile(_AMOUNT)
_PTU = r"[A-G]"

# ---- paragon ---------------------------------------------------------------
_RECEIPT_MARK_RE = re.compile(r"PARAGON\s+FISKAL|\bPTU\b", re.I)
_RECEIPT_START_RE = re.compile(r"PARAGON\s+FISKAL", re.I)
_RECEIPT_END_RE = re.compile(
    r"SPRZEDA[ŻZ]\s+(OPODATKOWANA|ZWOLNIONA)|SUMA\s+PTU|^\s*(SUMA|RAZEM|DO\s+ZAP[ŁL]ATY)\b",
    re.I)
_DISCOUNT_RE = re.compile(r"^\s*(rabat|opust|upust|zni[żz]ka|promocj\w*)\b", re.I)
_NOISE_RE = re.compile(
    r"\b(NIP|ul\.|al\.|tel\.?|kasa|kasjer|kasjerka|godz|data|www|sklep|nr\s*(sys|wydr|dok)|"
    r"paragon|numer|op[łl]ata|reszta|got[óo]wka)\b|\d{2}-\d{3}\b|\d{1,2}[:.-]\d{2}[:.-]\d{2,4}",
    re.I)
_QTY_RE = re.compile(
    r"(?<![\d.,])(\d+(?:[.,]\d+)?)\s*(?:szt\.?|kg|op\.?|opak\.?|l|m)?\s*[x*×X]\s*(\d+[.,]\d{2})(?!\d)")
_TRAIL_ITEM_RE = re.compile(
    rf"^(?P<name>.*?\S)\s+(?P<amt>{_AMOUNT})\s*(?P<ptu>{_PTU})?\s*$")
_LONE_AMOUNT_RE = re.compile(rf"^\s*(?P<amt>{_AMOUNT})\s*(?P<ptu>{_PTU})?\s*$")

# Priorytet: pierwszy wzorzec, który coś znajdzie, wygrywa (SUMA PTU to suma VAT — pomijamy).
_RECEIPT_TOTAL_RES = [
    re.compile(r"SUMA\s*PLN", re.I),
    re.compile(r"^\s*SUMA\b(?!\s*PTU)", re.I),
    re.compile(r"DO\s+ZAP[ŁL]ATY", re.I),
    re.compile(r"^\s*RAZEM\b", re.I),
]

# ---- faktura ---------------------------------------------------------------
_INV_HEADER_RE = re.compile(r"^\s*Lp\b|Nazwa\s+(towaru|us[łl]ugi)", re.I)
_INV_ROW_RE = re.compile(r"^\s*(\d{1,3})[.)]?\s+(\S.*)$")
_INV_END_RE = re.compile(
    r"^\s*(razem|og[óo][łl]em|podsumowanie|do\s+zap[łl]aty|warto[śs][ćc]\s+(razem|brutto|sprzeda[żz]y\s+(razem|brutto))"
    r"|kwota\s+nale[żz]no[śs]ci|w\s+tym|suma|zap[łl]acono|s[łl]ownie)\b", re.I)
_INV_RATE_RE = re.compile(r"(\d{1,2}(?:[.,]\d+)?)\s*%|(?<!\w)(zw|np|oo)\.?(?!\w)", re.I)
_INV_UNIT_TAIL_RE = re.compile(
    r"\s+\d+(?:[.,]\d+)?\s*(?:szt|sztuk|kg|g|l|m|m2|m3|op|opak|kpl|godz|usł|h)\.?\s*$", re.I)
_INV_TOTAL_RES = [
    re.compile(r"nale[żz]no[śs]ci\s+og[óo][łl]em", re.I),
    re.compile(r"(razem|og[óo][łl]em|warto[śs][ćc]|suma)\s+(do\s+zap[łl]aty\s+)?brutto|warto[śs][ćc]\s+brutto", re.I),
    re.compile(r"^\s*(razem|og[óo][łl]em)\b", re.I),
    re.compile(r"do\s+zap[łl]aty(?!\s*:?\s*(s[łl]ownie))", re.I),
]


# ---------------------------------------------------------------------------
# linie, które nigdy nie są pozycjami (podatki, sumy, płatności, nagłówki)
# ---------------------------------------------------------------------------
# Dopasowanie działa na całych słowach znormalizowanej linii (bez polskich znaków, bez
# cyfr i interpunkcji, z poprawką typowych pomyłek OCR 0→o, 5→s, 1→l, 2→z), więc „Sumak”,
# „Vatrushka” czy „Karta podarunkowa” zostają. Słowa dłuższe niż 6 znaków dopasowujemy
# także rozmyślnie (difflib, tylko do kilku słów-kluczy), krótkie — dokładnie.
_OCR_DIGITS = str.maketrans("0512", "oslz")
_SUM_WORDS = {"suma", "razem", "podsuma", "ogolem", "total", "lacznie"}
_SUM_TAIL = {"ptu", "vat", "pln", "zl", "brutto", "netto", "do", "zaplaty", "sprzedazy"}
_TAX_WORDS = {"ptu", "vat", "podatek"}
_TAX_TAIL = {"ptu", "vat", "pln", "zl", "zw", "np", "podatek", "podatku", "kwota", "stawka"}
_CARD_TAIL = {"platnicza", "kredytowa", "debetowa", "kartowa", "visa", "mastercard", "maestro",
              "pln", "zl", "bezgotowkowa", "zblizeniowa"}
_CASH_FIRST = {"reszta", "gotowka", "zaokraglenie", "zaplacono", "wydano"}
_CASH_TAIL = {"pln", "zl", "gotowka", "gotowce", "karta"}
_ID_FIRST = {"kasjer", "kasjerka", "platnosc", "wplata"}
_NR_SECOND = {"sys", "kasy", "wydr", "dok", "transakcji", "paragonu"}
_FUZZY = ["sprzedaz", "opodatkowana", "opodatkowane", "zwolniona", "zwolnione", "zaplaty",
          "platnosc", "gotowka", "fiskalny", "niefiskalny", "zaokraglenie", "kasjerka",
          "podatek", "bezgotowkowa"]


def _norm_text(s: str) -> str:
    s = (s or "").lower().replace("ł", "l")
    return "".join(c for c in unicodedata.normalize("NFKD", s) if not unicodedata.combining(c))


def _junk_tokens(name: str) -> list[str]:
    toks = []
    for w in re.split(r"[^0-9a-z]+", _norm_text(name)):
        if not w or w.isdigit():
            continue
        w = w.translate(_OCR_DIGITS)
        if len(w) > 6:
            m = difflib.get_close_matches(w, _FUZZY, n=1, cutoff=0.88)
            if m and abs(len(m[0]) - len(w)) <= 1:
                w = m[0]
        toks.append(w)
    return toks


def is_junk_line(name: str) -> bool:
    """Czy linia/nazwa to podatek, suma, płatność, reszta albo nagłówek — nigdy nie pozycja."""
    # litery stawki PTU (A–G) nie niosą znaczenia
    core = [w for w in _junk_tokens(name) if not (len(w) == 1 and w in "abcdefg")]
    if not core:
        return False
    first, rest = core[0], core[1:]
    if first in _SUM_WORDS:
        return all(w in _SUM_TAIL for w in rest)
    if first in _TAX_WORDS:
        return all(w in _TAX_TAIL for w in rest)
    if first == "sprzedaz":
        return bool(rest) and rest[0] in {"opodatkowana", "opodatkowane", "zwolniona", "zwolnione"}
    if first == "do":
        return rest[:1] == ["zaplaty"] and all(w in {"zaplaty", "pln", "zl"} for w in rest)
    if first == "nip":
        return len(rest) <= 1
    if first in _ID_FIRST:
        return True
    if first == "forma":
        return rest[:1] in (["platnosci"], ["platnosc"])
    if first == "nr":
        return bool(rest) and rest[0] in _NR_SECOND
    if first == "karta":
        return all(w in _CARD_TAIL for w in rest)
    if first in _CASH_FIRST:
        return all(w in _CASH_TAIL for w in rest)
    if first in {"paragon", "niefiskalny", "fiskalny"}:
        return all(w in {"paragon", "fiskalny", "niefiskalny"} for w in rest)
    return False


@dataclass
class Item:
    name: str
    amount: Decimal
    raw: str      # oryginalne linie źródłowe


@dataclass
class Parsed:
    items: list[Item] = field(default_factory=list)
    total: Decimal | None = None
    consistent: bool = False


# ---------------------------------------------------------------------------
# kwoty
# ---------------------------------------------------------------------------
def _q(d: Decimal) -> Decimal:
    return d.quantize(_CENT, rounding=ROUND_HALF_UP)


def parse_amount(s: str) -> Decimal | None:
    """"12,34" / "12.34" / "1 234,50" / "-1,00" → Decimal (2 miejsca); inaczej ``None``."""
    if s is None:
        return None
    t = str(s).strip().replace("−", "-").replace(" ", " ")
    t = re.sub(r"(?i)\s*(z[łl]|pln)\.?\s*$", "", t).strip()
    if not any(c.isdigit() for c in t):
        return None
    t = t.replace("O", "0").replace("o", "0")
    t = t.replace(" ", "")
    neg = t.startswith("-") or t.endswith("-")
    t = t.strip("-")
    if not re.fullmatch(r"\d+(?:[.,]\d+)*", t):
        return None
    seps = [m.start() for m in re.finditer(r"[.,]", t)]
    if seps:
        last = seps[-1]
        frac = t[last + 1:]
        if len(frac) == 3 and len(seps) == 1 and t[last] in ".,":
            # "1.500" / "1,500" — separator tysięcy (konwencja jak w matheval)
            digits = t.replace(".", "").replace(",", "")
        elif len(frac) <= 2 or len(seps) == 1:
            if len(frac) > 3 and len(seps) == 1:
                return None
            digits = re.sub(r"[.,]", "", t[:last]) + "." + frac
        else:
            digits = re.sub(r"[.,]", "", t)
    else:
        digits = t
    try:
        d = Decimal(digits)
    except InvalidOperation:
        return None
    return _q(-d if neg else d)


def fmt_amount(d: Decimal) -> str:
    """Decimal("1234.5") → "1234,50"."""
    q = _q(Decimal(d))
    if q == 0:
        q = Decimal("0.00")
    return f"{q:.2f}".replace(".", ",")


def _fix_ocr_digits(line: str) -> str:
    """O → 0 wewnątrz tokenów, które wyglądają jak kwota ("3,4O" → "3,40")."""
    def fix(m: re.Match) -> str:
        tok = m.group(0)
        return tok.replace("O", "0") if any(c.isdigit() for c in tok) else tok
    return re.sub(r"[\dO]+[.,][\dO]{2}(?![\dOa-z])", fix, line)


def _amounts(s: str) -> list[Decimal]:
    return [parse_amount(m.group(0)) for m in _AMOUNT_RE.finditer(s)]


def _last_amount(s: str) -> Decimal | None:
    a = _amounts(s)
    return a[-1] if a else None


def _clean_name(name: str) -> str:
    name = re.sub(r"^\s*\d{1,3}[.)]\s+", "", name)       # numer porządkowy "1. "
    name = re.sub(r"\s+", " ", name).strip(" \t-–=*|:;")
    return name


# ---------------------------------------------------------------------------
# paragon
# ---------------------------------------------------------------------------
def _find_receipt_total(lines: list[str]) -> Decimal | None:
    for rx in _RECEIPT_TOTAL_RES:
        for i, ln in enumerate(lines):
            if not rx.search(ln) or re.search(r"\bPTU\b", ln, re.I):
                continue
            amt = _last_amount(ln)
            if amt is None and i + 1 < len(lines):      # kwota w następnej linii
                m = _LONE_AMOUNT_RE.match(lines[i + 1])
                amt = parse_amount(m.group("amt")) if m else None
            if amt is not None:
                return amt
    return None


def _parse_receipt(text: str) -> Parsed:
    lines = [_fix_ocr_digits(ln.strip()) for ln in text.splitlines()]
    lines = [ln for ln in lines if ln and not ln.startswith("<!--")]
    start = next((i + 1 for i, ln in enumerate(lines) if _RECEIPT_START_RE.search(ln)), 0)
    end = next((i for i in range(start, len(lines)) if _RECEIPT_END_RE.search(lines[i])), len(lines))
    total = _find_receipt_total(lines[start:])

    items: list[Item] = []
    pending = ""            # nazwa z poprzedniej linii (bez kwoty)
    pending_raw = ""
    for ln in lines[start:end]:
        if _DISCOUNT_RE.match(ln) or (re.match(r"^\s*-", ln) and _LONE_AMOUNT_RE.match(ln)):
            amt = _last_amount(ln)
            if amt is not None and items:
                last = items[-1]
                last.amount = _q(last.amount - abs(amt))
                last.raw += "\n" + ln
            pending = pending_raw = ""
            continue

        qty = None
        for qty in _QTY_RE.finditer(ln):
            pass
        if qty is not None:
            head = ln[:qty.start()]
            rest = ln[qty.end():]
            value = _last_amount(rest)
            if value is None:       # brak kwoty pozycji — ilość × cena
                q, p = parse_amount(qty.group(1)), parse_amount(qty.group(2))
                if q is None:       # ilość ułamkowa ("0,452") nie mieści się w 2 miejscach
                    q = Decimal(qty.group(1).replace(",", "."))
                value = _q(q * p)
            name = _clean_name(head)
            raw = ln
            if is_junk_line(name):
                pending = pending_raw = ""
                continue
            if pending:
                # "długa nazwa" + "ciąg dalszy 1 x 3,00 3,00A": łączymy tylko gdy ciąg dalszy
                # nie wygląda na osobną nazwę (zaczyna się małą literą / cyfrą)
                if not name:
                    name, raw = _clean_name(pending), pending_raw + "\n" + ln
                elif name[0].islower() or name[0].isdigit():
                    name, raw = _clean_name(pending + " " + name), pending_raw + "\n" + ln
            if name and re.search(r"[^\W\d_]", name):
                items.append(Item(name, value, raw))
            pending = pending_raw = ""
            continue

        m = _TRAIL_ITEM_RE.match(ln)
        if m and re.search(r"[^\W\d_]{2}", m.group("name")) and not _NOISE_RE.search(ln):
            name = _clean_name(m.group("name"))
            raw = ln
            if pending and name and (name[0].islower() or name[0].isdigit()):
                name, raw = _clean_name(pending + " " + name), pending_raw + "\n" + ln
            if is_junk_line(name):
                pending = pending_raw = ""
                continue
            items.append(Item(name, parse_amount(m.group("amt")), raw))
            pending = pending_raw = ""
            continue

        if _AMOUNT_RE.search(ln):       # kwota bez rozpoznanej nazwy — nie zgadujemy
            pending = pending_raw = ""
            continue
        if re.search(r"[^\W\d_]{2}", ln) and not _NOISE_RE.search(ln) and not is_junk_line(ln):
            if pending:
                pending, pending_raw = pending + " " + ln, pending_raw + "\n" + ln
            else:
                pending, pending_raw = ln, ln
        else:
            pending = pending_raw = ""
    return _finish(items, total)


# ---------------------------------------------------------------------------
# faktura
# ---------------------------------------------------------------------------
def _invoice_rows(lines: list[str]) -> tuple[list[str], list[str]]:
    """Zwraca (linie nagłówka tabeli, wiersze tabeli — każdy sklejony z zawinięć)."""
    hdr = next((i for i, ln in enumerate(lines) if _INV_HEADER_RE.search(ln)), -1)
    header: list[str] = []
    rows: list[list[str]] = []
    expected = None
    for ln in lines[hdr + 1 if hdr >= 0 else 0:]:
        if rows and _INV_END_RE.match(ln):
            break
        m = _INV_ROW_RE.match(ln)
        if m and (expected is None and not rows or int(m.group(1)) == expected):
            if expected is None and hdr < 0 and int(m.group(1)) != 1:
                continue
            rows.append([ln])
            expected = int(m.group(1)) + 1
        elif rows:
            rows[-1].append(ln)
        elif hdr >= 0:
            header.append(ln)
    return header, [" ".join(r) for r in rows]


def _split_row(row: str):
    """Wiersz → (nazwa, kwoty przed stawką, stawka %, kwoty po stawce, wszystkie kwoty)."""
    body = _INV_ROW_RE.match(row).group(2)
    if "|" in body:                         # kolumny rozdzielone kreską: [kod |] nazwa | ...
        cells = [c.strip() for c in body.split("|")]
        if len(cells) > 1 and " " not in cells[0]:
            cells = cells[1:]                # pierwsza komórka to kod/indeks, nie nazwa
        body = " ".join(c for c in cells if c)
    first = _AMOUNT_RE.search(body)
    name = body[:first.start()] if first else body
    name = _INV_UNIT_TAIL_RE.sub("", name)
    tail = body[len(name):]
    rate = None
    for rate in _INV_RATE_RE.finditer(tail):
        break
    if rate is not None:
        before, after = _amounts(tail[:rate.start()]), _amounts(tail[rate.end():])
        pct = rate.group(1)
        pct = Decimal(pct.replace(",", ".")) if pct else Decimal(0)
    else:
        before, after, pct = _amounts(tail), [], None
    return _clean_name(name), before, pct, after, before + after


def _row_values(rows, header_text: str):
    """Generuje kandydackie zestawy kwot wierszy (strategie wyboru kolumny brutto)."""
    split = [_split_row(r) for r in rows]
    s_before = [s[1][-1] if s[1] else None for s in split]
    s_last = [s[4][-1] if s[4] else None for s in split]
    s_after = [s[3][0] if s[3] else (s[1][-1] if s[1] else None) for s in split]
    s_calc = [_q(s[1][-1] * (1 + s[2] / 100)) if s[1] and s[2] is not None else None for s in split]
    both = "netto" in header_text and "brutto" in header_text
    order = [s_last, s_calc, s_before, s_after] if both else [s_after, s_before, s_last, s_calc]
    return split, order


def _parse_invoice(text: str) -> Parsed:
    lines = [ln.strip() for ln in text.splitlines()]
    lines = [ln for ln in lines if ln and not ln.startswith("<!--")]
    header, rows = _invoice_rows(lines)
    rows = [r for r in rows if _AMOUNT_RE.search(r)]
    # sumy: kandydaci w kolejności priorytetu; zgodny z sumą pozycji wygrywa
    totals: list[Decimal] = []
    for rx in _INV_TOTAL_RES:
        for i, ln in enumerate(lines):
            if rx.search(ln) and not re.search(r"netto|\bvat\b", ln, re.I) or \
                    rx.search(ln) and "brutto" in ln.lower():       # „Razem netto” to nie suma brutto
                amt = _last_amount(ln)
                if amt is None and i + 1 < len(lines):
                    m = _LONE_AMOUNT_RE.match(lines[i + 1])
                    amt = parse_amount(m.group("amt")) if m else None
                if amt is not None and amt not in totals:
                    totals.append(amt)
    if not rows:
        return Parsed([], totals[0] if totals else None, False)

    split, order = _row_values(rows, " ".join(header).lower())
    best = None
    for vals in order:
        if any(v is None for v in vals):
            continue
        if best is None:
            best = vals
        if sum(vals, Decimal(0)) in totals:
            best = vals
            break
    if best is None:
        return Parsed([], totals[0] if totals else None, False)
    items = [Item(s[0], v, r) for s, v, r in zip(split, best, rows) if s[0]]
    total = next((t for t in totals if abs(sum((i.amount for i in items), Decimal(0)) - t) <= TOLERANCE),
                 totals[0] if totals else None)
    return _finish(items, total)


# ---------------------------------------------------------------------------
def _finish(items: list[Item], total: Decimal | None) -> Parsed:
    consistent = bool(items) and total is not None and \
        abs(sum((i.amount for i in items), Decimal(0)) - total) <= TOLERANCE
    return Parsed(items, total, consistent)


def parse(text: str, kind: str = "auto") -> Parsed:
    """Pozycje + suma z dokumentu. ``kind``: "receipt" | "invoice" | "auto"."""
    text = text or ""
    if kind == "receipt":
        return _parse_receipt(text)
    if kind == "invoice":
        return _parse_invoice(text)
    first, second = (_parse_receipt, _parse_invoice) if _RECEIPT_MARK_RE.search(text) \
        else (_parse_invoice, _parse_receipt)
    res = first(text)
    if res.items:
        return res
    alt = second(text)          # rozpoznanie rodzaju zawiodło — próbujemy drugiego parsera
    return alt if alt.items else res

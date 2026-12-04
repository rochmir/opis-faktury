"""Nabywcy — firmy/jednostki, na które mają być wystawione faktury i paragony.

Lista wspólna dla wszystkich (edytuje ją tylko admin) w ``DATA_DIR/nabywcy.json``::

    {"buyers": [{"id": "a1b2c3d4", "name": "...", "city": "...", "postal_code": "00-001",
                 "street": "ul. Przykładowa 1/2", "nip": "1234563218"}]}

Użytkownik wybiera swojego nabywcę w ustawieniach (``buyer_id``), a aplikacja sprawdza, czy
dokument (faktura PDF, paragon) zawiera jego dane. To tylko ostrzeżenie dla człowieka — nigdy
nie blokuje generowania, a treść dokumentu nie jest nigdzie zapisywana ani logowana.
"""
from __future__ import annotations

import json
import os
import re
import secrets
import threading
import unicodedata
from typing import Any

from rapidfuzz import fuzz

from .core.paths import data_dir
from .service import UserError

FILENAME = "nabywcy.json"
MAX_BUYERS = 200
FIELDS = ("name", "city", "postal_code", "street", "nip")
MAX_LEN = {"name": 200, "city": 100, "postal_code": 6, "street": 150, "nip": 20}
LABELS = {"name": "nazwa", "city": "miasto", "postal_code": "kod pocztowy",
          "street": "ulica i numer", "nip": "NIP"}

MIN_TEXT_CHARS = 20        # krócej = skan bez warstwy tekstu → "unknown"
STREET_MIN_SCORE = 90      # nazwa ulicy (partial_ratio okna słów)
NAME_MIN_SCORE = 75        # nazwa nabywcy: ma być „podobna”, nie identyczna

_lock = threading.RLock()


# --- walidacja ----------------------------------------------------------------
def normalize_nip(value: str) -> str:
    """Same cyfry NIP bez separatorów i prefiksu „PL” (bez sprawdzania sumy)."""
    text = re.sub(r"[\s\-.]", "", value or "").upper()
    if text.startswith("PL"):
        text = text[2:]
    return text


def nip_valid(nip: str) -> bool:
    if not re.fullmatch(r"\d{10}", nip):
        return False
    weights = (6, 5, 7, 2, 3, 4, 5, 6, 7)
    total = sum(int(d) * w for d, w in zip(nip, weights))
    return total % 11 == int(nip[9])


def _clean(data: dict[str, Any]) -> dict[str, str]:
    out: dict[str, str] = {}
    for key in FIELDS:
        value = " ".join(str(data.get(key) or "").split())
        if not value:
            raise UserError(f"Pole „{LABELS[key]}” jest wymagane.")
        if len(value) > MAX_LEN[key]:
            raise UserError(f"Pole „{LABELS[key]}” jest za długie (maks. {MAX_LEN[key]} znaków).")
        out[key] = value
    out["nip"] = normalize_nip(out["nip"])
    if not nip_valid(out["nip"]):
        raise UserError("Niepoprawny NIP: musi mieć 10 cyfr i poprawną sumę kontrolną.")
    if not re.fullmatch(r"\d{2}-\d{3}", out["postal_code"]):
        raise UserError("Kod pocztowy musi mieć postać 00-000.")
    if not re.search(r"\d", out["street"]):
        raise UserError("Podaj ulicę razem z numerem domu, np. „ul. Przykładowa 1/2”.")
    return out


# --- plik ---------------------------------------------------------------------
def _path():
    return data_dir() / FILENAME


def _load() -> list[dict[str, str]]:
    try:
        with open(_path(), "r", encoding="utf-8") as fh:
            items = json.load(fh).get("buyers", [])
        return [b for b in items if isinstance(b, dict) and b.get("id")]
    except (OSError, ValueError, AttributeError):
        return []


def _save(items: list[dict[str, str]]) -> None:
    """Zapis atomowy (plik tymczasowy + ``os.replace``), jak ``users.json``."""
    path = _path()
    tmp = f"{path}.tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump({"buyers": items}, fh, indent=2, ensure_ascii=False)
    os.replace(tmp, path)


def list_buyers() -> list[dict[str, str]]:
    with _lock:
        return _load()


def get(buyer_id: str) -> dict[str, str] | None:
    if not buyer_id:
        return None
    with _lock:
        return next((b for b in _load() if b["id"] == buyer_id), None)


def _check_unique_nip(items: list[dict[str, str]], clean: dict[str, str], own_id: str = "") -> None:
    if any(b["nip"] == clean["nip"] and b["id"] != own_id for b in items):
        raise UserError("Nabywca z takim NIP już istnieje.")


def add(data: dict[str, Any]) -> dict[str, str]:
    clean = _clean(data)
    with _lock:
        items = _load()
        if len(items) >= MAX_BUYERS:
            raise UserError(f"Za dużo nabywców (maks. {MAX_BUYERS}).")
        _check_unique_nip(items, clean)
        buyer = {"id": secrets.token_hex(4), **clean}
        _save(items + [buyer])
        return buyer


def update(buyer_id: str, data: dict[str, Any]) -> dict[str, str] | None:
    """Zwraca zaktualizowanego nabywcę albo ``None``, gdy nie ma takiego id."""
    clean = _clean(data)
    with _lock:
        items = _load()
        for i, b in enumerate(items):
            if b["id"] == buyer_id:
                _check_unique_nip(items, clean, buyer_id)
                items[i] = {"id": buyer_id, **clean}
                _save(items)
                return items[i]
    return None


def remove(buyer_id: str) -> bool:
    with _lock:
        items = _load()
        kept = [b for b in items if b["id"] != buyer_id]
        if len(kept) == len(items):
            return False
        _save(kept)
        return True


# --- sprawdzanie dokumentu ----------------------------------------------------
def normalize_text(text: str) -> str:
    """Casefold, bez polskich znaków i akcentów, zwinięte białe znaki."""
    text = (text or "").replace("ł", "l").replace("Ł", "L")
    text = unicodedata.normalize("NFKD", text)
    text = "".join(c for c in text if not unicodedata.combining(c))
    return " ".join(text.casefold().split())


_DIGITISH = "0-9OoIl|"
# Dziesięć cyfropodobnych znaków, między nimi myślnik/spacja (formaty 123-456-78-90 i 123-45-67-890).
_NIP_RE = re.compile(rf"(?<![\w|])(?=((?:PL\s?)?[{_DIGITISH}](?:[ \t -]?[{_DIGITISH}]){{9}})(?![\w|]))",
                     re.IGNORECASE)
_OCR_FIX = str.maketrans({"O": "0", "o": "0", "I": "1", "l": "1", "|": "1"})


def find_nips(text: str) -> set[str]:
    """Wszystkie 10-cyfrowe ciągi w tekście (z poprawką OCR O→0, I/l→1)."""
    found: set[str] = set()
    for m in _NIP_RE.finditer(text or ""):
        raw = m.group(1)
        if raw[:2].upper() == "PL" and not raw[:2].isdigit():
            raw = raw[2:].lstrip()
        digits = re.sub(r"[ \t -]", "", raw).translate(_OCR_FIX)
        # Same „cyfropodobne” litery (np. „Illlllllll”) to nie numer.
        if len(digits) == 10 and sum(c.isdigit() for c in re.sub(r"[ \t -]", "", raw)) >= 5:
            found.add(digits)
    return found


_STREET_PREFIX = re.compile(r"^(ulica|ul|aleja|aleje|al|plac|pl|osiedle|os)\b\.?\s*")
_TOKEN = re.compile(r"[a-z0-9]+(?:/[a-z0-9]+)*")


def _tokens(norm: str) -> list[str]:
    return _TOKEN.findall(re.sub(r"\s*/\s*", "/", norm))


def _split_street(street: str) -> tuple[list[str], list[str]]:
    """„ul. Felczaka 17/U1” → ([„felczaka”], [„17/u1”]); numer = od pierwszego tokenu z cyfrą."""
    norm = _STREET_PREFIX.sub("", normalize_text(street))
    toks = _tokens(norm)
    for i, t in enumerate(toks):
        if i > 0 and any(c.isdigit() for c in t):
            return toks[:i], toks[i:]
    return toks, []


def _street_ok(buyer_street: str, doc_tokens: list[str]) -> bool:
    name, number = _split_street(buyer_street)
    if not name or not number:
        return False
    n, wanted = len(name), " ".join(name)
    for i in range(len(doc_tokens) - n - len(number) + 1):
        window = doc_tokens[i:i + n]
        if fuzz.partial_ratio(" ".join(window), wanted) >= STREET_MIN_SCORE and \
                doc_tokens[i + n:i + n + len(number)] == number:
            return True
    return False


def _word_in(word: str, norm: str) -> bool:
    return re.search(rf"(?<![a-z0-9]){re.escape(word)}(?![a-z0-9])", norm) is not None


def _postal_ok(code: str, norm: str) -> bool:
    return re.search(rf"(?<!\d){re.escape(code)}(?!\d)", norm) is not None


def _name_score(buyer_name: str, norm: str) -> float:
    """Podobieństwo nazwy do tekstu: max z kilku miar + pokrycie słów (z rozwinięciem skrótów)."""
    name = normalize_text(buyer_name)
    scores = [fuzz.partial_ratio(name, norm), fuzz.token_set_ratio(name, norm),
              fuzz.partial_token_sort_ratio(name, norm)]
    words = [w for w in _TOKEN.findall(name) if len(w) >= 3]
    if words:
        doc = set(_TOKEN.findall(norm))
        covered = [w in doc or any(fuzz.ratio(w, d) >= 88 for d in doc if abs(len(d) - len(w)) <= 2)
                   for w in words]
        # Skrót z inicjałów kolejnych słów (np. „ZHR” = Związek Harcerstwa Rzeczypospolitej).
        for i in range(len(words)):
            for j in range(i + 2, len(words) + 1):
                if "".join(w[0] for w in words[i:j]) in doc:
                    covered[i:j] = [True] * (j - i)
        scores.append(100.0 * sum(covered) / len(words))
    return max(scores)


def _result(buyer: dict, status: str, checks: list[dict], message: str) -> dict:
    return {"status": status, "buyer": {"id": buyer["id"], "name": buyer["name"]},
            "checks": checks, "message": message}


def unknown(buyer: dict) -> dict:
    return _result(buyer, "unknown", [], "Nie da się sprawdzić danych nabywcy (dokument bez tekstu).")


def check(buyer: dict, text: str, kind: str) -> dict:
    """Czy tekst dokumentu zawiera dane nabywcy. ``kind``: ``"invoice"`` albo ``"receipt"``.

    Paragon: tylko NIP (reszta danych na paragonach rzadko jest czytelna). Faktura: NIP, kod
    pocztowy, miasto, ulica z numerem (dokładnie) i nazwa (luźno). NIP sprzedawcy w dokumencie
    jest normalny — liczy się tylko to, czy wśród znalezionych jest NIP nabywcy.
    """
    if len("".join((text or "").split())) < MIN_TEXT_CHARS:
        return unknown(buyer)
    norm = normalize_text(text)
    checks = [{"field": "nip", "ok": buyer["nip"] in find_nips(text)}]
    if kind == "receipt":
        if checks[0]["ok"]:
            return _result(buyer, "ok", checks, "Dane nabywcy zgodne.")
        return _result(buyer, "mismatch", checks,
                       f"Na paragonie nie ma NIP nabywcy ({buyer['nip']}).")
    checks += [
        {"field": "postal_code", "ok": _postal_ok(buyer["postal_code"], norm)},
        {"field": "city", "ok": _word_in(normalize_text(buyer["city"]), norm)},
        {"field": "street", "ok": _street_ok(buyer["street"], _tokens(norm))},
        {"field": "name", "ok": _name_score(buyer["name"], norm) >= NAME_MIN_SCORE},
    ]
    bad = [LABELS[c["field"]] for c in checks if not c["ok"]]
    if not bad:
        return _result(buyer, "ok", checks, "Dane nabywcy zgodne.")
    return _result(buyer, "mismatch", checks,
                   "Na fakturze brakuje danych nabywcy: " + ", ".join(bad) + ".")


def check_for_user(buyer_id: str, text: str | None, kind: str) -> dict:
    """Wynik dla nabywcy z ustawień użytkownika; ``{"status": "none"}``, gdy żadnego nie wybrał
    (albo admin go usunął). ``text=None`` = dokument bez warstwy tekstu → ``unknown``."""
    buyer = get(buyer_id)
    if buyer is None:
        return {"status": "none"}
    return unknown(buyer) if text is None else check(buyer, text, kind)

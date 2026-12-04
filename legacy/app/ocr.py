"""Zdjęcia paragonu → tekst (Tesseract) + numer paragonu.

Obraz do OCR to ten sam „skan”, który trafia na stronę A4: ``receipt.prepare`` prostuje
i wyrównuje oświetlenie, ``receipt.binarize`` daje czystą czerń i biel w rozmiarze
naturalnym (300 DPI — przy takiej rozdzielczości Tesseract czyta druk termiczny najlepiej).
Tesseract działa z ``pol+eng``: paragon jest w 99% po polsku, angielski to awaryjne
rozpoznanie obcych nazw.

Paragon to jedna wąska kolumna tekstu, więc ``--psm 4`` (jedna kolumna tekstu o zmiennej
wielkości): nie dzieli wąskiego paragonu na „bloki” jak ``--psm 3`` i nie zakłada jednakowej
wielkości znaków jak ``--psm 6`` (nagłówek sklepu bywa dużo większy niż pozycje).

Długi paragon bywa sfotografowany w kilku zdjęciach, które na siebie zachodzą — duplikat
końcówki jednego zdjęcia i początku następnego usuwamy po porównaniu linii (rapidfuzz).

Wszystko w pamięci, nic na dysk. Wynik ma ten sam format co tekst faktury (znaczniki
``<!-- zdjęcie N -->`` jak ``<!-- strona N -->`` w ``collect``), więc dalej idzie tą samą
ścieżką co PDF.
"""
from __future__ import annotations

import os
import re
import shutil
import threading
from dataclasses import dataclass, field

import numpy as np
import pytesseract
from PIL import Image
from rapidfuzz import fuzz

from . import receipt
from .service import UserError

LANG = "pol+eng"
PSM = 4                    # jedna kolumna tekstu o zmiennej wielkości (patrz docstring modułu)
TIMEOUT_S = 120            # jedno zdjęcie; zawieszony tesseract nie może blokować slotu
PAD_PX = 30                # biała ramka — Tesseract gubi znaki przyklejone do krawędzi obrazu
MIN_CONF = 0.0             # słowa z conf < 0 (-1 = brak) pomijamy, resztę zostawiamy

# Zdjęcia zachodzą na siebie: tyle ostatnich/pierwszych linii porównujemy.
OVERLAP_MAX_LINES = 25
OVERLAP_RATIO = 90         # podobieństwo linii (0..100) uznawane za „ta sama linia”
OVERLAP_MIN_CHARS = 12     # pojedyncza zgodna linia liczy się jako nakładka tylko gdy jest długa

# Numer paragonu: górne ~40% pierwszego zdjęcia, prawa połowa, pod blokiem wystawcy.
TOP_FRACTION = 0.40
RIGHT_FROM = 0.5
LABEL_RE = re.compile(r"^(nr|numer|no|n°|paragon|wydr\.?|wydruku|dok\.?|dokumentu)\.?:?$", re.IGNORECASE)
LABEL_GLUED_RE = re.compile(r"^(?:nr|no|n°)\.?:?(?=\d)", re.IGNORECASE)
NIP_WORD_RE = re.compile(r"^nip\b|^nip:?$", re.IGNORECASE)
DATE_RE = re.compile(r"^\d{1,4}[-./]\d{1,2}[-./]\d{1,4}$")
TIME_RE = re.compile(r"^\d{1,2}:\d{2}(:\d{2})?$")
POSTAL_RE = re.compile(r"^\d{2}-\d{3}$")
AMOUNT_RE = re.compile(r"^-?\d+[.,]\d{2}$")
NIP_RE = re.compile(r"^\d{3}-?\d{3}-?\d{2}-?\d{2}$|^\d{3}-?\d{2}-?\d{2}-?\d{3}$|^\d{10}$")
CANDIDATE_RE = re.compile(r"^[A-Za-z]{0,3}[0-9OoIl/\-]*\d[0-9/\-]*$")
MAX_NUMBER_LEN = 14

# Pewność kandydata na numer: bazowa + premie. Etykieta to najmocniejszy sygnał.
CONF_BASE = 0.30
CONF_LABEL = 0.40
CONF_HASH = 0.30
CONF_AFTER_NIP = 0.10
CONF_RIGHT = 0.10
CONF_LONG = 0.05           # ≥ 4 cyfry (krótkie ciągi to częściej ilość lub kod)

# Przetwarzanie jest ciężkie dla CPU — maks. 2 OCR naraz (jak w receipt.py).
_slots = threading.BoundedSemaphore(2)
# Wątki OpenMP Tesseracta: przy 2 równoległych OCR i tak zajmujemy 2 rdzenie.
os.environ.setdefault("OMP_THREAD_LIMIT", "1")


@dataclass
class Word:
    text: str
    left: int
    top: int
    width: int
    height: int
    conf: float
    line: int          # numer linii (0..) w kolejności czytania


@dataclass
class PhotoText:
    text: str
    words: list[Word]
    width: int
    height: int


@dataclass
class OcrResult:
    text: str                 # wszystkie zdjęcia, w kolejności, sklejone (bez znaczników)
    markdown: str             # "<!-- zdjęcie 1 -->\n...\n\n<!-- zdjęcie 2 -->\n..."
    receipt_number: str = ""  # "" gdy nie znaleziono
    number_confidence: float = 0.0
    photos: list[PhotoText] = field(default_factory=list)


def available() -> bool:
    """Czy w systemie jest binarka tesseract."""
    return shutil.which("tesseract") is not None


# --- OCR jednego zdjęcia ---------------------------------------------------------------
def _image(photo: receipt.Photo) -> np.ndarray:
    """Zdjęcie → uint8 (tusz = 0, papier = 255) z białą ramką."""
    ink = receipt.binarize(receipt.prepare(photo))
    img = np.where(ink, 0, 255).astype(np.uint8)
    return np.pad(img, PAD_PX, constant_values=255)


def _group_lines(data: dict) -> list[list[Word]]:
    """Wynik ``image_to_data`` → linie słów (od góry do dołu, w linii od lewej)."""
    groups: dict[tuple, list[Word]] = {}
    for i, raw in enumerate(data["text"]):
        text = (raw or "").strip()
        conf = float(data["conf"][i])
        if not text or conf < MIN_CONF:
            continue
        key = (data["block_num"][i], data["par_num"][i], data["line_num"][i])
        groups.setdefault(key, []).append(Word(
            text, int(data["left"][i]) - PAD_PX, int(data["top"][i]) - PAD_PX,
            int(data["width"][i]), int(data["height"][i]), conf, 0))
    lines = [sorted(ws, key=lambda w: w.left) for ws in groups.values()]
    # Kolejność czytania: po środku pionowym linii (bloki Tesseracta bywają poprzestawiane).
    lines.sort(key=lambda ws: sum(w.top + w.height / 2 for w in ws) / len(ws))
    return lines


def read_photo(photo: receipt.Photo) -> PhotoText:
    """Jedno zdjęcie paragonu → tekst i słowa z pozycjami (współrzędne w px skanu, 300 DPI)."""
    if not available():
        raise UserError("Odczyt paragonu ze zdjęcia jest chwilowo niedostępny (brak Tesseracta).")
    with _slots:
        img = _image(photo)
        try:
            data = pytesseract.image_to_data(
                Image.fromarray(img), lang=LANG, config=f"--psm {PSM}",
                output_type=pytesseract.Output.DICT, timeout=TIMEOUT_S)
        except (pytesseract.TesseractError, pytesseract.TesseractNotFoundError, RuntimeError, OSError) as exc:
            raise UserError("Nie udało się odczytać tekstu ze zdjęcia paragonu. "
                            "Spróbuj zrobić ostrzejsze zdjęcie.") from exc
    height, width = img.shape[0] - 2 * PAD_PX, img.shape[1] - 2 * PAD_PX
    lines = _group_lines(data)
    words: list[Word] = []
    for n, ws in enumerate(lines):
        for w in ws:
            w.line = n
        words.extend(ws)
    text = "\n".join(" ".join(w.text for w in ws) for ws in lines)
    return PhotoText(text, words, width, height)


# --- sklejanie zdjęć -------------------------------------------------------------------
def _norm(line: str) -> str:
    return re.sub(r"[^0-9a-ząćęłńóśźż]+", "", line.casefold())


def _overlap(prev: list[str], nxt: list[str]) -> int:
    """Ile początkowych linii ``nxt`` powtarza końcówkę ``prev`` (0 = brak nakładki)."""
    a = [_norm(x) for x in prev]
    b = [_norm(x) for x in nxt]
    for k in range(min(OVERLAP_MAX_LINES, len(a), len(b)), 0, -1):
        if all(fuzz.ratio(x, y) >= OVERLAP_RATIO for x, y in zip(a[-k:], b[:k])):
            if k >= 2 or len(b[0]) >= OVERLAP_MIN_CHARS:
                return k
    return 0


def merge_photos(texts: list[str]) -> list[str]:
    """Teksty kolejnych zdjęć bez zduplikowanych linii na zakładce (zdjęcie i+1 jest przycinane)."""
    out: list[str] = []
    prev: list[str] = []
    for text in texts:
        lines = text.splitlines()
        lines = lines[_overlap(prev, lines):] if prev else lines
        out.append("\n".join(lines))
        prev = lines or prev
    return out


def read_receipt(photos: list[receipt.Photo]) -> OcrResult:
    """Zdjęcia paragonu (kolejno od góry) → tekst, markdown i numer paragonu."""
    if not photos:
        raise UserError("Brak zdjęć paragonu.")
    if len(photos) > receipt.MAX_PHOTOS:
        raise UserError(f"Za dużo zdjęć paragonu (maks. {receipt.MAX_PHOTOS}).")
    pages = [read_photo(p) for p in photos]
    texts = merge_photos([p.text for p in pages])
    number, conf = find_receipt_number(pages[0])
    markdown = "\n\n".join(f"<!-- zdjęcie {i} -->\n{t}" for i, t in enumerate(texts, 1))
    return OcrResult("\n".join(t for t in texts if t), markdown, number, conf, pages)


# --- numer paragonu --------------------------------------------------------------------
def _clean_token(text: str) -> tuple[str, bool, bool]:
    """Token → (kandydat, było „#”, etykieta przyklejona, np. „nr:1234”)."""
    token = text.strip(".,;:()[]")
    hashed = token.startswith("#")
    token = token.lstrip("#")
    glued = False
    m = LABEL_GLUED_RE.match(token)
    if m:
        token, glued = token[m.end():], True
    return token.strip(".,;:"), hashed, glued


def _rejected(token: str) -> bool:
    """Data, godzina, NIP, kod pocztowy, kwota — to nie numer paragonu."""
    return bool(DATE_RE.match(token) or TIME_RE.match(token) or POSTAL_RE.match(token)
                or AMOUNT_RE.match(token) or NIP_RE.match(token.replace(" ", "")))


def _digits_fix(token: str) -> str:
    """Typowe pomyłki OCR w ciągu cyfr: O→0, I/l→1 (tylko gdy token zaczyna się od cyfry/jest cyfrowy)."""
    return token.translate(str.maketrans("OoIl", "0011"))


def find_receipt_number(page: PhotoText) -> tuple[str, float]:
    """Numer paragonu z pierwszego zdjęcia: (numer, pewność 0..1) albo ("", 0.0).

    Szukamy w górnych ~40% zdjęcia, w prawej połowie (numer jest zwykle po prawej, pod
    blokiem wystawcy), odrzucając daty, godziny, NIP-y, kody pocztowe i kwoty. Etykieta
    („nr paragonu”, „nr wydr.”, „#”) podnosi pewność, a także pozwala na lewą połowę.
    """
    if not page.words or page.height <= 0 or page.width <= 0:
        return "", 0.0
    lines: dict[int, list[Word]] = {}
    for w in page.words:
        lines.setdefault(w.line, []).append(w)
    nip_line = next((n for n, ws in sorted(lines.items())
                     if any(NIP_WORD_RE.match(w.text) for w in ws)), None)
    best: tuple[float, str] = (0.0, "")
    for n, ws in sorted(lines.items()):
        ws = sorted(ws, key=lambda w: w.left)
        if sum(w.top + w.height / 2 for w in ws) / len(ws) > TOP_FRACTION * page.height:
            continue
        after_nip = nip_line is not None and n >= nip_line
        # Wystawca (przed linią z NIP) odpada; bez NIP-u szukamy w całej górze.
        if nip_line is not None and n < nip_line:
            continue
        nip_seen = False
        for i, w in enumerate(ws):
            if n == nip_line and NIP_WORD_RE.match(w.text):
                nip_seen = True
            token, hashed, glued = _clean_token(w.text)
            prev = ws[i - 1].text if i else ""
            labelled = hashed or glued or bool(i and LABEL_RE.match(prev))
            if n == nip_line and not labelled:
                # W linii z NIP-em bierzemy tylko tokeny z etykietą (reszta to sam NIP).
                continue
            if not token or len(token) > MAX_NUMBER_LEN or _rejected(token):
                continue
            if not CANDIDATE_RE.match(token) or not any(c in "0123456789" for c in token):
                continue
            digits = sum(c.isdigit() for c in token)
            if digits < (1 if labelled else 2) or digits < len(token) / 2:
                continue
            right = (w.left + w.width / 2) >= RIGHT_FROM * page.width
            if not right and not labelled:
                continue
            score = CONF_BASE
            score += CONF_LABEL if (glued or (i and LABEL_RE.match(prev))) else 0.0
            score += CONF_HASH if hashed else 0.0
            score += CONF_AFTER_NIP if after_nip and not nip_seen else 0.0
            score += CONF_RIGHT if right else 0.0
            score += CONF_LONG if digits >= 4 else 0.0
            score = min(score, 1.0)
            if score > best[0]:
                best = (score, _digits_fix(token) if digits >= len(token) - 1 else token)
    return best[1], round(best[0], 2) if best[1] else 0.0

"""Zdjęcia paragonu → jedna strona A4 wyglądająca jak skan z biurowego skanera.

Dla każdego zdjęcia użytkownik zaznacza w przeglądarce 4 narożniki paragonu
(współrzędne 0..1 względem obrazu już obróconego wg EXIF — tak, jak go rysuje
przeglądarka). Serwer prostuje perspektywę, wyrównuje oświetlenie (dzielenie
przez oszacowane tło), binaryzuje do czystej bieli i czerni i układa wszystkie
zdjęcia obok siebie (od lewej, w kolejności wgrania) na jednej stronie A4.

Wszystko dzieje się w pamięci — zdjęcia nie są nigdzie zapisywane.
"""
from __future__ import annotations

import io
import math
import threading
from dataclasses import dataclass

import cv2
import numpy as np
from PIL import Image, ImageOps, UnidentifiedImageError
from pypdf import PdfReader, PdfWriter
from pypdf.generic import RectangleObject

from .service import UserError

MAX_PHOTOS = 10
MAX_PHOTO_BYTES = 25 * 1024 * 1024
MAX_TOTAL_BYTES = 80 * 1024 * 1024       # razem — bufor uploadu w kontenerze to tmpfs 256 MB
MAX_PHOTO_PIXELS = 60_000_000            # ochrona przed „bombą dekompresyjną”
MAX_WARP_SIDE = 4000                     # dłuższy bok wyprostowanego zdjęcia (pamięć)
MIN_WARP_SIDE = 40
MAX_SCALE = 20                           # górny bezpiecznik ręcznej skali (granicą jest i tak strona)
FORMATS = ("JPEG", "PNG", "WEBP")

# Strona: A4 pionowo, 300 DPI.
DPI = 300
PAGE_PT = (595.28, 841.89)
PAGE_PX = (2480, 3508)
MARGIN_PX = round(10 / 25.4 * DPI)       # 10 mm = 118 px
GAP_PX = round(5 / 25.4 * DPI)           # 5 mm = 59 px między zdjęciami

# Obróbka „skanu” — parametry w mm, bo binaryzujemy zawsze w skali strony (300 DPI).
PX_PER_MM = DPI / 25.4
BG_WORK_SIDE = 800        # tło liczymy na zmniejszonej kopii (krótszy bok w px)
BG_KERNEL = 31            # zamknięcie morfologiczne na tej kopii: większe niż znak tekstu
HOLE_RATIO = 0.4          # tło ciemniejsze niż 40% okolicy = duża plama tuszu (logo, QR), nie cień
TABLE_RATIO = 0.25        # zdjęcie ciemniejsze niż 25% papieru, połączone z krawędzią kadru…
TABLE_SIDE = 0.25         # …i ciągnące się wzdłuż co najmniej 25% boku = stół, nie paragon
TABLE_OPEN = 9            # (px zmniejszonej kopii) szersze niż kreska tekstu
MIN_INK_GAP = 0.07        # tusz = co najmniej 7% ciemniej niż papier…
MAX_INK_GAP = 0.20        # …i najwyżej 20% (przy mocno zaszumionym zdjęciu)
NOISE_SIGMAS = 4          # próg poniżej papieru o tyle odchyleń szumu
WINDOW_MM = 3.0           # okno lokalnej średniej (próg adaptacyjny jak w „textcleaner”)
LOCAL_OFFSET = 0.04       # tusz = co najmniej 4% ciemniej niż średnia w oknie
STRONG = 2.0              # plama zostaje, gdy gdzieś ma 2× większy kontrast lokalny…
STRONG_GAP = 1.6          # …i jest wyraźnie ponad szumem (1,6× próg) albo ma rozmiar znaku
LETTER_MM2 = 0.1          # rozmiar znaku: przecinek ma ok. 0,1 mm²
NEAR_MM = 0.6             # słaba plama bliżej tekstu niż tyle (przecinek) też zostaje
STROKE_MM = 0.5           # promień szukania rdzenia kreski
STROKE_FRAC = 0.62        # granica kreski: 62% drogi od rdzenia do tła — litery nie „puchną”
SOLID = 0.45              # wnętrze logo/QR ciemniejsze niż 45% papieru zostaje pełne
SPECK_AREA_MM2 = 0.06     # mniejsze czarne kropki (szum) są usuwane
EDGE_BLOB = 0.15          # plama przy krawędzi dłuższa niż 15% boku = brzeg/stół, nie tekst
EDGE_BAND = 0.10          # długa cienka linia w pasie 10% przy krawędzi = brzeg kartki
PREVIEW_SIDE = 1600       # podgląd PNG: dłuższy bok najwyżej tyle px

# Przetwarzanie jest ciężkie dla CPU i RAM — maks. 2 naraz (jak kompilacja LaTeX-a).
_slots = threading.BoundedSemaphore(2)


@dataclass
class Photo:
    """Zdjęcie z przeglądarki: bajty pliku + 4 narożniki (x, y) w zakresie 0..1.

    ``scale`` (opcjonalna, 0 < s ≤ ``MAX_SCALE``) — krotność naturalnego rozmiaru zdjęcia na stronie
    (s > 1 = powiększenie; ostatecznie i tak ogranicza je strona, zob. ``layout``).
    """
    data: bytes
    corners: list[tuple[float, float]]
    scale: float | None = None


# --- narożniki ---------------------------------------------------------------------
def order_corners(points) -> np.ndarray:
    """Posortuj 4 punkty jako: lewy górny, prawy górny, prawy dolny, lewy dolny.

    Sortowanie po kącie wokół środka daje kolejność zgodną z ruchem wskazówek zegara
    (oś y w dół), a start wyznacza punkt najbliżej lewego górnego rogu (min x+y).
    Czworokąt wklęsły, zdegenerowany lub z powtórzonymi punktami → ``UserError``.
    """
    pts = np.asarray(points, dtype=np.float64)
    if pts.shape != (4, 2) or not np.all(np.isfinite(pts)):
        raise UserError("Zaznacz dokładnie 4 narożniki paragonu.")
    centre = pts.mean(axis=0)
    angles = np.arctan2(pts[:, 1] - centre[1], pts[:, 0] - centre[0])
    pts = pts[np.argsort(angles)]
    start = int(np.argmin(pts.sum(axis=1)))
    pts = np.roll(pts, -start, axis=0)

    # Wypukłość: iloczyny wektorowe kolejnych krawędzi muszą mieć ten sam znak.
    edges = np.roll(pts, -1, axis=0) - pts
    cross = edges[:, 0] * np.roll(edges, -1, axis=0)[:, 1] - edges[:, 1] * np.roll(edges, -1, axis=0)[:, 0]
    scale = max(float(np.ptp(pts[:, 0])), float(np.ptp(pts[:, 1])), 1e-12)
    if np.any(cross <= 1e-6 * scale * scale):
        raise UserError("Narożniki paragonu muszą tworzyć czworokąt wypukły (bez skrzyżowanych boków).")
    return pts


def warp_size(corners: np.ndarray) -> tuple[int, int]:
    """Wymiary wyprostowanego obrazu (szer., wys.) w pikselach źródła, z limitem dłuższego boku."""
    tl, tr, br, bl = corners
    width = max(np.linalg.norm(tr - tl), np.linalg.norm(br - bl))
    height = max(np.linalg.norm(bl - tl), np.linalg.norm(br - tr))
    shrink = min(1.0, MAX_WARP_SIDE / max(width, height, 1.0))
    w, h = round(width * shrink), round(height * shrink)
    if min(w, h) < MIN_WARP_SIDE:
        raise UserError("Zaznaczony fragment zdjęcia jest za mały.")
    return w, h


# --- dekodowanie ------------------------------------------------------------------
def load_gray(data: bytes) -> np.ndarray:
    """Plik JPEG/PNG/WebP → obraz w odcieniach szarości (uint8), obrócony wg EXIF."""
    if len(data) > MAX_PHOTO_BYTES:
        raise UserError("Zdjęcie paragonu jest za duże (limit 25 MB).")
    try:
        img = Image.open(io.BytesIO(data), formats=FORMATS)
        w, h = img.size
        if w * h > MAX_PHOTO_PIXELS:
            raise UserError("Zdjęcie paragonu ma za dużą rozdzielczość (limit 60 Mpx).")
        # JPEG: dekoduj od razu w skali szarości, a bardzo duże zdjęcia od razu pomniejszone.
        f = min(1.0, 1.5 * MAX_WARP_SIDE / max(w, h))
        img.draft("L", (math.ceil(w * f), math.ceil(h * f)))
        img = ImageOps.exif_transpose(img)
        if img.mode in ("RGBA", "LA", "PA") or (img.mode == "P" and "transparency" in img.info):
            img = img.convert("RGBA")
            white = Image.new("RGBA", img.size, (255, 255, 255, 255))
            img = Image.alpha_composite(white, img)
        if img.mode in ("I", "I;16", "I;16B", "I;16L"):
            # 16-bitowy PNG w skali szarości: convert("L") przycina zamiast skalować (wszystko białe).
            gray = np.clip(np.asarray(img, dtype=np.float32) / 257.0, 0, 255).astype(np.uint8)
        else:
            gray = np.asarray(img.convert("L"))
    except UserError:
        raise
    except (UnidentifiedImageError, Image.DecompressionBombError):
        raise UserError("Nie rozpoznano zdjęcia paragonu (obsługiwane: JPEG, PNG, WebP).") from None
    except (OSError, ValueError, SyntaxError) as exc:
        raise UserError(f"Nie udało się odczytać zdjęcia paragonu: {exc}") from exc
    return gray


def warp(gray: np.ndarray, corners) -> np.ndarray:
    """Wytnij i wyprostuj paragon. ``corners`` w zakresie 0..1 względem ``gray``."""
    h, w = gray.shape
    pts = np.asarray(corners, dtype=np.float64)
    if pts.shape != (4, 2) or np.any(pts < -0.01) or np.any(pts > 1.01):
        raise UserError("Narożniki paragonu muszą leżeć w obrębie zdjęcia (wartości 0..1).")
    src = order_corners(np.clip(pts, 0.0, 1.0) * [w, h])
    out_w, out_h = warp_size(src)
    dst = np.array([[0, 0], [out_w, 0], [out_w, out_h], [0, out_h]], dtype=np.float32)
    matrix = cv2.getPerspectiveTransform(src.astype(np.float32), dst)
    return cv2.warpPerspective(gray, matrix, (out_w, out_h), flags=cv2.INTER_LINEAR,
                               borderMode=cv2.BORDER_REPLICATE)


# --- „skaner” -------------------------------------------------------------------
# Jak w skanerach i aplikacjach typu CamScanner: (1) oszacuj jasność samego papieru
# (zamknięcie morfologiczne + mediana) i podziel przez nią obraz — cienie znikają;
# (2) próg lokalny względem średniej w oknie kilku mm (jak ImageMagick „textcleaner”,
# Sauvola), a nie tylko względem papieru — duży, jednolicie ciemniejszy obszar (cień,
# zagięcie, nieostry fragment) nie robi się czarną plamą, bo w środku nie ma kontrastu;
# (3) histereza na poziomie plam: zostają tylko te, które gdzieś mają wyraźny kontrast
# (znika ziarno stołu i szum w cieniu, zostaje wyblakły druk termiczny).
@dataclass
class Flat:
    """Zdjęcie po wyrównaniu oświetlenia (pełna rozdzielczość) + mapy pomocnicze (mała)."""
    norm: np.ndarray    # uint8, papier ≈ 255; 1 px = 1/300 cala (rozmiar naturalny)
    light: np.ndarray   # float32 0..1 — jasność samego papieru
    solid: np.ndarray   # bool — duże plamy tuszu (logo, QR)
    table: np.ndarray   # bool — ciemne tło (stół) wzięte w kadr

    @property
    def size(self) -> tuple[int, int]:
        """Rozmiar naturalny (szer., wys.) w px przy 300 DPI."""
        return self.norm.shape[1], self.norm.shape[0]


def flatten(gray: np.ndarray) -> Flat:
    """Wyrównaj oświetlenie: obraz dzielony przez oszacowaną jasność papieru.

    Tło szacujemy na kopii zmniejszonej do ``BG_WORK_SIDE``: zamknięcie morfologiczne
    (maksimum w otoczeniu) usuwa ciemny tekst, a mediana i rozmycie wygładzają wynik.
    Duże, bardzo ciemne plamy wewnątrz kadru (logo, kod QR) to tusz, nie cień — tam
    bierzemy tło z 4× większego okna. Bardzo ciemny pas wzdłuż krawędzi kadru to stół
    (zaznaczenie wyszło poza paragon) — zaznaczamy go, żeby na skanie był biały.
    """
    h, w = gray.shape
    f = min(1.0, BG_WORK_SIDE / min(h, w))
    small = cv2.resize(gray, (max(1, round(w * f)), max(1, round(h * f))), interpolation=cv2.INTER_AREA)
    bg = _paper_level(small)
    sh, sw = small.shape
    coarse = _paper_level(cv2.resize(small, (max(1, sw // 4), max(1, sh // 4)), interpolation=cv2.INTER_AREA))
    coarse = cv2.resize(coarse, (sw, sh), interpolation=cv2.INTER_LINEAR)
    table = _table(small < TABLE_RATIO * max(float(np.percentile(bg, 95)), 1.0))
    hole = (bg.astype(np.float32) < HOLE_RATIO * coarse.astype(np.float32)).astype(np.uint8)
    # Plama dotykająca krawędzi kadru to raczej ciemny brzeg/róg (stół, cień) niż logo.
    solid = cv2.dilate(hole, np.ones((5, 5), np.uint8)).astype(bool)
    solid &= ~_touching_border(solid) & ~table
    bg[solid] = coarse[solid]
    bg = np.maximum(cv2.GaussianBlur(bg.astype(np.float32), (0, 0), 1.0), 8.0)
    full = cv2.resize(bg, (w, h), interpolation=cv2.INTER_LINEAR)
    norm = cv2.divide(gray.astype(np.float32), full, scale=255.0)
    return Flat(np.clip(norm, 0, 255).astype(np.uint8), bg / 255.0, solid, table)


def _paper_level(small: np.ndarray) -> np.ndarray:
    """Jasność papieru (uint8): zamknięcie morfologiczne usuwa tekst, mediana wygładza."""
    kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (BG_KERNEL, BG_KERNEL))
    return cv2.medianBlur(cv2.morphologyEx(small, cv2.MORPH_CLOSE, kernel), BG_KERNEL)


def _touching_border(mask: np.ndarray) -> np.ndarray:
    """Spójne fragmenty maski, które dotykają krawędzi obrazu."""
    count, labels = cv2.connectedComponents(mask.astype(np.uint8), connectivity=8)
    keep = np.zeros(count, bool)
    keep[np.concatenate([labels[0], labels[-1], labels[:, 0], labels[:, -1]])] = True
    keep[0] = False
    return keep[labels]


def _table(dark: np.ndarray) -> np.ndarray:
    """Ciemne obszary dotykające krawędzi kadru i ciągnące się wzdłuż niej (stół), poszerzone.

    ``dark`` to piksele zdjęcia (zmniejszonego) dużo ciemniejsze niż papier. Otwarcie
    morfologiczne usuwa z nich cienkie kreski tekstu, zostają tylko szerokie plamy.
    """
    h, w = dark.shape
    dark = cv2.morphologyEx(dark.astype(np.uint8), cv2.MORPH_OPEN,
                            cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (TABLE_OPEN, TABLE_OPEN)))
    count, labels, stats, _ = cv2.connectedComponentsWithStats(dark.astype(np.uint8), connectivity=8)
    x, y = stats[:, cv2.CC_STAT_LEFT], stats[:, cv2.CC_STAT_TOP]
    bw, bh = stats[:, cv2.CC_STAT_WIDTH], stats[:, cv2.CC_STAT_HEIGHT]
    keep = ((((y == 0) | (y + bh == h)) & (bw >= TABLE_SIDE * w))
            | (((x == 0) | (x + bw == w)) & (bh >= TABLE_SIDE * h)))
    keep[0] = False
    # Poszerzone o rozmycie krawędzi stół → papier.
    return cv2.dilate(keep[labels].astype(np.uint8), np.ones((TABLE_OPEN, TABLE_OPEN), np.uint8)).astype(bool)


def _upscale(mask: np.ndarray, w: int, h: int) -> np.ndarray:
    return cv2.resize(mask.astype(np.uint8), (w, h), interpolation=cv2.INTER_NEAREST).astype(bool)


def binarize(flat: Flat, size: tuple[int, int] | None = None) -> np.ndarray:
    """Obraz po ``flatten`` → bool (True = czarny tusz) w rozmiarze ``size`` (szer., wys.).

    Binaryzacja odbywa się w rozmiarze docelowym (parametry w mm, więc kreska ma tę samą
    grubość względną), także przy powiększeniu — nigdy nie skalujemy gotowej bitmapy 1-bit.

    Piksel jest tuszem, gdy jest (a) o ``LOCAL_OFFSET`` ciemniejszy niż średnia w oknie
    ``WINDOW_MM`` — próg lokalny, więc duży jednolity obszar nigdy nie robi się czarny,
    (b) ciemniejszy niż papier o więcej niż szum (w cieniu szum jest względnie większy),
    (c) bliżej rdzenia kreski niż tła (``STROKE_FRAC``), więc litery nie puchną. Wnętrza
    logo i kodów QR zostają pełne (``SOLID``). Potem histereza: plama zostaje, gdy gdzieś
    ma wyraźny kontrast — znika ziarno stołu i szum, a wyblakły druk zostaje.
    """
    norm = flat.norm
    if size is not None and size != flat.size:
        # Zmniejszanie: INTER_AREA. Powiększanie: gładka interpolacja (INTER_CUBIC) PRZED progiem,
        # żeby krawędzie liter były gładkie, a nie schodkowe jak po skalowaniu bitmapy 1-bit.
        grow = size[0] > flat.size[0] or size[1] > flat.size[1]
        norm = cv2.resize(norm, size, interpolation=cv2.INTER_CUBIC if grow else cv2.INTER_AREA)
    h, w = norm.shape
    px = PX_PER_MM
    light = cv2.resize(flat.light, (w, h), interpolation=cv2.INTER_LINEAR)
    n = cv2.GaussianBlur(norm.astype(np.float32) / 255.0, (0, 0), 0.07 * px)
    paper = float(np.median(n))
    above = n >= paper
    noise = 1.4826 * float(np.median((n[above] - paper) * light[above])) if above.any() else 0.0
    gap = np.clip(NOISE_SIGMAS * noise / light, MIN_INK_GAP, MAX_INK_GAP)
    r = max(2, round(WINDOW_MM * px / 2))
    mean = cv2.boxFilter(n, -1, (2 * r + 1, 2 * r + 1), borderType=cv2.BORDER_REFLECT)
    rs = max(2, round(STROKE_MM * px))
    core = cv2.erode(n, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (2 * rs + 1, 2 * rs + 1)))
    stroke = n < core + STROKE_FRAC * (np.minimum(mean + LOCAL_OFFSET, paper) - core)
    solid = (n < SOLID * paper) & _upscale(flat.solid, w, h)
    weak = ((n < mean - LOCAL_OFFSET) & (n < paper - gap) & stroke) | solid
    contrast = (weak & (n < mean - STRONG * LOCAL_OFFSET)) | solid
    clear = contrast & ((n < paper - STRONG_GAP * gap) | solid)
    count, labels, stats, _ = cv2.connectedComponentsWithStats(weak.astype(np.uint8), connectivity=8)
    letter = stats[:, cv2.CC_STAT_AREA] >= LETTER_MM2 * px * px
    keep = (np.bincount(labels[clear], minlength=count) > 0) | (
        (np.bincount(labels[contrast], minlength=count) > 0) & letter)
    # Słabe plamy tuż obok zachowanego tekstu (przecinki, kropki w wyblakłym druku) też zostają.
    rn = max(1, round(NEAR_MM * px))
    near = cv2.dilate((keep[labels] & (labels > 0)).astype(np.uint8),
                      cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (2 * rn + 1, 2 * rn + 1))).astype(bool)
    keep |= np.bincount(labels[near], minlength=count) > 0
    keep[0] = False
    return _despeckle(keep[labels] & ~_upscale(flat.table, w, h))


def _despeckle(ink: np.ndarray) -> np.ndarray:
    """Usuń drobne kropki (szum, kurz) i ciemne pasy przy krawędzi (brzeg kartki, stół)."""
    h, w = ink.shape
    px = PX_PER_MM
    _count, labels, stats, _ = cv2.connectedComponentsWithStats(ink.astype(np.uint8), connectivity=8)
    x, y = stats[:, cv2.CC_STAT_LEFT], stats[:, cv2.CC_STAT_TOP]
    bw, bh = stats[:, cv2.CC_STAT_WIDTH], stats[:, cv2.CC_STAT_HEIGHT]
    keep = stats[:, cv2.CC_STAT_AREA] >= max(2, round(SPECK_AREA_MM2 * px * px))
    # Plama dotykająca krawędzi, duża albo cienka i wydłużona (brzeg paragonu, kawałek
    # stołu), to nie tekst — pojedyncze litery przy krawędzi zostają.
    touches = (x == 0) | (y == 0) | (x + bw == w) | (y + bh == h)
    big = (bw > EDGE_BLOB * w) | (bh > EDGE_BLOB * h)
    thin = np.minimum(bw, bh)
    sliver = (np.maximum(bw, bh) >= 6 * thin) & (thin <= px)
    keep &= ~(touches & (big | sliver))
    # Cienki pasek przyklejony do krawędzi (np. przerywany ślad krawędzi stołu).
    hug = 0.4 * px
    keep &= ~(((y == 0) | (y + bh == h)) & (bh <= hug) & (bw >= 2 * bh))
    keep &= ~(((x == 0) | (x + bw == w)) & (bw <= hug) & (bh >= 2 * bw))
    # Długa cienka linia równoległa do pobliskiej krawędzi kadru: brzeg kartki albo jego cień.
    line = 1.5 * px
    vertical = (bw <= line) & (bh >= 0.1 * h) & ((x + bw <= EDGE_BAND * w) | (x >= (1 - EDGE_BAND) * w))
    horizontal = (bh <= line) & (bw >= 0.1 * w) & ((y + bh <= EDGE_BAND * h) | (y >= (1 - EDGE_BAND) * h))
    keep &= ~(vertical | horizontal)
    keep[0] = False  # etykieta 0 = tło
    return keep[labels]


def prepare(photo: Photo) -> Flat:
    """Zdjęcie → wyprostowany paragon po wyrównaniu oświetlenia (rozmiar naturalny: ``Flat.size``)."""
    return flatten(warp(load_gray(photo.data), photo.corners))


# --- strona A4 ----------------------------------------------------------------------
def validate_scale(value) -> float | None:
    """Skala z ``receipts_meta``: brak/None → None, inaczej liczba skończona 0 < s ≤ ``MAX_SCALE``."""
    if value is None:
        return None
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) \
            or not 0 < value <= MAX_SCALE:
        raise UserError(f"Skala zdjęcia paragonu musi być liczbą z przedziału (0, {MAX_SCALE}].")
    return float(value)


def layout(sizes: list[tuple[int, int]], scales: list[float | None] | None = None,
           ) -> tuple[float, list[tuple[int, int, int, int]]]:
    """Wspólny współczynnik dopasowania i prostokąty (x, y, szer., wys.) zdjęć na stronie.

    Ten sam wzór jest w przeglądarce (interaktywny układ strony) — trzeba je zmieniać razem.

    Stałe: strona ``PAGE_PX`` = 2480 × 3508 px (A4 przy 300 DPI), margines ``MARGIN_PX``
    = 118 px (10 mm), odstęp ``GAP_PX`` = 59 px (5 mm). ``sizes[i]`` = naturalny rozmiar
    zdjęcia (w_i, h_i) w px przy 300 DPI (= wymiary wyprostowanego zdjęcia), ``scales[i]``
    = krotność naturalnego rozmiaru 0 < s_i ≤ ``MAX_SCALE`` (s_i > 1 powiększa) albo None (= 1).

        n      = liczba zdjęć
        avail_w = 2480 - 2*118 - 59*(n - 1)
        avail_h = 3508 - 2*118
        sum_w  = Σ w_i*s_i      (sumowane po kolei, od lewej)
        max_h  = max h_i*s_i
        fit    = min(1, avail_w / sum_w, avail_h / max_h)
        w'_i   = max(1, floor(w_i*s_i*fit)),  h'_i = max(1, floor(h_i*s_i*fit))
        x_0    = floor((2480 - Σ w'_i - 59*(n - 1)) / 2),  x_{i+1} = x_i + w'_i + 59
        y_i    = 118            (wyrównanie do górnego marginesu)

    Bez skal (wszystkie None) to po prostu wspólna skala min(1, dopasowanie) — 1 px zdjęcia
    = 1 px strony, chyba że rząd się nie mieści (wtedy wszystko jest zmniejszane). Bez ręcznych
    skal nic nie jest powiększane; ręczna skala s > 1 powiększa zdjęcie, a ``fit`` (≤ 1) i tak
    pilnuje, żeby rząd nie wyszedł poza marginesy strony.
    """
    count = len(sizes)
    scales = list(scales) if scales is not None else [None] * count
    page_w, page_h = PAGE_PX
    avail_w = page_w - 2 * MARGIN_PX - GAP_PX * (count - 1)
    avail_h = page_h - 2 * MARGIN_PX
    want = [(w * (1.0 if s is None else s), h * (1.0 if s is None else s)) for (w, h), s in zip(sizes, scales)]
    sum_w = 0.0
    for w, _h in want:
        sum_w += w
    fit = min(1.0, avail_w / sum_w, avail_h / max(h for _, h in want))
    scaled = [(max(1, math.floor(w * fit)), max(1, math.floor(h * fit))) for w, h in want]
    x = (page_w - sum(w for w, _ in scaled) - GAP_PX * (count - 1)) // 2
    boxes = []
    for w, h in scaled:
        boxes.append((x, MARGIN_PX, w, h))
        x += w + GAP_PX
    return fit, boxes


def _page_pdf(page: np.ndarray) -> bytes:
    """Tablica bool (True = czarny) → 1-bitowa strona PDF A4 (CCITT G4, jak w skanerach)."""
    img = Image.fromarray(np.where(page, 0, 255).astype(np.uint8)).convert("1", dither=Image.Dither.NONE)
    raw = io.BytesIO()
    img.save(raw, "PDF", dpi=(PAGE_PX[0] * 72 / PAGE_PT[0], PAGE_PX[1] * 72 / PAGE_PT[1]), title="Paragon")
    # Pillow liczy MediaBox z DPI i zostawia błąd zaokrąglenia (841.8899999…) — ustaw dokładnie A4.
    writer = PdfWriter()
    writer.add_page(PdfReader(raw).pages[0])
    writer.pages[0].mediabox = RectangleObject((0, 0, *PAGE_PT))
    out = io.BytesIO()
    writer.write(out)
    return out.getvalue()


def scan_page(photos: list[Photo]) -> bytes:
    """Zdjęcia paragonu (z narożnikami i opcjonalną skalą) → jednostronicowy PDF A4 ze „skanem”."""
    if not photos:
        raise UserError("Brak zdjęć paragonu.")
    if len(photos) > MAX_PHOTOS:
        raise UserError(f"Za dużo zdjęć paragonu (maks. {MAX_PHOTOS}).")
    if sum(len(p.data) for p in photos) > MAX_TOTAL_BYTES:
        raise UserError("Zdjęcia paragonu są razem za duże (limit 80 MB).")
    scales = [validate_scale(p.scale) for p in photos]
    with _slots:
        # Najpierw prostowanie i wyrównanie tła (pełna rozdzielczość), potem układ strony.
        flat = [prepare(p) for p in photos]
        _fit, boxes = layout([f.size for f in flat], scales)
        page = np.zeros((PAGE_PX[1], PAGE_PX[0]), dtype=bool)
        for f, (x, y, w, h) in zip(flat, boxes):
            page[y:y + h, x:x + w] = binarize(f, (w, h))
        del flat
        return _page_pdf(page)


def preview_png(photo: Photo) -> tuple[bytes, int, int]:
    """Jedno zdjęcie → (PNG podglądu, naturalna szer., naturalna wys.).

    Binaryzacja w rozmiarze naturalnym (1:1 przy 300 DPI, jak na stronie bez zmniejszania),
    potem zmniejszenie INTER_AREA do ``PREVIEW_SIDE`` px na dłuższym boku → PNG w skali szarości.
    """
    if len(photo.data) > MAX_PHOTO_BYTES:
        raise UserError("Zdjęcie paragonu jest za duże (limit 25 MB).")
    with _slots:
        flat = prepare(photo)
        w, h = flat.size
        img = np.where(binarize(flat), 0, 255).astype(np.uint8)
        del flat
        f = min(1.0, PREVIEW_SIDE / max(w, h))
        if f < 1:
            img = cv2.resize(img, (max(1, round(w * f)), max(1, round(h * f))), interpolation=cv2.INTER_AREA)
        ok, png = cv2.imencode(".png", img, [cv2.IMWRITE_PNG_COMPRESSION, 6])
        if not ok:
            raise UserError("Nie udało się przygotować podglądu paragonu.")
        return png.tobytes(), w, h

import io
import json
import math

import cv2
import numpy as np
import pytest
from fastapi.testclient import TestClient
from PIL import Image, ImageDraw, ImageFont
from pypdf import PdfReader, PdfWriter

from app import auth, receipt, service, users
from app.main import app
from app.service import UserError

EMAIL = "paragon@example.com"
PASSWORD = "bardzo-tajne-haslo"
DOC = {"unit": "DLA HARCERZY", "invoice_number": "FV/7/2026",
       "categories": [{"key": "MAT", "cel": "Zbiórki", "kwota": "12,50"}]}

A4 = (595.28, 841.89)
CORNERS = [[0.1, 0.1], [0.9, 0.12], [0.88, 0.92], [0.12, 0.9]]


@pytest.fixture(autouse=True)
def _account():
    if EMAIL not in users.list_users():
        users.add_user(EMAIL, PASSWORD)
    auth.limiter._events.clear()
    yield


@pytest.fixture
def client():
    return TestClient(app)


@pytest.fixture
def logged(client):
    r = client.post("/auth/login", json={"email": EMAIL, "password": PASSWORD})
    assert r.status_code == 200
    return client


def _photo(size=(600, 800), fmt="JPEG", exif_orientation=None, shade=True) -> bytes:
    """Kartka z tekstem na ciemnym tle, z gradientem światła — jak zdjęcie telefonem."""
    w, h = size
    img = Image.new("L", size, 60)
    d = ImageDraw.Draw(img)
    d.polygon([(0.1 * w, 0.1 * h), (0.9 * w, 0.12 * h), (0.88 * w, 0.92 * h), (0.12 * w, 0.9 * h)], fill=240)
    for i in range(12):
        d.text((0.2 * w, 0.2 * h + i * 0.05 * h), f"Pozycja {i}   12,{i:02d} A", fill=30)
    arr = np.asarray(img, dtype=np.float32)
    if shade:
        arr = arr * np.linspace(1.0, 0.5, h, dtype=np.float32)[:, None]
    img = Image.fromarray(arr.astype(np.uint8)).convert("RGB")
    buf = io.BytesIO()
    kwargs = {}
    if exif_orientation:
        exif = Image.Exif()
        exif[0x0112] = exif_orientation
        kwargs["exif"] = exif
    img.save(buf, fmt, **kwargs)
    return buf.getvalue()


def _pages(pdf: bytes) -> list:
    return PdfReader(io.BytesIO(pdf)).pages


def _box(page) -> tuple[float, float]:
    return float(page.mediabox.width), float(page.mediabox.height)


# --- narożniki i prostowanie -----------------------------------------------------
@pytest.mark.parametrize("order", [[0, 1, 2, 3], [2, 0, 3, 1], [3, 2, 1, 0], [1, 3, 0, 2]])
def test_order_corners_any_order(order):
    pts = [(10, 12), (110, 8), (115, 210), (5, 200)]  # TL, TR, BR, BL
    got = receipt.order_corners([pts[i] for i in order])
    assert got.tolist() == [list(p) for p in pts]


@pytest.mark.parametrize("pts", [
    [(0, 0), (1, 0), (1, 1)],                      # za mało punktów
    [(0, 0), (1, 0), (2, 0), (3, 0)],              # współliniowe
    [(0, 0), (1, 0), (1, 0), (0, 1)],              # powtórzony punkt
    [(0, 0), (10, 0), (10, 10), (2, 2)],           # wklęsły
    [(0, 0), (float("nan"), 0), (1, 1), (0, 1)],
])
def test_order_corners_rejects_degenerate(pts):
    with pytest.raises(UserError):
        receipt.order_corners(pts)


def test_warp_size_and_cap():
    corners = receipt.order_corners([(0, 0), (300, 10), (310, 1010), (0, 1000)])
    w, h = receipt.warp_size(corners)
    assert w == round(max(np.hypot(300, 10), np.hypot(310, 10)))
    assert h == round(max(1000, np.hypot(10, 1000)))
    big = receipt.order_corners([(0, 0), (2000, 0), (2000, 10000), (0, 10000)])
    assert receipt.warp_size(big) == (800, receipt.MAX_WARP_SIDE)
    with pytest.raises(UserError):
        receipt.warp_size(receipt.order_corners([(0, 0), (10, 0), (10, 10), (0, 10)]))


def test_warp_rejects_out_of_range():
    gray = np.full((100, 100), 200, np.uint8)
    with pytest.raises(UserError):
        receipt.warp(gray, [[0, 0], [1.5, 0], [1, 1], [0, 1]])


def test_exif_orientation_applied():
    data = _photo(size=(800, 600), exif_orientation=6)  # zapisane poziomo, wyświetlane pionowo
    assert receipt.load_gray(data).shape == (800, 600)


def test_16bit_png_scaled_not_clipped():
    gray8 = np.asarray(Image.open(io.BytesIO(_photo())).convert("L"))
    buf = io.BytesIO()
    Image.fromarray(gray8.astype(np.uint16) * 257).save(buf, "PNG")
    assert np.abs(receipt.load_gray(buf.getvalue()).astype(int) - gray8).max() <= 1


def test_rejects_non_image_and_bomb(monkeypatch):
    with pytest.raises(UserError):
        receipt.load_gray(b"to nie jest zdjecie")
    gif = io.BytesIO()
    Image.new("L", (10, 10)).save(gif, "GIF")
    with pytest.raises(UserError):
        receipt.load_gray(gif.getvalue())
    monkeypatch.setattr(receipt, "MAX_PHOTO_PIXELS", 1000)
    with pytest.raises(UserError, match="rozdzielczość"):
        receipt.load_gray(_photo())


# --- „skaner” -------------------------------------------------------------------
def test_binarize_shaded_background_is_white():
    h, w = 900, 600
    img = Image.new("L", (w, h), 235)
    d = ImageDraw.Draw(img)
    font = ImageFont.load_default(size=28)
    for i in range(15):
        d.text((30, 40 + i * 55), "SUMA PLN 123,45 ABCD", fill=40 if i % 2 else 150, font=font)  # co drugi wyblakły
    text = np.asarray(img) < 200
    rng = np.random.default_rng(0)
    shade = np.linspace(1.0, 0.35, w, dtype=np.float32)[None, :] * np.linspace(1.0, 0.7, h, dtype=np.float32)[:, None]
    photo = np.clip(np.asarray(img, np.float32) * shade + rng.normal(0, 3, (h, w)), 0, 255).astype(np.uint8)
    assert photo[:, -50:].mean() < 0.5 * photo[:, :50].mean()  # cień naprawdę jest

    ink = receipt.binarize(receipt.flatten(photo))
    background = cv2.dilate(text.astype(np.uint8), np.ones((9, 9), np.uint8)) == 0
    assert ink[background].mean() < 0.001          # tło: czysta biel mimo cienia i szumu
    assert ink[text].mean() > 0.7                  # tekst czarny…
    assert ink[:, w // 2:][text[:, w // 2:]].mean() > 0.7   # …także w ciemnej połowie


def _shadowed_photo(seed=0):
    """Realistyczne zdjęcie: twardy cień ręki, pas ciemnego stołu w zaznaczeniu, co trzecia linia
    wyblakła, gradient, szum, JPEG. Zwraca (JPEG, maska tekstu, maska papieru)."""
    rng = np.random.default_rng(seed)
    w, h = 1000, 1600
    img = Image.new("L", (w, h), 235)
    d = ImageDraw.Draw(img)
    font = ImageFont.load_default(size=30)
    for i in range(24):
        d.text((90, 80 + i * 58), f"Pozycja {i:02d}  1 x {i * 3 + 1},{i:02d}  A",
               fill=150 if i % 3 == 0 else 35, font=font)
    text = np.asarray(img) < 200
    shadow = Image.new("L", (w, h), 0)
    ImageDraw.Draw(shadow).polygon([(0, 700), (650, 450), (w, 900), (w, h), (0, h)], fill=255)
    shadow = cv2.GaussianBlur(np.asarray(shadow, np.float32) / 255, (0, 0), 4)
    arr = np.asarray(img, np.float32) * (1 - 0.55 * shadow) * np.linspace(1.0, 0.8, w, dtype=np.float32)
    paper = np.ones((h, w), bool)
    paper[:, :40] = False
    paper[:30, :] = False
    arr[~paper] = 45 + rng.normal(0, 6, (h, w))[~paper]
    arr = np.clip(arr + rng.normal(0, 4, (h, w)), 0, 255).astype(np.uint8)
    buf = io.BytesIO()
    Image.fromarray(arr).convert("RGB").save(buf, "JPEG", quality=85)
    return buf.getvalue(), text, paper


def test_not_too_much_black_on_shadowed_photo():
    """Regresja „za dużo czerni”: cień i stół w kadrze nie mogą dawać czarnych plam ani pasów."""
    data, text, paper = _shadowed_photo()
    flat = receipt.prepare(receipt.Photo(data, [[0, 0], [1, 0], [1, 1], [0, 1]]))
    ink = receipt.binarize(flat)
    assert ink.shape == text.shape
    background = (cv2.dilate(text.astype(np.uint8), np.ones((9, 9), np.uint8)) == 0) & paper
    assert ink[background].mean() < 0.002       # papier (także w cieniu): biały
    assert ink[~paper].mean() < 0.02            # stół wzięty w zaznaczenie: bez czarnego pasa
    assert ink.mean() < 0.08                    # całość: nie więcej czerni niż tekstu
    assert ink[text].mean() > 0.8               # tekst czarny…
    faded = np.zeros_like(text)
    for i in range(0, 24, 3):
        faded[80 + i * 58:80 + i * 58 + 40] = True
    assert ink[text & faded].mean() > 0.6       # …także wyblakłe linie (w cieniu też)


def test_big_dark_area_is_not_a_black_blob():
    """Jednolicie ciemniejszy fragment papieru (zagięcie, nieostrość) nie zamienia się w czarną plamę."""
    h, w = 1200, 800
    arr = np.full((h, w), 230, np.float32)
    arr[400:800, 100:700] = 120                    # ostry, duży ciemniejszy prostokąt bez treści
    arr = np.clip(arr + np.random.default_rng(1).normal(0, 3, (h, w)), 0, 255).astype(np.uint8)
    ink = receipt.binarize(receipt.flatten(arr))
    assert ink[420:780, 120:680].mean() < 0.01     # wnętrze białe (najwyżej obrys)


def test_logo_and_qr_stay_solid():
    h, w = 1200, 800
    arr = np.full((h, w), 235, np.uint8)
    arr[300:420, 300:420] = 20                     # duża czarna plama (logo / kod QR, ok. 10 mm)
    ink = receipt.binarize(receipt.flatten(arr))
    assert ink[305:415, 305:415].mean() > 0.95


# --- strona A4 ----------------------------------------------------------------------
def test_layout_constants():
    assert receipt.PAGE_PX == (2480, 3508)
    assert receipt.MARGIN_PX == 118 and receipt.GAP_PX == 59


def test_layout_one_to_one_when_it_fits():
    fit, boxes = receipt.layout([(800, 2000)])
    assert fit == 1.0
    x, y, w, h = boxes[0]
    assert (w, h) == (800, 2000)
    assert x == (receipt.PAGE_PX[0] - 800) // 2
    assert y == receipt.MARGIN_PX                   # wyrównanie do górnego marginesu


def test_layout_common_scale_and_order():
    sizes = [(1500, 4000), (1500, 3000), (1000, 1000)]
    fit, boxes = receipt.layout(sizes)
    assert fit < 1
    page_w, page_h = receipt.PAGE_PX
    m, gap = receipt.MARGIN_PX, receipt.GAP_PX
    for (sw, sh), (x, y, w, h) in zip(sizes, boxes):
        assert abs(w - sw * fit) <= 1 and abs(h - sh * fit) <= 1
        assert y == m and y + h <= page_h - m       # wszystkie od górnego marginesu
    xs = [b[0] for b in boxes]
    assert xs == sorted(xs) and xs[0] >= m and boxes[-1][0] + boxes[-1][2] <= page_w - m
    assert boxes[1][0] - (boxes[0][0] + boxes[0][2]) == gap
    # rząd wyśrodkowany w poziomie
    assert abs(xs[0] - (page_w - (boxes[-1][0] + boxes[-1][2]))) <= 1


def test_layout_with_scales():
    sizes = [(1000, 2000), (600, 1500)]
    fit, boxes = receipt.layout(sizes, [0.5, None])   # brak skali = 1
    assert fit == 1.0
    assert [(b[2], b[3]) for b in boxes] == [(500, 1000), (600, 1500)]
    assert all(b[1] == receipt.MARGIN_PX for b in boxes)
    total = 500 + 600 + receipt.GAP_PX
    assert boxes[0][0] == (receipt.PAGE_PX[0] - total) // 2


def test_layout_scales_overflow_shrinks_all_equally():
    sizes = [(2000, 3000), (2000, 3000)]
    scales = [0.9, 0.6]
    fit, boxes = receipt.layout(sizes, scales)
    avail_w = receipt.PAGE_PX[0] - 2 * receipt.MARGIN_PX - receipt.GAP_PX
    assert fit == pytest.approx(avail_w / (2000 * 0.9 + 2000 * 0.6))
    for (sw, sh), s, (_x, _y, w, h) in zip(sizes, scales, boxes):
        assert (w, h) == (math.floor(sw * s * fit), math.floor(sh * s * fit))
    assert boxes[-1][0] + boxes[-1][2] <= receipt.PAGE_PX[0] - receipt.MARGIN_PX
    # za wysokie: dopasowanie do wysokości strony
    fit, boxes = receipt.layout([(500, 8000)], [0.5])
    assert fit == pytest.approx((receipt.PAGE_PX[1] - 2 * receipt.MARGIN_PX) / 4000)
    assert boxes[0][1] + boxes[0][3] <= receipt.PAGE_PX[1] - receipt.MARGIN_PX


@pytest.mark.parametrize("value", [0, -0.5, receipt.MAX_SCALE + 0.01, 1000, float("nan"), float("inf"), "0.5", True, [0.5]])
def test_validate_scale_rejects(value):
    with pytest.raises(UserError, match="Skala"):
        receipt.validate_scale(value)


@pytest.mark.parametrize("value,expected", [(None, None), (1, 1.0), (0.25, 0.25), (1e-6, 1e-6), (1.5, 1.5), (receipt.MAX_SCALE, float(receipt.MAX_SCALE))])
def test_validate_scale_accepts(value, expected):
    assert receipt.validate_scale(value) == expected


def test_layout_enlarges_with_scale_when_it_fits():
    fit, boxes = receipt.layout([(600, 800)], [2.0])
    assert fit == 1.0
    assert (boxes[0][2], boxes[0][3]) == (1200, 1600)
    assert boxes[0][1] == receipt.MARGIN_PX
    # bez skali nadal 1:1 (układ automatyczny bez zmian)
    assert receipt.layout([(600, 800)])[1][0][2:] == (600, 800)


def test_layout_enlarged_overflow_shrinks_within_page():
    sizes = [(1000, 1500), (1000, 1500)]
    fit, boxes = receipt.layout(sizes, [2.0, 1.5])
    assert fit < 1
    page_w, page_h = receipt.PAGE_PX
    m = receipt.MARGIN_PX
    assert boxes[0][0] >= m and boxes[-1][0] + boxes[-1][2] <= page_w - m
    assert all(b[1] == m and b[1] + b[3] <= page_h - m for b in boxes)
    # za wysokie po powiększeniu: dopasowanie do wysokości strony
    fit, boxes = receipt.layout([(500, 2000)], [3.0])
    assert fit == pytest.approx((page_h - 2 * m) / 6000)
    assert boxes[0][1] + boxes[0][3] <= page_h - m


def test_scan_page_enlarged_binarizes_at_target_size(monkeypatch):
    calls = []
    real = receipt.binarize

    def spy(flat, size=None):
        calls.append((flat.size, size))
        return real(flat, size)

    monkeypatch.setattr(receipt, "binarize", spy)
    pdf = receipt.scan_page([receipt.Photo(_photo(), CORNERS, 1.5)])
    (natural, size), = calls
    assert size == (math.floor(natural[0] * 1.5), math.floor(natural[1] * 1.5))
    assert size[0] > natural[0] and size[1] > natural[1]
    img = _pages(pdf)[0].images[0].image
    assert img.size == receipt.PAGE_PX and img.mode == "1"
    ink = _page_ink(pdf)
    rows = np.nonzero(ink.any(axis=1))[0]
    assert ink.any() and rows[0] >= receipt.MARGIN_PX and rows[-1] < receipt.PAGE_PX[1] - receipt.MARGIN_PX


def test_binarize_enlarged_is_smooth_not_blocky():
    flat = receipt.prepare(receipt.Photo(_photo(), CORNERS))
    w, h = flat.size
    big = receipt.binarize(flat, (2 * w, 2 * h))
    assert big.shape == (2 * h, 2 * w) and big.any()
    # bitmapa 1-bit skalowana 2× metodą najbliższego sąsiada ma wszystkie piksele w blokach 2×2;
    # binaryzacja w rozmiarze docelowym — nie.
    blocky = np.kron(receipt.binarize(flat), np.ones((2, 2), bool))
    assert (big != blocky).any()


def _page_ink(pdf: bytes) -> np.ndarray:
    return np.asarray(_pages(pdf)[0].images[0].image.convert("L")) == 0


def test_scan_page_scale_and_top_alignment():
    full = _page_ink(receipt.scan_page([receipt.Photo(_photo(), CORNERS)]))
    half = _page_ink(receipt.scan_page([receipt.Photo(_photo(), CORNERS, 0.5)]))
    rows_full, rows_half = np.nonzero(full.any(axis=1))[0], np.nonzero(half.any(axis=1))[0]
    cols_full, cols_half = np.nonzero(full.any(axis=0))[0], np.nonzero(half.any(axis=0))[0]
    m = receipt.MARGIN_PX
    assert rows_full[0] >= m and rows_half[0] >= m
    assert rows_half[-1] < receipt.PAGE_PX[1] // 2   # do góry, nie na środku
    span = lambda v: v[-1] - v[0]  # noqa: E731
    assert span(cols_half) == pytest.approx(span(cols_full) / 2, rel=0.1)


def test_scan_page_single_and_multiple():
    for count in (1, 3):
        pdf = receipt.scan_page([receipt.Photo(_photo(), CORNERS) for _ in range(count)])
        pages = _pages(pdf)
        assert len(pages) == 1
        assert _box(pages[0]) == A4
        assert len(pdf) < 1_000_000
        img = pages[0].images[0].image
        assert img.size == receipt.PAGE_PX and img.mode == "1"
        arr = np.asarray(img.convert("L"))
        assert (arr == 255).mean() > 0.9 and (arr == 0).any()


def test_scan_page_png_webp_and_limits():
    photos = [receipt.Photo(_photo(fmt=f), CORNERS) for f in ("PNG", "WEBP")]
    assert len(_pages(receipt.scan_page(photos))) == 1
    with pytest.raises(UserError):
        receipt.scan_page([])
    with pytest.raises(UserError):
        receipt.scan_page([receipt.Photo(b"x", CORNERS)] * (receipt.MAX_PHOTOS + 1))


# --- API -------------------------------------------------------------------------
def _form(count=1, meta=None):
    files = [("receipts", (f"p{i}.jpg", _photo(), "image/jpeg")) for i in range(count)]
    meta = [{"corners": CORNERS}] * count if meta is None else meta
    return files, {"receipts_meta": json.dumps(meta)}


def test_scan_endpoint(logged):
    files, data = _form(2)
    r = logged.post("/api/receipt/scan", files=files, data=data)
    assert r.status_code == 200, r.text
    assert r.headers["content-type"] == "application/pdf"
    pages = _pages(r.content)
    assert len(pages) == 1 and _box(pages[0]) == A4


def test_scan_endpoint_requires_login(client):
    files, data = _form(1)
    assert client.post("/api/receipt/scan", files=files, data=data).status_code == 401


@pytest.mark.parametrize("count,meta,fragment", [
    (2, [{"corners": CORNERS}], "nie zgadza się"),
    (1, [{"corners": CORNERS[:3]}], "4 narożniki"),
    (1, [{"corners": [[0, 0], [1, 0], [2, 0], [3, 0]]}], "0..1"),
    (1, [{"corners": [[0.1, 0.1], [0.2, 0.1], [0.3, 0.1], [0.4, 0.1]]}], "wypukły"),
    (1, {"corners": CORNERS}, "listą"),
    (0, [], "Brak zdjęć"),
])
def test_scan_endpoint_validation(logged, count, meta, fragment):
    files, data = _form(count, meta)
    r = logged.post("/api/receipt/scan", files=files or None, data=data)
    assert r.status_code == 400, r.text
    assert fragment in r.json()["detail"]


def test_scan_endpoint_rejects_too_many(logged):
    files, data = _form(receipt.MAX_PHOTOS + 1)
    r = logged.post("/api/receipt/scan", files=files, data=data)
    assert r.status_code == 400 and "maks. 10" in r.json()["detail"]


def test_scan_endpoint_rejects_bad_meta_json(logged):
    files, _ = _form(1)
    r = logged.post("/api/receipt/scan", files=files, data={"receipts_meta": "{nie json"})
    assert r.status_code == 400


@pytest.mark.parametrize("scale", [0, receipt.MAX_SCALE + 1, -1, "0.5", None])
def test_scan_endpoint_scale_validation(logged, scale):
    files, data = _form(1, [{"corners": CORNERS, "scale": scale}])
    r = logged.post("/api/receipt/scan", files=files, data=data)
    if scale is None:
        assert r.status_code == 200, r.text
    else:
        assert r.status_code == 400, r.text
        assert "Skala" in r.json()["detail"] and "nr 1" in r.json()["detail"]


def test_scan_endpoint_accepts_scales(logged):
    files, data = _form(2, [{"corners": CORNERS, "scale": 0.5}, {"corners": CORNERS, "scale": 1.5}])
    r = logged.post("/api/receipt/scan", files=files, data=data)
    assert r.status_code == 200, r.text
    assert len(_pages(r.content)) == 1


def _preview(client, photo=None, corners=CORNERS):
    files = {"receipt": ("p.jpg", photo if photo is not None else _photo(), "image/jpeg")}
    data = {"corners": corners if isinstance(corners, str) else json.dumps(corners)}
    return client.post("/api/receipt/preview", files=files, data=data)


def test_preview_endpoint(logged):
    r = _preview(logged)
    assert r.status_code == 200, r.text
    assert r.headers["content-type"] == "image/png"
    nat_w, nat_h = int(r.headers["x-natural-width"]), int(r.headers["x-natural-height"])
    # naturalny rozmiar = wymiary wyprostowanego zdjęcia (600×800 px, narożniki CORNERS)
    pts = receipt.order_corners(np.array(CORNERS) * [600, 800])
    assert (nat_w, nat_h) == receipt.warp_size(pts)
    img = Image.open(io.BytesIO(r.content))
    assert img.format == "PNG" and img.mode == "L" and img.size == (nat_w, nat_h)
    arr = np.asarray(img)
    assert (arr == 255).mean() > 0.8 and (arr < 128).any()


def test_preview_downscaled_to_1600(logged):
    photo = _photo(size=(1800, 2400))
    r = _preview(logged, photo)
    assert r.status_code == 200, r.text
    nat_w, nat_h = int(r.headers["x-natural-width"]), int(r.headers["x-natural-height"])
    assert max(nat_w, nat_h) > 1600
    img = Image.open(io.BytesIO(r.content))
    assert max(img.size) == 1600
    assert abs(img.size[0] / img.size[1] - nat_w / nat_h) < 0.01


def test_preview_matches_page_content():
    """Podgląd = ta sama obróbka co strona (1:1): ten sam obraz binarny."""
    photo = receipt.Photo(_photo(), CORNERS)
    png, w, h = receipt.preview_png(photo)
    preview = np.asarray(Image.open(io.BytesIO(png))) < 128
    page = _page_ink(receipt.scan_page([photo]))
    _fit, ((x, y, bw, bh),) = receipt.layout([(w, h)])
    assert (bw, bh) == (w, h)
    assert (page[y:y + h, x:x + w] == preview).mean() > 0.999


def test_preview_requires_login(client):
    assert _preview(client).status_code == 401


@pytest.mark.parametrize("corners,fragment", [
    (CORNERS[:3], "4 narożniki"),
    ([[0, 0], [1, 0], [2, 0], [3, 0]], "0..1"),
    ([[0.1, 0.1], [0.2, 0.1], [0.3, 0.1], [0.4, 0.1]], "wypukły"),
    ("{nie json", "corners"),
    ("", "4 narożniki"),
])
def test_preview_validation(logged, corners, fragment):
    r = _preview(logged, corners=corners)
    assert r.status_code == 400, r.text
    assert fragment in r.json()["detail"]


def test_preview_rejects_missing_and_bad_file(logged):
    r = logged.post("/api/receipt/preview", data={"corners": json.dumps(CORNERS)})
    assert r.status_code == 400 and "Brak zdjęć" in r.json()["detail"]
    r = _preview(logged, photo=b"to nie jest zdjecie")
    assert r.status_code == 400 and "Nie rozpoznano" in r.json()["detail"]


def _fake_latex(monkeypatch):
    """Bez pdflatex: strona opisu to pusta strona 300×300 pt."""
    def compile_pdf(_tex, workdir):
        path = workdir / "opis.pdf"
        w = PdfWriter()
        w.add_blank_page(300, 300)
        with open(path, "wb") as fh:
            w.write(fh)
        return True, path, ""
    monkeypatch.setattr(service, "compile_pdf", compile_pdf)


def _invoice_pdf(pages=2) -> bytes:
    buf = io.BytesIO()
    w = PdfWriter()
    for _ in range(pages):
        w.add_blank_page(500, 700)
    w.write(buf)
    return buf.getvalue()


def test_generate_with_receipts_order(logged, monkeypatch):
    _fake_latex(monkeypatch)
    files, data = _form(2)
    files.append(("invoice", ("f.pdf", _invoice_pdf(2), "application/pdf")))
    data["data"] = json.dumps(DOC)
    r = logged.post("/api/generate-with-invoice", files=files, data=data)
    assert r.status_code == 200, r.text
    # paragon (A4), potem faktura, na końcu opis
    assert [_box(p) for p in _pages(r.content)] == [A4, (500, 700), (500, 700), (300, 300)]
    entry = logged.get("/api/history").json()[0]
    assert entry["with_invoice"] is True


def test_generate_with_receipts_only(logged, monkeypatch):
    _fake_latex(monkeypatch)
    files, data = _form(1)
    data["data"] = json.dumps(DOC)
    r = logged.post("/api/generate-with-invoice", files=files, data=data)
    assert r.status_code == 200, r.text
    assert [_box(p) for p in _pages(r.content)] == [A4, (300, 300)]
    assert logged.get("/api/history").json()[0]["with_invoice"] is True


def test_generate_without_receipts_unchanged(logged, monkeypatch):
    _fake_latex(monkeypatch)
    r = logged.post("/api/generate-with-invoice", data={"data": json.dumps(DOC)},
                    files={"invoice": ("f.pdf", _invoice_pdf(1), "application/pdf")})
    assert r.status_code == 200, r.text
    assert [_box(p) for p in _pages(r.content)] == [(500, 700), (300, 300)]


def test_generate_with_receipts_mismatch(logged, monkeypatch):
    _fake_latex(monkeypatch)
    files, data = _form(1, meta=[])
    data["data"] = json.dumps(DOC)
    r = logged.post("/api/generate-with-invoice", files=files, data=data)
    assert r.status_code == 400 and "nie zgadza się" in r.json()["detail"]

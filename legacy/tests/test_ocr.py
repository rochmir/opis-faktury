import io
from pathlib import Path

import pytest
from PIL import Image, ImageDraw, ImageFont

from app import ocr, receipt
from app.service import UserError

FONT_PATHS = ["/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf",
              "/usr/share/fonts/dejavu/DejaVuSansMono.ttf"]
FULL = [[0, 0], [1, 0], [1, 1], [0, 1]]
needs_tesseract = pytest.mark.skipif(not ocr.available(), reason="brak tesseract")

RECEIPT = [
    'SKLEP SPOŻYWCZY "ZIELONY"',
    "ul. Długa 12, 00-950 Warszawa",
    "NIP 525-123-45-67",
    "2026-10-08 14:32        nr 1234",
    "PARAGON FISKALNY",
    "Chleb żytni 1 x3,49 3,49A",
    "MLEKO 2% 1L 2*2,99= 5,98 C",
    "Woda 1,5L 1 szt. x 2,19 2,19 A",
    "SPRZEDAŻ OPODATKOWANA A 11,66",
    "SUMA PLN 11,66",
]


def _font(size):
    for path in FONT_PATHS:
        if Path(path).exists():
            return ImageFont.truetype(path, size)
    return ImageFont.load_default(size=size)


def _photo(lines, size=30, width=945):
    """Syntetyczny paragon: ciemny tekst na jasnym papierze, narożniki = cały obraz."""
    step = size + 14
    img = Image.new("L", (width, step * (len(lines) + 2)), 235)
    draw = ImageDraw.Draw(img)
    for i, line in enumerate(lines):
        draw.text((25, step * (i + 1)), line, font=_font(size), fill=30)
    buf = io.BytesIO()
    img.save(buf, "PNG")
    return receipt.Photo(buf.getvalue(), FULL)


def _word_page(rows, width=1000, height=1000):
    """PhotoText z listy linii: [(top, [(tekst, left), ...]), ...] — bez tesseracta."""
    words, texts = [], []
    for n, (top, items) in enumerate(rows):
        for text, left in items:
            words.append(ocr.Word(text, left, top, 20 * len(text), 30, 90.0, n))
        texts.append(" ".join(t for t, _ in items))
    return ocr.PhotoText("\n".join(texts), words, width, height)


# --- heurystyka numeru paragonu (bez tesseracta) -----------------------------------------
def test_numer_po_etykiecie_nr_wydr():
    page = _word_page([
        (20, [("SKLEP", 100)]), (60, [("NIP", 100), ("525-123-45-67", 200)]),
        (100, [("2026-10-08", 100), ("14:32", 300), ("nr", 600), ("wydr.", 680), ("123456", 780)]),
    ])
    number, conf = ocr.find_receipt_number(page)
    assert number == "123456"
    assert conf >= 0.8


def test_numer_z_hasha():
    page = _word_page([(20, [("SKLEP", 100)]), (60, [("NIP", 100), ("5251234567", 200)]),
                       (100, [("2026-10-08", 100), ("14:32", 400), ("#1234", 800)])])
    assert ocr.find_receipt_number(page)[0] == "1234"


def test_numer_paragon_nr():
    page = _word_page([(20, [("NIP", 100), ("525-123-45-67", 200)]),
                       (100, [("Paragon", 500), ("nr", 700), ("0042", 780)])])
    assert ocr.find_receipt_number(page) == ("0042", pytest.approx(0.9, abs=0.15))


def test_numer_bez_etykiety_ma_nizsza_pewnosc():
    page = _word_page([(20, [("NIP", 100), ("525-123-45-67", 200)]),
                       (100, [("2026-10-08", 100), ("0042", 800)])])
    number, conf = ocr.find_receipt_number(page)
    assert number == "0042"
    assert conf < 0.7


def test_numer_odrzuca_daty_godziny_nip_kod_kwoty():
    page = _word_page([(20, [("NIP", 100)]),
                       (60, [("2026-10-08", 600), ("14:32", 800), ("525-123-45-67", 600),
                             ("00-950", 800), ("12,34", 900), ("5251234567", 900)])])
    assert ocr.find_receipt_number(page) == ("", 0.0)


def test_numer_pomija_blok_wystawcy_przed_nip():
    # „Lokal 25” w adresie wystawcy, po prawej, nie jest numerem paragonu.
    page = _word_page([(20, [("ul.", 100), ("Długa", 200), ("25", 700)]),
                       (60, [("NIP", 100), ("525-123-45-67", 200)]),
                       (100, [("Nr", 600), ("dok.", 680), ("777", 780)])])
    assert ocr.find_receipt_number(page)[0] == "777"


def test_numer_ignoruje_dol_paragonu():
    page = _word_page([(20, [("NIP", 100)]), (900, [("nr", 600), ("wydr.", 680), ("5555", 780)])])
    assert ocr.find_receipt_number(page) == ("", 0.0)


def test_numer_lewa_polowa_bez_etykiety_odpada():
    page = _word_page([(20, [("NIP", 100)]), (100, [("1234", 100)])])
    assert ocr.find_receipt_number(page) == ("", 0.0)


def test_numer_pusta_strona():
    assert ocr.find_receipt_number(ocr.PhotoText("", [], 0, 0)) == ("", 0.0)


# --- sklejanie zdjęć -----------------------------------------------------------------------
def test_zakladka_usuwa_powtorzone_linie():
    a = "\n".join(["Chleb 1 x3,49 3,49A", "Mleko 2 x 2,99 5,98 C", "Woda 1,5L 2,19 A", "Ser Gouda 8,99 B"])
    b = "\n".join(["Woda 1,5L 2,19 A", "Ser Gouda 8,99 B", "Masło 6,49 C", "SUMA PLN 22,11"])
    assert ocr.merge_photos([a, b]) == [a, "Masło 6,49 C\nSUMA PLN 22,11"]


def test_zakladka_tolerancja_bledow_ocr():
    a = "Chleb żytni 1 x3,49 3,49A\nWoda 1,5L 1 szt. x 2,19 2,19 A\nSer żółty Gouda 8,99 B"
    b = "Woda 1,5L 1 szt. x 2,l9 2,19 A\nSer żołty Gouda 8,99 B\nSUMA PLN 14,67"
    assert ocr.merge_photos([a, b])[1] == "SUMA PLN 14,67"


def test_brak_zakladki_nic_nie_usuwa():
    a, b = "Chleb 3,49A\nMleko 5,98 C", "Woda 2,19 A\nSUMA PLN 11,66"
    assert ocr.merge_photos([a, b]) == [a, b]


def test_pojedyncza_krotka_linia_to_nie_zakladka():
    a, b = "Chleb 3,49A\nRAZEM", "RAZEM\nSUMA PLN 3,49"
    assert ocr.merge_photos([a, b]) == [a, b]


def test_zakladka_trzy_zdjecia():
    a = "l1 pierwsza linia tekstu\nl2 druga linia tekstu"
    b = "l2 druga linia tekstu\nl3 trzecia linia tekstu\nl4 czwarta linia tekstu"
    c = "l3 trzecia linia tekstu\nl4 czwarta linia tekstu\nl5 piąta linia tekstu"
    assert ocr.merge_photos([a, b, c]) == [a, "l3 trzecia linia tekstu\nl4 czwarta linia tekstu", "l5 piąta linia tekstu"]


# --- błędy wejścia ---------------------------------------------------------------------------
def test_brak_zdjec():
    with pytest.raises(UserError):
        ocr.read_receipt([])


def test_za_duzo_zdjec():
    with pytest.raises(UserError):
        ocr.read_receipt([receipt.Photo(b"", FULL)] * (receipt.MAX_PHOTOS + 1))


def test_brak_tesseracta_to_blad_uzytkownika(monkeypatch):
    monkeypatch.setattr(ocr, "available", lambda: False)
    with pytest.raises(UserError, match="Tesseract"):
        ocr.read_photo(_photo(RECEIPT))


def test_blad_tesseracta_to_blad_uzytkownika(monkeypatch):
    def boom(*a, **k):
        raise ocr.pytesseract.TesseractError(1, "boom")
    monkeypatch.setattr(ocr, "available", lambda: True)
    monkeypatch.setattr(ocr.pytesseract, "image_to_data", boom)
    with pytest.raises(UserError):
        ocr.read_photo(_photo(RECEIPT))


# --- prawdziwy tesseract -----------------------------------------------------------------------
@needs_tesseract
def test_odczyt_syntetycznego_paragonu():
    page = ocr.read_photo(_photo(RECEIPT))
    lines = page.text.splitlines()
    assert len(lines) == len(RECEIPT)
    for key in ("PARAGON FISKALNY", "Chleb żytni", "SUMA PLN 11,66", "Warszawa"):
        assert key in page.text
    assert "3,49" in page.text and "MLEKO 2%" in page.text
    assert page.width > 0 and page.height > 0
    assert all(w.conf >= 0 for w in page.words)
    # Linie rosną z numerem linii, a słowa mają dodatnie rozmiary.
    assert [w.line for w in page.words] == sorted(w.line for w in page.words)
    assert all(w.width > 0 and w.height > 0 for w in page.words)


@needs_tesseract
def test_polskie_znaki():
    page = ocr.read_photo(_photo(["PARAGON FISKALNY", "ŻÓŁĆ GĘŚLĄ JAŹŃ", "zażółć gęślą jaźń", "SUMA PLN 1,00", "Karta 1,00", "Dziękujemy"]))
    assert "ŻÓŁĆ" in page.text and "zażółć" in page.text


@needs_tesseract
def test_numer_z_prawdziwego_ocr():
    result = ocr.read_receipt([_photo(RECEIPT)])
    assert result.receipt_number == "1234"
    assert result.number_confidence >= 0.7


@needs_tesseract
def test_read_receipt_format_markdown():
    first = _photo(RECEIPT[:7])
    second = _photo(RECEIPT[6:])        # zakładka: dwie ostatnie linie pierwszego zdjęcia
    result = ocr.read_receipt([first, second])
    assert result.markdown.startswith("<!-- zdjęcie 1 -->\n")
    assert "\n\n<!-- zdjęcie 2 -->\n" in result.markdown
    assert "<!--" not in result.text
    assert result.text.count("Woda 1,5L") == 1       # duplikat z zakładki usunięty
    assert "SUMA PLN 11,66" in result.text
    assert result.text.index("Chleb") < result.text.index("SUMA")


@needs_tesseract
def test_pusty_obraz_daje_pusty_tekst():
    img = Image.new("L", (400, 400), 240)
    buf = io.BytesIO()
    img.save(buf, "PNG")
    result = ocr.read_receipt([receipt.Photo(buf.getvalue(), FULL)])
    assert result.text.strip() == "" and result.receipt_number == ""


def test_available_zgodne_z_which(monkeypatch):
    monkeypatch.setattr(ocr.shutil, "which", lambda name: None)
    assert ocr.available() is False
    monkeypatch.setattr(ocr.shutil, "which", lambda name: "/usr/bin/tesseract")
    assert ocr.available() is True

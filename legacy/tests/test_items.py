from decimal import Decimal as D

import pytest

from app import items

BIEDRONKA = """\
JERONIMO MARTINS POLSKA S.A.
Biedronka nr 1234
ul. Przykładowa 5, 70-001 Szczecin
NIP 779-10-11-327
2026-10-08 14:32        #1234
PARAGON FISKALNY
Chleb żytni 1 x3,49 3,49A
MLEKO 2% 1L 2*2,99= 5,98 C
Rabat -1,00
Woda 1,5L 1 szt. x 2,19 2,19 A
Jabłka Szampion
0,452 x 4,99 2,26 C
SPRZEDAŻ OPODATKOWANA A 9,62
Suma PTU A 0,42
SUMA PLN 12,92
Karta płatnicza 12,92
"""

LIDL = """\
Lidl sp. z o.o. sp.k.
PARAGON FISKALNY
Masło extra 200g 6,49 B
Bułka kajzerka 1,20 A
Szynka z indyka
2 x 8,99 17,98 A
OPUST Szynka -0,50 A
Sprzedaż opodatkowana B 6,49
SUMA 25,17
"""

ZABKA_OCR = """\
Żabka Polska
PARAGON FISKALNY
Hot dog klasyczny 1 x 6,9O 6,9OA
Cola 0.5L 1 x 4.50 4.50 A
Baton Snickers 1 x 3,2O 3,2O A
SUMA PTU A 2,58
SUMA 14,60
"""

CASTORAMA = """\
CASTORAMA POLSKA SP. Z O.O.
PARAGON FISKALNY
Wkręty do drewna
4x40 op. 100 szt 2 x 12,99 25,98 A
Farba biała 5L 1 x 89,00 89,00 A
Taśma malarska 1 x 1 234,50 1 234,50 A
SPRZEDAŻ OPODATKOWANA A 1 349,48
SUMA PLN 1 349,48
"""

PALIWO = """\
ORLEN S.A. Stacja 4567
PARAGON FISKALNY
ON Verva 35,12 x 6,59 231,44 A
Kawa latte 1 x 9,90 9,90 A
Suma PTU A 45,10
DO ZAPŁATY 241,34
"""


def _pairs(p):
    return [(i.name, i.amount) for i in p.items]


def test_parse_amount():
    assert items.parse_amount("12,34") == D("12.34")
    assert items.parse_amount("12.34") == D("12.34")
    assert items.parse_amount("1 234,50") == D("1234.50")
    assert items.parse_amount("-1,00") == D("-1.00")
    assert items.parse_amount("1.234,50") == D("1234.50")
    assert items.parse_amount("12,3O zł") == D("12.30")
    assert items.parse_amount("5") == D("5.00")
    assert items.parse_amount("abc") is None
    assert items.parse_amount("") is None


def test_fmt_amount():
    assert items.fmt_amount(D("1234.5")) == "1234,50"
    assert items.fmt_amount(D("-0.001")) == "0,00"
    assert items.fmt_amount(D("0.005")) == "0,01"
    assert items.fmt_amount(D("-1")) == "-1,00"


def test_biedronka_rabat_i_nazwa_w_dwoch_liniach():
    p = items.parse(BIEDRONKA)
    assert _pairs(p) == [("Chleb żytni", D("3.49")), ("MLEKO 2% 1L", D("4.98")),
                         ("Woda 1,5L", D("2.19")), ("Jabłka Szampion", D("2.26"))]
    assert p.total == D("12.92") and p.consistent
    assert "Rabat" in p.items[1].raw


def test_lidl_bez_ilosci_i_opust():
    p = items.parse(LIDL, "receipt")
    assert _pairs(p) == [("Masło extra 200g", D("6.49")), ("Bułka kajzerka", D("1.20")),
                         ("Szynka z indyka", D("17.48"))]
    assert p.total == D("25.17") and p.consistent


def test_zabka_bledy_ocr():
    p = items.parse(ZABKA_OCR)
    assert _pairs(p) == [("Hot dog klasyczny", D("6.90")), ("Cola 0.5L", D("4.50")),
                         ("Baton Snickers", D("3.20"))]
    assert p.total == D("14.60") and p.consistent


def test_castorama_spacje_w_liczbach_i_nazwa_wieloliniowa():
    p = items.parse(CASTORAMA)
    assert p.items[0].amount == D("25.98")
    assert p.items[0].name.startswith("Wkręty do drewna 4x40")
    assert p.items[2].amount == D("1234.50")
    assert p.total == D("1349.48") and p.consistent


def test_stacja_paliw_do_zaplaty():
    p = items.parse(PALIWO)
    assert _pairs(p) == [("ON Verva", D("231.44")), ("Kawa latte", D("9.90"))]
    assert p.total == D("241.34") and p.consistent


def test_niespojne_gdy_suma_sie_nie_zgadza():
    p = items.parse(LIDL.replace("SUMA 25,17", "SUMA 30,00"))
    assert len(p.items) == 3 and p.total == D("30.00") and not p.consistent


def test_pusty_tekst():
    p = items.parse("")
    assert p.items == [] and p.total is None and not p.consistent
    assert not items.parse("PARAGON FISKALNY\nSUMA PLN 5,00").consistent


FAKTURA_BRUTTO = """\
<!-- strona 1 -->
Sprzedawca
Nazwa: Przykładowy Sprzedawca S.A.
NIP: 1234567890
Faktura podstawowa
FV/1/2026
Pozycje
Faktura wystawiona w cenach brutto w walucie PLN
Lp Nazwa towaru lub usługi
Cena 
jedn. 
brutto
Ilość Miara Stawka 
podatku
Wartość 
sprzedaży 
brutto
Wartość 
sprzedaży 
VAT
Indeks
1 Usługi transportu kolejowego Bilet Nr: AB12345678 
Warszawa Centr.-Świnoujście 518,15 1,00 szt 8% 518,15 38,38 AB1234567
8
2 Opłata dodatkowa 10,00 2,00 szt 23% 20,00 3,74 X1
Kwota należności ogółem:   538,15 PLN
Podsumowanie stawek podatku
"""

FAKTURA_NETTO = """\
Lp Indeks | Nazwa Ilość Cena netto Wartość netto Stawka VAT
1. F10B | Sztuczna krew 1 l 2 szt 34,59 69,18 23%
2. K20 | Peruka 1 szt 100,00 100,00 23%
Razem netto 169,18
Wartość brutto 208,09
"""

FAKTURA_NETTO_VAT_BRUTTO = """\
Lp Nazwa towaru Ilość j.m. Cena netto Wartość netto Stawka VAT Kwota VAT Wartość brutto
1 Papier A4 5 ryza 20,00 100,00 23% 23,00 123,00
2 Toner 1 szt 200,00 200,00 23% 46,00 246,00
Razem: 300,00 69,00 369,00
Do zapłaty: 369,00 PLN
"""


def test_faktura_brutto_z_zawinieciem_wiersza():
    p = items.parse(FAKTURA_BRUTTO)
    assert _pairs(p) == [("Usługi transportu kolejowego Bilet Nr: AB12345678 Warszawa Centr.-Świnoujście",
                          D("518.15")), ("Opłata dodatkowa", D("20.00"))]
    assert p.total == D("538.15") and p.consistent


def test_faktura_netto_przeliczana_na_brutto_wg_sumy():
    p = items.parse(FAKTURA_NETTO, "invoice")
    assert p.items[0].name == "Sztuczna krew 1 l"
    assert [i.amount for i in p.items] == [D("85.09"), D("123.00")]
    assert p.total == D("208.09") and p.consistent


def test_faktura_netto_vat_brutto():
    p = items.parse(FAKTURA_NETTO_VAT_BRUTTO)
    assert [i.amount for i in p.items] == [D("123.00"), D("246.00")]
    assert p.total == D("369.00") and p.consistent


def test_auto_rozpoznaje_rodzaj():
    assert items.parse(LIDL).consistent
    assert items.parse(FAKTURA_NETTO_VAT_BRUTTO).consistent


# --- linie, które nigdy nie są pozycjami ------------------------------------------------------
JUNK = [
    "PTU A 23%", "PTU B 8%", "Suma PTU A", "SUMA PTU", "SUMA", "SUMA PLN", "RAZEM", "Razem PLN",
    "SPRZEDAŻ OPODATKOWANA A", "SPRZEDAZ OPODATK0WANA B", "SPRZEDAZ OPOOATKOWANA A",
    "Sprzedaż zwolniona", "DO ZAPŁATY", "Do zaplaty PLN", "RESZTA", "Reszta", "GOTÓWKA", "Gotowka",
    "KARTA", "Karta płatnicza", "KARTA KREDYTOWA", "PŁATNOŚĆ", "Płatność kartą", "WPŁATA",
    "NIP 123-456-78-90", "KASJER 3", "Kasjer: Anna", "NR SYS. 12345", "Nr sys 5", "PARAGON FISKALNY",
    "NIEFISKALNY", "5UMA PTU", "VAT 23%", "Forma płatności", "Zaokrąglenie",
]
REAL = [
    "Sumak mielony", "Vatrushka", "Karta podarunkowa", "Razem w drodze", "Reszta ciasta",
    "Ptasie mleczko", "Kasza gryczana", "Paragon papier do kasy", "Gotowane buraki", "Forma do ciasta",
    "Nip-nap zabawka", "Płatki owsiane", "Do zapalenia", "Sprzedawca mleka", "Mleko 2%",
]


@pytest.mark.parametrize("line", JUNK)
def test_is_junk_line_rejects_non_items(line):
    assert items.is_junk_line(line)


@pytest.mark.parametrize("line", REAL)
def test_is_junk_line_keeps_real_products(line):
    assert not items.is_junk_line(line)


def test_parser_drops_tax_and_payment_lines_even_with_garbled_markers():
    text = """SKLEP ABC
PARAGON FISKALNY
Chleb 1 x3,49 3,49A
Mleko 2,99 C
SPRZEDAZ OPOOATKOWANA A 9,62
PTU A 23% 1,80
5UMA PTU 1,80
SUMA PLN 6,48
Karta płatnicza 6,48
Reszta 0,00
"""
    res = items.parse(text, "receipt")
    assert [i.name for i in res.items] == ["Chleb", "Mleko"]
    assert res.total == D("6.48") and res.consistent


def test_parser_without_start_marker_and_with_real_lookalikes():
    text = """Sumak mielony 5,00 A
Karta podarunkowa 50,00 B
Vatrushka 4,00 A
PTU A 23% 1,80
SUMA 59,00
"""
    res = items.parse(text, "receipt")
    assert [i.name for i in res.items] == ["Sumak mielony", "Karta podarunkowa", "Vatrushka"]
    assert res.consistent

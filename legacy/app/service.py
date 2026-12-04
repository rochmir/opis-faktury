"""Logika generowania opisu — odpowiednik ``generator/ui/app.py`` bez interfejsu.

Ustawienia, słownik opisów i baza CSV są osobne dla każdego użytkownika
(``profiles.Profile``); każdy profil ma własną blokadę.
"""
from __future__ import annotations

import io
import re
import shutil
import threading
import urllib.parse
import urllib.request
from dataclasses import dataclass
from datetime import date

from pypdf import PdfReader, PdfWriter
from pypdf.errors import PyPdfError

from .core.descriptions import record_usage, sorted_descriptions
from .core.latexgen import CategoryRow, DocumentContext, OptionValue, build_tex, compile_pdf, error_tail
from .core.matheval import safe_eval, to_amount
from .core.paths import make_compile_workdir, resource_path
from .profiles import Profile

CATEGORIES = [
    ("Wyposażenie", "WYP", "WYPOSAŻENIE ZAKUPIONO W CELU: "),
    ("Materiały", "MAT", "MATERIAŁY ZAKUPIONO I ZUŻYTO W CELU: "),
    ("Wyżywienie", "ZYW", "WYŻYWIENIE ZAKUPIONO I ZUŻYTO W CELU: "),
    ("Usługi", "USL", "USŁUGI ZAKUPIONO I ZUŻYTO W CELU: "),
    ("Transport", "TRANS", "TRANSPORT ZAKUPIONO I ZUŻYTO W CELU: "),
    ("Czynsz, energia", "CZY", "CZYNSZ / ENERGIA W CELU: "),
    ("Ubezpieczenia", "UBE", "UBEZPIECZENIA W CELU: "),
    ("Wynagrodzenia", "WYN", "WYNAGRODZENIA W CELU: "),
    ("Składki", "SKL", "SKŁADKI W CELU: "),
    ("Delegacje", "DEL", "DELEGACJE W CELU: "),
    ("Inne", "INNE", "INNE W CELU: "),
    ("Kaucja", "KAC", "KAUCJA:"),
]
CATEGORY_TEXT = {key: text for _label, key, text in CATEGORIES}
CATEGORY_LABELS = {key: label for label, key, _text in CATEGORIES}

FORMA_ZWROTU = ["gotówką", "prywatną kartą", "przelewem priv", "nie dotyczy"]
FORMA_KOREKTY = ["gotówką", "kartą", "przelewem", "nie dotyczy"]

# Pola edytowalne w ustawieniach przez stronę.
# Inne klucze w starych plikach ustawień (np. dawne „ksef”) są ignorowane.
SETTINGS_KEYS = ("unit", "arkusz", "refundacja", "forma_zwrotu", "forma_korekty",
                 "kwota_15", "zaksiegowano", "zawyżona", "poz_bank", "buyer_id")

MAX_INVOICE_BYTES = 25 * 1024 * 1024
MAX_CSV_BYTES = 5 * 1024 * 1024   # CSV pobierany z arkusza Google
MAX_PARALLEL_COMPILES = 2


class UserError(Exception):
    """Błąd po stronie danych wejściowych — trafia do użytkownika jako 400."""


class CompileError(Exception):
    def __init__(self, log_tail: str):
        super().__init__("Błąd kompilacji LaTeX.")
        self.log_tail = log_tail


@dataclass
class CategoryInput:
    key: str
    cel: str
    kwota: str


@dataclass
class DocumentInput:
    unit: str
    invoice_number: str = ""
    categories: list[CategoryInput] | None = None
    uwagi: str = ""
    refundacja: str = "Nie dotyczy"
    forma_zwrotu: str = "nie dotyczy"
    data_wplywu: date | None = None
    forma_korekty: str = "nie dotyczy"
    kwota_15: str = "nie dotyczy"
    zaksiegowano: str = ""
    zawyzona: str = "nie dotyczy"
    poz_bank: str = "nie dotyczy"


class GeneratorService:
    def __init__(self) -> None:
        self._compile_slots = threading.BoundedSemaphore(MAX_PARALLEL_COMPILES)

    # --- odczyt ---------------------------------------------------------------
    def meta(self, p: Profile) -> dict:
        with p.lock:
            cfg = p.config
            return {
                "categories": [
                    {"key": key, "label": label, "text": text,
                     "descriptions": sorted_descriptions(cfg, key)}
                    for label, key, text in CATEGORIES
                ],
                "forma_zwrotu": FORMA_ZWROTU,
                "forma_korekty": FORMA_KOREKTY,
                "recent_units": list(cfg.get("recent_units", [])) or [cfg.get("unit", "")],
                "defaults": {k: cfg.get(k, "") for k in SETTINGS_KEYS if k != "arkusz"},
                "last_update": cfg.get("last_update", "Nigdy"),
                "invoice_count": len(p.db.entries),
            }

    def settings(self, p: Profile) -> dict:
        with p.lock:
            data = {k: p.config.get(k, "") for k in SETTINGS_KEYS}
            data["last_update"] = p.config.get("last_update", "Nigdy")
            return data

    def update_settings(self, p: Profile, changes: dict) -> dict:
        buyer_id = changes.get("buyer_id")
        if buyer_id:
            from . import buyers  # późny import: buyers korzysta z UserError stąd
            if buyers.get(str(buyer_id).strip()) is None:
                raise UserError("Wybrany nabywca nie istnieje.")
        with p.lock:
            for key, value in changes.items():
                if key in SETTINGS_KEYS and value is not None:
                    p.config[key] = str(value).strip()
            if p.config.get("forma_zwrotu") not in FORMA_ZWROTU:
                p.config["forma_zwrotu"] = "nie dotyczy"
            if p.config.get("forma_korekty") not in FORMA_KOREKTY:
                p.config["forma_korekty"] = "nie dotyczy"
            p.config.save()
        return self.settings(p)

    def search_invoices(self, p: Profile, text: str, limit: int = 30) -> list[dict]:
        with p.lock:
            return [{"nr": nr, "link": p.db.link_for(nr)} for nr in p.db.search(text, limit)]

    # --- baza CSV (z arkusza Google) ----------------------------------------------
    def import_csv(self, p: Profile, data: bytes) -> int:
        if len(data) > MAX_CSV_BYTES:
            raise UserError("Plik CSV jest za duży.")
        with p.lock:
            try:
                return p.db.import_bytes(data, p.config)
            except (ValueError, UnicodeDecodeError) as exc:
                raise UserError(f"Nie udało się zaimportować CSV: {exc}") from exc

    def sync_from_sheet(self, p: Profile) -> int:
        with p.lock:
            url = sheet_export_url(p.config.get("arkusz", ""))
        req = urllib.request.Request(url, headers={"User-Agent": "GeneratorOpisuFV"})
        try:
            with urllib.request.urlopen(req, timeout=20) as resp:  # noqa: S310 — host sprawdzony
                data = resp.read(MAX_CSV_BYTES + 1)
        except Exception as exc:
            raise UserError(f"Nie udało się pobrać arkusza: {exc}") from exc
        return self.import_csv(p, data)

    # --- generowanie ------------------------------------------------------------
    def calc(self, expr: str) -> str:
        return safe_eval(expr)

    def _context(self, p: Profile, doc: DocumentInput) -> DocumentContext:
        unit = doc.unit.strip()
        if not unit:
            raise UserError("Podaj dane jednostki.")

        categories: list[CategoryRow] = []
        for cat in doc.categories or []:
            if cat.key not in CATEGORY_TEXT:
                raise UserError(f"Nieznana kategoria: {cat.key}")
            categories.append(CategoryRow(CATEGORY_TEXT[cat.key], cat.cel.strip(), to_amount(cat.kwota)))

        refund = doc.refundacja.strip()
        forma_zwrotu = doc.forma_zwrotu
        if not refund or refund.lower() == "nie dotyczy":
            forma_zwrotu = "nie dotyczy"
        if forma_zwrotu not in FORMA_ZWROTU:
            raise UserError("Niepoprawna forma zapłaty.")
        if doc.forma_korekty not in FORMA_KOREKTY:
            raise UserError("Niepoprawna forma korekty.")

        # Jak w wersji desktopowej: domyślnie suma zaznaczonych kategorii.
        total = sum(float(c.kwota.replace(",", ".")) for c in categories if _is_number(c.kwota))
        total_txt = f"{total:.2f}".replace(".", ",")
        zaksiegowano = safe_eval(doc.zaksiegowano.strip() or total_txt)
        kwota_15 = safe_eval(doc.kwota_15)
        zawyzona = safe_eval(doc.zawyzona)

        options = [
            OptionValue("__FORMA_ZWROTU__", forma_zwrotu),
            OptionValue("__DATA_WPLYWU__", (doc.data_wplywu or date.today()).isoformat()),
            OptionValue("__FORMA_KOREKTY__", doc.forma_korekty),
            OptionValue("__KWOTA_15__", kwota_15, is_amount=True),
            OptionValue("__KWOTA_DOK__", zaksiegowano, is_amount=True),
            OptionValue("__KWOTA_BANK__", zawyzona, is_amount=True),
            OptionValue("__POZ_BANK__", doc.poz_bank),
        ]

        # Na stronie zostają tylko pola opcjonalne zmienione względem wartości domyślnych.
        blocks: set[str] = set()
        if _is_set(forma_zwrotu):
            # Zwrot gotówką dotyczy tylko zakupu z prywatnych środków.
            blocks |= {"FORMA_ZWROTU", "ZWROT_GOTOWKA"}
        if doc.data_wplywu is not None and doc.data_wplywu != date.today():
            blocks.add("DATA_WPLYWU")
        if _is_set(doc.forma_korekty):
            blocks.add("FORMA_KOREKTY")
        if _is_set(kwota_15):
            blocks.add("KWOTA_15")
        if zaksiegowano.strip() != total_txt:
            blocks.add("KWOTA_DOK")
        if _is_set(zawyzona) or _is_set(doc.poz_bank):
            blocks.add("KWOTA_BANK")

        with p.lock:
            p.config.push_recent_unit(unit)
            for cat in doc.categories or []:
                record_usage(p.config, cat.key, cat.cel)
            p.config.save()

        return DocumentContext(unit=unit, categories=categories, uwagi=doc.uwagi.strip(),
                               refundacja=refund, options=options,
                               optional_blocks=blocks)

    def generate(self, p: Profile, doc: DocumentInput, invoice_pdf: bytes | None,
                 receipt_pdf: bytes | None = None) -> tuple[bytes, str]:
        """Zwróć ``(pdf, nazwa_pliku)``: skan paragonu + faktura (jeśli podane) + strona opisu.

        ``receipt_pdf`` to gotowa strona z ``receipt.scan_page`` (zdjęcia paragonu).
        """
        if invoice_pdf is not None:
            check_invoice_pdf(invoice_pdf)

        with open(resource_path("main.tex"), "r", encoding="utf-8") as fh:
            template = fh.read()
        tex_source = build_tex(template, self._context(p, doc))

        workdir = make_compile_workdir()
        try:
            with self._compile_slots:
                ok, pdf_path, log = compile_pdf(tex_source, workdir)
            if not ok:
                raise CompileError(error_tail(log))

            writer = PdfWriter()
            if receipt_pdf:
                writer.append(io.BytesIO(receipt_pdf))
            if invoice_pdf:
                reader = open_pdf(invoice_pdf)
                try:
                    writer.append(reader)
                except (PyPdfError, ValueError) as exc:
                    raise UserError(f"Nie udało się odczytać PDF faktury: {exc}") from exc
            writer.append(str(pdf_path))
            out = io.BytesIO()
            writer.write(out)
            writer.close()
        finally:
            shutil.rmtree(workdir, ignore_errors=True)

        return out.getvalue(), output_filename(doc.invoice_number)


def check_invoice_pdf(data: bytes) -> None:
    """Rozmiar i nagłówek ``%PDF-`` przesłanego pliku faktury (inaczej ``UserError``)."""
    if len(data) > MAX_INVOICE_BYTES:
        raise UserError("Plik faktury jest za duży (limit 25 MB).")
    if not data.lstrip()[:5] == b"%PDF-":
        raise UserError("Przesłany plik nie jest PDF-em.")


def open_pdf(data: bytes) -> PdfReader:
    """PDF faktury → ``PdfReader``, odszyfrowany, jeśli trzeba.

    Programy księgowe często szyfrują PDF (AES) z pustym hasłem do otwarcia — blokują tylko
    edycję. Taki plik odszyfrowujemy; PDF wymagający hasła do otwarcia → ``UserError``.
    """
    try:
        reader = PdfReader(io.BytesIO(data))
        if reader.is_encrypted and not reader.decrypt(""):
            raise UserError("PDF faktury jest zabezpieczony hasłem. Zapisz go bez hasła i wgraj ponownie.")
        len(reader.pages)  # wymusza odczyt struktury — błąd tu, a nie przy łączeniu
    except (PyPdfError, ValueError) as exc:
        raise UserError(f"Nie udało się odczytać PDF faktury: {exc}") from exc
    return reader


def pdf_pages(data: bytes) -> list[str]:
    """Tekst kolejnych stron PDF (pusty dla skanu bez warstwy tekstu). Błąd odczytu → ``UserError``."""
    reader = open_pdf(data)
    try:
        return [(page.extract_text() or "").strip() for page in reader.pages]
    except Exception as exc:  # uszkodzony strumień strony itp.
        raise UserError(f"Nie udało się odczytać tekstu z PDF: {exc}") from exc


def pdf_text(data: bytes) -> str:
    """Cały tekst PDF (strony oddzielone pustą linią); wspólny dla zbioru danych i AI."""
    return "\n\n".join(pdf_pages(data))


def _is_set(value: str | None) -> bool:
    """Czy pole opcjonalne ma wartość inną niż pusta / „nie dotyczy”."""
    return bool(value and value.strip() and value.strip().lower() != "nie dotyczy")


def _is_number(text: str) -> bool:
    try:
        float(text.replace(",", "."))
        return True
    except ValueError:
        return False


def output_filename(invoice_number: str) -> str:
    nr = (invoice_number or "").strip()
    if not nr:
        return "Gotowy_Opis_Faktury-opisana.pdf"
    safe = re.sub(r'[\\/:*?"<>|\x00-\x1f]', "-", nr).strip(" .-") or "faktura"
    return f"{safe[:120]}-opisany.pdf"


_SHEET_ID = re.compile(r"/spreadsheets/d/([A-Za-z0-9_-]+)")


def sheet_export_url(sheet_url: str) -> str:
    """Link do arkusza Google → link eksportu CSV. Tylko docs.google.com (bez SSRF)."""
    parsed = urllib.parse.urlparse((sheet_url or "").strip())
    if parsed.scheme != "https" or parsed.hostname != "docs.google.com":
        raise UserError("W ustawieniach podaj link do arkusza Google (https://docs.google.com/...).")
    match = _SHEET_ID.search(parsed.path)
    if not match:
        raise UserError("Nie rozpoznano identyfikatora arkusza w linku.")
    query = {"format": "csv"}
    gid = urllib.parse.parse_qs(parsed.query).get("gid") or re.findall(r"gid=(\d+)", parsed.fragment)
    if gid:
        query["gid"] = gid[0]
    return f"https://docs.google.com/spreadsheets/d/{match.group(1)}/export?{urllib.parse.urlencode(query)}"

"""Zbieranie danych faktur i opisów (tylko za zgodą użytkownika).

Każde wygenerowanie opisu zapisuje jeden plik Markdown w
``DATA_DIR/uzytkownicy/<e-mail>/zbior/``: dane z formularza + tekst odczytany z PDF faktury.
Obok każdego pliku .md powstaje plik .json o tej samej nazwie — ten sam zapis w postaci
maszynowej (zbiór do oceny i uczenia podpowiedzi AI, patrz ``dataset_records``).
Samego pliku PDF nie zapisujemy nigdzie — tekst jest wyciągany z bajtów w pamięci.
"""
from __future__ import annotations

import json
import logging
from collections.abc import Iterator
from datetime import datetime
from pathlib import Path

from . import profiles, service, users

log = logging.getLogger("opisfv.collect")

COLLECT_DIRNAME = "zbior"
MAX_TEXT_CHARS = 200_000

NOTICE = (
    "Dane faktur (tekst odczytany z PDF) i ich opisów są zbierane na potrzeby rozwijania "
    "aplikacji. Trafiają do Twojego folderu jako pliki tekstowe (.md). Pliki PDF nie są "
    "nigdzie przechowywane. Zgodę możesz w każdej chwili wycofać w „Moje konto”."
)


def user_dir(email: str) -> Path:
    return profiles.user_dir(email) / COLLECT_DIRNAME


def _pages(pdf: bytes) -> list[str]:
    try:
        return service.pdf_pages(pdf)
    except Exception as exc:  # uszkodzony PDF, PDF z hasłem itp.
        return [f"(nie udało się odczytać tekstu: {exc})"]


def _invoice_text(pages: list[str]) -> str:
    return "\n\n".join(f"<!-- strona {i} -->\n{text}" for i, text in enumerate(pages, 1))[:MAX_TEXT_CHARS]


def _cell(text: str) -> str:
    return str(text).replace("|", "\\|").replace("\n", " ")


def _ocr_markdown(categorization: dict | None) -> str:
    """Tekst paragonu z OCR (z rozpoznania pozycji), jeśli rozpoznanie szło ze zdjęć."""
    if categorization and categorization["output"].get("source") == "receipt_ocr":
        return (categorization.get("input_text") or "")[:MAX_TEXT_CHARS]
    return ""


def render(email: str, doc: dict, invoice_pdf: bytes | None, when: datetime,
           pages: list[str] | None = None, categorization: dict | None = None,
           items: list[dict] | None = None) -> str:
    lines = [
        f"# Opis faktury {doc.get('invoice_number') or '(bez numeru)'}",
        "",
        f"- Użytkownik: {email}",
        f"- Wygenerowano: {when:%Y-%m-%d %H:%M:%S}",
        f"- Jednostka: {doc.get('unit', '')}",
        f"- Numer faktury: {doc.get('invoice_number', '')}",
        "",
        "## Cel zakupu",
        "",
        "| Kategoria | Opis celu | Kwota |",
        "|---|---|---|",
    ]
    for cat in doc.get("categories") or []:
        lines.append(f"| {_cell(cat.get('key', ''))} | {_cell(cat.get('cel', ''))} | {_cell(cat.get('kwota', ''))} |")
    lines += ["", "## Pozostałe pola", ""]
    for key in ("uwagi", "refundacja", "forma_zwrotu", "data_wplywu", "forma_korekty",
                "kwota_15", "zaksiegowano", "zawyzona", "poz_bank"):
        value = doc.get(key)
        if value not in (None, ""):
            lines.append(f"- {key}: {value}")
    lines += ["", "## Tekst faktury", ""]
    if invoice_pdf:
        lines += ["```text", _invoice_text(pages if pages is not None else _pages(invoice_pdf)), "```"]
    else:
        lines.append("(bez pliku faktury)")
    ocr_text = _ocr_markdown(categorization)
    if ocr_text:
        lines += ["", "## Tekst paragonu (OCR)", "", "```text", ocr_text, "```"]
    if items:
        lines += ["", "## Pozycje", "", "| Nazwa | Kwota | Kategoria |", "|---|---|---|"]
        for it in items:
            lines.append(f"| {_cell(it.get('name', ''))} | {_cell(it.get('amount', ''))} | "
                         f"{_cell(it.get('category') or '(nieprzypisane)')} |")
    return "\n".join(lines) + "\n"


def _norm(number: str) -> str:
    return " ".join(str(number).split()).casefold()


def sidecar(doc: dict, pages: list[str] | None, suggestion: dict | None, when: datetime,
            categorization: dict | None = None, items: list[dict] | None = None) -> dict:
    """Rekord zbioru: wejście (tekst), etykiety (to, co wpisał użytkownik) i ocena podpowiedzi AI."""
    text = "\n\n".join(pages)[:MAX_TEXT_CHARS] if pages else ""
    source = "pdf_text" if text.strip() else "none"
    if suggestion and suggestion.get("task") != "invoice_number":
        suggestion = None   # id rozpoznania pozycji podane jako podpowiedź numeru — ignorujemy
    ocr_text = _ocr_markdown(categorization)
    if source == "none" and ocr_text:
        text, source = ocr_text, "receipt_ocr"
    if suggestion and source == "none":
        # Wklejony tekst z podpowiedzi; skan wysłany do AI jako PDF zostawia wejście bez tekstu.
        text = suggestion.get("input_text") or ""
        source = suggestion["source"] if text or suggestion["source"] == "pdf_inline" else "none"
    record = {
        "schema": 1,
        "created": when.isoformat(timespec="seconds"),
        "input": {"source": source, "text": text},
        "labels": {**doc, "items": items} if items else doc,
        "ai": {},
    }
    if categorization:
        out = categorization["output"]
        record["ai"]["categorize"] = {
            "suggestions": [{k: it.get(k) for k in ("name", "amount", "category", "suggested", "confidence", "method")}
                            for it in out.get("items", [])],
            "model": categorization["model"] if out.get("ai_used") else None,
            "extraction": out.get("extraction", ""),
            "source": out.get("source", ""),
        }
    if suggestion:
        out = suggestion["output"]
        record["ai"][suggestion["task"]] = {
            "suggested": out.get("invoice_number", ""),
            "document_type": out.get("document_type", ""),
            "confidence": out.get("confidence", 0.0),
            "model": suggestion["model"],
            "accepted": _norm(out.get("invoice_number", "")) == _norm(doc.get("invoice_number", "")),
        }
    return record


def save(email: str, doc: dict, invoice_pdf: bytes | None, suggestion: dict | None = None,
         categorization: dict | None = None, items: list[dict] | None = None) -> Path | None:
    """Zapisz plik .md i obok niego .json. Błąd zapisu nie może zepsuć generowania — tylko log.

    ``suggestion`` — podpowiedź AI powiązana z tym opisem (``ai.get_suggestion``), jeśli jest.
    ``categorization`` — rozpoznanie pozycji (``ai.get_suggestion`` dla ``categorization_id``),
    ``items`` — pozycje końcowe z formularza (dodawane do ``labels.items``).
    """
    try:
        when = datetime.now()
        folder = user_dir(email)
        folder.mkdir(parents=True, exist_ok=True)
        stem = f"{when:%Y-%m-%d_%H%M%S}_{profiles.safe_name(doc.get('invoice_number') or 'bez-numeru', 80)}"
        pages = _pages(invoice_pdf) if invoice_pdf else None
        path = folder / f"{stem}.md"
        path.write_text(render(email, doc, invoice_pdf, when, pages, categorization, items), encoding="utf-8")
        record = sidecar(doc, pages, suggestion, when, categorization, items)
        (folder / f"{stem}.json").write_text(
            json.dumps(record, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        return path
    except Exception:
        log.exception("Nie udało się zapisać danych do zbioru (%s)", email)
        return None


def dataset_records() -> Iterator[dict]:
    """Rekordy zbioru (pliki .json) kont, które mają teraz włączoną zgodę — dla eksportu admina."""
    for account in users.all_users():
        if account.get("collect") is not True:
            continue
        folder = user_dir(account["email"])
        for path in sorted(folder.glob("*.json")) if folder.exists() else []:
            try:
                yield json.loads(path.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                log.warning("Pominięto uszkodzony rekord zbioru: %s", path.name)


def delete_user_data(email: str) -> None:
    """Usuń konto z dysku: zbiór razem z ustawieniami, bazą i historią."""
    profiles.drop(email)

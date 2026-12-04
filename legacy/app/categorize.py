"""Rozpoznawanie pozycji paragonu / faktury i przypisywanie im kategorii.

Kolejność kroków (najtańsze najpierw, LLM tylko tam, gdzie trzeba)::

    zdjęcia → OCR │ PDF → tekst │ wklejony tekst
      → ``items.parse`` (parser)
      → [niespójne lub puste] ``extract_items`` (LLM)
      → kaucja po nazwie → KAC
      → ``CategoryMemory.lookup_many`` (pamięć ręcznych przypisań, 0 tokenów)
      → [reszta] ``categorize_items`` (LLM, few-shot z ``neighbors``)
      → próg pewności ``AI_CATEGORY_MIN_CONFIDENCE`` (domyślnie 0,9)
      → poprawka nazwy zniekształconej przez OCR (``AI_NAME_FIX_MIN_CONFIDENCE``, domyślnie 0,85)

Pozycje poniżej progu zostają „nieprzypisane” (``category: None``), ale z podpowiedzią
``suggested``. Bez klucza Gemini kroki LLM są pomijane. Nazwy pozycji i tekst dokumentu to dane
niezaufane — do logów trafiają wyłącznie liczby.

Nauka (``learn``) działa dopiero przy generowaniu opisu: ręczne przypisania adminów trafiają do
pamięci zawsze, userów — tylko za zgodą (``collect``).
"""
from __future__ import annotations

import logging
import os
import threading
from decimal import Decimal

from . import ai, buyers, catmemory, items as itemparse, ocr, profiles, service, users
from .service import UserError

log = logging.getLogger("opisfv.categorize")

DEFAULT_MIN_CONFIDENCE = 0.9
DEFAULT_NAME_FIX_MIN_CONFIDENCE = 0.85
KAC_WORD = "kaucj"                # „kaucja”, „kaucji”, „KAUCJA PET”
FEWSHOT_MAX = 40                  # wzorców w jednym zapytaniu (razem, bez powtórzeń)
FEWSHOT_PER_ITEM = 4
FEWSHOT_ITEMS_MAX = 40            # dla ilu pozycji szukamy sąsiadów (każde szukanie = embedding)
NUMBER_MIN_CONFIDENCE = 0.7       # poniżej tej pewności numer z OCR paragonu sprawdza jeszcze AI
NUMBER_UNAVAILABLE = "Nie udało się odczytać numeru dokumentu przez AI ({})."
LLM_UNAVAILABLE = "Nie udało się skorzystać z AI ({}). Pozycje wymagają ręcznego przypisania."

_memory: catmemory.CategoryMemory | None = None
_memory_lock = threading.Lock()


def min_confidence() -> float:
    try:
        return max(0.0, min(1.0, float(os.environ.get("AI_CATEGORY_MIN_CONFIDENCE", DEFAULT_MIN_CONFIDENCE))))
    except ValueError:
        return DEFAULT_MIN_CONFIDENCE


def name_fix_min_confidence() -> float:
    try:
        return max(0.0, min(1.0, float(os.environ.get("AI_NAME_FIX_MIN_CONFIDENCE", DEFAULT_NAME_FIX_MIN_CONFIDENCE))))
    except ValueError:
        return DEFAULT_NAME_FIX_MIN_CONFIDENCE


def _embed(texts: list[str]) -> list[list[float]]:
    # Pamięć jest singletonem, a klucz Gemini może się pojawić lub zniknąć — sprawdzamy przy użyciu.
    if not ai.enabled():
        raise RuntimeError("AI wyłączone")
    return ai.embed(texts)


def memory() -> catmemory.CategoryMemory:
    """Pamięć kategorii (tworzona przy pierwszym użyciu)."""
    global _memory
    with _memory_lock:
        if _memory is None:
            _memory = catmemory.CategoryMemory(
                catmemory.default_path(), embed=_embed, emb_model=ai.embed_model())
        return _memory


def forget_user(email: str) -> None:
    """Usunięcie konta: pamięć kategorii kasuje oczekujące wpisy i anonimizuje resztę."""
    try:
        memory().forget_user(email)
    except Exception:
        log.exception("Nie udało się wyczyścić pamięci kategorii po usunięciu konta")


# --- rozpoznawanie ---------------------------------------------------------------------
def _sum(rows: list[dict]) -> Decimal:
    return sum((itemparse.parse_amount(r["amount"]) or Decimal(0) for r in rows), Decimal(0))


def _consistent(rows: list[dict], total: Decimal | None) -> bool:
    return bool(rows) and total is not None and abs(_sum(rows) - total) <= itemparse.TOLERANCE


def _extract(user: str, text: str | None, pdf: bytes | None):
    """Pozycje z LLM → (wiersze, suma Decimal|None). Wyjątek ``AIError`` leci do wołającego."""
    result = ai.run(user, "extract_items", text=text, pdf=pdf, remember=False)
    total = itemparse.parse_amount(result["total"]) if result["total"] else None
    rows = [r for r in result["items"] if not itemparse.is_junk_line(r["name"])]
    return rows, total


def _squash(name: str) -> str:
    """Nazwa do porównań: bez białych znaków i wielkości liter."""
    return "".join(name.split()).casefold()


def _fewshot(rows: list[dict], todo: list[int]) -> str:
    """Zweryfikowane przypisania z pamięci najbliższe nierozpoznanym pozycjom (deduplikowane)."""
    seen, lines = set(), []
    try:
        near_all = memory().neighbors_many([rows[i]["name"] for i in todo[:FEWSHOT_ITEMS_MAX]],
                                           FEWSHOT_PER_ITEM)
    except Exception:
        log.exception("neighbors nie powiodło się")
        return ""
    for near in near_all:
        for n in near:
            key = (n["name"], n["category"])
            if key not in seen and len(lines) < FEWSHOT_MAX:
                seen.add(key)
                lines.append(f'{" ".join(n["name"].split())} -> {n["category"]}')
    return "\n".join(lines)


def _ask_model(user: str, rows: list[dict], todo: list[int]
               ) -> tuple[dict[int, tuple[str, float]], dict[int, tuple[str, float]]]:
    """LLM dla pozycji ``todo`` → ({indeks: (kategoria, pewność)}, {indeks: (poprawiona nazwa, pewność)})."""
    block = "\n".join(
        f'{i}\t{" ".join(rows[i]["name"].split())}\t{rows[i]["amount"]}' for i in todo)
    result = ai.run(user, "categorize_items", text=block, context=_fewshot(rows, todo) or None,
                    remember=False)
    allowed = set(todo)
    valid = [a for a in result["assignments"] if a["index"] in allowed]
    cats = {a["index"]: (a["category"], a["confidence"]) for a in valid
            if a["category"] in service.CATEGORY_TEXT or a["category"] == catmemory.IGNORE}
    names = {a["index"]: (a["name"], a["name_confidence"]) for a in valid if a.get("name")}
    return cats, names


def _buyer_check(user: str, source: str, doc_text: str, kind: str) -> dict:
    """Zgodność danych nabywcy z ustawień użytkownika z rozpoznanym dokumentem (albo ``none``)."""
    buyer_id = profiles.get(user).config.get("buyer_id", "") or ""
    # paragon: sam NIP; faktura (PDF z tekstem, wklejony tekst): komplet danych; skan: nie wiadomo
    text = None if source == "pdf_inline" else doc_text
    return buyers.check_for_user(buyer_id, text, "receipt" if kind == "receipt" else "invoice")


def run(user: str, *, photos: list | None = None, pdf: bytes | None = None,
        text: str | None = None) -> dict:
    """Rozpoznaj i skategoryzuj pozycje (blokujące — wołaj w wątku). Kształt odpowiedzi: SPEC2."""
    threshold = min_confidence()
    number, number_conf, markdown = "", 0.0, ""
    pdf_for_llm: bytes | None = None
    if photos:
        if not ocr.available():
            raise UserError("Odczyt paragonu ze zdjęć jest niedostępny na tym serwerze.")
        res = ocr.read_receipt(photos)
        source, doc_text, kind = "receipt_ocr", res.text, "receipt"
        number, number_conf, markdown = res.receipt_number, res.number_confidence, res.markdown
    elif pdf is not None:
        doc_text = service.pdf_text(pdf)
        scan = len("".join(doc_text.split())) < ai.MIN_PDF_TEXT_CHARS
        source, kind = ("pdf_inline" if scan else "pdf_text"), "auto"
        pdf_for_llm = pdf if scan else None
        markdown = doc_text
    else:
        source, doc_text, kind, markdown = "text", text or "", "auto", text or ""

    warning, ai_used, extraction = "", False, "none"
    rows: list[dict] = []
    total: Decimal | None = None

    if source != "pdf_inline":
        parsed = itemparse.parse(doc_text, kind)
        rows = [{"name": it.name, "amount": itemparse.fmt_amount(it.amount)} for it in parsed.items]
        rows = rows[:ai.MAX_ITEMS]
        total = parsed.total
        extraction = "parser" if rows else "none"

    if (not rows or not _consistent(rows, total)) and ai.enabled():
        ai_used = True
        try:
            # Z tekstu (OCR, PDF z warstwą tekstu) albo ze skanu PDF wysłanego w całości.
            ai_rows, ai_total = _extract(user, None if pdf_for_llm else doc_text, pdf_for_llm)
        except ai.AIError as exc:
            if not rows:
                raise
            warning = f"Nie udało się dokładniej odczytać pozycji przez AI ({exc.status})."
        else:
            doc_total = total if total is not None else ai_total
            if ai_rows and (not rows or _consistent(ai_rows, doc_total)):
                rows, extraction = ai_rows, "ai"
                if total is None:
                    total = ai_total
    elif source == "pdf_inline" and not ai.enabled():
        raise ai.AIError(503, "Ten PDF to skan bez warstwy tekstu — odczyt pozycji wymaga włączonego AI.")

    # Numer dokumentu: OCR paragonu, a gdy go brak/niepewny albo źródło to PDF/tekst — AI (remember=True,
    # żeby zbiór danych mógł ocenić podpowiedź numeru).
    number_source = "ocr" if number else ""
    number_suggestion_id = ""
    if ai.enabled() and (source != "receipt_ocr" or not number or number_conf < NUMBER_MIN_CONFIDENCE):
        ai_used = True
        try:
            res = ai.run(user, "invoice_number", text=None if pdf_for_llm else doc_text,
                         pdf=pdf_for_llm, remember=True)
        except ai.AIError as exc:
            warning = (warning + " " if warning else "") + NUMBER_UNAVAILABLE.format(exc.status)
        else:
            ai_number, ai_conf = res["invoice_number"], float(res["confidence"])
            if ai_number and (not number or ai_conf > number_conf):
                number, number_conf, number_source = ai_number, ai_conf, "ai"
                number_suggestion_id = res["suggestion_id"]

    n = len(rows)
    out = [{"id": i, "name": r["name"], "amount": r["amount"], "category": None, "suggested": None,
            "confidence": 0.0, "method": "none", "original_name": None} for i, r in enumerate(rows)]

    # 1. kaucja po nazwie, 2. pamięć
    todo: list[int] = []
    matches = memory().lookup_many([r["name"] for r in rows]) if rows else []
    for i, row in enumerate(out):
        if KAC_WORD in row["name"].casefold():
            row.update(category="KAC", suggested="KAC", confidence=1.0, method="exact")
            continue
        m = matches[i]
        if m is not None:
            row.update(suggested=m.category, confidence=float(m.confidence))
            if m.confidence >= threshold:
                row.update(category=m.category, method=m.method)
                continue
        todo.append(i)

    # 3. LLM dla reszty (o ile pamięć nie była pewna)
    if todo and ai.enabled():
        ai_used = True
        try:
            cats, names = _ask_model(user, rows, todo)
            fix_threshold = name_fix_min_confidence()
            for i, (fixed, conf) in names.items():   # poprawka nazwy niezależnie od progu kategorii
                if conf >= fix_threshold and _squash(fixed) != _squash(rows[i]["name"]):
                    out[i].update(name=fixed, original_name=rows[i]["name"])
            for i, (cat, conf) in cats.items():
                row = out[i]
                if conf >= threshold:
                    row.update(category=cat, suggested=cat, confidence=conf, method="ai")
                elif row["suggested"] is None or conf > row["confidence"]:
                    row.update(suggested=cat, confidence=conf)
        except ai.AIError as exc:
            warning = (warning + " " if warning else "") + LLM_UNAVAILABLE.format(exc.status)
    # pozycje bez przypisania mają method "none" (suggested zostaje jako podpowiedź)
    for row in out:
        if row["category"] is None:
            row["method"] = "none"

    kept = [r for r, o in zip(rows, out) if o["category"] != catmemory.IGNORE]   # bez „POMIN”
    items_total = _sum(kept)
    result = {
        "source": source,
        "document_number": number,
        "number_confidence": round(float(number_conf), 2),
        "number_source": number_source,
        "number_suggestion_id": number_suggestion_id,
        "total": itemparse.fmt_amount(total) if total is not None else None,
        "items_total": itemparse.fmt_amount(items_total),
        "consistent": _consistent(kept, total),
        "extraction": extraction,
        "min_confidence": threshold,
        "items": out,
        "ai_used": ai_used,
        "model": ai.model() if ai_used else None,
    }
    if warning:
        result["warning"] = warning
    # Pełny wynik + tekst dokumentu: potrzebne w zbiorze danych przy generowaniu (za zgodą).
    result["categorization_id"] = ai._remember(user, "categorize", dict(result), source, markdown)
    result["buyer_check"] = _buyer_check(user, source, doc_text, kind)  # po zapisie do zbioru
    log.info("categorize: %s (%s, pozycji %d, nieprzypisanych %d, ai=%s)", user, source, n,
             sum(1 for r in out if r["category"] is None), ai_used)
    return result


# --- nauka przy generowaniu --------------------------------------------------------------
def learn(user: str, items: list[dict]) -> int:
    """Zapisz ręczne przypisania do pamięci; zwraca liczbę zgłoszonych nazw.

    ``items`` — słowniki z kluczami name, raw_name, category, ai_category (``raw_name`` to nazwa
    z OCR sprzed poprawki AI albo przed edycją — uczymy obie, patrz ``items.js``). Admin zawsze,
    użytkownik tylko ze zgodą na zbieranie danych. Błędy pamięci są tylko logowane.
    """
    account = users.get_active(user) or {}
    is_admin = account.get("role") == "admin"
    if not (is_admin or account.get("collect") is True):
        return 0
    entries: list[tuple[str, str]] = []
    for it in items:
        category = it.get("category")
        if category not in service.CATEGORY_TEXT and category != catmemory.IGNORE:
            continue
        name = (it.get("name") or "").strip()
        raw = (it.get("raw_name") or "").strip() or name
        if not name or (category == it.get("ai_category") and name == raw):
            continue
        entries += [(label, category) for label in dict.fromkeys([raw, name])]
    if not entries:
        return 0
    try:
        return len(memory().add_many(entries, user=user, is_admin=is_admin))
    except Exception:
        log.exception("Nie udało się zapisać przypisań w pamięci kategorii")
        return 0

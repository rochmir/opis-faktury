"""Dane każdego użytkownika osobno: ``DATA_DIR/uzytkownicy/<e-mail>/``.

- ``ustawienia.json`` — ustawienia domyślne formularza, ostatnie jednostki,
  słownik opisów z licznikiem użyć (podpowiedzi), link do arkusza,
- ``baza.csv`` — własna baza faktur (numer → link),
- ``historia.json`` — historia wygenerowanych opisów (same dane formularza, bez PDF),
- ``zbior/`` — pliki .md zbierane za zgodą (patrz ``collect.py``).

Usunięcie konta usuwa cały folder.
"""
from __future__ import annotations

import json
import os
import re
import shutil
import threading
import uuid
from datetime import datetime
from pathlib import Path
from typing import Any

from .core.config import Config, default_config, dedup_recent_units
from .core.invoice_db import InvoiceDB
from .core.matheval import to_float
from .core.paths import data_dir

USERS_DIRNAME = "uzytkownicy"
HISTORY_LIMIT = 500


def safe_name(text: str, limit: int = 120) -> str:
    return re.sub(r"[^\w@.+-]+", "_", text, flags=re.UNICODE).strip("._")[:limit] or "x"


def user_dir(email: str) -> Path:
    return data_dir() / USERS_DIRNAME / safe_name(email.strip().lower())


def _write_json(path: Path, data: Any) -> None:
    tmp = f"{path}.tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(data, fh, indent=2, ensure_ascii=False)
    os.replace(tmp, path)


def _load_config(path: Path, unit: str) -> Config:
    data = default_config()
    if path.exists():
        try:
            with open(path, "r", encoding="utf-8") as fh:
                data.update(json.load(fh))
        except (OSError, ValueError):
            pass
    elif unit:
        # Nowe konto: jednostka z rejestracji zamiast domyślnej jednostki „Patrii”.
        data["unit"] = unit
        data["recent_units"] = [unit]
    data["recent_units"] = dedup_recent_units(data.get("recent_units", []))
    return Config(data, path)


class Profile:
    def __init__(self, email: str, unit: str = "") -> None:
        self.email = email
        self.dir = user_dir(email)
        self.dir.mkdir(parents=True, exist_ok=True)
        self.lock = threading.RLock()
        self.config = _load_config(self.dir / "ustawienia.json", unit)
        self.db = InvoiceDB(self.dir / "baza.csv")
        self.db.load()
        self._history_path = self.dir / "historia.json"

    # --- historia -------------------------------------------------------------
    def history(self) -> list[dict[str, Any]]:
        """Najnowsze na początku."""
        with self.lock:
            if not self._history_path.exists():
                return []
            try:
                with open(self._history_path, "r", encoding="utf-8") as fh:
                    return json.load(fh)
            except (OSError, ValueError):
                return []

    def add_history(self, doc: dict[str, Any], with_invoice: bool, filename: str) -> dict[str, Any]:
        total = sum(to_float(c.get("kwota", "")) or 0.0 for c in doc.get("categories") or [])
        entry = {
            "id": uuid.uuid4().hex[:12],
            "at": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
            "invoice_number": doc.get("invoice_number", ""),
            "unit": doc.get("unit", ""),
            "total": round(total, 2),
            "with_invoice": with_invoice,
            "filename": filename,
            "doc": doc,
        }
        with self.lock:
            items = [entry] + self.history()
            _write_json(self._history_path, items[:HISTORY_LIMIT])
        return entry

    def delete_history(self, entry_id: str | None = None) -> None:
        with self.lock:
            items = [] if entry_id is None else [e for e in self.history() if e.get("id") != entry_id]
            _write_json(self._history_path, items)

    # --- statystyki -------------------------------------------------------------
    def stats(self, category_labels: dict[str, str]) -> dict[str, Any]:
        with self.lock:
            desc = self.config.get("category_descriptions", {})
        return compute_stats(self.history(), category_labels, desc)


def _read_json_list(path: Path) -> list[dict[str, Any]]:
    try:
        with open(path, "r", encoding="utf-8") as fh:
            data = json.load(fh)
        return data if isinstance(data, list) else []
    except (OSError, ValueError):
        return []


def history_of(email: str) -> list[dict[str, Any]]:
    """Historia dowolnego użytkownika — bez tworzenia folderu, gdy go nie ma."""
    key = email.strip().lower()
    with _cache_lock:
        profile = _cache.get(key)
    if profile is not None:
        return profile.history()
    return _read_json_list(user_dir(key) / "historia.json")


def _group(items: list[dict[str, Any]], key_fn, label: str) -> list[dict[str, Any]]:
    groups: dict[str, dict[str, Any]] = {}
    for e in items:
        k = key_fn(e) or "—"
        g = groups.setdefault(k, {label: k, "count": 0, "sum": 0.0, "last": e["at"]})
        g["count"] += 1
        g["sum"] += e.get("total", 0.0)
        g["last"] = max(g["last"], e["at"])
    return sorted(({**g, "sum": round(g["sum"], 2)} for g in groups.values()), key=lambda g: -g["sum"])


def compute_stats(items: list[dict[str, Any]], category_labels: dict[str, str],
                  descriptions: dict[str, dict[str, int]] | None = None,
                  by_user: bool = False) -> dict[str, Any]:
    """Statystyki z listy wpisów historii (osobistej albo globalnej)."""
    items = sorted(items, key=lambda e: e["at"], reverse=True)
    by_cat: dict[str, dict[str, Any]] = {}
    desc_counts: dict[tuple[str, str], int] = {}
    for e in items:
        for c in (e.get("doc") or {}).get("categories") or []:
            key = c.get("key", "")
            b = by_cat.setdefault(key, {"key": key, "label": category_labels.get(key, key),
                                        "count": 0, "sum": 0.0})
            b["count"] += 1
            b["sum"] += to_float(c.get("kwota", "")) or 0.0
            text = (c.get("cel") or "").strip()
            if text and descriptions is None:
                desc_counts[(key, text)] = desc_counts.get((key, text), 0) + 1
    if descriptions is not None:
        # Osobiste: słownik podpowiedzi (liczy też użycia sprzed historii).
        desc_counts = {(cat, text): n for cat, texts in descriptions.items() for text, n in texts.items()}
    top = sorted(((n, cat, text) for (cat, text), n in desc_counts.items()), reverse=True)[:10]
    result = {
        "count": len(items),
        "sum": round(sum(e.get("total", 0.0) for e in items), 2),
        "with_invoice": sum(1 for e in items if e.get("with_invoice")),
        "first": items[-1]["at"] if items else None,
        "last": items[0]["at"] if items else None,
        "by_category": sorted(({**b, "sum": round(b["sum"], 2)} for b in by_cat.values()),
                              key=lambda b: -b["sum"]),
        "by_month": sorted(_group(items, lambda e: e["at"][:7], "month"),
                           key=lambda m: m["month"], reverse=True)[:12],
        "by_unit": _group(items, lambda e: (e.get("unit") or "").strip(), "unit"),
        "top_descriptions": [{"category": category_labels.get(cat, cat), "text": text, "count": n}
                             for n, cat, text in top],
    }
    if by_user:
        result["by_user"] = _group(items, lambda e: e.get("user", ""), "user")
        result["users"] = len({e.get("user") for e in items})
    return result


_cache: dict[str, Profile] = {}
_cache_lock = threading.Lock()


def get(email: str, unit: str = "") -> Profile:
    key = email.strip().lower()
    with _cache_lock:
        profile = _cache.get(key)
        if profile is None:
            profile = _cache[key] = Profile(key, unit)
        return profile


def drop(email: str) -> None:
    """Usuń wszystkie dane użytkownika (ustawienia, bazę, historię, zbiór)."""
    key = email.strip().lower()
    with _cache_lock:
        _cache.pop(key, None)
    shutil.rmtree(user_dir(key), ignore_errors=True)

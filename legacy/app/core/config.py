"""Konfiguracja aplikacji (``ustawienia.json``).

``Config`` zachowuje się jak słownik (``cfg["klucz"]``, ``cfg.get(...)``),
więc kod UI może z niego korzystać jak z dawnego ``self.config``.
"""
from __future__ import annotations

import json
import os
from typing import Any, Iterator

from .paths import config_path

MAX_RECENT_UNITS = 5


def default_config() -> dict[str, Any]:
    return {
        "unit": 'DLA HARCERZY Z V ŚDH "PATRIA" IM. POWSTAŃCZEJ POCZTY POLOWEJ',
        "recent_units": [],
        "arkusz": "",
        "last_update": "Nigdy",
        "refundacja": "Nie dotyczy",
        "forma_zwrotu": "nie dotyczy",
        "forma_korekty": "nie dotyczy",
        "kwota_15": "nie dotyczy",
        "zaksiegowano": "0,00",
        "zawyżona": "nie dotyczy",
        "poz_bank": "nie dotyczy",
        "theme": "light",
        "delete_source_pdf": False,
        "category_descriptions": {},
    }


def dedup_recent_units(units: list[str], limit: int = MAX_RECENT_UNITS) -> list[str]:
    """Usuń duplikaty (bez względu na wielkość liter / białe znaki), zachowaj kolejność."""
    seen: set[str] = set()
    result: list[str] = []
    for unit in units:
        if not isinstance(unit, str):
            continue
        text = unit.strip()
        key = text.casefold()
        if not text or key in seen:
            continue
        seen.add(key)
        result.append(text)
    return result[:limit]


class Config:
    def __init__(self, data: dict[str, Any], path: str | os.PathLike[str]):
        self._data = data
        self._path = os.fspath(path)

    # --- ładowanie / zapis -------------------------------------------------
    @classmethod
    def load(cls) -> "Config":
        path = config_path()
        data = default_config()
        if path.exists():
            try:
                with open(path, "r", encoding="utf-8") as fh:
                    data.update(json.load(fh))
            except Exception:
                data = default_config()
        cfg = cls(data, path)
        cfg._data["recent_units"] = dedup_recent_units(cfg._data.get("recent_units", []))
        return cfg

    def save(self) -> None:
        self._data["recent_units"] = dedup_recent_units(self._data.get("recent_units", []))
        # Zapis atomowy: plik tymczasowy + podmiana, żeby przerwany zapis
        # nie zostawił uszkodzonego JSON-a.
        tmp = f"{self._path}.tmp"
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump(self._data, fh, indent=4, ensure_ascii=False)
        os.replace(tmp, self._path)

    # --- interfejs słownikowy --------------------------------------------
    def get(self, key: str, default: Any = None) -> Any:
        return self._data.get(key, default)

    def __getitem__(self, key: str) -> Any:
        return self._data[key]

    def __setitem__(self, key: str, value: Any) -> None:
        self._data[key] = value

    def __contains__(self, key: object) -> bool:
        return key in self._data

    def __iter__(self) -> Iterator[str]:
        return iter(self._data)

    def setdefault(self, key: str, default: Any) -> Any:
        return self._data.setdefault(key, default)

    def update(self, other: dict[str, Any]) -> None:
        self._data.update(other)

    @property
    def data(self) -> dict[str, Any]:
        return self._data

    # --- pomocnicze ------------------------------------------------------
    def push_recent_unit(self, unit: str) -> list[str]:
        unit = unit.strip()
        units = [unit] + [u for u in self._data.get("recent_units", []) if u.strip().casefold() != unit.casefold()]
        self._data["recent_units"] = dedup_recent_units(units)
        return self._data["recent_units"]

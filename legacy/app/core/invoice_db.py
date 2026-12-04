"""Baza faktur z arkusza Google (wyeksportowany CSV).

Mapowanie: numer faktury → link do pliku.
"""
from __future__ import annotations

import csv
import io
import os
from datetime import datetime
from pathlib import Path
from typing import Any

from .paths import csv_path

MIN_SEARCH_LEN = 3


class InvoiceDB:
    def __init__(self, path: str | os.PathLike[str] | None = None) -> None:
        self.entries: dict[str, str] = {}
        self.path = path  # None = wspólny plik z paths.csv_path()

    def _path(self) -> Path:
        return Path(self.path) if self.path is not None else csv_path()

    def load(self) -> None:
        self.entries.clear()
        path = self._path()
        if not path.exists():
            return
        try:
            with open(path, "r", encoding="utf-8", newline="") as fh:
                for row in csv.DictReader(fh):
                    nr = (row.get("Numer faktury") or "").strip()
                    link = (row.get("Link do pliku") or "").strip()
                    if nr and link:
                        self.entries[nr] = link
        except Exception as exc:  # pragma: no cover - log only
            print(f"Błąd ładowania bazy CSV: {exc}")

    def search(self, text: str, limit: int = 30) -> list[str]:
        text = (text or "").strip().lower()
        if len(text) < MIN_SEARCH_LEN:
            return []
        return [nr for nr in self.entries if text in nr.lower()][:limit]

    def link_for(self, nr: str) -> str | None:
        return self.entries.get((nr or "").strip())

    def import_bytes(self, data: bytes, config: Any) -> int:
        """Zapisz przesłany CSV jako bazę i przeładuj. Zwraca liczbę faktur."""
        text = data.decode("utf-8-sig")
        header = next(csv.reader(io.StringIO(text)), [])
        if "Numer faktury" not in header or "Link do pliku" not in header:
            raise ValueError("CSV nie ma kolumn 'Numer faktury' i 'Link do pliku'.")
        tmp = f"{self._path()}.tmp"
        with open(tmp, "w", encoding="utf-8", newline="") as fh:
            fh.write(text)
        os.replace(tmp, self._path())
        config["last_update"] = datetime.now().strftime("%Y-%m-%d %H:%M")
        config.save()
        self.load()
        return len(self.entries)

"""Ścieżki w wersji serwerowej (kontener).

- ``DATA_DIR`` (domyślnie ``/data``): ustawienia, baza CSV, lista użytkowników,
  klucz sesji. W kontenerze to zamontowany wolumen.
- ``ASSETS_DIR`` (domyślnie ``<repo>/assets``): szablon ``main.tex`` i ikona.
- Kompilacja LaTeX-a w świeżym katalogu tymczasowym (osobny na każde żądanie).
"""
from __future__ import annotations

import os
import tempfile
from pathlib import Path

CONFIG_FILENAME = "ustawienia.json"
CSV_FILENAME = "pobrany_arkusz.csv"
USERS_FILENAME = "users.json"
SECRET_FILENAME = "secret_key"

_REPO_DIR = Path(__file__).resolve().parent.parent.parent


def data_dir() -> Path:
    path = Path(os.environ.get("DATA_DIR", "/data"))
    path.mkdir(parents=True, exist_ok=True)
    return path


def assets_dir() -> Path:
    return Path(os.environ.get("ASSETS_DIR", _REPO_DIR / "assets"))


def resource_path(*parts: str) -> str:
    return str(assets_dir().joinpath(*parts))


def config_path() -> Path:
    return data_dir() / CONFIG_FILENAME


def csv_path() -> Path:
    return data_dir() / CSV_FILENAME


def users_path() -> Path:
    return data_dir() / USERS_FILENAME


def secret_path() -> Path:
    return data_dir() / SECRET_FILENAME


def make_compile_workdir() -> Path:
    """Świeży katalog tymczasowy na kompilację LaTeX-a."""
    return Path(tempfile.mkdtemp(prefix="opisfv_"))

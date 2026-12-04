"""Słownik opisów celów zakupu z licznikiem użyć (podpowiedzi w Combobox)."""
from __future__ import annotations

from typing import Any


def sorted_descriptions(config: Any, cat_key: str, top_unstarred: int = 5) -> list[str]:
    """Opisy dla kategorii: najpierw oznaczone ``*`` (alfabetycznie),
    potem najczęściej używane (do ``top_unstarred``)."""
    category_desc: dict[str, int] = config.get("category_descriptions", {}).get(cat_key, {})
    starred = sorted(d for d in category_desc if "*" in d)
    unstarred = sorted(
        (d for d in category_desc if "*" not in d),
        key=lambda d: category_desc[d],
        reverse=True,
    )[:top_unstarred]
    return starred + unstarred


def record_usage(config: Any, cat_key: str, desc_text: str) -> None:
    """Zwiększ licznik użycia danego opisu."""
    if not desc_text or not desc_text.strip():
        return
    desc_text = desc_text.strip()
    store = config.setdefault("category_descriptions", {})
    bucket = store.setdefault(cat_key, {})
    bucket[desc_text] = bucket.get(desc_text, 0) + 1

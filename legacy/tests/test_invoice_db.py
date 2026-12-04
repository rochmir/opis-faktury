import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from app.core.invoice_db import InvoiceDB


def _db():
    db = InvoiceDB()
    db.entries = {
        "WH/319090/2026": "link-a",
        "WH/319121/2026": "link-b",
        "2026/007/12368": "link-c",
        "1002283449": "link-d",
    }
    return db


def test_search_requires_min_length():
    assert _db().search("wh") == []


def test_search_is_case_insensitive_substring():
    hits = _db().search("wh/319")
    assert set(hits) == {"WH/319090/2026", "WH/319121/2026"}


def test_search_limit():
    db = InvoiceDB()
    db.entries = {f"FV/{i:04d}/2026": "x" for i in range(50)}
    assert len(db.search("FV/", limit=10)) == 10


def test_link_for_trims_input():
    assert _db().link_for("  1002283449 ") == "link-d"
    assert _db().link_for("brak") is None

import base64
import io
import json
import urllib.request

import pytest
from fastapi.testclient import TestClient
from pypdf import PdfWriter

from app import ai, auth, collect, users
from app.main import app, service as main_service

ADMIN = "ai-szef@example.com"
USER = "ai-druh@example.com"
OTHER = "ai-inny@example.com"
PW = "haslo-do-testow-ai"
DOC = {"unit": "V ŚDH", "invoice_number": "FV/7/2026",
       "categories": [{"key": "MAT", "cel": "Zbiórka", "kwota": "5"}]}


def _model_reply(number="FV/7/2026", kind="faktura", confidence=0.93):
    payload = {"invoice_number": number, "document_type": kind, "confidence": confidence}
    return {"candidates": [{"content": {"parts": [{"text": json.dumps(payload)}]}}]}


def _text_pdf(text="Faktura VAT nr FV/7/2026 Sprzedawca Sklep sp. z o.o. razem 100,00 PLN") -> bytes:
    """Minimalny PDF z warstwą tekstu (pypdf sam nie umie pisać tekstu)."""
    stream = f"BT /F1 12 Tf 50 700 Td ({text}) Tj ET".encode()
    objs = [b"<< /Type /Catalog /Pages 2 0 R >>",
            b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
            b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R "
            b"/Resources << /Font << /F1 5 0 R >> >> >>",
            b"<< /Length %d >>\nstream\n" % len(stream) + stream + b"\nendstream",
            b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"]
    out, offsets = b"%PDF-1.4\n", []
    for i, body in enumerate(objs, 1):
        offsets.append(len(out))
        out += b"%d 0 obj\n" % i + body + b"\nendobj\n"
    xref = len(out)
    out += b"xref\n0 %d\n0000000000 65535 f \n" % (len(objs) + 1)
    out += b"".join(b"%010d 00000 n \n" % o for o in offsets)
    return out + b"trailer\n<< /Size %d /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF" % (len(objs) + 1, xref)


def _scan_pdf() -> bytes:
    writer = PdfWriter()
    writer.add_blank_page(200, 200)
    buf = io.BytesIO()
    writer.write(buf)
    return buf.getvalue()


@pytest.fixture(autouse=True)
def _setup(monkeypatch):
    for email in users.list_users():
        if email in (ADMIN, USER, OTHER):
            users.remove_user(email)
            collect.delete_user_data(email)
    users.add_user(ADMIN, PW, role="admin", collect=False)
    users.add_user(USER, PW, unit="V ŚDH", collect=True)
    users.add_user(OTHER, PW, collect=True)
    auth.limiter._events.clear()
    ai._calls.clear()
    ai._suggestions.clear()
    monkeypatch.setenv("GEMINI_API_KEY", "tajny-klucz")
    monkeypatch.delenv("GEMINI_MODEL", raising=False)
    monkeypatch.delenv("AI_RATE_PER_HOUR", raising=False)
    yield


@pytest.fixture
def sent(monkeypatch):
    """Podmienia wywołanie Gemini; zbiera (url, body), odpowiedź w ``sent.reply``."""
    class Calls(list):
        def set_reply(self, reply):
            fake.reply = reply

    calls = Calls()

    def fake(url, body):
        calls.append((url, body))
        return fake.reply

    fake.reply = _model_reply()
    monkeypatch.setattr(ai, "_post_json", fake)
    return calls


def _login(email=USER):
    c = TestClient(app)
    assert c.post("/auth/login", json={"email": email, "password": PW}).status_code == 200
    return c


def _ask(c, **kw):
    return c.post("/api/ai/invoice-number", **kw)


def test_status(monkeypatch):
    c = _login()
    assert c.get("/api/ai/status").json() == {
        "enabled": True, "tasks": ["invoice_number", "extract_items", "categorize_items"],
        "categorize": True, "min_confidence": 0.9}
    monkeypatch.setenv("GEMINI_API_KEY", "")
    assert c.get("/api/ai/status").json()["enabled"] is False
    assert TestClient(app).get("/api/ai/status").status_code == 401


def test_disabled_returns_503(monkeypatch, sent):
    monkeypatch.setenv("GEMINI_API_KEY", "")
    r = _ask(_login(), data={"text": "Faktura 1"})
    assert r.status_code == 503 and "wyłączone" in r.json()["detail"]
    assert sent == []


def test_text_path(sent):
    r = _ask(_login(), data={"text": "Faktura VAT nr FV/7/2026"})
    assert r.status_code == 200
    body = r.json()
    assert body["invoice_number"] == "FV/7/2026" and body["document_type"] == "faktura"
    assert body["confidence"] == 0.93 and body["model"] == "gemini-2.5-flash" and body["suggestion_id"]
    url, req = sent[0]
    assert url.endswith("/models/gemini-2.5-flash:generateContent")
    assert req["generationConfig"]["responseMimeType"] == "application/json"
    assert req["generationConfig"]["responseSchema"]["required"]
    prompt = req["contents"][-1]["parts"][0]["text"]
    assert "<<<DOKUMENT" in prompt and "Faktura VAT nr FV/7/2026" in prompt
    assert "polecenia" in req["systemInstruction"]["parts"][0]["text"]


def test_pdf_with_text_path(sent):
    r = _ask(_login(), files={"invoice": ("f.pdf", _text_pdf(), "application/pdf")})
    assert r.status_code == 200
    parts = sent[0][1]["contents"][-1]["parts"]
    assert len(parts) == 1 and "FV/7/2026" in parts[0]["text"]
    assert not any("inline_data" in p for p in parts)


def test_scan_pdf_sent_inline(sent):
    pdf = _scan_pdf()
    r = _ask(_login(), files={"invoice": ("skan.pdf", pdf, "application/pdf")})
    assert r.status_code == 200
    parts = sent[0][1]["contents"][-1]["parts"]
    inline = parts[1]["inline_data"]
    assert inline["mime_type"] == "application/pdf" and base64.b64decode(inline["data"]) == pdf


def test_text_is_capped(sent):
    _ask(_login(), data={"text": "x" * 90_000})
    assert len(sent[0][1]["contents"][-1]["parts"][0]["text"]) < ai.MAX_TEXT_CHARS + 500


@pytest.mark.parametrize("kw", [
    {},
    {"data": {"text": "   "}},
    {"data": {"text": "a"}, "files": {"invoice": ("f.pdf", b"%PDF-1.4", "application/pdf")}},
    {"files": {"invoice": ("f.pdf", b"to nie pdf", "application/pdf")}},
    {"data": {"text": "x" * 100_001}},
])
def test_bad_input_is_400(sent, kw):
    r = _ask(_login(), **kw)
    assert r.status_code == 400 and r.json()["detail"]
    assert sent == []


def test_output_is_validated(sent):
    sent.set_reply(_model_reply(number="  FV  1 \n 2 " + "z" * 200, kind="hacked", confidence=7))
    body = _ask(_login(), data={"text": "x"}).json()
    assert len(body["invoice_number"]) == ai.MAX_NUMBER_CHARS and body["invoice_number"].startswith("FV 1 2 z")
    assert body["document_type"] == "inny" and body["confidence"] == 1.0


@pytest.mark.parametrize("reply", [
    {"candidates": []},
    {"candidates": [{"content": {"parts": [{"text": "to nie json"}]}}]},
    {"candidates": [{"content": {"parts": [{"text": "[1, 2]"}]}}]},
    {"promptFeedback": {"blockReason": "SAFETY"}},
])
def test_malformed_model_output_is_502(sent, reply):
    sent.set_reply(reply)
    r = _ask(_login(), data={"text": "x"})
    assert r.status_code == 502 and "AI" in r.json()["detail"]


def test_network_error_is_503_without_leaking(monkeypatch):
    def boom(url, body):
        raise OSError("tajny-klucz connection refused")
    monkeypatch.setattr(ai, "_post_json", boom)
    r = _ask(_login(), data={"text": "x"})
    assert r.status_code == 503 and "tajny-klucz" not in r.text


def test_rate_limit(monkeypatch, sent):
    monkeypatch.setenv("AI_RATE_PER_HOUR", "2")
    c = _login()
    assert [_ask(c, data={"text": "x"}).status_code for _ in range(3)] == [200, 200, 429]
    assert _ask(_login(OTHER), data={"text": "x"}).status_code == 200  # limit jest per użytkownik


def test_key_in_header_not_in_url(monkeypatch):
    seen = {}

    class Resp:
        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

        def read(self, *a):
            return json.dumps(_model_reply()).encode()

    def fake_urlopen(req, timeout=None):
        seen["url"], seen["headers"], seen["timeout"] = req.full_url, dict(req.header_items()), timeout
        return Resp()

    monkeypatch.setattr(urllib.request, "urlopen", fake_urlopen)
    assert _ask(_login(), data={"text": "x"}).status_code == 200
    assert "tajny-klucz" not in seen["url"] and "key=" not in seen["url"]
    assert seen["headers"]["X-goog-api-key"] == "tajny-klucz" and seen["timeout"] <= 30


# --- zbiór danych -----------------------------------------------------------------
@pytest.fixture
def fake_generate(monkeypatch):
    monkeypatch.setattr(main_service, "generate", lambda *a, **k: (b"%PDF-1.4", "opis.pdf"))


def _sidecars(email=USER):
    return [json.loads(p.read_text(encoding="utf-8")) for p in sorted(collect.user_dir(email).glob("*.json"))]


def test_sidecar_with_accepted_suggestion(sent, fake_generate):
    c = _login()
    sid = _ask(c, data={"text": "Faktura  fv/7/2026 razem 5"}).json()["suggestion_id"]
    assert c.post("/api/generate", json={**DOC, "ai_suggestion_id": sid}).status_code == 200
    (rec,) = _sidecars()
    assert rec["schema"] == 1 and rec["input"] == {"source": "text", "text": "Faktura  fv/7/2026 razem 5"}
    assert rec["labels"]["invoice_number"] == "FV/7/2026" and rec["labels"]["categories"][0]["key"] == "MAT"
    assert "ai_suggestion_id" not in rec["labels"]
    assert rec["ai"]["invoice_number"] == {"suggested": "FV/7/2026", "document_type": "faktura",
                                            "confidence": 0.93, "model": "gemini-2.5-flash", "accepted": True}
    assert len(list(collect.user_dir(USER).glob("*.md"))) == 1
    assert "ai_suggestion_id" not in json.dumps(c.get("/api/history").json())


def test_sidecar_not_accepted_and_case_insensitive(sent, fake_generate):
    c = _login()
    sid = _ask(c, data={"text": "x"}).json()["suggestion_id"]
    c.post("/api/generate", json={**DOC, "invoice_number": "INNY/1", "ai_suggestion_id": sid})
    sid = _ask(c, data={"text": "x"}).json()["suggestion_id"]
    c.post("/api/generate", json={**DOC, "invoice_number": " fv/7/2026 ", "ai_suggestion_id": sid})
    flags = sorted(r["ai"]["invoice_number"]["accepted"] for r in _sidecars())
    assert flags == [False, True]


def test_sidecar_without_suggestion_or_with_foreign_one(sent, fake_generate):
    sid = _ask(_login(OTHER), data={"text": "cudzy"}).json()["suggestion_id"]
    assert ai.get_suggestion(USER, sid) is None and ai.get_suggestion(OTHER, sid)
    c = _login()
    c.post("/api/generate", json={**DOC, "ai_suggestion_id": sid})
    c.post("/api/generate", json=DOC)
    for rec in _sidecars():
        assert rec["ai"] == {} and rec["input"] == {"source": "none", "text": ""}


def test_sidecar_pdf_text_from_generate_upload(fake_generate):
    c = _login()
    r = c.post("/api/generate-with-invoice", data={"data": json.dumps(DOC)},
               files={"invoice": ("f.pdf", _text_pdf(), "application/pdf")})
    assert r.status_code == 200
    (rec,) = _sidecars()
    assert rec["input"]["source"] == "pdf_text" and "FV/7/2026" in rec["input"]["text"]
    assert not list(collect.user_dir(USER).rglob("*.pdf"))


def test_no_sidecar_without_consent(sent, fake_generate):
    users.update_profile(USER, collect=False)
    c = _login()
    sid = _ask(c, data={"text": "x"}).json()["suggestion_id"]
    assert c.post("/api/generate", json={**DOC, "ai_suggestion_id": sid}).status_code == 200
    assert not collect.user_dir(USER).exists()


def test_suggestions_are_bounded(sent):
    c = _login()
    ids = [_ask(c, data={"text": "x"}).json()["suggestion_id"] for _ in range(3)]
    assert all(ai.get_suggestion(USER, i) for i in ids)
    for i in range(ai.SUGGESTIONS_MAX + 5):
        ai._remember(USER, "invoice_number", {}, "text", "")
    assert len(ai._suggestions) <= ai.SUGGESTIONS_MAX
    assert ai.get_suggestion(USER, ids[0]) is None  # najstarsze wypadły


def test_delete_account_removes_dataset(sent, fake_generate):
    c = _login()
    c.post("/api/generate", json=DOC)
    assert _sidecars()
    assert c.request("DELETE", "/api/account", json={"password": PW}).status_code == 200
    assert not collect.user_dir(USER).exists()


def test_admin_dataset_export(sent, fake_generate):
    c = _login()
    sid = _ask(c, data={"text": "x"}).json()["suggestion_id"]
    c.post("/api/generate", json={**DOC, "ai_suggestion_id": sid})
    _login(ADMIN)
    # OTHER ma zgodę, USER też; ADMIN bez zgody nic nie wnosi
    c2 = _login(OTHER)
    c2.post("/api/generate", json=DOC)
    users.update_profile(OTHER, collect=False)  # zgoda wycofana → rekordy nie wchodzą do eksportu
    admin = _login(ADMIN)
    r = admin.get("/api/admin/dataset.jsonl")
    assert r.status_code == 200 and r.headers["content-type"].startswith("application/x-ndjson")
    records = [json.loads(line) for line in r.text.splitlines()]
    assert len(records) == 1 and records[0]["ai"]["invoice_number"]["accepted"] is True
    assert c.get("/api/admin/dataset.jsonl").status_code == 403
    assert TestClient(app).get("/api/admin/dataset.jsonl").status_code == 401


# --- poprawki nazw z OCR (categorize_items) -----------------------------------------------
def test_categorize_postprocess_name_fix():
    out = ai._categorize_items({"assignments": [
        {"index": 0, "category": "ZYW", "confidence": 0.9, "name": "  Mleko   UHT\n", "name_confidence": 0.93},
        {"index": 1, "category": "MAT", "confidence": 0.9, "name": "x" * 500, "name_confidence": 1},
    ]})["assignments"]
    assert out[0] == {"index": 0, "category": "ZYW", "confidence": 0.9, "name": "Mleko UHT", "name_confidence": 0.93}
    assert len(out[1]["name"]) == ai.MAX_ITEM_NAME_CHARS


def test_categorize_postprocess_name_missing_or_empty_means_no_fix():
    out = ai._categorize_items({"assignments": [
        {"index": 0, "category": "ZYW", "confidence": 0.9},
        {"index": 1, "category": "ZYW", "confidence": 0.9, "name": "  ", "name_confidence": 0.99},
        {"index": 2, "category": "ZYW", "confidence": 0.9, "name": 5, "name_confidence": 0.99},
    ]})["assignments"]
    assert all("name" not in a and "name_confidence" not in a for a in out)


def test_categorize_postprocess_name_junk_dropped_but_category_kept():
    out = ai._categorize_items({"assignments": [
        {"index": 0, "category": "ZYW", "confidence": 0.9, "name": "SUMA PLN", "name_confidence": 0.99}]})
    assert out["assignments"] == [{"index": 0, "category": "ZYW", "confidence": 0.9}]


def test_categorize_postprocess_name_confidence_clamped():
    out = ai._categorize_items({"assignments": [
        {"index": 0, "category": "ZYW", "confidence": 1, "name": "Ser", "name_confidence": 7},
        {"index": 1, "category": "ZYW", "confidence": 1, "name": "Ser", "name_confidence": -3},
        {"index": 2, "category": "ZYW", "confidence": 1, "name": "Ser", "name_confidence": "x"},
        {"index": 3, "category": "ZYW", "confidence": 1, "name": "Ser"}]})["assignments"]
    assert [a["name_confidence"] for a in out] == [1.0, 0.0, 0.0, 0.0]


def test_categorize_schema_name_fields_optional():
    props = ai.CATEGORIZE_ITEMS.schema["properties"]["assignments"]["items"]
    assert props["properties"]["name"] == {"type": "STRING"}
    assert props["properties"]["name_confidence"] == {"type": "NUMBER"}
    assert "name" not in props["required"] and "name_confidence" not in props["required"]

import base64
import io
import json
import shutil

import pytest
from fastapi.testclient import TestClient
from pypdf import PdfReader, PdfWriter

from app import auth, service, users
from app.main import app
from app.service import UserError, output_filename, sheet_export_url

EMAIL = "druh@example.com"
PASSWORD = "bardzo-tajne-haslo"

HAS_PDFLATEX = shutil.which("pdflatex") is not None
needs_latex = pytest.mark.skipif(not HAS_PDFLATEX, reason="brak pdflatex")

DOC = {
    "unit": 'DLA HARCERZY Z V ŚDH "PATRIA"',
    "invoice_number": "FV/12/2026",
    "categories": [{"key": "MAT", "cel": "Zbiórki & zajęć 100%", "kwota": "10+2,5"}],
    "refundacja": "Nie dotyczy",
}


@pytest.fixture(autouse=True)
def _account():
    if EMAIL not in users.list_users():
        users.add_user(EMAIL, PASSWORD)
    auth.limiter._events.clear()
    yield


@pytest.fixture
def client():
    return TestClient(app)


@pytest.fixture
def logged(client):
    r = client.post("/auth/login", json={"email": EMAIL, "password": PASSWORD})
    assert r.status_code == 200
    return client


def _basic(email=EMAIL, password=PASSWORD):
    return {"Authorization": "Basic " + base64.b64encode(f"{email}:{password}".encode()).decode()}


# --- lista użytkowników ------------------------------------------------------------
def test_users_file_stores_only_hash():
    data = json.loads(users.users_path().read_text(encoding="utf-8"))
    entry = next(u for u in data["users"] if u["email"] == EMAIL)
    assert entry["password_hash"].startswith("$argon2id$")
    assert PASSWORD not in users.users_path().read_text(encoding="utf-8")


def test_user_validation():
    with pytest.raises(ValueError):
        users.add_user("nie-email", PASSWORD)
    with pytest.raises(ValueError):
        users.add_user("krotkie@example.com", "abc")
    with pytest.raises(ValueError):
        users.add_user(EMAIL.upper(), PASSWORD)  # duplikat bez względu na wielkość liter


def test_verify_and_passwd():
    users.add_user("inny@example.com", "pierwsze-haslo")
    assert users.verify("INNY@example.com ", "pierwsze-haslo")
    users.set_password("inny@example.com", "drugie-haslo!")
    assert not users.verify("inny@example.com", "pierwsze-haslo")
    assert users.verify("inny@example.com", "drugie-haslo!")
    users.remove_user("inny@example.com")
    assert not users.verify("inny@example.com", "drugie-haslo!")


# --- dostęp ------------------------------------------------------------------------
def test_pages_and_api_require_login(client):
    assert client.get("/", follow_redirects=False).headers["location"] == "/login"
    assert client.get("/docs", follow_redirects=False).status_code == 303
    for path in ("/api/meta", "/api/settings", "/openapi.json", "/api/invoices?q=abc"):
        assert client.get(path).status_code == 401, path
    assert client.post("/api/generate", json=DOC).status_code == 401
    assert client.get("/login").status_code == 200


def test_login_wrong_password(client):
    r = client.post("/auth/login", json={"email": EMAIL, "password": "zle"})
    assert r.status_code == 401
    r = client.post("/auth/login", json={"email": "nikt@example.com", "password": "zle"})
    assert r.status_code == 401


def test_login_rate_limit(client):
    for _ in range(auth.MAX_FAILURES):
        client.post("/auth/login", json={"email": EMAIL, "password": "zle"})
    r = client.post("/auth/login", json={"email": EMAIL, "password": PASSWORD})
    assert r.status_code == 429


def test_session_and_logout(logged):
    assert logged.get("/auth/me").json()["email"] == EMAIL
    assert logged.get("/").status_code == 200
    logged.post("/auth/logout")
    assert logged.get("/auth/me").status_code == 401


def test_removed_user_loses_session(client):
    users.add_user("tymczasowy@example.com", "haslo-tymczasowe")
    client.post("/auth/login", json={"email": "tymczasowy@example.com", "password": "haslo-tymczasowe"})
    assert client.get("/auth/me").status_code == 200
    users.remove_user("tymczasowy@example.com")
    assert client.get("/auth/me").status_code == 401


def test_basic_auth(client):
    assert client.get("/api/meta", headers=_basic()).status_code == 200
    assert client.get("/api/meta", headers=_basic(password="zle")).status_code == 401


def test_security_headers(client):
    r = client.get("/login")
    assert "default-src 'self'" in r.headers["content-security-policy"]
    assert r.headers["x-content-type-options"] == "nosniff"


# --- API ---------------------------------------------------------------------------
def test_meta(logged):
    meta = logged.get("/api/meta").json()
    assert {c["key"] for c in meta["categories"]} >= {"WYP", "MAT", "KAC"}
    assert "nie dotyczy" in meta["forma_zwrotu"]


def test_calc(logged):
    assert logged.post("/api/calc", json={"expr": "12,50+7*2"}).json() == {"value": "26,50"}
    assert logged.post("/api/calc", json={"expr": "nie dotyczy"}).json() == {"value": "nie dotyczy"}


def test_settings_roundtrip(logged):
    r = logged.put("/api/settings", json={"refundacja": "Tak", "forma_zwrotu": "coś złego",
                                          "ksef": "stary klient"})  # nieznane pole ignorowane
    assert r.status_code == 200
    assert r.json()["refundacja"] == "Tak"
    assert r.json()["forma_zwrotu"] == "nie dotyczy"
    assert "ksef" not in r.json()


def test_old_settings_with_ksef_still_load(logged):
    from app import profiles
    p = profiles.get(EMAIL)
    p.config["ksef"] = "KSEF-STARE"  # dawne ustawienie zapisane w pliku
    p.config.save()
    assert "ksef" not in logged.get("/api/settings").json()
    assert "ksef" not in logged.get("/api/meta").json()["defaults"]


class _FakeResponse(io.BytesIO):
    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


def _fake_sheet(monkeypatch, data: bytes):
    calls = []
    monkeypatch.setattr(service.urllib.request, "urlopen",
                        lambda req, timeout: calls.append(req.full_url) or _FakeResponse(data))
    return calls


def test_sheet_sync_and_search(logged, monkeypatch):
    calls = _fake_sheet(monkeypatch, "Numer faktury,Link do pliku\nWH/319090/2026,https://drive.google.com/x\n".encode())
    logged.put("/api/settings", json={"arkusz": "https://docs.google.com/spreadsheets/d/AbC/edit"})
    r = logged.post("/api/invoices/sync")
    assert r.status_code == 200 and r.json()["count"] == 1
    assert calls == ["https://docs.google.com/spreadsheets/d/AbC/export?format=csv"]
    hits = logged.get("/api/invoices?q=319").json()
    assert hits == [{"nr": "WH/319090/2026", "link": "https://drive.google.com/x"}]


def test_sheet_sync_rejects_wrong_columns(logged, monkeypatch):
    _fake_sheet(monkeypatch, b"a,b\n1,2\n")
    logged.put("/api/settings", json={"arkusz": "https://docs.google.com/spreadsheets/d/AbC/edit"})
    assert logged.post("/api/invoices/sync").status_code == 400


def test_csv_upload_endpoint_removed(logged):
    r = logged.post("/api/invoices/import", files={"file": ("a.csv", b"x", "text/csv")})
    assert r.status_code in (404, 405)


def test_generate_rejects_unknown_category(logged):
    doc = dict(DOC, categories=[{"key": "XXX", "cel": "a", "kwota": "1"}])
    assert logged.post("/api/generate", json=doc).status_code == 400


def test_generate_rejects_non_pdf_upload(logged):
    r = logged.post("/api/generate-with-invoice", data={"data": json.dumps(DOC)},
                    files={"invoice": ("f.pdf", b"to nie pdf", "application/pdf")})
    assert r.status_code == 400


@needs_latex
def test_generate_pdf(logged):
    r = logged.post("/api/generate", json=DOC)
    assert r.status_code == 200, r.text
    assert r.headers["content-type"] == "application/pdf"
    assert "FV-12-2026-opisany.pdf" in r.headers["content-disposition"]
    text = PdfReader(io.BytesIO(r.content)).pages[0].extract_text()
    assert "12,50" in text
    # opis zapamiętany jako podpowiedź
    meta = logged.get("/api/meta").json()
    mat = next(c for c in meta["categories"] if c["key"] == "MAT")
    assert "Zbiórki & zajęć 100%" in mat["descriptions"]


@needs_latex
def test_generate_with_invoice_merges(logged):
    buf = io.BytesIO()
    w = PdfWriter()
    w.add_blank_page(595, 842)
    w.add_blank_page(595, 842)
    w.write(buf)
    r = logged.post("/api/generate-with-invoice", data={"data": json.dumps(DOC)},
                    files={"invoice": ("f.pdf", buf.getvalue(), "application/pdf")})
    assert r.status_code == 200, r.text
    assert len(PdfReader(io.BytesIO(r.content)).pages) == 3


def _encrypted_pdf(user_password: str) -> bytes:
    """PDF zaszyfrowany AES — jak z programów księgowych (puste hasło = tylko blokada edycji)."""
    w = PdfWriter()
    w.add_blank_page(595, 842)
    w.encrypt(user_password, "wlasciciel", algorithm="AES-256")
    buf = io.BytesIO()
    w.write(buf)
    return buf.getvalue()


@needs_latex
def test_generate_with_aes_encrypted_invoice(logged):
    r = logged.post("/api/generate-with-invoice", data={"data": json.dumps(DOC)},
                    files={"invoice": ("f.pdf", _encrypted_pdf(""), "application/pdf")})
    assert r.status_code == 200, r.text
    assert len(PdfReader(io.BytesIO(r.content)).pages) == 2


def test_generate_rejects_password_protected_invoice(logged):
    r = logged.post("/api/generate-with-invoice", data={"data": json.dumps(DOC)},
                    files={"invoice": ("f.pdf", _encrypted_pdf("tajne"), "application/pdf")})
    assert r.status_code == 400
    assert "hasłem" in r.json()["detail"]


# --- pomocnicze --------------------------------------------------------------------
def test_output_filename():
    assert output_filename("") == "Gotowy_Opis_Faktury-opisana.pdf"
    assert output_filename("FV/1\\2:3") == "FV-1-2-3-opisany.pdf"
    assert output_filename('../..') == "faktura-opisany.pdf"


def test_sheet_export_url():
    url = "https://docs.google.com/spreadsheets/d/AbC_123/edit?usp=sharing#gid=42"
    assert sheet_export_url(url) == "https://docs.google.com/spreadsheets/d/AbC_123/export?format=csv&gid=42"
    for bad in ("http://docs.google.com/spreadsheets/d/x/edit", "https://evil.com/spreadsheets/d/x",
                "https://docs.google.com.evil.com/spreadsheets/d/x", "file:///etc/passwd", ""):
        with pytest.raises(UserError):
            sheet_export_url(bad)

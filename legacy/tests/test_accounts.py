import io
import json

import pytest
from fastapi.testclient import TestClient
from pypdf import PdfWriter

from app import auth, captcha, collect, users
from app.main import app

ADMIN = "szef@example.com"
ADMIN_PW = "haslo-admina-123"
USER = "druh2@example.com"
USER_PW = "haslo-druha-123"


@pytest.fixture(autouse=True)
def _accounts():
    for email in users.list_users():
        if email not in (ADMIN,):
            try:
                users.remove_user(email)
            except ValueError:
                pass
        collect.delete_user_data(email)
    if ADMIN not in users.list_users():
        users.add_user(ADMIN, ADMIN_PW, role="admin", collect=False)
    users.add_user(USER, USER_PW, unit="V ŚDH", collect=False)
    auth.limiter._events.clear()
    yield


def _login(email, password):
    c = TestClient(app)
    assert c.post("/auth/login", json={"email": email, "password": password}).status_code == 200
    return c


def test_argon2id_256bit():
    h = users.hash_password("cokolwiek-dlugiego")
    assert h.startswith("$argon2id$")
    import base64
    digest = h.rsplit("$", 1)[1]
    assert len(base64.b64decode(digest + "=" * (-len(digest) % 4))) == 32


def test_domain_restriction_only_for_registration():
    c = TestClient(app)
    r = c.post("/auth/register", json={"email": "ktos@gmail.com", "unit": "X", "consent": True})
    assert r.status_code == 400
    # Konto spoza domeny dodane przez admina działa normalnie.
    admin = _login(ADMIN, ADMIN_PW)
    r = admin.post("/api/admin/users", json={"email": "ktos@gmail.com", "password": "x" * 12})
    assert r.status_code == 200
    assert _login("ktos@gmail.com", "x" * 12).get("/auth/me").json()["email"] == "ktos@gmail.com"
    assert c.post("/auth/reset-request", json={"email": "ktos@gmail.com"}).status_code == 200


def test_register_approve_flow():
    c = TestClient(app)
    r = c.post("/auth/register", json={"email": "nowy@example.com", "unit": "1 DH", "consent": True})
    assert r.status_code == 200
    # Zgłoszenie nie może się logować
    assert not users.verify("nowy@example.com", "")
    # Ponowne zgłoszenie — ta sama odpowiedź
    assert c.post("/auth/register", json={"email": "nowy@example.com", "unit": "1 DH"}).status_code == 200
    admin = _login(ADMIN, ADMIN_PW)
    pending = [u for u in admin.get("/api/admin/users").json() if u["status"] == "pending"]
    assert [u["email"] for u in pending] == ["nowy@example.com"]
    assert pending[0]["collect"] is True and pending[0]["unit"] == "1 DH"
    assert admin.get("/auth/me").json()["pending"] == 1
    r = admin.post("/api/admin/users/nowy@example.com/approve", json={"password": ""})
    pw = r.json()["password"]
    assert len(pw) >= 10
    assert _login("nowy@example.com", pw).get("/auth/me").json()["role"] == "user"


def test_register_requires_unit():
    c = TestClient(app)
    assert c.post("/auth/register", json={"email": "a@example.com", "unit": " "}).status_code == 400


def test_user_cannot_use_admin_api():
    c = _login(USER, USER_PW)
    assert c.get("/api/admin/users").status_code == 403
    assert c.delete(f"/api/admin/users/{ADMIN}").status_code == 403
    assert c.get("/auth/me").json()["role"] == "user"


def test_admin_add_role_password_remove():
    admin = _login(ADMIN, ADMIN_PW)
    r = admin.post("/api/admin/users", json={"email": "trzeci@example.com", "role": "user", "unit": "U"})
    assert r.status_code == 200 and r.json()["password"]
    r = admin.post("/api/admin/users", json={"email": "czwarty@example.com", "password": "reczne-haslo-1"})
    assert r.json()["password"] == ""
    assert users.verify("czwarty@example.com", "reczne-haslo-1")
    assert admin.put("/api/admin/users/trzeci@example.com/role", json={"role": "admin"}).status_code == 200
    assert users.get("trzeci@example.com")["role"] == "admin"
    assert admin.post("/api/admin/users/czwarty@example.com/password",
                      json={"password": "inne-haslo-22"}).status_code == 200
    assert users.verify("czwarty@example.com", "inne-haslo-22")
    assert admin.delete("/api/admin/users/czwarty@example.com").status_code == 200
    assert users.get("czwarty@example.com") is None


def test_last_admin_protected():
    admin = _login(ADMIN, ADMIN_PW)
    assert admin.put(f"/api/admin/users/{ADMIN}/role", json={"role": "user"}).status_code == 400
    assert admin.delete(f"/api/admin/users/{ADMIN}").status_code == 400
    assert admin.request("DELETE", "/api/account", json={"password": ADMIN_PW}).status_code == 400


def test_reset_request_visible_to_admin_and_cleared():
    c = TestClient(app)
    assert c.post("/auth/reset-request", json={"email": USER}).status_code == 200
    assert c.post("/auth/reset-request", json={"email": "nikt@example.com"}).status_code == 200
    admin = _login(ADMIN, ADMIN_PW)
    assert admin.get("/auth/me").json()["reset_requests"] == 1
    admin.post(f"/api/admin/users/{USER}/password", json={"password": ""})
    assert admin.get("/auth/me").json()["reset_requests"] == 0


def test_change_own_password():
    c = _login(USER, USER_PW)
    r = c.post("/api/account/password", json={"old": "zle-haslo-000", "new": "nowe-haslo-123"})
    assert r.status_code == 400
    r = c.post("/api/account/password", json={"old": USER_PW, "new": "nowe-haslo-123"})
    assert r.status_code == 200
    assert users.verify(USER, "nowe-haslo-123")


def test_delete_own_account_removes_data():
    c = _login(USER, USER_PW)
    collect.user_dir(USER).mkdir(parents=True, exist_ok=True)
    (collect.user_dir(USER) / "x.md").write_text("x")
    assert c.request("DELETE", "/api/account", json={"password": "zle"}).status_code == 400
    assert c.request("DELETE", "/api/account", json={"password": USER_PW}).status_code == 200
    assert users.get(USER) is None
    assert not collect.user_dir(USER).exists()
    assert c.get("/auth/me").status_code == 401


def test_consent_needed_and_update():
    users.add_user("bez-zgody@example.com", "haslo-bez-zgody", collect=None)
    c = _login("bez-zgody@example.com", "haslo-bez-zgody")
    assert c.get("/auth/me").json()["consent_needed"] is True
    me = c.put("/api/account", json={"collect": True, "unit": "Moja drużyna"}).json()
    assert me["consent_needed"] is False and me["collect"] is True and me["unit"] == "Moja drużyna"


def _pdf_bytes():
    buf = io.BytesIO()
    w = PdfWriter()
    w.add_blank_page(595, 842)
    w.write(buf)
    return buf.getvalue()


DOC = {"unit": "V ŚDH", "invoice_number": "FV/7/2026",
       "categories": [{"key": "MAT", "cel": "Zbiórka", "kwota": "5"}]}


def test_collect_writes_markdown_only():
    md = collect.render(USER, DOC, _pdf_bytes(), __import__("datetime").datetime(2026, 1, 2, 3, 4, 5))
    assert "# Opis faktury FV/7/2026" in md and "| MAT | Zbiórka | 5 |" in md
    path = collect.save(USER, DOC, _pdf_bytes())
    assert path.suffix == ".md" and path.parent == collect.user_dir(USER)
    assert not list(collect.user_dir(USER).rglob("*.pdf"))


@pytest.mark.skipif(not __import__("shutil").which("pdflatex"), reason="brak pdflatex")
def test_generate_collects_only_with_consent():
    c = _login(USER, USER_PW)
    folder = collect.user_dir(USER)
    files = lambda: list(folder.glob("*.md")) if folder.exists() else []  # noqa: E731
    r = c.post("/api/generate-with-invoice", data={"data": json.dumps(DOC)},
               files={"invoice": ("f.pdf", _pdf_bytes(), "application/pdf")})
    assert r.status_code == 200 and files() == []
    c.put("/api/account", json={"collect": True})
    r = c.post("/api/generate-with-invoice", data={"data": json.dumps(DOC)},
               files={"invoice": ("f.pdf", _pdf_bytes(), "application/pdf")})
    assert r.status_code == 200 and len(files()) == 1
    assert not list(folder.rglob("*.pdf"))


def test_captcha_required_when_enabled(monkeypatch):
    monkeypatch.setenv("TURNSTILE_SITE_KEY", "site")
    monkeypatch.setenv("TURNSTILE_SECRET_KEY", "secret")
    calls = []
    monkeypatch.setattr(captcha, "_siteverify", lambda token, ip: calls.append(token) or token == "dobry")
    c = TestClient(app)
    assert c.get("/auth/config").json()["captcha_site_key"] == "site"
    body = {"email": USER, "password": USER_PW}
    assert c.post("/auth/login", json=body).status_code == 400
    assert c.post("/auth/login", json={**body, "captcha": "zly"}).status_code == 400
    assert c.post("/auth/login", json={**body, "captcha": "dobry"}).status_code == 200
    assert c.post("/auth/register", json={"email": "x@example.com", "unit": "U"}).status_code == 400
    assert calls == ["zly", "dobry"]


def test_request_throttle():
    c = TestClient(app)
    for _ in range(auth.MAX_REQUESTS_PER_IP):
        c.post("/auth/reset-request", json={"email": USER})
    assert c.post("/auth/reset-request", json={"email": USER}).status_code == 429


# --- dane osobne dla każdego użytkownika ------------------------------------------------
from app import profiles, service  # noqa: E402

CSV = "Numer faktury,Link do pliku\nFV/ADMIN/1,https://drive.google.com/a\n".encode()


def test_settings_and_invoice_db_are_per_user():
    admin = _login(ADMIN, ADMIN_PW)
    druh = _login(USER, USER_PW)
    admin.put("/api/settings", json={"refundacja": "REF-ADMINA", "arkusz": "https://docs.google.com/x"})
    assert druh.get("/api/settings").json()["refundacja"] == "Nie dotyczy"
    assert admin.get("/api/settings").json()["refundacja"] == "REF-ADMINA"
    service.GeneratorService().import_csv(profiles.get(ADMIN), CSV)  # jak po „Pobierz z arkusza”
    assert admin.get("/api/invoices?q=ADMIN").json()[0]["nr"] == "FV/ADMIN/1"
    assert druh.get("/api/invoices?q=ADMIN").json() == []
    assert druh.get("/api/meta").json()["invoice_count"] == 0


def test_new_user_defaults_to_own_unit():
    druh = _login(USER, USER_PW)
    meta = druh.get("/api/meta").json()
    assert meta["recent_units"] == ["V ŚDH"]
    assert meta["defaults"]["unit"] == "V ŚDH"


@pytest.mark.skipif(not __import__("shutil").which("pdflatex"), reason="brak pdflatex")
def test_history_stats_and_descriptions_per_user():
    druh = _login(USER, USER_PW)
    admin = _login(ADMIN, ADMIN_PW)
    doc = {"unit": "V ŚDH", "invoice_number": "FV/1",
           "categories": [{"key": "MAT", "cel": "Opis druha", "kwota": "10,50"},
                          {"key": "ZYW", "cel": "Obiad", "kwota": "4,50"}]}
    assert druh.post("/api/generate", json=doc).status_code == 200
    assert druh.post("/api/generate", json=dict(doc, invoice_number="FV/2")).status_code == 200
    hist = druh.get("/api/history").json()
    assert [e["invoice_number"] for e in hist] == ["FV/2", "FV/1"]
    assert hist[0]["total"] == 15.0 and hist[0]["doc"]["categories"][0]["cel"] == "Opis druha"
    stats = druh.get("/api/stats").json()
    assert stats["count"] == 2 and stats["sum"] == 30.0
    assert {c["key"]: c["count"] for c in stats["by_category"]} == {"MAT": 2, "ZYW": 2}
    assert stats["top_descriptions"][0]["count"] == 2
    # admin nie widzi historii ani podpowiedzi druha
    assert admin.get("/api/history").json() == []
    mat = next(c for c in admin.get("/api/meta").json()["categories"] if c["key"] == "MAT")
    assert "Opis druha" not in mat["descriptions"]
    # usuwanie wpisu i czyszczenie
    druh.delete(f"/api/history/{hist[0]['id']}")
    assert [e["invoice_number"] for e in druh.get("/api/history").json()] == ["FV/1"]
    druh.delete("/api/history")
    assert druh.get("/api/stats").json()["count"] == 0


def test_account_delete_removes_profile_folder():
    druh = _login(USER, USER_PW)
    druh.put("/api/settings", json={"refundacja": "X"})
    assert profiles.user_dir(USER).exists()
    druh.request("DELETE", "/api/account", json={"password": USER_PW})
    assert not profiles.user_dir(USER).exists()


def test_captcha_exempt_for_lan(monkeypatch):
    monkeypatch.setenv("TURNSTILE_SITE_KEY", "site")
    monkeypatch.setenv("TURNSTILE_SECRET_KEY", "secret")
    monkeypatch.setattr(captcha, "_siteverify", lambda token, ip: False)
    assert captcha.exempt("10.1.10.61")
    assert not captcha.exempt("203.0.113.7")
    assert not captcha.exempt("testclient")
    captcha.require(None, "10.1.10.61")  # bez wyjątku
    with pytest.raises(Exception):
        captcha.require(None, "203.0.113.7")


@pytest.mark.skipif(not __import__("shutil").which("pdflatex"), reason="brak pdflatex")
def test_admin_global_history_and_stats():
    druh = _login(USER, USER_PW)
    admin = _login(ADMIN, ADMIN_PW)
    druh.post("/api/generate", json={"unit": "V ŚDH", "invoice_number": "D/1",
                                     "categories": [{"key": "MAT", "cel": "a", "kwota": "10"}]})
    admin.post("/api/generate", json={"unit": "Hufiec", "invoice_number": "A/1",
                                      "categories": [{"key": "ZYW", "cel": "b", "kwota": "5"}]})
    assert druh.get("/api/admin/history").status_code == 403
    assert druh.get("/api/admin/stats").status_code == 403
    hist = admin.get("/api/admin/history").json()
    assert {(e["user"], e["invoice_number"]) for e in hist} >= {(USER, "D/1"), (ADMIN, "A/1")}
    stats = admin.get("/api/admin/stats").json()
    assert stats["users"] >= 2 and stats["sum"] >= 15.0
    assert {u["user"] for u in stats["by_user"]} >= {USER, ADMIN}
    assert {u["unit"] for u in stats["by_unit"]} >= {"V ŚDH", "Hufiec"}
    assert {c["key"] for c in stats["by_category"]} >= {"MAT", "ZYW"}
    # własna historia admina nie zawiera wpisów druha
    assert [e["invoice_number"] for e in admin.get("/api/history").json()] == ["A/1"]
    assert admin.get("/auth/me").json()["app_url"] == ""

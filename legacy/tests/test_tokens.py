"""Tokeny urządzeń (aplikacja mobilna): POST /auth/token + Authorization: Bearer."""
import json

import pytest
from fastapi.testclient import TestClient

from app import auth, captcha, collect, users
from app.main import app

EMAIL = "telefon@example.com"
PASSWORD = "haslo-telefonu-1"


@pytest.fixture(autouse=True)
def _account():
    if users.get(EMAIL):
        users.remove_user(EMAIL)
    collect.delete_user_data(EMAIL)
    users.add_user(EMAIL, PASSWORD, collect=False)
    auth.limiter._events.clear()
    yield
    if users.get(EMAIL):
        users.remove_user(EMAIL)


@pytest.fixture
def client():
    return TestClient(app)


def _issue(client, name="Telefon Jana", email=EMAIL, password=PASSWORD):
    return client.post("/auth/token", json={"email": email, "password": password, "device_name": name})


def _bearer(token):
    return {"Authorization": f"Bearer {token}"}


def test_issue_and_use_token(client):
    r = _issue(client)
    assert r.status_code == 200, r.text
    body = r.json()
    assert set(body) == {"token", "expires_at", "device_id"} and len(body["token"]) >= 40
    assert client.get("/auth/me", headers=_bearer(body["token"])).json()["email"] == EMAIL
    assert client.get("/api/meta", headers=_bearer(body["token"])).status_code == 200
    assert client.get("/openapi.json", headers=_bearer(body["token"])).status_code == 200
    # token nie ustawia ciasteczka sesji
    assert "opisfv_session" not in client.cookies
    assert client.get("/api/meta").status_code == 401


def test_token_stored_only_as_hash(client):
    token = _issue(client).json()["token"]
    raw = users.users_path().read_text(encoding="utf-8")
    assert token not in raw
    entry = next(u for u in json.loads(raw)["users"] if u["email"] == EMAIL)
    assert len(entry["tokens"]) == 1 and len(entry["tokens"][0]["hash"]) == 64
    # hashe tokenów nie wychodzą przez API konta / panel admina
    assert "tokens" not in users.get(EMAIL)
    assert all("tokens" not in u for u in users.all_users())


def test_list_and_revoke(client):
    t1 = _issue(client, "Telefon").json()
    t2 = _issue(client, "Tablet").json()
    devices = client.get("/auth/tokens", headers=_bearer(t1["token"])).json()
    assert {d["name"] for d in devices} == {"Tablet", "Telefon"}
    assert all("token" not in d and "hash" not in d for d in devices)
    assert {d["id"]: d["current"] for d in devices} == {t1["device_id"]: True, t2["device_id"]: False}
    assert set(devices[0]) >= {"id", "name", "created", "last_used", "expires"}
    r = client.delete(f"/auth/tokens/{t2['device_id']}", headers=_bearer(t1["token"]))
    assert r.status_code == 200
    assert client.get("/api/meta", headers=_bearer(t2["token"])).status_code == 401
    assert client.get("/api/meta", headers=_bearer(t1["token"])).status_code == 200
    assert client.delete(f"/auth/tokens/{t2['device_id']}", headers=_bearer(t1["token"])).status_code == 404


def test_cannot_revoke_someone_elses_token(client):
    other = "inny-telefon@example.com"
    users.add_user(other, PASSWORD)
    try:
        theirs = _issue(client, email=other).json()
        mine = _issue(client).json()
        r = client.delete(f"/auth/tokens/{theirs['device_id']}", headers=_bearer(mine["token"]))
        assert r.status_code == 404
        assert client.get("/auth/me", headers=_bearer(theirs["token"])).status_code == 200
    finally:
        users.remove_user(other)


def test_session_can_list_and_revoke(client):
    t = _issue(client).json()
    assert client.post("/auth/login", json={"email": EMAIL, "password": PASSWORD}).status_code == 200
    devices = client.get("/auth/tokens").json()
    assert [d["id"] for d in devices] == [t["device_id"]] and devices[0]["current"] is False
    assert client.delete(f"/auth/tokens/{t['device_id']}").status_code == 200
    assert client.get("/auth/tokens").json() == []


def test_unknown_or_malformed_token(client):
    assert client.get("/api/meta", headers=_bearer("x" * 43)).status_code == 401
    assert client.get("/api/meta", headers=_bearer("x" * 500)).status_code == 401
    assert client.get("/api/meta", headers={"Authorization": "Bearer"}).status_code == 401


def test_token_expires_after_90_days(client, monkeypatch):
    now = 1_800_000_000
    monkeypatch.setattr(users, "_epoch", lambda: now)
    t = _issue(client).json()
    assert t["expires_at"] == users.iso_time(now + 90 * 86400)
    now += 90 * 86400 - 60
    assert client.get("/api/meta", headers=_bearer(t["token"])).status_code == 200
    now += 120
    assert client.get("/api/meta", headers=_bearer(t["token"])).status_code == 401
    assert users.list_tokens(EMAIL) == []


def test_last_used_throttled(client, monkeypatch):
    now = 1_800_000_000
    monkeypatch.setattr(users, "_epoch", lambda: now)
    t = _issue(client).json()
    saves = []
    real_save = users._save
    monkeypatch.setattr(users, "_save", lambda data: saves.append(1) or real_save(data))
    now += 600
    client.get("/api/meta", headers=_bearer(t["token"]))
    client.get("/api/meta", headers=_bearer(t["token"]))
    assert saves == []  # mniej niż godzina — bez zapisu
    assert users.list_tokens(EMAIL)[0]["last_used"] == users.iso_time(now - 600)
    now += 3600
    client.get("/api/meta", headers=_bearer(t["token"]))
    assert len(saves) == 1
    assert users.list_tokens(EMAIL)[0]["last_used"] == users.iso_time(now)


def test_password_change_revokes_tokens(client):
    t = _issue(client).json()
    r = client.post("/api/account/password", headers=_bearer(t["token"]),
                    json={"old": PASSWORD, "new": "zupelnie-nowe-haslo"})
    assert r.status_code == 200
    assert client.get("/api/meta", headers=_bearer(t["token"])).status_code == 401
    assert users.list_tokens(EMAIL) == []


def test_admin_password_reset_revokes_tokens(client):
    t = _issue(client).json()
    users.set_password(EMAIL, "haslo-od-admina-1")
    assert client.get("/api/meta", headers=_bearer(t["token"])).status_code == 401


def test_account_removal_revokes_tokens(client):
    t = _issue(client).json()
    users.remove_user(EMAIL)
    assert client.get("/api/meta", headers=_bearer(t["token"])).status_code == 401
    users.add_user(EMAIL, PASSWORD)  # to samo konto ponownie — stary token nadal nieważny
    assert client.get("/api/meta", headers=_bearer(t["token"])).status_code == 401


def test_own_account_delete_via_token(client):
    t = _issue(client).json()
    r = client.request("DELETE", "/api/account", headers=_bearer(t["token"]), json={"password": PASSWORD})
    assert r.status_code == 200
    assert client.get("/auth/me", headers=_bearer(t["token"])).status_code == 401


def test_wrong_password_and_rate_limit(client):
    assert _issue(client, password="zle-haslo").status_code == 401
    assert _issue(client, email="nikt@example.com").status_code == 401
    auth.limiter._events.clear()
    for _ in range(auth.MAX_FAILURES):
        assert _issue(client, password="zle-haslo").status_code == 401
    # limit wspólny z /auth/login — poprawne hasło też jest blokowane
    assert _issue(client).status_code == 429
    assert client.post("/auth/login", json={"email": EMAIL, "password": PASSWORD}).status_code == 429


def test_pending_account_cannot_get_token(client):
    c = TestClient(app)
    assert c.post("/auth/register", json={"email": "czeka@example.com", "unit": "U", "consent": False}).status_code == 200
    try:
        assert _issue(client, email="czeka@example.com", password="").status_code == 401
        assert _issue(client, email="czeka@example.com", password="cokolwiek-123").status_code == 401
    finally:
        users.remove_user("czeka@example.com")


def test_token_endpoint_without_captcha(client, monkeypatch):
    monkeypatch.setenv("TURNSTILE_SITE_KEY", "site")
    monkeypatch.setenv("TURNSTILE_SECRET_KEY", "secret")
    monkeypatch.setattr(captcha, "_siteverify", lambda token, ip: False)
    assert client.post("/auth/login", json={"email": EMAIL, "password": PASSWORD}).status_code == 400
    assert _issue(client).status_code == 200


def test_device_name_cleaned_and_token_cap(client):
    t = _issue(client, "  Mój\n  telefon  ").json()
    assert users.list_tokens(EMAIL)[0]["name"] == "Mój telefon"
    assert _issue(client, "x" * (users.MAX_DEVICE_NAME_LEN + 1)).status_code == 422
    for i in range(users.MAX_TOKENS):
        _issue(client, f"u{i}")
    assert len(users.list_tokens(EMAIL)) == users.MAX_TOKENS
    # najstarszy (pierwszy) token wypadł
    assert client.get("/auth/me", headers=_bearer(t["token"])).status_code == 401


def test_generate_with_bearer_multipart(client):
    """Klient spoza przeglądarki: multipart z tokenem Bearer (bez ciasteczek, bez CSRF)."""
    t = _issue(client).json()
    doc = {"unit": "X", "categories": [{"key": "XXX", "cel": "a", "kwota": "1"}]}
    r = client.post("/api/generate-with-invoice", headers=_bearer(t["token"]),
                    data={"data": json.dumps(doc)})
    assert r.status_code == 400  # dotarło do walidacji (nieznana kategoria), a nie 401


def test_cli_tokens(capsys):
    token, info = users.issue_token(EMAIL, "CLI")
    assert users.main(["tokens", EMAIL]) == 0
    assert info["id"] in capsys.readouterr().out
    assert users.main(["tokens", EMAIL, "--revoke", info["id"]]) == 0
    assert users.token_user(token) is None
    users.issue_token(EMAIL, "a")
    users.issue_token(EMAIL, "b")
    assert users.main(["tokens", EMAIL, "--revoke-all"]) == 0
    assert users.list_tokens(EMAIL) == []
    assert users.main(["tokens", EMAIL, "--revoke", "nie-ma"]) == 1

"""Uwierzytelnianie: sesja w podpisanym ciasteczku (przeglądarka), token urządzenia
(aplikacja mobilna) lub HTTP Basic (skrypty).

- Przeglądarka: ``POST /auth/login`` ustawia ciasteczko sesji (HttpOnly,
  SameSite=Strict, Secure), ważne ``SESSION_HOURS`` godzin.
- Aplikacja mobilna: ``POST /auth/token`` → ``Authorization: Bearer <token>``
  (90 dni, przechowywany jako SHA-256 w ``users.json``, patrz ``users.issue_token``).
- Skrypty / integracje: nagłówek ``Authorization: Basic base64(email:hasło)``.
- Nieudane logowania są ograniczane (per e-mail i per IP).
"""
from __future__ import annotations

import base64
import binascii
import os
import secrets
import threading
import time
from collections import deque

from fastapi import Depends, HTTPException, Request, status
from fastapi.security import HTTPBearer

from . import users
from .core.paths import secret_path

SESSION_HOURS = int(os.environ.get("SESSION_HOURS", "12"))
MAX_FAILURES = 5
MAX_FAILURES_PER_IP = 20
MAX_REQUESTS_PER_IP = 10   # rejestracje + prośby o hasło z jednego IP w oknie czasowym
FAILURE_WINDOW_S = 15 * 60


def session_secret() -> str:
    """``SECRET_KEY`` ze środowiska albo losowy klucz trwale zapisany w ``DATA_DIR``."""
    env = os.environ.get("SECRET_KEY", "").strip()
    if env:
        return env
    path = secret_path()
    if path.exists():
        return path.read_text(encoding="utf-8").strip()
    key = secrets.token_urlsafe(48)
    path.write_text(key, encoding="utf-8")
    try:
        os.chmod(path, 0o660)  # grupa = maska ACL: dostęp dla admina hosta (roch)
    except OSError:
        pass
    return key


# --- limit prób logowania -------------------------------------------------------
class _RateLimiter:
    """Liczy nieudane próby w oknie ``FAILURE_WINDOW_S`` sekund."""

    def __init__(self) -> None:
        self._events: dict[str, deque[float]] = {}
        self._lock = threading.Lock()

    def count(self, key: str) -> int:
        now = time.monotonic()
        with self._lock:
            q = self._events.get(key)
            if not q:
                return 0
            while q and now - q[0] > FAILURE_WINDOW_S:
                q.popleft()
            return len(q)

    def fail(self, *keys: str) -> None:
        now = time.monotonic()
        with self._lock:
            for k in keys:
                self._events.setdefault(k, deque()).append(now)

    def reset(self, key: str) -> None:
        with self._lock:
            self._events.pop(key, None)


limiter = _RateLimiter()


def client_ip(request: Request) -> str:
    return request.client.host if request.client else "?"


def check_credentials(request: Request, email: str, password: str) -> str:
    """Zwróć znormalizowany e-mail albo rzuć 401/429."""
    email = users.normalize_email(email)
    email_key, ip_key = f"email:{email}", f"ip:{client_ip(request)}"
    # Limit IP jest luźniejszy — kilka osób może logować się zza jednego NAT-u.
    if limiter.count(email_key) >= MAX_FAILURES or limiter.count(ip_key) >= MAX_FAILURES_PER_IP:
        raise HTTPException(status.HTTP_429_TOO_MANY_REQUESTS,
                            "Za dużo nieudanych prób. Spróbuj ponownie za kilkanaście minut.")
    if not users.verify(email, password):
        limiter.fail(email_key, ip_key)
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "Nieprawidłowy e-mail lub hasło.")
    limiter.reset(email_key)
    return email


def throttle_requests(request: Request) -> None:
    """Limit formularzy bez logowania (rejestracja, prośba o hasło) — per IP."""
    key = f"req:{client_ip(request)}"
    if limiter.count(key) >= MAX_REQUESTS_PER_IP:
        raise HTTPException(status.HTTP_429_TOO_MANY_REQUESTS,
                            "Za dużo zgłoszeń. Spróbuj ponownie za kilkanaście minut.")
    limiter.fail(key)


# --- sesja ------------------------------------------------------------------------
def login_session(request: Request, email: str) -> None:
    request.session.clear()
    request.session["email"] = email
    request.session["exp"] = int(time.time()) + SESSION_HOURS * 3600


def logout_session(request: Request) -> None:
    request.session.clear()


def session_user(request: Request) -> str | None:
    email = request.session.get("email")
    exp = request.session.get("exp", 0)
    if not email or exp < time.time():
        return None
    # Konto usunięte (albo nieaktywne) → sesja przestaje działać od razu.
    if not users.get_active(email):
        return None
    return email


def _header_user(request: Request) -> str | None:
    """Użytkownik z nagłówka ``Authorization`` (Bearer albo Basic); brak nagłówka → None."""
    header = request.headers.get("authorization", "")
    scheme, _, value = header.partition(" ")
    value = value.strip()
    if scheme.lower() == "bearer" and value:
        found = users.token_user(value)
        if not found:
            raise HTTPException(status.HTTP_401_UNAUTHORIZED, "Token jest nieważny, wygasł albo został unieważniony.")
        request.state.token_id = found[1]
        return found[0]
    if scheme.lower() != "basic" or not value:
        return None
    try:
        decoded = base64.b64decode(value, validate=True).decode("utf-8")
    except (binascii.Error, UnicodeDecodeError):
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "Niepoprawny nagłówek Authorization.")
    email, sep, password = decoded.partition(":")
    if not sep:
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "Niepoprawny nagłówek Authorization.")
    return check_credentials(request, email, password)


# Tylko dla dokumentacji OpenAPI (przycisk „Authorize” w /docs) — samo sprawdzenie jest niżej.
_bearer_doc = HTTPBearer(auto_error=False, description="Token z `POST /auth/token`")


def current_user(request: Request, _doc: object = Depends(_bearer_doc)) -> str:
    """Zależność FastAPI: zalogowany użytkownik (sesja, token Bearer albo Basic)."""
    user = session_user(request) or _header_user(request)
    if not user:
        raise HTTPException(
            status.HTTP_401_UNAUTHORIZED,
            "Wymagane logowanie.",
            # Bez "WWW-Authenticate: Basic" — przeglądarka nie pokaże wtedy
            # własnego okienka logowania zamiast naszej strony.
        )
    request.state.user = user
    return user


def current_admin(request: Request, _doc: object = Depends(_bearer_doc)) -> str:
    """Zależność FastAPI: zalogowany administrator."""
    user = current_user(request)
    account = users.get_active(user)
    if not account or account["role"] != "admin":
        raise HTTPException(status.HTTP_403_FORBIDDEN, "Tylko dla administratora.")
    return user

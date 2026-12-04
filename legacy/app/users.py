"""Konta użytkowników w ``DATA_DIR/users.json``.

Hasła: Argon2id z hashem 256-bitowym (32 bajty). Nigdy nie zapisujemy haseł
jawnym tekstem ani „gołego” SHA-256 — Argon2id jest celowo wolny i pamięciożerny,
więc wyciek pliku nie pozwala szybko łamać haseł na GPU.

Format pliku::

    {
      "users": [
        {
          "email": "jan@zhr.pl",
          "password_hash": "$argon2id$v=19$...",   # null dla zgłoszeń czekających na akceptację
          "role": "user",                           # "user" | "admin"
          "status": "active",                       # "active" | "pending"
          "unit": "V ŚDH Patria",
          "collect": true,                          # zgoda na zbieranie danych; null = jeszcze nie pytano
          "consent_at": "2026-09-25 14:00",
          "reset_requested": null,                  # data prośby o nowe hasło
          "created": "2026-09-25 14:00",
          "tokens": [                               # tokeny urządzeń (aplikacja mobilna); może nie być
            {
              "id": "3f9c0a1b2c3d4e5f",             # publiczny identyfikator (do unieważnienia)
              "hash": "<sha256 hex tokenu>",        # sam token nie jest nigdzie zapisany
              "name": "Telefon Jana",
              "created": 1790000000,                # czas uniksowy (s)
              "last_used": 1790003600,              # aktualizowany najwyżej raz na godzinę
              "expires": 1797776000                 # created + 90 dni, bez przedłużania
            }
          ]
        }
      ]
    }

Tokeny urządzeń to losowe ``secrets.token_urlsafe(32)`` (256 bitów). Przy takiej
entropii wystarczy SHA-256 (bez Argon2) — nie da się ich zgadywać słownikiem.
Zmiana hasła (własna lub przez admina) i usunięcie konta unieważniają wszystkie tokeny.

Zarządzanie z linii poleceń (w kontenerze)::

    docker compose exec app python -m app.users list
    docker compose exec app python -m app.users add jan@zhr.pl [--admin] [--unit "..."]
    docker compose exec app python -m app.users approve jan@zhr.pl
    docker compose exec app python -m app.users passwd jan@zhr.pl
    docker compose exec app python -m app.users role jan@zhr.pl admin
    docker compose exec app python -m app.users remove jan@zhr.pl
    docker compose exec app python -m app.users tokens jan@zhr.pl [--revoke ID | --revoke-all]
"""
from __future__ import annotations

import argparse
import getpass
import hashlib
import hmac
import json
import os
import re
import secrets
import sys
import threading
import time
from datetime import datetime, timezone
from typing import Any

from argon2 import PasswordHasher
from argon2.exceptions import InvalidHashError, VerificationError, VerifyMismatchError

from .core.paths import users_path

MIN_PASSWORD_LEN = 10
MAX_PENDING = 50          # limit zgłoszeń czekających na akceptację (ochrona przed zalewem)
MAX_UNIT_LEN = 200
ROLES = ("user", "admin")
TOKEN_DAYS = 90           # ważność tokenu urządzenia (stała, bez przedłużania)
MAX_TOKENS = 20           # na konto; przy nadmiarze znika najstarszy
MAX_DEVICE_NAME_LEN = 100
TOKEN_TOUCH_S = 3600      # last_used zapisujemy najwyżej raz na godzinę (mniej zapisów na dysk)
_EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")

_hasher = PasswordHasher(hash_len=32)  # Argon2id, hash 256 bit
_lock = threading.RLock()
# Hash do weryfikacji, gdy e-maila nie ma na liście — czas odpowiedzi jest
# taki sam jak przy złym haśle, więc nie da się zgadywać istniejących kont.
_DUMMY_HASH = _hasher.hash("nieistniejace-konto")


def _now() -> str:
    return datetime.now().strftime("%Y-%m-%d %H:%M")


def allowed_domains() -> tuple[str, ...]:
    """Domeny dozwolone w formularzu rejestracji: ``ALLOWED_EMAIL_DOMAIN`` (po przecinku),
    domyślnie ``zhr.pl``. Konta dodawane przez admina mogą mieć dowolną domenę."""
    raw = os.environ.get("ALLOWED_EMAIL_DOMAIN", "zhr.pl")
    return tuple(d.strip().lower().lstrip("@") for d in raw.split(",") if d.strip())


def normalize_email(email: str) -> str:
    return (email or "").strip().lower()


def domain_allowed(email: str) -> bool:
    return normalize_email(email).rpartition("@")[2] in allowed_domains()


def validate_email(email: str, registration: bool = False) -> str:
    email = normalize_email(email)
    if not _EMAIL_RE.match(email):
        raise ValueError(f"Niepoprawny adres e-mail: {email!r}")
    if registration and not domain_allowed(email):
        raise ValueError("Dozwolone są tylko adresy w domenie: "
                         + ", ".join("@" + d for d in allowed_domains()))
    return email


def validate_password(password: str) -> None:
    if len(password or "") < MIN_PASSWORD_LEN:
        raise ValueError(f"Hasło musi mieć co najmniej {MIN_PASSWORD_LEN} znaków.")


def hash_password(password: str) -> str:
    return _hasher.hash(password)


def generate_password() -> str:
    """Losowe hasło do przekazania użytkownikowi (16 znaków, ~96 bitów)."""
    return secrets.token_urlsafe(12)


# --- plik -------------------------------------------------------------------
def _load() -> dict[str, Any]:
    path = users_path()
    if not path.exists():
        return {"users": []}
    with open(path, "r", encoding="utf-8") as fh:
        data = json.load(fh)
    data.setdefault("users", [])
    for user in data["users"]:
        # Starsze wpisy (sprzed ról) — domyślne wartości.
        user.setdefault("role", "user")
        user.setdefault("status", "active")
        user.setdefault("unit", "")
        user.setdefault("collect", None)
        user.setdefault("consent_at", None)
        user.setdefault("reset_requested", None)
    return data


def _save(data: dict[str, Any]) -> None:
    path = users_path()
    tmp = f"{path}.tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(data, fh, indent=2, ensure_ascii=False)
    os.replace(tmp, path)
    try:
        os.chmod(path, 0o660)  # grupa = maska ACL: dostęp dla admina hosta (roch)
    except OSError:
        pass


def _find(data: dict[str, Any], email: str) -> dict[str, Any] | None:
    email = normalize_email(email)
    for user in data["users"]:
        if normalize_email(user.get("email", "")) == email:
            return user
    return None


def _require(data: dict[str, Any], email: str) -> dict[str, Any]:
    user = _find(data, email)
    if not user:
        raise ValueError(f"Brak użytkownika {normalize_email(email)}.")
    return user


def _public(user: dict[str, Any]) -> dict[str, Any]:
    return {k: v for k, v in user.items() if k not in ("password_hash", "tokens")}


def _active_admins(data: dict[str, Any]) -> list[str]:
    return [u["email"] for u in data["users"] if u["role"] == "admin" and u["status"] == "active"]


def _ensure_admin_left(data: dict[str, Any], losing: str) -> None:
    if _active_admins(data) == [normalize_email(losing)]:
        raise ValueError("To ostatni administrator — najpierw nadaj rolę admina komuś innemu.")


def _clean_unit(unit: str | None) -> str:
    return (unit or "").strip()[:MAX_UNIT_LEN]


# --- odczyt -------------------------------------------------------------------
def list_users() -> list[str]:
    return [u["email"] for u in _load()["users"]]


def all_users() -> list[dict[str, Any]]:
    """Wszystkie konta bez hashy haseł (dla panelu admina)."""
    return [_public(u) for u in _load()["users"]]


def get(email: str) -> dict[str, Any] | None:
    user = _find(_load(), email)
    return _public(user) if user else None


def get_active(email: str) -> dict[str, Any] | None:
    user = get(email)
    return user if user and user["status"] == "active" else None


def has_users() -> bool:
    return bool(_load()["users"])


# --- zmiany -------------------------------------------------------------------
def add_user(email: str, password: str, role: str = "user", unit: str = "",
             collect: bool | None = None) -> None:
    """Dodaj aktywne konto (admin / CLI)."""
    email = validate_email(email)
    validate_password(password)
    if role not in ROLES:
        raise ValueError(f"Nieznana rola: {role}")
    with _lock:
        data = _load()
        if _find(data, email):
            raise ValueError(f"Użytkownik {email} już istnieje.")
        data["users"].append({
            "email": email,
            "password_hash": hash_password(password),
            "role": role,
            "status": "active",
            "unit": _clean_unit(unit),
            "collect": collect,
            "consent_at": _now() if collect is not None else None,
            "reset_requested": None,
            "created": _now(),
        })
        _save(data)


def register(email: str, unit: str, consent: bool) -> bool:
    """Zgłoszenie z formularza rejestracji (bez hasła, czeka na akceptację admina).

    Zwraca ``False``, gdy konto już istnieje albo kolejka jest pełna — wywołujący
    i tak odpowiada tak samo, żeby nie zdradzać, które adresy mają konta.
    """
    email = validate_email(email, registration=True)
    unit = _clean_unit(unit)
    if not unit:
        raise ValueError("Podaj swoją jednostkę.")
    with _lock:
        data = _load()
        if _find(data, email):
            return False
        if sum(1 for u in data["users"] if u["status"] == "pending") >= MAX_PENDING:
            return False
        data["users"].append({
            "email": email,
            "password_hash": None,
            "role": "user",
            "status": "pending",
            "unit": unit,
            "collect": bool(consent),
            "consent_at": _now(),
            "reset_requested": None,
            "created": _now(),
        })
        _save(data)
        return True


def approve(email: str, password: str) -> None:
    validate_password(password)
    with _lock:
        data = _load()
        user = _require(data, email)
        if user["status"] != "pending":
            raise ValueError("To konto jest już aktywne.")
        user["status"] = "active"
        user["password_hash"] = hash_password(password)
        _save(data)


def set_password(email: str, password: str) -> None:
    """Ustaw hasło (admin / CLI). Zamyka prośbę o nowe hasło."""
    validate_password(password)
    with _lock:
        data = _load()
        user = _require(data, email)
        if user["status"] != "active":
            raise ValueError("Konto czeka na akceptację — użyj „Akceptuj”.")
        user["password_hash"] = hash_password(password)
        user["reset_requested"] = None
        user.pop("tokens", None)  # nowe hasło = wylogowanie wszystkich urządzeń
        _save(data)


def change_password(email: str, old: str, new: str) -> None:
    """Zmiana hasła przez samego użytkownika — wymaga starego hasła."""
    if not verify(email, old):
        raise ValueError("Obecne hasło jest nieprawidłowe.")
    if old == new:
        raise ValueError("Nowe hasło musi się różnić od obecnego.")
    set_password(email, new)


def request_reset(email: str) -> None:
    """Prośba o nowe hasło — admin zobaczy ją w panelu. Nieznany e-mail: nic nie rób."""
    with _lock:
        data = _load()
        user = _find(data, email)
        if user and user["status"] == "active":
            user["reset_requested"] = _now()
            _save(data)


def set_role(email: str, role: str) -> None:
    if role not in ROLES:
        raise ValueError(f"Nieznana rola: {role}")
    with _lock:
        data = _load()
        user = _require(data, email)
        if user["role"] == "admin" and role != "admin":
            _ensure_admin_left(data, email)
        user["role"] = role
        _save(data)


def update_profile(email: str, unit: str | None = None, collect: bool | None = None) -> None:
    with _lock:
        data = _load()
        user = _require(data, email)
        if unit is not None:
            user["unit"] = _clean_unit(unit)
        if collect is not None:
            user["collect"] = bool(collect)
            user["consent_at"] = _now()
        _save(data)


def remove_user(email: str) -> None:
    with _lock:
        data = _load()
        user = _require(data, email)
        if user["role"] == "admin":
            _ensure_admin_left(data, email)
        data["users"].remove(user)
        _save(data)


def verify(email: str, password: str) -> bool:
    """Sprawdź dane logowania aktywnego konta. Odświeża hash, gdy zmieniły się parametry Argon2."""
    with _lock:
        data = _load()
        user = _find(data, email)
        active = bool(user and user["status"] == "active" and user.get("password_hash"))
        stored = user["password_hash"] if active else _DUMMY_HASH
        try:
            _hasher.verify(stored, password or "")
        except (VerifyMismatchError, VerificationError, InvalidHashError):
            return False
        if not active:
            return False
        if _hasher.check_needs_rehash(stored):
            user["password_hash"] = hash_password(password)
            _save(data)
        return True


# --- tokeny urządzeń (aplikacja mobilna) ------------------------------------------
def _epoch() -> int:
    return int(time.time())


def iso_time(ts: int | None) -> str | None:
    """Czas uniksowy → ISO 8601 UTC (dla API)."""
    if not ts:
        return None
    return datetime.fromtimestamp(ts, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _token_hash(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def _token_public(t: dict[str, Any]) -> dict[str, Any]:
    return {"id": t["id"], "name": t.get("name", ""), "created": iso_time(t.get("created")),
            "last_used": iso_time(t.get("last_used")), "expires": iso_time(t.get("expires"))}


def issue_token(email: str, device_name: str) -> tuple[str, dict[str, Any]]:
    """Nowy token dla aktywnego konta. Zwraca ``(token, opis)`` — token jest pokazywany tylko raz."""
    name = " ".join((device_name or "").split())[:MAX_DEVICE_NAME_LEN] or "urządzenie"
    token = secrets.token_urlsafe(32)
    now = _epoch()
    record = {"id": secrets.token_hex(8), "hash": _token_hash(token), "name": name,
              "created": now, "last_used": now, "expires": now + TOKEN_DAYS * 86400}
    with _lock:
        data = _load()
        user = _require(data, email)
        if user["status"] != "active":
            raise ValueError("Konto nie jest aktywne.")
        tokens = [t for t in user.get("tokens", []) if t.get("expires", 0) > now]
        tokens.append(record)
        user["tokens"] = sorted(tokens, key=lambda t: t.get("created", 0))[-MAX_TOKENS:]
        _save(data)
    return token, _token_public(record)


def token_user(token: str) -> tuple[str, str] | None:
    """Token → ``(e-mail, id tokenu)`` dla aktywnego konta; ``None``, gdy nieznany lub wygasł."""
    if not token or len(token) > 200:
        return None
    digest = _token_hash(token)
    now = _epoch()
    with _lock:
        data = _load()
        for user in data["users"]:
            for t in user.get("tokens", []):
                if not hmac.compare_digest(t.get("hash", ""), digest):
                    continue
                if user["status"] != "active" or t.get("expires", 0) <= now:
                    return None
                if now - t.get("last_used", 0) >= TOKEN_TOUCH_S:
                    t["last_used"] = now
                    _save(data)
                return user["email"], t["id"]
    return None


def list_tokens(email: str) -> list[dict[str, Any]]:
    """Urządzenia konta (bez hashy), najnowsze na początku; wygasłe pomijane."""
    user = _find(_load(), email)
    now = _epoch()
    tokens = [t for t in (user or {}).get("tokens", []) if t.get("expires", 0) > now]
    return [_token_public(t) for t in sorted(tokens, key=lambda t: -t.get("created", 0))]


def revoke_token(email: str, token_id: str) -> bool:
    """Unieważnij jeden token konta. ``False``, gdy takiego nie ma."""
    with _lock:
        data = _load()
        user = _find(data, email)
        tokens = (user or {}).get("tokens", [])
        left = [t for t in tokens if t.get("id") != token_id]
        if len(left) == len(tokens):
            return False
        user["tokens"] = left
        _save(data)
        return True


def revoke_all_tokens(email: str) -> int:
    with _lock:
        data = _load()
        user = _require(data, email)
        count = len(user.pop("tokens", []) or [])
        if count:
            _save(data)
        return count


def bootstrap_from_env() -> None:
    """Pierwsze konto (admin) z ``ADMIN_EMAIL`` / ``ADMIN_PASSWORD``, gdy lista jest pusta."""
    email = os.environ.get("ADMIN_EMAIL", "").strip()
    password = os.environ.get("ADMIN_PASSWORD", "")
    if email and password and not has_users():
        add_user(email, password, role="admin")
        print(f"[users] Utworzono pierwsze konto (admin): {normalize_email(email)}", flush=True)


# --- CLI ------------------------------------------------------------------------
def _ask_password() -> str:
    first = getpass.getpass("Hasło (puste = wygeneruj): ")
    if not first:
        return ""
    second = getpass.getpass("Powtórz hasło: ")
    if first != second:
        raise ValueError("Hasła się różnią.")
    return first


def _password_or_generated() -> tuple[str, bool]:
    password = _ask_password()
    return (password, False) if password else (generate_password(), True)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="python -m app.users", description="Zarządzanie kontami.")
    sub = parser.add_subparsers(dest="cmd", required=True)
    sub.add_parser("list", help="pokaż konta")
    add = sub.add_parser("add", help="dodaj aktywne konto")
    add.add_argument("email")
    add.add_argument("--admin", action="store_true", help="z rolą administratora")
    add.add_argument("--unit", default="", help="jednostka użytkownika")
    for name, text in (("approve", "zaakceptuj zgłoszenie"), ("passwd", "ustaw hasło"),
                       ("remove", "usuń konto")):
        sub.add_parser(name, help=text).add_argument("email")
    role = sub.add_parser("role", help="zmień rolę")
    role.add_argument("email")
    role.add_argument("role", choices=ROLES)
    tokens = sub.add_parser("tokens", help="urządzenia (tokeny API) konta")
    tokens.add_argument("email")
    group = tokens.add_mutually_exclusive_group()
    group.add_argument("--revoke", metavar="ID", help="unieważnij token o tym id")
    group.add_argument("--revoke-all", action="store_true", help="unieważnij wszystkie tokeny")
    sub.add_parser("hash", help="tylko wygeneruj hash hasła (nic nie zapisuje)")
    args = parser.parse_args(argv)

    def show_password(password: str, generated: bool) -> None:
        if generated:
            print(f"Wygenerowane hasło (przekaż użytkownikowi, nie jest nigdzie zapisane): {password}")

    try:
        if args.cmd == "list":
            rows = all_users()
            for u in rows:
                flags = " [prośba o hasło]" if u["reset_requested"] else ""
                print(f"{u['email']:<35} {u['role']:<6} {u['status']:<8} {u['unit']}{flags}")
            if not rows:
                print("(brak kont)")
        elif args.cmd == "add":
            password, generated = _password_or_generated()
            add_user(args.email, password, role="admin" if args.admin else "user", unit=args.unit)
            print(f"Dodano {normalize_email(args.email)}.")
            show_password(password, generated)
        elif args.cmd == "approve":
            password, generated = _password_or_generated()
            approve(args.email, password)
            print(f"Zaakceptowano {normalize_email(args.email)}.")
            show_password(password, generated)
        elif args.cmd == "passwd":
            password, generated = _password_or_generated()
            set_password(args.email, password)
            print(f"Zmieniono hasło dla {normalize_email(args.email)}.")
            show_password(password, generated)
        elif args.cmd == "role":
            set_role(args.email, args.role)
            print(f"{normalize_email(args.email)}: rola {args.role}.")
        elif args.cmd == "remove":
            remove_user(args.email)
            print(f"Usunięto {normalize_email(args.email)}.")
        elif args.cmd == "tokens":
            _require(_load(), args.email)
            if args.revoke:
                if not revoke_token(args.email, args.revoke):
                    raise ValueError(f"Brak tokenu {args.revoke}.")
                print(f"Unieważniono token {args.revoke}.")
            elif args.revoke_all:
                print(f"Unieważniono tokenów: {revoke_all_tokens(args.email)}.")
            else:
                rows = list_tokens(args.email)
                for t in rows:
                    print(f"{t['id']}  {t['name']:<30} utworzony {t['created']}  "
                          f"użyty {t['last_used']}  wygasa {t['expires']}")
                if not rows:
                    print("(brak urządzeń)")
        elif args.cmd == "hash":
            password = getpass.getpass("Hasło: ")
            validate_password(password)
            print(hash_password(password))
    except ValueError as exc:
        print(f"Błąd: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())

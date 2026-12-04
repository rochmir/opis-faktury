"""Serwer HTTP: interfejs webowy + REST API (FastAPI).

Uruchomienie lokalne (poza Dockerem)::

    DATA_DIR=./data COOKIE_SECURE=0 uvicorn app.main:app --reload
"""
from __future__ import annotations

import json
import logging
import os
import urllib.parse
from datetime import date
from pathlib import Path
from typing import Annotated

from fastapi import BackgroundTasks, Depends, FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.openapi.docs import get_swagger_ui_html
from fastapi.responses import FileResponse, JSONResponse, RedirectResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field, ValidationError
from starlette.concurrency import run_in_threadpool
from starlette.middleware.sessions import SessionMiddleware

from . import __version__, ai, auth, buyers, captcha, categorize, collect, profiles, receipt, users
from .core.paths import resource_path
from .service import CATEGORY_LABELS, CompileError, check_invoice_pdf, pdf_text as service_pdf_text, DocumentInput, CategoryInput, GeneratorService, UserError

log = logging.getLogger("opisfv")
logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")

STATIC_DIR = Path(__file__).resolve().parent / "static"
COOKIE_SECURE = os.environ.get("COOKIE_SECURE", "1") not in ("0", "false", "no")
# Publiczny adres aplikacji — do gotowych maili z hasłem (panel admina).
APP_URL = os.environ.get("APP_URL", "").strip().rstrip("/")
MAX_AI_TEXT_CHARS = 100_000  # wklejony tekst faktury dla AI

users.bootstrap_from_env()
if not users.has_users():
    log.warning("Brak kont! Dodaj: docker compose exec app python -m app.users add EMAIL --admin")
if not captcha.enabled():
    log.warning("Captcha wyłączona — ustaw TURNSTILE_SITE_KEY i TURNSTILE_SECRET_KEY w .env.")

service = GeneratorService()

app = FastAPI(
    title="Generator Opisu Faktury — API",
    version=__version__,
    description=(
        "Wszystkie endpointy `/api/*` wymagają logowania: ciasteczko sesji "
        "(po `POST /auth/login`), token urządzenia `Authorization: Bearer <token>` "
        "(po `POST /auth/token`, ważny 90 dni) albo `Authorization: Basic base64(email:hasło)`."
    ),
    docs_url=None, redoc_url=None, openapi_url=None,  # udostępniane niżej, tylko po zalogowaniu
)
app.add_middleware(
    SessionMiddleware,
    secret_key=auth.session_secret(),
    session_cookie="opisfv_session",
    max_age=auth.SESSION_HOURS * 3600,
    same_site="strict",
    https_only=COOKIE_SECURE,
)

# Turnstile ładuje skrypt i ramkę z challenges.cloudflare.com — tylko gdy captcha jest włączona.
_CAPTCHA_SRC = f" {captcha.SCRIPT_ORIGIN}" if captcha.enabled() else ""
CSP = (
    f"default-src 'self'; script-src 'self'{_CAPTCHA_SRC}; img-src 'self' data: blob:; "
    f"frame-src 'self' blob:{_CAPTCHA_SRC}; "
    "object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'self'"
)


@app.middleware("http")
async def security_headers(request: Request, call_next):
    response = await call_next(request)
    response.headers.setdefault("X-Content-Type-Options", "nosniff")
    response.headers.setdefault("Referrer-Policy", "no-referrer")
    response.headers.setdefault("X-Frame-Options", "SAMEORIGIN")
    if not request.url.path.startswith("/docs"):
        response.headers.setdefault("Content-Security-Policy", CSP)
    if request.url.path.startswith(("/api", "/auth")):
        response.headers.setdefault("Cache-Control", "no-store")
    elif request.url.path.startswith("/static/") or request.url.path in ("/", "/login"):
        # Zawsze rewaliduj (tani 304 po ETagu) — inaczej Cloudflare/przeglądarka
        # trzymają stary JS/CSS przez godziny i strona psuje się po aktualizacji.
        response.headers["Cache-Control"] = "no-cache"
    return response


@app.exception_handler(UserError)
async def _user_error(_request: Request, exc: UserError):
    return JSONResponse({"detail": str(exc)}, status_code=400)


@app.exception_handler(ai.AIError)
async def _ai_error(_request: Request, exc: ai.AIError):
    return JSONResponse({"detail": str(exc)}, status_code=exc.status)


@app.exception_handler(CompileError)
async def _compile_error(_request: Request, exc: CompileError):
    return JSONResponse({"detail": str(exc), "log": exc.log_tail}, status_code=500)


User = Annotated[str, Depends(auth.current_user)]
Admin = Annotated[str, Depends(auth.current_admin)]


def _profile(email: str) -> profiles.Profile:
    """Ustawienia, baza i historia zalogowanego użytkownika."""
    account = users.get(email) or {}
    return profiles.get(email, account.get("unit", ""))


def _users_op(fn, *args, **kwargs):
    """Wywołaj operację z ``users``; ``ValueError`` → 400 z komunikatem dla użytkownika."""
    try:
        return fn(*args, **kwargs)
    except ValueError as exc:
        raise UserError(str(exc)) from exc


# --- modele API -------------------------------------------------------------------
Short = Annotated[str, Field(max_length=300)]


Password = Annotated[str, Field(max_length=500)]
CaptchaToken = Annotated[str, Field(max_length=2048)] | None


class LoginIn(BaseModel):
    email: Short
    password: Password
    captcha: CaptchaToken = None


class TokenIn(BaseModel):
    email: Short
    password: Password
    device_name: Annotated[str, Field(max_length=users.MAX_DEVICE_NAME_LEN)] = Field(
        "", description="Nazwa urządzenia widoczna w „Moje konto” → „Urządzenia”.")


class RegisterIn(BaseModel):
    email: Short
    unit: Short
    consent: bool = Field(False, description="Zgoda na zbieranie danych faktur i opisów.")
    captcha: CaptchaToken = None


class ResetRequestIn(BaseModel):
    email: Short
    captcha: CaptchaToken = None


class AccountIn(BaseModel):
    unit: Short | None = None
    collect: bool | None = None


class PasswordChangeIn(BaseModel):
    old: Password
    new: Password


class DeleteAccountIn(BaseModel):
    password: Password


class AdminUserIn(BaseModel):
    email: Short
    role: Annotated[str, Field(pattern="^(user|admin)$")] = "user"
    unit: Short = ""
    password: Password = Field("", description="Puste = wygeneruj losowe.")


class AdminPasswordIn(BaseModel):
    password: Password = Field("", description="Puste = wygeneruj losowe.")


class RoleIn(BaseModel):
    role: Annotated[str, Field(pattern="^(user|admin)$")]


class CategoryIn(BaseModel):
    key: Annotated[str, Field(max_length=10)]
    cel: Short = ""
    kwota: Annotated[str, Field(max_length=100)] = ""


_NON_DOCUMENT = {"ai_suggestion_id", "categorization_id", "items"}   # pola poza DocumentInput


class ItemIn(BaseModel):
    """Pozycja paragonu / faktury z formularza — tylko do nauki pamięci kategorii i zbioru danych."""
    name: Annotated[str, Field(max_length=200)]
    raw_name: Annotated[str, Field(max_length=200)] = Field("", description="Nazwa z odczytu (przed edycją).")
    amount: Annotated[str, Field(max_length=50)] = ""
    category: Annotated[str, Field(max_length=10)] | None = Field(None, description="Wybrana kategoria; null = nieprzypisane.")
    ai_category: Annotated[str, Field(max_length=10)] | None = Field(
        None, description="`category` z odpowiedzi `/api/ai/categorize` (null dla pozycji dodanych ręcznie).")


class CategoryLabelIn(BaseModel):
    name: Annotated[str, Field(max_length=300)]
    category: Annotated[str, Field(max_length=10)]


class ResolveIn(BaseModel):
    category: Annotated[str, Field(max_length=10)] | None = Field(None, description="null = odrzuć.")


class DocumentIn(BaseModel):
    unit: Short
    invoice_number: Short = ""
    categories: Annotated[list[CategoryIn], Field(max_length=20)] = []
    uwagi: Annotated[str, Field(max_length=1000)] = ""
    refundacja: Short = "Nie dotyczy"
    forma_zwrotu: Short = "nie dotyczy"
    data_wplywu: date | None = Field(None, description="Domyślnie dzisiaj; pole trafia na opis tylko przy innej dacie.")
    forma_korekty: Short = "nie dotyczy"
    kwota_15: Short = "nie dotyczy"
    zaksiegowano: Short = Field("", description="Puste = suma kwot kategorii.")
    zawyzona: Short = "nie dotyczy"
    poz_bank: Short = "nie dotyczy"
    ai_suggestion_id: Annotated[str, Field(max_length=64)] = Field(
        "", description="Id podpowiedzi AI z `/api/ai/*` — tylko do zbioru danych (za zgodą), "
                        "nie wpływa na PDF ani historię.")
    categorization_id: Annotated[str, Field(max_length=64)] = Field(
        "", description="Id rozpoznania pozycji z `/api/ai/categorize` — do zbioru danych (za zgodą).")
    items: Annotated[list[ItemIn], Field(max_length=300)] = Field(
        [], description="Pozycje końcowe — uczą pamięć kategorii (admin zawsze, user za zgodą); "
                        "nie wpływają na PDF ani historię.")

    def to_input(self) -> DocumentInput:
        data = self.model_dump(exclude=_NON_DOCUMENT)
        data["categories"] = [CategoryInput(**c) for c in data["categories"]]
        return DocumentInput(**data)


class SettingsIn(BaseModel):
    unit: Short | None = None
    arkusz: Annotated[str, Field(max_length=500)] | None = None
    refundacja: Short | None = None
    forma_zwrotu: Short | None = None
    forma_korekty: Short | None = None
    kwota_15: Short | None = None
    zaksiegowano: Short | None = None
    zawyżona: Short | None = None
    poz_bank: Short | None = None
    buyer_id: Short | None = None


class BuyerIn(BaseModel):
    """Dane nabywcy; szczegółową walidację (NIP, kod pocztowy) robi `buyers`."""
    name: Annotated[str, Field(max_length=300)] = ""
    street: Annotated[str, Field(max_length=300)] = ""
    postal_code: Annotated[str, Field(max_length=30)] = ""
    city: Annotated[str, Field(max_length=300)] = ""
    nip: Annotated[str, Field(max_length=30)] = ""


class CalcIn(BaseModel):
    expr: Annotated[str, Field(max_length=200)]


def _pdf_response(pdf: bytes, filename: str) -> Response:
    ascii_name = filename.encode("ascii", "replace").decode().replace("?", "_").replace('"', "")
    quoted = urllib.parse.quote(filename)
    return Response(pdf, media_type="application/pdf", headers={
        "Content-Disposition": f"inline; filename=\"{ascii_name}\"; filename*=UTF-8''{quoted}",
    })


# --- strony ---------------------------------------------------------------------
@app.get("/", include_in_schema=False)
def index(request: Request):
    if not auth.session_user(request):
        return RedirectResponse("/login", status_code=303)
    return FileResponse(STATIC_DIR / "index.html")


@app.get("/login", include_in_schema=False)
def login_page(request: Request):
    if auth.session_user(request):
        return RedirectResponse("/", status_code=303)
    return FileResponse(STATIC_DIR / "login.html")


@app.get("/icon.png", include_in_schema=False)
def icon():
    return FileResponse(resource_path("icon.png"))


@app.get("/healthz", include_in_schema=False)
def healthz():
    return {"ok": True}


app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")


# --- logowanie ------------------------------------------------------------------
@app.get("/auth/config", tags=["auth"])
def auth_config(request: Request):
    """Publiczna konfiguracja strony logowania: klucz captchy, dozwolone domeny, treść zgody."""
    needs_captcha = captcha.enabled() and not captcha.exempt(auth.client_ip(request))
    return {
        "captcha_site_key": captcha.site_key() if needs_captcha else "",
        "domains": list(users.allowed_domains()),  # tylko dla formularza rejestracji
        "min_password": users.MIN_PASSWORD_LEN,
        "notice": collect.NOTICE,
    }


@app.post("/auth/login", tags=["auth"])
def login(request: Request, body: LoginIn):
    captcha.require(body.captcha, auth.client_ip(request))
    email = auth.check_credentials(request, body.email, body.password)
    auth.login_session(request, email)
    log.info("login ok: %s (%s)", email, auth.client_ip(request))
    return {"email": email}


@app.post("/auth/logout", tags=["auth"])
def logout(request: Request):
    auth.logout_session(request)
    return {"ok": True}


@app.post("/auth/register", tags=["auth"])
def register(request: Request, body: RegisterIn):
    """Zgłoszenie konta (bez hasła). Administrator akceptuje je w panelu i przekazuje hasło."""
    auth.throttle_requests(request)
    captcha.require(body.captcha, auth.client_ip(request))
    created = _users_op(users.register, body.email, body.unit, body.consent)
    if created:
        log.info("register: %s (%s)", users.normalize_email(body.email), auth.client_ip(request))
    # Ta sama odpowiedź, gdy konto już istnieje — nie zdradzamy, kto ma konto.
    return {"ok": True}


@app.post("/auth/reset-request", tags=["auth"])
def reset_request(request: Request, body: ResetRequestIn):
    """Prośba o nowe hasło — administrator zobaczy ją w panelu."""
    auth.throttle_requests(request)
    captcha.require(body.captcha, auth.client_ip(request))
    users.request_reset(body.email)
    log.info("reset request: %s (%s)", users.normalize_email(body.email), auth.client_ip(request))
    return {"ok": True}


def _me(email: str) -> dict:
    account = users.get_active(email) or {}
    data = {
        "email": email,
        "role": account.get("role", "user"),
        "unit": account.get("unit", ""),
        "collect": account.get("collect"),
        "consent_needed": account.get("collect") is None,
        "notice": collect.NOTICE,
        "app_url": APP_URL,
    }
    if data["role"] == "admin":
        everyone = users.all_users()
        data["pending"] = sum(1 for u in everyone if u["status"] == "pending")
        data["reset_requests"] = sum(1 for u in everyone if u["reset_requested"])
    return data


@app.get("/auth/me", tags=["auth"])
def me(user: User):
    return _me(user)


# --- tokeny urządzeń (aplikacja mobilna) ---------------------------------------------
@app.post("/auth/token", tags=["auth"])
def issue_token(request: Request, body: TokenIn):
    """Zaloguj urządzenie (np. aplikację mobilną): zwraca token do nagłówka
    `Authorization: Bearer <token>`, ważny 90 dni (bez przedłużania). Token jest pokazywany
    tylko raz. Bez captchy (aplikacja jej nie rozwiąże) — obowiązują limity nieudanych prób."""
    email = auth.check_credentials(request, body.email, body.password)
    token, info = _users_op(users.issue_token, email, body.device_name)
    log.info("token issued: %s, %r (%s)", email, info["name"], auth.client_ip(request))
    return {"token": token, "expires_at": info["expires"], "device_id": info["id"]}


@app.get("/auth/tokens", tags=["auth"])
def list_tokens(request: Request, user: User):
    """Twoje urządzenia (bez samych tokenów). `current` = token użyty w tym żądaniu."""
    current = getattr(request.state, "token_id", None)
    return [{**t, "current": t["id"] == current} for t in users.list_tokens(user)]


@app.delete("/auth/tokens/{token_id}", tags=["auth"])
def revoke_token(token_id: str, user: User):
    """Unieważnij token jednego urządzenia."""
    if not users.revoke_token(user, token_id):
        raise HTTPException(404, "Nie ma takiego urządzenia.")
    log.info("token revoked: %s (%s)", user, token_id)
    return {"ok": True}


# --- moje konto -------------------------------------------------------------------
@app.put("/api/account", tags=["moje konto"])
def update_account(body: AccountIn, user: User):
    """Zmień swoją jednostkę i/lub zgodę na zbieranie danych."""
    _users_op(users.update_profile, user, unit=body.unit, collect=body.collect)
    if body.collect is not None:
        log.info("consent: %s -> %s", user, body.collect)
    return _me(user)


@app.post("/api/account/password", tags=["moje konto"])
def change_own_password(body: PasswordChangeIn, user: User):
    """Zmiana hasła — wymaga obecnego hasła. Unieważnia tokeny wszystkich urządzeń."""
    _users_op(users.change_password, user, body.old, body.new)
    log.info("password change: %s", user)
    return {"ok": True}


@app.delete("/api/account", tags=["moje konto"])
def delete_account(request: Request, body: DeleteAccountIn, user: User):
    """Usuń swoje konto razem z zebranymi danymi. Wymaga hasła."""
    if not users.verify(user, body.password):
        raise UserError("Nieprawidłowe hasło.")
    _users_op(users.remove_user, user)
    collect.delete_user_data(user)
    categorize.forget_user(user)
    auth.logout_session(request)
    log.info("account deleted by owner: %s", user)
    return {"ok": True}


# --- panel administratora -----------------------------------------------------------
@app.get("/api/admin/users", tags=["administracja"])
def admin_list_users(_admin: Admin):
    return users.all_users()


@app.post("/api/admin/users", tags=["administracja"])
def admin_add_user(body: AdminUserIn, admin: Admin):
    """Dodaj aktywne konto. Zwraca hasło, jeśli zostało wygenerowane (pokazywane tylko raz)."""
    password = body.password or users.generate_password()
    _users_op(users.add_user, body.email, password, role=body.role, unit=body.unit)
    log.info("admin %s: add %s (%s)", admin, users.normalize_email(body.email), body.role)
    return {"email": users.normalize_email(body.email), "password": "" if body.password else password}


@app.post("/api/admin/users/{email}/approve", tags=["administracja"])
def admin_approve(email: str, body: AdminPasswordIn, admin: Admin):
    """Zaakceptuj zgłoszenie i ustaw hasło (puste = wygeneruj)."""
    password = body.password or users.generate_password()
    _users_op(users.approve, email, password)
    log.info("admin %s: approve %s", admin, email)
    return {"email": users.normalize_email(email), "password": "" if body.password else password}


@app.post("/api/admin/users/{email}/password", tags=["administracja"])
def admin_set_password(email: str, body: AdminPasswordIn, admin: Admin):
    """Ustaw nowe hasło (puste = wygeneruj). Zamyka prośbę o nowe hasło."""
    password = body.password or users.generate_password()
    _users_op(users.set_password, email, password)
    log.info("admin %s: password %s", admin, email)
    return {"email": users.normalize_email(email), "password": "" if body.password else password}


@app.put("/api/admin/users/{email}/role", tags=["administracja"])
def admin_set_role(email: str, body: RoleIn, admin: Admin):
    _users_op(users.set_role, email, body.role)
    log.info("admin %s: role %s -> %s", admin, email, body.role)
    return {"ok": True}


@app.delete("/api/admin/users/{email}", tags=["administracja"])
def admin_remove_user(email: str, admin: Admin):
    """Usuń konto (lub odrzuć zgłoszenie) razem z zebranymi danymi."""
    _users_op(users.remove_user, email)
    collect.delete_user_data(email)
    categorize.forget_user(users.normalize_email(email))
    log.info("admin %s: remove %s", admin, email)
    return {"ok": True}


@app.get("/api/admin/dataset.jsonl", tags=["administracja"], response_class=Response,
         responses={200: {"content": {"application/x-ndjson": {}}}})
def admin_dataset(admin: Admin):
    """Zbiór danych do oceny i uczenia AI: jeden rekord JSON na linię, tylko konta z aktualną zgodą."""
    lines = [json.dumps(r, ensure_ascii=False) for r in collect.dataset_records()]
    log.info("admin %s: dataset export (%d)", admin, len(lines))
    return Response("".join(line + "\n" for line in lines), media_type="application/x-ndjson",
                    headers={"Content-Disposition": 'attachment; filename="zbior.jsonl"'})


# --- pamięć kategorii (administracja) -----------------------------------------------
@app.get("/api/admin/categories/pending", tags=["administracja"])
def admin_categories_pending(_admin: Admin, limit: int = 100, offset: int = 0):
    """Przypisania userów czekające na decyzję (z najbliższym przypisaniem admina) + statystyki pamięci."""
    mem = categorize.memory()
    return {"items": mem.pending(max(1, min(limit, 500)), max(0, offset)), "stats": mem.stats()}


@app.post("/api/admin/categories/{label_id}/resolve", tags=["administracja"])
def admin_categories_resolve(label_id: int, body: ResolveIn, admin: Admin):
    """Zatwierdź przypisanie (`category`, także inną niż zgłoszona) albo odrzuć je (`null`)."""
    result = categorize.memory().resolve(label_id, admin=admin, category=body.category)
    log.info("admin %s: category resolve %d (%s)", admin, label_id, "ok" if body.category else "odrzucone")
    return result


@app.post("/api/admin/categories", tags=["administracja"])
def admin_categories_add(body: CategoryLabelIn, admin: Admin):
    """Dodaj przypisanie nazwy pozycji do kategorii wprost (od razu zweryfikowane)."""
    result = categorize.memory().add(body.name, body.category, user=admin, is_admin=True)
    log.info("admin %s: category add", admin)
    return result


# --- API --------------------------------------------------------------------------
@app.get("/api/meta", tags=["formularz"])
def meta(user: User):
    """Kategorie, podpowiedzi opisów, listy wyboru i wartości domyślne formularza (Twoje)."""
    return service.meta(_profile(user))


@app.post("/api/calc", tags=["formularz"])
def calc(body: CalcIn, _user: User):
    """Policz wyrażenie w polu kwoty, np. `12,50+7*2` → `26,50`."""
    return {"value": service.calc(body.expr)}


@app.post("/api/generate", tags=["generowanie"], response_class=Response,
          responses={200: {"content": {"application/pdf": {}}}})
def generate_json(body: DocumentIn, user: User, background: BackgroundTasks):
    """Sam opis (bez faktury) z danych JSON → PDF."""
    pdf, name = service.generate(_profile(user), body.to_input(), None)
    log.info("generate: %s (%s)", user, name)
    _after_generate(user, body, None, name)
    background.add_task(_learn_items, user, body)
    return _pdf_response(pdf, name)


def _learn_items(user: str, doc: DocumentIn) -> None:
    """Nauka pamięci kategorii — w tle po odpowiedzi (embedding bywa wolny); błąd tylko w logu."""
    if not doc.items:
        return
    try:
        categorize.learn(user, [it.model_dump(mode="json") for it in doc.items])
    except Exception:
        log.exception("Nauka kategorii nie powiodła się")


def _after_generate(user: str, doc: DocumentIn, invoice_pdf: bytes | None, filename: str,
                    with_receipt: bool = False) -> None:
    """Wpis w historii użytkownika + zbiór danych (tylko za zgodą). PDF ani zdjęcia nie są zapisywane."""
    data = doc.model_dump(mode="json", exclude=_NON_DOCUMENT)
    _profile(user).add_history(data, invoice_pdf is not None or with_receipt, filename)
    items = [it.model_dump(mode="json") for it in doc.items]
    account = users.get_active(user)
    if account and account.get("collect"):
        suggestion = ai.get_suggestion(user, doc.ai_suggestion_id) if doc.ai_suggestion_id else None
        categorization = ai.get_suggestion(user, doc.categorization_id) if doc.categorization_id else None
        if categorization and categorization["task"] != "categorize":
            categorization = None
        collect.save(user, data, invoice_pdf, suggestion, categorization, items or None)


ReceiptFiles = Annotated[list[UploadFile] | None, File(
    description="Zdjęcia paragonu (JPEG/PNG/WebP, maks. 10), w kolejności od lewej")]
ReceiptsMeta = Annotated[str | None, Form(
    description='JSON: `[{"corners": [[x,y],[x,y],[x,y],[x,y]], "scale": 0.8}, ...]` — tyle samo i w tej '
                "samej kolejności co `receipts`; x, y w zakresie 0..1 względem zdjęcia obróconego wg EXIF; "
                "`scale` (opcjonalna, 0 < s ≤ 20) = krotność naturalnego rozmiaru (1 px = 1/300 cala)")]


def _parse_corners(corners, prefix: str) -> list[tuple[float, float]]:
    """``[[x, y], ...]`` → 4 pary liczb (zakres i kształt sprawdza ``receipt.warp``)."""
    try:
        corners = [(float(x), float(y)) for x, y in corners]
    except (TypeError, ValueError):
        corners = None
    if not corners or len(corners) != 4:
        raise UserError(f"{prefix}podaj 4 narożniki jako [[x, y], ...].")
    return corners


async def _read_receipts(files: list[UploadFile] | None, meta: str | None) -> list[receipt.Photo]:
    """Pola ``receipts`` + ``receipts_meta`` → lista zdjęć z narożnikami (tylko w pamięci)."""
    files = [f for f in files or [] if f.filename or f.size]
    try:
        items = json.loads(meta) if meta and meta.strip() else []
    except json.JSONDecodeError as exc:
        raise UserError(f"Niepoprawne pole 'receipts_meta': {exc}") from exc
    if not isinstance(items, list):
        raise UserError("Pole 'receipts_meta' musi być listą.")
    if len(files) > receipt.MAX_PHOTOS:
        raise UserError(f"Za dużo zdjęć paragonu (maks. {receipt.MAX_PHOTOS}).")
    if len(items) != len(files):
        raise UserError(f"Liczba zdjęć paragonu ({len(files)}) nie zgadza się z liczbą opisów "
                        f"narożników w 'receipts_meta' ({len(items)}).")
    photos, total = [], 0
    for i, (file, item) in enumerate(zip(files, items), 1):
        item = item if isinstance(item, dict) else {}
        corners = _parse_corners(item.get("corners"), f"Zdjęcie paragonu nr {i}: ")
        try:
            scale = receipt.validate_scale(item.get("scale"))
        except UserError as exc:
            raise UserError(f"Zdjęcie paragonu nr {i}: {exc}") from None
        # Rozmiar sprawdzamy przed wczytaniem do pamięci (plik leży już w buforze uploadu).
        if (file.size or 0) > receipt.MAX_PHOTO_BYTES:
            raise UserError(f"Zdjęcie paragonu nr {i} jest za duże (limit 25 MB).")
        total += file.size or 0
        if total > receipt.MAX_TOTAL_BYTES:
            raise UserError("Zdjęcia paragonu są razem za duże (limit 80 MB).")
        photos.append(receipt.Photo(await file.read(receipt.MAX_PHOTO_BYTES + 1), corners, scale))
    return photos


@app.post("/api/generate-with-invoice", tags=["generowanie"], response_class=Response,
          responses={200: {"content": {"application/pdf": {}}}})
async def generate_with_invoice(
    user: User,
    data: Annotated[str, Form(description="JSON zgodny z modelem DocumentIn")],
    background: BackgroundTasks,
    invoice: Annotated[UploadFile | None, File(description="PDF faktury (opcjonalny)")] = None,
    receipts: ReceiptFiles = None,
    receipts_meta: ReceiptsMeta = None,
):
    """Skan paragonu (ze zdjęć, opcjonalny) + faktura (PDF, opcjonalna) + strona opisu → jeden PDF."""
    try:
        doc = DocumentIn.model_validate(json.loads(data))
    except (json.JSONDecodeError, ValidationError) as exc:
        raise HTTPException(422, f"Niepoprawne pole 'data': {exc}") from exc
    photos = await _read_receipts(receipts, receipts_meta)
    invoice_bytes = None
    if invoice is not None and invoice.filename:
        invoice_bytes = await invoice.read()
    receipt_pdf = await run_in_threadpool(receipt.scan_page, photos) if photos else None
    del photos
    pdf, name = await run_in_threadpool(service.generate, _profile(user), doc.to_input(), invoice_bytes,
                                        receipt_pdf)
    log.info("generate+invoice: %s (%s)%s", user, name, " +paragon" if receipt_pdf else "")
    await run_in_threadpool(_after_generate, user, doc, invoice_bytes, name, receipt_pdf is not None)
    background.add_task(_learn_items, user, doc)
    return _pdf_response(pdf, name)


# --- podpowiedzi AI (Gemini; serwer jako jedyny pośrednik) ------------------------
@app.get("/api/ai/status", tags=["AI"])
def ai_status(_user: User):
    """Czy podpowiedzi AI są włączone (klucz w `.env`) i jakie zadania są dostępne."""
    return {"enabled": ai.enabled(), "tasks": list(ai.TASKS), "categorize": True,
            "min_confidence": categorize.min_confidence()}


@app.post("/api/ai/invoice-number", tags=["AI"])
async def ai_invoice_number(
    user: User,
    invoice: Annotated[UploadFile | None, File(description="PDF faktury (albo `text`)")] = None,
    text: Annotated[str | None, Form(description="Wklejony tekst/markdown faktury (albo `invoice`)")] = None,
):
    """Odczytaj numer faktury / paragonu z PDF-a albo z wklejonego tekstu.

    Dokładnie jedno z pól `invoice`, `text` musi być niepuste. `invoice_number` jest pusty,
    gdy AI nie znalazło numeru. `suggestion_id` można podać w `ai_suggestion_id` przy generowaniu.
    """
    pdf = await invoice.read() if invoice is not None and (invoice.filename or invoice.size) else None
    text = text if text and text.strip() else None
    if (pdf is None) == (text is None):
        raise UserError("Podaj plik PDF albo tekst faktury (dokładnie jedno z nich).")
    if pdf is not None:
        check_invoice_pdf(pdf)
    elif len(text) > MAX_AI_TEXT_CHARS:
        raise UserError("Tekst jest za długi (limit 100 000 znaków).")
    result = await run_in_threadpool(ai.run, user, "invoice_number", text=text, pdf=pdf)
    log.info("ai invoice-number: %s (%s, pewność %.2f)", user, "pdf" if pdf is not None else "tekst",
             result["confidence"])
    return {k: result[k] for k in ("invoice_number", "document_type", "confidence", "suggestion_id", "model")}


@app.post("/api/ai/categorize", tags=["AI"])
async def ai_categorize(
    user: User,
    receipts: ReceiptFiles = None,
    receipts_meta: ReceiptsMeta = None,
    invoice: Annotated[UploadFile | None, File(description="PDF faktury")] = None,
    text: Annotated[str | None, Form(description="Wklejony tekst faktury / paragonu")] = None,
):
    """Rozpoznaj pozycje (zdjęcia paragonu, PDF albo tekst) i przypisz im kategorie.

    Dokładnie jedno źródło: `receipts` (+ `receipts_meta`), `invoice` albo `text`. Działa bez
    klucza Gemini (parser + pamięć); pozycje poniżej progu pewności mają `category: null`
    i podpowiedź w `suggested`. `categorization_id` podaj przy generowaniu.
    """
    photos = await _read_receipts(receipts, receipts_meta)
    pdf = await invoice.read() if invoice is not None and (invoice.filename or invoice.size) else None
    text = text if text and text.strip() else None
    if sum(x is not None and x != [] for x in (photos or None, pdf, text)) != 1:
        raise UserError("Podaj dokładnie jedno źródło: zdjęcia paragonu, plik PDF albo tekst.")
    if pdf is not None:
        check_invoice_pdf(pdf)
    elif text is not None and len(text) > MAX_AI_TEXT_CHARS:
        raise UserError("Tekst jest za długi (limit 100 000 znaków).")
    return await run_in_threadpool(categorize.run, user, photos=photos or None, pdf=pdf, text=text)


@app.post("/api/receipt/scan", tags=["generowanie"], response_class=Response,
          responses={200: {"content": {"application/pdf": {}}}})
async def scan_receipt(user: User, receipts: ReceiptFiles = None, receipts_meta: ReceiptsMeta = None):
    """Podgląd: zdjęcia paragonu → jedna strona A4 jak ze skanera (PDF). Nic nie jest zapisywane."""
    photos = await _read_receipts(receipts, receipts_meta)
    pdf = await run_in_threadpool(receipt.scan_page, photos)
    log.info("receipt scan: %s (%d zdj.)", user, len(photos))
    return _pdf_response(pdf, "paragon.pdf")


@app.post("/api/receipt/preview", tags=["generowanie"], response_class=Response,
          responses={200: {"content": {"image/png": {}}}})
async def preview_receipt(
    user: User,
    receipt_file: Annotated[UploadFile | None, File(
        alias="receipt", description="Jedno zdjęcie paragonu (JPEG/PNG/WebP)")] = None,
    corners: Annotated[str | None, Form(
        description="JSON: `[[x,y],[x,y],[x,y],[x,y]]`, x, y w zakresie 0..1 względem zdjęcia "
                    "obróconego wg EXIF")] = None,
):
    """Podgląd jednego zdjęcia po obróbce (jak na stronie, w skali 1:1) → PNG, dłuższy bok ≤ 1600 px.

    Nagłówki ``X-Natural-Width`` i ``X-Natural-Height`` = rozmiar naturalny w px przy 300 DPI
    (przed zmniejszeniem do podglądu) — do układu strony w przeglądarce. Nic nie jest zapisywane.
    """
    if receipt_file is None or not (receipt_file.filename or receipt_file.size):
        raise UserError("Brak zdjęć paragonu.")
    try:
        points = json.loads(corners) if corners and corners.strip() else None
    except json.JSONDecodeError as exc:
        raise UserError(f"Niepoprawne pole 'corners': {exc}") from exc
    points = _parse_corners(points, "Zdjęcie paragonu: ")
    if (receipt_file.size or 0) > receipt.MAX_PHOTO_BYTES:
        raise UserError("Zdjęcie paragonu jest za duże (limit 25 MB).")
    photo = receipt.Photo(await receipt_file.read(receipt.MAX_PHOTO_BYTES + 1), points)
    png, width, height = await run_in_threadpool(receipt.preview_png, photo)
    log.info("receipt preview: %s (%dx%d)", user, width, height)
    return Response(png, media_type="image/png", headers={
        "X-Natural-Width": str(width), "X-Natural-Height": str(height), "Cache-Control": "no-store"})


@app.get("/api/invoices", tags=["baza faktur"])
def search_invoices(user: User, q: str = "", limit: int = 30):
    """Szukaj numeru faktury w swojej bazie (min. 3 znaki). Zwraca numer i link do pliku."""
    return service.search_invoices(_profile(user), q, max(1, min(limit, 100)))


@app.post("/api/invoices/sync", tags=["baza faktur"])
def sync_invoices(user: User):
    """Pobierz CSV bezpośrednio z arkusza Google podanego w ustawieniach."""
    p = _profile(user)
    count = service.sync_from_sheet(p)
    log.info("csv sync: %s (%d)", user, count)
    return {"count": count, "last_update": service.settings(p)["last_update"]}


@app.get("/api/settings", tags=["ustawienia"])
def get_settings(user: User):
    """Twoje ustawienia domyślne."""
    return service.settings(_profile(user))


@app.put("/api/settings", tags=["ustawienia"])
def put_settings(body: SettingsIn, user: User):
    log.info("settings: %s", user)
    return service.update_settings(_profile(user), body.model_dump(exclude_none=True))


# --- nabywcy -----------------------------------------------------------------------
def _selected_buyer(user: str) -> str:
    """Id wybranego nabywcy; "" gdy brak albo admin go usunął."""
    buyer_id = _profile(user).config.get("buyer_id", "") or ""
    return buyer_id if buyers.get(buyer_id) else ""


@app.get("/api/buyers", tags=["nabywcy"])
def get_buyers(user: User):
    """Lista nabywców (wspólna) i `selected` — id wybrany w Twoich ustawieniach ("" = brak)."""
    return {"items": buyers.list_buyers(), "selected": _selected_buyer(user)}


@app.post("/api/admin/buyers", tags=["administracja"])
def admin_add_buyer(body: BuyerIn, admin: Admin):
    buyer = buyers.add(body.model_dump())
    log.info("admin %s: buyer add %s", admin, buyer["id"])
    return buyer


@app.put("/api/admin/buyers/{buyer_id}", tags=["administracja"])
def admin_update_buyer(buyer_id: str, body: BuyerIn, admin: Admin):
    buyer = buyers.update(buyer_id, body.model_dump())
    if buyer is None:
        raise HTTPException(404, "Nie ma takiego nabywcy.")
    log.info("admin %s: buyer update %s", admin, buyer_id)
    return buyer


@app.delete("/api/admin/buyers/{buyer_id}", tags=["administracja"])
def admin_remove_buyer(buyer_id: str, admin: Admin):
    if not buyers.remove(buyer_id):
        raise HTTPException(404, "Nie ma takiego nabywcy.")
    log.info("admin %s: buyer remove %s", admin, buyer_id)
    return {"ok": True}


@app.post("/api/buyer/check", tags=["nabywcy"])
async def buyer_check(user: User, invoice: Annotated[UploadFile | None, File(description="PDF faktury")] = None):
    """Czy faktura PDF zawiera dane nabywcy z Twoich ustawień.

    `{"status": "none"}` bez wybranego nabywcy; `unknown` dla skanu bez warstwy tekstu;
    inaczej `ok`/`mismatch` z listą `checks` i krótkim `message`. Tylko ostrzeżenie — nic nie blokuje.
    """
    buyer_id = _selected_buyer(user)
    if invoice is None or not (invoice.filename or invoice.size):
        raise UserError("Podaj plik PDF faktury.")
    pdf = await invoice.read()
    check_invoice_pdf(pdf)
    if not buyer_id:
        return {"status": "none"}
    text = await run_in_threadpool(service_pdf_text, pdf)
    return buyers.check_for_user(buyer_id, text, "invoice")


# --- historia i statystyki -------------------------------------------------------
@app.get("/api/history", tags=["historia"])
def get_history(user: User, limit: int = 200):
    """Twoje wygenerowane opisy, najnowsze na początku (dane formularza, bez PDF)."""
    return _profile(user).history()[:max(1, min(limit, profiles.HISTORY_LIMIT))]


@app.delete("/api/history", tags=["historia"])
def clear_history(user: User):
    _profile(user).delete_history()
    log.info("history cleared: %s", user)
    return {"ok": True}


@app.delete("/api/history/{entry_id}", tags=["historia"])
def delete_history_entry(entry_id: str, user: User):
    _profile(user).delete_history(entry_id)
    return {"ok": True}


@app.get("/api/stats", tags=["historia"])
def get_stats(user: User):
    """Twoje statystyki: liczba opisów, sumy, kategorie, miesiące, najczęstsze opisy."""
    return _profile(user).stats(CATEGORY_LABELS)


def _global_history() -> list[dict]:
    items = []
    for account in users.all_users():
        for entry in profiles.history_of(account["email"]):
            items.append({**entry, "user": account["email"]})
    return sorted(items, key=lambda e: e["at"], reverse=True)


@app.get("/api/admin/history", tags=["administracja"])
def admin_history(_admin: Admin, limit: int = 500):
    """Historia wszystkich użytkowników (z polem `user`), najnowsze na początku."""
    return _global_history()[:max(1, min(limit, 5000))]


@app.get("/api/admin/stats", tags=["administracja"])
def admin_stats(_admin: Admin):
    """Statystyki globalne: całość, użytkownicy, jednostki, kategorie, miesiące."""
    return profiles.compute_stats(_global_history(), CATEGORY_LABELS, by_user=True)


# --- dokumentacja API (po zalogowaniu) -------------------------------------------
@app.get("/openapi.json", include_in_schema=False)
def openapi(_user: User):
    return app.openapi()


@app.get("/docs", include_in_schema=False)
def docs(request: Request):
    if not auth.session_user(request):
        return RedirectResponse("/login", status_code=303)
    return get_swagger_ui_html(openapi_url="/openapi.json", title="Generator Opisu Faktury — API")

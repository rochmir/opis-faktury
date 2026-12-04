"""Cloudflare Turnstile — ochrona logowania, rejestracji i prośby o nowe hasło.

Włączana kluczami w ``.env`` (Cloudflare → Turnstile → Add widget)::

    TURNSTILE_SITE_KEY=0x4AAA...
    TURNSTILE_SECRET_KEY=0x4AAA...

Bez kluczy captcha jest wyłączona (np. testy, uruchomienie lokalne) — przy
starcie aplikacja wypisuje wtedy ostrzeżenie.

Klienci z sieci lokalnej (``CAPTCHA_EXEMPT_NETWORKS``, domyślnie ``10.0.0.0/8``)
są zwolnieni: widget Turnstile działa tylko na domenach z panelu Cloudflare,
więc pod adresem ``*.rupary.local`` i tak by się nie pokazał. IP klienta pochodzi
z uvicorna, który ufa ``X-Forwarded-For`` tylko od sieci dockera i bierze
pierwszy niezaufany adres od prawej — klient z internetu nie podszyje się pod LAN.
"""
from __future__ import annotations

import ipaddress
import json
import logging
import os
import urllib.parse
import urllib.request

from fastapi import HTTPException, status

log = logging.getLogger("opisfv.captcha")

VERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify"
SCRIPT_ORIGIN = "https://challenges.cloudflare.com"


def site_key() -> str:
    return os.environ.get("TURNSTILE_SITE_KEY", "").strip()


def _secret() -> str:
    return os.environ.get("TURNSTILE_SECRET_KEY", "").strip()


def enabled() -> bool:
    return bool(site_key() and _secret())


def exempt(remote_ip: str) -> bool:
    """Czy klient jest w sieci zwolnionej z captchy (LAN)."""
    raw = os.environ.get("CAPTCHA_EXEMPT_NETWORKS", "10.0.0.0/8")
    try:
        ip = ipaddress.ip_address(remote_ip)
    except ValueError:
        return False
    for net in raw.split(","):
        try:
            if net.strip() and ip in ipaddress.ip_network(net.strip(), strict=False):
                return True
        except ValueError:
            log.warning("Niepoprawna sieć w CAPTCHA_EXEMPT_NETWORKS: %r", net)
    return False


def _siteverify(token: str, remote_ip: str) -> bool:
    body = urllib.parse.urlencode({"secret": _secret(), "response": token, "remoteip": remote_ip}).encode()
    req = urllib.request.Request(VERIFY_URL, data=body, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:  # noqa: S310 — stały adres Cloudflare
            result = json.load(resp)
    except Exception as exc:  # sieć / Cloudflare niedostępne
        log.warning("Turnstile siteverify nie odpowiada: %s", exc)
        raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE,
                            "Nie udało się sprawdzić captchy. Spróbuj ponownie za chwilę.") from exc
    if not result.get("success"):
        log.info("Turnstile odrzucił token: %s", result.get("error-codes"))
    return bool(result.get("success"))


def require(token: str | None, remote_ip: str) -> None:
    """Rzuć 400, gdy captcha jest włączona, a token jest pusty albo nieważny."""
    if not enabled() or exempt(remote_ip):
        return
    if not token or len(token) > 2048 or not _siteverify(token, remote_ip):
        raise HTTPException(status.HTTP_400_BAD_REQUEST,
                            "Potwierdź, że nie jesteś robotem (captcha).")

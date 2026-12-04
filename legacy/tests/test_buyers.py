"""Nabywcy: walidacja, CRUD, wybór w ustawieniach, sprawdzanie faktur i paragonów."""
import json

import pytest
from fastapi.testclient import TestClient

from app import auth, buyers, catmemory, categorize, ocr, users
from app.main import app, service as main_service
from tests.test_ai import _scan_pdf, _text_pdf

ADMIN = "nab-szef@example.com"
USER = "nab-druh@example.com"
PW = "haslo-do-testow-nab"


def make_nip(prefix9: str) -> str:
    """Fikcyjny NIP z poprawną sumą kontrolną z 9 cyfr (suma mod 11 nie może dać 10)."""
    total = sum(int(d) * w for d, w in zip(prefix9, (6, 5, 7, 2, 3, 4, 5, 6, 7)))
    assert total % 11 != 10
    return prefix9 + str(total % 11)


NIP = make_nip("527123456")        # nabywca
SELLER = make_nip("774001122")     # sprzedawca
OTHER = make_nip("526987654")
DATA = {"name": "Związek Harcerstwa Rzeczypospolitej Chorągiew Przykładowa", "street": "ul. Felczaka 17/U1",
        "postal_code": "00-001", "city": "Warszawa", "nip": NIP}

INVOICE = f"""Faktura VAT nr FV/12/2026
Sprzedawca: Sklep Testowy sp. z o.o., ul. Handlowa 5, 30-002 Kraków, NIP {SELLER[:3]}-{SELLER[3:6]}-{SELLER[6:8]}-{SELLER[8:]}
Nabywca: ZHR Chorągiew Przykładowa
ul. Felczaka 17 / U1
00-001 Warszawa
NIP: PL {NIP}
Razem do zapłaty 100,00 PLN"""


@pytest.fixture(autouse=True)
def _setup(monkeypatch, tmp_path):
    monkeypatch.setattr(buyers, "_path", lambda: tmp_path / "nabywcy.json")
    for email, role in ((ADMIN, "admin"), (USER, "user")):
        if email in users.list_users():
            users.remove_user(email)
        users.add_user(email, PW, role=role, collect=False)
    if "nab-rezerwa@example.com" not in users.list_users():
        users.add_user("nab-rezerwa@example.com", PW, role="admin", collect=False)
    auth.limiter._events.clear()
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    mem = catmemory.CategoryMemory(tmp_path / "k.sqlite")
    monkeypatch.setattr(categorize, "_memory", mem)
    yield
    mem.close()


def _login(email=USER):
    c = TestClient(app)
    assert c.post("/auth/login", json={"email": email, "password": PW}).status_code == 200
    return c


# --- walidacja ----------------------------------------------------------------------
def test_nip_validation():
    assert buyers.nip_valid(NIP) and not buyers.nip_valid(NIP[:-1] + str((int(NIP[-1]) + 1) % 10))
    assert not buyers.nip_valid("123") and not buyers.nip_valid("abcdefghij")
    assert buyers.normalize_nip("PL 527-123-45-6" + NIP[-1]) == NIP


@pytest.mark.parametrize("change,msg", [
    ({"nip": "1234567890"}, "NIP"), ({"nip": ""}, "wymagane"), ({"postal_code": "00001"}, "Kod pocztowy"),
    ({"name": " "}, "wymagane"), ({"street": "Felczaka"}, "numerem"), ({"city": "x" * 200}, "za długie")])
def test_invalid_data_is_400(change, msg):
    r = _login(ADMIN).post("/api/admin/buyers", json={**DATA, **change})
    assert r.status_code == 400 and msg in r.json()["detail"]


# --- CRUD i uprawnienia -------------------------------------------------------------------
def test_crud_and_permissions():
    admin, user = _login(ADMIN), _login()
    assert user.post("/api/admin/buyers", json=DATA).status_code == 403
    r = admin.post("/api/admin/buyers", json={**DATA, "nip": f"PL {NIP[:3]}-{NIP[3:]}"})
    assert r.status_code == 200
    buyer = r.json()
    assert buyer["nip"] == NIP and len(buyer["id"]) == 8
    assert admin.post("/api/admin/buyers", json=DATA).status_code == 400   # ten sam NIP
    assert user.put(f"/api/admin/buyers/{buyer['id']}", json=DATA).status_code == 403
    assert user.delete(f"/api/admin/buyers/{buyer['id']}").status_code == 403
    d = user.get("/api/buyers").json()
    assert d == {"items": [buyer], "selected": ""}
    r = admin.put(f"/api/admin/buyers/{buyer['id']}", json={**DATA, "city": "Kraków"})
    assert r.json()["city"] == "Kraków" and r.json()["id"] == buyer["id"]
    assert admin.put("/api/admin/buyers/nie-ma", json=DATA).status_code == 404
    assert admin.delete(f"/api/admin/buyers/{buyer['id']}").status_code == 200
    assert admin.delete(f"/api/admin/buyers/{buyer['id']}").status_code == 404
    assert user.get("/api/buyers").json()["items"] == []


def test_selection_in_settings():
    admin, user = _login(ADMIN), _login()
    b = admin.post("/api/admin/buyers", json=DATA).json()
    assert user.put("/api/settings", json={"buyer_id": "zly-id"}).status_code == 400
    assert user.put("/api/settings", json={"buyer_id": b["id"]}).json()["buyer_id"] == b["id"]
    assert user.get("/api/settings").json()["buyer_id"] == b["id"]
    assert user.get("/api/buyers").json()["selected"] == b["id"]
    admin.delete(f"/api/admin/buyers/{b['id']}")           # usunięty = brak
    assert user.get("/api/buyers").json()["selected"] == ""
    assert user.post("/api/buyer/check", files={"invoice": ("f.pdf", _text_pdf("Faktura"), "application/pdf")}
                     ).json() == {"status": "none"}
    assert user.put("/api/settings", json={"buyer_id": ""}).json()["buyer_id"] == ""


# --- check: faktura -------------------------------------------------------------------------
@pytest.fixture
def buyer():
    return {"id": "ab12cd34", **buyers._clean(DATA)}


def fields(res):
    return {c["field"]: c["ok"] for c in res["checks"]}


def test_invoice_ok_with_abbreviated_name(buyer):
    res = buyers.check(buyer, INVOICE, "invoice")
    assert res["status"] == "ok", res
    assert all(fields(res).values()) and res["buyer"] == {"id": "ab12cd34", "name": buyer["name"]}


def test_invoice_other_nip(buyer):
    res = buyers.check(buyer, INVOICE.replace(NIP, OTHER), "invoice")
    assert res["status"] == "mismatch" and fields(res)["nip"] is False
    assert res["message"] == "Na fakturze brakuje danych nabywcy: NIP."


def test_invoice_other_address(buyer):
    text = INVOICE.replace("ul. Felczaka 17 / U1", "ul. Długa 3").replace("00-001 Warszawa", "31-000 Kraków")
    res = buyers.check(buyer, text, "invoice")
    f = fields(res)
    assert res["status"] == "mismatch" and f["nip"] and not f["street"] and not f["postal_code"] and not f["city"]
    assert "ulica i numer" in res["message"] and "kod pocztowy" in res["message"]


def test_invoice_wrong_house_number(buyer):
    res = buyers.check(buyer, INVOICE.replace("17 / U1", "17 / U2"), "invoice")
    assert fields(res)["street"] is False


def test_invoice_other_name(buyer):
    text = INVOICE.replace("ZHR Chorągiew Przykładowa", "Jan Kowalski Usługi Budowlane")
    assert fields(buyers.check(buyer, text, "invoice"))["name"] is False


def test_unknown_for_empty_text(buyer):
    assert buyers.check(buyer, "  \n ", "invoice")["status"] == "unknown"
    assert buyers.check(buyer, "NIP " + NIP, "receipt")["status"] == "unknown"   # za krótki tekst


# --- check: paragon --------------------------------------------------------------------------
RECEIPT = "SKLEP SPOŻYWCZY\nNIP {seller}\nPARAGON FISKALNY\nChleb 1 x3,49 3,49A\n{buyer}\nSUMA PLN 3,49\n"


def _receipt(buyer_line, seller=SELLER):
    return RECEIPT.format(seller=seller, buyer=buyer_line)


def test_receipt_nip_with_dashes_and_ocr_error(buyer):
    dashed = f"NIP nabywcy: {NIP[:3]}-{NIP[3:6]}-{NIP[6:8]}-{NIP[8:]}"
    assert buyers.check(buyer, _receipt(dashed), "receipt")["status"] == "ok"
    ocr_err = NIP.replace("0", "O", 1) if "0" in NIP else NIP.replace("1", "l", 1)
    assert ocr_err != NIP
    res = buyers.check(buyer, _receipt("NIP " + ocr_err), "receipt")
    assert res["status"] == "ok" and [c["field"] for c in res["checks"]] == ["nip"]


def test_receipt_without_buyer_nip_or_only_seller(buyer):
    for text in (_receipt("Dziękujemy za zakupy"), _receipt("")):
        res = buyers.check(buyer, text, "receipt")
        assert res["status"] == "mismatch" and "Na paragonie nie ma NIP nabywcy" in res["message"]


def test_find_nips_ignores_longer_numbers():
    assert buyers.find_nips("tel 5271234567890 kod") == set()
    assert buyers.find_nips("NIP:" + NIP) == {NIP}


# --- endpointy ------------------------------------------------------------------------------
def _select(user_client, admin_client=None):
    b = (admin_client or _login(ADMIN)).post("/api/admin/buyers", json=DATA).json()
    user_client.put("/api/settings", json={"buyer_id": b["id"]})
    return b


def test_buyer_check_endpoint():
    user = _login()
    pdf = _text_pdf("Nabywca ul. Felczaka 17/U1 00-001 Warszawa NIP " + NIP)
    r = user.post("/api/buyer/check", files={"invoice": ("f.pdf", pdf, "application/pdf")})
    assert r.json() == {"status": "none"}
    _select(user)
    d = user.post("/api/buyer/check", files={"invoice": ("f.pdf", pdf, "application/pdf")}).json()
    assert d["status"] == "mismatch" and fields(d)["nip"] and fields(d)["street"]   # brak nazwy
    d = user.post("/api/buyer/check", files={"invoice": ("s.pdf", _scan_pdf(), "application/pdf")}).json()
    assert d["status"] == "unknown"
    assert user.post("/api/buyer/check").status_code == 400


def test_categorize_returns_buyer_check(monkeypatch):
    user = _login()
    pdf = _text_pdf("Nabywca ul. Felczaka 17/U1 00-001 Warszawa NIP " + NIP)
    d = user.post("/api/ai/categorize", files={"invoice": ("f.pdf", pdf, "application/pdf")}).json()
    assert d["buyer_check"] == {"status": "none"}
    _select(user)
    d = user.post("/api/ai/categorize", files={"invoice": ("f.pdf", pdf, "application/pdf")}).json()
    assert d["source"] == "pdf_text" and d["buyer_check"]["status"] == "mismatch"
    d = user.post("/api/ai/categorize", data={"text": INVOICE}).json()
    assert d["source"] == "text" and d["buyer_check"]["status"] == "ok"

    monkeypatch.setenv("GEMINI_API_KEY", "x")
    monkeypatch.setattr(categorize, "_extract", lambda *a, **k: ([{"name": "Farba", "amount": "10,00"}], None))
    monkeypatch.setattr(categorize, "_ask_model", lambda *a, **k: ({}, {}))
    monkeypatch.setattr(categorize.ai, "run", lambda *a, **k: {
        "invoice_number": "", "confidence": 0, "suggestion_id": "", "document_type": ""})
    d = user.post("/api/ai/categorize", files={"invoice": ("s.pdf", _scan_pdf(), "application/pdf")}).json()
    assert d["source"] == "pdf_inline" and d["buyer_check"]["status"] == "unknown"


def test_categorize_receipt_uses_nip_only(monkeypatch):
    from PIL import Image
    import io
    monkeypatch.setattr(ocr, "available", lambda: True)
    text = _receipt("NIP nabywcy " + NIP)
    monkeypatch.setattr(ocr, "read_receipt", lambda photos: ocr.OcrResult(text, text, "1", 0.9, []))
    user = _login()
    _select(user)
    buf = io.BytesIO()
    Image.new("RGB", (40, 60), "white").save(buf, "PNG")
    meta = json.dumps([{"corners": [[0, 0], [1, 0], [1, 1], [0, 1]]}])
    d = user.post("/api/ai/categorize", data={"receipts_meta": meta},
                  files={"receipts": ("a.png", buf.getvalue(), "image/png")}).json()
    assert d["source"] == "receipt_ocr" and d["buyer_check"]["status"] == "ok"
    assert [c["field"] for c in d["buyer_check"]["checks"]] == ["nip"]

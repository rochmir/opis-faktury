# Dane testowe wytworzone przez kod wersji pythonowej (legacy/), konta i treści fikcyjne.
import os, sys, json, shutil, datetime
F = sys.argv[1]; D = F + "/py"
shutil.rmtree(D, ignore_errors=True); os.makedirs(D)
os.environ.update(DATA_DIR=D, COOKIE_SECURE="0", ALLOWED_EMAIL_DOMAIN="example.com",
                  ASSETS_DIR="/home/roch/projekty/opis-faktury-rs/legacy/assets", SESSION_HOURS="876000")
sys.path.insert(0, "/home/roch/projekty/opis-faktury-rs/legacy")
from fastapi.testclient import TestClient
from app import users, profiles, buyers, categorize, catmemory, collect, service
from app.main import app
users.add_user("szef@example.com", "haslo-admina-123", role="admin", collect=False)
users.add_user("druh@example.com", "zażółć-gęślą-jaźń", unit="V ŚDH Patria", collect=True)
users.issue_token("druh@example.com", "Telefon")
c = TestClient(app)
assert c.post("/auth/login", json={"email": "druh@example.com", "password": "zażółć-gęślą-jaźń"}).status_code == 200
cookie = c.cookies["opisfv_session"]
b = buyers.add({"name": "Związek Testowy", "street": "ul. Przykładowa 1/2", "postal_code": "00-001",
                "city": "Łódź", "nip": "1234563218"})
c.put("/api/settings", json={"buyer_id": b["id"], "refundacja": "Tak, dla Zosi", "arkusz": "https://docs.google.com/spreadsheets/d/AbC/edit#gid=7"})
p = profiles.get("druh@example.com")
s = service.GeneratorService()
s.import_csv(p, "﻿Numer faktury,Link do pliku,Inne\nFV/ŁÓDŹ/1,https://drive.google.com/a,x\n\"WH/319090/2026\",\"https://drive.google.com/b,c\",y\n".encode())
doc = {"unit": "Dla Harcerzy z V ŚDH", "invoice_number": "FV/1/2026",
       "categories": [{"key": "MAT", "cel": "Zbiórka", "kwota": "10,50"}, {"key": "ZYW", "cel": "Obóz *", "kwota": "4.5"}],
       "uwagi": "", "refundacja": "Nie dotyczy", "forma_zwrotu": "nie dotyczy", "data_wplywu": None,
       "forma_korekty": "nie dotyczy", "kwota_15": "nie dotyczy", "zaksiegowano": "", "zawyzona": "nie dotyczy", "poz_bank": "nie dotyczy"}
p.add_history(doc, True, "FV-1-2026-opisany.pdf")
s._context(p, service.DocumentInput(**{**doc, "categories": [service.CategoryInput(**x) for x in doc["categories"]]}))
collect.save("druh@example.com", doc, None)
def emb(ts): return [[float(len(t) % 7 + 1), 1.0, 0.5] for t in ts]
m = catmemory.CategoryMemory(D + "/kategorie.sqlite", embed=emb, emb_model="gemini-embedding-001")
m.add("Chleb żytni A", "ZYW", user="szef@example.com", is_admin=True)
m.add("Pilarka spalinowa", "WYP", user="druh@example.com", is_admin=False)
m.add("PTU A 23%", "POMIN", user="szef@example.com", is_admin=True)
m.close()

# wyrocznia: normalizacja, podobieństwo, nazwy plików, linki, kontekst szablonu
from rapidfuzz import fuzz
names = ["Chleb Żytni A", "MLEKO 2% 1L C", "Łódź, świeża!", "  Woda   1,5L  ", "A", "", "Śledź w oleju",
         "Ser a gouda", "Kawa 3,49 B", "chleb zytni krojony", "chleb zytni krojonx", "krojony chleb zytni",
         "mleko 3 2 1l", "mleko 2 1l", "zeszyt kratka a5 60 kartek", "zeszyt kratka a5 80 kartek", "ﬁltr ½ l ²"]
o = {"cookie": cookie, "buyer_id": b["id"]}
o["normalize"] = [[n, catmemory.normalize(n)] for n in names]
o["token_sort"] = [[x, y, fuzz.token_sort_ratio(catmemory.normalize(x), catmemory.normalize(y))] for x in names for y in names]
o["safe_name"] = [[n, profiles.safe_name(n)] for n in ["druh@example.com", "a b/c\\d:e", "..", "FV/7/2026", "zażółć+x-y.z", "_a_"]]
o["filename"] = [[n, service.output_filename(n)] for n in ["", "FV/1\\2:3", "../..", "  FV 7  ", "a" * 200, "ł/ó?"]]
def url(u):
    try: return service.sheet_export_url(u)
    except service.UserError: return None
o["sheet"] = [[u, url(u)] for u in ["https://docs.google.com/spreadsheets/d/AbC_123/edit?usp=sharing#gid=42",
    "https://docs.google.com/spreadsheets/d/x/edit?gid=5#gid=9", "http://docs.google.com/spreadsheets/d/x/edit",
    "https://evil.com/spreadsheets/d/x", "https://docs.google.com.evil.com/spreadsheets/d/x", "file:///etc/passwd", "",
    "HTTPS://Docs.Google.com/spreadsheets/d/q-1", "https://docs.google.com/document/d/x"]]
from app.core.latexgen import _parse_amount
from app.core.matheval import to_amount
cases = []
base = dict(doc, unit="  Dla Harcerzy z X DH  ")
for ch in [{}, {"refundacja": "Zosia", "forma_zwrotu": "gotówką", "data_wplywu": "2020-01-02"},
           {"refundacja": "  ", "forma_zwrotu": "gotówką"}, {"forma_korekty": "kartą", "kwota_15": "5+5", "uwagi": "  u  "},
           {"zaksiegowano": "14,99", "zawyzona": "0,01", "poz_bank": "12"}, {"zaksiegowano": "10+5", "kwota_15": "......", "zawyzona": ""},
           {"categories": []}, {"categories": [{"key": "KAC", "cel": " x ", "kwota": "1 000,5"}, {"key": "INNE", "cel": "", "kwota": "abc"}]},
           {"categories": [{"key": "MAT", "cel": "a", "kwota": "1.500,00 zł"}]}]:
    d = {**base, **ch}
    kw = {**d, "categories": [service.CategoryInput(**x) for x in d["categories"]],
          "data_wplywu": datetime.date.fromisoformat(d["data_wplywu"]) if d["data_wplywu"] else None}
    ctx = s._context(profiles.get("oracle@example.com"), service.DocumentInput(**kw))
    opts = {}
    for op in ctx.options:
        v = op.value
        if op.is_amount and v and ".." not in v: v = to_amount(v)
        opts[op.token.strip("_")] = v or "nie dotyczy"
    ref = ctx.refundacja.strip()
    total = sum(x for x in (_parse_amount(r.kwota) for r in ctx.categories) if x is not None)
    cases.append({"input": d, "context": {"unit": ctx.unit.upper(),
        "categories": [{"static_text": r.static_text, "cel": r.cel, "kwota": r.kwota} for r in ctx.categories],
        "suma": f"{total:.2f}".replace(".", ",") if ctx.categories else None,
        "uwagi": ctx.uwagi.strip(), "refundacja": ref if ref.lower() != "nie dotyczy" else "",
        "options": opts, "optional_blocks": sorted(ctx.optional_blocks)}})
o["context"] = cases
shutil.rmtree(D + "/uzytkownicy/oracle@example.com", ignore_errors=True)
shutil.rmtree(D + "/uzytkownicy/szef@example.com", ignore_errors=True)
for f in os.listdir(D):
    if f.endswith(("-wal", "-shm")): os.remove(D + "/" + f)
json.dump(o, open(F + "/oracle.json", "w"), ensure_ascii=False, indent=1)

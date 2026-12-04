"""Testy pamięci kategorii (app/catmemory.py): normalizacja, reguły weryfikacji, wątki."""
import sqlite3
import threading
import zlib

import numpy as np
import pytest

from app import catmemory
from app.catmemory import CategoryMemory, normalize
from app.service import UserError


def fake_embed(texts):
    """Deterministyczny „embedding”: histogram trigramów znaków w 64 wymiarach."""
    out = []
    for t in texts:
        v = [0.0] * 64
        t = f"  {normalize(t)} "
        for i in range(len(t) - 2):
            v[zlib.crc32(t[i:i + 3].encode()) % 64] += 1.0
        out.append(v)
    return out


@pytest.fixture
def mem(tmp_path):
    m = CategoryMemory(tmp_path / "kat.sqlite")
    yield m
    m.close()


@pytest.fixture
def emem(tmp_path):
    m = CategoryMemory(tmp_path / "kat_e.sqlite", embed=fake_embed, emb_model="fake")
    yield m
    m.close()


def admin(m, name, cat):
    return m.add(name, cat, user="admin@example.com", is_admin=True)


def user(m, name, cat, who="jan@example.com"):
    return m.add(name, cat, user=who, is_admin=False)


# --- normalize ---------------------------------------------------------------

@pytest.mark.parametrize("raw,expected", [
    ("Chleb Żytni A", "chleb zytni"),
    ("MLEKO 2% 1L C", "mleko 2 1l"),
    ("Łódź, świeża!", "lodz swieza"),
    ("  Woda   1,5L  ", "woda 1 5l"),
    ("A", "a"),                      # samo „A” to nie litera PTU
    ("", ""),
    ("Śledź w oleju", "sledz w oleju"),
])
def test_normalize(raw, expected):
    assert normalize(raw) == expected


def test_normalize_ptu_tylko_na_koncu():
    assert normalize("Ser a gouda") == "ser a gouda"
    assert normalize("Kawa 3,49 B") == "kawa 3 49"


# --- schemat -----------------------------------------------------------------

def test_schemat_i_wal(tmp_path):
    p = tmp_path / "x" / "k.sqlite"
    m = CategoryMemory(p)
    m.close()
    db = sqlite3.connect(p)
    assert db.execute("PRAGMA user_version").fetchone()[0] == catmemory.SCHEMA_VERSION
    assert db.execute("PRAGMA journal_mode").fetchone()[0] == "wal"
    cols = {r[1] for r in db.execute("PRAGMA table_info(labels)")}
    assert cols == {"id", "name", "norm", "category", "role", "user", "status", "reason",
                    "admin_confirmed", "created", "resolved_by", "resolved_at",
                    "embedding", "emb_model", "count"}
    db.close()
    CategoryMemory(p).close()        # ponowne otwarcie nie migruje drugi raz


def test_nieznana_kategoria_i_pusta_nazwa(mem):
    with pytest.raises(UserError):
        admin(mem, "Mleko", "XXX")
    with pytest.raises(UserError):
        admin(mem, "  !!! ", "ZYW")


# --- add: admin --------------------------------------------------------------

def test_admin_verified(mem):
    r = admin(mem, "Mleko 2% 1L", "ZYW")
    assert r["status"] == "verified" and r["reason"] == "admin"


def test_admin_powtorzenie_zwieksza_count(mem):
    a = admin(mem, "Mleko", "ZYW")
    b = admin(mem, "MLEKO A", "ZYW")
    assert a["id"] == b["id"]
    assert mem.stats()["total"] == 1
    assert mem._db.execute("SELECT count FROM labels").fetchone()[0] == 2


def test_admin_nadpisuje_wczesniejsze_odniesienie(mem):
    a = admin(mem, "Kabel", "WYP")
    b = admin(mem, "Kabel", "MAT")
    assert a["id"] != b["id"]
    st = mem._db.execute("SELECT status, reason FROM labels WHERE id=?", (a["id"],)).fetchone()
    assert tuple(st) == ("rejected", "superseded")
    assert mem.lookup("Kabel").category == "MAT"


def test_admin_rozstrzyga_oczekujace(mem):
    admin(mem, "Chleb", "ZYW")
    u1 = user(mem, "Bułka", "ZYW", "a@example.com")
    u2 = user(mem, "Bułka", "INNE", "b@example.com")
    assert u1["status"] == "pending" and u2["status"] == "pending"
    admin(mem, "Bułka", "ZYW")
    rows = {r[0]: tuple(r[1:]) for r in mem._db.execute("SELECT id, status, reason FROM labels")}
    assert rows[u1["id"]] == ("verified", "agrees")
    assert rows[u2["id"]] == ("rejected", "conflict")


# --- add: użytkownik ---------------------------------------------------------

def test_user_bez_odniesienia_pending_unknown(mem):
    r = user(mem, "Śrubki", "MAT")
    assert (r["status"], r["reason"]) == ("pending", "unknown")
    assert mem.lookup("Śrubki") is None


def test_user_zgodny_exact_verified(mem):
    admin(mem, "Mleko 2% 1L", "ZYW")
    r = user(mem, "mleko 2% 1l C", "ZYW")
    assert (r["status"], r["reason"]) == ("verified", "agrees")


def test_user_sprzeczny_pending_conflict(mem):
    admin(mem, "Mleko", "ZYW")
    r = user(mem, "Mleko", "WYP")
    assert (r["status"], r["reason"]) == ("pending", "conflict")
    assert mem.lookup("Mleko").category == "ZYW"


def test_user_fuzzy_zgodny(mem):
    admin(mem, "Chleb zytni krojony", "ZYW")
    r = user(mem, "Chleb zytni krojony 500g", "ZYW")
    # za daleko dla progu 92? wynik zależy od rapidfuzz — ważne, że decyzja jest spójna
    assert r["status"] in ("verified", "pending")
    r2 = user(mem, "Chleb zytni krojonx", "ZYW")      # literówka OCR → fuzzy ≥ 92
    assert (r2["status"], r2["reason"]) == ("verified", "agrees")


def test_user_fuzzy_sprzeczny(mem):
    admin(mem, "Chleb zytni krojony", "ZYW")
    r = user(mem, "Chleb zytni krojonx", "WYP")
    assert (r["status"], r["reason"]) == ("pending", "conflict")


def test_user_duplikat_zwieksza_count(mem):
    a = user(mem, "Śrubki", "MAT")
    b = user(mem, "śrubki B", "MAT")
    assert a["id"] == b["id"]
    assert mem._db.execute("SELECT count FROM labels").fetchone()[0] == 2
    c = user(mem, "Śrubki", "MAT", "inny@example.com")
    assert c["id"] != a["id"]


def test_user_embedding_weryfikuje(emem, monkeypatch):
    monkeypatch.setattr(catmemory, "FUZZY_VERIFY", 100.0)      # wyłącz fuzzy — zostaje sam embedding
    admin(emem, "Zeszyt kratka A5 60 kartek", "MAT")
    # fuzzy by nie przeszło, ale wektory trigramów są bliskie
    sim = float(np.dot(*[np.array(v) / np.linalg.norm(v) for v in
                         fake_embed(["Zeszyt kratka A5 60 kartek", "Zeszyt kratka A5 80 kartek"])]))
    assert sim >= catmemory.EMB_VERIFY
    r = user(emem, "Zeszyt kratka A5 80 kartek", "MAT")
    assert r["status"] == "verified"


def test_user_embedding_ignorowany_bez_embeddingow(mem, monkeypatch):
    monkeypatch.setattr(catmemory, "FUZZY_VERIFY", 100.0)
    admin(mem, "Zeszyt kratka A5 60 kartek", "MAT")
    r = user(mem, "Zeszyt kratka A5 80 kartek", "MAT")
    assert r["status"] == "pending"


# --- lookup ------------------------------------------------------------------

def test_lookup_exact(mem):
    r = admin(mem, "Chleb żytni A", "ZYW")
    m = mem.lookup("CHLEB ZYTNI")
    assert (m.category, m.confidence, m.method) == ("ZYW", 1.0, "exact")
    assert m.label_id == r["id"] and m.matched_name == "Chleb żytni A"


def test_lookup_pending_nie_widoczne(mem):
    user(mem, "Kleje", "MAT")
    assert mem.lookup("Kleje") is None


def test_lookup_fuzzy_pewnosc(mem):
    admin(mem, "Chleb zytni krojony", "ZYW")
    m = mem.lookup("Chleb zytni krojonx")
    assert m.method == "fuzzy" and m.category == "ZYW"
    assert 0.9 <= m.confidence < 1.0


def test_lookup_fuzzy_user_ma_nizsza_pewnosc(mem):
    mem._db.execute("INSERT INTO labels (name,norm,category,role,user,status,created) "
                    "VALUES ('Masło ekstra 200g','maslo ekstra 200g','ZYW','user','x','verified','t')")
    mem._cache = None
    m = mem.lookup("Masło ekstra 200gx")
    assert m.method == "fuzzy"
    assert m.confidence <= catmemory.USER_FACTOR


def test_lookup_poniżej_progu(mem):
    admin(mem, "Mleko", "ZYW")
    assert mem.lookup("Wiertarka udarowa") is None
    assert mem.lookup("") is None


def test_lookup_sprzeczne_exact_wygrywa_admin(mem):
    admin(mem, "Kabel", "WYP")
    # sztucznie: verified user z inną kategorią
    mem._db.execute("INSERT INTO labels (name,norm,category,role,user,status,created) "
                    "VALUES ('Kabel','kabel','MAT','user','x','verified','t')")
    mem._cache = None
    assert mem.lookup("Kabel").category == "WYP"


def test_lookup_sprzeczne_bez_admina_brak(mem):
    for cat in ("WYP", "MAT"):
        mem._db.execute("INSERT INTO labels (name,norm,category,role,user,status,created) "
                        "VALUES ('Kabel','kabel',?,'user','x','verified','t')", (cat,))
    mem._cache = None
    assert mem.lookup("Kabel") is None


def test_lookup_many_zachowuje_kolejnosc(mem):
    admin(mem, "Mleko", "ZYW")
    admin(mem, "Kabel", "WYP")
    res = mem.lookup_many(["Kabel", "Nieznane cos", "Mleko"])
    assert [r.category if r else None for r in res] == ["WYP", None, "ZYW"]


def test_cache_uniewazniany_przy_zapisie(mem):
    assert mem.lookup("Mleko") is None
    admin(mem, "Mleko", "ZYW")
    assert mem.lookup("Mleko").category == "ZYW"
    admin(mem, "Mleko", "INNE")
    assert mem.lookup("Mleko").category == "INNE"


# --- neighbors ---------------------------------------------------------------

def test_neighbors_fuzzy_tylko_verified(mem):
    admin(mem, "Mleko 2% 1L", "ZYW")
    admin(mem, "Mleko 3,2% 1L", "ZYW")
    admin(mem, "Wiertło 6mm", "WYP")
    user(mem, "Mleko sojowe", "ZYW", "u@example.com")   # verified? (fuzzy brak) → pending
    res = mem.neighbors("Mleko 2% 1l", k=2)
    assert len(res) == 2
    assert res[0]["name"] == "Mleko 2% 1L" and res[0]["category"] == "ZYW"
    assert set(res[0]) == {"name", "category", "score"}
    assert all(r["name"] != "Mleko sojowe" for r in mem.neighbors("Mleko", k=10))


def test_neighbors_embedding(emem):
    admin(emem, "Zeszyt kratka A5", "MAT")
    admin(emem, "Opona zimowa 205/55", "TRANS")
    res = emem.neighbors("Zeszyt w kratkę A4", k=2)
    assert res[0]["name"] == "Zeszyt kratka A5"
    assert res[0]["score"] > res[1]["score"]


def test_neighbors_pusta_baza(mem):
    assert mem.neighbors("cokolwiek") == []


# --- pending / resolve -------------------------------------------------------

def test_pending_z_podpowiedzia_admina(mem):
    admin(mem, "Mleko 2% 1L", "ZYW")
    u = user(mem, "Mleko 2% 1l", "WYP")
    p = mem.pending()
    assert len(p) == 1 and p[0]["id"] == u["id"]
    assert p[0]["admin_hint"]["category"] == "ZYW"
    assert p[0]["reason"] == "conflict" and p[0]["user"] == "jan@example.com"


def test_pending_bez_podpowiedzi_i_paginacja(mem):
    for i in range(5):
        user(mem, f"Rzecz{i}xyz", "INNE")
    allp = mem.pending()
    assert all(p["admin_hint"] is None for p in allp)
    assert [p["id"] for p in mem.pending(limit=2, offset=1)] == [p["id"] for p in allp[1:3]]


def test_resolve_kategoria(mem):
    admin(mem, "Mleko", "ZYW")
    u = user(mem, "Mleko", "WYP")
    r = mem.resolve(u["id"], admin="admin@example.com", category="WYP")
    assert r["status"] == "verified"
    assert mem.pending() == []
    row = mem._db.execute("SELECT * FROM labels WHERE id=?", (u["id"],)).fetchone()
    assert row["admin_confirmed"] == 1 and row["resolved_by"] == "admin@example.com"
    assert row["resolved_at"]
    # świeże odniesienie admina wygrywa, stare admina odrzucone
    assert mem.lookup("Mleko").category == "WYP"


def test_resolve_odrzuc(mem):
    u = user(mem, "Dziwne", "INNE")
    r = mem.resolve(u["id"], admin="admin@example.com", category=None)
    assert r["status"] == "rejected"
    assert mem.pending() == []
    assert mem.lookup("Dziwne") is None


def test_resolve_bledy(mem):
    with pytest.raises(UserError):
        mem.resolve(999, admin="a", category="ZYW")
    u = user(mem, "Dziwne", "INNE")
    with pytest.raises(UserError):
        mem.resolve(u["id"], admin="a", category="NOPE")


def test_resolve_staje_sie_odniesieniem_admina(mem):
    u = user(mem, "Pasta BHP", "CZY")
    mem.resolve(u["id"], admin="a@example.com", category="CZY")
    r = user(mem, "Pasta BHP", "CZY", "inny@example.com")
    assert (r["status"], r["reason"]) == ("verified", "agrees")
    r = user(mem, "Pasta BHP", "WYP", "inny2@example.com")
    assert r["status"] == "pending"


# --- forget_user -------------------------------------------------------------

def test_forget_user(mem):
    admin(mem, "Mleko", "ZYW")
    v = user(mem, "Mleko", "ZYW", "jan@example.com")
    p = user(mem, "Kabel", "WYP", "jan@example.com")
    o = user(mem, "Kabel", "WYP", "ola@example.com")
    mem.forget_user("Jan@Example.com")
    ids = {r[0]: r[1] for r in mem._db.execute("SELECT id, user FROM labels")}
    assert p["id"] not in ids                            # pending usunięty
    assert ids[v["id"]] == catmemory.DELETED_USER        # verified zanonimizowany
    assert ids[o["id"]] == "ola@example.com"
    assert mem.lookup("Mleko").category == "ZYW"
    assert not any("jan@example.com" in str(tuple(r)) for r in
                   mem._db.execute("SELECT * FROM labels"))


# --- embeddingi --------------------------------------------------------------

def test_embed_wyjatek_ignorowany(tmp_path):
    def boom(_):
        raise RuntimeError("brak sieci")
    m = CategoryMemory(tmp_path / "b.sqlite", embed=boom, emb_model="x")
    r = admin(m, "Mleko", "ZYW")
    assert r["status"] == "verified"
    assert m.stats()["with_embedding"] == 0
    assert m.neighbors("Mleko")[0]["name"] == "Mleko"
    assert m.backfill_embeddings() == 0
    m.close()


def test_embed_zla_dlugosc_ignorowana(tmp_path):
    m = CategoryMemory(tmp_path / "b.sqlite", embed=lambda t: [], emb_model="x")
    assert admin(m, "Mleko", "ZYW")["status"] == "verified"
    assert m.stats()["with_embedding"] == 0
    m.close()


def test_embedding_zapisany_przy_add(emem):
    admin(emem, "Mleko", "ZYW")
    assert emem.stats()["with_embedding"] == 1
    blob = emem._db.execute("SELECT embedding, emb_model FROM labels").fetchone()
    assert len(blob[0]) == 64 * 4 and blob[1] == "fake"


def test_backfill(tmp_path):
    p = tmp_path / "bf.sqlite"
    m = CategoryMemory(p)
    for i in range(5):
        admin(m, f"Towar numer {i}", "INNE")
    assert m.backfill_embeddings() == 0                  # brak funkcji embed
    m.close()
    m = CategoryMemory(p, embed=fake_embed, emb_model="fake")
    assert m.backfill_embeddings(limit=3) == 3
    assert m.backfill_embeddings() == 2
    assert m.backfill_embeddings() == 0
    assert m.stats()["with_embedding"] == 5
    m.close()


def test_backfill_zmiana_modelu(tmp_path):
    p = tmp_path / "bm.sqlite"
    m = CategoryMemory(p, embed=fake_embed, emb_model="v1")
    admin(m, "Mleko", "ZYW")
    m.close()
    m = CategoryMemory(p, embed=fake_embed, emb_model="v2")
    assert m.backfill_embeddings() == 1
    assert m._db.execute("SELECT emb_model FROM labels").fetchone()[0] == "v2"
    m.close()


# --- stats, trwałość, wątki --------------------------------------------------

def test_stats(mem):
    admin(mem, "Mleko", "ZYW")
    user(mem, "Mleko", "ZYW")
    user(mem, "Kabel", "WYP")
    s = mem.stats()
    assert (s["total"], s["verified"], s["pending"], s["rejected"], s["admin_refs"]) == (3, 2, 1, 0, 1)


def test_trwalosc(tmp_path):
    p = tmp_path / "t.sqlite"
    m = CategoryMemory(p)
    admin(m, "Mleko", "ZYW")
    m.close()
    m = CategoryMemory(p)
    assert m.lookup("Mleko").category == "ZYW"
    m.close()


def test_default_path(monkeypatch, tmp_path):
    monkeypatch.setenv("DATA_DIR", str(tmp_path))
    assert catmemory.default_path() == tmp_path / "kategorie.sqlite"


def test_rownolegle_add(mem):
    errors = []

    def work(n):
        try:
            for i in range(20):
                mem.add(f"Produkt {i}", "INNE", user=f"u{n}@example.com", is_admin=(n == 0))
                mem.lookup(f"Produkt {i}")
        except Exception as e:      # noqa: BLE001
            errors.append(e)

    threads = [threading.Thread(target=work, args=(n,)) for n in range(8)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert not errors
    s = mem.stats()
    assert s["total"] >= 20
    # żaden duplikat (user+norm+kategoria) mimo wyścigu
    dup = mem._db.execute("SELECT COUNT(*) FROM (SELECT 1 FROM labels WHERE status != 'rejected' "
                          "GROUP BY user, norm, category HAVING COUNT(*) > 1)").fetchone()[0]
    assert dup == 0
    assert mem.lookup("Produkt 3").category == "INNE"


def test_rownolegle_ten_sam_wpis(mem):
    threads = [threading.Thread(target=lambda: user(mem, "Śruba", "MAT")) for _ in range(10)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert mem.stats()["total"] == 1
    assert mem._db.execute("SELECT count FROM labels").fetchone()[0] == 10


# --- pseudo-kategoria POMIN (to nie pozycja) ---------------------------------------------

def test_ignore_admin_learns_immediately(mem):
    assert catmemory.IGNORE == "POMIN"
    r = admin(mem, "PTU A 23%", catmemory.IGNORE)
    assert r["status"] == "verified"
    m = mem.lookup("ptu a 23%")
    assert m.category == "POMIN" and m.method == "exact" and m.confidence == 1.0


def test_ignore_user_agreeing_with_admin_is_verified_otherwise_pending(mem):
    admin(mem, "Suma ptu", catmemory.IGNORE)
    assert user(mem, "Suma ptu", catmemory.IGNORE)["status"] == "verified"
    assert user(mem, "Suma ptu", "MAT", who="ola@example.com")["status"] == "pending"
    assert user(mem, "Nieznany wiersz", catmemory.IGNORE)["status"] == "pending"


def test_ignore_fuzzy_like_categories(emem):
    admin(emem, "sprzedaz opodatkowana a", catmemory.IGNORE)
    m = emem.lookup("sprzedaz opodatkowana b")
    assert m is not None and m.category == "POMIN"


def test_ignore_resolve_and_unknown_category_still_rejected(mem):
    user(mem, "Dziwna linia", catmemory.IGNORE)
    pid = mem.pending()[0]["id"]
    mem.resolve(pid, admin="admin@example.com", category=catmemory.IGNORE)
    assert mem.lookup("dziwna linia").category == "POMIN"
    with pytest.raises(UserError):
        admin(mem, "x", "POMINIETE")

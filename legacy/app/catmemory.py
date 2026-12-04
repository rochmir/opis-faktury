"""Pamięć kategorii pozycji: nazwa pozycji (z paragonu / faktury) → kategoria.

Po co: model językowy kosztuje tokeny i się myli, a ludzie z tych samych sklepów
kupują wciąż te same rzeczy. Każde ręczne przypisanie kategorii zapisujemy tutaj
i przy następnym dokumencie odpowiadamy z pamięci (0 tokenów); do modelu trafiają
tylko nazwy nieznane — razem z najbliższymi znanymi przykładami (``neighbors``).

Komu wierzymy: administrator jest zawsze poprawny („odniesienie admina”). Zwykły
użytkownik jest weryfikowany względem admina, bez żadnych wywołań LLM: zgodne
przypisanie od razu staje się ``verified``, sprzeczne lub bez odniesienia trafia
do kolejki ``pending``, którą admin rozstrzyga (``resolve``). Do ``lookup`` trafia
tylko to, co zweryfikowane — jedno złe kliknięcie użytkownika nie psuje podpowiedzi
innym.

Dopasowanie: znormalizowana nazwa (dokładnie) → rapidfuzz (literówki OCR, inna
gramatura) → opcjonalnie embeddingi (tylko przy weryfikacji i ``neighbors``).

SQLite (stdlib), WAL, jedno połączenie + blokada, migracje przez ``user_version``.
"""
from __future__ import annotations

import re
import sqlite3
import threading
import unicodedata
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Callable

import numpy as np
from rapidfuzz import fuzz, process

from . import service
from .service import UserError

DB_FILENAME = "kategorie.sqlite"
SCHEMA_VERSION = 1

FUZZY_MATCH = 90.0          # lookup: minimalny wynik rapidfuzz (0..100)
FUZZY_VERIFY = 92.0         # add(user): jak blisko musi być odniesienie admina
EMB_VERIFY = 0.90           # add(user): minimalny cosinus względem odniesienia admina
USER_FACTOR = 0.97          # mnożnik pewności dla dopasowań do wpisów zwykłych użytkowników
HINT_MIN_SCORE = 50.0       # admin_hint w kolejce: słabsze podobieństwo nie jest podpowiedzią
FUZZY_CANDIDATES = 10
MAX_NAME_LEN = 300
DELETED_USER = "(usunięty)"

EmbedFn = Callable[[list[str]], list[list[float]]]

_PTU_TAIL = re.compile(r"^(.*\S)\s+[a-g]$")
_NON_WORD = re.compile(r"[^0-9a-z]+")


def default_path() -> Path:
    """``DATA_DIR/kategorie.sqlite`` (katalog danych jak w pozostałych modułach)."""
    from .core import paths
    return paths.data_dir() / DB_FILENAME


def normalize(name: str) -> str:
    """Małe litery, bez polskich znaków i interpunkcji, bez końcowej litery PTU."""
    s = (name or "").lower().replace("ł", "l")
    s = unicodedata.normalize("NFKD", s)
    s = "".join(c for c in s if not unicodedata.combining(c))
    s = _NON_WORD.sub(" ", s).strip()
    m = _PTU_TAIL.match(s)           # „chleb zytni a” → „chleb zytni”; samo „a” zostaje
    if m:
        s = m.group(1)
    return s


@dataclass
class Match:
    category: str
    confidence: float
    method: str            # "exact" | "fuzzy"
    label_id: int
    matched_name: str


@dataclass
class _Row:
    id: int
    name: str
    norm: str
    category: str
    admin_ref: bool
    vec: "np.ndarray | None"


_SCHEMA = """
CREATE TABLE labels (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    norm TEXT NOT NULL,
    category TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('admin', 'user')),
    user TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('verified', 'pending', 'rejected')),
    reason TEXT NOT NULL DEFAULT '',
    admin_confirmed INTEGER NOT NULL DEFAULT 0,
    created TEXT NOT NULL,
    resolved_by TEXT,
    resolved_at TEXT,
    embedding BLOB,
    emb_model TEXT NOT NULL DEFAULT '',
    count INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX labels_norm ON labels (norm);
CREATE INDEX labels_status ON labels (status);
CREATE INDEX labels_user ON labels (user);
"""


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


IGNORE = "POMIN"          # pseudo-kategoria „to nie pozycja” (nie jest w service.CATEGORIES)
IGNORE_LABEL = "Pominięte (to nie pozycja)"


def _check_category(category: str) -> str:
    if category != IGNORE and category not in service.CATEGORY_LABELS:
        raise UserError(f"Nieznana kategoria: {category!r}.")
    return category


def _to_vec(values) -> "np.ndarray | None":
    """Wektor jednostkowy float32 albo None (pusty, zerowy, nie-liczbowy)."""
    try:
        v = np.asarray(values, dtype=np.float32)
    except (TypeError, ValueError):
        return None
    if v.ndim != 1 or v.size == 0 or not np.all(np.isfinite(v)):
        return None
    n = float(np.linalg.norm(v))
    return v / n if n > 0 else None


class CategoryMemory:
    def __init__(self, path, *, embed: EmbedFn | None = None, emb_model: str = ""):
        self._embed = embed
        self._emb_model = emb_model
        self._lock = threading.Lock()
        self._cache: tuple[list[_Row], dict[str, list[_Row]], list[str]] | None = None
        path = Path(path)
        path.parent.mkdir(parents=True, exist_ok=True)
        self._db = sqlite3.connect(str(path), check_same_thread=False, isolation_level=None,
                                   timeout=30)
        self._db.row_factory = sqlite3.Row
        self._db.execute("PRAGMA journal_mode=WAL")
        self._db.execute("PRAGMA synchronous=NORMAL")
        self._migrate()

    def close(self) -> None:
        with self._lock:
            self._db.close()

    # --- schemat ------------------------------------------------------------

    def _migrate(self) -> None:
        with self._lock:
            version = self._db.execute("PRAGMA user_version").fetchone()[0]
            if version >= SCHEMA_VERSION:
                return
            self._db.execute("BEGIN IMMEDIATE")
            try:
                version = self._db.execute("PRAGMA user_version").fetchone()[0]
                if version < 1:
                    for stmt in _SCHEMA.strip().split(";"):
                        if stmt.strip():
                            self._db.execute(stmt)
                self._db.execute(f"PRAGMA user_version = {SCHEMA_VERSION}")
                self._db.execute("COMMIT")
            except Exception:
                self._db.execute("ROLLBACK")
                raise

    # --- embeddingi ---------------------------------------------------------

    def _embed_texts(self, texts: list[str]) -> list["np.ndarray | None"]:
        """Wektory dla tekstów; dowolny błąd funkcji embed → brak wektorów (nie przerywa)."""
        none = [None] * len(texts)
        if self._embed is None or not texts:
            return none
        try:
            out = self._embed(list(texts))
            if len(out) != len(texts):
                return none
            return [_to_vec(v) for v in out]
        except Exception:
            return none

    def _blob(self, vec) -> bytes | None:
        return None if vec is None else np.asarray(vec, dtype=np.float32).tobytes()

    # --- cache zweryfikowanych ---------------------------------------------

    def _verified(self):
        """(wiersze, norm → wiersze, lista norm) — wołać pod blokadą."""
        if self._cache is None:
            rows = []
            q = self._db.execute(
                "SELECT id, name, norm, category, role, admin_confirmed, embedding, emb_model "
                "FROM labels WHERE status = 'verified' ORDER BY id")
            for r in q:
                vec = None
                if r["embedding"] and r["emb_model"] == self._emb_model:
                    vec = _to_vec(np.frombuffer(r["embedding"], dtype=np.float32))
                rows.append(_Row(r["id"], r["name"], r["norm"], r["category"],
                                 r["role"] == "admin" or bool(r["admin_confirmed"]), vec))
            by_norm: dict[str, list[_Row]] = {}
            for row in rows:
                by_norm.setdefault(row.norm, []).append(row)
            self._cache = (rows, by_norm, list(by_norm))
        return self._cache

    def _admin_refs(self) -> list[_Row]:
        return [r for r in self._verified()[0] if r.admin_ref]

    # --- zapis --------------------------------------------------------------

    def add(self, name: str, category: str, *, user: str, is_admin: bool) -> dict:
        return self.add_many([(name, category)], user=user, is_admin=is_admin)[0]

    def add_many(self, entries: list[tuple[str, str]], *, user: str, is_admin: bool) -> list[dict]:
        """Jak kolejne ``add``, ale z jednym wywołaniem ``embed`` dla wszystkich nazw (jedna transakcja)."""
        prepared = []
        for name, category in entries:
            _check_category(category)
            name = (name or "").strip()[:MAX_NAME_LEN]
            norm = normalize(name)
            if not norm:
                raise UserError("Nazwa pozycji jest pusta.")
            prepared.append((name, norm, category))
        if not prepared:
            return []
        user = (user or "").strip().lower()
        vecs = self._embed_texts([n for _, n, _ in prepared])    # poza blokadą — embed bywa wolny
        results = []
        with self._lock:
            self._db.execute("BEGIN IMMEDIATE")
            try:
                for (name, norm, category), vec in zip(prepared, vecs):
                    results.append(self._add_locked(name, norm, category, user, is_admin, vec))
                    self._cache = None     # kolejne wpisy widzą poprzednie (odniesienia admina)
                self._db.execute("COMMIT")
            except Exception:
                self._db.execute("ROLLBACK")
                raise
            finally:
                self._cache = None
        return results

    def _add_locked(self, name, norm, category, user, is_admin, vec) -> dict:
        role = "admin" if is_admin else "user"
        same = self._db.execute(
            "SELECT id, status, reason FROM labels WHERE norm = ? AND category = ? "
            "AND user = ? AND role = ? AND status != 'rejected' ORDER BY id LIMIT 1",
            (norm, category, user, role)).fetchone()
        if same:
            self._db.execute("UPDATE labels SET count = count + 1 WHERE id = ?", (same["id"],))
            return {"id": same["id"], "status": same["status"], "reason": same["reason"]}

        if is_admin:
            status, reason = "verified", "admin"
        else:
            status, reason = self._verify_user(norm, category, vec)
        cur = self._db.execute(
            "INSERT INTO labels (name, norm, category, role, user, status, reason, created, "
            "embedding, emb_model) VALUES (?,?,?,?,?,?,?,?,?,?)",
            (name, norm, category, role, user, status, reason, _now(),
             self._blob(vec), self._emb_model if vec is not None else ""))
        label_id = cur.lastrowid
        if is_admin:
            self._apply_admin_reference(norm, category, label_id)
        return {"id": label_id, "status": status, "reason": reason}

    def _verify_user(self, norm: str, category: str, vec) -> tuple[str, str]:
        """Porównanie z odniesieniem admina: exact → fuzzy → embedding."""
        refs = self._admin_refs()
        if not refs:
            return "pending", "unknown"
        exact = [r for r in refs if r.norm == norm]
        if exact:
            return self._verdict(exact, category)
        norms = list({r.norm for r in refs})
        hits = process.extract(norm, norms, scorer=fuzz.token_sort_ratio,
                               score_cutoff=FUZZY_VERIFY, limit=FUZZY_CANDIDATES)
        if hits:
            best = max(h[1] for h in hits)
            near = {h[0] for h in hits if h[1] == best}
            return self._verdict([r for r in refs if r.norm in near], category)
        if vec is not None:
            scored = [(float(r.vec @ vec), r) for r in refs if r.vec is not None]
            scored = [(s, r) for s, r in scored if s >= EMB_VERIFY]
            if scored:
                best = max(s for s, _ in scored)
                return self._verdict([r for s, r in scored if s == best], category)
        return "pending", "unknown"

    @staticmethod
    def _verdict(refs: list[_Row], category: str) -> tuple[str, str]:
        if any(r.category == category for r in refs):
            return "verified", "agrees"
        return "pending", "conflict"

    def _apply_admin_reference(self, norm: str, category: str, keep_id: int) -> None:
        """Nowe odniesienie admina: stare sprzeczne → rejected, oczekujące użytkowników rozstrzygnięte."""
        now = _now()
        self._db.execute(
            "UPDATE labels SET status = 'rejected', reason = 'superseded', resolved_at = ? "
            "WHERE norm = ? AND category != ? AND id != ? AND status = 'verified' "
            "AND (role = 'admin' OR admin_confirmed = 1)", (now, norm, category, keep_id))
        self._db.execute(
            "UPDATE labels SET status = 'verified', reason = 'agrees', resolved_at = ? "
            "WHERE norm = ? AND category = ? AND id != ? AND status = 'pending' AND role = 'user'",
            (now, norm, category, keep_id))
        self._db.execute(
            "UPDATE labels SET status = 'rejected', reason = 'conflict', resolved_at = ? "
            "WHERE norm = ? AND category != ? AND id != ? AND status = 'pending' AND role = 'user'",
            (now, norm, category, keep_id))

    # --- odczyt -------------------------------------------------------------

    def lookup(self, name: str) -> Match | None:
        return self.lookup_many([name])[0]

    def lookup_many(self, names: list[str]) -> list[Match | None]:
        with self._lock:
            _rows, by_norm, norms = self._verified()
            return [self._lookup_one(normalize(n), by_norm, norms) for n in names]

    @staticmethod
    def _lookup_one(norm: str, by_norm, norms) -> Match | None:
        if not norm or not norms:
            return None
        rows = by_norm.get(norm)
        if rows:
            if len({r.category for r in rows}) == 1:
                r = rows[-1]
            else:
                admin = [r for r in rows if r.admin_ref]
                if not admin:
                    return None                  # sprzeczne, a nie ma kto rozstrzygnąć
                r = admin[-1]
            return Match(r.category, 1.0, "exact", r.id, r.name)
        hits = process.extract(norm, norms, scorer=fuzz.token_sort_ratio,
                               score_cutoff=FUZZY_MATCH, limit=FUZZY_CANDIDATES)
        best: tuple[float, int, _Row] | None = None
        for cand, score, _idx in hits:
            for r in by_norm[cand]:
                conf = score / 100 * (1.0 if r.admin_ref else USER_FACTOR)
                if best is None or (conf, r.id) > (best[0], best[1]):
                    best = (conf, r.id, r)
        if best is None:
            return None
        r = best[2]
        return Match(r.category, round(best[0], 4), "fuzzy", r.id, r.name)

    def neighbors(self, name: str, k: int = 8) -> list[dict]:
        return self.neighbors_many([name], k)[0]

    def neighbors_many(self, names: list[str], k: int = 8) -> list[list[dict]]:
        """``neighbors`` dla wielu nazw; wektory zapytań liczone jednym wywołaniem ``embed``."""
        norms = [normalize(n) for n in names]
        if k <= 0 or not any(norms):
            return [[] for _ in names]
        live = [n for n in norms if n]
        vecs = iter(self._embed_texts(live))
        qvecs = [next(vecs) if n else None for n in norms]
        with self._lock:
            rows, by_norm, _ = self._verified()
            if not rows:
                return [[] for _ in names]
            reps = {n: max(rs, key=lambda r: (r.admin_ref, r.id)) for n, rs in by_norm.items()}
            return [self._neighbors_one(n, q, reps, k) if n else [] for n, q in zip(norms, qvecs)]

    @staticmethod
    def _neighbors_one(norm, qvec, reps, k) -> list[dict]:
        scored: list[tuple[float, int, _Row]] = []
        if qvec is not None and any(r.vec is not None for r in reps.values()):
            for r in reps.values():
                if r.vec is not None:
                    scored.append((float(r.vec @ qvec), 1, r))
                else:
                    scored.append((fuzz.token_sort_ratio(norm, r.norm) / 100, 0, r))
            scored.sort(key=lambda t: (t[1], t[0]), reverse=True)   # z wektorem przed bez
        else:
            for n, score, _ in process.extract(norm, list(reps), scorer=fuzz.token_sort_ratio, limit=k):
                scored.append((score / 100, 0, reps[n]))
        return [{"name": r.name, "category": r.category, "score": round(s, 4)}
                for s, _, r in scored[:k]]

    def pending(self, limit: int = 100, offset: int = 0) -> list[dict]:
        with self._lock:
            q = self._db.execute(
                "SELECT id, name, norm, category, user, reason, count, created, embedding, emb_model "
                "FROM labels WHERE status = 'pending' ORDER BY id LIMIT ? OFFSET ?",
                (max(0, limit), max(0, offset))).fetchall()
            refs = self._admin_refs()
            out = []
            for r in q:
                vec = None
                if r["embedding"] and r["emb_model"] == self._emb_model:
                    vec = _to_vec(np.frombuffer(r["embedding"], dtype=np.float32))
                out.append({
                    "id": r["id"], "name": r["name"], "category": r["category"],
                    "user": r["user"], "reason": r["reason"], "count": r["count"],
                    "created": r["created"],
                    "admin_hint": self._hint(r["norm"], vec, refs),
                })
            return out

    @staticmethod
    def _hint(norm: str, vec, refs: list[_Row]) -> dict | None:
        """Najbliższe przypisanie admina: {"name","category","score"} albo None."""
        if not refs:
            return None
        best: tuple[float, _Row] | None = None
        for r in refs:
            score = 100.0 if r.norm == norm else fuzz.token_sort_ratio(norm, r.norm)
            if vec is not None and r.vec is not None:
                score = max(score, float(r.vec @ vec) * 100)
            if score >= HINT_MIN_SCORE and (best is None or (score, r.id) > (best[0], best[1].id)):
                best = (score, r)
        if best is None:
            return None
        return {"name": best[1].name, "category": best[1].category,
                "score": round(best[0] / 100, 4)}

    # --- moderacja ----------------------------------------------------------

    def resolve(self, label_id: int, *, admin: str, category: str | None) -> dict:
        """Rozstrzygnięcie przez admina: kategoria → verified (odniesienie admina), None → rejected."""
        if category is not None:
            _check_category(category)
        admin = (admin or "").strip().lower()
        now = _now()
        with self._lock:
            self._db.execute("BEGIN IMMEDIATE")
            try:
                row = self._db.execute("SELECT norm FROM labels WHERE id = ?",
                                       (label_id,)).fetchone()
                if row is None:
                    raise UserError("Nie ma takiego przypisania.")
                if category is None:
                    self._db.execute(
                        "UPDATE labels SET status = 'rejected', reason = 'rejected', "
                        "admin_confirmed = 0, resolved_by = ?, resolved_at = ? WHERE id = ?",
                        (admin, now, label_id))
                    status = "rejected"
                else:
                    self._db.execute(
                        "UPDATE labels SET status = 'verified', reason = 'admin', category = ?, "
                        "admin_confirmed = 1, resolved_by = ?, resolved_at = ? WHERE id = ?",
                        (category, admin, now, label_id))
                    self._apply_admin_reference(row["norm"], category, label_id)
                    status = "verified"
                self._db.execute("COMMIT")
            except Exception:
                self._db.execute("ROLLBACK")
                raise
            finally:
                self._cache = None
        return {"id": label_id, "status": status, "category": category}

    def forget_user(self, email: str) -> None:
        """Usunięcie konta: oczekujące i odrzucone znikają, reszta traci powiązanie z osobą."""
        email = (email or "").strip().lower()
        if not email:
            return
        with self._lock:
            self._db.execute("BEGIN IMMEDIATE")
            try:
                self._db.execute("DELETE FROM labels WHERE user = ? AND status != 'verified'",
                                 (email,))
                self._db.execute("UPDATE labels SET user = ? WHERE user = ?",
                                 (DELETED_USER, email))
                self._db.execute("UPDATE labels SET resolved_by = ? WHERE resolved_by = ?",
                                 (DELETED_USER, email))
                self._db.execute("COMMIT")
            except Exception:
                self._db.execute("ROLLBACK")
                raise
            finally:
                self._cache = None

    def stats(self) -> dict:
        with self._lock:
            c = self._db.execute(
                "SELECT COUNT(*) AS total, "
                "COALESCE(SUM(status='verified'),0) AS verified, "
                "COALESCE(SUM(status='pending'),0) AS pending, "
                "COALESCE(SUM(status='rejected'),0) AS rejected, "
                "COALESCE(SUM(status='verified' AND (role='admin' OR admin_confirmed=1)),0) AS admin_refs, "
                "COALESCE(SUM(embedding IS NOT NULL),0) AS with_embedding "
                "FROM labels").fetchone()
            return {k: c[k] for k in c.keys()}

    def backfill_embeddings(self, limit: int = 200) -> int:
        """Dolicza wektory wpisom bez nich (lub z innego modelu); zwraca liczbę uzupełnionych."""
        if self._embed is None or limit <= 0:
            return 0
        with self._lock:
            rows = self._db.execute(
                "SELECT id, norm FROM labels WHERE status != 'rejected' AND "
                "(embedding IS NULL OR emb_model != ?) ORDER BY id LIMIT ?",
                (self._emb_model, limit)).fetchall()
        if not rows:
            return 0
        vecs = self._embed_texts([r["norm"] for r in rows])
        done = 0
        with self._lock:
            self._db.execute("BEGIN IMMEDIATE")
            try:
                for r, v in zip(rows, vecs):
                    if v is None:
                        continue
                    self._db.execute("UPDATE labels SET embedding = ?, emb_model = ? WHERE id = ?",
                                     (self._blob(v), self._emb_model, r["id"]))
                    done += 1
                self._db.execute("COMMIT")
            except Exception:
                self._db.execute("ROLLBACK")
                raise
            finally:
                self._cache = None
        return done

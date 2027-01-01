//! Pamięć kategorii pozycji (`DATA_DIR/kategorie.sqlite`, schemat jak w `catmemory.py`).
//!
//! Wpisy admina są odniesieniem; wpisy userów są z nim porównywane (exact → fuzzy → embedding):
//! zgodne → `verified`, reszta → `pending` do decyzji admina. `lookup` widzi tylko `verified`.

use std::collections::HashMap;
use std::path::Path;
use std::sync::Mutex;
use std::time::Duration;

use indexmap::IndexMap;
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};
use unicode_normalization::{UnicodeNormalization, char::is_combining_mark};

use crate::{Error, Result, service, util};

pub const DB_FILENAME: &str = "kategorie.sqlite";
pub const SCHEMA_VERSION: i64 = 1;
/// Pseudo-kategoria „to nie pozycja”.
pub const IGNORE: &str = "POMIN";
pub const DELETED_USER: &str = "(usunięty)";
pub const USER_FACTOR: f64 = 0.97;
const FUZZY_MATCH: f64 = 90.0;
const FUZZY_VERIFY: f64 = 92.0;
const EMB_VERIFY: f32 = 0.90;
const HINT_MIN_SCORE: f64 = 50.0;
const FUZZY_CANDIDATES: usize = 10;
const MAX_NAME_LEN: usize = 300;

pub type EmbedFn = Box<dyn Fn(&[String]) -> Option<Vec<Vec<f32>>> + Send + Sync>;

/// Małe litery, bez polskich znaków i interpunkcji, bez końcowej litery PTU.
pub fn normalize(name: &str) -> String {
    let lower = name.to_lowercase().replace('ł', "l");
    let ascii: String = lower
        .nfkd()
        .filter(|c| !is_combining_mark(*c))
        .map(|c| if c.is_ascii_digit() || c.is_ascii_lowercase() { c } else { ' ' })
        .collect();
    let mut words: Vec<&str> = ascii.split_whitespace().collect();
    if words.len() > 1 && words.last().is_some_and(|w| w.len() == 1 && ("a"..="g").contains(w)) {
        words.pop(); // „chleb zytni a” → „chleb zytni”; samo „a” zostaje
    }
    words.join(" ")
}

/// Jak `rapidfuzz.fuzz.ratio`: podobieństwo Indel (przez najdłuższy wspólny podciąg), 0..100.
fn ratio(a: &str, b: &str) -> f64 {
    let a: Vec<char> = a.chars().collect();
    let b: Vec<char> = b.chars().collect();
    let total = a.len() + b.len();
    if total == 0 {
        return 100.0;
    }
    let mut row = vec![0usize; b.len() + 1];
    for x in &a {
        let mut diagonal = 0;
        for (j, y) in b.iter().enumerate() {
            let above = row[j + 1];
            row[j + 1] = if x == y { diagonal + 1 } else { above.max(row[j]) };
            diagonal = above;
        }
    }
    (1.0 - (total - 2 * row[b.len()]) as f64 / total as f64) * 100.0
}

pub fn token_sort_ratio(a: &str, b: &str) -> f64 {
    let sorted = |s: &str| {
        let mut words: Vec<&str> = s.split_whitespace().collect();
        words.sort_unstable();
        words.join(" ")
    };
    ratio(&sorted(a), &sorted(b))
}

/// Najlepsze dopasowania `(indeks, wynik)`, malejąco; remisy w kolejności listy.
fn extract<'a>(query: &str, choices: impl Iterator<Item = &'a str>, cutoff: f64, limit: usize) -> Vec<(usize, f64)> {
    let mut hits: Vec<(usize, f64)> = choices
        .enumerate()
        .map(|(i, c)| (i, token_sort_ratio(query, c)))
        .filter(|(_, s)| *s >= cutoff - 1e-9)
        .collect();
    hits.sort_by(|a, b| b.1.total_cmp(&a.1));
    hits.truncate(limit);
    hits
}

/// Wektor jednostkowy albo `None` (pusty, zerowy, nieskończony).
fn unit_vector(mut v: Vec<f32>) -> Option<Vec<f32>> {
    if v.is_empty() || !v.iter().all(|x| x.is_finite()) {
        return None;
    }
    let norm = v.iter().map(|x| x * x).sum::<f32>().sqrt();
    if norm <= 0.0 {
        return None;
    }
    v.iter_mut().for_each(|x| *x /= norm);
    Some(v)
}

fn dot(a: &[f32], b: &[f32]) -> Option<f32> {
    (a.len() == b.len()).then(|| a.iter().zip(b).map(|(x, y)| x * y).sum())
}

fn from_blob(blob: Option<Vec<u8>>) -> Option<Vec<f32>> {
    let blob = blob?;
    if blob.len() % 4 != 0 {
        return None;
    }
    unit_vector(blob.chunks_exact(4).map(|c| f32::from_le_bytes([c[0], c[1], c[2], c[3]])).collect())
}

fn to_blob(v: &[f32]) -> Vec<u8> {
    v.iter().flat_map(|x| x.to_le_bytes()).collect()
}

#[derive(Debug, Clone, PartialEq)]
pub struct Match {
    pub category: String,
    pub confidence: f64,
    /// "exact" | "fuzzy"
    pub method: &'static str,
    pub label_id: i64,
    pub matched_name: String,
}

#[derive(Clone)]
struct Row {
    id: i64,
    name: String,
    category: String,
    admin_ref: bool,
    vec: Option<Vec<f32>>,
}

/// Zweryfikowane wpisy zgrupowane po znormalizowanej nazwie.
type Verified = IndexMap<String, Vec<Row>>;

struct Inner {
    db: Connection,
    cache: Option<Verified>,
}

pub struct CategoryMemory {
    inner: Mutex<Inner>,
    embed: Option<EmbedFn>,
    emb_model: String,
}

const SCHEMA: &str = "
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
";

fn utc_now() -> String {
    chrono::Utc::now().format("%Y-%m-%dT%H:%M:%S+00:00").to_string()
}

fn check_category(category: &str) -> Result<()> {
    if category != IGNORE && !service::is_category(category) {
        return Err(Error::user(format!("Nieznana kategoria: '{category}'.")));
    }
    Ok(())
}

/// Transakcja `BEGIN IMMEDIATE`; unieważnia cache.
fn transaction<T>(inner: &mut Inner, f: impl FnOnce(&Connection, &str) -> Result<T>) -> Result<T> {
    inner.cache = None;
    let tx = inner.db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let out = f(&tx, &utc_now())?;
    tx.commit()?;
    Ok(out)
}

fn load_verified(db: &Connection, emb_model: &str) -> Result<Verified> {
    let mut stmt = db.prepare(
        "SELECT id, name, norm, category, role, admin_confirmed, embedding, emb_model \
         FROM labels WHERE status = 'verified' ORDER BY id",
    )?;
    let mut rows = stmt.query([])?;
    let mut out = Verified::new();
    while let Some(r) = rows.next()? {
        let same_model = r.get::<_, String>(7)? == emb_model;
        let row = Row {
            id: r.get(0)?,
            name: r.get(1)?,
            category: r.get(3)?,
            admin_ref: r.get::<_, String>(4)? == "admin" || r.get::<_, i64>(5)? != 0,
            vec: if same_model { from_blob(r.get(6)?) } else { None },
        };
        out.entry(r.get(2)?).or_default().push(row);
    }
    Ok(out)
}

fn cached<'a>(inner: &'a mut Inner, emb_model: &str) -> Result<&'a Verified> {
    if inner.cache.is_none() {
        inner.cache = Some(load_verified(&inner.db, emb_model)?);
    }
    Ok(inner.cache.as_ref().expect("właśnie ustawiony"))
}

fn admin_refs(verified: &Verified) -> impl Iterator<Item = (&str, &Row)> {
    verified.iter().flat_map(|(n, rows)| rows.iter().filter(|r| r.admin_ref).map(move |r| (n.as_str(), r)))
}

fn verdict<'a>(mut refs: impl Iterator<Item = &'a Row>, category: &str) -> (&'static str, &'static str) {
    if refs.any(|r| r.category == category) { ("verified", "agrees") } else { ("pending", "conflict") }
}

/// Porównanie wpisu użytkownika z odniesieniem admina.
fn verify_user(verified: &Verified, norm: &str, category: &str, vec: Option<&[f32]>) -> (&'static str, &'static str) {
    let refs: Vec<(&str, &Row)> = admin_refs(verified).collect();
    let unknown = ("pending", "unknown");
    if refs.is_empty() {
        return unknown;
    }
    if refs.iter().any(|(n, _)| *n == norm) {
        return verdict(refs.iter().filter(|(n, _)| *n == norm).map(|(_, r)| *r), category);
    }
    let hits = extract(norm, refs.iter().map(|(n, _)| *n), FUZZY_VERIFY, FUZZY_CANDIDATES);
    if let Some(&(_, best)) = hits.first() {
        let near = refs.iter().filter(|(n, _)| token_sort_ratio(norm, n) == best).map(|(_, r)| *r);
        return verdict(near, category);
    }
    if let Some(vec) = vec {
        let scored: Vec<(f32, &Row)> = refs
            .iter()
            .filter_map(|(_, r)| Some((dot(r.vec.as_deref()?, vec)?, *r)))
            .filter(|(s, _)| *s >= EMB_VERIFY)
            .collect();
        if let Some(best) = scored.iter().map(|(s, _)| *s).reduce(f32::max) {
            return verdict(scored.iter().filter(|(s, _)| *s == best).map(|(_, r)| *r), category);
        }
    }
    unknown
}

/// Nowe odniesienie admina: stare sprzeczne → rejected, oczekujące rozstrzygnięte.
fn apply_admin_reference(db: &Connection, now: &str, norm: &str, category: &str, keep: i64) -> Result<()> {
    for sql in [
        "UPDATE labels SET status = 'rejected', reason = 'superseded', resolved_at = ?1 \
         WHERE norm = ?2 AND category != ?3 AND id != ?4 AND status = 'verified' \
         AND (role = 'admin' OR admin_confirmed = 1)",
        "UPDATE labels SET status = 'verified', reason = 'agrees', resolved_at = ?1 \
         WHERE norm = ?2 AND category = ?3 AND id != ?4 AND status = 'pending' AND role = 'user'",
        "UPDATE labels SET status = 'rejected', reason = 'conflict', resolved_at = ?1 \
         WHERE norm = ?2 AND category != ?3 AND id != ?4 AND status = 'pending' AND role = 'user'",
    ] {
        db.execute(sql, params![now, norm, category, keep])?;
    }
    Ok(())
}

fn lookup_one(norm: &str, verified: &Verified) -> Option<Match> {
    if norm.is_empty() || verified.is_empty() {
        return None;
    }
    let found = |r: &Row, confidence: f64, method| Match {
        category: r.category.clone(),
        confidence,
        method,
        label_id: r.id,
        matched_name: r.name.clone(),
    };
    if let Some(rows) = verified.get(norm) {
        let last = rows.last()?;
        let row = if rows.iter().all(|r| r.category == last.category) {
            last
        } else {
            rows.iter().rev().find(|r| r.admin_ref)? // sprzeczne i nie ma kto rozstrzygnąć → None
        };
        return Some(found(row, 1.0, "exact"));
    }
    let mut best: Option<(f64, &Row)> = None;
    for (i, score) in extract(norm, verified.keys().map(String::as_str), FUZZY_MATCH, FUZZY_CANDIDATES) {
        for r in &verified[i] {
            let confidence = score / 100.0 * if r.admin_ref { 1.0 } else { USER_FACTOR };
            if best.is_none_or(|(c, b)| (confidence, r.id) > (c, b.id)) {
                best = Some((confidence, r));
            }
        }
    }
    best.map(|(c, r)| found(r, (c * 10_000.0).round() / 10_000.0, "fuzzy"))
}

/// Najbliższe przypisanie admina dla wpisu w kolejce.
fn hint(norm: &str, vec: Option<&[f32]>, verified: &Verified) -> Option<Value> {
    let mut best: Option<(f64, &Row)> = None;
    for (n, r) in admin_refs(verified) {
        let mut score = if n == norm { 100.0 } else { token_sort_ratio(norm, n) };
        if let Some(similarity) = vec.zip(r.vec.as_deref()).and_then(|(a, b)| dot(a, b)) {
            score = score.max(f64::from(similarity) * 100.0);
        }
        if score >= HINT_MIN_SCORE && best.is_none_or(|(s, b)| (score, r.id) > (s, b.id)) {
            best = Some((score, r));
        }
    }
    best.map(|(s, r)| json!({"name": r.name, "category": r.category, "score": (s * 100.0).round() / 10_000.0}))
}

impl CategoryMemory {
    pub fn open(path: &Path, embed: Option<EmbedFn>, emb_model: &str) -> Result<CategoryMemory> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let mut db = Connection::open(path)?;
        db.busy_timeout(Duration::from_secs(30))?;
        db.query_row("PRAGMA journal_mode=WAL", [], |_| Ok(()))?;
        db.execute_batch("PRAGMA synchronous=NORMAL")?;
        let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let version: i64 = tx.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        if version < SCHEMA_VERSION {
            tx.execute_batch(SCHEMA)?;
            tx.execute_batch(&format!("PRAGMA user_version = {SCHEMA_VERSION}"))?;
        }
        tx.commit()?;
        Ok(CategoryMemory { inner: Mutex::new(Inner { db, cache: None }), embed, emb_model: emb_model.to_string() })
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Dowolny błąd funkcji embed → brak wektorów.
    fn embed_texts(&self, texts: &[String]) -> Vec<Option<Vec<f32>>> {
        let result = self.embed.as_ref().filter(|_| !texts.is_empty()).and_then(|f| f(texts));
        match result {
            Some(vectors) if vectors.len() == texts.len() => vectors.into_iter().map(unit_vector).collect(),
            _ => vec![None; texts.len()],
        }
    }

    pub fn add(&self, name: &str, category: &str, user: &str, is_admin: bool) -> Result<Value> {
        let mut results = self.add_many(&[(name.to_string(), category.to_string())], user, is_admin)?;
        Ok(results.remove(0))
    }

    /// Jedno wywołanie `embed` i jedna transakcja dla wszystkich wpisów `(nazwa, kategoria)`.
    pub fn add_many(&self, entries: &[(String, String)], user: &str, is_admin: bool) -> Result<Vec<Value>> {
        let mut prepared = Vec::new();
        for (name, category) in entries {
            check_category(category)?;
            let name = util::truncate(name.trim(), MAX_NAME_LEN);
            let norm = normalize(&name);
            if norm.is_empty() {
                return Err(Error::user("Nazwa pozycji jest pusta."));
            }
            prepared.push((name, norm, category.as_str()));
        }
        if prepared.is_empty() {
            return Ok(Vec::new());
        }
        let user = user.trim().to_lowercase();
        let role = if is_admin { "admin" } else { "user" };
        let names: Vec<String> = prepared.iter().map(|p| p.1.clone()).collect();
        let vectors = self.embed_texts(&names); // poza blokadą — embed bywa wolny
        let mut inner = self.lock();
        transaction(&mut inner, |db, now| {
            let mut results = Vec::new();
            for ((name, norm, category), vec) in prepared.iter().zip(&vectors) {
                let same: Option<(i64, String, String)> = db
                    .query_row(
                        "SELECT id, status, reason FROM labels WHERE norm = ?1 AND category = ?2 \
                         AND user = ?3 AND role = ?4 AND status != 'rejected' ORDER BY id LIMIT 1",
                        params![norm, category, user, role],
                        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                    )
                    .optional()?;
                if let Some((id, status, reason)) = same {
                    db.execute("UPDATE labels SET count = count + 1 WHERE id = ?1", [id])?;
                    results.push(json!({"id": id, "status": status, "reason": reason}));
                    continue;
                }
                let (status, reason) = if is_admin {
                    ("verified", "admin")
                } else {
                    // świeży odczyt: kolejne wpisy widzą poprzednie z tej samej paczki
                    verify_user(&load_verified(db, &self.emb_model)?, norm, category, vec.as_deref())
                };
                db.execute(
                    "INSERT INTO labels (name, norm, category, role, user, status, reason, created, \
                     embedding, emb_model) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)",
                    params![
                        name, norm, category, role, user, status, reason, now,
                        vec.as_deref().map(to_blob),
                        if vec.is_some() { self.emb_model.as_str() } else { "" }
                    ],
                )?;
                let id = db.last_insert_rowid();
                if is_admin {
                    apply_admin_reference(db, now, norm, category, id)?;
                }
                results.push(json!({"id": id, "status": status, "reason": reason}));
            }
            Ok(results)
        })
    }

    pub fn lookup(&self, name: &str) -> Result<Option<Match>> {
        Ok(self.lookup_many(&[name])?.remove(0))
    }

    pub fn lookup_many(&self, names: &[&str]) -> Result<Vec<Option<Match>>> {
        let mut inner = self.lock();
        let verified = cached(&mut inner, &self.emb_model)?;
        Ok(names.iter().map(|n| lookup_one(&normalize(n), verified)).collect())
    }

    /// Dla każdej nazwy `k` najbliższych zweryfikowanych `(nazwa, kategoria)`; jedno `embed`.
    pub fn neighbors_many(&self, names: &[&str], k: usize) -> Result<Vec<Vec<(String, String)>>> {
        self.neighbors(names, k, true)
    }

    /// `embed: false` = nazwy nie wychodzą z serwera (samo podobieństwo tekstu).
    pub fn neighbors(&self, names: &[&str], k: usize, embed: bool) -> Result<Vec<Vec<(String, String)>>> {
        let norms: Vec<String> = names.iter().map(|n| normalize(n)).collect();
        let live: Vec<String> = norms.iter().filter(|n| !n.is_empty()).cloned().collect();
        if k == 0 || live.is_empty() {
            return Ok(vec![Vec::new(); names.len()]);
        }
        // Pusta pamięć: nie ma z czym porównywać, więc nie czekamy na embeddingi.
        let embed = embed && !cached(&mut self.lock(), &self.emb_model)?.is_empty();
        let mut vectors = if embed { self.embed_texts(&live) } else { Vec::new() }.into_iter();
        let queries: Vec<Option<Vec<f32>>> =
            norms.iter().map(|n| if n.is_empty() { None } else { vectors.next().flatten() }).collect();
        let mut inner = self.lock();
        let verified = cached(&mut inner, &self.emb_model)?;
        let representatives: HashMap<&str, &Row> = verified
            .iter()
            .filter_map(|(n, rows)| Some((n.as_str(), rows.iter().max_by_key(|r| (r.admin_ref, r.id))?)))
            .collect();
        let any_vec = representatives.values().any(|r| r.vec.is_some());
        Ok(norms
            .iter()
            .zip(&queries)
            .map(|(norm, query)| {
                if norm.is_empty() {
                    return Vec::new();
                }
                let mut scored: Vec<(bool, f64, &Row)> = verified
                    .keys()
                    .map(|n| {
                        let r = representatives[n.as_str()];
                        let similarity = query.as_deref().filter(|_| any_vec).zip(r.vec.as_deref()).and_then(|(a, b)| dot(a, b));
                        match similarity {
                            Some(s) => (true, f64::from(s), r), // z wektorem przed bez
                            None => (false, token_sort_ratio(norm, n) / 100.0, r),
                        }
                    })
                    .collect();
                scored.sort_by(|a, b| b.0.cmp(&a.0).then(b.1.total_cmp(&a.1)));
                scored.into_iter().take(k).map(|(_, _, r)| (r.name.clone(), r.category.clone())).collect()
            })
            .collect())
    }

    pub fn pending(&self, limit: i64, offset: i64) -> Result<Vec<Value>> {
        let mut inner = self.lock();
        cached(&mut inner, &self.emb_model)?;
        let verified = inner.cache.as_ref().expect("właśnie ustawiony");
        let mut stmt = inner.db.prepare(
            "SELECT id, name, norm, category, user, reason, count, created, embedding, emb_model \
             FROM labels WHERE status = 'pending' ORDER BY id LIMIT ?1 OFFSET ?2",
        )?;
        let mut rows = stmt.query([limit.max(0), offset.max(0)])?;
        let mut out = Vec::new();
        while let Some(r) = rows.next()? {
            let vec = if r.get::<_, String>(9)? == self.emb_model { from_blob(r.get(8)?) } else { None };
            let norm: String = r.get(2)?;
            out.push(json!({
                "id": r.get::<_, i64>(0)?, "name": r.get::<_, String>(1)?, "category": r.get::<_, String>(3)?,
                "user": r.get::<_, String>(4)?, "reason": r.get::<_, String>(5)?, "count": r.get::<_, i64>(6)?,
                "created": r.get::<_, String>(7)?, "admin_hint": hint(&norm, vec.as_deref(), verified),
            }));
        }
        Ok(out)
    }

    /// Decyzja admina: kategoria → verified (odniesienie), `None` → rejected.
    pub fn resolve(&self, id: i64, admin: &str, category: Option<&str>) -> Result<Value> {
        if let Some(c) = category {
            check_category(c)?;
        }
        let admin = admin.trim().to_lowercase();
        let mut inner = self.lock();
        let status = transaction(&mut inner, |db, now| {
            let norm: String = db
                .query_row("SELECT norm FROM labels WHERE id = ?1", [id], |r| r.get(0))
                .optional()?
                .ok_or_else(|| Error::user("Nie ma takiego przypisania."))?;
            match category {
                None => {
                    db.execute(
                        "UPDATE labels SET status = 'rejected', reason = 'rejected', \
                         admin_confirmed = 0, resolved_by = ?1, resolved_at = ?2 WHERE id = ?3",
                        params![admin, now, id],
                    )?;
                    Ok("rejected")
                }
                Some(category) => {
                    db.execute(
                        "UPDATE labels SET status = 'verified', reason = 'admin', category = ?1, \
                         admin_confirmed = 1, resolved_by = ?2, resolved_at = ?3 WHERE id = ?4",
                        params![category, admin, now, id],
                    )?;
                    apply_admin_reference(db, now, &norm, category, id)?;
                    Ok("verified")
                }
            }
        })?;
        Ok(json!({"id": id, "status": status, "category": category}))
    }

    /// Usunięcie konta: oczekujące i odrzucone znikają, reszta traci powiązanie z osobą.
    pub fn forget_user(&self, email: &str) -> Result<()> {
        let email = email.trim().to_lowercase();
        if email.is_empty() {
            return Ok(());
        }
        let mut inner = self.lock();
        transaction(&mut inner, |db, _| {
            db.execute("DELETE FROM labels WHERE user = ?1 AND status != 'verified'", [&email])?;
            db.execute("UPDATE labels SET user = ?1 WHERE user = ?2", params![DELETED_USER, email])?;
            db.execute("UPDATE labels SET resolved_by = ?1 WHERE resolved_by = ?2", params![DELETED_USER, email])?;
            Ok(())
        })
    }

    pub fn stats(&self) -> Result<Value> {
        Ok(self.lock().db.query_row(
            "SELECT COUNT(*), \
             COALESCE(SUM(status='verified'),0), COALESCE(SUM(status='pending'),0), \
             COALESCE(SUM(status='rejected'),0), \
             COALESCE(SUM(status='verified' AND (role='admin' OR admin_confirmed=1)),0), \
             COALESCE(SUM(embedding IS NOT NULL),0) FROM labels",
            [],
            |r| {
                let n = |i| r.get::<_, i64>(i);
                Ok(json!({"total": n(0)?, "verified": n(1)?, "pending": n(2)?, "rejected": n(3)?,
                          "admin_refs": n(4)?, "with_embedding": n(5)?}))
            },
        )?)
    }
}

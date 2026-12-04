//! Przypadki z `legacy/tests/test_catmemory.py`.

mod common;

use std::sync::{Arc, Mutex};

use common::TempDir;
use opis_server::catmemory::{CategoryMemory, DELETED_USER, EmbedFn, USER_FACTOR, normalize};
use rusqlite::Connection;

const ADMIN: &str = "admin@example.com";
const JAN: &str = "jan@example.com";

struct Mem {
    m: CategoryMemory,
    dir: TempDir,
}

impl std::ops::Deref for Mem {
    type Target = CategoryMemory;
    fn deref(&self) -> &CategoryMemory {
        &self.m
    }
}

fn open(embed: Option<EmbedFn>, model: &str) -> Mem {
    let dir = TempDir::new();
    Mem { m: CategoryMemory::open(&dir.0.join("k.sqlite"), embed, model).unwrap(), dir }
}

fn mem() -> Mem {
    open(None, "")
}

impl Mem {
    fn db(&self) -> Connection {
        Connection::open(self.dir.0.join("k.sqlite")).unwrap()
    }
    fn status(&self, id: i64) -> (String, String) {
        self.db()
            .query_row("SELECT status, reason FROM labels WHERE id = ?1", [id], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap()
    }
    fn admin(&self, name: &str, category: &str) -> (i64, String, String) {
        self.entry(name, category, ADMIN, true)
    }
    fn user(&self, name: &str, category: &str, who: &str) -> (i64, String, String) {
        self.entry(name, category, who, false)
    }
    fn entry(&self, name: &str, category: &str, who: &str, admin: bool) -> (i64, String, String) {
        let r = self.add(name, category, who, admin).unwrap();
        let s = |k: &str| r[k].as_str().unwrap().to_string();
        (r["id"].as_i64().unwrap(), s("status"), s("reason"))
    }
    fn category(&self, name: &str) -> Option<String> {
        self.lookup(name).unwrap().map(|m| m.category)
    }
    fn raw_insert(&self, name: &str, category: &str) {
        self.db()
            .execute(
                "INSERT INTO labels (name,norm,category,role,user,status,created) VALUES (?1,?2,?3,'user','x','verified','t')",
                [name, &normalize(name), category],
            )
            .unwrap();
    }
}

fn verdict(r: (i64, String, String)) -> String {
    format!("{} {}", r.1, r.2)
}

/// Deterministyczny „embedding”: histogram trigramów.
fn trigrams() -> EmbedFn {
    Box::new(|texts| {
        Some(
            texts
                .iter()
                .map(|t| {
                    let chars: Vec<char> = format!("  {} ", normalize(t)).chars().collect();
                    let mut v = vec![0.0f32; 64];
                    for w in chars.windows(3) {
                        v[w.iter().fold(7usize, |h, c| h.wrapping_mul(31).wrapping_add(*c as usize)) % 64] += 1.0;
                    }
                    v
                })
                .collect(),
        )
    })
}

#[test]
fn normalization() {
    for (raw, expected) in [
        ("Chleb Żytni A", "chleb zytni"),
        ("MLEKO 2% 1L C", "mleko 2 1l"),
        ("Łódź, świeża!", "lodz swieza"),
        ("  Woda   1,5L  ", "woda 1 5l"),
        ("A", "a"),
        ("", ""),
        ("Śledź w oleju", "sledz w oleju"),
        ("Ser a gouda", "ser a gouda"),
        ("Kawa 3,49 B", "kawa 3 49"),
    ] {
        assert_eq!(normalize(raw), expected, "{raw}");
    }
}

#[test]
fn schema_wal_and_reopen() {
    let m = mem();
    let db = m.db();
    let version: i64 = db.query_row("PRAGMA user_version", [], |r| r.get(0)).unwrap();
    let journal: String = db.query_row("PRAGMA journal_mode", [], |r| r.get(0)).unwrap();
    assert_eq!((version, journal.as_str()), (1, "wal"));
    m.admin("Mleko", "ZYW");
    let again = CategoryMemory::open(&m.dir.0.join("k.sqlite"), None, "").unwrap();
    assert_eq!(again.lookup("Mleko").unwrap().unwrap().category, "ZYW");
}

#[test]
fn unknown_category_and_empty_name() {
    let m = mem();
    assert_eq!(m.add("Mleko", "XXX", ADMIN, true).unwrap_err().status, 400);
    assert_eq!(m.add("  !!! ", "ZYW", ADMIN, true).unwrap_err().status, 400);
    assert!(m.add("x", "POMINIETE", ADMIN, true).is_err());
}

#[test]
fn admin_rules() {
    let m = mem();
    let a = m.admin("Mleko", "ZYW");
    assert_eq!((a.1.as_str(), a.2.as_str()), ("verified", "admin"));
    assert_eq!(m.admin("MLEKO A", "ZYW").0, a.0);
    let count: i64 = m.db().query_row("SELECT count FROM labels", [], |r| r.get(0)).unwrap();
    assert_eq!(count, 2);

    let old = m.admin("Kabel", "WYP").0;
    assert_ne!(m.admin("Kabel", "MAT").0, old);
    assert_eq!(m.status(old), ("rejected".into(), "superseded".into()));
    assert_eq!(m.category("Kabel").unwrap(), "MAT");

    let u1 = m.user("Bułka", "ZYW", "a@example.com");
    let u2 = m.user("Bułka", "INNE", "b@example.com");
    assert!(u1.1 == "pending" && u2.1 == "pending");
    m.admin("Bułka", "ZYW");
    assert_eq!(m.status(u1.0), ("verified".into(), "agrees".into()));
    assert_eq!(m.status(u2.0), ("rejected".into(), "conflict".into()));
}

#[test]
fn user_rules() {
    let m = mem();
    assert_eq!(verdict(m.user("Śrubki", "MAT", JAN)), "pending unknown");
    assert!(m.category("Śrubki").is_none());
    let a = m.user("Śruba", "MAT", JAN).0;
    assert_eq!(m.user("śruba B", "MAT", JAN).0, a);
    assert_ne!(m.user("Śruba", "MAT", "inny@example.com").0, a);

    m.admin("Mleko 2% 1L", "ZYW");
    assert_eq!(verdict(m.user("mleko 2% 1l C", "ZYW", JAN)), "verified agrees");
    assert_eq!(verdict(m.user("Mleko 2% 1L", "WYP", JAN)), "pending conflict");
    assert_eq!(m.category("Mleko 2% 1L").unwrap(), "ZYW");
    m.admin("Chleb zytni krojony", "ZYW");
    assert_eq!(verdict(m.user("Chleb zytni krojonx", "ZYW", JAN)), "verified agrees");
    assert_eq!(verdict(m.user("Chleb zytni krojony x", "WYP", "o@example.com")), "pending conflict");
}

#[test]
fn user_embedding_verifies_only_with_vectors() {
    // fuzzy poniżej 92, wektory bliskie
    let (admin, user) = ("kratka zeszyt a5 60 kartek twarda oprawa niebieski", "zeszyt kratka a5 80 kartek twarda oprawa niebieska w komplecie z okładką");
    let fixed: EmbedFn = Box::new(|texts| Some(texts.iter().map(|_| vec![1.0, 0.0]).collect()));
    let with = open(Some(fixed), "t");
    with.admin(admin, "MAT");
    assert_eq!(with.user(user, "MAT", JAN).1, "verified");
    let without = mem();
    without.admin(admin, "MAT");
    assert_eq!(without.user(user, "MAT", JAN).1, "pending");
}

#[test]
fn lookup() {
    let m = mem();
    let id = m.admin("Chleb żytni A", "ZYW").0;
    let hit = m.lookup("CHLEB ZYTNI").unwrap().unwrap();
    assert_eq!((hit.category.as_str(), hit.confidence, hit.method, hit.label_id), ("ZYW", 1.0, "exact", id));
    assert_eq!(hit.matched_name, "Chleb żytni A");
    m.user("Kleje", "MAT", JAN);
    assert!(m.category("Kleje").is_none() && m.category("Wiertarka udarowa").is_none() && m.category("").is_none());
    m.admin("Chleb zytni krojony", "ZYW");
    let hit = m.lookup("Chleb zytni krojonx").unwrap().unwrap();
    assert!(hit.method == "fuzzy" && (0.9..1.0).contains(&hit.confidence));
    m.admin("Kabel", "WYP");
    let many = m.lookup_many(&["Kabel", "Nieznane cos", "Chleb zytni"]).unwrap();
    let categories: Vec<_> = many.into_iter().map(|r| r.map(|m| m.category)).collect();
    assert_eq!(categories, [Some("WYP".into()), None, Some("ZYW".into())]);
    m.admin("Kabel", "INNE"); // cache unieważniany przy zapisie
    assert_eq!(m.category("Kabel").unwrap(), "INNE");
}

#[test]
fn lookup_conflicts_and_user_factor() {
    // wpisy wstawione wprost, przed pierwszym odczytem
    let m = mem();
    m.raw_insert("Masło ekstra 200g", "ZYW");
    m.raw_insert("Kabel", "WYP");
    m.raw_insert("Kabel", "MAT");
    assert!(m.category("Kabel").is_none());
    let hit = m.lookup("Masło ekstra 200gx").unwrap().unwrap();
    assert!(hit.method == "fuzzy" && hit.confidence <= USER_FACTOR);
    m.admin("Kabel", "WYP");
    assert_eq!(m.category("Kabel").unwrap(), "WYP");
}

#[test]
fn neighbors() {
    let m = mem();
    assert!(m.neighbors_many(&["cokolwiek"], 8).unwrap()[0].is_empty());
    m.admin("Mleko 2% 1L", "ZYW");
    m.admin("Mleko 3,2% 1L", "ZYW");
    m.admin("Wiertło 6mm", "WYP");
    m.user("Mleko sojowe", "ZYW", "u@example.com");
    let near = m.neighbors_many(&["Mleko 2% 1l"], 2).unwrap().remove(0);
    assert_eq!(near.len(), 2);
    assert_eq!(near[0], ("Mleko 2% 1L".into(), "ZYW".into()));
    assert!(m.neighbors_many(&["Mleko"], 10).unwrap()[0].iter().all(|(n, _)| n != "Mleko sojowe"));

    let e = open(Some(trigrams()), "fake");
    e.admin("Zeszyt kratka A5", "MAT");
    e.admin("Opona zimowa 205/55", "TRANS");
    assert_eq!(e.neighbors_many(&["Zeszyt w kratkę A4"], 2).unwrap()[0][0].0, "Zeszyt kratka A5");
}

#[test]
fn pending_resolve() {
    let m = mem();
    m.admin("Mleko 2% 1L", "ZYW");
    let id = m.user("Mleko 2% 1l", "WYP", JAN).0;
    let p = m.pending(100, 0).unwrap();
    assert_eq!((p.len(), p[0]["id"].as_i64().unwrap()), (1, id));
    assert_eq!(p[0]["admin_hint"]["category"], "ZYW");
    assert_eq!(p[0]["admin_hint"]["score"], 1.0);
    assert_eq!((p[0]["reason"].as_str().unwrap(), p[0]["user"].as_str().unwrap()), ("conflict", JAN));
    assert_eq!(m.resolve(id, ADMIN, Some("WYP")).unwrap()["status"], "verified");
    assert!(m.pending(100, 0).unwrap().is_empty());
    let (confirmed, by): (i64, String) = m
        .db()
        .query_row("SELECT admin_confirmed, resolved_by FROM labels WHERE id = ?1", [id], |r| Ok((r.get(0)?, r.get(1)?)))
        .unwrap();
    assert_eq!((confirmed, by.as_str()), (1, ADMIN));
    assert_eq!(m.category("Mleko 2% 1L").unwrap(), "WYP");

    let id = m.user("Dziwne", "INNE", JAN).0;
    assert!(m.resolve(id, ADMIN, Some("NOPE")).is_err() && m.resolve(999, ADMIN, Some("ZYW")).is_err());
    assert_eq!(m.resolve(id, ADMIN, None).unwrap()["status"], "rejected");
    assert!(m.category("Dziwne").is_none());

    let id = m.user("Pasta BHP", "CZY", JAN).0;
    m.resolve(id, ADMIN, Some("CZY")).unwrap();
    assert_eq!(verdict(m.user("Pasta BHP", "CZY", "inny@example.com")), "verified agrees");
    assert_eq!(m.user("Pasta BHP", "WYP", "inny2@example.com").1, "pending");

    for i in 0..5 {
        m.user(&format!("Rzecz{i}xyzqw"), "INNE", JAN);
    }
    let all = m.pending(100, 0).unwrap();
    assert_eq!(m.pending(2, 1).unwrap(), all[1..3]);
}

#[test]
fn forget_user_and_stats() {
    let m = mem();
    m.admin("Mleko", "ZYW");
    let v = m.user("Mleko", "ZYW", JAN).0;
    let p = m.user("Kabel", "WYP", JAN).0;
    let o = m.user("Kabel", "WYP", "ola@example.com").0;
    let s = m.stats().unwrap();
    assert_eq!((s["total"].as_i64(), s["verified"].as_i64(), s["pending"].as_i64()), (Some(4), Some(2), Some(2)));
    m.forget_user("Jan@Example.com").unwrap();
    let db = m.db();
    let user = |id: i64| db.query_row("SELECT user FROM labels WHERE id = ?1", [id], |r| r.get::<_, String>(0)).ok();
    assert_eq!((user(p), user(v), user(o)), (None, Some(DELETED_USER.into()), Some("ola@example.com".into())));
    assert_eq!(m.category("Mleko").unwrap(), "ZYW");
}

#[test]
fn embeddings_failures_are_ignored() {
    for embed in [Box::new(|_: &[String]| None) as EmbedFn, Box::new(|_: &[String]| Some(vec![]))] {
        let m = open(Some(embed), "x");
        assert_eq!(m.admin("Mleko", "ZYW").1, "verified");
        assert_eq!(m.stats().unwrap()["with_embedding"], 0);
        assert_eq!(m.neighbors_many(&["Mleko"], 8).unwrap()[0][0].0, "Mleko");
    }
}

#[test]
fn add_many_one_embed_call() {
    let calls = Arc::new(Mutex::new(Vec::new()));
    let seen = calls.clone();
    let m = open(
        Some(Box::new(move |t: &[String]| {
            seen.lock().unwrap().push(t.len());
            Some(t.iter().map(|_| vec![1.0, 0.5]).collect())
        })),
        "t",
    );
    let entry = |n: &str| (n.to_string(), "WYP".to_string());
    let res = m.add_many(&[entry("Pilarka"), entry("Pilarka spalinowa"), entry("Pilarka")], ADMIN, true).unwrap();
    assert_eq!(*calls.lock().unwrap(), [3]);
    assert_eq!(res[2]["id"], res[0]["id"]);
    assert_eq!(m.stats().unwrap()["with_embedding"], 2);
    let blob: Vec<u8> = m.db().query_row("SELECT embedding FROM labels LIMIT 1", [], |r| r.get(0)).unwrap();
    assert_eq!(blob.len(), 8);
    calls.lock().unwrap().clear();
    m.neighbors_many(&["mleko", "", "chleb", "ser"], 3).unwrap();
    assert_eq!(*calls.lock().unwrap(), [3]);
}

#[test]
fn concurrent_adds() {
    let m = Arc::new(mem());
    std::thread::scope(|scope| {
        for n in 0..8 {
            let m = &m;
            scope.spawn(move || {
                for i in 0..20 {
                    m.add(&format!("Produkt {i}"), "INNE", &format!("u{n}@example.com"), n == 0).unwrap();
                    m.lookup(&format!("Produkt {i}")).unwrap();
                }
            });
        }
        for _ in 0..10 {
            scope.spawn(|| m.add("Śruba", "MAT", JAN, false).unwrap());
        }
    });
    let dup: i64 = m
        .db()
        .query_row(
            "SELECT COUNT(*) FROM (SELECT 1 FROM labels WHERE status != 'rejected' GROUP BY user, norm, category HAVING COUNT(*) > 1)",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(dup, 0);
    let count: i64 = m.db().query_row("SELECT count FROM labels WHERE name = 'Śruba'", [], |r| r.get(0)).unwrap();
    assert_eq!(count, 10);
    assert_eq!(m.category("Produkt 3").unwrap(), "INNE");
}

#[test]
fn ignore_pseudo_category() {
    let m = mem();
    assert_eq!(m.admin("PTU A 23%", "POMIN").1, "verified");
    let hit = m.lookup("ptu a 23%").unwrap().unwrap();
    assert_eq!((hit.category.as_str(), hit.method, hit.confidence), ("POMIN", "exact", 1.0));
    assert_eq!(m.user("PTU A 23%", "POMIN", JAN).1, "verified");
    assert_eq!(m.user("PTU A 23%", "MAT", "ola@example.com").1, "pending");
    assert_eq!(m.user("Nieznany wiersz", "POMIN", JAN).1, "pending");
    m.admin("sprzedaz opodatkowana a", "POMIN");
    assert_eq!(m.category("sprzedaz opodatkowana b").unwrap(), "POMIN");
}

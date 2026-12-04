//! Miary podobieństwa jak w rapidfuzz (0..100) i `difflib.SequenceMatcher.ratio` (0..1).

use std::collections::{BTreeSet, HashMap};

/// Bitowy LCS (Hyyrö) z wzorcem przygotowanym raz.
struct Pattern {
    masks: HashMap<char, Vec<u64>>,
    len: usize,
}

impl Pattern {
    fn new(a: &[char]) -> Self {
        let blocks = a.len().div_ceil(64);
        let mut masks: HashMap<char, Vec<u64>> = HashMap::new();
        for (i, &c) in a.iter().enumerate() {
            masks.entry(c).or_insert_with(|| vec![0; blocks])[i / 64] |= 1 << (i % 64);
        }
        Pattern { masks, len: a.len() }
    }

    /// `2 * LCS / (|a| + |b|)` w procentach.
    fn ratio(&self, b: &[char]) -> f64 {
        let total = self.len + b.len();
        if total == 0 {
            return 100.0;
        }
        let mut s = vec![u64::MAX; self.len.div_ceil(64)];
        for c in b {
            let Some(m) = self.masks.get(c) else { continue };
            let mut carry = false;
            for (word, &mask) in s.iter_mut().zip(m) {
                let u = *word & mask;
                let (sum, c1) = word.overflowing_add(u);
                let (sum, c2) = sum.overflowing_add(carry as u64);
                carry = c1 || c2;
                *word = sum | (*word & !u);
            }
        }
        let lcs: u32 = s.iter().map(|w| w.count_zeros()).sum();
        200.0 * lcs as f64 / total as f64
    }
}

fn chars(s: &str) -> Vec<char> {
    s.chars().collect()
}

pub fn ratio(a: &str, b: &str) -> f64 {
    Pattern::new(&chars(a)).ratio(&chars(b))
}

fn partial_one_way(short: &[char], long: &[char]) -> f64 {
    let (m, n) = (short.len(), long.len());
    let pattern = Pattern::new(short);
    let prefixes = (1..m).map(|i| &long[..i]);
    let windows = (0..=n - m).map(|i| &long[i..i + m]);
    let suffixes = (n - m + 1..n).map(|i| &long[i..]);
    prefixes.chain(windows).chain(suffixes).fold(0.0, |best, w| best.max(pattern.ratio(w)))
}

/// Najlepsze dopasowanie krótszego napisu do fragmentu dłuższego.
pub fn partial_ratio(a: &str, b: &str) -> f64 {
    let (mut a, mut b) = (chars(a), chars(b));
    if a.len() > b.len() {
        std::mem::swap(&mut a, &mut b);
    }
    if a.is_empty() {
        return if b.is_empty() { 100.0 } else { 0.0 };
    }
    let score = partial_one_way(&a, &b);
    if a.len() == b.len() { score.max(partial_one_way(&b, &a)) } else { score }
}

fn join<'a>(tokens: impl IntoIterator<Item = &'a &'a str>) -> String {
    tokens.into_iter().copied().collect::<Vec<_>>().join(" ")
}

pub fn token_set_ratio(a: &str, b: &str) -> f64 {
    let ta: BTreeSet<&str> = a.split_whitespace().collect();
    let tb: BTreeSet<&str> = b.split_whitespace().collect();
    if ta.is_empty() || tb.is_empty() {
        return 0.0;
    }
    let sect = join(ta.intersection(&tb));
    let ab = join(ta.difference(&tb));
    let ba = join(tb.difference(&ta));
    if !sect.is_empty() && (ab.is_empty() || ba.is_empty()) {
        return 100.0;
    }
    let with = |rest: &str| if sect.is_empty() { rest.to_string() } else { format!("{sect} {rest}") };
    let (sab, sba) = (with(&ab), with(&ba));
    let result = ratio(&sab, &sba);
    if sect.is_empty() { result } else { result.max(ratio(&sect, &sab)).max(ratio(&sect, &sba)) }
}

pub fn partial_token_sort_ratio(a: &str, b: &str) -> f64 {
    let sorted = |s: &str| {
        let mut t: Vec<&str> = s.split_whitespace().collect();
        t.sort_unstable();
        t.join(" ")
    };
    partial_ratio(&sorted(a), &sorted(b))
}

fn matching(a: &[char], b: &[char]) -> usize {
    // Najdłuższy wspólny spójny blok (pierwszy w `a`, potem w `b`), dalej rekurencyjnie obie strony.
    let (mut best, mut at, mut bt) = (0, 0, 0);
    let mut prev = vec![0usize; b.len() + 1];
    for i in 0..a.len() {
        let mut cur = vec![0usize; b.len() + 1];
        for j in 0..b.len() {
            if a[i] == b[j] {
                cur[j + 1] = prev[j] + 1;
                if cur[j + 1] > best {
                    best = cur[j + 1];
                    at = i + 1 - best;
                    bt = j + 1 - best;
                }
            }
        }
        prev = cur;
    }
    if best == 0 {
        return 0;
    }
    best + matching(&a[..at], &b[..bt]) + matching(&a[at + best..], &b[bt + best..])
}

/// `difflib.SequenceMatcher(None, a, b).ratio()` dla krótkich słów.
pub fn sequence_ratio(a: &str, b: &str) -> f64 {
    let (a, b) = (chars(a), chars(b));
    let total = a.len() + b.len();
    if total == 0 { 1.0 } else { 2.0 * matching(&a, &b) as f64 / total as f64 }
}

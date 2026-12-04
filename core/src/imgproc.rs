//! Tych kilka operacji z OpenCV, których potrzebuje „skaner” (te same konwencje brzegów i próbkowania).

#[derive(Clone)]
pub struct Img<T> {
    pub w: usize,
    pub h: usize,
    pub d: Vec<T>,
}

impl<T: Copy + Default> Img<T> {
    pub fn new(w: usize, h: usize) -> Self {
        Img { w, h, d: vec![T::default(); w * h] }
    }

    pub fn map<U>(&self, f: impl Fn(T) -> U) -> Img<U> {
        Img { w: self.w, h: self.h, d: self.d.iter().map(|&v| f(v)).collect() }
    }
}

#[derive(Clone, Copy, PartialEq)]
pub enum Interp {
    Nearest,
    Linear,
    Cubic,
    Area,
}

/// Dla każdego piksela wyniku: lista (indeks źródła, waga) wzdłuż jednej osi.
fn weights(src: usize, dst: usize, mode: Interp) -> Vec<Vec<(usize, f32)>> {
    let scale = src as f64 / dst as f64;
    let clamp = |i: i64| i.clamp(0, src as i64 - 1) as usize;
    (0..dst)
        .map(|i| {
            let centre = (i as f64 + 0.5) * scale - 0.5;
            let base = centre.floor();
            let t = (centre - base) as f32;
            let base = base as i64;
            match mode {
                Interp::Nearest => vec![(clamp((i as f64 * scale) as i64), 1.0)],
                Interp::Linear => vec![(clamp(base), 1.0 - t), (clamp(base + 1), t)],
                Interp::Cubic => {
                    let a = -0.75f32;
                    let k = |x: f32| {
                        let x = x.abs();
                        if x <= 1.0 {
                            ((a + 2.0) * x - (a + 3.0)) * x * x + 1.0
                        } else {
                            ((a * x - 5.0 * a) * x + 8.0 * a) * x - 4.0 * a
                        }
                    };
                    (-1..=2).map(|o| (clamp(base + o), k(o as f32 - t))).collect()
                }
                Interp::Area if scale <= 1.0 => vec![(clamp(base), 1.0 - t), (clamp(base + 1), t)],
                Interp::Area => {
                    let (from, to) = (i as f64 * scale, (i as f64 + 1.0) * scale);
                    (from.floor() as usize..(to.ceil() as usize).min(src))
                        .map(|j| (j, ((to.min(j as f64 + 1.0) - from.max(j as f64)) / scale) as f32))
                        .collect()
                }
            }
        })
        .collect()
}

pub fn resize(src: &Img<f32>, w: usize, h: usize, mode: Interp) -> Img<f32> {
    let wx = weights(src.w, w, mode);
    let wy = weights(src.h, h, mode);
    let mut tmp = Img::<f32>::new(w, src.h);
    for (row, out) in src.d.chunks_exact(src.w).zip(tmp.d.chunks_exact_mut(w)) {
        for (o, ws) in out.iter_mut().zip(&wx) {
            *o = ws.iter().map(|&(i, k)| row[i] * k).sum();
        }
    }
    let mut res = Img::<f32>::new(w, h);
    for (out, ws) in res.d.chunks_exact_mut(w).zip(&wy) {
        for &(i, k) in ws {
            for (o, &v) in out.iter_mut().zip(&tmp.d[i * w..(i + 1) * w]) {
                *o += v * k;
            }
        }
    }
    res
}

pub fn resize_u8(src: &Img<u8>, w: usize, h: usize, mode: Interp) -> Img<u8> {
    resize(&src.map(f32::from), w, h, mode).map(|v| v.round().clamp(0.0, 255.0) as u8)
}

/// Półszerokości wierszy eliptycznego elementu strukturalnego o promieniu `r`.
pub fn ellipse(r: usize) -> Vec<usize> {
    (0..=2 * r)
        .map(|i| {
            let dy = i as f64 - r as f64;
            (r as f64 * (1.0 - dy * dy / (r * r) as f64).max(0.0).sqrt()).round_ties_even() as usize
        })
        .collect()
}

pub fn square(r: usize) -> Vec<usize> {
    vec![r; 2 * r + 1]
}

/// Erozja (`pick` = min) albo dylatacja (max); piksele spoza obrazu są pomijane.
pub fn morph<T: Copy + Default>(src: &Img<T>, half: &[usize], pick: impl Fn(T, T) -> T) -> Img<T> {
    let (w, h, r) = (src.w, src.h, half.len() / 2);
    let mut rows = src.clone(); // min/max w poziomym oknie ±k
    let mut out = src.clone();
    let mut started = vec![false; h];
    let widest = half.iter().copied().max().unwrap_or(0);
    for k in 0..=widest {
        if k > 0 {
            for y in 0..h {
                let s = &src.d[y * w..(y + 1) * w];
                let t = &mut rows.d[y * w..(y + 1) * w];
                for x in k..w {
                    t[x] = pick(t[x], s[x - k]);
                }
                for x in 0..w.saturating_sub(k) {
                    t[x] = pick(t[x], s[x + k]);
                }
            }
        }
        for (i, _) in half.iter().enumerate().filter(|&(_, &hw)| hw == k) {
            for (y, first) in started.iter_mut().enumerate() {
                let Some(sy) = (y + i).checked_sub(r).filter(|&sy| sy < h) else { continue };
                let from = &rows.d[sy * w..(sy + 1) * w];
                let to = &mut out.d[y * w..(y + 1) * w];
                if *first {
                    for (t, &f) in to.iter_mut().zip(from) {
                        *t = pick(*t, f);
                    }
                } else {
                    to.copy_from_slice(from);
                    *first = true;
                }
            }
        }
    }
    out
}

pub fn dilate_mask(m: &Img<bool>, half: &[usize]) -> Img<bool> {
    morph(m, half, |a, b| a | b)
}

pub fn erode_mask(m: &Img<bool>, half: &[usize]) -> Img<bool> {
    morph(m, half, |a, b| a & b)
}

/// Mediana w oknie `k`×`k` (histogram przesuwny, brzeg powielany).
pub fn median(src: &Img<u8>, k: usize) -> Img<u8> {
    let (w, h, r) = (src.w, src.h, (k / 2) as isize);
    let half = (k * k / 2) as u32;
    let mut out = Img::<u8>::new(w, h);
    let at = |x: isize, y: isize| {
        src.d[y.clamp(0, h as isize - 1) as usize * w + x.clamp(0, w as isize - 1) as usize] as usize
    };
    for y in 0..h as isize {
        let mut hist = [0u32; 256];
        for dy in -r..=r {
            for dx in -r..=r {
                hist[at(dx, y + dy)] += 1;
            }
        }
        // med = bieżąca mediana, below = liczba pikseli < med
        let (mut med, mut below) = (0usize, 0u32);
        for x in 0..w as isize {
            if x > 0 {
                for dy in -r..=r {
                    let old = at(x - r - 1, y + dy);
                    let new = at(x + r, y + dy);
                    hist[old] -= 1;
                    hist[new] += 1;
                    below -= u32::from(old < med);
                    below += u32::from(new < med);
                }
            }
            while below > half {
                med -= 1;
                below -= hist[med];
            }
            while below + hist[med] <= half {
                below += hist[med];
                med += 1;
            }
            out.d[y as usize * w + x as usize] = med as u8;
        }
    }
    out
}

/// Odbicie indeksu: `edge` = true → „fedcba|abc” (BORDER_REFLECT), false → REFLECT_101.
fn reflect(mut i: isize, n: usize, edge: bool) -> usize {
    let n = n as isize;
    if n == 1 {
        return 0;
    }
    let e = isize::from(edge);
    while i < 0 || i >= n {
        i = if i < 0 { -i - e } else { 2 * n - 2 + e - i };
    }
    i as usize
}

fn separable(src: &Img<f32>, kernel: &[f32], edge: bool) -> Img<f32> {
    let (w, h, r) = (src.w, src.h, (kernel.len() / 2) as isize);
    let mut tmp = Img::<f32>::new(w, h);
    let mut line = vec![0.0f32; w + kernel.len() - 1];
    for y in 0..h {
        for (i, v) in line.iter_mut().enumerate() {
            *v = src.d[y * w + reflect(i as isize - r, w, edge)];
        }
        for x in 0..w {
            tmp.d[y * w + x] = line[x..x + kernel.len()].iter().zip(kernel).map(|(a, b)| a * b).sum();
        }
    }
    let mut out = Img::<f32>::new(w, h);
    for y in 0..h {
        for (i, &k) in kernel.iter().enumerate() {
            let sy = reflect(y as isize + i as isize - r, h, edge);
            for x in 0..w {
                out.d[y * w + x] += tmp.d[sy * w + x] * k;
            }
        }
    }
    out
}

pub fn gaussian(src: &Img<f32>, sigma: f64) -> Img<f32> {
    let n = (sigma * 8.0 + 1.0).round_ties_even() as usize | 1;
    let c = (n / 2) as f64;
    let k: Vec<f64> = (0..n).map(|i| (-(i as f64 - c).powi(2) / (2.0 * sigma * sigma)).exp()).collect();
    let total: f64 = k.iter().sum();
    separable(src, &k.iter().map(|v| (v / total) as f32).collect::<Vec<_>>(), false)
}

/// Średnia w oknie (2r+1)×(2r+1), BORDER_REFLECT.
pub fn box_mean(src: &Img<f32>, r: usize) -> Img<f32> {
    let (w, h) = (src.w, src.h);
    let r = r as isize;
    let size = (2 * r + 1) as f64;
    let mut tmp = vec![0.0f64; w * h];
    for y in 0..h {
        let at = |x: isize| f64::from(src.d[y * w + reflect(x, w, true)]);
        let mut sum: f64 = (-r..=r).map(at).sum();
        for x in 0..w {
            tmp[y * w + x] = sum;
            sum += at(x as isize + r + 1) - at(x as isize - r);
        }
    }
    let mut out = Img::<f32>::new(w, h);
    let mut sums = vec![0.0f64; w];
    for dy in -r..=r {
        let y = reflect(dy, h, true);
        for x in 0..w {
            sums[x] += tmp[y * w + x];
        }
    }
    for y in 0..h {
        let (add, sub) = (reflect(y as isize + r + 1, h, true), reflect(y as isize - r, h, true));
        for x in 0..w {
            out.d[y * w + x] = (sums[x] / (size * size)) as f32;
            sums[x] += tmp[add * w + x] - tmp[sub * w + x];
        }
    }
    out
}

#[derive(Clone, Copy, Default)]
pub struct Component {
    pub x: usize,
    pub y: usize,
    pub w: usize,
    pub h: usize,
    pub area: usize,
}

/// Spójne składowe (8-sąsiedztwo): etykiety (0 = tło) i statystyki (indeks 0 pusty).
pub fn components(mask: &Img<bool>) -> (Vec<u32>, Vec<Component>) {
    let (w, h) = (mask.w, mask.h);
    let mut labels = vec![0u32; w * h];
    let mut stats = vec![Component::default()];
    let mut stack = Vec::new();
    for start in 0..w * h {
        if !mask.d[start] || labels[start] != 0 {
            continue;
        }
        let label = stats.len() as u32;
        let (mut x0, mut y0, mut x1, mut y1, mut area) = (w, h, 0, 0, 0);
        labels[start] = label;
        stack.push(start);
        while let Some(p) = stack.pop() {
            let (x, y) = (p % w, p / w);
            (x0, y0, x1, y1) = (x0.min(x), y0.min(y), x1.max(x), y1.max(y));
            area += 1;
            for ny in y.saturating_sub(1)..=(y + 1).min(h - 1) {
                for nx in x.saturating_sub(1)..=(x + 1).min(w - 1) {
                    let q = ny * w + nx;
                    if mask.d[q] && labels[q] == 0 {
                        labels[q] = label;
                        stack.push(q);
                    }
                }
            }
        }
        stats.push(Component { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1, area });
    }
    (labels, stats)
}

/// Jak `np.median` (dla parzystej liczby średnia dwóch środkowych).
pub fn median_f32(mut v: Vec<f32>) -> f32 {
    if v.is_empty() {
        return 0.0;
    }
    let (len, mid) = (v.len(), v.len() / 2);
    let (lower, &mut m, _) = v.select_nth_unstable_by(mid, f32::total_cmp);
    if len % 2 == 1 {
        return m;
    }
    (m + lower.iter().copied().fold(f32::MIN, f32::max)) / 2.0
}

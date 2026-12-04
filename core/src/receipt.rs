//! Zdjęcie paragonu → „skan”: prostowanie perspektywy, wyrównanie oświetlenia, binaryzacja
//! i układ zdjęć na stronie A4 (300 DPI). Port `receipt.py` bez OpenCV.

use std::io::Cursor;

use image::{DynamicImage, ImageDecoder, ImageFormat, ImageReader};
use serde::Serialize;

use crate::imgproc::*;
use crate::{Error, err};

pub const MAX_PHOTOS: usize = 10;
pub const MAX_PHOTO_BYTES: usize = 25 * 1024 * 1024;
pub const MAX_PHOTO_PIXELS: u64 = 60_000_000;
pub const MAX_WARP_SIDE: usize = 4000;
pub const MIN_WARP_SIDE: usize = 40;
pub const MAX_SCALE: f64 = 20.0;

pub const DPI: f64 = 300.0;
pub const PAGE_PX: (i64, i64) = (2480, 3508);
pub const MARGIN_PX: i64 = 118; // 10 mm
pub const GAP_PX: i64 = 59; // 5 mm

const PX_PER_MM: f64 = DPI / 25.4;
const BG_WORK_SIDE: usize = 800;
const BG_KERNEL: usize = 31;
const HOLE_RATIO: f32 = 0.4;
const TABLE_RATIO: f32 = 0.25;
const TABLE_SIDE: f64 = 0.25;
const TABLE_OPEN: usize = 9;
const MIN_INK_GAP: f32 = 0.07;
const MAX_INK_GAP: f32 = 0.20;
const NOISE_SIGMAS: f32 = 4.0;
const WINDOW_MM: f64 = 3.0;
const LOCAL_OFFSET: f32 = 0.04;
const STRONG: f32 = 2.0;
const STRONG_GAP: f32 = 1.6;
const LETTER_MM2: f64 = 0.1;
const NEAR_MM: f64 = 0.6;
const STROKE_MM: f64 = 0.5;
const STROKE_FRAC: f32 = 0.62;
const SOLID: f32 = 0.45;
const SPECK_AREA_MM2: f64 = 0.06;
const EDGE_BLOB: f64 = 0.15;
const EDGE_BAND: f64 = 0.10;

pub type Point = [f64; 2];
pub type Gray = Img<u8>;

// --- narożniki ----------------------------------------------------------------------
/// 4 punkty w kolejności: lewy górny, prawy górny, prawy dolny, lewy dolny.
pub fn order_corners(points: &[Point]) -> Result<[Point; 4], Error> {
    if points.len() != 4 || points.iter().flatten().any(|v| !v.is_finite()) {
        return err("Zaznacz dokładnie 4 narożniki paragonu.");
    }
    let mut pts: [Point; 4] = [points[0], points[1], points[2], points[3]];
    let cx = pts.iter().map(|p| p[0]).sum::<f64>() / 4.0;
    let cy = pts.iter().map(|p| p[1]).sum::<f64>() / 4.0;
    pts.sort_by(|a, b| (a[1] - cy).atan2(a[0] - cx).total_cmp(&(b[1] - cy).atan2(b[0] - cx)));
    let start = (0..4)
        .min_by(|&a, &b| (pts[a][0] + pts[a][1]).total_cmp(&(pts[b][0] + pts[b][1])))
        .unwrap_or(0);
    pts.rotate_left(start);

    let edge = |i: usize| [pts[(i + 1) % 4][0] - pts[i % 4][0], pts[(i + 1) % 4][1] - pts[i % 4][1]];
    let range = |k: usize| {
        pts.iter().map(|p| p[k]).fold(f64::MIN, f64::max) - pts.iter().map(|p| p[k]).fold(f64::MAX, f64::min)
    };
    let scale = range(0).max(range(1)).max(1e-12);
    for i in 0..4 {
        let (a, b) = (edge(i), edge(i + 1));
        if a[0] * b[1] - a[1] * b[0] <= 1e-6 * scale * scale {
            return err("Narożniki paragonu muszą tworzyć czworokąt wypukły (bez skrzyżowanych boków).");
        }
    }
    Ok(pts)
}

/// Wymiary wyprostowanego obrazu w pikselach źródła, z limitem dłuższego boku.
pub fn warp_size(c: &[Point; 4]) -> Result<(usize, usize), Error> {
    let [tl, tr, br, bl] = *c;
    let len = |a: Point, b: Point| (a[0] - b[0]).hypot(a[1] - b[1]);
    let width = len(tr, tl).max(len(br, bl));
    let height = len(bl, tl).max(len(br, tr));
    let shrink = (MAX_WARP_SIDE as f64 / width.max(height).max(1.0)).min(1.0);
    let w = (width * shrink).round_ties_even() as usize;
    let h = (height * shrink).round_ties_even() as usize;
    if w.min(h) < MIN_WARP_SIDE {
        return err("Zaznaczony fragment zdjęcia jest za mały.");
    }
    Ok((w, h))
}

// --- dekodowanie --------------------------------------------------------------------
/// JPEG/PNG/WebP → odcienie szarości, obrócone wg EXIF.
pub fn load_gray(data: &[u8]) -> Result<Gray, Error> {
    load_gray_limited(data, MAX_PHOTO_PIXELS)
}

fn load_gray_limited(data: &[u8], max_pixels: u64) -> Result<Gray, Error> {
    const UNKNOWN: &str = "Nie rozpoznano zdjęcia paragonu (obsługiwane: JPEG, PNG, WebP).";
    if data.len() > MAX_PHOTO_BYTES {
        return err("Zdjęcie paragonu jest za duże (limit 25 MB).");
    }
    match image::guess_format(data) {
        Ok(ImageFormat::Jpeg | ImageFormat::Png | ImageFormat::WebP) => {}
        _ => return err(UNKNOWN),
    }
    let broken = |e: image::ImageError| Error(format!("Nie udało się odczytać zdjęcia paragonu: {e}"));
    let reader = ImageReader::new(Cursor::new(data))
        .with_guessed_format()
        .map_err(|_| Error(UNKNOWN.into()))?;
    let mut decoder = reader.into_decoder().map_err(broken)?;
    let (w, h) = decoder.dimensions();
    if u64::from(w) * u64::from(h) > max_pixels {
        return err("Zdjęcie paragonu ma za dużą rozdzielczość (limit 60 Mpx).");
    }
    let orientation = decoder.orientation().map_err(broken)?;
    let mut img = DynamicImage::from_decoder(decoder).map_err(broken)?;
    img.apply_orientation(orientation);
    Ok(to_gray(img))
}

fn to_gray(img: DynamicImage) -> Gray {
    let (w, h) = (img.width() as usize, img.height() as usize);
    // ITU-R 601, jak Pillow convert("L")
    let luma = |r: u8, g: u8, b: u8| {
        ((u32::from(r) * 19595 + u32::from(g) * 38470 + u32::from(b) * 7471 + 0x8000) >> 16) as u8
    };
    let d = match img {
        DynamicImage::ImageLuma8(i) => i.into_raw(),
        DynamicImage::ImageLuma16(i) => i.into_raw().into_iter().map(|v| (v / 257) as u8).collect(),
        DynamicImage::ImageRgb8(i) => i.pixels().map(|p| luma(p[0], p[1], p[2])).collect(),
        other => other
            .into_rgba8()
            .pixels()
            .map(|p| {
                // przezroczystość na białe tło
                let a = u32::from(p[3]);
                let over = |c: u8| ((u32::from(c) * a + 255 * (255 - a) + 127) / 255) as u8;
                luma(over(p[0]), over(p[1]), over(p[2]))
            })
            .collect(),
    };
    Img { w, h, d }
}

/// Układ 8×8 (eliminacja Gaussa z wyborem elementu głównego).
fn solve(mut m: [[f64; 9]; 8]) -> [f64; 8] {
    for col in 0..8 {
        let pivot = (col..8).max_by(|&a, &b| m[a][col].abs().total_cmp(&m[b][col].abs())).unwrap_or(col);
        m.swap(col, pivot);
        for row in 0..8 {
            if row != col {
                let f = m[row][col] / m[col][col];
                for k in col..9 {
                    m[row][k] -= f * m[col][k];
                }
            }
        }
    }
    std::array::from_fn(|i| m[i][8] / m[i][i])
}

/// Wytnij i wyprostuj paragon. `corners` w zakresie 0..1 względem `gray`.
pub fn warp(gray: &Gray, corners: &[Point]) -> Result<Gray, Error> {
    if corners.len() != 4 || corners.iter().flatten().any(|&v| !(-0.01..=1.01).contains(&v)) {
        return err("Narożniki paragonu muszą leżeć w obrębie zdjęcia (wartości 0..1).");
    }
    let scaled: Vec<Point> = corners
        .iter()
        .map(|p| [p[0].clamp(0.0, 1.0) * gray.w as f64, p[1].clamp(0.0, 1.0) * gray.h as f64])
        .collect();
    let src = order_corners(&scaled)?;
    let (w, h) = warp_size(&src)?;
    let (fw, fh) = (w as f64, h as f64);
    // homografia: piksel wyniku → piksel źródła
    let dst = [[0.0, 0.0], [fw, 0.0], [fw, fh], [0.0, fh]];
    let mut m = [[0.0; 9]; 8];
    for i in 0..4 {
        let ([x, y], [u, v]) = (dst[i], src[i]);
        m[2 * i] = [x, y, 1.0, 0.0, 0.0, 0.0, -u * x, -u * y, u];
        m[2 * i + 1] = [0.0, 0.0, 0.0, x, y, 1.0, -v * x, -v * y, v];
    }
    let c = solve(m);
    let mut out = Gray::new(w, h);
    let (mx, my) = ((gray.w - 1) as f64, (gray.h - 1) as f64);
    for y in 0..h {
        for x in 0..w {
            let (x_, y_) = (x as f64, y as f64);
            let z = c[6] * x_ + c[7] * y_ + 1.0;
            let u = ((c[0] * x_ + c[1] * y_ + c[2]) / z).clamp(0.0, mx);
            let v = ((c[3] * x_ + c[4] * y_ + c[5]) / z).clamp(0.0, my);
            let (u0, v0) = (u as usize, v as usize);
            let (u1, v1) = ((u0 + 1).min(gray.w - 1), (v0 + 1).min(gray.h - 1));
            let (tu, tv) = (u - u0 as f64, v - v0 as f64);
            let px = |x: usize, y: usize| f64::from(gray.d[y * gray.w + x]);
            let top = px(u0, v0) * (1.0 - tu) + px(u1, v0) * tu;
            let bottom = px(u0, v1) * (1.0 - tu) + px(u1, v1) * tu;
            out.d[y * w + x] = (top * (1.0 - tv) + bottom * tv).round() as u8;
        }
    }
    Ok(out)
}

// --- „skaner” -----------------------------------------------------------------------
/// Zdjęcie po wyrównaniu oświetlenia (pełna rozdzielczość) + mapy pomocnicze (małe).
pub struct Flat {
    norm: Gray,
    light: Img<f32>,
    solid: Img<bool>,
    table: Img<bool>,
}

impl Flat {
    /// Rozmiar naturalny (szer., wys.) w px przy 300 DPI.
    pub fn size(&self) -> (usize, usize) {
        (self.norm.w, self.norm.h)
    }
}

/// Jasność papieru: zamknięcie morfologiczne usuwa tekst, mediana wygładza.
fn paper_level(small: &Gray) -> Gray {
    let k = ellipse(BG_KERNEL / 2);
    median(&morph(&morph(small, &k, u8::max), &k, u8::min), BG_KERNEL)
}

fn touching_border(mask: &Img<bool>) -> Img<bool> {
    let (labels, stats) = components(mask);
    let keep: Vec<bool> = stats
        .iter()
        .enumerate()
        .map(|(i, s)| i > 0 && (s.x == 0 || s.y == 0 || s.x + s.w == mask.w || s.y + s.h == mask.h))
        .collect();
    Img { w: mask.w, h: mask.h, d: labels.iter().map(|&l| keep[l as usize]).collect() }
}

/// Ciemne obszary dotykające krawędzi kadru i ciągnące się wzdłuż niej (stół), poszerzone.
fn table(dark: &Img<bool>) -> Img<bool> {
    let (w, h) = (dark.w, dark.h);
    let k = ellipse(TABLE_OPEN / 2);
    let opened = dilate_mask(&erode_mask(dark, &k), &k);
    let (labels, stats) = components(&opened);
    let keep: Vec<bool> = stats
        .iter()
        .enumerate()
        .map(|(i, s)| {
            i > 0
                && (((s.y == 0 || s.y + s.h == h) && s.w as f64 >= TABLE_SIDE * w as f64)
                    || ((s.x == 0 || s.x + s.w == w) && s.h as f64 >= TABLE_SIDE * h as f64))
        })
        .collect();
    let mask = Img { w, h, d: labels.iter().map(|&l| keep[l as usize]).collect() };
    dilate_mask(&mask, &square(TABLE_OPEN / 2))
}

/// Wyrównaj oświetlenie: obraz dzielony przez oszacowaną jasność papieru.
pub fn flatten(gray: &Gray) -> Flat {
    let (w, h) = (gray.w, gray.h);
    let f = (BG_WORK_SIDE as f64 / w.min(h) as f64).min(1.0);
    let side = |n: usize| ((n as f64 * f).round_ties_even() as usize).max(1);
    let small = resize_u8(gray, side(w), side(h), Interp::Area);
    let mut bg = paper_level(&small);
    let (sw, sh) = (small.w, small.h);
    let coarse = paper_level(&resize_u8(&small, (sw / 4).max(1), (sh / 4).max(1), Interp::Area));
    let coarse = resize_u8(&coarse, sw, sh, Interp::Linear);
    let mut sorted = bg.d.clone();
    sorted.sort_unstable();
    let p95 = f32::from(sorted[((sorted.len() - 1) as f64 * 0.95).round() as usize]);
    let limit = TABLE_RATIO * p95.max(1.0);
    let table = table(&small.map(|v| f32::from(v) < limit));
    let hole = Img {
        w: sw,
        h: sh,
        d: bg.d.iter().zip(&coarse.d).map(|(&b, &c)| f32::from(b) < HOLE_RATIO * f32::from(c)).collect(),
    };
    // Plama dotykająca krawędzi kadru to raczej ciemny brzeg/róg niż logo.
    let mut solid = dilate_mask(&hole, &square(2));
    let border = touching_border(&solid);
    for i in 0..solid.d.len() {
        solid.d[i] &= !border.d[i] && !table.d[i];
        if solid.d[i] {
            bg.d[i] = coarse.d[i];
        }
    }
    let bg = gaussian(&bg.map(f32::from), 1.0).map(|v| v.max(8.0));
    let full = resize(&bg, w, h, Interp::Linear);
    let norm = Img {
        w,
        h,
        d: gray.d.iter().zip(&full.d).map(|(&g, &b)| (f32::from(g) * 255.0 / b).clamp(0.0, 255.0) as u8).collect(),
    };
    Flat { norm, light: bg.map(|v| v / 255.0), solid, table }
}

fn upscale(mask: &Img<bool>, w: usize, h: usize) -> Vec<bool> {
    let float = mask.map(|v| f32::from(u8::from(v)));
    resize(&float, w, h, Interp::Nearest).d.iter().map(|&v| v > 0.5).collect()
}

/// Obraz po [`flatten`] → maska (true = tusz) w rozmiarze `size` (domyślnie naturalnym).
pub fn binarize(flat: &Flat, size: Option<(usize, usize)>) -> Img<bool> {
    let px = PX_PER_MM;
    let natural = flat.size();
    let (w, h) = size.unwrap_or(natural);
    let mut norm = flat.norm.map(f32::from);
    if (w, h) != natural {
        // Powiększanie: gładka interpolacja PRZED progiem, żeby krawędzie nie były schodkowe.
        let grow = w > natural.0 || h > natural.1;
        norm = resize(&norm, w, h, if grow { Interp::Cubic } else { Interp::Area })
            .map(|v| v.round().clamp(0.0, 255.0));
    }
    let light = resize(&flat.light, w, h, Interp::Linear).d;
    let n = gaussian(&norm.map(|v| v / 255.0), 0.07 * px);
    drop(norm);
    let paper = median_f32(n.d.clone());
    let above: Vec<f32> =
        n.d.iter().zip(&light).filter(|(v, _)| **v >= paper).map(|(v, l)| (v - paper) * l).collect();
    let noise = 1.4826 * median_f32(above);
    let radius = |mm: f64| (mm * px).round_ties_even() as usize;
    let mean = box_mean(&n, radius(WINDOW_MM / 2.0).max(2));
    let core = morph(&n, &ellipse(radius(STROKE_MM).max(2)), f32::min);
    let solid_up = upscale(&flat.solid, w, h);
    let len = w * h;
    let mut weak = Img::<bool>::new(w, h);
    let (mut contrast, mut clear) = (vec![false; len], vec![false; len]);
    for i in 0..len {
        let (v, m, c) = (n.d[i], mean.d[i], core.d[i]);
        let gap = (NOISE_SIGMAS * noise / light[i]).clamp(MIN_INK_GAP, MAX_INK_GAP);
        let stroke = v < c + STROKE_FRAC * ((m + LOCAL_OFFSET).min(paper) - c);
        let solid = v < SOLID * paper && solid_up[i];
        weak.d[i] = (v < m - LOCAL_OFFSET && v < paper - gap && stroke) || solid;
        contrast[i] = (weak.d[i] && v < m - STRONG * LOCAL_OFFSET) || solid;
        clear[i] = contrast[i] && (v < paper - STRONG_GAP * gap || solid);
    }
    drop((n, mean, core, light, solid_up));
    // histereza na poziomie plam
    let (labels, stats) = components(&weak);
    let count = stats.len();
    let (mut has_clear, mut has_contrast) = (vec![false; count], vec![false; count]);
    for i in 0..len {
        let l = labels[i] as usize;
        has_clear[l] |= clear[i];
        has_contrast[l] |= contrast[i];
    }
    let letter = LETTER_MM2 * px * px;
    let mut keep: Vec<bool> =
        (0..count).map(|l| has_clear[l] || (has_contrast[l] && stats[l].area as f64 >= letter)).collect();
    // słabe plamy tuż obok zachowanego tekstu (przecinki, kropki) też zostają
    let kept = Img { w, h, d: labels.iter().map(|&l| l > 0 && keep[l as usize]).collect() };
    let near = dilate_mask(&kept, &ellipse(radius(NEAR_MM).max(1)));
    for i in 0..len {
        if near.d[i] {
            keep[labels[i] as usize] = true;
        }
    }
    keep[0] = false;
    let table = upscale(&flat.table, w, h);
    let ink = Img { w, h, d: labels.iter().zip(&table).map(|(&l, &t)| keep[l as usize] && !t).collect() };
    despeckle(&ink)
}

/// Usuń drobne kropki i ciemne pasy przy krawędzi (brzeg kartki, stół).
fn despeckle(ink: &Img<bool>) -> Img<bool> {
    let (w, h) = (ink.w as f64, ink.h as f64);
    let px = PX_PER_MM;
    let (labels, stats) = components(ink);
    let min_area = (SPECK_AREA_MM2 * px * px).round_ties_even().max(2.0);
    let keep: Vec<bool> = stats
        .iter()
        .enumerate()
        .map(|(i, s)| {
            let (x, y, bw, bh) = (s.x as f64, s.y as f64, s.w as f64, s.h as f64);
            if i == 0 || (s.area as f64) < min_area {
                return false;
            }
            let at_x = x == 0.0 || x + bw == w;
            let at_y = y == 0.0 || y + bh == h;
            let big = bw > EDGE_BLOB * w || bh > EDGE_BLOB * h;
            let thin = bw.min(bh);
            let sliver = bw.max(bh) >= 6.0 * thin && thin <= px;
            let hug = 0.4 * px;
            let line = 1.5 * px;
            let edge_blob = (at_x || at_y) && (big || sliver);
            let hugging = (at_y && bh <= hug && bw >= 2.0 * bh) || (at_x && bw <= hug && bh >= 2.0 * bw);
            let vertical = bw <= line && bh >= 0.1 * h && (x + bw <= EDGE_BAND * w || x >= (1.0 - EDGE_BAND) * w);
            let horizontal = bh <= line && bw >= 0.1 * w && (y + bh <= EDGE_BAND * h || y >= (1.0 - EDGE_BAND) * h);
            !(edge_blob || hugging || vertical || horizontal)
        })
        .collect();
    Img { w: ink.w, h: ink.h, d: labels.iter().map(|&l| keep[l as usize]).collect() }
}

/// Zdjęcie → wyprostowany paragon po wyrównaniu oświetlenia.
pub fn prepare(data: &[u8], corners: &[Point]) -> Result<Flat, Error> {
    Ok(flatten(&warp(&load_gray(data)?, corners)?))
}

// --- strona A4 ----------------------------------------------------------------------
/// `None` → `None`, inaczej liczba skończona 0 < s ≤ [`MAX_SCALE`].
pub fn validate_scale(value: Option<f64>) -> Result<Option<f64>, Error> {
    match value {
        Some(s) if !(s > 0.0 && s <= MAX_SCALE) => {
            err(format!("Skala zdjęcia paragonu musi być liczbą z przedziału (0, {MAX_SCALE}]."))
        }
        v => Ok(v),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct Rect {
    pub x: i64,
    pub y: i64,
    pub w: i64,
    pub h: i64,
}

/// Wspólny współczynnik dopasowania i prostokąty zdjęć na stronie. Ten sam wzór co w przeglądarce.
///
/// `sizes` = rozmiary naturalne, `scales[i]` = krotność naturalnego rozmiaru (brak/None = 1).
pub fn layout(sizes: &[(f64, f64)], scales: &[Option<f64>]) -> (f64, Vec<Rect>) {
    let count = sizes.len() as i64;
    let avail_w = (PAGE_PX.0 - 2 * MARGIN_PX - GAP_PX * (count - 1)) as f64;
    let avail_h = (PAGE_PX.1 - 2 * MARGIN_PX) as f64;
    let want: Vec<(f64, f64)> = sizes
        .iter()
        .enumerate()
        .map(|(i, &(w, h))| {
            let s = scales.get(i).copied().flatten().unwrap_or(1.0);
            (w * s, h * s)
        })
        .collect();
    let sum_w: f64 = want.iter().map(|p| p.0).sum();
    let max_h = want.iter().map(|p| p.1).fold(0.0, f64::max);
    let fit = (avail_w / sum_w).min(avail_h / max_h).min(1.0);
    let scaled: Vec<(i64, i64)> = want
        .iter()
        .map(|&(w, h)| (((w * fit).floor() as i64).max(1), ((h * fit).floor() as i64).max(1)))
        .collect();
    let total: i64 = scaled.iter().map(|p| p.0).sum();
    let mut x = (PAGE_PX.0 - total - GAP_PX * (count - 1)).div_euclid(2);
    let boxes = scaled
        .into_iter()
        .map(|(w, h)| {
            let r = Rect { x, y: MARGIN_PX, w, h };
            x += w + GAP_PX;
            r
        })
        .collect();
    (fit, boxes)
}

/// [`layout`] z walidacją wejścia.
pub fn layout_receipts(sizes: &[(f64, f64)], scales: &[Option<f64>]) -> Result<Vec<Rect>, Error> {
    if sizes.is_empty() {
        return err("Brak zdjęć paragonu.");
    }
    if sizes.len() > MAX_PHOTOS {
        return err(format!("Za dużo zdjęć paragonu (maks. {MAX_PHOTOS})."));
    }
    if sizes.iter().any(|&(w, h)| !(w >= 1.0 && h >= 1.0 && w.is_finite() && h.is_finite())) {
        return err("Niepoprawny rozmiar zdjęcia paragonu.");
    }
    for &s in scales {
        validate_scale(s)?;
    }
    Ok(layout(sizes, scales).1)
}

pub struct Processed {
    /// PNG w skali szarości, tylko czerń i biel.
    pub png: Vec<u8>,
    pub width: u32,
    pub height: u32,
    pub natural_width: u32,
    pub natural_height: u32,
}

/// Jedno zdjęcie → zbinaryzowany PNG w rozmiarze `naturalny × scale` (None = 1),
/// ograniczonym do obszaru strony między marginesami.
pub fn process_receipt(data: &[u8], corners: &[Point], scale: Option<f64>) -> Result<Processed, Error> {
    let scale = validate_scale(scale)?.unwrap_or(1.0);
    let flat = prepare(data, corners)?;
    let (nw, nh) = flat.size();
    // powiększenie nie może przekroczyć strony; rozmiaru naturalnego nie zmniejszamy
    let room = ((PAGE_PX.0 - 2 * MARGIN_PX) as f64 / nw as f64).min((PAGE_PX.1 - 2 * MARGIN_PX) as f64 / nh as f64);
    let scale = scale.min(room.max(1.0));
    let size = |n: usize| ((n as f64 * scale).floor() as usize).max(1);
    let ink = binarize(&flat, Some((size(nw), size(nh))));
    let gray: Vec<u8> = ink.d.iter().map(|&b| if b { 0 } else { 255 }).collect();
    let buf = image::GrayImage::from_raw(ink.w as u32, ink.h as u32, gray)
        .ok_or_else(|| Error("Nie udało się przygotować skanu paragonu.".into()))?;
    let mut png = Cursor::new(Vec::new());
    buf.write_to(&mut png, ImageFormat::Png)
        .map_err(|_| Error("Nie udało się przygotować skanu paragonu.".into()))?;
    Ok(Processed {
        png: png.into_inner(),
        width: ink.w as u32,
        height: ink.h as u32,
        natural_width: nw as u32,
        natural_height: nh as u32,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pixel_limit() {
        let mut png = Cursor::new(Vec::new());
        image::GrayImage::new(40, 40).write_to(&mut png, ImageFormat::Png).unwrap();
        let e = load_gray_limited(&png.into_inner(), 1000).err().unwrap();
        assert!(e.0.contains("rozdzielczość"));
    }
}

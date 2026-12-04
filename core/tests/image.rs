//! Przypadki z legacy/tests/test_receipt.py (obróbka i układ). Zamiast czcionki: „litery” z kresek.

use std::io::Cursor;

use image::{GrayImage, ImageFormat, Luma, RgbImage};
use opis_core::receipt::*;

const FULL: [Point; 4] = [[0.0, 0.0], [1.0, 0.0], [1.0, 1.0], [0.0, 1.0]];
const CORNERS: [Point; 4] = [[0.1, 0.1], [0.9, 0.12], [0.88, 0.92], [0.12, 0.9]];

/// Deterministyczny szum ~N(0, sigma).
struct Noise(u64);

impl Noise {
    fn next(&mut self, sigma: f32) -> f32 {
        let mut sum = 0.0;
        for _ in 0..12 {
            self.0 ^= self.0 << 13;
            self.0 ^= self.0 >> 7;
            self.0 ^= self.0 << 17;
            sum += (self.0 % 10_000) as f32 / 10_000.0;
        }
        (sum - 6.0) * sigma
    }
}

/// Wiersz 20 „liter” (E) o wysokości 22 px i kresce 3 px.
fn text_line(img: &mut [u8], w: usize, x0: usize, y0: usize, ink: u8) {
    for letter in 0..20 {
        let x = x0 + letter * 20;
        for dy in 0..22 {
            for dx in 0..12 {
                if dx < 3 || dy < 3 || (10..13).contains(&dy) || dy >= 19 {
                    img[(y0 + dy) * w + x + dx] = ink;
                }
            }
        }
    }
}

fn gray(w: usize, h: usize, d: Vec<u8>) -> Gray {
    let mut g = Gray::new(w, h);
    g.d = d;
    g
}

fn share(ink: &[bool], pick: impl Fn(usize) -> bool) -> f64 {
    let chosen: Vec<bool> = ink.iter().enumerate().filter(|(i, _)| pick(*i)).map(|(_, &v)| v).collect();
    chosen.iter().filter(|&&v| v).count() as f64 / chosen.len() as f64
}

/// Czy w promieniu 4 px jest tekst.
fn near_text(text: &[bool], w: usize) -> Vec<bool> {
    let h = text.len() / w;
    let mut out = vec![false; text.len()];
    for (i, _) in text.iter().enumerate().filter(|(_, t)| **t) {
        let (x, y) = (i % w, i / w);
        for ny in y.saturating_sub(4)..=(y + 4).min(h - 1) {
            for nx in x.saturating_sub(4)..=(x + 4).min(w - 1) {
                out[ny * w + nx] = true;
            }
        }
    }
    out
}

/// Kartka z tekstem na ciemnym tle, z gradientem światła.
fn photo(w: u32, h: u32, format: ImageFormat) -> Vec<u8> {
    let (uw, uh) = (w as usize, h as usize);
    let mut d = vec![60u8; uw * uh];
    for y in uh / 8..uh * 9 / 10 {
        d[y * uw + uw / 8..y * uw + uw * 7 / 8].fill(240);
    }
    for i in 0..12 {
        text_line(&mut d, uw, uw / 6, uh / 5 + i * uh / 20, 30);
    }
    for (i, v) in d.iter_mut().enumerate() {
        *v = (f32::from(*v) * (1.0 - 0.5 * (i / uw) as f32 / h as f32)) as u8;
    }
    let img = RgbImage::from_fn(w, h, |x, y| {
        let v = d[y as usize * uw + x as usize];
        image::Rgb([v, v, v])
    });
    let mut out = Cursor::new(Vec::new());
    img.write_to(&mut out, format).unwrap();
    out.into_inner()
}

#[test]
fn corners_any_order() {
    let pts = [[10.0, 12.0], [110.0, 8.0], [115.0, 210.0], [5.0, 200.0]];
    for order in [[0, 1, 2, 3], [2, 0, 3, 1], [3, 2, 1, 0], [1, 3, 0, 2]] {
        assert_eq!(order_corners(&order.map(|i| pts[i])).unwrap(), pts);
    }
}

#[test]
fn corners_degenerate() {
    let cases: [&[Point]; 5] = [
        &[[0.0, 0.0], [1.0, 0.0], [1.0, 1.0]],
        &[[0.0, 0.0], [1.0, 0.0], [2.0, 0.0], [3.0, 0.0]],
        &[[0.0, 0.0], [1.0, 0.0], [1.0, 0.0], [0.0, 1.0]],
        &[[0.0, 0.0], [10.0, 0.0], [10.0, 10.0], [2.0, 2.0]],
        &[[0.0, 0.0], [f64::NAN, 0.0], [1.0, 1.0], [0.0, 1.0]],
    ];
    for c in cases {
        assert!(order_corners(c).is_err(), "{c:?}");
    }
}

#[test]
fn warp_limits() {
    let c = order_corners(&[[0.0, 0.0], [300.0, 10.0], [310.0, 1010.0], [0.0, 1000.0]]).unwrap();
    assert_eq!(warp_size(&c).unwrap(), (310, 1000));
    let big = order_corners(&[[0.0, 0.0], [2000.0, 0.0], [2000.0, 10000.0], [0.0, 10000.0]]).unwrap();
    assert_eq!(warp_size(&big).unwrap(), (800, MAX_WARP_SIDE));
    let tiny = order_corners(&[[0.0, 0.0], [10.0, 0.0], [10.0, 10.0], [0.0, 10.0]]).unwrap();
    assert!(warp_size(&tiny).is_err());
    let g = gray(100, 100, vec![200; 10_000]);
    assert!(warp(&g, &[[0.0, 0.0], [1.5, 0.0], [1.0, 1.0], [0.0, 1.0]]).is_err());
    // pełny kadr = ten sam obraz
    let ramp = gray(100, 100, (0..10_000).map(|i| (i % 251) as u8).collect());
    assert_eq!(warp(&ramp, &FULL).unwrap().d, ramp.d);
}

#[test]
fn decoding() {
    // EXIF orientation=6 w JPEG: zapisane poziomo, wyświetlane pionowo
    let jpeg = photo(800, 600, ImageFormat::Jpeg);
    let exif = b"Exif\0\0II*\0\x08\0\0\0\x01\0\x12\x01\x03\0\x01\0\0\0\x06\0\0\0\0\0\0\0";
    let mut data = jpeg[..2].to_vec();
    data.extend([0xFF, 0xE1, 0, exif.len() as u8 + 2]);
    data.extend(exif);
    data.extend(&jpeg[2..]);
    let g = load_gray(&data).unwrap();
    assert_eq!((g.w, g.h), (600, 800));

    let g8 = GrayImage::from_fn(50, 50, |x, y| Luma([(x * 3 + y) as u8]));
    let g16 = image::ImageBuffer::<Luma<u16>, Vec<u16>>::from_fn(50, 50, |x, y| Luma([(x * 3 + y) as u16 * 257]));
    let mut out = Cursor::new(Vec::new());
    g16.write_to(&mut out, ImageFormat::Png).unwrap();
    assert_eq!(load_gray(&out.into_inner()).unwrap().d, g8.into_raw());

    for bad in [&b"to nie jest zdjecie"[..], b"GIF89a\x0a\0\x0a\0\0\0\0;"] {
        assert!(load_gray(bad).err().unwrap().0.contains("Nie rozpoznano"));
    }
}

#[test]
fn shaded_background_is_white() {
    let (w, h) = (600, 900);
    let mut d = vec![235u8; w * h];
    for i in 0..15 {
        text_line(&mut d, w, 30, 40 + i * 55, if i % 2 == 1 { 40 } else { 150 });
    }
    let text: Vec<bool> = d.iter().map(|&v| v < 200).collect();
    let mut noise = Noise(1);
    for (i, v) in d.iter_mut().enumerate() {
        let shade = (1.0 - 0.65 * (i % w) as f32 / w as f32) * (1.0 - 0.3 * (i / w) as f32 / h as f32);
        *v = (f32::from(*v) * shade + noise.next(3.0)).clamp(0.0, 255.0) as u8;
    }
    let ink = binarize(&flatten(&gray(w, h, d)), None).d;
    let near = near_text(&text, w);
    assert!(share(&ink, |i| !near[i]) < 0.001);
    assert!(share(&ink, |i| text[i]) > 0.7);
    assert!(share(&ink, |i| text[i] && i % w >= w / 2) > 0.7);
}

#[test]
fn dark_area_is_not_a_blob_and_logo_stays_solid() {
    let (w, h) = (800, 1200);
    let mut noise = Noise(2);
    let d = (0..w * h)
        .map(|i| {
            let inside = (100..700).contains(&(i % w)) && (400..800).contains(&(i / w));
            ((if inside { 120.0 } else { 230.0 }) + noise.next(3.0)).clamp(0.0, 255.0) as u8
        })
        .collect();
    let ink = binarize(&flatten(&gray(w, h, d)), None).d;
    assert!(share(&ink, |i| (120..680).contains(&(i % w)) && (420..780).contains(&(i / w))) < 0.01);

    let logo = |i: usize, a: usize, b: usize| (a..b).contains(&(i % w)) && (a..b).contains(&(i / w));
    let d = (0..w * h).map(|i| if logo(i, 300, 420) { 20 } else { 235 }).collect();
    let ink = binarize(&flatten(&gray(w, h, d)), None).d;
    assert!(share(&ink, |i| logo(i, 305, 415)) > 0.95);
}

#[test]
fn layout_rules() {
    assert_eq!((PAGE_PX, MARGIN_PX, GAP_PX), ((2480, 3508), 118, 59));
    let (fit, b) = layout(&[(800.0, 2000.0)], &[]);
    assert_eq!(fit, 1.0);
    assert_eq!(b[0], Rect { x: (2480 - 800) / 2, y: 118, w: 800, h: 2000 });

    let (fit, b) = layout(&[(1500.0, 4000.0), (1500.0, 3000.0), (1000.0, 1000.0)], &[]);
    assert!(fit < 1.0);
    assert!(b.iter().all(|r| r.y == 118 && r.y + r.h <= 3508 - 118));
    assert!(b[0].x >= 118 && b[2].x + b[2].w <= 2480 - 118);
    assert_eq!(b[1].x - (b[0].x + b[0].w), 59);
    assert!((b[0].x - (2480 - (b[2].x + b[2].w))).abs() <= 1);

    let (fit, b) = layout(&[(1000.0, 2000.0), (600.0, 1500.0)], &[Some(0.5), None]);
    assert_eq!(fit, 1.0);
    assert_eq!((b[0].w, b[0].h, b[1].w, b[1].h), (500, 1000, 600, 1500));
    assert_eq!(b[0].x, (2480 - (500 + 600 + 59)) / 2);

    let (fit, b) = layout(&[(2000.0, 3000.0); 2], &[Some(0.9), Some(0.6)]);
    assert!((fit - (2480.0 - 236.0 - 59.0) / 3000.0).abs() < 1e-12);
    assert!(b[1].x + b[1].w <= 2480 - 118);
    let (fit, _) = layout(&[(500.0, 8000.0)], &[Some(0.5)]);
    assert!((fit - 3272.0 / 4000.0).abs() < 1e-12);
    let (fit, b) = layout(&[(600.0, 800.0)], &[Some(2.0)]);
    assert_eq!((fit, b[0].w, b[0].h), (1.0, 1200, 1600));
    let (fit, b) = layout(&[(500.0, 2000.0)], &[Some(3.0)]);
    assert!((fit - 3272.0 / 6000.0).abs() < 1e-12 && b[0].y + b[0].h <= 3508 - 118);
}

#[test]
fn scales_and_counts() {
    for s in [0.0, -0.5, MAX_SCALE + 0.01, 1000.0, f64::NAN, f64::INFINITY] {
        assert!(validate_scale(Some(s)).unwrap_err().0.contains("Skala"));
    }
    for s in [None, Some(1.0), Some(0.25), Some(1e-6), Some(MAX_SCALE)] {
        assert_eq!(validate_scale(s).unwrap(), s);
    }
    assert!(layout_receipts(&[], &[]).is_err());
    assert!(layout_receipts(&[(10.0, 10.0); 11], &[]).is_err());
}

#[test]
fn process_photo() {
    for format in [ImageFormat::Jpeg, ImageFormat::Png, ImageFormat::WebP] {
        let data = photo(600, 800, format);
        let p = process_receipt(&data, &CORNERS, None).unwrap();
        let expected = warp_size(&order_corners(&CORNERS.map(|c| [c[0] * 600.0, c[1] * 800.0])).unwrap()).unwrap();
        assert_eq!((p.width as usize, p.height as usize), expected);
        let img = image::load_from_memory(&p.png).unwrap().into_luma8();
        assert_eq!(img.dimensions(), (p.width, p.height));
        let raw = img.into_raw();
        assert!(raw.iter().all(|&v| v == 0 || v == 255));
        let white = raw.iter().filter(|&&v| v == 255).count() as f64 / raw.len() as f64;
        assert!(white > 0.8 && white < 1.0, "{white}");
        let big = process_receipt(&data, &CORNERS, Some(1.5)).unwrap();
        assert_eq!(big.width, (f64::from(p.width) * 1.5).floor() as u32);
        assert_eq!(big.natural_width, p.width);
    }
}

/// Regresja „za dużo czerni”: twardy cień, pas stołu w kadrze, co trzecia linia wyblakła.
#[test]
fn shadowed_photo_with_table() {
    let (w, h) = (1000, 1600);
    let mut d = vec![235u8; w * h];
    for i in 0..24 {
        text_line(&mut d, w, 90, 80 + i * 58, if i % 3 == 0 { 150 } else { 35 });
    }
    let text: Vec<bool> = d.iter().map(|&v| v < 200).collect();
    let paper = |i: usize| i % w >= 40 && i / w >= 30;
    let mut noise = Noise(3);
    for (i, v) in d.iter_mut().enumerate() {
        let (x, y) = ((i % w) as f32, (i / w) as f32);
        // cień z miękką krawędzią poniżej łamanej (0,700)-(650,450)-(1000,900)
        let edge = if x < 650.0 { 700.0 - x * 250.0 / 650.0 } else { 450.0 + (x - 650.0) * 450.0 / 350.0 };
        let shadow = ((y - edge) / 16.0 + 0.5).clamp(0.0, 1.0);
        let mut value = f32::from(*v) * (1.0 - 0.55 * shadow) * (1.0 - 0.2 * x / w as f32);
        if !paper(i) {
            value = 45.0 + noise.next(6.0);
        }
        *v = (value + noise.next(4.0)).clamp(0.0, 255.0) as u8;
    }
    let ink = binarize(&flatten(&gray(w, h, d)), None).d;
    let near = near_text(&text, w);
    assert!(share(&ink, |i| !near[i] && paper(i)) < 0.002);
    assert!(share(&ink, |i| !paper(i)) < 0.02);
    assert!(share(&ink, |_| true) < 0.08);
    assert!(share(&ink, |i| text[i]) > 0.8);
    let faded = |i: usize| text[i] && (i / w).checked_sub(80).is_some_and(|y| (y / 58) % 3 == 0 && y % 58 < 40);
    assert!(share(&ink, faded) > 0.6);
}

#[test]
fn enlarged_binarization_is_not_blocky() {
    let flat = prepare(&photo(600, 800, ImageFormat::Png), &CORNERS).unwrap();
    let (w, h) = flat.size();
    let small = binarize(&flat, None);
    let big = binarize(&flat, Some((2 * w, 2 * h)));
    assert!(big.w == 2 * w && big.h == 2 * h && big.d.iter().any(|&v| v));
    assert!((0..big.d.len()).any(|i| big.d[i] != small.d[(i / big.w / 2) * w + (i % big.w) / 2]));
}

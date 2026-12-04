//! Wiązania JS (feature `wasm`). Błędy są rzucane jako `Error` z polskim komunikatem.

use serde::Serialize;
use serde::de::DeserializeOwned;
use wasm_bindgen::prelude::*;

use crate::{Buyer, Source};

fn error(msg: &str) -> JsValue {
    js_sys::Error::new(msg).into()
}

/// Obiekty JS (nie `Map`), `None` → `null`.
fn to_js<T: Serialize>(v: &T) -> Result<JsValue, JsValue> {
    v.serialize(&serde_wasm_bindgen::Serializer::json_compatible()).map_err(|e| error(&e.to_string()))
}

fn from_js<T: DeserializeOwned>(v: JsValue, msg: &str) -> Result<T, JsValue> {
    serde_wasm_bindgen::from_value(v).map_err(|_| error(msg))
}

#[wasm_bindgen]
pub fn process_receipt(bytes: &[u8], corners: JsValue, scale: Option<f64>) -> Result<JsValue, JsValue> {
    let corners: Vec<[f64; 2]> = from_js(corners, "Zaznacz dokładnie 4 narożniki paragonu.")?;
    let p = crate::process_receipt(bytes, &corners, scale).map_err(|e| error(&e.0))?;
    let out = js_sys::Object::new();
    let set = |k: &str, v: JsValue| js_sys::Reflect::set(&out, &k.into(), &v);
    set("png", js_sys::Uint8Array::from(p.png.as_slice()).into())?;
    set("width", p.width.into())?;
    set("height", p.height.into())?;
    set("natural_width", p.natural_width.into())?;
    set("natural_height", p.natural_height.into())?;
    Ok(out.into())
}

#[wasm_bindgen]
pub fn layout_receipts(sizes: JsValue, scales: JsValue) -> Result<JsValue, JsValue> {
    let sizes: Vec<(f64, f64)> = from_js(sizes, "Niepoprawny rozmiar zdjęcia paragonu.")?;
    let scales: Option<Vec<Option<f64>>> = from_js(scales, "Skala zdjęcia paragonu musi być liczbą.")?;
    let boxes = crate::layout_receipts(&sizes, &scales.unwrap_or_default()).map_err(|e| error(&e.0))?;
    to_js(&boxes)
}

#[wasm_bindgen]
pub fn parse_items(text: &str) -> Result<JsValue, JsValue> {
    to_js(&crate::parse_items(text))
}

#[wasm_bindgen]
pub fn find_receipt_number(text: &str) -> Result<JsValue, JsValue> {
    to_js(&crate::find_receipt_number(text))
}

/// Teksty kolejnych zdjęć (string[]) bez powtórzonych linii na zakładce.
#[wasm_bindgen]
pub fn merge_photos(texts: Vec<String>) -> Vec<String> {
    crate::merge_photos(&texts)
}

#[wasm_bindgen]
pub fn eval_amount(expr: &str) -> String {
    crate::eval_amount(expr)
}

#[wasm_bindgen]
pub fn to_amount(expr: &str) -> String {
    crate::to_amount(expr)
}

#[wasm_bindgen]
pub fn check_buyer(text: &str, buyer: JsValue, source: JsValue) -> Result<JsValue, JsValue> {
    let buyer: Buyer = from_js(buyer, "Niepełne dane nabywcy.")?;
    let source: Source = from_js(source, "Nieznane źródło dokumentu (receipt albo pdf).")?;
    to_js(&crate::check_buyer(text, &buyer, source))
}

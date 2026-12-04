# opis-core

Czysta logika (bez sieci i dysku), natywnie i wasm32. Port z `legacy/app/`.

## API Rust (dla serwera)

`opis-core = { path = "../core" }` (bez feature `wasm`).

```rust
// matheval
eval_amount(expr: &str) -> String          // safe_eval: "10+5" -> "15,00", nie-wyrażenie bez zmian
to_amount(expr: &str) -> String            // dodatkowo formatuje samą liczbę
to_float(expr: &str) -> Option<f64>

// pozycje; kwoty to grosze (i64)
parse_items(text: &str) -> Parsed
parse_items_kind(text: &str, kind: Kind) -> Parsed      // Kind::{Auto, Receipt, Invoice}
parse_amount(s: &str) -> Option<i64>                    // "1 234,50 zł" -> 123450
fmt_amount(cents: i64) -> String                        // 123450 -> "1234,50"
is_junk_line(name: &str) -> bool
struct Parsed { items: Vec<Item>, total: Option<i64>, consistent: bool }
struct Item { name: String, amount: i64, raw: String }
// serde: {"items":[{"name":..,"amount":"12,34"}],"total":"12,34"|null}  (bez raw i consistent)

// nabywca
check_buyer(text: &str, buyer: &Buyer, source: Source) -> BuyerCheck   // Source::{Receipt, Pdf}
struct Buyer { name, city, postal_code, street, nip: String }          // Deserialize; ignoruje "id"
struct BuyerCheck { status: &str, checks: Vec<{field, ok}>, message: String }  // Serialize
buyers::{normalize_nip, nip_valid, normalize_text, find_nips, label, unknown}

// numer paragonu
find_receipt_number(text: &str) -> ReceiptNumber { number: String, confidence: f64 }
merge_photos(texts: &[impl AsRef<str>]) -> Vec<String>

// obraz
process_receipt(bytes, corners: &[[f64;2]], scale: Option<f64>) -> Result<receipt::Processed, Error>
layout_receipts(sizes: &[(f64,f64)], scales: &[Option<f64>]) -> Result<Vec<Rect>, Error>
```

`check_buyer` nie dodaje pola `buyer` ani statusu `none` (wybór nabywcy należy do wywołującego).

## WASM

```sh
wasm-pack build core --target web --out-dir ../web/pkg -- --features wasm
```

`await init()` z `web/pkg/opis_core.js`, potem (błędy to wyjątki `Error` z polskim komunikatem):

- `process_receipt(bytes: Uint8Array, corners, scale?) -> {png, width, height, natural_width, natural_height}`.
  PNG ma rozmiar naturalny (300 DPI) razy `scale` (brak = 1; powiększenie ograniczone stroną).
  Dla ostrego skanu na stronie: najpierw `scale = 1`, potem `layout_receipts` z `natural_*`,
  a gdy prostokąt różni się od rozmiaru naturalnego, drugi raz ze `scale = box.w / natural_width`.
- `layout_receipts([[w,h]], [number|null]) -> [{x,y,w,h}]` (strona 2480 x 3508)
- `parse_items(text) -> {items:[{name,amount}], total}` (`total` może być `null`)
- `find_receipt_number(text) -> {number, confidence}`: tekst pierwszego zdjęcia (albo całość ze
  znacznikami `<!-- zdjęcie N -->`)
- `merge_photos(string[]) -> string[]`
- `eval_amount(expr) -> string`, `to_amount(expr) -> string`
- `check_buyer(text, buyer, "receipt"|"pdf") -> {status, checks:[{field,ok}], message}`

Obróbka zdjęcia trwa sekundy: wywołuj z Web Workera.

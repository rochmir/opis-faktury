# Przepisanie Generatora Opisu Faktury: Rust + Typst

`legacy/` to działająca wersja w Pythonie: **jedyne źródło prawdy o zachowaniu** (czytaj, nie zmieniaj).
Graf kodu: `legacy/graphify-out/`.

## Zasady
- Maksimum pracy na urządzeniu użytkownika.
- Najmniejsze rozwiązanie, które działa. Bez abstrakcji na zapas, mało zależności.
- Nie ma aplikacji mobilnej. HTTP Basic, tokeny urządzeń i endpointy przyjmujące zdjęcia lub zwracające PDF **odpadają**.
- Dane w `DATA_DIR` (users.json z Argon2id, secret_key, uzytkownicy/*, kategorie.sqlite, nabywcy.json, CSV) mają działać bez migracji.
- Pole „Dane jednostki” / „jednostka” w UI i na PDF nazywa się **Odbiorca**. Klucze JSON i pliki zostają (`unit`).
  Podpowiedź w polu: `Dla Harcerzy z X DH`.
- Z generowanej strony znika blok przykładów „(np. - Artykuły papiernicze… spożywcze…)”.
  Reszta strony wygląda jak w `legacy/assets/main.tex`, razem ze stopką i podpisami.
- Odbiorca na PDF wielkimi literami.
- Testy: przenieś odpowiednie przypadki z `legacy/tests`.
- Nie commituj i nie wykonuj operacji git. Nie dotykaj plików poza swoim katalogiem. Nie czytaj `~/projekty/opis-faktury/data` ani `.env`.
- Narzędzia: `~/.cargo/bin/cargo`, `~/.local/bin/typst`, docker. Bez sudo.

## Podział

| Katalog | Co | Zawartość |
|---|---|---|
| `core/` | crate `opis-core`, natywnie i wasm32 | obróbka zdjęć (receipt.py, bez OpenCV: `image`/`imageproc` lub własny kod), parser pozycji (items.py), matheval, numer paragonu i tekstowa część ocr.py, sprawdzanie nabywcy (buyers.py, część porównująca) |
| `server/` | crate `opis-server`, Axum | konta, sesje, captcha, limity, ustawienia, historia, statystyki, nabywcy, baza faktur i synchronizacja CSV, pamięć kategorii, Gemini (ai.py, categorize.py), zbiór danych, CLI użytkowników, serwowanie `web/` |
| `web/` | frontend (obecny HTML/JS), szablon Typst, OCR w przeglądarce | bez bundlera, zależności zwendorowane skryptem `web/vendor.sh` do `web/vendor/` (żadnych CDN w czasie działania) |

Workspace: główny `Cargo.toml` już istnieje (members: core, server). Zależności wpisuj w `Cargo.toml` swojego crate'a.

## Kontrakt: core → WASM (feature `wasm`, wasm-bindgen, wynik w `web/pkg/` przez `wasm-pack build core --target web --out-dir ../web/pkg -- --features wasm`)
Dane strukturalne jako obiekty JS (serde-wasm-bindgen). Nazwy pól jak w JSON-ach wersji pythonowej.
- `process_receipt(bytes, corners: [[x,y];4] w 0..1, scale: number) -> {png: Uint8Array, width, height}`: jedno zdjęcie po EXIF, wyprostowane i zbinaryzowane (rozmiar naturalny 300 DPI)
- `layout_receipts(sizes: [[w,h]], scales: [number|null]) -> [{x,y,w,h}]`: układ na A4 300 DPI, jak `receipt.layout()`
- `parse_items(text) -> {items:[{name,amount}], total}`
- `find_receipt_number(text) -> {number, confidence}`
- `eval_amount(expr) -> string`
- `check_buyer(text, buyer, source: "receipt"|"pdf") -> {status, checks:[{field,ok}], message}`

## Kontrakt: HTTP (server)
Te same ścieżki, metody i kształty JSON co w `legacy/app/main.py` dla tego, co zostaje. Ciasteczko sesji bez zmian.
Usunięte: `/api/generate`, `/api/generate-with-invoice`, `/api/receipt/*`, `/auth/token*`, HTTP Basic.
Zmienione / nowe (przeglądarka robi OCR, parsowanie i PDF, więc serwer dostaje tylko tekst i pozycje):
- `POST /api/ai/categorize`, JSON `{source:"receipt_ocr"|"pdf_text"|"text", text, items:[{name,amount}], items_total, pdf_base64?}`.
  Serwer: pamięć kategorii, potem Gemini (także `extract_items` i numer dokumentu jak dotąd). `pdf_base64` tylko dla skanu bez tekstu. Odpowiedź jak dotąd (bez `buyer_check`).
- `POST /api/ai/invoice-number`: jak dotąd (`text` albo `invoice`).
- `POST /api/documents`, JSON: dane formularza jak `DocumentIn` + `{has_attachment: bool, source_text: string, source: string}`.
  Robi to, co dawniej generowanie poza PDF-em: walidacja, historia, liczniki opisów, nauka pamięci kategorii, zbiór danych za zgodą. Odpowiedź `{ok:true, context:{...}}`, gdzie `context` to dane do szablonu po tej samej normalizacji co `service.py`.
- `POST /api/buyer/check`: usunięty (sprawdza przeglądarka przez `check_buyer`; dane nabywcy z `GET /api/buyers`, które zwraca pełne rekordy).
- Pliki statyczne: `web/` pod `/static/`, strony `/` i `/login` jak dotąd. `.wasm` z poprawnym Content-Type. CSP musi pozwalać na `'wasm-unsafe-eval'` i workery `blob:`.

## Kontrakt: PDF w przeglądarce
- Typst (typst.ts w WASM) z `web/template/main.typ`, dane przekazane jako JSON (nigdy przez sklejanie źródła z tekstem użytkownika).
- Kolejność w wyniku: paragon, faktura, opis. Łączenie: `pdf-lib`.
- OCR: `tesseract.js` z językami pol+eng serwowanymi lokalnie. Tekst z PDF i render skanów: `pdf.js`.
- Frontend woła `POST /api/documents` przy generowaniu.

## Raport
Na koniec: co zrobione, co pominięte, wynik testów (dosłownie), odstępstwa od kontraktu.

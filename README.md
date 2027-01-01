# VATra

Opisywanie faktur i paragonów oraz prowadzenie książek w ZiHeR dla jednostek harcerskich.

- **Opis faktury**: formularz → PDF z opisem. Faktura drukuje się w odcieniach szarości, a numer pozycji z ZiHeR jest czerwony w prawym górnym rogu pierwszej strony.
- **ZiHeR**: własne rozszerzenie przeglądarki, ZiHeR w tym samym wyglądzie co aplikacja, przycisk „Opisz FV” przy wydatku, powrót do książki po zapisie.
- **Wyciągi PKO (PDF lub ZIP z PDF-ami)**: porównanie z książką ZiHeR, propozycje „było / jest / dlaczego” zatwierdzane pojedynczo lub grupami.
- **AI**: wspólny klucz do podstawowych funkcji albo własne modele użytkownika (Gemini, OpenAI, Anthropic, Mistral, OpenRouter, AI/ML API, lokalny). Przy każdym modelu wybiera się, czym się zajmuje: fakturami, opisami, wyciągami albo utajnianiem danych.

## Uruchomienie

```sh
cp .env.example .env     # uzupełnij APP_URL, ADMIN_EMAIL, ADMIN_PASSWORD, KLUCZ_SZYFROWANIA
docker build -t vatra .
docker run -d --name vatra --env-file .env -e TZ=Europe/Warsaw -p 127.0.0.1:8000:8000 -v vatra-dane:/data vatra
```

Przed aplikacją postaw proxy z HTTPS. Wszystkie zmienne są opisane w [.env.example](.env.example). Dane są w `/data`; rób ich kopię, a `KLUCZ_SZYFROWANIA` trzymaj osobno.

Konta z linii poleceń: `docker exec -it vatra opis-server users --help`.

## Rozszerzenie

Zalogowany użytkownik pobiera je ze strony `/rozszerzenie`, razem z instrukcją instalacji. Serwer wpisuje do paczki adres z `APP_URL`, więc po jego zmianie trzeba pobrać rozszerzenie ponownie.

- Chrome i Edge: instalacja z rozpakowanego katalogu w trybie dewelopera. Od wersji 1.3.0 kolejne wersje wgrywa przycisk „Aktualizuj” na stronie `/rozszerzenie` (za pierwszym razem trzeba wskazać folder rozszerzenia).
- Firefox: do zamknięcia przeglądarki albo na stałe po podpisaniu paczki w Mozilli.
- Stary skrypt w Tampermonkey trzeba wyłączyć, inaczej przyciski pojawią się dwa razy.

## Agenci AI

Strona udostępnia narzędzia przez WebMCP, więc agent (np. Claude Code) może wypełnić formularz i wygenerować opis w Twojej zalogowanej karcie: [docs/agenci-ai.md](docs/agenci-ai.md).

## Co dzieje się z danymi

| Dane | Gdzie |
|---|---|
| Hasło i sesja ZiHeR | zostają w karcie ZiHeR; aplikacja ich nie widzi |
| Książka ZiHeR i wyciągi | tylko w przeglądarce, nie trafiają na serwer |
| Wyciąg wysyłany do AI | tylko po podglądzie i zgodzie, tylko do własnego modelu. Model w chmurze dostaje go przez serwer, który treści nie zapisuje; model lokalny wprost z przeglądarki |
| Faktura czytana przez AI | idzie do modelu od faktur albo na wspólny klucz. Przy modelu lokalnym nie trafia do chmury, ale tekst przechodzi przez serwer aplikacji, bo tam jest pamięć kategorii |
| Skan bez tekstu | Gemini dostaje PDF, inne modele obrazy stron (do 10); model musi czytać obrazy |
| Praca AI w toku | idzie w tle, więc limit czasu proxy (np. 100 s w Cloudflare) jej nie zrywa; wynik czeka w pamięci serwera do odebrania, nie na dysku. „Zatrzymaj” wstrzymuje kolejne zapytania, ale wysłanego już nie cofnie |
| Hasło do opisu | bez utajniania; idzie do modelu od opisów albo na wspólny klucz |
| Własne klucze API | na koncie, zaszyfrowane (AES-256-GCM). Każde konto ma własny klucz, do którego potrzebne są naraz hasło użytkownika i `KLUCZ_SZYFROWANIA`; same pliki serwera z `.env` nie wystarczą |

### Klucze API użytkowników

Po zalogowaniu hasłem otwarty klucz konta jest tylko w ciasteczku przeglądarki (HttpOnly). Serwer używa go w pamięci na czas zapytania do dostawcy.

- Własna zmiana hasła zachowuje klucze API. Po nadaniu hasła przez administratora trzeba je wpisać ponownie.
- Utrata albo zmiana `KLUCZ_SZYFROWANIA` też oznacza ponowne wpisanie. Po przywróceniu poprzedniej wartości stare klucze znów działają.
- Logowanie Google nie otwiera kluczy API, bo nie ma hasła.

### Utajnianie danych

Model dostaje dane utajnione, gdy ma włączoną tę opcję. Zawsze znikają numery kont, telefony, e-maile i kody pocztowe. Resztę wskazuje:

- **model lokalny**, jeśli wybrano go do utajniania: przed wysłaniem wyciągu albo faktury (także na wspólny klucz) wskazuje nazwiska i adresy. Model może coś przeoczyć, dlatego najpierw pokazuje się podgląd z listą nieznanych słów, które zostaną. Skan jest wtedy czytany przez OCR w przeglądarce i wychodzi tylko tekst. Gdy model lokalny zawiedzie, faktura nie jest wysyłana, a wyciąg przechodzi na wbudowaną listę;
- **wbudowana lista słów** w pozostałych przypadkach, tylko dla wyciągów: przechodzą znane słowa, reszta jest zastępowana.

Kto zgodził się na zbieranie danych (oraz każdy administrator), uczy pamięć kategorii nazwami pozycji zapisanego opisu. Serwer liczy dla nich embeddingi na wspólnym kluczu Google, także przy modelu lokalnym.

## Praca nad kodem

Potrzebne: Rust, `wasm-pack`, Node 24.

```sh
sh web/vendor.sh                                                            # biblioteki przeglądarki
wasm-pack build core --target web --out-dir ../web/pkg -- --features wasm   # logika w WASM
cargo test --workspace                                                      # serwer i logika
node --test web/testy/*.test.mjs                                            # moduły wyciągów i PDF
NODE_PATH=<katalog>/node_modules node extension/testy/uruchom.mjs           # rozszerzenie (wymaga playwright)
```

`core/` logika (Rust, także WASM) · `server/` serwer (axum) · `web/` strona bez bundlera · `extension/` rozszerzenie · `legacy/` dawna wersja w Pythonie, tylko do porównań.

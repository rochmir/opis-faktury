# Generator Opisu Faktury: wersja webowa (Docker)

Ta sama logika co w wersji desktopowej (folder nadrzędny), ale z interfejsem w przeglądarce, REST API i logowaniem. Ten folder jest samodzielny i nie korzysta z plików wersji desktopowej: `app/core/` to skopiowane i dostosowane moduły z `generator/`.

```
docker/
  app/core/         logika: LaTeX, kwoty, ustawienia, baza CSV (kopie z generator/)
  app/service.py    generowanie opisu (odpowiednik ui/app.py bez GUI)
  app/receipt.py    zdjęcia paragonu → strona A4 jak ze skanera (OpenCV)
  app/ocr.py        tekst paragonu ze zdjęć (Tesseract OCR pol+eng, numer paragonu)
  app/items.py      parser: tekst paragonu / faktury → pozycje + suma
  app/catmemory.py  pamięć kategorii pozycji (SQLite, embeddingiem do Gemini)
  app/categorize.py orkiestracja: OCR/parser → pozycje → kategorie
  app/users.py      lista kont: e-mail + hash hasła (Argon2id) + CLI
  app/auth.py       sesja w ciasteczku / token urządzenia (Bearer) / HTTP Basic, limit prób logowania
  app/ai.py         interfejs do Google Gemini (numer faktury, pozycje, embeddingi)
  app/main.py       FastAPI: strony + /api/*
  app/static/       frontend (HTML + JS, bez frameworka)
  app/static/items.js rozpoznane pozycje: lista, edycja, kategorie (UI)
  assets/           main.tex, icon.png
  data/             wolumen: ustawienia.json, pobrany_arkusz.csv, users.json, secret_key, kategorie.sqlite
```

## Uruchomienie na serwerze (HTTPS)

Wymagania: serwer z Dockerem, domena wskazująca na jego IP i otwarte porty 80 i 443.

```sh
cp .env.example .env         # uzupełnij DOMAIN, ADMIN_EMAIL, ADMIN_PASSWORD
docker compose up -d --build
```

Caddy sam pobiera certyfikat Let's Encrypt dla `DOMAIN`. Aplikacja nie ma portu opublikowanego na zewnątrz, więc cały ruch przechodzi przez HTTPS.

Po pierwszym starcie usuń `ADMIN_EMAIL` i `ADMIN_PASSWORD` z `.env`. Konto jest już zapisane w `data/users.json`, a samo hasło nie jest nigdzie przechowywane.

Żeby przenieść obecne ustawienia i słownik opisów, skopiuj `ustawienia.json` i `pobrany_arkusz.csv` z wersji desktopowej do `data/`.

## Konta, role i rejestracja

- Formularz rejestracji przyjmuje tylko adresy w domenie `ALLOWED_EMAIL_DOMAIN` (domyślnie `zhr.pl`). Administrator może dodać konto z dowolną domeną.
- **Rejestracja** („Załóż konto” na stronie logowania): e-mail, jednostka i zgoda na zbieranie danych. Hasła się nie podaje. Zgłoszenie czeka na akceptację administratora, który ustawia hasło (ręcznie albo losowe) i przekazuje je użytkownikowi.
- **„Nie pamiętam hasła”** zapisuje prośbę. Administrator widzi ją w panelu (licznik przy przycisku) i ustawia nowe hasło.
- **Role:** `user` (generator, ustawienia, „Moje konto”) i `admin` (dodatkowo „Panel admina”: akceptacja i odrzucanie zgłoszeń, nowe hasła, dodawanie i usuwanie kont, zmiana ról). Ostatniego administratora nie da się usunąć ani zdegradować.
- **Moje konto:** zmiana jednostki i zgody, zmiana hasła (wymaga obecnego), lista zalogowanych urządzeń (np. aplikacji mobilnej) z przyciskiem „Unieważnij”, usunięcie konta razem z zebranymi danymi.
- **Captcha** (Cloudflare Turnstile) przy logowaniu, rejestracji i prośbie o hasło. Włączają ją `TURNSTILE_SITE_KEY` i `TURNSTILE_SECRET_KEY` w `.env`. Klienci z LAN-u (`CAPTCHA_EXEMPT_NETWORKS`, domyślnie `10.0.0.0/8`) są z niej zwolnieni. HTTP Basic i `POST /auth/token` (aplikacja mobilna) nie mają captchy, patrz „Bezpieczeństwo”.

Konta są zapisane w `data/users.json` (format opisany w `app/users.py`). Z linii poleceń:

```sh
docker compose exec app python -m app.users list
docker compose exec app python -m app.users add jan@zhr.pl [--admin] [--unit "..."]   # puste hasło = losowe
docker compose exec app python -m app.users approve jan@zhr.pl
docker compose exec app python -m app.users passwd jan@zhr.pl
docker compose exec app python -m app.users role jan@zhr.pl admin
docker compose exec app python -m app.users remove jan@zhr.pl   # sesje i tokeny tego konta wygasają od razu
docker compose exec app python -m app.users tokens jan@zhr.pl [--revoke ID | --revoke-all]   # urządzenia
```

## Dane użytkownika, historia i statystyki

Każdy użytkownik ma własny folder `data/uzytkownicy/<e-mail>/`:

| Plik | Zawartość |
|---|---|
| `ustawienia.json` | ustawienia domyślne formularza, ostatnie jednostki, podpowiedzi opisów z licznikiem użyć, link do arkusza |
| `baza.csv` | własna baza faktur (numer → link) |
| `historia.json` | historia wygenerowanych opisów (dane formularza, bez PDF, maks. 500 wpisów) |
| `zbior/` | pliki `.md` zbierane za zgodą |

Przycisk „Historia” pokazuje statystyki (liczba opisów, sumy, kategorie, miesiące, najczęstsze opisy) i listę opisów. Opis z historii można „Wczytać” do formularza albo usunąć. Nowe konto zaczyna z jednostką podaną przy rejestracji. Usunięcie konta usuwa cały folder.

## Zdjęcia paragonu

Zamiast PDF faktury (albo razem z nim) można dodać zdjęcia paragonu, np. kilka zdjęć długiego paragonu. Na każdym zdjęciu zaznacza się 4 narożniki paragonu. Serwer:

1. obraca zdjęcie wg EXIF (tak jak przeglądarka) i prostuje perspektywę: wymiary wyniku to dłuższy z przeciwległych boków zaznaczenia, maks. 4000 px. To jest **rozmiar naturalny** zdjęcia: 1 px = 1/300 cala na stronie;
2. wyrównuje oświetlenie: tło (jasność samego papieru) jest szacowane zamknięciem morfologicznym na zmniejszonej kopii, a obraz dzielony przez nie, więc cienie i gradienty znikają. Duże ciemne plamy (logo, kod QR) nie są mylone z cieniem, a bardzo ciemny pas wzdłuż krawędzi zaznaczenia (stół) wychodzi biały;
3. binaryzuje progiem lokalnym: piksel jest czarny, gdy jest wyraźnie ciemniejszy niż średnia w okolicy ok. 3 mm (jak `textcleaner` z ImageMagick czy metoda Sauvoli) i ciemniejszy niż papier o więcej niż szum. Dzięki temu duży, jednolicie ciemniejszy fragment (cień, zagięcie, nieostrość) nie zamienia się w czarną plamę, a litery nie puchną. Potem zostają tylko plamy, które gdzieś mają wyraźny kontrast albo leżą tuż przy tekście (przecinki). Ziarno stołu, szum w cieniu i brzeg kartki znikają, a wyblakły wydruk termiczny zostaje. Papier jest idealnie biały;
4. układa wszystkie zdjęcia obok siebie, od lewej w kolejności wgrania, na jednej stronie A4 (300 DPI, marginesy 10 mm, odstęp 5 mm). Rząd jest wyśrodkowany w poziomie i wyrównany do górnego marginesu. Każde zdjęcie może mieć własną skalę (`scale`, krotność rozmiaru naturalnego, 0 < s ≤ 20, domyślnie 1; s > 1 powiększa zdjęcie, a granicą jest papier — marginesy, pozostałe zdjęcia i odstępy; powiększony tekst jest binaryzowany od razu w docelowym rozmiarze, nie skalowany jako bitmapa). Jeśli rząd i tak się nie mieści, wszystkie zdjęcia są zmniejszane jednym wspólnym współczynnikiem. Bez ręcznych skal zdjęcia są tylko zmniejszane, gdy się nie mieszczą (nigdy powiększane automatycznie). Dokładny wzór jest w `receipt.layout()`, a przeglądarka liczy układ strony tak samo.

Edytor narożników pokazuje podgląd obróbki z `POST /api/receipt/preview`. To ten sam obraz co na stronie (binaryzacja w rozmiarze naturalnym), tylko zmniejszony do PNG o dłuższym boku najwyżej 1600 px. Rozmiar naturalny podają nagłówki `X-Natural-Width` i `X-Natural-Height`.

Wynik to 1-bitowa strona PDF (kompresja CCITT G4, zwykle kilkadziesiąt kB). W gotowym pliku jest pierwsza: paragon, faktura (jeśli jest), opis. Zdjęcia, tak jak PDF-y, nie są nigdzie zapisywane, a w historii opis z samym paragonem liczy się jako „z dołączonym dokumentem”.

## Kategoryzacja pozycji

Funkcja rozpoznaje pozycje z paragonu lub faktury i przypisuje im kategorie (ZYW, MAT, WYP, TRANS, USL, KAC, INNE itp.). Przepływ:

1. **Odczyt tekstu:** zdjęcia paragonu → `ocr.read_receipt()` (Tesseract pol+eng, 300 DPI) albo PDF → tekst;
2. **Parser:** tekst → `items.parse()` → lista pozycji (nazwa + kwota brutto) i suma dokumentu;
3. **Pamięć:** każda nazwa → `CategoryMemory.lookup_many()` (dopasowanie z ręcznych przypisań, 0 tokenów);
4. **LLM:** brakujące pozycje → `categorize_items()` z modelu Gemini (few-shot z podobnych przypisań);
5. **Próg pewności:** pozycje poniżej `AI_CATEGORY_MIN_CONFIDENCE` (domyślnie 0.9) trafiają do „Nieprzypisane” z podpowiedzią.
6. **Poprawa nazw z OCR:** w tym samym wywołaniu `categorize_items` model zwraca dla pozycji opcjonalnie `name` (poprawiona nazwa albo pusty tekst) i `name_confidence`. Przy pewności ≥ `AI_NAME_FIX_MIN_CONFIDENCE` (domyślnie 0.85, niezależnie od progu kategorii) i nazwie różnej od oryginału (bez względu na wielkość liter i spacje) `name` w odpowiedzi jest podmieniane, a oryginał trafia do `original_name` (u pozostałych pozycji `null`). Pamięć kategorii (krok 3) działa na oryginalnych nazwach z OCR, więc poprawki dotyczą tylko pozycji wysłanych do modelu. Formularz pokazuje oryginał w podpowiedzi (`title`) pola nazwy; przy nauce pamięć dostaje obie nazwy, ale tylko gdy użytkownik zmienił kategorię.

Reguły kategorii dla modelu (plan kont ZHR, w tym próg 300 zł ceny jednostkowej: WYP powyżej, MAT do 300 zł) są w instrukcji zadania `CATEGORIZE_ITEMS` w `app/ai.py`.

**Numer paragonu:** zwykle po prawej stronie w górnej części, pod blokiem wystawcy (nazwa, NIP). Wyszukiwanie szuka w górnych ~40% zdjęcia, uwzględniając etykiety („nr paragonu”, „#”) i pozycję. Gdy użytkownik wpiszę numer, ma on pierwszeństwo.

**Numer dokumentu z AI:** ten sam przycisk (ikona Gemini) wpisuje też numer. Gdy AI jest włączone, a źródłem jest PDF lub tekst albo numer z OCR jest pusty lub ma pewność poniżej 0,7, `/api/ai/categorize` uruchamia dodatkowo zadanie `invoice_number` (w jednym żądaniu; skan PDF idzie do modelu w całości). Numer z AI zastępuje OCR tylko przy pustym OCR albo wyższej pewności; błąd AI daje jedynie `warning`. W odpowiedzi: `number_source` (`ocr`/`ai`/pusty) i `number_suggestion_id` (id podpowiedzi do `ai_suggestion_id`). Formularz nie nadpisuje numeru wpisanego ręcznie.

**Bez klucza Gemini:** funkcja działa z OCR + parserem + pamięcią (wszystko razem to 0 tokenów). Kroki LLM są pomijane, pozycje nieznane trafiają do „Nieprzypisane”.

**Nauka przy generowaniu:** gdy użytkownik zmieni kategorię pozycji i wygeneruje opis, zmiana trafia do pamięci. Przypisania od adminów zawsze trafiają (`verified`). Przypisania od zwykłych użytkowników trafiają jako `verified` jeśli zgadzają się z przypisaniem admina, inaczej czekają w kolejce (`pending`) na decyzję admina.

**Linie, które nie są pozycjami:** `items.is_junk_line()` odrzuca bez AI podatki i stawki (PTU/VAT), sumy (SUMA, SUMA PTU, RAZEM, DO ZAPŁATY), SPRZEDAŻ OPODATKOWANA/ZWOLNIONA, płatności (karta, gotówka, wpłata, reszta) i dane kasowe (NIP, kasjer, nr sys., PARAGON FISKALNY). Dopasowanie jest po całych słowach, odporne na brak polskich znaków i pomyłki OCR (0→o, 5→s), więc „Sumak”, „Vatrushka” czy „Karta podarunkowa” zostają. Filtr działa w parserze i na pozycjach z `extract_items` (LLM); instrukcja tego zadania też wyklucza takie wiersze.

**Pseudo-kategoria `POMIN` („Pominięte (to nie pozycja)”):** dla linii, które mimo filtra wpadły na listę. Nie należy do `service.CATEGORIES`, więc nie trafia do `categories` ani do PDF. Pamięć (`catmemory.IGNORE`) uczy się jej i dopasowuje dokładnie tak jak kategorii (admin od razu, użytkownik zgodny z adminem `verified`, inaczej `pending`), a `categorize_items` może ją zwrócić z tym samym progiem pewności. W `/api/ai/categorize` takie pozycje mają `category: "POMIN"`, a `items_total` i `consistent` liczone są bez nich. W formularzu wybiera się ją w selekcie pozycji („Pomiń (to nie pozycja)”); pozycje lądują w zwiniętej sekcji „Pominięte (n)” pod „Nieprzypisane”, a przywrócenie to zmiana selecta. W `items` przy generowaniu wysyłane są z `category: "POMIN"` (nauka); panel admina obsługuje ją w kolejce i w formularzu „Dodaj przypisanie”.

Pamięć kategorii to plik SQLite `data/kategorie.sqlite` (zawiera wszystkie przypisania, role użytkowników, statystyki użycia). Usunięcie konta kasuje jego oczekujące wpisy i anonimizuje resztę.

## Zbieranie danych

Za zgodą użytkownika każde wygenerowanie opisu zapisuje plik `data/uzytkownicy/<e-mail>/zbior/<data>_<nr>.md` z danymi formularza i tekstem odczytanym z PDF faktury. Pliki PDF nie są zapisywane nigdzie: przetwarzanie odbywa się w pamięci, a `/tmp` kontenera (bufor uploadu, katalog roboczy LaTeX-a) to tmpfs w RAM. Gdy użytkownik nie ma zapisanej zgody (np. konto dodane przez admina), aplikacja pyta o nią po zalogowaniu. Do tego czasu nic nie jest zbierane.

Obok każdego pliku `.md` powstaje plik `.json` o tej samej nazwie (to samo w postaci maszynowej, patrz „AI (Gemini)”). Usunięcie konta kasuje cały folder użytkownika, razem ze zbiorem.

## AI (Gemini)

Serwer jest jedynym pośrednikiem do Google Gemini: przeglądarka (ani aplikacja mobilna) nie łączy się z Google i nie widzi klucza. Klucz idzie do Google w nagłówku `x-goog-api-key`, nigdy w adresie. Konfiguracja w `.env`: `GEMINI_API_KEY` (puste = AI wyłączone), `GEMINI_MODEL` (domyślnie `gemini-2.5-flash`), `GEMINI_EMBED_MODEL` (domyślnie `gemini-embedding-001`, do wektoryzacji tekstów dla pamięci kategorii), `AI_RATE_PER_HOUR` (limit na użytkownika, domyślnie 60; po przekroczeniu 429), `AI_CATEGORY_MIN_CONFIDENCE` (domyślnie 0.9, próg pewności dla kategorii), `AI_NAME_FIX_MIN_CONFIDENCE` (domyślnie 0.85, próg podmiany nazwy pozycji poprawionej przez AI).

| Endpoint | Opis |
|---|---|
| `GET /api/ai/status` | `{"enabled": bool, "tasks": ["invoice_number"], "categorize": bool, "min_confidence": 0.9}` |
| `POST /api/ai/invoice-number` | multipart: `invoice` (PDF, do 25 MB) albo `text` (do 100 000 znaków), dokładnie jedno → `{invoice_number, document_type, confidence, suggestion_id, model}` |
| `POST /api/ai/categorize` | multipart: `receipts` + `receipts_meta` (zdjęcia paragonu) ALBO `invoice` (PDF) ALBO `text` (do 100 000 znaków), dokładnie jedno → `{source, document_number, number_confidence, number_source, number_suggestion_id, buyer_check, items: [{id, name, original_name, amount, category, suggested, confidence, method}], categorization_id, ai_used, model}` |

Błędy: 400 (złe dane wejściowe), 429 (limit), 503 (AI wyłączone albo Gemini nie odpowiada), 502 (niezrozumiała odpowiedź modelu). Treść błędu Google nie trafia do klienta.

Z PDF-a serwer wyciąga tekst; skan bez warstwy tekstu wysyła do modelu jako PDF. Tekst faktury jest traktowany jako niezaufane dane (osobny blok w prompcie, a odpowiedź jest walidowana). Treść faktur nie jest logowana. Darmowy plan Gemini pozwala Google używać przesłanych danych do ulepszania produktów, więc do faktur z danymi osobowymi potrzebny jest klucz płatny.

Pole `ai_suggestion_id` w danych generowania (`DocumentIn`) wiąże opis z wcześniejszą podpowiedzią (pamięć procesu: do 200 wpisów, ok. 2 godzin, tylko dla jej właściciela). Nie wpływa na PDF ani historię.

### Zbiór danych

Za zgodą użytkownika `zbior/<data>_<nr>.json` leży obok `.md`:

```json
{"schema": 1, "created": "2026-01-02T03:04:05",
 "input": {"source": "receipt_ocr|pdf_text|pdf_inline|text|none", "text": "..."},
 "labels": {"invoice_number": "...", "unit": "...", "categories": [{"key": "MAT", "cel": "...", "kwota": "..."}], "items": [{"name": "...", "amount": "...", "category": "ZYW"}], "uwagi": "..."},
 "ai": {"invoice_number": {"suggested": "...", "document_type": "faktura", "confidence": 0.9, "model": "...", "accepted": true},
        "categorize": {"suggestions": [{"name": "...", "amount": "...", "category": "ZYW", "suggested": "MAT", "confidence": 0.75, "method": "fuzzy"}], "extraction": "parser|ai", "source": "receipt_ocr|pdf_text", "model": "gemini-2.5-flash"}}}
```

`input.source` to źródło tekstu (zdjęcia paragonu, PDF, wklejony tekst lub brak). `labels.items` to pozycje końcowe z formularza (nazwa, kwota brutto, przypisana kategoria). Sekcja `ai.categorize` pojawia się, gdy rozpoznawanie pozycji było używane — zawiera propozycje modelu, metodę dopasowania (exact/fuzzy/ai/none) i pewność. PDF-y ani zdjęcia nie są zapisywane. Admin pobiera rekordy kont z aktualną zgodą: `GET /api/admin/dataset.jsonl` (jeden rekord na linię).

### Dodanie następnego zadania (np. `line_items`)

W `app/ai.py` dopisz `Task(nazwa, instrukcja, schemat, postprocess)` do `TASKS` (kategorie z `service.CATEGORIES`, kwoty i „cel”). Przykłady few-shot ze zbioru zwraca `examples()`, a endpoint w `main.py` wzoruj na `/api/ai/invoice-number`. Szczegóły są w docstringu modułu.

## Bezpieczeństwo

- Hasła są hashowane algorytmem Argon2id (hash 256 bit), nie „gołym” SHA-256, który na GPU łamie się szybko. Przy nieistniejącym e-mailu serwer odpowiada tak samo długo, więc nie da się sprawdzić, które konta istnieją.
- Limit nieudanych logowań: 5 na e-mail i 20 na IP w ciągu 15 minut.
- Sesja jest trzymana w podpisanym ciasteczku `HttpOnly`, `Secure`, `SameSite=Strict`, ważnym 12 h.
- `pdflatex` działa z `-no-shell-escape`. Wszystkie dane użytkownika są escapowane (`latex_escape`), a kompilacja ma limit 60 s i maks. 2 naraz.
- Tokeny urządzeń (`POST /auth/token`, nagłówek `Authorization: Bearer`): losowe 256 bit (`secrets.token_urlsafe(32)`), pokazywane tylko raz. W `data/users.json` przy koncie zapisany jest tylko ich SHA-256 (przy takiej entropii wolny hash nie jest potrzebny), nazwa urządzenia, daty utworzenia i ostatniego użycia (zapisywana najwyżej raz na godzinę) oraz data wygaśnięcia. Token jest ważny 90 dni od wydania, bez przedłużania. Potem aplikacja loguje się ponownie. Maks. 20 tokenów na konto (nadmiarowy najstarszy jest usuwany).
- Tokeny przestają działać od razu po: unieważnieniu („Moje konto” → „Urządzenia”, `DELETE /auth/tokens/{id}`, CLI `tokens`), zmianie hasła (własnej albo przez admina), usunięciu konta (własnym albo przez admina). Nieznany, wygasły albo unieważniony token → 401.
- `POST /auth/token` nie wymaga captchy, bo aplikacja mobilna nie rozwiąże Turnstile (tak samo jak HTTP Basic). Chronią go te same limity nieudanych prób co logowanie (wspólne liczniki per e-mail i per IP), ten sam czas odpowiedzi dla nieistniejących kont, a token dostaje tylko aktywne konto.
- Bearer i Basic nie są wysyłane przez przeglądarkę automatycznie, więc nie obchodzą ochrony `SameSite=Strict` (CSRF). Ciasteczko sesji nie jest potrzebne klientom spoza przeglądarki.
- Limity rozmiaru: PDF faktury do 25 MB, CSV pobierany z arkusza do 5 MB. Zdjęcia paragonu: maks. 10, każde do 25 MB i 60 Mpx (ochrona przed „bombą dekompresyjną”), razem do 80 MB, tylko JPEG/PNG/WebP. Obróbka zdjęć: maks. 2 żądania naraz.
- Nazwy pozycji i tekst dokumentu to dane niezaufane: w prompcie są w osobnym bloku, odpowiedź modelu jest walidowana, a do logów trafiają tylko liczby (pozycje, nieprzypisane), nigdy treść. Zdjęcia i OCR są przetwarzane w pamięci (maks. 2 OCR naraz). Wynik rozpoznania razem z tekstem odczytanym z dokumentu jest trzymany w pamięci procesu (jak podpowiedzi AI: do 200 wpisów, ok. 2 godzin, tylko dla właściciela), żeby przy generowaniu trafił do zbioru danych za zgodą. `data/kategorie.sqlite` zawiera nazwy pozycji, kategorie i e-mail autora przypisania; usunięcie konta kasuje jego niezweryfikowane wpisy, a w pozostałych zastępuje e-mail tekstem „(usunięty)”.
- Uwaga: tunel Cloudflare ma własny limit rozmiaru żądania (100 MB w planach Free i Pro), a bufor uploadu w kontenerze (`/tmp`) to tmpfs 256 MB.
- Kontener działa jako użytkownik bez uprawnień roota.
- `/docs` i `/openapi.json` są dostępne tylko po zalogowaniu.
- Synchronizacja arkusza łączy się wyłącznie z `https://docs.google.com`.

## Nabywcy

Admin prowadzi wspólną listę nabywców (`DATA_DIR/nabywcy.json`: nazwa, ulica z numerem, kod pocztowy, miasto, NIP; zapis atomowy). NIP jest walidowany (10 cyfr, suma kontrolna, prefiks `PL` i separatory ignorowane), kod pocztowy ma postać `00-000`, NIP-y się nie powtarzają. Użytkownik wybiera nabywcę w ustawieniach (`buyer_id`; pusty = brak sprawdzania, usunięty przez admina = brak).

Sprawdzanie jest tylko ostrzeżeniem i nigdy nie blokuje generowania; treść dokumentu nie jest zapisywana ani logowana. Wynik: `{status: ok|mismatch|unknown, buyer: {id, name}, checks: [{field, ok}], message}` (albo `{status: "none"}` bez wybranego nabywcy).

- **Paragon:** sprawdzany tylko NIP nabywcy (wśród wszystkich 10-cyfrowych ciągów w tekście OCR; NIP sprzedawcy jest normalny; poprawka OCR O→0, I/l→1).
- **Faktura:** NIP, kod pocztowy, miasto, ulica z numerem (nazwa ulicy bez „ul./al./pl.” podobna w co najmniej 90%, numer domu/lokalu dokładnie po normalizacji: `17/U1` = `17 / u1`) oraz nazwa (luźno, co najmniej 75% z kilku miar podobieństwa i pokrycia słów; skrót typu „ZHR” rozwija się z inicjałów).
- **unknown:** dokument bez warstwy tekstu (skan) albo mniej niż 20 znaków tekstu.

## API

Pełna dokumentacja (OpenAPI, Swagger UI) jest pod `https://DOMENA/docs`, a schemat pod `/openapi.json` (oba po zalogowaniu). Uwierzytelnianie: ciasteczko sesji (przeglądarka), token urządzenia `Authorization: Bearer` (aplikacja mobilna) albo HTTP Basic (skrypty).

### Aplikacja mobilna: token urządzenia

```sh
# 1. logowanie urządzenia: token jest pokazywany tylko raz, ważny 90 dni
curl -H "Content-Type: application/json" \
  -d '{"email":"jan@zhr.pl","password":"HASLO","device_name":"Telefon Jana"}' \
  https://DOMENA/auth/token
# → {"token":"q3V...","expires_at":"2027-01-04T12:00:00Z","device_id":"3f9c0a1b2c3d4e5f"}

TOKEN=q3V...

# 2. opis + faktura (opcjonalnie) + zdjęcia paragonu (opcjonalnie) → gotowy PDF
curl -H "Authorization: Bearer $TOKEN" \
  -F 'data={"unit":"DLA HARCERZY","invoice_number":"FV/1/2026","categories":[{"key":"MAT","cel":"Zbiórki","kwota":"12,50"}]}' \
  -F invoice=@faktura.pdf \
  -F receipts=@p1.jpg -F receipts=@p2.jpg \
  -F 'receipts_meta=[{"corners":[[0.1,0.1],[0.9,0.1],[0.9,0.9],[0.1,0.9]]},{"corners":[[0.2,0.05],[0.8,0.05],[0.8,0.95],[0.2,0.95]]}]' \
  -o faktura-opisana.pdf https://DOMENA/api/generate-with-invoice

# 3. lista urządzeń i wylogowanie tego urządzenia
curl -H "Authorization: Bearer $TOKEN" https://DOMENA/auth/tokens
curl -X DELETE -H "Authorization: Bearer $TOKEN" https://DOMENA/auth/tokens/3f9c0a1b2c3d4e5f
```

`receipts_meta` to lista z tyloma elementami, ile jest plików `receipts`, w tej samej kolejności. Narożniki `[x, y]` w zakresie 0..1 są liczone względem zdjęcia obróconego wg EXIF i mogą być w dowolnej kolejności. Opcjonalne `"scale"` (liczba 0 < s ≤ 20) zmniejsza (s < 1) lub powiększa (s > 1) dane zdjęcie na stronie względem rozmiaru naturalnego; powiększenie jest ograniczone papierem (marginesy 10 mm), a rząd, który się nie mieści, jest zmniejszany wspólnie. Błędy: 401 = brak, wygasły albo unieważniony token (zaloguj urządzenie ponownie), 429 = za dużo nieudanych prób logowania, 400/422 = błędne dane (`detail` z komunikatem po polsku), 500 przy błędzie LaTeX-a (`detail` + `log`).

### Skrypty: HTTP Basic

```sh
curl -u jan@example.com:HASLO -H "Content-Type: application/json" \
  -d '{"unit":"DLA HARCERZY","invoice_number":"FV/1/2026","categories":[{"key":"MAT","cel":"Zbiórki","kwota":"12,50"}]}' \
  -o opis.pdf https://DOMENA/api/generate

curl -u jan@example.com:HASLO -F 'data={"unit":"DLA HARCERZY","categories":[]}' -F invoice=@faktura.pdf \
  -o faktura-opisana.pdf https://DOMENA/api/generate-with-invoice

# podgląd samego skanu paragonu
curl -u jan@example.com:HASLO -F receipts=@p1.jpg \
  -F 'receipts_meta=[{"corners":[[0.1,0.1],[0.9,0.1],[0.9,0.9],[0.1,0.9]],"scale":0.8}]' \
  -o paragon.pdf https://DOMENA/api/receipt/scan

# podgląd obróbki jednego zdjęcia (PNG + nagłówki X-Natural-Width/Height)
curl -u jan@example.com:HASLO -F receipt=@p1.jpg \
  -F 'corners=[[0.1,0.1],[0.9,0.1],[0.9,0.9],[0.1,0.9]]' -D - \
  -o podglad.png https://DOMENA/api/receipt/preview
```

| Metoda i ścieżka | Opis |
|---|---|
| `POST /auth/login`, `/auth/logout`, `GET /auth/me` | logowanie w przeglądarce (`/auth/me` działa też z tokenem i Basic) |
| `POST /auth/token` | JSON `{email, password, device_name}` → `{token, expires_at, device_id}` (bez captchy) |
| `GET /auth/tokens` | Twoje urządzenia: `id`, `name`, `created`, `last_used`, `expires`, `current` (bez tokenów) |
| `DELETE /auth/tokens/{id}` | unieważnienie tokenu urządzenia |
| `GET /api/meta` | kategorie, podpowiedzi opisów, wartości domyślne |
| `POST /api/calc` | liczenie wyrażenia kwoty (`12,5+3` → `15,50`) |
| `POST /api/generate` | JSON → PDF z samym opisem |
| `POST /api/generate-with-invoice` | multipart (`data` + opcjonalnie `invoice` oraz `receipts` + `receipts_meta`) → paragon, faktura i opis w jednym PDF |
| `POST /api/receipt/scan` | multipart (`receipts` + `receipts_meta`) → podgląd: sama strona A4 ze skanem paragonu |
| `POST /api/receipt/preview` | multipart (`receipt` + `corners`) → PNG jednego zdjęcia po obróbce (dłuższy bok ≤ 1600 px), nagłówki `X-Natural-Width`/`X-Natural-Height` = rozmiar naturalny w px przy 300 DPI |
| `GET /api/invoices?q=` | wyszukiwanie numeru faktury w bazie |
| `POST /api/invoices/sync` | pobranie CSV bezpośrednio z arkusza Google z ustawień |
| `GET/PUT /api/settings` | Twoje ustawienia domyślne (w tym `buyer_id`; nieistniejące id → 400) |
| `GET /api/buyers` | lista nabywców i `selected` (id z Twoich ustawień albo `""`) |
| `POST /api/buyer/check` | multipart: `invoice` (PDF) → sprawdzenie danych nabywcy z ustawień (`status` ok/mismatch/unknown/none) |
| `POST /api/admin/buyers`, `PUT`/`DELETE /api/admin/buyers/{id}` | admin: dodaj, zmień, usuń nabywcę |
| `GET /api/ai/status`, `POST /api/ai/invoice-number`, `POST /api/ai/categorize` | podpowiedzi AI (patrz „AI (Gemini)”) |
| `GET /api/admin/categories/pending` | admin: oczekujące przypisania pozycji do kategorii (z podpowiedzią najbliższego przypisania admina) |
| `POST /api/admin/categories/{label_id}/resolve` | admin: zatwierdź lub odrzuć przypisanie |
| `POST /api/admin/categories` | admin: dodaj przypisanie nazwy do kategorii (od razu zweryfikowane) |
| `GET /api/admin/dataset.jsonl` | admin: zbiór danych kont ze zgodą (JSONL) |

## Test lokalny (bez domeny)

```sh
cp .env.example .env    # wystarczy ADMIN_EMAIL i ADMIN_PASSWORD
docker compose -f docker-compose.yml -f docker-compose.local.yml up --build app
# http://localhost:8000
```

Bez Dockera (potrzebny pdflatex w PATH):

```sh
pip install -r requirements-dev.txt
python -m pytest
DATA_DIR=./data COOKIE_SECURE=0 uvicorn app.main:app --reload
```

## Różnice względem wersji desktopowej

- Plik faktury wgrywa się przez przycisk albo przeciąga na podgląd. Gotowy PDF można pobrać albo otworzyć w nowej karcie i wydrukować. Nie ma zapisu do folderu na serwerze ani usuwania pliku źródłowego.
- Wyszukiwanie w bazie otwiera link do faktury w nowej karcie. Pobrany plik przeciąga się potem na podgląd.
- Motyw jasny/ciemny zapamiętuje każda przeglądarka osobno. Pozostałe ustawienia są wspólne dla wszystkich kont.

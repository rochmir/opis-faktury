# Integracja Opis FV z ZiHeR: specyfikacja i plan

> **For agentic workers:** wykonujesz TYLKO swoje zadanie. Kontrakty w tym pliku są wiążące.

**Goal:** Opis FV współpracuje z ZiHeR przez własne rozszerzenie przeglądarki: numeruje faktury, uzgadnia wyciągi bankowe i pomaga w opisach, bez przesyłania danych ZiHeR przez serwer.

**Architecture:** Rozszerzenie (Manifest V3) czyta i zmienia ZiHeR w karcie ZiHeR, a z Opisem FV rozmawia wewnątrz przeglądarki. Logika wyciągów to czyste moduły `.mjs` działające w przeglądarce. Serwer Rust trzyma konta, ustawienia, zaszyfrowane klucze i przekazuje zapytania do AI w chmurze.

**Tech Stack:** Rust (axum), HTML/JS bez bundlera, pdf.js, pdf-lib, `node --test`, Playwright tylko w testach.

## Global Constraints

- Najmniejsze rozwiązanie, które działa. Bez abstrakcji na zapas i bez nowych zależności w przeglądarce.
- Interfejs, komunikaty i komentarze po polsku. Styl jak w sąsiednim kodzie.
- Nie wykonuj operacji git (commituje koordynator). Zmieniaj tylko pliki wymienione w zadaniu.
- Nigdy nie czytaj `C:\Users\roch\Desktop\rozliczenie2026`, `data/` ani `.env`. Dane w testach są zmyślone.
- Tekst z PDF, ZiHeR i AI jest niezaufany: do strony tylko przez `textContent`, nigdy `innerHTML`.
- Klucze API, treść wyciągów i dane z ZiHeR nigdy nie trafiają do logów, historii ani zbioru danych.
- Kwoty w JS to liczby całkowite w groszach. AI nigdy nie ustala kwot ani dat.
- Testy uruchamiaj tylko dla zmienianej części; każdy skrypt poniżej minuty.

## Kontrakty

### K1. Dane książki (zwraca rozszerzenie)
```js
Ksiazka = { id:"1234", tytul:"Książka bankowa", jednostka:"311 - V ŚDH", rok:2026, bank:true,
  saldo_poczatkowe: 123456, kategorie:{ wplywy:[{id:"332",nazwa:"Składki organizacyjne"}], wydatki:[...] }, wpisy:[Wpis] }
Wpis = { lp:1, id:"50001"|null, data:"2026-01-01", opis:"...", numer:"1/26", wydatek:false,
  kwoty:{ "Składki organizacyjne":31800, "Darowizny":13200 }, suma:45000 }
```
`id` jest `null`, gdy wpis jest zamknięty. Kwoty wydatków są dodatnie przy `wydatek:true`. Ujemne kwoty są dozwolone.

### K2. Most strona ↔ rozszerzenie
Strona: `window.postMessage({zrodlo:"opisfv", id, op, args}, location.origin)`.
Odpowiedź: `window.postMessage({zrodlo:"opisfv-rozszerzenie", id, ok:<wynik>}|{..., blad:"tekst"}, location.origin)`.

| op | args | wynik |
|---|---|---|
| `wersja` | – | `{wersja:"1.0.0"}` |
| `ksiazki` | – | `[{id,tytul,jednostka,rok,bank}]` (bieżąca finansowa i bankowa + pozostałe lata, jeśli widać) |
| `ksiazka` | `{id}` | `Ksiazka` |
| `zmien` | `{ksiazka, wpis:<id>, bylo:{data,opis,numer,kwoty}, jest:{...}}` | `{stan:"zapisano"}` / `{stan:"konflikt", teraz:{...}}` |
| `dodaj` | `{ksiazka, wydatek, jest:{data,opis,numer,kwoty}}` | `{stan:"zapisano", id}` |
| `druzyna` | `{rok, podzial:{wplata,skladka}|null}` (grosze) | `{ok:true}`: stawki dla formularza ZiHeR |

Błędy: niezalogowany → `blad:"Zaloguj się do ZiHeR w otwartej karcie."`, zamknięta książka → komunikat ZiHeR.
`zmien` zawsze pobiera świeży formularz `/entries/<id>/edit`, porównuje z `bylo` i przy różnicy NIE zapisuje.

### K3. Wejście z ZiHeR do Opisu FV
Przycisk „Opisz FV” otwiera `<APP>/#ziher=<encodeURIComponent(JSON)>`:
`{v:1, ksiazka, wpis, lp, data, numer, opis, kwoty:{nazwa:grosze}, jednostka, rok}`. Część po `#` nie trafia na serwer.

### K4. Moduły przeglądarki (ES modules, bez DOM, testowane w Node)
```js
// web/wyciag.mjs
czytajWyciag(strony: [{items:[{str,x,y,w}]}]) -> {bank:"PKO", nr:"10/2026", konto, od, do, saldo_poczatkowe, saldo_koncowe,
   operacje:[{nr:"10/1", data, data_waluty, id, typ, kwota, saldo, opis}]}   // rzuca Error, gdy saldo się nie zgadza
wyciagMd(wyciag) -> string
// web/pdfmd.mjs
pdfMd(strony) -> string            // tabele jako wiersze "| a | b |"
numerKsef(tekst) -> string         // "" gdy brak
// web/ukryj.mjs
ukryj(tekst, {slowa:Set, mapa:Map}) -> {tekst, ukryte:[{znacznik, oryginal}]}
odkryj(tekst, mapa) -> string
// web/uzgodnienie.mjs
uzgodnij({ksiazka, operacje, stawki}) -> {zmiany:[Zmiana], saldo:{ksiazka,bank,roznica}, braki, zaliczki, duplikaty}
Zmiana = {id, rodzaj:"zmien"|"dodaj"|"uwaga", lp, wpis, operacja, bylo, jest, powod}
// web/pieczec.mjs
pieczetuj(PDFLib, doc, {lp:"12", szary:true}) -> Promise<void>   // zmienia dokument w miejscu
```

### K5. HTTP (serwer)
- `GET /api/modele` → `{dostawcy:[{id,nazwa,adres}], modele:[Model], zadania:{opis,fv,wyciagi}}`;
  `Model = {id, nazwa, dostawca, model, adres, ukrywaj:bool, lokalny:bool, klucz:"…abcd"|""}`. Pełny klucz nigdy nie wraca.
- `POST /api/modele` / `PUT /api/modele/{id}` `{nazwa,dostawca,model,adres?,klucz?,ukrywaj?}` (brak `klucz` = bez zmian); `DELETE /api/modele/{id}`.
- `PUT /api/modele/zadania` `{opis?,fv?,wyciagi?}`: id modelu albo `""` (wspólny klucz; dla `wyciagi` = wyłączone).
- `POST /api/ai/przekaz` `{model_id, instrukcja, tekst}` → `{tekst}`: tylko własny model w chmurze.
- `POST /api/ai/opis` `{haslo, kategoria, pozycje?}` → `{propozycje:["..."]}` (maks. 3).
- `GET/PUT /api/druzyna` → `{skladki:{"2027":{wplata,skladka}}, slowa:[...]}` (grosze).
- `GET /rozszerzenie.zip`: paczka rozszerzenia z wpisanym adresem aplikacji.
- `DocumentIn` dostaje `lp`, `ziher_ksiazka`, `ziher_wpis` (teksty, domyślnie puste); trafiają do historii, nie do PDF z Typsta.
- Dostawcy: `gemini`, `openai`, `anthropic`, `mistral`, `openrouter` (stałe adresy) i `lokalny` (adres użytkownika, woła go TYLKO przeglądarka).

---

### Task 1: Serwer — modele, drużyna, opis AI
**Files:** Create `server/src/modele.rs`, `server/src/druzyna.rs`, `server/tests/modele.rs`; Modify `server/src/{http,lib,config,net,ai,service,categorize}.rs`, `server/Cargo.toml`, `server/tests/common/mod.rs`
- [ ] Testy przed kodem dla K5 (bez Google, KSeF).
- [ ] Klucze szyfrowane AES-256-GCM (crate `aes-gcm`), losowy nonce, AAD = e-mail + id modelu. Klucz główny: zmienna `KLUCZ_SZYFROWANIA` (64 znaki hex). Bez niej dodanie klucza zwraca 503 z czytelnym komunikatem; nie zapisuj jawnie ani nie twórz klucza w `DATA_DIR`. Plik `modele.json` w katalogu użytkownika, więc znika z kontem.
- [ ] Zmiana dostawcy bez podania nowego klucza kasuje stary klucz (nie może trafić do innego dostawcy).
- [ ] `lokalny`: adres tylko `https://…` albo `http://localhost|127.0.0.1|[::1]`; serwer nigdy się z nim nie łączy. CSP strony `/` dostaje `connect-src 'self'` + origin lokalnych modeli zalogowanego użytkownika (sam origin po `url::Url`, nigdy surowy tekst).
- [ ] Istniejące zadania AI (numer, pozycje, kategorie) używają modelu `zadania.fv`, gdy ustawiony i nie jest lokalny; inaczej wspólny klucz. Embeddingi zawsze wspólny klucz.
- [ ] Treść błędów dostawcy nie trafia do użytkownika ani logów poza kodem HTTP; 401/403 → „Dostawca odrzucił klucz API.”
- [ ] Test: klucz nie występuje w odpowiedziach, w pliku na dysku ani w logu; inny użytkownik nie widzi modelu (404).

### Task 2: Serwer — logowanie Google (wyłączone), paczka rozszerzenia
**Files:** Create `server/src/google.rs`, `server/src/rozszerzenie.rs`, `server/tests/google.rs`, `server/tests/rozszerzenie.rs`; Modify jak w Task 1 + `web/login.{html,js}`, `Dockerfile`
- [ ] Włączone tylko, gdy `GOOGLE_LOGIN=1` i są `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `APP_URL`. Wyłączone → 404 na trasach i brak przycisku (`/auth/config` → `google:false`).
- [ ] Kod autoryzacyjny + PKCE S256 + state + nonce; stan w podpisanym ciasteczku `opisfv_google` (HttpOnly, SameSite=Lax, 10 min, Path=/auth/google), jednorazowy.
- [ ] `id_token` bierzemy wprost z punktu tokenów Google po TLS; sprawdzamy `iss`, `aud`, `exp`, `nonce`, `email_verified`, domenę z `ALLOWED_EMAIL_DOMAIN`.
- [ ] Tylko istniejące aktywne konto się loguje. Inne → `/login?google=brak`. Hasło i akceptacja bez zmian.
- [ ] Ciasteczko sesji zostaje `SameSite=Strict`, więc callback zwraca stronę 200 z `<meta http-equiv="refresh" content="0;url=/">`, nie 303.
- [ ] `/rozszerzenie.zip` składa pliki z `EXT_DIR` (domyślnie `extension`), podmienia `__APP__` na origin z `APP_URL`; wymaga zalogowania.

### Task 3: Rozszerzenie
**Files:** Create `extension/{manifest.json,tlo.js,most.js,ziher.js,ziher-dane.js,ziher.css}`, `extension/testy/*`
- [ ] Przeniesienie całej funkcji `ziher_nakladka.user.js` bez utraty działania.
- [ ] Po zapisie wpisu powrót do książki; nieudana walidacja i ostrzeżenie ZiHeR zostają widoczne.
- [ ] Podział składki tylko z ustawień drużyny dla roku książki (K2 `druzyna`); brak ustawień = brak podziału. Następny numer pamiętany osobno dla książki, pusta książka → `1/RR`.
- [ ] Operacje K2, przycisk „Opisz FV” (K3) przy wydatkach.
- [ ] Testy na atrapie ZiHeR.

### Task 4: Moduły wyciągów (koordynator)
**Files:** Create `web/{wyciag,pdfmd,ukryj,uzgodnienie}.mjs`, `web/testy/*.test.mjs`

### Task 5: Pieczęć i szarość
**Files:** Create `web/pieczec.mjs`, `web/testy/pieczec.test.mjs`
- [ ] Czerwona l.p. w prawym górnym rogu pierwszej strony; reszta wszystkich stron w szarości, tekst zostaje tekstem.
- [ ] Działa przy `/Rotate` 0/90/180/270 i CropBox innym niż MediaBox.

### Task 6: Interfejs
**Files:** Create `web/{most.js,ziher.js,wyciagi.js,modele.js,pomoc-ai.mjs,rozszerzenie.html}`; Modify `web/{index.html,app.js,documents.js,style.css}`

### Task 7: KSeF API (wyłączone)
**Files:** Create `server/src/ksef.rs`, `server/tests/ksef.rs`

### Task 8: Dokumentacja, CI, przegląd całości
**Files:** Create `README.md`, `.env.example`; Modify `.github/workflows/obraz.yml`, `Dockerfile`

## Review Focus
1. Książka z filtrem okresu w ZiHeR: l.p. i wpisy muszą być z całego roku.
2. Ta sama kwota i data u kilku osób: niepewne dopasowanie to „uwaga”, nie zmiana.
3. Nazwisko złamane między wierszami PDF: nie może przejść przez ukrywanie.
4. Wpis zmieniony w ZiHeR po wczytaniu: konflikt, brak zapisu.
5. Przerwane grupowe zatwierdzanie: część zapisana, reszta czeka, bez duplikatów po ponowieniu.

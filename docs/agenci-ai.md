# Obsługa VATra przez agenta AI

Otwarta strona sama udostępnia narzędzia (WebMCP). Agent działa w Twojej zalogowanej karcie: nie ma osobnych kluczy ani dostępu do serwera.

## Włączenie (Claude Code)

1. Zamknij całkiem Chrome (150 lub nowszy) i uruchom go z `--enable-features=WebMCP`. Można też spróbować flagi `chrome://flags/#enable-webmcp-testing`.
2. Żeby agent mógł dołączyć do tej przeglądarki (Chrome 144+), włącz zdalne debugowanie w `chrome://inspect/#remote-debugging`.
3. Dodaj serwer [chrome-devtools-mcp](https://github.com/ChromeDevTools/chrome-devtools-mcp):

```sh
claude mcp add chrome-devtools -- npx -y chrome-devtools-mcp@latest --categoryExperimentalWebmcp --autoConnect
```

albo w `.mcp.json`:

```json
{ "mcpServers": { "chrome-devtools": { "command": "npx",
  "args": ["-y", "chrome-devtools-mcp@latest", "--categoryExperimentalWebmcp", "--autoConnect"] } } }
```

Na Windows, jeśli serwer się nie łączy, jako polecenie daj `cmd /c npx …`.

Zamiast `--autoConnect` można podać `--browserUrl http://127.0.0.1:9222`. Chrome 136+ otwiera port debugowania tylko razem z osobnym `--user-data-dir`; w tym profilu zaloguj się do VATra.

4. Otwórz VATra, zaloguj się i poproś agenta, np. „pokaż, czego brakuje w formularzu”. Agent używa `list_webmcp_tools` i `execute_webmcp_tool`.

Agent, który umie tylko wykonywać JavaScript na stronie (Claude in Chrome, Playwright), ma to samo w `window.vatra`: `window.vatra.narzedzia` i `await window.vatra.wywolaj("get_form")`. Flagi WebMCP nie są wtedy potrzebne.

Pod publicznym adresem, dopóki WebMCP nie jest dostępne dla wszystkich, Chrome wymaga tokenu origin trial (Chrome 149–162) po stronie serwera albo flagi z punktu 1. VATra tokenu nie wysyła, więc włącz flagę.

## Narzędzia

| Narzędzie | Co robi |
|---|---|
| `get_form` | stan formularza, suma, komunikat, kategorie, czego brakuje |
| `fill_form` | wpisuje wybrane pola i kategorie; przy błędzie nie zmienia niczego |
| `recognize_document` | „Odczytaj z AI”: dokument może trafić do modelu w chmurze; pytania zatwierdzasz Ty, a podgląd danych pojawia się tylko przy utajnianiu modelem lokalnym |
| `generate_pdf` | tworzy PDF i zapisuje opis w historii |
| `download_pdf` | pobiera gotowy PDF |
| `search_history`, `load_from_history` | szuka we własnej historii, wczytuje wpis |
| `search_invoices` | szuka numeru faktury w Twoim arkuszu |
| `clear_form` | zaczyna od nowa |
| `open_view` | otwiera dla Ciebie: ustawienia, modele, składki, konto, wyciągi, historię |

**Pliki** nie przechodzą przez WebMCP. Wybierz je sam albo niech agent użyje `upload_file` na przycisku „Wybierz plik” (pole `#file-input`). `upload_file` widzi domyślnie tylko katalog tymczasowy i katalogi udostępnione przez klienta; inne dodaje `--filesystemRoot`. Narożniki zdjęć paragonu zatwierdzasz Ty; do tego czasu narzędzia zmieniające odpowiadają „Trwa inna praca”.

## Czego narzędzia nie robią

Nie czytają ani nie zmieniają kluczy API i ustawień modeli, konta, hasła i panelu administratora. Nie zapisują do ZiHeR i nie zwracają treści wyciągów ani książki ZiHeR, bo ominęłoby to podgląd utajniania (formularz otwarty z ZiHeR zawiera to, co w nim widać).

**To nie jest zabezpieczenie przeglądarki.** Agent dołączony do Chrome (chrome-devtools-mcp, Claude in Chrome) może też klikać, czytać strony i wykonywać JavaScript, czyli zrobić to, co Ty. Dołączaj tylko agenta, któremu ufasz, najlepiej w osobnym profilu. Dostęp zawężają opcje `--no-javascript-evaluation` i `--allowedUrlPattern` (Chrome 149+).

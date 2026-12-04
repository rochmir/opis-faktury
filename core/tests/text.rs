//! Przypadki z legacy/tests: test_matheval, test_items, test_ocr (bez Tesseracta), test_buyers.

use opis_core::buyers::{find_nips, nip_valid, normalize_nip};
use opis_core::*;

#[test]
fn matheval() {
    for (input, want) in [
        ("5", "5,00"), ("5,5", "5,50"), ("10+5*2", "20,00"), ("(12+3)", "15,00"), ("100 / 4", "25,00"),
        ("12,50 + 2,50 zł", "15,00"), ("1.500,00", "1500,00"), ("1.234.567,89", "1234567,89"), ("2.5", "2,50"),
        ("nie dotyczy", "nie dotyczy"), ("..........", ".........."), ("", ""),
        ("__import__('os').system('echo hi')", "__import__('os').system('echo hi')"), ("2**10", "2**10"),
        ("1/0", "1/0"), ("007", "007"), ("5//2", "5//2"), ("-3+1", "-2,00"),
    ] {
        assert_eq!(eval_amount(input), want, "{input}");
    }
    let deep = "(".repeat(10_000);
    assert_eq!(eval_amount(&deep), deep);
    assert_eq!(to_amount("5"), "5,00");
    assert_eq!(to_amount("007"), "7,00");
    assert_eq!(to_amount("nie dotyczy"), "nie dotyczy");
    assert_eq!(to_float("10+5"), Some(15.0));
    assert_eq!(to_float("1.500,00"), Some(1500.0));
    assert_eq!(to_float("nie dotyczy"), None);
}

#[test]
fn amounts() {
    for (input, want) in [
        ("12,34", Some(1234)), ("12.34", Some(1234)), ("1 234,50", Some(123450)), ("-1,00", Some(-100)),
        ("1.234,50", Some(123450)), ("12,3O zł", Some(1230)), ("5", Some(500)), ("abc", None), ("", None),
    ] {
        assert_eq!(parse_amount(input), want, "{input}");
    }
    assert_eq!(fmt_amount(123450), "1234,50");
    assert_eq!(fmt_amount(0), "0,00");
    assert_eq!(fmt_amount(-100), "-1,00");
}

const BIEDRONKA: &str = "JERONIMO MARTINS POLSKA S.A.\nBiedronka nr 1234\nul. Przykładowa 5, 70-001 Szczecin\n\
NIP 779-10-11-327\n2026-10-08 14:32        #1234\nPARAGON FISKALNY\nChleb żytni 1 x3,49 3,49A\n\
MLEKO 2% 1L 2*2,99= 5,98 C\nRabat -1,00\nWoda 1,5L 1 szt. x 2,19 2,19 A\nJabłka Szampion\n\
0,452 x 4,99 2,26 C\nSPRZEDAŻ OPODATKOWANA A 9,62\nSuma PTU A 0,42\nSUMA PLN 12,92\nKarta płatnicza 12,92\n";

const LIDL: &str = "Lidl sp. z o.o. sp.k.\nPARAGON FISKALNY\nMasło extra 200g 6,49 B\nBułka kajzerka 1,20 A\n\
Szynka z indyka\n2 x 8,99 17,98 A\nOPUST Szynka -0,50 A\nSprzedaż opodatkowana B 6,49\nSUMA 25,17\n";

const ZABKA: &str = "Żabka Polska\nPARAGON FISKALNY\nHot dog klasyczny 1 x 6,9O 6,9OA\n\
Cola 0.5L 1 x 4.50 4.50 A\nBaton Snickers 1 x 3,2O 3,2O A\nSUMA PTU A 2,58\nSUMA 14,60\n";

const CASTORAMA: &str = "CASTORAMA POLSKA SP. Z O.O.\nPARAGON FISKALNY\nWkręty do drewna\n\
4x40 op. 100 szt 2 x 12,99 25,98 A\nFarba biała 5L 1 x 89,00 89,00 A\nTaśma malarska 1 x 1 234,50 1 234,50 A\n\
SPRZEDAŻ OPODATKOWANA A 1 349,48\nSUMA PLN 1 349,48\n";

const PALIWO: &str = "ORLEN S.A. Stacja 4567\nPARAGON FISKALNY\nON Verva 35,12 x 6,59 231,44 A\n\
Kawa latte 1 x 9,90 9,90 A\nSuma PTU A 45,10\nDO ZAPŁATY 241,34\n";

const FAKTURA_BRUTTO: &str = "<!-- strona 1 -->\nSprzedawca\nNazwa: Przykładowy Sprzedawca S.A.\nNIP: 1234567890\n\
Faktura podstawowa\nFV/1/2026\nPozycje\nFaktura wystawiona w cenach brutto w walucie PLN\n\
Lp Nazwa towaru lub usługi\nCena \njedn. \nbrutto\nIlość Miara Stawka \npodatku\nWartość \nsprzedaży \nbrutto\n\
Wartość \nsprzedaży \nVAT\nIndeks\n1 Usługi transportu kolejowego Bilet Nr: AB12345678 \n\
Warszawa Centr.-Świnoujście 518,15 1,00 szt 8% 518,15 38,38 AB1234567\n8\n\
2 Opłata dodatkowa 10,00 2,00 szt 23% 20,00 3,74 X1\nKwota należności ogółem:   538,15 PLN\n\
Podsumowanie stawek podatku\n";

const FAKTURA_NETTO: &str = "Lp Indeks | Nazwa Ilość Cena netto Wartość netto Stawka VAT\n\
1. F10B | Sztuczna krew 1 l 2 szt 34,59 69,18 23%\n2. K20 | Peruka 1 szt 100,00 100,00 23%\n\
Razem netto 169,18\nWartość brutto 208,09\n";

const FAKTURA_NVB: &str = "Lp Nazwa towaru Ilość j.m. Cena netto Wartość netto Stawka VAT Kwota VAT Wartość brutto\n\
1 Papier A4 5 ryza 20,00 100,00 23% 23,00 123,00\n2 Toner 1 szt 200,00 200,00 23% 46,00 246,00\n\
Razem: 300,00 69,00 369,00\nDo zapłaty: 369,00 PLN\n";

fn pairs(p: &Parsed) -> Vec<(&str, i64)> {
    p.items.iter().map(|i| (i.name.as_str(), i.amount)).collect()
}

fn names(p: &Parsed) -> Vec<&str> {
    p.items.iter().map(|i| i.name.as_str()).collect()
}

#[test]
fn receipts() {
    let p = parse_items(BIEDRONKA);
    assert_eq!(pairs(&p), [("Chleb żytni", 349), ("MLEKO 2% 1L", 498), ("Woda 1,5L", 219), ("Jabłka Szampion", 226)]);
    assert!(p.total == Some(1292) && p.consistent);
    assert!(p.items[1].raw.contains("Rabat"));

    let p = parse_items_kind(LIDL, Kind::Receipt);
    assert_eq!(pairs(&p), [("Masło extra 200g", 649), ("Bułka kajzerka", 120), ("Szynka z indyka", 1748)]);
    assert!(p.total == Some(2517) && p.consistent);

    let p = parse_items(ZABKA);
    assert_eq!(pairs(&p), [("Hot dog klasyczny", 690), ("Cola 0.5L", 450), ("Baton Snickers", 320)]);
    assert!(p.total == Some(1460) && p.consistent);

    let p = parse_items(CASTORAMA);
    assert_eq!(p.items[0].amount, 2598);
    assert!(p.items[0].name.starts_with("Wkręty do drewna 4x40"));
    assert_eq!(p.items[2].amount, 123450);
    assert!(p.total == Some(134948) && p.consistent);

    let p = parse_items(PALIWO);
    assert_eq!(pairs(&p), [("ON Verva", 23144), ("Kawa latte", 990)]);
    assert!(p.total == Some(24134) && p.consistent);

    let p = parse_items(&LIDL.replace("SUMA 25,17", "SUMA 30,00"));
    assert!(p.items.len() == 3 && p.total == Some(3000) && !p.consistent);

    let p = parse_items("");
    assert!(p.items.is_empty() && p.total.is_none() && !p.consistent);
    assert!(!parse_items("PARAGON FISKALNY\nSUMA PLN 5,00").consistent);
}

#[test]
fn invoices() {
    let p = parse_items(FAKTURA_BRUTTO);
    assert_eq!(
        pairs(&p),
        [("Usługi transportu kolejowego Bilet Nr: AB12345678 Warszawa Centr.-Świnoujście", 51815), ("Opłata dodatkowa", 2000)]
    );
    assert!(p.total == Some(53815) && p.consistent);

    let p = parse_items_kind(FAKTURA_NETTO, Kind::Invoice);
    assert_eq!(p.items[0].name, "Sztuczna krew 1 l");
    assert_eq!(p.items.iter().map(|i| i.amount).collect::<Vec<_>>(), [8509, 12300]);
    assert!(p.total == Some(20809) && p.consistent);

    let p = parse_items(FAKTURA_NVB);
    assert_eq!(p.items.iter().map(|i| i.amount).collect::<Vec<_>>(), [12300, 24600]);
    assert!(p.total == Some(36900) && p.consistent);
    assert!(parse_items(LIDL).consistent);
}

#[test]
fn json_shape() {
    let v = serde_json::to_value(parse_items(PALIWO)).unwrap();
    assert_eq!(v["total"], "241,34");
    assert_eq!(v["items"][1], serde_json::json!({"name": "Kawa latte", "amount": "9,90"}));
    assert_eq!(serde_json::to_string(&parse_items("")).unwrap(), r#"{"items":[],"total":null}"#);
}

#[test]
fn junk_lines() {
    for line in [
        "PTU A 23%", "PTU B 8%", "Suma PTU A", "SUMA PTU", "SUMA", "SUMA PLN", "RAZEM", "Razem PLN",
        "SPRZEDAŻ OPODATKOWANA A", "SPRZEDAZ OPODATK0WANA B", "SPRZEDAZ OPOOATKOWANA A", "Sprzedaż zwolniona",
        "DO ZAPŁATY", "Do zaplaty PLN", "RESZTA", "Reszta", "GOTÓWKA", "Gotowka", "KARTA", "Karta płatnicza",
        "KARTA KREDYTOWA", "PŁATNOŚĆ", "Płatność kartą", "WPŁATA", "NIP 123-456-78-90", "KASJER 3",
        "Kasjer: Anna", "NR SYS. 12345", "Nr sys 5", "PARAGON FISKALNY", "NIEFISKALNY", "5UMA PTU", "VAT 23%",
        "Forma płatności", "Zaokrąglenie",
    ] {
        assert!(is_junk_line(line), "{line}");
    }
    for line in [
        "Sumak mielony", "Vatrushka", "Karta podarunkowa", "Razem w drodze", "Reszta ciasta", "Ptasie mleczko",
        "Kasza gryczana", "Paragon papier do kasy", "Gotowane buraki", "Forma do ciasta", "Nip-nap zabawka",
        "Płatki owsiane", "Do zapalenia", "Sprzedawca mleka", "Mleko 2%",
    ] {
        assert!(!is_junk_line(line), "{line}");
    }
}

#[test]
fn junk_lines_in_parser() {
    let p = parse_items_kind(
        "SKLEP ABC\nPARAGON FISKALNY\nChleb 1 x3,49 3,49A\nMleko 2,99 C\nSPRZEDAZ OPOOATKOWANA A 9,62\n\
         PTU A 23% 1,80\n5UMA PTU 1,80\nSUMA PLN 6,48\nKarta płatnicza 6,48\nReszta 0,00\n",
        Kind::Receipt,
    );
    assert_eq!(names(&p), ["Chleb", "Mleko"]);
    assert!(p.total == Some(648) && p.consistent);

    let p = parse_items_kind(
        "Sumak mielony 5,00 A\nKarta podarunkowa 50,00 B\nVatrushka 4,00 A\nPTU A 23% 1,80\nSUMA 59,00\n",
        Kind::Receipt,
    );
    assert_eq!(names(&p), ["Sumak mielony", "Karta podarunkowa", "Vatrushka"]);
    assert!(p.consistent);
}

// --- numer paragonu ----------------------------------------------------------------------
/// Nagłówek + resztę paragonu (numer szukany jest w górnych 40% linii).
fn page(head: &str) -> String {
    format!("{head}{}", "\npozycja".repeat(10))
}

fn number(head: &str) -> (String, f64) {
    let r = find_receipt_number(&page(head));
    (r.number, r.confidence)
}

#[test]
fn receipt_number() {
    let (n, c) = number("SKLEP\nNIP 525-123-45-67\n2026-10-08 14:32 nr wydr. 123456");
    assert!(n == "123456" && c >= 0.8);
    assert_eq!(number("SKLEP\nNIP 5251234567\n2026-10-08 14:32 #1234").0, "1234");
    let (n, c) = number("NIP 525-123-45-67\nParagon nr 0042");
    assert!(n == "0042" && (c - 0.9).abs() <= 0.15);
    let (n, c) = number("NIP 525-123-45-67\n2026-10-08 0042");
    assert!(n == "0042" && c < 0.7);
    let none = (String::new(), 0.0);
    assert_eq!(number("NIP\n2026-10-08 14:32 525-123-45-67 00-950 12,34 5251234567"), none);
    assert_eq!(number("ul. Długa 25\nNIP 525-123-45-67\nNr dok. 777").0, "777");
    assert_eq!(number("NIP\n1234"), none);
    assert_eq!(find_receipt_number(&format!("{}\nnr wydr. 5555", page("NIP"))).number, "");
    assert_eq!(find_receipt_number("").number, "");
    let synthetic = "SKLEP SPOŻYWCZY \"ZIELONY\"\nul. Długa 12, 00-950 Warszawa\nNIP 525-123-45-67\n\
        2026-10-08 14:32 nr 1234\nPARAGON FISKALNY\nChleb żytni 1 x3,49 3,49A\nMLEKO 2% 1L 2*2,99= 5,98 C\n\
        Woda 1,5L 1 szt. x 2,19 2,19 A\nSPRZEDAŻ OPODATKOWANA A 11,66\nSUMA PLN 11,66";
    let r = find_receipt_number(&format!("<!-- zdjęcie 1 -->\n{synthetic}\n\n<!-- zdjęcie 2 -->\nx"));
    assert!(r.number == "1234" && r.confidence >= 0.7);
}

#[test]
fn merging() {
    let a = "Chleb 1 x3,49 3,49A\nMleko 2 x 2,99 5,98 C\nWoda 1,5L 2,19 A\nSer Gouda 8,99 B";
    let b = "Woda 1,5L 2,19 A\nSer Gouda 8,99 B\nMasło 6,49 C\nSUMA PLN 22,11";
    assert_eq!(merge_photos(&[a, b]), [a, "Masło 6,49 C\nSUMA PLN 22,11"]);
    let a = "Chleb żytni 1 x3,49 3,49A\nWoda 1,5L 1 szt. x 2,19 2,19 A\nSer żółty Gouda 8,99 B";
    let b = "Woda 1,5L 1 szt. x 2,l9 2,19 A\nSer żołty Gouda 8,99 B\nSUMA PLN 14,67";
    assert_eq!(merge_photos(&[a, b])[1], "SUMA PLN 14,67");
    for (a, b) in [("Chleb 3,49A\nMleko 5,98 C", "Woda 2,19 A\nSUMA PLN 11,66"), ("Chleb 3,49A\nRAZEM", "RAZEM\nSUMA PLN 3,49")] {
        assert_eq!(merge_photos(&[a, b]), [a, b]);
    }
    let a = "l1 pierwsza linia tekstu\nl2 druga linia tekstu";
    let b = "l2 druga linia tekstu\nl3 trzecia linia tekstu\nl4 czwarta linia tekstu";
    let c = "l3 trzecia linia tekstu\nl4 czwarta linia tekstu\nl5 piąta linia tekstu";
    assert_eq!(merge_photos(&[a, b, c]), [a, "l3 trzecia linia tekstu\nl4 czwarta linia tekstu", "l5 piąta linia tekstu"]);
}

// --- nabywca -----------------------------------------------------------------------------
fn make_nip(prefix: &str) -> String {
    let total: u32 = prefix.chars().zip([6, 5, 7, 2, 3, 4, 5, 6, 7]).map(|(d, w)| d.to_digit(10).unwrap() * w).sum();
    assert_ne!(total % 11, 10);
    format!("{prefix}{}", total % 11)
}

fn nip() -> String {
    make_nip("527123456")
}

fn buyer() -> Buyer {
    Buyer {
        name: "Związek Harcerstwa Rzeczypospolitej Chorągiew Przykładowa".into(),
        street: "ul. Felczaka 17/U1".into(),
        postal_code: "00-001".into(),
        city: "Warszawa".into(),
        nip: nip(),
    }
}

fn dashed(n: &str) -> String {
    format!("{}-{}-{}-{}", &n[..3], &n[3..6], &n[6..8], &n[8..])
}

fn invoice() -> String {
    format!(
        "Faktura VAT nr FV/12/2026\nSprzedawca: Sklep Testowy sp. z o.o., ul. Handlowa 5, 30-002 Kraków, NIP {}\n\
         Nabywca: ZHR Chorągiew Przykładowa\nul. Felczaka 17 / U1\n00-001 Warszawa\nNIP: PL {}\nRazem do zapłaty 100,00 PLN",
        dashed(&make_nip("774001122")),
        nip()
    )
}

fn ok(r: &BuyerCheck, field: &str) -> bool {
    r.checks.iter().find(|c| c.field == field).unwrap().ok
}

#[test]
fn nip_validation() {
    let n = nip();
    let last = n[9..].parse::<u32>().unwrap();
    assert!(nip_valid(&n) && !nip_valid(&format!("{}{}", &n[..9], (last + 1) % 10)));
    assert!(!nip_valid("123") && !nip_valid("abcdefghij"));
    assert_eq!(normalize_nip(&format!("PL 527-123-45-6{}", &n[9..])), n);
    assert!(find_nips("tel 5271234567890 kod").is_empty());
    assert_eq!(find_nips(&format!("NIP:{n}")).into_iter().collect::<Vec<_>>(), [n]);
}

#[test]
fn buyer_invoice() {
    let (b, text) = (buyer(), invoice());
    let check = |t: &str| check_buyer(t, &b, Source::Pdf);
    let r = check(&text);
    assert!(r.status == "ok" && r.checks.len() == 5 && r.checks.iter().all(|c| c.ok), "{r:?}");

    let r = check(&text.replace(&nip(), &make_nip("526987654")));
    assert!(r.status == "mismatch" && !ok(&r, "nip"));
    assert_eq!(r.message, "Na fakturze brakuje danych nabywcy: NIP.");

    let r = check(&text.replace("ul. Felczaka 17 / U1", "ul. Długa 3").replace("00-001 Warszawa", "31-000 Kraków"));
    assert!(r.status == "mismatch" && ok(&r, "nip"));
    assert!(!ok(&r, "street") && !ok(&r, "postal_code") && !ok(&r, "city"));
    assert!(r.message.contains("ulica i numer") && r.message.contains("kod pocztowy"));

    assert!(!ok(&check(&text.replace("17 / U1", "17 / U2")), "street"));
    assert!(!ok(&check(&text.replace("ZHR Chorągiew Przykładowa", "Jan Kowalski Usługi Budowlane")), "name"));
    assert_eq!(check("  \n ").status, "unknown");
    assert_eq!(check_buyer(&format!("NIP {}", nip()), &b, Source::Receipt).status, "unknown");
}

#[test]
fn buyer_receipt() {
    let (b, n) = (buyer(), nip());
    let receipt = |line: &str| {
        format!(
            "SKLEP SPOŻYWCZY\nNIP {}\nPARAGON FISKALNY\nChleb 1 x3,49 3,49A\n{line}\nSUMA PLN 3,49\n",
            make_nip("774001122")
        )
    };
    let check = |line: &str| check_buyer(&receipt(line), &b, Source::Receipt);
    assert_eq!(check(&format!("NIP nabywcy: {}", dashed(&n))).status, "ok");
    let ocr = if n.contains('0') { n.replacen('0', "O", 1) } else { n.replacen('1', "l", 1) };
    let r = check(&format!("NIP {ocr}"));
    assert!(r.status == "ok" && r.checks.len() == 1 && r.checks[0].field == "nip");
    for line in ["Dziękujemy za zakupy", ""] {
        let r = check(line);
        assert!(r.status == "mismatch" && r.message.contains("Na paragonie nie ma NIP nabywcy"));
    }
}

#[test]
fn similarity() {
    use opis_core::fuzz::*;
    assert_eq!(partial_ratio("abc", "xxabcxx"), 100.0);
    assert_eq!(token_set_ratio("b a", "a b c"), 100.0);
    assert!((ratio("kitten", "sitting") - 61.538).abs() < 0.01);
    // wzorzec dłuższy niż jedno słowo maszynowe
    let long = "abcdefghij".repeat(9);
    assert_eq!(ratio(&long, &long), 100.0);
}

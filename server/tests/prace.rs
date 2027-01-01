//! Praca AI w tle (`?tlo=1`), zatrzymanie i poziom myślenia modelu.

mod common;

use std::io::{Read, Write};
use std::sync::atomic::Ordering;
use std::time::Duration;

use common::*;
use opis_server::net::{Net, NetError, RealNet};
use serde_json::{Value, json};

const TEXT: &str = "Faktura FV/7/2026\nNamiot rodzinny 500,00";

fn gemini() -> Server {
    let s = server(&[("GEMINI_API_KEY", "tajny-klucz")]);
    *s.net.extract.lock().unwrap() = json!({"items": [{"name": "Namiot rodzinny", "amount": "500,00"}], "total": "500,00"});
    *s.net.number.lock().unwrap() = json!({"invoice_number": "FV/7/2026", "document_type": "faktura", "confidence": 0.95});
    *s.net.assign.lock().unwrap() = json!({"assignments": [{"index": 0, "category": "WYP", "confidence": 0.97}]});
    s
}

fn request(text: &str) -> Value {
    json!({"source": "pdf_text", "text": text, "items": [], "items_total": null})
}

async fn start(c: &mut Client<'_>) -> String {
    let r = c.post("/api/ai/categorize?tlo=1", request(TEXT)).await;
    assert_eq!(r.status, 200, "{}", r.text());
    format!("/api/ai/praca/{}", r.json()["praca"].as_str().unwrap())
}

async fn finish(c: &mut Client<'_>, path: &str) -> Value {
    for _ in 0..1000 {
        let d = c.get(path).await.json();
        if d["gotowe"] == true {
            return d;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    panic!("praca się nie skończyła");
}

async fn calls(s: &Server, n: usize) {
    for _ in 0..1000 {
        if s.net.calls.lock().unwrap().len() >= n {
            return;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    panic!("za mało zapytań do modelu");
}

#[tokio::test]
async fn praca_w_tle_pokazuje_etap_i_daje_ten_sam_wynik() {
    let s = gemini();
    let mut c = s.as_user(USER);
    let direct = c.post("/api/ai/categorize", request(TEXT)).await.json();
    assert_eq!((&direct["items"][0]["category"], &direct["document_number"]), (&json!("WYP"), &json!("FV/7/2026")));
    s.net.calls.lock().unwrap().clear();

    s.net.wstrzymaj.store(true, Ordering::SeqCst);
    let path = start(&mut c).await;
    // Pozycje i numer wychodzą razem: oba zapytania są w drodze, zanim wróci pierwsza odpowiedź.
    calls(&s, 2).await;
    let d = c.get(&path).await.json();
    assert_eq!(d, json!({"gotowe": false, "etap": "Model czyta pozycje i numer dokumentu"}));
    assert_eq!(s.as_user(ADMIN).get(&path).await.status, 404);
    s.as_user(ADMIN).delete(&path).await;
    assert_eq!(s.anon().get(&path).await.status, 401);
    s.net.wstrzymaj.store(false, Ordering::SeqCst);

    let d = finish(&mut c, &path).await;
    for field in ["items", "document_number", "total", "consistent"] {
        assert_eq!(d["wynik"][field], direct[field], "{field}");
    }
    assert_eq!(c.delete(&path).await.status, 200);
    assert_eq!(c.get(&path).await.status, 404);
}

#[tokio::test]
async fn blad_pracy_wraca_jako_dane() {
    let s = gemini();
    let mut c = s.as_user(USER);
    *s.net.fail.lock().unwrap() = true;
    let r = c.post("/api/ai/opis?tlo=1", json!({"haslo": "chleb", "kategoria": "ZYW"})).await;
    let path = format!("/api/ai/praca/{}", r.json()["praca"].as_str().unwrap());
    let d = finish(&mut c, &path).await;
    assert_eq!(d["blad"]["status"], 503);
    assert!(!d["blad"]["tresc"].as_str().unwrap().is_empty() && !d.to_string().contains("tajny-klucz"));
}

#[tokio::test]
async fn zatrzymanie_wstrzymuje_kolejne_zapytania() {
    let s = gemini();
    let mut c = s.as_user(USER);
    s.net.wstrzymaj.store(true, Ordering::SeqCst);
    let path = start(&mut c).await;
    calls(&s, 2).await;
    assert_eq!(c.delete(&path).await.status, 200);
    s.net.wstrzymaj.store(false, Ordering::SeqCst);
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(s.net.calls.lock().unwrap().len(), 2, "kategorie nie mogą już wyjść");
}

#[tokio::test]
async fn najwyzej_piec_prac_naraz() {
    let s = gemini();
    let mut c = s.as_user(USER);
    s.net.wstrzymaj.store(true, Ordering::SeqCst);
    for _ in 0..5 {
        start(&mut c).await;
    }
    let status = c.post("/api/ai/categorize?tlo=1", request(TEXT)).await.status;
    s.net.wstrzymaj.store(false, Ordering::SeqCst);
    assert_eq!(status, 429);
}

#[tokio::test]
async fn najnizszy_poziom_myslenia_i_pamiec_odrzuconego() {
    let s = gemini();
    let mut c = s.as_user(USER);
    let levels = |s: &Server| -> Vec<String> {
        let mut calls = s.net.calls.lock().unwrap();
        calls.drain(..).filter(|(u, _)| u.contains("generateContent")).map(|(_, b)| {
            assert!(b["generationConfig"].get("temperature").is_none());
            poziom(&b).to_string()
        }).collect()
    };
    assert_eq!(c.post("/api/ai/categorize", request(TEXT)).await.status, 200);
    assert_eq!(levels(&s), ["minimal"; 3]);

    s.net.bez_minimal.store(true, Ordering::SeqCst);
    let r = c.post("/api/ai/categorize", request(TEXT)).await.json();
    assert_eq!(r["items"][0]["category"], "WYP");
    assert!(levels(&s).contains(&"low".to_string()));
    assert_eq!(c.post("/api/ai/categorize", request(TEXT)).await.status, 200);
    assert_eq!(levels(&s), ["low"; 3]);
}

#[tokio::test]
async fn numer_czyta_tylko_brzegi_dlugiego_dokumentu() {
    let s = gemini();
    let long = format!("POCZATEK {} SRODEK {} KONIEC", "a ".repeat(6000), "b ".repeat(6000));
    assert_eq!(s.as_user(USER).post("/api/ai/categorize", request(&long)).await.status, 200);
    let sent = s.net.number_calls()[0]["contents"].to_string();
    assert!(sent.contains("POCZATEK") && sent.contains("KONIEC") && !sent.contains("SRODEK"));
    assert!(s.net.item_calls()[0]["contents"].to_string().contains("SRODEK"));
}

/// Limit dobowy poznaje się po treści odpowiedzi prawdziwego klienta.
#[test]
fn prawdziwy_klient_rozroznia_bledy_i_limit_dobowy() {
    for (status, body, expected) in [
        ("400 Bad Request", "{}", NetError::Status(400)),
        ("429 Too Many Requests", r#"{"quotaId":"GenerateRequestsPerMinutePerProjectPerModel"}"#, NetError::Status(429)),
        ("429 Too Many Requests", r#"{"quotaId":"GenerateRequestsPerDayPerProjectPerModel-FreeTier"}"#, NetError::LimitDobowy),
        ("429 Too Many Requests", r#"{"message":"Free-tier limit: You've reached your free limit for the hour."}"#, NetError::LimitGodzinowy),
    ] {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/m:generateContent", listener.local_addr().unwrap());
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let (mut seen, mut buf) = (Vec::new(), [0u8; 1024]);
            while !String::from_utf8_lossy(&seen).trim_end().ends_with('}') {
                let n = stream.read(&mut buf).unwrap();
                assert!(n > 0);
                seen.extend_from_slice(&buf[..n]);
            }
            let reply = format!("HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
            stream.write_all(reply.as_bytes()).unwrap();
        });
        assert_eq!(RealNet.gemini(&url, "k", &json!({"a": 1})), Err(expected));
        server.join().unwrap();
    }
}

//! Challenge tests for the egress gateway (FR-37): each must-refuse case, and the forwarding path.

mod support;

use pin_gateway::binding::{check_body, check_route, Target};
use pin_gateway::ticket::{canonical, Refusal, Ticket, Verifier};
use std::collections::HashMap;
use support::*;

const SEED: [u8; 32] = [7; 32];

fn target(ticket: &Ticket) -> String {
    format!("/{}{}", ticket.host, ticket.path)
}

/// @req FR-37 INV-08 INV-12
#[tokio::test]
async fn forwards_a_ticketed_request_injects_the_credential_and_streams_the_reply() {
    let signer = Signer::new(SEED);
    let upstream = FakeUpstream::start(Script::Stream).await;
    let port = gateway(&signer, vec![(upstream.host(), Some(SECRET), true)], None).await;
    let ticket = signer.ticket(&upstream.host());
    let token = signer.sign(&ticket);
    let headers = [
        ("pin-admission-ticket", token.as_str()),
        ("authorization", "Bearer app-supplied"),
        ("cookie", "session=app"),
        ("accept", "text/event-stream"),
    ];
    let mut stream = post(port, &target(&ticket), &headers, &body(512)).await;
    // The first event arrives while the upstream still holds the second one back: the reply streams through.
    let first = read_until(&mut stream, "data: first").await;
    assert!(first.starts_with("HTTP/1.1 200"), "{first}");
    assert!(first
        .contains("x-tap-configured-item-id: sha256:1111111111111111111111111111111111111111111111111111111111111111"));
    assert!(!first.contains("data: second"));
    upstream.release.notify_one();
    let rest = read_until(&mut stream, "[DONE]").await;
    assert!(rest.contains("data: second"));
    let sent = upstream.requests.lock().unwrap()[0].clone();
    assert!(sent.starts_with("POST /v1/chat/completions HTTP/1.1"), "{sent}");
    assert!(sent.contains(&format!("authorization: Bearer {SECRET}")));
    assert!(!sent.contains("app-supplied") && !sent.contains("session=app"));
    assert!(!sent.to_ascii_lowercase().contains("pin-admission-ticket"));
    assert!(sent.ends_with(&body(512)));
}

/// @req FR-37 INV-11 INV-12
#[tokio::test]
async fn a_request_without_a_ticket_is_refused_and_nothing_is_sent() {
    let signer = Signer::new(SEED);
    let upstream = FakeUpstream::start(Script::Stream).await;
    let port = gateway(&signer, vec![(upstream.host(), Some(SECRET), false)], None).await;
    let reply = exchange(port, &format!("/{}/v1/chat/completions", upstream.host()), &[], &body(10)).await;
    assert!(reply.starts_with("HTTP/1.1 403"), "{reply}");
    assert!(reply.contains("\"code\":\"missing\""));
    assert_eq!(upstream.count(), 0);
}

/// @req FR-37 INV-12
#[tokio::test]
async fn a_wrong_or_unlisted_host_is_refused() {
    let signer = Signer::new(SEED);
    let upstream = FakeUpstream::start(Script::Stream).await;
    let port = gateway(&signer, vec![(upstream.host(), Some(SECRET), false)], None).await;
    // Ticket for the listed host, request addressed elsewhere.
    let ticket = signer.ticket(&upstream.host());
    let token = signer.sign(&ticket);
    let reply =
        exchange(port, "/attacker.example/v1/chat/completions", &[("pin-admission-ticket", &token)], &body(10)).await;
    assert!(reply.contains("\"code\":\"host-mismatch\""), "{reply}");
    // A validly signed ticket for a host the gateway does not list.
    let ticket = signer.ticket("attacker.example");
    let token = signer.sign(&ticket);
    let reply = exchange(port, &target(&ticket), &[("pin-admission-ticket", &token)], &body(10)).await;
    assert!(reply.contains("\"code\":\"host-not-allowed\""), "{reply}");
    // A query string or another path is never admitted.
    let ticket = signer.ticket(&upstream.host());
    let token = signer.sign(&ticket);
    let reply =
        exchange(port, &format!("{}?x=1", target(&ticket)), &[("pin-admission-ticket", &token)], &body(10)).await;
    assert!(reply.contains("\"code\":\"path-mismatch\""), "{reply}");
    assert_eq!(upstream.count(), 0);
}

/// @req FR-37 INV-11
#[tokio::test]
async fn a_raised_max_tokens_or_an_oversized_body_is_refused() {
    let signer = Signer::new(SEED);
    let upstream = FakeUpstream::start(Script::Stream).await;
    let port = gateway(&signer, vec![(upstream.host(), Some(SECRET), false)], None).await;
    let ticket = signer.ticket(&upstream.host());
    let token = signer.sign(&ticket);
    let reply = exchange(port, &target(&ticket), &[("pin-admission-ticket", &token)], &body(513)).await;
    assert!(reply.contains("\"code\":\"max-tokens-exceeded\""), "{reply}");
    let ticket = Ticket { max_body_bytes: 64, ..signer.ticket(&upstream.host()) };
    let token = signer.sign(&ticket);
    let reply = exchange(port, &target(&ticket), &[("pin-admission-ticket", &token)], &body(10)).await;
    assert!(reply.starts_with("HTTP/1.1 413"), "{reply}");
    let ticket = signer.ticket(&upstream.host());
    let token = signer.sign(&ticket);
    let other_model = body(10).replace("synthetic-model", "bigger-model");
    let reply = exchange(port, &target(&ticket), &[("pin-admission-ticket", &token)], &other_model).await;
    assert!(reply.contains("\"code\":\"model-mismatch\""), "{reply}");
    assert_eq!(upstream.count(), 0);
}

/// @req FR-37 INV-11
#[tokio::test]
async fn a_body_that_names_a_member_twice_is_refused() {
    // serde_json keeps the last of two equal members, other parsers the first: the cap the gateway checked would
    // not be the cap the provider bills.
    let signer = Signer::new(SEED);
    let upstream = FakeUpstream::start(Script::Stream).await;
    let port = gateway(&signer, vec![(upstream.host(), Some(SECRET), false)], None).await;
    for twice in [
        r#"{"model":"synthetic-model","max_tokens":100000,"max_tokens":10}"#,
        r#"{"model":"bigger-model","max_tokens":10,"model":"synthetic-model"}"#,
        r#"{"model":"synthetic-model","max_tokens":10,"n":5,"\u006e":1}"#,
    ] {
        let ticket = signer.ticket(&upstream.host());
        assert_eq!(pin_gateway::binding::check_body(&ticket, twice.as_bytes()), Err(Refusal::BodyNotJson), "{twice}");
        let token = signer.sign(&ticket);
        let reply = exchange(port, &target(&ticket), &[("pin-admission-ticket", &token)], twice).await;
        assert!(reply.contains("\"code\":\"body-not-json\""), "{reply}");
    }
    let ticket = signer.ticket(&upstream.host());
    assert_eq!(pin_gateway::binding::check_body(&ticket, body(10).as_bytes()), Ok(()));
    assert_eq!(pin_gateway::binding::check_body(&ticket, b"[1]"), Err(Refusal::BodyNotJson));
    assert_eq!(upstream.count(), 0);
}

/// @req FR-37 INV-12
#[tokio::test]
async fn a_redirect_from_the_provider_is_not_followed_or_relayed() {
    let signer = Signer::new(SEED);
    let elsewhere = FakeUpstream::start(Script::Stream).await;
    let upstream =
        FakeUpstream::start(Script::Redirect(format!("http://{}/v1/chat/completions", elsewhere.host()))).await;
    let port =
        gateway(&signer, vec![(upstream.host(), Some(SECRET), false), (elsewhere.host(), Some(SECRET), false)], None)
            .await;
    let ticket = signer.ticket(&upstream.host());
    let token = signer.sign(&ticket);
    let reply = exchange(port, &target(&ticket), &[("pin-admission-ticket", &token)], &body(10)).await;
    assert!(reply.starts_with("HTTP/1.1 502"), "{reply}");
    assert!(reply.contains("\"code\":\"redirect-refused\""));
    assert!(!reply.to_ascii_lowercase().contains("location:"));
    assert_eq!(upstream.count(), 1);
    assert_eq!(elsewhere.count(), 0);
}

/// @req FR-37 INV-11 INV-12
#[tokio::test]
async fn a_replayed_ticket_is_refused() {
    let signer = Signer::new(SEED);
    let upstream = FakeUpstream::start(Script::Stream).await;
    let port = gateway(&signer, vec![(upstream.host(), Some(SECRET), false)], None).await;
    let ticket = signer.ticket(&upstream.host());
    let token = signer.sign(&ticket);
    let mut first = post(port, &target(&ticket), &[("pin-admission-ticket", &token)], &body(10)).await;
    assert!(read_until(&mut first, "data: first").await.starts_with("HTTP/1.1 200"));
    upstream.release.notify_one();
    let reply = exchange(port, &target(&ticket), &[("pin-admission-ticket", &token)], &body(10)).await;
    assert!(reply.contains("\"code\":\"replayed\""), "{reply}");
    assert_eq!(upstream.count(), 1);
}

/// @req FR-37 INV-11 INV-12
#[tokio::test]
async fn an_expired_not_yet_valid_or_overlong_ticket_is_refused() {
    let signer = Signer::new(SEED);
    let upstream = FakeUpstream::start(Script::Stream).await;
    let late: fn() -> u64 = || now() + 36;
    let port = gateway(&signer, vec![(upstream.host(), Some(SECRET), false)], Some(late)).await;
    let ticket = signer.ticket(&upstream.host());
    let reply = exchange(port, &target(&ticket), &[("pin-admission-ticket", &signer.sign(&ticket))], &body(10)).await;
    assert!(reply.contains("\"code\":\"expired\""), "{reply}");
    let early = Ticket { iat: now() + 60, exp: now() + 90, ..signer.ticket(&upstream.host()) };
    let reply = exchange(port, &target(&early), &[("pin-admission-ticket", &signer.sign(&early))], &body(10)).await;
    assert!(reply.contains("\"code\":\"not-yet-valid\""), "{reply}");
    let long = Ticket { exp: now() + 3600, ..signer.ticket(&upstream.host()) };
    let reply = exchange(port, &target(&long), &[("pin-admission-ticket", &signer.sign(&long))], &body(10)).await;
    assert!(reply.contains("\"code\":\"ttl-too-long\""), "{reply}");
    assert_eq!(upstream.count(), 0);
}

/// @req FR-37 INV-08 INV-11
#[tokio::test]
async fn a_foreign_key_a_tampered_ticket_or_a_missing_reservation_is_refused() {
    let signer = Signer::new(SEED);
    let upstream = FakeUpstream::start(Script::Stream).await;
    let port = gateway(&signer, vec![(upstream.host(), Some(SECRET), true)], None).await;
    let stranger = Signer::new([9; 32]);
    let ticket = Ticket { kid: stranger.kid.clone(), ..signer.ticket(&upstream.host()) };
    let reply = exchange(port, &target(&ticket), &[("pin-admission-ticket", &stranger.sign(&ticket))], &body(10)).await;
    assert!(reply.contains("\"code\":\"unknown-key\""), "{reply}");
    let forged = stranger.sign(&signer.ticket(&upstream.host()));
    let reply = exchange(port, &target(&ticket), &[("pin-admission-ticket", &forged)], &body(10)).await;
    assert!(reply.contains("\"code\":\"bad-signature\""), "{reply}");
    let free = Ticket { reservation: None, ..signer.ticket(&upstream.host()) };
    let reply = exchange(port, &target(&free), &[("pin-admission-ticket", &signer.sign(&free))], &body(10)).await;
    assert!(reply.contains("\"code\":\"reservation-required\""), "{reply}");
    assert_eq!(upstream.count(), 0);
}

/// @req FR-37 INV-11
#[test]
fn every_output_bound_in_the_body_is_held_to_the_ticket() {
    let ticket = Signer::new(SEED).ticket("provider.example");
    let check = |rest: &str| {
        pin_gateway::binding::check_body(&ticket, format!(r#"{{"model":"synthetic-model"{rest}}}"#).as_bytes())
    };
    assert_eq!(check(r#","max_tokens":512"#), Ok(()));
    assert_eq!(check(r#","max_tokens":512,"max_completion_tokens":512,"n":1"#), Ok(()));
    assert_eq!(check(""), Err(Refusal::MaxTokensMissing));
    assert_eq!(check(r#","max_tokens":"512""#), Err(Refusal::MaxTokensMissing));
    assert_eq!(check(r#","max_completion_tokens":512"#), Err(Refusal::MaxTokensMissing));
    for over in ["0", "-1", "513", "1e1", "5.5", "18446744073709551616"] {
        assert_eq!(check(&format!(r#","max_tokens":{over}"#)), Err(Refusal::MaxTokensExceeded), "{over}");
    }
    assert_eq!(check(r#","max_tokens":512,"max_completion_tokens":513"#), Err(Refusal::MaxTokensExceeded));
    for n in ["2", "0", "\"1\"", "null"] {
        assert_eq!(check(&format!(r#","max_tokens":512,"n":{n}"#)), Err(Refusal::SeveralChoices), "{n}");
    }
}

/// @req FR-37 INV-11 INV-12
#[test]
fn the_time_window_ends_at_the_skew_and_a_nonce_is_remembered_until_then() {
    let signer = Signer::new(SEED);
    let verifier = Verifier::new(HashMap::from([(signer.kid.clone(), signer.public_key())]), 2, 0);
    let fresh = || signer.ticket("provider.example");
    let at = |ticket: &Ticket, now: u64| verifier.verify(Some(&signer.sign(ticket)), now).map(|_| ());
    // exp = iat + 30, skew 5: valid from iat - 5 up to and including exp + 4.
    let ticket = fresh();
    assert_eq!(at(&ticket, ticket.iat - 6), Err(Refusal::NotYetValid));
    assert_eq!(at(&ticket, ticket.exp + 5), Err(Refusal::Expired));
    // A refusal on time did not use the ticket up; its first valid presentation does, until it cannot verify.
    assert_eq!(at(&ticket, ticket.iat - 5), Ok(()));
    assert_eq!(at(&ticket, ticket.exp + 4), Err(Refusal::Replayed));
    let last_second = fresh();
    assert_eq!(at(&last_second, last_second.exp + 4), Ok(()));
    // Two nonces fill this cache: a third ticket is refused, not let through, until the others have expired.
    let third = fresh();
    assert_eq!(at(&third, third.iat), Err(Refusal::ReplayCacheFull));
    assert_eq!(at(&third, third.exp + 4), Err(Refusal::ReplayCacheFull));
    let later = Ticket { iat: third.iat + 60, exp: third.iat + 90, ..fresh() };
    assert_eq!(at(&later, later.iat), Ok(()));
    assert_eq!(at(&Ticket { exp: ticket.iat, ..fresh() }, ticket.iat), Err(Refusal::TtlTooLong));
    assert_eq!(at(&Ticket { exp: ticket.iat + 121, ..fresh() }, ticket.iat), Err(Refusal::TtlTooLong));
}

/// @req FR-37 INV-11 INV-12
#[test]
fn a_restarted_verifier_refuses_every_ticket_its_predecessor_could_have_accepted() {
    let signer = Signer::new(SEED);
    let keys = || HashMap::from([(signer.kid.clone(), signer.public_key())]);
    let at =
        |verifier: &Verifier, ticket: &Ticket, now: u64| verifier.verify(Some(&signer.sign(ticket)), now).map(|_| ());
    let issued = |iat: u64| Ticket { iat, exp: iat + 30, ..signer.ticket("provider.example") };
    let before = Verifier::new(keys(), 10, 1_000);
    let captured = issued(1_010);
    assert_eq!(at(&before, &captured, 1_010), Ok(()));
    assert_eq!(at(&before, &captured, 1_011), Err(Refusal::Replayed));
    // Restart at 1_012: the nonce memory is empty, but the captured ticket is still inside its validity window.
    let after = Verifier::new(keys(), 10, 1_012);
    assert_eq!(after.first_accepted_iat(), 1_018);
    assert_eq!(at(&after, &captured, 1_013), Err(Refusal::IssuedBeforeStart));
    // An issuer clock up to the allowed skew ahead: still before the start as far as this process can tell.
    assert_eq!(at(&after, &issued(1_017), 1_013), Err(Refusal::IssuedBeforeStart));
    // The first ticket that no earlier process can have seen, and single use from then on.
    let fresh = issued(1_018);
    assert_eq!(at(&after, &fresh, 1_018), Ok(()));
    assert_eq!(at(&after, &fresh, 1_019), Err(Refusal::Replayed));
}

/// @req FR-37 INV-11 INV-12
#[tokio::test]
async fn a_ticket_issued_before_the_gateway_started_is_refused_on_the_wire() {
    let signer = Signer::new(SEED);
    let upstream = FakeUpstream::start(Script::Stream).await;
    // A gateway that has just (re)started: the ticket was minted in the same second, possibly for its predecessor.
    let port = gateway_started(&signer, vec![(upstream.host(), Some(SECRET), true)], None, now()).await;
    let ticket = signer.ticket(&upstream.host());
    let reply = exchange(port, &target(&ticket), &[("pin-admission-ticket", &signer.sign(&ticket))], &body(10)).await;
    assert!(reply.starts_with("HTTP/1.1 403"), "{reply}");
    assert!(reply.contains("\"code\":\"issued-before-start\""), "{reply}");
    assert_eq!(upstream.count(), 0);
}

/// @req FR-37 INV-11
#[test]
fn a_payload_that_is_altered_or_not_in_canonical_form_is_refused() {
    use base64::engine::general_purpose::URL_SAFE_NO_PAD;
    use base64::Engine;
    let signer = Signer::new(SEED);
    let verifier = Verifier::new(HashMap::from([(signer.kid.clone(), signer.public_key())]), 10, 0);
    let ticket = signer.ticket("provider.example");
    let token = signer.sign(&ticket);
    let signature = token.rsplit('.').next().unwrap();
    let text = canonical(&ticket);
    let with = |payload: String| format!("pin-at1.{}.{signature}", URL_SAFE_NO_PAD.encode(payload));
    let verify = |token: &str| verifier.verify(Some(token), ticket.iat);
    // A raised cap under the original signature.
    let raised = text.replace("\"maxTokens\":512", "\"maxTokens\":999");
    assert_ne!(raised, text);
    assert_eq!(verify(&with(raised)), Err(Refusal::BadSignature));
    // The same fields in another byte form: refused before the signature is even looked at.
    assert_eq!(verify(&with(text.replace("\"turn\":1", "\"turn\": 1"))), Err(Refusal::NonCanonical));
    assert_eq!(verify(&with(text.replace("\"turn\":1", "\"turn\":1.0"))), Err(Refusal::Malformed));
    assert_eq!(verify(&with(text.replace("\"v\":1}", "\"v\":1,\"x\":1}"))), Err(Refusal::Malformed));
    assert_eq!(verify(&with(text.replace("\"v\":1}", "\"v\":1,\"v\":1}"))), Err(Refusal::Malformed));
    assert_eq!(verify(&with(text.replace("\"v\":1}", "\"v\":2}"))), Err(Refusal::Malformed));
    assert_eq!(verify(&format!("{token}.")), Err(Refusal::Malformed));
    assert_eq!(verify(&token.replacen("pin-at1", "pin-at2", 1)), Err(Refusal::Malformed));
    // None of the refusals burned the nonce.
    assert_eq!(verify(&token), Ok(ticket));
}

/// @req FR-37 INV-11 INV-12
#[test]
fn the_rust_verifier_reproduces_the_shared_known_answer_vector() {
    let vector: serde_json::Value =
        serde_json::from_str(include_str!("../../../docs/architecture/admission-ticket-vector.json")).unwrap();
    let raw: Vec<u8> = (0..32)
        .map(|i| u8::from_str_radix(&vector["publicKeyHex"].as_str().unwrap()[2 * i..2 * i + 2], 16).unwrap())
        .collect();
    let kid = pin_gateway::config::key_id(&spki(&raw));
    assert_eq!(kid, vector["fields"]["kid"].as_str().unwrap());
    let verifier = Verifier::new(HashMap::from([(kid, raw)]), 10, 0);
    let iat = vector["fields"]["iat"].as_u64().unwrap();
    let ticket = verifier.verify(vector["token"].as_str(), iat + 1).unwrap();
    assert_eq!(canonical(&ticket), vector["canonical"].as_str().unwrap());
    assert_eq!(ticket.max_tokens, 8192);
    assert_eq!(verifier.verify(vector["token"].as_str(), iat + 1), Err(Refusal::Replayed));
    // The TypeScript signer with the vector's seed produced this token; the Rust signer must agree byte for byte.
    let seed: Vec<u8> = (0..32)
        .map(|i| u8::from_str_radix(&vector["privateKeySeedHex"].as_str().unwrap()[2 * i..2 * i + 2], 16).unwrap())
        .collect();
    let signer = Signer::new(seed.try_into().unwrap());
    assert_eq!(signer.sign(&ticket), vector["token"].as_str().unwrap());
}

/// @req FR-37 INV-11 INV-12
#[test]
fn request_bodies_are_judged_like_the_typescript_check_on_the_shared_cases() {
    let vector: serde_json::Value =
        serde_json::from_str(include_str!("../../../docs/architecture/admission-ticket-vector.json")).unwrap();
    let ticket: Ticket = serde_json::from_value(vector["fields"].clone()).unwrap();
    let cases = vector["requestBodies"].as_array().unwrap();
    assert!(cases.len() >= 10);
    for case in cases {
        let name = case["name"].as_str().unwrap();
        let bytes = match case["bodyHex"].as_str() {
            Some(hex) => (0..hex.len() / 2).map(|i| u8::from_str_radix(&hex[2 * i..2 * i + 2], 16).unwrap()).collect(),
            None => case["body"].as_str().unwrap().as_bytes().to_vec(),
        };
        let verdict = check_body(&ticket, &bytes).err().map(Refusal::reason);
        assert_eq!(verdict, case["refusal"].as_str(), "{name}");
    }
}

/// @req FR-37 INV-11 INV-12
#[test]
fn the_shared_request_table_is_judged_as_the_typescript_verifier_judges_it() {
    let vector: serde_json::Value =
        serde_json::from_str(include_str!("../../../docs/architecture/admission-ticket-vector.json")).unwrap();
    let raw: Vec<u8> = (0..32)
        .map(|i| u8::from_str_radix(&vector["publicKeyHex"].as_str().unwrap()[2 * i..2 * i + 2], 16).unwrap())
        .collect();
    let kid = pin_gateway::config::key_id(&spki(&raw));
    let verifier = Verifier::new(HashMap::from([(kid, raw)]), 10, 0);
    let ticket = verifier.verify(vector["token"].as_str(), vector["fields"]["iat"].as_u64().unwrap() + 1).unwrap();
    for case in vector["requests"]["cases"].as_array().unwrap() {
        let text = |key: &str, fallback: &str| case[key].as_str().unwrap_or(fallback).to_string();
        let host = text("host", &ticket.host);
        let path = text("path", &ticket.path);
        let method = text("method", &ticket.method);
        let padding = " ".repeat(case["padSpaces"].as_u64().unwrap_or(0) as usize);
        let body = format!("{}{}", case["body"].as_str().unwrap(), padding);
        let verdict = Target::parse(&format!("/{host}{path}"))
            .and_then(|target| check_route(&ticket, &method, &target))
            .and_then(|_| check_body(&ticket, body.as_bytes()));
        let reason = verdict.map(|_| "ok").unwrap_or_else(|refusal| refusal.reason());
        assert_eq!(reason, case["expect"].as_str().unwrap(), "{}", case["name"]);
    }
}

/// @req FR-37 INV-08
#[tokio::test]
async fn health_reports_only_the_trusted_key_ids_and_contacts_no_upstream() {
    let signer = Signer::new(SEED);
    let upstream = FakeUpstream::start(Script::Stream).await;
    let port = gateway(&signer, vec![(upstream.host(), Some(SECRET), false)], None).await;
    let mut stream = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    tokio::io::AsyncWriteExt::write_all(
        &mut stream,
        b"GET /healthz HTTP/1.1\r\nhost: gateway\r\nconnection: close\r\n\r\n",
    )
    .await
    .unwrap();
    let reply = read_until(&mut stream, "\u{0}never").await;
    assert!(reply.starts_with("HTTP/1.1 200"), "{reply}");
    assert!(reply.contains(&format!("\"ticketKeys\":[\"{}\"]", signer.kid)));
    assert!(!reply.contains(SECRET));
    assert_eq!(upstream.count(), 0);
}

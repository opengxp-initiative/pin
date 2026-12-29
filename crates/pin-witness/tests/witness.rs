//! Challenge tests for the witness control (FR-36): it signs only verified extensions of what it signed before,
//! refuses everything else without writing, and keeps that knowledge across restarts in a log it can prove.
use std::fs;

use ed25519_dalek::SigningKey;
use pin_chain::{link_hash, open_anchor, Head, Link, Trigger, GENESIS};
use pin_witness::log::HeadLog;
use pin_witness::witness::{AnchorRequest, Refusal, Witness};
use tempfile::TempDir;

fn key() -> SigningKey {
    SigningKey::from_bytes(&[42; 32])
}

fn chain(payloads: &[&str]) -> Vec<Link> {
    let mut prev = GENESIS.to_string();
    payloads
        .iter()
        .enumerate()
        .map(|(i, payload)| {
            let hash = link_hash(&prev, payload);
            let link = Link {
                seq: (i as u64 + 1) * 2,
                prev_hash: prev.clone(),
                hash: hash.clone(),
                payload: payload.to_string(),
            };
            prev = hash;
            link
        })
        .collect()
}

fn request(links: &[Link], from: usize, to: usize) -> AnchorRequest {
    let tip = &links[to - 1];
    AnchorRequest {
        workspace: "demo".into(),
        tenant: "demo-org".into(),
        trigger: Trigger::Scheduled,
        head: Head { seq: tip.seq, hash: tip.hash.clone() },
        segment: links[from..to].to_vec(),
    }
}

fn witness(dir: &TempDir) -> Witness {
    Witness::new(key(), HeadLog::open(dir.path(), &key().verifying_key()).unwrap(), None)
}

fn log_lines(dir: &TempDir) -> usize {
    let path = dir.path().join(format!("heads-{}.jsonl", pin_chain::key_id(&key().verifying_key())));
    fs::read_to_string(path).unwrap_or_default().lines().count()
}

fn code(result: Result<pin_chain::SignedAnchor, Refusal>) -> &'static str {
    result.map(|_| "signed").unwrap_or_else(|r| r.code())
}

const EVENTS: [&str; 6] = [
    r#"{"type":"workspace.created"}"#,
    r#"{"type":"a"}"#,
    r#"{"type":"b"}"#,
    r#"{"type":"c"}"#,
    r#"{"type":"d"}"#,
    r#"{"type":"e"}"#,
];

/// @req FR-36 FR-04 INV-07
#[test]
fn a_valid_segment_is_signed_logged_and_verifiable() {
    let dir = TempDir::new().unwrap();
    let w = witness(&dir);
    let links = chain(&EVENTS);
    let first = w.anchor(request(&links, 0, 3)).unwrap();
    let statement = open_anchor(&first, &key().verifying_key()).unwrap();
    assert_eq!(
        (statement.seq, statement.hash.as_str(), statement.tenant.as_str()),
        (6, links[2].hash.as_str(), "demo-org")
    );
    assert_eq!(statement.key_id, pin_chain::key_id(&key().verifying_key()));
    assert!(statement.anchored_at.ends_with('Z') && statement.anchored_at.len() == 24, "{}", statement.anchored_at);
    let second = w.anchor(request(&links, 3, 6)).unwrap();
    assert_eq!(open_anchor(&second, &key().verifying_key()).unwrap().seq, 12);
    assert_eq!(log_lines(&dir), 2);
}

/// @req FR-36 INV-07
#[test]
fn a_non_extending_head_is_refused_and_nothing_is_written() {
    let dir = TempDir::new().unwrap();
    let w = witness(&dir);
    let links = chain(&EVENTS);
    w.anchor(request(&links, 0, 3)).unwrap();
    // Skips event 4..: starts after a gap, so it does not link to the signed head.
    assert_eq!(code(w.anchor(request(&links, 4, 6))), "not-extending");
    // First contact for another workspace without its genesis event.
    let mut other = request(&links, 1, 3);
    other.workspace = "other".into();
    assert_eq!(code(w.anchor(other)), "not-from-genesis");
    // The proposed head is not where the segment ends.
    let mut wrong_head = request(&links, 3, 5);
    wrong_head.head = Head { seq: links[5].seq, hash: links[5].hash.clone() };
    assert_eq!(code(w.anchor(wrong_head)), "head-mismatch");
    assert_eq!(log_lines(&dir), 1);
}

/// @req FR-36 INV-07 FR-04
#[test]
fn a_fork_of_signed_history_is_refused() {
    let dir = TempDir::new().unwrap();
    let w = witness(&dir);
    let links = chain(&EVENTS);
    w.anchor(request(&links, 0, 3)).unwrap();
    // A DBA rewrites event 2 and recomputes every later hash: internally consistent, different history.
    let mut rewritten = EVENTS;
    rewritten[1] = r#"{"type":"a","rewritten":true}"#;
    let forked = chain(&rewritten);
    assert_eq!(code(w.anchor(request(&forked, 0, 6))), "fork");
    assert_eq!(code(w.anchor(request(&forked, 0, 3))), "fork");
    assert_eq!(code(w.anchor(request(&forked, 3, 6))), "not-extending");
    // Truncation to an earlier head is refused as stale.
    assert_eq!(code(w.anchor(request(&links, 0, 2))), "stale");
    assert_eq!(log_lines(&dir), 1);
}

/// @req FR-36 INV-07
#[test]
fn a_replayed_request_is_refused() {
    let dir = TempDir::new().unwrap();
    let w = witness(&dir);
    let links = chain(&EVENTS);
    w.anchor(request(&links, 0, 3)).unwrap();
    assert_eq!(code(w.anchor(request(&links, 0, 3))), "replay");
    assert_eq!(code(w.anchor(request(&links, 2, 3))), "replay");
    assert_eq!(log_lines(&dir), 1);
}

/// @req FR-36 INV-07
#[test]
fn a_corrupted_segment_is_refused() {
    let dir = TempDir::new().unwrap();
    let w = witness(&dir);
    let links = chain(&EVENTS);
    w.anchor(request(&links, 0, 3)).unwrap();
    let mut tampered = request(&links, 3, 6);
    tampered.segment[1].payload.push(' ');
    let refused = w.anchor(tampered).unwrap_err();
    assert_eq!((refused.code(), refused.status()), ("corrupt-segment", 422));
    let mut unlinked = request(&links, 3, 6);
    unlinked.segment[2].prev_hash = links[3].hash.clone();
    unlinked.segment[2].hash = link_hash(&unlinked.segment[2].prev_hash, &unlinked.segment[2].payload);
    unlinked.head.hash = unlinked.segment[2].hash.clone();
    assert_eq!(code(w.anchor(unlinked)), "corrupt-segment");
    assert_eq!(log_lines(&dir), 1);
}

/// @req FR-36 INV-07
#[test]
fn a_workspace_cannot_change_tenant_and_ids_must_be_printable() {
    let dir = TempDir::new().unwrap();
    let w = witness(&dir);
    let links = chain(&EVENTS);
    w.anchor(request(&links, 0, 3)).unwrap();
    let mut moved = request(&links, 3, 6);
    moved.tenant = "other-org".into();
    assert_eq!(code(w.anchor(moved)), "tenant-mismatch");
    let mut control = request(&links, 3, 6);
    control.workspace = "demo\n".into();
    assert_eq!(code(w.anchor(control)), "malformed");
}

/// @req FR-36 INV-07
#[test]
fn the_witness_remembers_signed_heads_across_restarts() {
    let dir = TempDir::new().unwrap();
    let links = chain(&EVENTS);
    witness(&dir).anchor(request(&links, 0, 3)).unwrap();
    let restarted = witness(&dir);
    assert_eq!(restarted.last("demo").unwrap().head.seq, 6);
    assert_eq!(code(restarted.anchor(request(&links, 0, 3))), "replay");
    let mut rewritten = EVENTS;
    rewritten[0] = r#"{"type":"workspace.created","by":"mallory"}"#;
    assert_eq!(code(restarted.anchor(request(&chain(&rewritten), 0, 6))), "fork");
    restarted.anchor(request(&links, 3, 6)).unwrap();
    drop(restarted);
    assert_eq!(witness(&dir).entries(), 2);
}

/// @req FR-36 INV-07
#[test]
fn a_second_witness_on_the_same_head_log_does_not_start() {
    // Two processes with one log would each sign from their own memory: the second could sign a fork of what the
    // first signed after it started.
    let dir = TempDir::new().unwrap();
    let links = chain(&EVENTS);
    let first = witness(&dir);
    let error = HeadLog::open(dir.path(), &key().verifying_key()).err().expect("the log is in use");
    assert!(error.contains("another witness"), "{error}");
    first.anchor(request(&links, 0, 3)).unwrap();
    drop(first);
    assert_eq!(witness(&dir).entries(), 1);
}

/// @req FR-36 INV-07
#[test]
fn a_tampered_or_torn_head_log_stops_the_witness() {
    let dir = TempDir::new().unwrap();
    let links = chain(&EVENTS);
    let w = witness(&dir);
    w.anchor(request(&links, 0, 3)).unwrap();
    w.anchor(request(&links, 3, 6)).unwrap();
    drop(w);
    let path = dir.path().join(format!("heads-{}.jsonl", pin_chain::key_id(&key().verifying_key())));
    let text = fs::read_to_string(&path).unwrap();
    // Dropping the newest entry is undetectable from the file alone, but the remaining log is still consistent;
    // what must fail is any edit, reorder or torn write.
    let lines: Vec<&str> = text.lines().collect();
    for broken in [
        format!("{}\n{}\n", lines[1], lines[0]),
        format!("{}\n", lines[1]),
        text.replacen("\"seq\\\":6", "\"seq\\\":8", 1),
        text.trim_end().to_string(),
    ] {
        fs::write(&path, &broken).unwrap();
        assert!(HeadLog::open(dir.path(), &key().verifying_key()).is_err(), "accepted: {broken}");
    }
    let other_key = SigningKey::from_bytes(&[1; 32]);
    fs::write(&path, &text).unwrap();
    // A different key neither appends to this log nor starts from an empty memory beside it: without a recorded
    // hand-over (tests/rotation.rs) it does not open at all, and this log is left as it was.
    let refused = HeadLog::open(dir.path(), &other_key.verifying_key()).err().unwrap();
    assert!(refused.contains("pin-witness rotate"), "{refused}");
    assert_eq!(fs::read_to_string(&path).unwrap(), text);
    assert!(HeadLog::open(dir.path(), &key().verifying_key()).is_ok());
}

/// @req FR-36 INV-07
#[test]
fn the_log_starts_at_genesis_and_a_log_whose_heads_do_not_grow_is_refused() {
    use pin_chain::anchor::{AnchorStatement, STATEMENT_TYPE};
    let dir = TempDir::new().unwrap();
    let links = chain(&EVENTS);
    witness(&dir).anchor(request(&links, 0, 3)).unwrap();
    let path = dir.path().join(format!("heads-{}.jsonl", pin_chain::key_id(&key().verifying_key())));
    let first: serde_json::Value =
        serde_json::from_str(fs::read_to_string(&path).unwrap().lines().next().unwrap()).unwrap();
    assert_eq!((first["n"].as_u64(), first["prev"].as_str()), (Some(1), Some(GENESIS)));
    // A correctly chained and signed entry that goes back in sequence (only someone with the key could write it).
    let statement = AnchorStatement {
        v: 1,
        kind: STATEMENT_TYPE.into(),
        workspace: "demo".into(),
        tenant: "demo-org".into(),
        seq: 2,
        hash: links[0].hash.clone(),
        anchored_at: "2026-11-09T12:00:00.000Z".into(),
        trigger: Trigger::Scheduled,
        key_id: pin_chain::key_id(&key().verifying_key()),
    };
    let anchor = statement.sign(&key());
    let text = fs::read_to_string(&path).unwrap();
    let prev = pin_chain::sha256_hex(text.trim_end().as_bytes());
    let line = serde_json::json!({"n": 2, "prev": prev, "statement": anchor.statement, "signature": anchor.signature, "tsa": null});
    fs::write(&path, format!("{text}{line}\n")).unwrap();
    let error = HeadLog::open(dir.path(), &key().verifying_key()).err().unwrap();
    assert!(error.contains("does not extend"), "{error}");
}

/// @req FR-36
#[test]
fn identifiers_are_bounded_and_refusals_carry_their_status() {
    let dir = TempDir::new().unwrap();
    let w = witness(&dir);
    let links = chain(&EVENTS);
    let mut long = request(&links, 0, 3);
    long.workspace = "w".repeat(200);
    assert!(w.anchor(long).is_ok());
    for bad in ["w".repeat(201), String::new()] {
        let mut refused = request(&links, 0, 3);
        refused.tenant = bad;
        assert_eq!(code(w.anchor(refused)), "malformed");
    }
    assert_eq!(Refusal::TooLarge(1).status(), 413);
    assert_eq!(Refusal::Unavailable("x".into()).status(), 503);
    assert_eq!(Refusal::Malformed("x".into()).status(), 400);
    assert_eq!(Refusal::TenantMismatch.status(), 409);
    assert_eq!(w.key_id(), pin_chain::key_id(&key().verifying_key()));
    assert!(w.public_key_pem().contains("BEGIN PUBLIC KEY"));
}

/// @req FR-36 FR-04 INV-12
#[test]
fn scheduled_anchors_are_timestamped_and_evidence_exports_make_no_network_call() {
    use std::io::{Read, Write};
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;
    // A loopback stand-in for a TSA: its "token" wraps the request, which carries the imprint and nonce.
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://127.0.0.1:{}/tsa", listener.local_addr().unwrap().port());
    let calls = Arc::new(AtomicUsize::new(0));
    let counter = Arc::clone(&calls);
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            let mut stream = stream.unwrap();
            let mut request = Vec::new();
            let mut chunk = [0u8; 4096];
            let body = loop {
                let n = stream.read(&mut chunk).unwrap();
                request.extend_from_slice(&chunk[..n]);
                if let Some(end) = request.windows(4).position(|w| w == b"\r\n\r\n") {
                    let head = String::from_utf8_lossy(&request[..end]).to_ascii_lowercase();
                    let length: usize = head
                        .split("content-length:")
                        .nth(1)
                        .unwrap()
                        .trim()
                        .split('\r')
                        .next()
                        .unwrap()
                        .parse()
                        .unwrap();
                    if request.len() >= end + 4 + length {
                        break request[end + 4..end + 4 + length].to_vec();
                    }
                }
            };
            let body = body.as_slice();
            counter.fetch_add(1, Ordering::SeqCst);
            let token = der(0x30, &der(0x04, body));
            let reply = der(0x30, &[der(0x30, &der(0x02, &[0])), token].concat());
            let head = format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n", reply.len());
            stream.write_all(&[head.as_bytes(), &reply].concat()).unwrap();
        }
    });
    let dir = TempDir::new().unwrap();
    let tsa = pin_witness::tsa_client::TsaClient::new(&url, &["127.0.0.1".to_string()], None).unwrap();
    let w = Witness::new(key(), HeadLog::open(dir.path(), &key().verifying_key()).unwrap(), Some(tsa));
    assert_eq!(w.tsa_url().as_deref(), Some(url.as_str()));
    let links = chain(&EVENTS);
    let stamped = w.anchor(request(&links, 0, 3)).unwrap();
    let stamp = stamped.tsa.unwrap();
    assert!(stamp.token.is_some(), "{:?}", stamp.error);
    let mut export = request(&links, 3, 6);
    export.trigger = Trigger::EvidenceExport;
    assert_eq!(w.anchor(export).unwrap().tsa, None);
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    assert!(fs::read_to_string(dir.path().join(format!("heads-{}.jsonl", w.key_id()))).unwrap().contains("\"token\""));
}

fn der(tag: u8, content: &[u8]) -> Vec<u8> {
    assert!(content.len() < 0x10000);
    let mut out = vec![tag];
    match content.len() {
        n if n < 0x80 => out.push(n as u8),
        n if n < 0x100 => out.extend([0x81, n as u8]),
        n => out.extend([0x82, (n >> 8) as u8, n as u8]),
    }
    out.extend_from_slice(content);
    out
}

//! Chain and anchor checks against data written by Pin's TypeScript producer (fixtures/make-node-fixture.ts),
//! and the extension rules the witness applies.
use pin_chain::{
    check_extension, key_id, link_hash, open_anchor, parse_anchor_file, public_key_from_pem, AnchorProblem,
    ChainVerifier, ExtensionError, Head, Link, SignedAnchor, GENESIS,
};
use serde::Deserialize;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Fixture {
    public_key_pem: String,
    key_id: String,
    links: Vec<Link>,
    anchors: Vec<SignedAnchor>,
}

fn fixture() -> Fixture {
    serde_json::from_str(include_str!("fixtures/node-chain.json")).unwrap()
}

fn head(link: &Link) -> Head {
    Head { seq: link.seq, hash: link.hash.clone() }
}

/// @req FR-36 INV-07 FR-04
#[test]
fn node_written_chain_and_anchors_verify_byte_for_byte() {
    let f = fixture();
    let key = public_key_from_pem(&f.public_key_pem).unwrap();
    assert_eq!(key_id(&key), f.key_id);
    for link in &f.links {
        assert_eq!(link_hash(&link.prev_hash, &link.payload), link.hash, "event {}", link.seq);
    }
    let mut verifier = ChainVerifier::new("demo", &f.anchors, &key, Some(GENESIS));
    f.links.iter().for_each(|l| verifier.add(l));
    let report = verifier.report();
    assert!(report.valid, "{:?}", report.issues);
    assert_eq!((report.events, report.anchors_checked, report.unanchored_events), (3, 2, 0));
    let statement = open_anchor(&f.anchors[1], &key).unwrap();
    assert_eq!((statement.seq, statement.hash.as_str()), (f.links[2].seq, f.links[2].hash.as_str()));
}

/// @req FR-36 INV-07 FR-04
#[test]
fn a_rewritten_chain_with_recomputed_hashes_contradicts_the_anchors() {
    let f = fixture();
    let key = public_key_from_pem(&f.public_key_pem).unwrap();
    let mut rewritten = f.links.clone();
    let mut prev = GENESIS.to_string();
    for link in &mut rewritten {
        link.payload = link.payload.replace("admin", "mallory");
        link.prev_hash = prev.clone();
        link.hash = link_hash(&prev, &link.payload);
        prev = link.hash.clone();
    }
    let mut verifier = ChainVerifier::new("demo", &f.anchors, &key, Some(GENESIS));
    rewritten.iter().for_each(|l| verifier.add(l));
    let report = verifier.report();
    assert!(!report.valid);
    assert!(report.issues.iter().any(|i| i.contains("differs from the signed anchor")), "{:?}", report.issues);
}

/// @req FR-36 FR-04
#[test]
fn forged_foreign_and_malformed_anchors_are_told_apart() {
    let f = fixture();
    let key = public_key_from_pem(&f.public_key_pem).unwrap();
    let mut forged = f.anchors[0].clone();
    forged.statement = forged.statement.replace("\"seq\":13", "\"seq\":14");
    assert!(matches!(open_anchor(&forged, &key), Err(AnchorProblem::InvalidSignature { .. })));
    let stranger = ed25519_dalek_key();
    assert!(matches!(open_anchor(&f.anchors[0], &stranger), Err(AnchorProblem::UnknownKey { .. })));
    let unreadable = SignedAnchor { statement: "{".into(), signature: String::new(), tsa: None };
    assert_eq!(open_anchor(&unreadable, &key), Err(AnchorProblem::Unreadable));
    let other_type =
        SignedAnchor { statement: r#"{"v":2,"type":"pin.trail-anchor"}"#.into(), signature: String::new(), tsa: None };
    assert_eq!(open_anchor(&other_type, &key), Err(AnchorProblem::UnknownType));
    let text = format!("{}\nnot json\n{{\"x\":1}}\n", serde_json::to_string(&f.anchors[0]).unwrap());
    let (anchors, problems) = parse_anchor_file(&text);
    assert_eq!(anchors.len(), 1);
    assert_eq!(problems, vec!["Line 2: unreadable", "Line 3: not an anchor"]);
}

fn ed25519_dalek_key() -> ed25519_dalek::VerifyingKey {
    ed25519_dalek::SigningKey::from_bytes(&[7; 32]).verifying_key()
}

/// @req FR-36 INV-07
#[test]
fn first_contact_must_start_at_genesis() {
    let links = fixture().links;
    let tip = head(&links[2]);
    assert_eq!(check_extension(None, &links, &tip).unwrap().added, 3);
    assert_eq!(check_extension(None, &links[1..], &tip), Err(ExtensionError::NotFromGenesis));
}

/// @req FR-36 INV-07
#[test]
fn an_extension_of_the_signed_head_is_accepted_with_or_without_overlap() {
    let links = fixture().links;
    let signed = head(&links[1]);
    assert_eq!(check_extension(Some(&signed), &links[2..], &head(&links[2])).unwrap().added, 1);
    assert_eq!(check_extension(Some(&signed), &links, &head(&links[2])).unwrap().added, 1);
}

/// @req FR-36 INV-07
#[test]
fn replay_stale_and_mismatched_heads_are_refused() {
    let links = fixture().links;
    let signed = head(&links[1]);
    assert_eq!(check_extension(Some(&signed), &links[..2], &head(&links[1])), Err(ExtensionError::Replay));
    assert_eq!(check_extension(Some(&signed), &links[..1], &head(&links[0])), Err(ExtensionError::Stale));
    assert_eq!(check_extension(Some(&signed), &links, &head(&links[1])), Err(ExtensionError::HeadMismatch));
    assert_eq!(check_extension(Some(&signed), &[], &head(&links[2])), Err(ExtensionError::HeadMismatch));
}

/// @req FR-36 INV-07
#[test]
fn forks_and_gaps_are_refused() {
    let links = fixture().links;
    let signed = head(&links[1]);
    // A different history at the signed position, recomputed so it is internally consistent.
    let mut fork = links.clone();
    fork[1].payload.push(' ');
    fork[1].hash = link_hash(&fork[1].prev_hash, &fork[1].payload);
    fork[2].prev_hash = fork[1].hash.clone();
    fork[2].hash = link_hash(&fork[2].prev_hash, &fork[2].payload);
    assert!(matches!(check_extension(Some(&signed), &fork, &head(&fork[2])), Err(ExtensionError::Fork(_))));
    assert!(matches!(check_extension(Some(&signed), &fork[1..2], &head(&fork[1])), Err(ExtensionError::Fork(_))));
    // A segment that skips over the signed position.
    let skipping = vec![links[0].clone(), Link { prev_hash: links[0].hash.clone(), ..fork[2].clone() }];
    let skipping = rehash(skipping);
    assert!(matches!(check_extension(Some(&signed), &skipping, &head(&skipping[1])), Err(ExtensionError::Fork(_))));
    // A segment after the signed head that does not link to it.
    let detached = rehash(vec![Link { prev_hash: links[0].hash.clone(), ..links[2].clone() }]);
    assert_eq!(check_extension(Some(&signed), &detached, &head(&detached[0])), Err(ExtensionError::NotExtending));
}

/// @req FR-36 INV-07
#[test]
fn corrupted_segments_are_refused() {
    let links = fixture().links;
    let signed = head(&links[0]);
    let mut payload = links.clone();
    payload[2].payload.push('x');
    let mut order = links.clone();
    order.swap(1, 2);
    let mut link = links.clone();
    link[2].prev_hash = links[0].hash.clone();
    let mut shape = links.clone();
    shape[1].hash = shape[1].hash.to_uppercase();
    for broken in [payload, order, link, shape] {
        let tip = head(broken.last().unwrap());
        assert!(matches!(check_extension(Some(&signed), &broken, &tip), Err(ExtensionError::CorruptSegment(_))));
    }
}

fn rehash(mut links: Vec<Link>) -> Vec<Link> {
    for index in 0..links.len() {
        if index > 0 {
            links[index].prev_hash = links[index - 1].hash.clone();
        }
        links[index].hash = link_hash(&links[index].prev_hash, &links[index].payload);
    }
    links
}

/// @req FR-36 INV-07
#[test]
fn malformed_hashes_and_a_head_with_the_right_seq_but_another_hash_are_refused() {
    let links = fixture().links;
    // An upper-case previous hash with a hash recomputed over it: consistent, but not a stored hash.
    let mut shape = links[..1].to_vec();
    shape[0].prev_hash = GENESIS.replace('0', "A");
    shape[0].hash = link_hash(&shape[0].prev_hash, &shape[0].payload);
    assert!(matches!(check_extension(None, &shape, &head(&shape[0])), Err(ExtensionError::CorruptSegment(_))));
    let wrong = Head { seq: links[2].seq, hash: links[1].hash.clone() };
    assert_eq!(check_extension(None, &links, &wrong), Err(ExtensionError::HeadMismatch));
}

/// @req FR-34 FR-36
#[test]
fn a_witness_statement_is_the_rfc_8785_text_the_app_writes() {
    use pin_chain::anchor::{AnchorStatement, Trigger};
    let statement = AnchorStatement {
        v: 1,
        kind: "pin.trail-anchor".into(),
        workspace: "demo".into(),
        tenant: "t".into(),
        seq: 13,
        hash: "ab".repeat(32),
        anchored_at: "2026-11-09T12:00:00.000Z".into(),
        trigger: Trigger::EvidenceExport,
        key_id: "0123456789abcdef".into(),
    };
    // canonicalJson() in packages/core for the same fields (members sorted by UTF-16 code units).
    let expected = format!(
        r#"{{"anchoredAt":"2026-11-09T12:00:00.000Z","hash":"{}","keyId":"0123456789abcdef","seq":13,"tenant":"t","trigger":"evidence-export","type":"pin.trail-anchor","v":1,"workspace":"demo"}}"#,
        "ab".repeat(32)
    );
    assert_eq!(statement.to_json(), expected);
}

/// @req FR-36 FR-04
#[test]
fn the_verifier_counts_and_ignores_anchors_like_the_server() {
    use pin_chain::anchor::{AnchorStatement, Trigger};
    let f = fixture();
    let key = ed25519_dalek::SigningKey::from_bytes(&[3; 32]);
    let sign = |workspace: &str, link: &Link| {
        AnchorStatement {
            v: 1,
            kind: "pin.trail-anchor".into(),
            workspace: workspace.into(),
            tenant: "t".into(),
            seq: link.seq,
            hash: link.hash.clone(),
            anchored_at: "2026-11-09T12:00:00.000Z".into(),
            trigger: Trigger::Scheduled,
            key_id: key_id(&key.verifying_key()),
        }
        .sign(&key)
    };
    let mut forged_other = sign("other", &f.links[0]);
    forged_other.signature = sign("other", &f.links[1]).signature;
    let mut forged_mine = sign("demo", &f.links[0]);
    forged_mine.signature = forged_other.signature.clone();
    // Anchors under another key: counted as unverifiable for this workspace only.
    let anchors = vec![
        sign("demo", &f.links[1]),
        sign("other", &f.links[2]),
        forged_other,
        f.anchors[0].clone(),
        f.anchors[1].clone(),
    ];
    let mut verifier = ChainVerifier::new("demo", &anchors, &key.verifying_key(), Some(GENESIS));
    f.links.iter().for_each(|l| verifier.add(l));
    let report = verifier.report();
    assert!(report.valid, "{:?}", report.issues);
    assert_eq!((report.anchors_checked, report.anchors_unverifiable, report.unanchored_events), (1, 2, 1));
    let mut verifier = ChainVerifier::new("demo", &[forged_mine], &key.verifying_key(), Some(GENESIS));
    f.links.iter().for_each(|l| verifier.add(l));
    assert_eq!(verifier.report().issues, vec!["Anchor rejected: invalid signature"]);
    // Two valid anchors that disagree about one event.
    let mut other_hash = f.links[1].clone();
    other_hash.hash = f.links[0].hash.clone();
    let disagree = [sign("demo", &f.links[1]), sign("demo", &other_hash)];
    let verifier = ChainVerifier::new("demo", &disagree, &key.verifying_key(), Some(GENESIS));
    assert!(verifier.report().issues.iter().any(|i| i.contains("disagree at event 13")));
}

/// @req FR-36
#[test]
fn issues_are_capped_at_fifty() {
    let key = ed25519_dalek::SigningKey::from_bytes(&[3; 32]).verifying_key();
    let mut verifier = ChainVerifier::new("demo", &[], &key, Some(GENESIS));
    for seq in 1..=60 {
        verifier.add(&Link { seq, prev_hash: "x".into(), hash: "y".into(), payload: String::new() });
    }
    assert_eq!(verifier.report().issues.len(), 50);
}

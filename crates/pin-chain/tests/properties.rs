//! Property tests over random chains (proptest), and a stable-toolchain stand-in for the fuzz targets: arbitrary
//! bytes into every parser of external input must be refused, never panic.
use ed25519_dalek::SigningKey;
use pin_chain::anchor::{AnchorStatement, Trigger};
use pin_chain::tsa::{granted_token, verify_token, TrustAnchors};
use pin_chain::{
    check_extension, check_links, link_hash, open_anchor, parse_anchor_file, ChainVerifier, ExtensionError, Head, Link,
    GENESIS,
};
use proptest::prelude::*;

fn chain(payloads: &[String], gaps: &[u64]) -> Vec<Link> {
    let mut prev = GENESIS.to_string();
    let mut seq = 0;
    payloads
        .iter()
        .zip(gaps)
        .map(|(payload, gap)| {
            seq += gap;
            let hash = link_hash(&prev, payload);
            let link = Link { seq, prev_hash: prev.clone(), hash: hash.clone(), payload: payload.clone() };
            prev = hash;
            link
        })
        .collect()
}

fn chains() -> impl Strategy<Value = Vec<Link>> {
    (1usize..24)
        .prop_flat_map(|n| (prop::collection::vec(".{0,40}", n), prop::collection::vec(1u64..5, n)))
        .prop_map(|(p, g)| chain(&p, &g))
}

fn head(link: &Link) -> Head {
    Head { seq: link.seq, hash: link.hash.clone() }
}

fn anchor(key: &SigningKey, link: &Link) -> pin_chain::SignedAnchor {
    AnchorStatement {
        v: 1,
        kind: "pin.trail-anchor".into(),
        workspace: "w".into(),
        tenant: "t".into(),
        seq: link.seq,
        hash: link.hash.clone(),
        anchored_at: "2026-11-09T12:00:00.000Z".into(),
        trigger: Trigger::Scheduled,
        key_id: pin_chain::key_id(&key.verifying_key()),
    }
    .sign(key)
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(256))]

    /// @req FR-36 INV-07 M0-3
    #[test]
    fn random_chains_verify_against_anchors_at_random_positions(links in chains(), pick in any::<prop::sample::Index>()) {
        let key = SigningKey::from_bytes(&[9; 32]);
        prop_assert!(check_links(&links).is_ok());
        let anchored = &links[pick.index(links.len())];
        let anchors = [anchor(&key, anchored)];
        let mut verifier = ChainVerifier::new("w", &anchors, &key.verifying_key(), Some(GENESIS));
        links.iter().for_each(|l| verifier.add(l));
        let report = verifier.report();
        prop_assert!(report.valid, "{:?}", report.issues);
        prop_assert_eq!(report.anchors_checked, 1);
        prop_assert!(open_anchor(&anchors[0], &key.verifying_key()).is_ok());
    }

    /// @req FR-36 INV-07
    #[test]
    fn any_single_tamper_is_detected(links in chains(), pick in any::<prop::sample::Index>(), how in 0u8..4) {
        let mut tampered = links.clone();
        let i = pick.index(links.len());
        match how {
            0 => tampered[i].payload.push('~'),
            1 => tampered[i].hash = link_hash("x", "y"),
            2 => tampered[i].prev_hash = link_hash("x", "y"),
            _ if links.len() > 2 && i > 0 && i < links.len() - 1 => { tampered.remove(i); }
            _ => tampered[i].payload.insert(0, '~'),
        }
        let key = SigningKey::from_bytes(&[9; 32]);
        let anchors = [anchor(&key, links.last().unwrap())];
        let mut verifier = ChainVerifier::new("w", &anchors, &key.verifying_key(), Some(GENESIS));
        tampered.iter().for_each(|l| verifier.add(l));
        prop_assert!(check_links(&tampered).is_err() || !verifier.report().valid);
    }

    /// @req FR-36 INV-07
    #[test]
    fn every_split_of_a_chain_is_an_extension_and_every_rewrite_before_it_is_refused(links in chains(), pick in any::<prop::sample::Index>()) {
        prop_assume!(links.len() >= 2);
        let k = pick.index(links.len() - 1);
        let signed = head(&links[k]);
        let tip = head(links.last().unwrap());
        prop_assert_eq!(check_extension(Some(&signed), &links[k + 1..], &tip).map(|e| e.added), Ok(links.len() - k - 1));
        prop_assert_eq!(check_extension(Some(&signed), &links, &tip).map(|e| e.added), Ok(links.len() - k - 1));
        // Rewrite history at or before the signed head, recomputing every later hash (what a DBA could do).
        let mut payloads: Vec<String> = links.iter().map(|l| l.payload.clone()).collect();
        payloads[pick.index(k + 1)].push('!');
        let gaps: Vec<u64> = links.iter().scan(0, |prev, l| { let gap = l.seq - *prev; *prev = l.seq; Some(gap) }).collect();
        let rewritten = chain(&payloads, &gaps);
        let refused = check_extension(Some(&signed), &rewritten, &head(rewritten.last().unwrap()));
        prop_assert!(matches!(refused, Err(ExtensionError::Fork(_))), "{:?}", refused);
        prop_assert!(check_extension(Some(&signed), &rewritten[k + 1..], &head(rewritten.last().unwrap())).is_err());
    }

    /// @req FR-36
    #[test]
    fn arbitrary_bytes_never_panic_a_parser(bytes in prop::collection::vec(any::<u8>(), 0..512)) {
        let text = String::from_utf8_lossy(&bytes);
        let _ = parse_anchor_file(&text);
        let _ = serde_json::from_slice::<Vec<Link>>(&bytes);
        let _ = granted_token(&bytes);
        let trust = TrustAnchors::from_pem(include_str!("fixtures/tsa/root.pem")).unwrap();
        prop_assert!(verify_token(&bytes, b"statement", None, &trust).is_err());
        let key = SigningKey::from_bytes(&[9; 32]).verifying_key();
        let forged = pin_chain::SignedAnchor { statement: text.to_string(), signature: text.to_string(), tsa: None };
        prop_assert!(open_anchor(&forged, &key).is_err());
    }

    /// @req FR-36
    #[test]
    fn mutated_real_tokens_never_panic(index in 0usize..1308, value in any::<u8>(), cut in 0usize..1308) {
        let mut token = include_bytes!("fixtures/tsa/token-ec.tst").to_vec();
        let i = index % token.len();
        token[i] = value;
        token.truncate(cut.max(1));
        let trust = TrustAnchors::from_pem(include_str!("fixtures/tsa/root.pem")).unwrap();
        let _ = verify_token(&token, include_bytes!("fixtures/tsa/statement.txt"), None, &trust);
    }
}

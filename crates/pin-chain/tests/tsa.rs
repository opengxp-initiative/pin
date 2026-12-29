//! RFC 3161 token verification against tokens made by `openssl ts -reply` (fixtures/tsa/make-fixtures.sh).
use pin_chain::tsa::{granted_token, time_stamp_request, token_covers, verify_token, TrustAnchors, TsaError};

const STATEMENT: &[u8] = include_bytes!("fixtures/tsa/statement.txt");
const TOKEN_RSA: &[u8] = include_bytes!("fixtures/tsa/token-rsa.tst");
const TOKEN_EC: &[u8] = include_bytes!("fixtures/tsa/token-ec.tst");
const RESPONSE_RSA: &[u8] = include_bytes!("fixtures/tsa/response-rsa.tsr");
const TOKEN_KEYID: &[u8] = include_bytes!("fixtures/tsa/token-ec-keyid.tst");
const TOKEN_INTERMEDIATE: &[u8] = include_bytes!("fixtures/tsa/token-intermediate.tst");
const TOKEN_NOT_CA: &[u8] = include_bytes!("fixtures/tsa/token-not-ca.tst");
const TOKEN_EXPIRED: &[u8] = include_bytes!("fixtures/tsa/token-expired.tst");
const TOKEN_NOT_TSA: &[u8] = include_bytes!("fixtures/tsa/token-not-tsa.tst");
const TOKEN_IMPOSTOR: &[u8] = include_bytes!("fixtures/tsa/token-impostor.tst");
const ROOT: &str = include_str!("fixtures/tsa/root.pem");
const OTHER_ROOT: &str = include_str!("fixtures/tsa/other-root.pem");

fn root() -> TrustAnchors {
    TrustAnchors::from_pem(ROOT).unwrap()
}

/// @req FR-36 FR-04
#[test]
fn rsa_and_ecdsa_tokens_verify_against_the_trust_anchor() {
    for token in [TOKEN_RSA, TOKEN_EC] {
        let info = verify_token(token, STATEMENT, None, &root()).unwrap();
        assert_eq!(info.policy, "1.3.6.1.4.1.99999.1");
        assert!(info.tsa_subject.contains("Pin Test tsa-"), "{}", info.tsa_subject);
        assert!(info.nonce.is_some(), "openssl sends the request nonce back");
        assert!(token_covers(token, STATEMENT));
    }
}

/// @req FR-36 FR-04
#[test]
fn a_signer_named_by_key_id_and_a_path_through_an_intermediate_verify() {
    assert!(verify_token(TOKEN_KEYID, STATEMENT, None, &root()).is_ok());
    let info = verify_token(TOKEN_INTERMEDIATE, STATEMENT, None, &root()).unwrap();
    assert!(info.tsa_subject.contains("tsa-inter"), "{}", info.tsa_subject);
}

/// @req FR-36 FR-04
#[test]
fn bad_certification_paths_are_refused() {
    for (name, token, why) in [
        ("an issuer that is not a CA", TOKEN_NOT_CA, "no certification path"),
        ("a TSA certificate expired at genTime", TOKEN_EXPIRED, "not valid at the timestamp time"),
        ("a signer without the timestamping usage", TOKEN_NOT_TSA, "key usage"),
        ("an impostor CA with the root's name", TOKEN_IMPOSTOR, "no certification path"),
    ] {
        match verify_token(token, STATEMENT, None, &root()) {
            Err(TsaError::Untrusted(reason)) => assert!(reason.contains(why), "{name}: {reason}"),
            other => panic!("{name}: {other:?}"),
        }
    }
}

/// @req FR-36 FR-04
#[test]
fn a_token_for_another_statement_is_refused() {
    let other = [STATEMENT, b" "].concat();
    assert_eq!(verify_token(TOKEN_RSA, &other, None, &root()), Err(TsaError::ImprintMismatch));
    assert!(!token_covers(TOKEN_RSA, &other));
}

/// @req FR-36 FR-04
#[test]
fn a_token_under_an_untrusted_root_is_refused() {
    let other = TrustAnchors::from_pem(OTHER_ROOT).unwrap();
    assert!(matches!(verify_token(TOKEN_EC, STATEMENT, None, &other), Err(TsaError::Untrusted(_))));
}

/// @req FR-36 FR-04
#[test]
fn a_wrong_nonce_is_refused() {
    assert_eq!(verify_token(TOKEN_RSA, STATEMENT, Some(&[1, 2, 3]), &root()), Err(TsaError::NonceMismatch));
}

/// @req FR-36 FR-04
#[test]
fn no_single_byte_flip_changes_what_a_token_proves() {
    // A flip must break parsing or a signature, or land in bytes nothing relies on: the unsigned SignedData
    // digestAlgorithms list, or the token's own copy of the root (the trust anchor comes from the caller).
    let original = verify_token(TOKEN_EC, STATEMENT, None, &root()).unwrap();
    let root_copy = embedded(TOKEN_EC, &pem_der(ROOT));
    let unsigned_header = 26..43; // SignedData digestAlgorithms (see `openssl asn1parse`)
    for index in 0..TOKEN_EC.len() {
        let mut token = TOKEN_EC.to_vec();
        token[index] ^= 0x01;
        if let Ok(info) = verify_token(&token, STATEMENT, None, &root()) {
            assert_eq!(info, original, "flip at byte {index} changed a verified field");
            assert!(unsigned_header.contains(&index) || root_copy.contains(&index), "flip at byte {index} verified");
        }
    }
}

fn pem_der(pem: &str) -> Vec<u8> {
    use base64::{engine::general_purpose::STANDARD, Engine};
    let body: String = pem.lines().filter(|l| !l.starts_with("-----")).collect();
    STANDARD.decode(body).unwrap()
}

fn embedded(haystack: &[u8], needle: &[u8]) -> std::ops::Range<usize> {
    let start = haystack.windows(needle.len()).position(|w| w == needle).expect("token embeds the root");
    start..start + needle.len()
}

/// @req FR-36
#[test]
fn granted_responses_unwrap_and_refusals_are_reported() {
    let token = granted_token(RESPONSE_RSA).unwrap();
    assert!(verify_token(&token, STATEMENT, None, &root()).is_ok());
    let refused = [0x30, 0x05, 0x30, 0x03, 0x02, 0x01, 0x02];
    assert_eq!(granted_token(&refused), Err(TsaError::Refused(2)));
    let empty = [0x30, 0x05, 0x30, 0x03, 0x02, 0x01, 0x00];
    assert_eq!(granted_token(&empty), Err(TsaError::NoToken));
    assert!(matches!(granted_token(&[0x30, 0x80]), Err(TsaError::Malformed(_))));
}

/// @req FR-36
#[test]
fn requests_match_the_node_client_layout() {
    // tsa.ts: SEQUENCE { version 1, messageImprint { sha256, imprint }, nonce, certReq TRUE }.
    let request = time_stamp_request(b"statement", &[0x80, 1]);
    assert_eq!(&request[..2], &[0x30, request.len() as u8 - 2]);
    assert_eq!(&request[2..5], &[0x02, 0x01, 0x01]);
    assert!(request.ends_with(&[0x02, 0x03, 0x00, 0x80, 0x01, 0x01, 0x01, 0xff]), "{request:02x?}");
}

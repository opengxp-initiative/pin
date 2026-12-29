//! A TSA response and a timestamp token, verified against the test root.
#![no_main]
use libfuzzer_sys::fuzz_target;
use pin_chain::tsa::{granted_token, verify_token, TrustAnchors};

fuzz_target!(|data: &[u8]| {
    let trust = TrustAnchors::from_pem(include_str!("../../tests/fixtures/tsa/root.pem")).unwrap();
    let _ = granted_token(data);
    let _ = verify_token(data, b"statement", None, &trust);
});

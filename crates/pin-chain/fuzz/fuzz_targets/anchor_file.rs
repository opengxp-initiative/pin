//! An anchor export or witness head log, and every anchor in it opened with a fixed key.
#![no_main]
use libfuzzer_sys::fuzz_target;

fuzz_target!(|data: &[u8]| {
    let key = pin_chain::public_key_from_pem(
        "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEA9hAnCg80SvwWqk0dX850vUfnFlmZxfSFuNt5dT4Z02o=\n-----END PUBLIC KEY-----\n",
    )
    .unwrap();
    let (anchors, _) = pin_chain::parse_anchor_file(&String::from_utf8_lossy(data));
    for anchor in &anchors {
        let _ = pin_chain::open_anchor(anchor, &key);
    }
});

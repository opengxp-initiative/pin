//! A witness request body: JSON links plus a proposed head, checked against a fixed signed head.
#![no_main]
use libfuzzer_sys::fuzz_target;
use pin_chain::{check_extension, Head, Link};

fuzz_target!(|data: &[u8]| {
    if let Ok(links) = serde_json::from_slice::<Vec<Link>>(data) {
        let signed = Head { seq: 3, hash: pin_chain::link_hash(pin_chain::GENESIS, "x") };
        if let Some(last) = links.last() {
            let proposed = Head { seq: last.seq, hash: last.hash.clone() };
            let _ = check_extension(Some(&signed), &links, &proposed);
            let _ = check_extension(None, &links, &proposed);
        }
    }
});

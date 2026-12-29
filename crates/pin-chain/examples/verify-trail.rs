//! Offline check for a complete single-workspace export under one independently supplied witness key.
use pin_chain::{parse_anchor_file, public_key_from_pem, ChainVerifier, Link};
use std::fs;

fn main() -> Result<(), String> {
    let args: Vec<_> = std::env::args().skip(1).collect();
    let [workspace, links, log, key] = args.as_slice() else {
        return Err("usage: verify-trail WORKSPACE LINKS.json ANCHORS.jsonl WITNESS-PUBLIC.pem".into());
    };
    let read = |file: &str| fs::read_to_string(file).map_err(|e| e.to_string());
    let key = public_key_from_pem(&read(key)?).map_err(|e| e.to_string())?;
    let (anchors, problems) = parse_anchor_file(&read(log)?);
    if !problems.is_empty() || anchors.is_empty() {
        return Err("expected a non-empty, well-formed anchor export".into());
    }
    let links: Vec<Link> = serde_json::from_str(&read(links)?).map_err(|e| e.to_string())?;
    let mut verifier = ChainVerifier::new(workspace, &anchors, &key, None);
    for link in &links {
        verifier.add(link);
    }
    let report = verifier.report();
    if !report.valid
        || report.anchors_checked == 0
        || report.anchors_unverifiable > 0
        || report.events == 0
        || report.head != report.latest_anchor
        || report.unanchored_events > 0
    {
        return Err(format!("invalid or incomplete signed Trail: {:?}", report.issues));
    }
    println!("PASS pin-chain verified the complete Trail through its signed head");
    Ok(())
}

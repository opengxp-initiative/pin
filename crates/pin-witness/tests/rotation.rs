//! Challenge tests for witness key rotation (FR-36): fork protection continues across a new key, the hand-over is
//! recorded and signed by both keys, and a witness never starts a new key from an empty memory by accident.
use std::fs;

use ed25519_dalek::SigningKey;
use pin_chain::{link_hash, open_anchor, Head, Link, Trigger, GENESIS};
use pin_witness::log::HeadLog;
use pin_witness::rotation::{self, read_rotations, ROTATIONS_FILE};
use pin_witness::witness::{AnchorRequest, Refusal, Witness};
use tempfile::TempDir;

const OLD: [u8; 32] = [42; 32];
const NEW: [u8; 32] = [43; 32];
const NEXT: [u8; 32] = [44; 32];
const EVENTS: [&str; 6] = ["genesis", "a", "b", "c", "d", "e"];

fn key(seed: [u8; 32]) -> SigningKey {
    SigningKey::from_bytes(&seed)
}

fn chain(payloads: &[&str]) -> Vec<Link> {
    let mut prev = GENESIS.to_string();
    let link = |(i, payload): (usize, &&str)| {
        let payload = format!(r#"{{"type":"{payload}"}}"#);
        let hash = link_hash(&prev, &payload);
        let link = Link { seq: i as u64 + 1, prev_hash: prev.clone(), hash: hash.clone(), payload };
        prev = hash;
        link
    };
    payloads.iter().enumerate().map(link).collect()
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

fn witness(dir: &TempDir, seed: [u8; 32]) -> Result<Witness, String> {
    Ok(Witness::new(key(seed), HeadLog::open(dir.path(), &key(seed).verifying_key())?, None))
}

fn code(result: Result<pin_chain::SignedAnchor, Refusal>) -> &'static str {
    result.map(|_| "signed").unwrap_or_else(|r| r.code())
}

/// The old key signed heads 3 and 4 of `demo`; then the hand-over to the new key is recorded.
fn rotated() -> (TempDir, Vec<Link>) {
    let dir = TempDir::new().unwrap();
    let links = chain(&EVENTS);
    {
        let old = witness(&dir, OLD).unwrap();
        old.anchor(request(&links, 0, 3)).unwrap();
        old.anchor(request(&links, 3, 4)).unwrap();
    }
    rotation::rotate(dir.path(), &key(OLD), &key(NEW), 0).unwrap();
    (dir, links)
}

/// @req FR-36 INV-07
#[test]
fn the_new_keys_first_signature_must_extend_the_last_head_the_old_key_signed() {
    let (dir, links) = rotated();
    let new = witness(&dir, NEW).unwrap();
    assert_eq!(new.last("demo").unwrap().head.seq, 4);
    // What the new key would have signed with an empty memory: a rewritten history from genesis.
    let mut rewritten = EVENTS;
    rewritten[1] = "a-rewritten";
    assert_eq!(code(new.anchor(request(&chain(&rewritten), 0, 6))), "fork");
    // The old key's head again, and an earlier one: replay and stale, as without a rotation.
    assert_eq!(code(new.anchor(request(&links, 3, 4))), "replay");
    assert_eq!(code(new.anchor(request(&links, 0, 2))), "stale");
    // The honest continuation is signed by the new key, and the memory survives a restart.
    let anchor = new.anchor(request(&links, 3, 6)).unwrap();
    assert_eq!(open_anchor(&anchor, &key(NEW).verifying_key()).unwrap().seq, 6);
    drop(new);
    let restarted = witness(&dir, NEW).unwrap();
    assert_eq!(code(restarted.anchor(request(&links, 3, 6))), "replay");
    assert_eq!(code(restarted.anchor(request(&chain(&rewritten), 0, 6))), "fork");
}

/// @req FR-36 INV-07
#[test]
fn the_hand_over_is_recorded_signed_by_both_keys_and_carries_every_head() {
    let (dir, links) = rotated();
    let rotations = read_rotations(dir.path()).unwrap();
    assert_eq!(rotations.len(), 1);
    let r = &rotations[0];
    assert_eq!(r.from.key_id, pin_chain::key_id(&key(OLD).verifying_key()));
    assert_eq!(r.to.key_id, pin_chain::key_id(&key(NEW).verifying_key()));
    assert_eq!((r.from.entries, r.heads.len(), r.heads[0].seq), (2, 1, 4));
    assert_eq!(r.heads[0].hash, links[3].hash);
    // A second hand-over carries the heads the middle key signed as well.
    witness(&dir, NEW).unwrap().anchor(request(&links, 3, 5)).unwrap();
    rotation::rotate(dir.path(), &key(NEW), &key(NEXT), 0).unwrap();
    assert_eq!(read_rotations(dir.path()).unwrap()[1].heads[0].seq, 5);
    assert_eq!(code(witness(&dir, NEXT).unwrap().anchor(request(&links, 0, 6))), "signed");
}

/// @req FR-36 INV-07
#[test]
fn a_new_key_without_a_recorded_hand_over_and_a_retired_key_do_not_start() {
    let dir = TempDir::new().unwrap();
    witness(&dir, OLD).unwrap().anchor(request(&chain(&EVENTS), 0, 3)).unwrap();
    let error = witness(&dir, NEW).err().unwrap();
    assert!(error.contains("pin-witness rotate"), "{error}");
    rotation::rotate(dir.path(), &key(OLD), &key(NEW), 0).unwrap();
    let error = witness(&dir, OLD).err().unwrap();
    assert!(error.contains("retired"), "{error}");
    // Rotating again to a key that already served, or from a key that is not current, is refused.
    assert!(rotation::rotate(dir.path(), &key(NEW), &key(OLD), 0).is_err());
    assert!(rotation::rotate(dir.path(), &key(OLD), &key(NEXT), 0).is_err());
    assert!(witness(&dir, NEW).is_ok());
}

/// @req FR-36 INV-07
#[test]
fn a_tampered_rotation_record_or_a_changed_old_log_stops_the_witness() {
    let (dir, links) = rotated();
    let path = dir.path().join(ROTATIONS_FILE);
    let record = fs::read_to_string(&path).unwrap();
    // Lowering the carried head would let the new key sign the rewritten tail: the signatures no longer verify.
    fs::write(&path, record.replace(r#"\"seq\":4"#, r#"\"seq\":2"#)).unwrap();
    assert!(witness(&dir, NEW).err().unwrap().contains("signature invalid"));
    fs::write(&path, &record).unwrap();
    // The old log must still end exactly where the hand-over says.
    let old_log = dir.path().join(rotation::log_name(&key(OLD).verifying_key()));
    let text = fs::read_to_string(&old_log).unwrap();
    let first_line = format!("{}\n", text.lines().next().unwrap());
    fs::write(&old_log, &first_line).unwrap();
    assert!(witness(&dir, NEW).err().unwrap().contains("does not end where its rotation says"));
    fs::remove_file(&old_log).unwrap();
    assert!(witness(&dir, NEW).is_err());
    fs::write(&old_log, &text).unwrap();
    assert_eq!(code(witness(&dir, NEW).unwrap().anchor(request(&links, 3, 6))), "signed");
}

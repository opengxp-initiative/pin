//! Key rotation without a gap in fork protection. Each key keeps its own head log (`heads-<keyId>.jsonl`, unchanged
//! format), and `rotations.jsonl` beside them records every hand-over, hash-chained like a head log:
//! `{"n":1,"prev":"<sha256 of the previous line>","statement":"<exact JSON text>","signatures":{"from":…,"to":…}}`.
//! The statement names the old key and its log (entries, tip) and carries the last signed head of every workspace;
//! the old key and the new key both sign its bytes, so a verifier holding only the pinned old public key can follow
//! the hand-over to the new key. The witness seeds its memory from the statement, so the new key's first signature
//! for a workspace must extend the last head the old key signed. A key that has a log but no recorded hand-over is
//! refused while another key's log exists: the witness never starts from an empty memory by accident.
use std::collections::{BTreeMap, HashMap};
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::os::unix::fs::OpenOptionsExt;
use std::path::Path;

use base64::{engine::general_purpose::STANDARD, Engine};
use ed25519_dalek::{Signature, Signer, SigningKey, VerifyingKey};
use pin_chain::keys::{public_key_from_pem, public_key_pem};
use pin_chain::tsa::format_rfc3339_millis;
use pin_chain::{key_id, sha256_hex, Head, GENESIS};
use serde::{Deserialize, Serialize};

use crate::log::{replay_from, Last, LogState};

pub const ROTATIONS_FILE: &str = "rotations.jsonl";
pub const STATEMENT_TYPE: &str = "pin.witness-rotation";

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Entry {
    n: u64,
    prev: String,
    statement: String,
    signatures: Signatures,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Signatures {
    from: String,
    to: String,
}

/// What one hand-over states; signed as the exact JSON text stored in `statement`.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Rotation {
    pub v: u64,
    #[serde(rename = "type")]
    pub kind: String,
    pub from: KeyLog,
    pub to: KeyRef,
    /// The last head signed for each workspace, under any earlier key, sorted by workspace.
    pub heads: Vec<CarriedHead>,
    pub rotated_at: String,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct KeyLog {
    pub key_id: String,
    pub public_key: String,
    pub log: String,
    pub entries: u64,
    pub tip: String,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct KeyRef {
    pub key_id: String,
    pub public_key: String,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CarriedHead {
    pub workspace: String,
    pub tenant: String,
    pub seq: u64,
    pub hash: String,
}

pub fn log_name(key: &VerifyingKey) -> String {
    format!("heads-{}.jsonl", key_id(key))
}

/// Replays a rotation log: numbering, `prev` chain, both signatures of every hand-over, and that each one starts
/// from the key the previous one handed to. The first `from` key is taken from the statement; pin it off-host.
pub fn replay_rotations(text: &str) -> Result<Vec<Rotation>, String> {
    if !text.is_empty() && !text.ends_with('\n') {
        return Err("rotations: the last line is torn (no newline)".into());
    }
    let (mut tip, mut rotations) = (GENESIS.to_string(), Vec::<Rotation>::new());
    for (index, line) in text.lines().enumerate() {
        let n = index as u64 + 1;
        let entry: Entry = serde_json::from_str(line).map_err(|_| format!("rotation {n}: unreadable"))?;
        if entry.n != n || entry.prev != tip {
            return Err(format!("rotation {n}: breaks the rotation chain"));
        }
        let rotation: Rotation =
            serde_json::from_str(&entry.statement).map_err(|_| format!("rotation {n}: unreadable statement"))?;
        let from = public_key(&rotation.from.public_key, &rotation.from.key_id, n)?;
        let to = public_key(&rotation.to.public_key, &rotation.to.key_id, n)?;
        let previous = rotations.last().map(|r| r.to.key_id.as_str());
        if rotation.v != 1 || rotation.kind != STATEMENT_TYPE || previous.is_some_and(|p| p != rotation.from.key_id) {
            return Err(format!("rotation {n}: does not continue from the previous key"));
        }
        let known = |id: &str| rotations.iter().any(|r| r.from.key_id == id || r.to.key_id == id);
        if rotation.from.key_id == rotation.to.key_id || known(&rotation.to.key_id) {
            return Err(format!("rotation {n}: hands over to a key that was already used"));
        }
        if rotation.from.log != format!("heads-{}.jsonl", rotation.from.key_id) {
            return Err(format!("rotation {n}: names another log"));
        }
        verify(&from, &entry.statement, &entry.signatures.from).map_err(|e| format!("rotation {n}: old key {e}"))?;
        verify(&to, &entry.statement, &entry.signatures.to).map_err(|e| format!("rotation {n}: new key {e}"))?;
        rotations.push(rotation);
        tip = sha256_hex(line.as_bytes());
    }
    Ok(rotations)
}

/// The memory a key starts from: the heads its hand-over carried (empty for the first key). Every earlier log must
/// be present and end exactly where its hand-over says, so the carried heads are the whole signed history.
pub fn carried_heads(dir: &Path, key: &VerifyingKey) -> Result<HashMap<String, Last>, String> {
    let id = key_id(key);
    let rotations = read_rotations(dir)?;
    let Some(last) = rotations.last() else {
        return match other_logs(dir, &log_name(key))?.first() {
            Some(other) => Err(format!(
                "{other} belongs to another witness key and no rotation to key {id} is recorded; run `pin-witness rotate` with the old and the new key (runbook, witness key rotation) instead of starting a new key from an empty memory"
            )),
            None => Ok(HashMap::new()),
        };
    };
    if last.to.key_id != id {
        let retired = rotations.iter().any(|r| r.from.key_id == id);
        return Err(if retired {
            format!("witness key {id} was retired by a recorded rotation; start the witness with the current key")
        } else {
            format!("witness key {id} is not the current key {}; run `pin-witness rotate` first", last.to.key_id)
        });
    }
    let mut seed = HashMap::new();
    for rotation in &rotations {
        let from = public_key(&rotation.from.public_key, &rotation.from.key_id, 0)?;
        let path = dir.join(&rotation.from.log);
        let text = fs::read_to_string(&path).map_err(|e| format!("{}: {e}", path.display()))?;
        let state = replay_from(&text, &from, seed).map_err(|e| format!("{}: {e}", path.display()))?;
        if state.entries != rotation.from.entries || state.tip != rotation.from.tip || heads(&state) != rotation.heads {
            return Err(format!("{} does not end where its rotation says", path.display()));
        }
        seed = state.heads;
    }
    Ok(seed)
}

/// Records the hand-over from `old` to `new`; the witness must be stopped (the old log is locked while reading).
pub fn rotate(dir: &Path, old: &SigningKey, new: &SigningKey, now_millis: i64) -> Result<Rotation, String> {
    let (old_key, new_key) = (old.verifying_key(), new.verifying_key());
    if key_id(&old_key) == key_id(&new_key) {
        return Err("the new key is the old key".into());
    }
    if dir.join(log_name(&new_key)).exists() {
        return Err(format!("{} already exists: the new key has signed before", log_name(&new_key)));
    }
    let seed = carried_heads(dir, &old_key)?;
    let path = dir.join(log_name(&old_key));
    let file = File::open(&path).map_err(|e| format!("{}: {e}", path.display()))?;
    file.try_lock().map_err(|_| format!("{}: in use; stop the witness first", path.display()))?;
    let text = fs::read_to_string(&path).map_err(|e| format!("{}: {e}", path.display()))?;
    let state = replay_from(&text, &old_key, seed).map_err(|e| format!("{}: {e}", path.display()))?;
    let rotation = Rotation {
        v: 1,
        kind: STATEMENT_TYPE.into(),
        from: KeyLog {
            key_id: key_id(&old_key),
            public_key: public_key_pem(&old_key),
            log: log_name(&old_key),
            entries: state.entries,
            tip: state.tip.clone(),
        },
        to: KeyRef { key_id: key_id(&new_key), public_key: public_key_pem(&new_key) },
        heads: heads(&state),
        rotated_at: format_rfc3339_millis(now_millis),
    };
    append(dir, &rotation, old, new)?;
    Ok(rotation)
}

fn append(dir: &Path, rotation: &Rotation, old: &SigningKey, new: &SigningKey) -> Result<(), String> {
    let path = dir.join(ROTATIONS_FILE);
    let failed = |e: std::io::Error| format!("{}: {e}", path.display());
    let text = match fs::read_to_string(&path) {
        Ok(text) => text,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(e) => return Err(failed(e)),
    };
    let count = replay_rotations(&text)?.len() as u64;
    let prev = text.lines().last().map_or_else(|| GENESIS.to_string(), |line| sha256_hex(line.as_bytes()));
    let statement = serde_json::to_string(rotation).expect("a rotation always serialises");
    let sign = |key: &SigningKey| STANDARD.encode(key.sign(statement.as_bytes()).to_bytes());
    let entry = Entry { n: count + 1, prev, signatures: Signatures { from: sign(old), to: sign(new) }, statement };
    let line = serde_json::to_string(&entry).expect("an entry always serialises");
    // The record must replay before it is written: chain, both signatures, no reuse of a key.
    replay_rotations(&format!("{text}{line}\n"))?;
    let mut file = OpenOptions::new().create(true).append(true).mode(0o600).open(&path).map_err(failed)?;
    file.write_all(format!("{line}\n").as_bytes()).and_then(|()| file.sync_all()).map_err(failed)?;
    File::open(dir).and_then(|d| d.sync_all()).map_err(|e| format!("{}: {e}", dir.display()))
}

pub fn read_rotations(dir: &Path) -> Result<Vec<Rotation>, String> {
    let path = dir.join(ROTATIONS_FILE);
    match fs::read_to_string(&path) {
        Ok(text) => replay_rotations(&text).map_err(|e| format!("{}: {e}", path.display())),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(e) => Err(format!("{}: {e}", path.display())),
    }
}

/// The carried heads of one rotation as the map the log replay uses.
pub fn seed_of(rotation: &Rotation) -> HashMap<String, Last> {
    let head = |h: &CarriedHead| Last { head: Head { seq: h.seq, hash: h.hash.clone() }, tenant: h.tenant.clone() };
    rotation.heads.iter().map(|h| (h.workspace.clone(), head(h))).collect()
}

fn heads(state: &LogState) -> Vec<CarriedHead> {
    let sorted: BTreeMap<_, _> = state.heads.iter().collect();
    let carried = |(workspace, last): (&&String, &&Last)| CarriedHead {
        workspace: (*workspace).clone(),
        tenant: last.tenant.clone(),
        seq: last.head.seq,
        hash: last.head.hash.clone(),
    };
    sorted.iter().map(carried).collect()
}

fn other_logs(dir: &Path, own: &str) -> Result<Vec<String>, String> {
    let entries = fs::read_dir(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    let mut logs: Vec<String> = entries
        .filter_map(|e| e.ok()?.file_name().into_string().ok())
        .filter(|name| name.starts_with("heads-") && name.ends_with(".jsonl") && name != own)
        .collect();
    logs.sort();
    Ok(logs)
}

fn public_key(pem: &str, id: &str, n: u64) -> Result<VerifyingKey, String> {
    let key = public_key_from_pem(pem).map_err(|e| format!("rotation {n}: {e}"))?;
    if key_id(&key) != id {
        return Err(format!("rotation {n}: key id {id} does not match its public key"));
    }
    Ok(key)
}

fn verify(key: &VerifyingKey, statement: &str, signature: &str) -> Result<(), String> {
    let bytes = STANDARD.decode(signature).map_err(|_| "signature unreadable".to_string())?;
    let signature = Signature::from_slice(&bytes).map_err(|_| "signature unreadable".to_string())?;
    key.verify_strict(statement.as_bytes(), &signature).map_err(|_| "signature invalid".to_string())
}

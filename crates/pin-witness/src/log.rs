//! The witness's own append-only, hash-chained head log. One JSON line per signed anchor:
//! `{"n":1,"prev":"<sha256 of the previous line>","statement":"…","signature":"…","tsa":null}`.
//! The lines are also a valid Pin anchor export, so `verify-trail.ts --anchors` reads the log directly.
use std::collections::HashMap;
use std::fs::{self, File, OpenOptions, TryLockError};
use std::io::Write;
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};

use ed25519_dalek::VerifyingKey;
use pin_chain::{open_anchor, sha256_hex, Head, SignedAnchor, TsaStamp, GENESIS};
use serde::{Deserialize, Serialize};

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Entry {
    n: u64,
    prev: String,
    statement: String,
    signature: String,
    tsa: Option<TsaStamp>,
}

/// The last head signed for one workspace, and the tenant it was first signed for.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Last {
    pub head: Head,
    pub tenant: String,
}

/// Everything the log proves after a full replay.
#[derive(Default, Debug)]
pub struct LogState {
    pub heads: HashMap<String, Last>,
    pub entries: u64,
    pub tip: String,
}

/// Replays a log text: entry numbers count up from 1, each `prev` is the SHA-256 of the previous line, every
/// anchor verifies with `key`, and each workspace's signed sequence only grows under one tenant.
pub fn replay(text: &str, key: &VerifyingKey) -> Result<LogState, String> {
    replay_from(text, key, HashMap::new())
}

/// As `replay`, starting from the heads an earlier key signed (`rotation::carried_heads`): the first anchor of a
/// workspace in this log must then extend the carried head, under the same tenant.
pub fn replay_from(text: &str, key: &VerifyingKey, carried: HashMap<String, Last>) -> Result<LogState, String> {
    if !text.is_empty() && !text.ends_with('\n') {
        return Err("the last line is torn (no newline); an anchor was being written when the witness stopped".into());
    }
    let mut state = LogState { heads: carried, entries: 0, tip: GENESIS.to_string() };
    for line in text.lines() {
        let entry: Entry =
            serde_json::from_str(line).map_err(|_| format!("entry {}: unreadable", state.entries + 1))?;
        let n = state.entries + 1;
        if entry.n != n || entry.prev != state.tip {
            return Err(format!("entry {n}: breaks the log chain"));
        }
        let anchor = SignedAnchor { statement: entry.statement, signature: entry.signature, tsa: entry.tsa };
        let statement = open_anchor(&anchor, key).map_err(|problem| format!("entry {n}: {problem}"))?;
        let head = Head { seq: statement.seq, hash: statement.hash };
        if let Some(last) = state.heads.get(&statement.workspace) {
            if head.seq <= last.head.seq || statement.tenant != last.tenant {
                return Err(format!("entry {n}: does not extend the previous head of {}", statement.workspace));
            }
        }
        state.heads.insert(statement.workspace, Last { head, tenant: statement.tenant });
        state.entries = n;
        state.tip = sha256_hex(line.as_bytes());
    }
    Ok(state)
}

/// The log file of one witness key. Appends are written and fsync'd before the anchor is returned.
pub struct HeadLog {
    path: PathBuf,
    file: File,
    pub state: LogState,
}

impl HeadLog {
    /// Opens (or creates) `heads-<keyId>.jsonl` in `dir`, locks it and replays it on top of the heads carried over
    /// from earlier keys (`rotation::carried_heads`, which refuses a key without a recorded hand-over while another
    /// key's log exists). Each key keeps its own log; `rotations.jsonl` links them. The lock lasts as long as the
    /// `HeadLog`: a second witness on the same log would sign from its own stale memory, so it must not start.
    pub fn open(dir: &Path, key: &VerifyingKey) -> Result<Self, String> {
        let carried = crate::rotation::carried_heads(dir, key)?;
        let path = dir.join(crate::rotation::log_name(key));
        let failed = |e: std::io::Error| format!("{}: {e}", path.display());
        let existed = path.exists();
        let file = OpenOptions::new().create(true).append(true).mode(0o600).open(&path).map_err(failed)?;
        match file.try_lock() {
            Ok(()) => {}
            Err(TryLockError::WouldBlock) => {
                return Err(format!("{}: another witness process is using this head log", path.display()))
            }
            Err(TryLockError::Error(e)) => return Err(format!("{}: cannot lock the head log: {e}", path.display())),
        }
        let text = fs::read_to_string(&path).map_err(failed)?;
        let state = replay_from(&text, key, carried).map_err(|e| format!("{}: {e}", path.display()))?;
        if !existed {
            File::open(dir).and_then(|d| d.sync_all()).map_err(|e| format!("{}: {e}", dir.display()))?;
        }
        Ok(HeadLog { path, file, state })
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Appends one signed anchor. On error the caller must stop answering: the file may hold a partial line.
    pub fn append(&mut self, anchor: &SignedAnchor, workspace: &str, last: Last) -> std::io::Result<()> {
        let entry = Entry {
            n: self.state.entries + 1,
            prev: self.state.tip.clone(),
            statement: anchor.statement.clone(),
            signature: anchor.signature.clone(),
            tsa: anchor.tsa.clone(),
        };
        let line = serde_json::to_string(&entry).expect("an entry always serialises");
        self.file.write_all(format!("{line}\n").as_bytes())?;
        self.file.sync_data()?;
        self.state.entries = entry.n;
        self.state.tip = sha256_hex(line.as_bytes());
        self.state.heads.insert(workspace.to_string(), last);
        Ok(())
    }
}

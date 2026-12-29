//! The per-workspace hash chain, recomputed exactly as `pin_append_event` writes it.
use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::anchor::{open_anchor, AnchorProblem, AnchorStatement, SignedAnchor};
use crate::hex::{is_hash, sha256_hex};
use ed25519_dalek::VerifyingKey;

/// The prior hash of a workspace's first event.
pub const GENESIS: &str = "0000000000000000000000000000000000000000000000000000000000000000";
const MAX_ISSUES: usize = 50;

/// One stored event as the chain sees it: `payload` is the exact `payload_text` that was hashed.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Link {
    pub seq: u64,
    pub prev_hash: String,
    pub hash: String,
    pub payload: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Head {
    pub seq: u64,
    pub hash: String,
}

/// `sha256_hex(prev || "\n" || payload)`, as in `pin_append_event`.
pub fn link_hash(prev_hash: &str, payload: &str) -> String {
    let mut bytes = Vec::with_capacity(prev_hash.len() + 1 + payload.len());
    bytes.extend_from_slice(prev_hash.as_bytes());
    bytes.push(b'\n');
    bytes.extend_from_slice(payload.as_bytes());
    sha256_hex(&bytes)
}

/// Checks a run of links on its own: well-formed hashes, strictly increasing `seq`, each link's hash recomputed
/// from its payload, and each link naming the previous one. Says nothing about where the run starts.
pub fn check_links(links: &[Link]) -> Result<(), String> {
    let mut previous: Option<&Link> = None;
    for link in links {
        if !is_hash(&link.prev_hash) || !is_hash(&link.hash) {
            return Err(format!("event {}: malformed hash", link.seq));
        }
        if link_hash(&link.prev_hash, &link.payload) != link.hash {
            return Err(format!("event {}: hash does not match its payload", link.seq));
        }
        if let Some(prior) = previous {
            if link.seq <= prior.seq {
                return Err(format!("event {}: sequence does not increase", link.seq));
            }
            if link.prev_hash != prior.hash {
                return Err(format!("event {}: previous hash does not link to event {}", link.seq, prior.seq));
            }
        }
        previous = Some(link);
    }
    Ok(())
}

/// Why a proposed head is not an extension of the last signed head.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ExtensionError {
    /// The segment is empty or its last link is not the proposed head.
    HeadMismatch,
    /// A link does not hash or link correctly.
    CorruptSegment(String),
    /// First contact for a workspace must start at the genesis link.
    NotFromGenesis,
    /// The proposed head is the head already signed.
    Replay,
    /// The proposed head is older than the head already signed.
    Stale,
    /// The segment has a different hash at, or skips, a sequence number that was already signed.
    Fork(String),
    /// The segment does not start at the signed head.
    NotExtending,
}

/// The new head and how many links past the signed head it adds.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Extension {
    pub head: Head,
    pub added: usize,
}

/// Decides whether `links` take the chain from `signed` (the last head signed for this workspace, or none) to
/// `proposed`. The segment may overlap the signed head: it then has to carry the signed hash at that position.
pub fn check_extension(signed: Option<&Head>, links: &[Link], proposed: &Head) -> Result<Extension, ExtensionError> {
    let last = links.last().ok_or(ExtensionError::HeadMismatch)?;
    check_links(links).map_err(ExtensionError::CorruptSegment)?;
    if last.seq != proposed.seq || last.hash != proposed.hash {
        return Err(ExtensionError::HeadMismatch);
    }
    let Some(signed) = signed else {
        return if links[0].prev_hash == GENESIS {
            Ok(Extension { head: proposed.clone(), added: links.len() })
        } else {
            Err(ExtensionError::NotFromGenesis)
        };
    };
    if proposed.seq < signed.seq {
        return Err(ExtensionError::Stale);
    }
    if proposed.seq == signed.seq {
        return Err(if proposed.hash == signed.hash {
            ExtensionError::Replay
        } else {
            ExtensionError::Fork(format!("event {} differs from the signed head", signed.seq))
        });
    }
    extension_after(signed, links, proposed)
}

fn extension_after(signed: &Head, links: &[Link], proposed: &Head) -> Result<Extension, ExtensionError> {
    if let Some(index) = links.iter().position(|l| l.seq == signed.seq) {
        if links[index].hash != signed.hash {
            return Err(ExtensionError::Fork(format!("event {} differs from the signed head", signed.seq)));
        }
        return Ok(Extension { head: proposed.clone(), added: links.len() - index - 1 });
    }
    let first = &links[0];
    if first.seq < signed.seq {
        return Err(ExtensionError::Fork(format!("the segment has no event {}", signed.seq)));
    }
    if first.prev_hash != signed.hash {
        return Err(ExtensionError::NotExtending);
    }
    Ok(Extension { head: proposed.clone(), added: links.len() })
}

/// Result of a whole-chain check, field for field the `ChainReport` of `trail-chain.ts`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChainReport {
    pub workspace: String,
    pub valid: bool,
    pub events: u64,
    pub head: Option<Head>,
    pub anchors_checked: u64,
    pub anchors_unverifiable: u64,
    pub latest_anchor: Option<Head>,
    pub unanchored_events: u64,
    pub issues: Vec<String>,
}

/// Recomputes one workspace chain link by link and checks it against every anchor that verifies with the key.
/// The Rust twin of `ChainVerifier` in `trail-chain.ts`, with the same issue texts.
pub struct ChainVerifier {
    workspace: String,
    previous: Option<String>,
    count: u64,
    head: Option<Head>,
    issues: Vec<String>,
    expected: BTreeMap<u64, AnchorStatement>,
    seen: BTreeMap<u64, u64>,
    checked: u64,
    unverifiable: u64,
}

impl ChainVerifier {
    /// `previous` is the expected prior hash of the first link (`Some(GENESIS)` for a whole chain); `None` accepts
    /// the first link's own prior hash, for a segment.
    pub fn new(workspace: &str, anchors: &[SignedAnchor], key: &VerifyingKey, previous: Option<&str>) -> Self {
        let mut verifier = ChainVerifier {
            workspace: workspace.to_string(),
            previous: previous.map(str::to_string),
            count: 0,
            head: None,
            issues: Vec::new(),
            expected: BTreeMap::new(),
            seen: BTreeMap::new(),
            checked: 0,
            unverifiable: 0,
        };
        for anchor in anchors {
            verifier.admit(anchor, key);
        }
        verifier
    }

    pub fn add(&mut self, link: &Link) {
        self.count += 1;
        if let Some(previous) = &self.previous {
            if &link.prev_hash != previous {
                self.issue(format!("Event {}: previous hash does not link to the chain", link.seq));
            }
        }
        if link_hash(&link.prev_hash, &link.payload) != link.hash {
            self.issue(format!("Event {}: hash does not match its payload", link.seq));
        }
        if let Some(anchored) = self.expected.get(&link.seq) {
            let differs = anchored.hash != link.hash;
            self.seen.insert(link.seq, self.count);
            if differs {
                self.issue(format!("Event {}: hash differs from the signed anchor", link.seq));
            }
        }
        self.previous = Some(link.hash.clone());
        self.head = Some(Head { seq: link.seq, hash: link.hash.clone() });
    }

    pub fn report(mut self) -> ChainReport {
        let missing: Vec<u64> = self.expected.keys().filter(|seq| !self.seen.contains_key(seq)).copied().collect();
        for seq in missing {
            self.issue(format!("Anchored event {seq} is missing from the chain"));
        }
        let latest = self.expected.values().next_back().cloned();
        let covered = latest.as_ref().and_then(|l| self.seen.get(&l.seq)).copied().unwrap_or(0);
        ChainReport {
            valid: self.issues.is_empty(),
            workspace: self.workspace,
            events: self.count,
            head: self.head,
            anchors_checked: self.checked,
            anchors_unverifiable: self.unverifiable,
            latest_anchor: latest.map(|l| Head { seq: l.seq, hash: l.hash }),
            unanchored_events: self.count - covered,
            issues: self.issues,
        }
    }

    fn admit(&mut self, anchor: &SignedAnchor, key: &VerifyingKey) {
        let statement = match open_anchor(anchor, key) {
            Ok(statement) => statement,
            Err(AnchorProblem::UnknownKey { workspace }) => {
                if workspace == self.workspace {
                    self.unverifiable += 1;
                }
                return;
            }
            Err(AnchorProblem::InvalidSignature { workspace }) if workspace != self.workspace => return,
            Err(problem) => return self.issue(format!("Anchor rejected: {problem}")),
        };
        if statement.workspace != self.workspace {
            return;
        }
        if let Some(prior) = self.expected.get(&statement.seq) {
            if prior.hash != statement.hash {
                self.issue(format!("Two signed anchors disagree at event {}", statement.seq));
            }
        }
        self.checked += 1;
        self.expected.insert(statement.seq, statement);
    }

    fn issue(&mut self, message: String) {
        if self.issues.len() < MAX_ISSUES {
            self.issues.push(message);
        }
    }
}

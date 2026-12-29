//! Signed anchor statements: `{v, type, workspace, tenant, seq, hash, anchoredAt, trigger, keyId}` as RFC 8785
//! canonical JSON, signed with Ed25519 over those bytes. Verifiers use the stored string as signed and never
//! re-serialise it, so statements written before FR-34 (in insertion order) still verify.
use std::fmt;

use base64::{engine::general_purpose::STANDARD, Engine};
use ed25519_dalek::{Signature, SigningKey, VerifyingKey};
use serde::{Deserialize, Serialize};

use crate::keys::key_id;

pub const STATEMENT_TYPE: &str = "pin.trail-anchor";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Trigger {
    Scheduled,
    OnDemand,
    EvidenceExport,
}

/// Fields in RFC 8785 member order (sorted by UTF-16 code units), so `to_json` is the canonical JSON that
/// `canonicalJson` in packages/core writes for the same statement (FR-34): ASCII keys, strings and integers only.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnchorStatement {
    pub anchored_at: String,
    pub hash: String,
    pub key_id: String,
    pub seq: u64,
    pub tenant: String,
    pub trigger: Trigger,
    #[serde(rename = "type")]
    pub kind: String,
    pub v: u32,
    pub workspace: String,
}

/// An RFC 3161 result kept beside the anchor: a token (base64 DER) or the reason there is none.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct TsaStamp {
    pub url: String,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub token: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub error: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SignedAnchor {
    pub statement: String,
    /// Base64 of the 64-byte Ed25519 signature over the statement bytes.
    pub signature: String,
    #[serde(default)]
    pub tsa: Option<TsaStamp>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AnchorProblem {
    Unreadable,
    UnknownType,
    UnknownKey { workspace: String },
    InvalidSignature { workspace: String },
}

impl fmt::Display for AnchorProblem {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            AnchorProblem::Unreadable => "unreadable statement",
            AnchorProblem::UnknownType => "unknown statement type",
            AnchorProblem::UnknownKey { .. } => "unknown key",
            AnchorProblem::InvalidSignature { .. } => "invalid signature",
        })
    }
}

impl AnchorStatement {
    /// The exact statement bytes to sign.
    pub fn to_json(&self) -> String {
        serde_json::to_string(self).expect("a statement always serialises")
    }

    pub fn sign(&self, key: &SigningKey) -> SignedAnchor {
        use ed25519_dalek::Signer;
        let statement = self.to_json();
        let signature = key.sign(statement.as_bytes());
        SignedAnchor { statement, signature: STANDARD.encode(signature.to_bytes()), tsa: None }
    }
}

/// Returns the statement when the signature verifies with this key, otherwise why it does not
/// (`openAnchor` in `trail-chain.ts`).
pub fn open_anchor(anchor: &SignedAnchor, key: &VerifyingKey) -> Result<AnchorStatement, AnchorProblem> {
    let value: serde_json::Value = serde_json::from_str(&anchor.statement).map_err(|_| AnchorProblem::Unreadable)?;
    if value.get("type").and_then(|t| t.as_str()) != Some(STATEMENT_TYPE)
        || value.get("v").and_then(|v| v.as_u64()) != Some(1)
    {
        return Err(AnchorProblem::UnknownType);
    }
    let statement: AnchorStatement = serde_json::from_value(value).map_err(|_| AnchorProblem::Unreadable)?;
    if statement.key_id != key_id(key) {
        return Err(AnchorProblem::UnknownKey { workspace: statement.workspace });
    }
    let signature = STANDARD.decode(&anchor.signature).ok().and_then(|bytes| Signature::from_slice(&bytes).ok());
    match signature {
        Some(signature) if key.verify_strict(anchor.statement.as_bytes(), &signature).is_ok() => Ok(statement),
        _ => Err(AnchorProblem::InvalidSignature { workspace: statement.workspace }),
    }
}

/// Parses an append-only anchor export (one JSON object per line). A torn or foreign line is reported, not fatal.
/// The witness head log has the same shape plus its own chain fields, so it parses here too.
pub fn parse_anchor_file(text: &str) -> (Vec<SignedAnchor>, Vec<String>) {
    let mut anchors = Vec::new();
    let mut problems = Vec::new();
    for (index, line) in text.split('\n').enumerate() {
        if line.trim().is_empty() {
            continue;
        }
        match serde_json::from_str::<serde_json::Value>(line) {
            Ok(value)
                if value.get("statement").is_some_and(|s| s.is_string())
                    && value.get("signature").is_some_and(|s| s.is_string()) =>
            {
                match serde_json::from_value::<SignedAnchor>(value) {
                    Ok(anchor) => anchors.push(anchor),
                    Err(_) => problems.push(format!("Line {}: not an anchor", index + 1)),
                }
            }
            Ok(_) => problems.push(format!("Line {}: not an anchor", index + 1)),
            Err(_) => problems.push(format!("Line {}: unreadable", index + 1)),
        }
    }
    (anchors, problems)
}

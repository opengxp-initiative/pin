//! The witness decision: sign a proposed head only when the segment verifiably extends the last head this
//! witness signed for that workspace. Everything is serialised behind one lock and logged before it is answered.
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use ed25519_dalek::SigningKey;
use pin_chain::anchor::{AnchorStatement, STATEMENT_TYPE};
use pin_chain::tsa::format_rfc3339_millis;
use pin_chain::{check_extension, key_id, ExtensionError, Head, Link, SignedAnchor, Trigger};
use serde::Deserialize;

use crate::log::{HeadLog, Last};
use crate::tsa_client::TsaClient;

const MAX_ID_LEN: usize = 200;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AnchorRequest {
    pub workspace: String,
    pub tenant: String,
    pub trigger: Trigger,
    pub head: Head,
    pub segment: Vec<Link>,
}

/// Why nothing was signed. The code is the API's `error` value.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Refusal {
    Malformed(String),
    TooLarge(u64),
    TenantMismatch,
    Chain(ExtensionError),
    Unavailable(String),
}

impl Refusal {
    pub fn status(&self) -> u16 {
        match self {
            Refusal::Malformed(_) => 400,
            Refusal::TooLarge(_) => 413,
            Refusal::Chain(ExtensionError::CorruptSegment(_)) => 422,
            Refusal::Unavailable(_) => 503,
            _ => 409,
        }
    }

    pub fn code(&self) -> &'static str {
        match self {
            Refusal::Malformed(_) => "malformed",
            Refusal::TooLarge(_) => "too-large",
            Refusal::TenantMismatch => "tenant-mismatch",
            Refusal::Unavailable(_) => "unavailable",
            Refusal::Chain(error) => match error {
                ExtensionError::HeadMismatch => "head-mismatch",
                ExtensionError::CorruptSegment(_) => "corrupt-segment",
                ExtensionError::NotFromGenesis => "not-from-genesis",
                ExtensionError::Replay => "replay",
                ExtensionError::Stale => "stale",
                ExtensionError::Fork(_) => "fork",
                ExtensionError::NotExtending => "not-extending",
            },
        }
    }

    pub fn message(&self) -> String {
        match self {
            Refusal::Malformed(why) | Refusal::Unavailable(why) => why.clone(),
            Refusal::TooLarge(limit) => format!("the request body exceeds {limit} bytes (PIN_WITNESS_MAX_BODY_BYTES)"),
            Refusal::TenantMismatch => "the workspace was first signed for another tenant".into(),
            Refusal::Chain(ExtensionError::CorruptSegment(why)) => why.clone(),
            Refusal::Chain(ExtensionError::Fork(why)) => {
                format!("the chain no longer contains the signed history: {why}")
            }
            Refusal::Chain(ExtensionError::HeadMismatch) => "the segment does not end at the proposed head".into(),
            Refusal::Chain(ExtensionError::NotFromGenesis) => {
                "the first anchor of a workspace needs its chain from the genesis event".into()
            }
            Refusal::Chain(ExtensionError::Replay) => "this head is already signed".into(),
            Refusal::Chain(ExtensionError::Stale) => "a later head is already signed".into(),
            Refusal::Chain(ExtensionError::NotExtending) => "the segment does not start at the last signed head".into(),
        }
    }
}

struct Inner {
    log: HeadLog,
    failed: Option<String>,
}

pub struct Witness {
    key: SigningKey,
    key_id: String,
    tsa: Option<TsaClient>,
    inner: Mutex<Inner>,
}

impl Witness {
    pub fn new(key: SigningKey, log: HeadLog, tsa: Option<TsaClient>) -> Self {
        let key_id = key_id(&key.verifying_key());
        Witness { key, key_id, tsa, inner: Mutex::new(Inner { log, failed: None }) }
    }

    pub fn key_id(&self) -> &str {
        &self.key_id
    }

    pub fn public_key_pem(&self) -> String {
        pin_chain::keys::public_key_pem(&self.key.verifying_key())
    }

    pub fn tsa_url(&self) -> Option<String> {
        self.tsa.as_ref().map(|t| t.url().to_string())
    }

    /// The last head signed for a workspace, if any.
    pub fn last(&self, workspace: &str) -> Option<Last> {
        self.lock().log.state.heads.get(workspace).cloned()
    }

    pub fn entries(&self) -> u64 {
        self.lock().log.state.entries
    }

    /// Signs `request.head` when the segment extends the last signed head; logs it (fsync) before returning.
    pub fn anchor(&self, request: AnchorRequest) -> Result<SignedAnchor, Refusal> {
        validate_id("workspace", &request.workspace)?;
        validate_id("tenant", &request.tenant)?;
        let mut inner = self.lock();
        if let Some(why) = &inner.failed {
            return Err(Refusal::Unavailable(format!(
                "the head log could not be written ({why}); restart the witness"
            )));
        }
        let last = inner.log.state.heads.get(&request.workspace).cloned();
        if last.as_ref().is_some_and(|l| l.tenant != request.tenant) {
            return Err(Refusal::TenantMismatch);
        }
        let extension =
            check_extension(last.as_ref().map(|l| &l.head), &request.segment, &request.head).map_err(Refusal::Chain)?;
        let mut anchor = self.statement(&request, &extension.head).sign(&self.key);
        // No network call for an evidence export: Pin holds its chain lock while it waits (as before).
        if let (Some(tsa), false) = (&self.tsa, request.trigger == Trigger::EvidenceExport) {
            anchor.tsa = Some(tsa.stamp(anchor.statement.as_bytes()));
        }
        let last = Last { head: extension.head, tenant: request.tenant };
        if let Err(error) = inner.log.append(&anchor, &request.workspace, last) {
            inner.failed = Some(error.to_string());
            return Err(Refusal::Unavailable(format!("the head log could not be written: {error}")));
        }
        Ok(anchor)
    }

    fn statement(&self, request: &AnchorRequest, head: &Head) -> AnchorStatement {
        AnchorStatement {
            v: 1,
            kind: STATEMENT_TYPE.into(),
            workspace: request.workspace.clone(),
            tenant: request.tenant.clone(),
            seq: head.seq,
            hash: head.hash.clone(),
            anchored_at: format_rfc3339_millis(now_millis()),
            trigger: request.trigger,
            key_id: self.key_id.clone(),
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        // A panic while holding the lock cannot leave a half-applied state: the log is appended before the map.
        self.inner.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

fn validate_id(name: &str, value: &str) -> Result<(), Refusal> {
    if value.is_empty() || value.len() > MAX_ID_LEN || value.chars().any(char::is_control) {
        return Err(Refusal::Malformed(format!("{name} must be 1 to {MAX_ID_LEN} printable characters")));
    }
    Ok(())
}

fn now_millis() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

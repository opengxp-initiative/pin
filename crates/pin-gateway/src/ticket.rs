//! Admission tickets, version 1 (docs/architecture/admission-tickets.md): parse, check the canonical form,
//! verify the Ed25519 signature, the time window and single use. Reason strings match the TypeScript verifier.

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use ring::signature::{UnparsedPublicKey, ED25519};
use serde::Deserialize;
use std::collections::HashMap;
use std::sync::Mutex;

pub const PREFIX: &str = "pin-at1";
pub const MAX_TTL_SECONDS: u64 = 120;
pub const CLOCK_SKEW_SECONDS: u64 = 5;
const MAX_TOKEN_LENGTH: usize = 4096;
const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Ticket {
    pub v: u64,
    pub kid: String,
    pub run: String,
    pub attempt: String,
    pub turn: u64,
    pub reservation: Option<String>,
    pub route: String,
    pub revision: String,
    pub provider: String,
    pub model: String,
    pub host: String,
    pub method: String,
    pub path: String,
    pub max_tokens: u64,
    pub max_body_bytes: u64,
    pub iat: u64,
    pub exp: u64,
    pub nonce: String,
}

/// Why a ticket or request was refused; `reason()` is the stable code shared with the TypeScript verifier.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refusal {
    Missing,
    Malformed,
    NonCanonical,
    UnknownKey,
    BadSignature,
    NotYetValid,
    Expired,
    TtlTooLong,
    Replayed,
    ReplayCacheFull,
    IssuedBeforeStart,
    HostMismatch,
    HostNotAllowed,
    MethodMismatch,
    PathMismatch,
    BodyTooLarge,
    BodyNotJson,
    ModelMismatch,
    MaxTokensMissing,
    MaxTokensExceeded,
    SeveralChoices,
    ReservationRequired,
}

impl Refusal {
    pub fn reason(self) -> &'static str {
        match self {
            Refusal::Missing => "missing",
            Refusal::Malformed => "malformed",
            Refusal::NonCanonical => "non-canonical",
            Refusal::UnknownKey => "unknown-key",
            Refusal::BadSignature => "bad-signature",
            Refusal::NotYetValid => "not-yet-valid",
            Refusal::Expired => "expired",
            Refusal::TtlTooLong => "ttl-too-long",
            Refusal::Replayed => "replayed",
            Refusal::ReplayCacheFull => "replay-cache-full",
            Refusal::IssuedBeforeStart => "issued-before-start",
            Refusal::HostMismatch => "host-mismatch",
            Refusal::HostNotAllowed => "host-not-allowed",
            Refusal::MethodMismatch => "method-mismatch",
            Refusal::PathMismatch => "path-mismatch",
            Refusal::BodyTooLarge => "body-too-large",
            Refusal::BodyNotJson => "body-not-json",
            Refusal::ModelMismatch => "model-mismatch",
            Refusal::MaxTokensMissing => "max-tokens-missing",
            Refusal::MaxTokensExceeded => "max-tokens-exceeded",
            Refusal::SeveralChoices => "several-choices",
            Refusal::ReservationRequired => "reservation-required",
        }
    }
}

/// Trusted issuer keys by key id, and the single-use memory.
pub struct Verifier {
    keys: HashMap<String, Vec<u8>>,
    nonces: NonceCache,
    started_at: u64,
}

impl Verifier {
    /// `keys` maps key id to the raw 32-byte Ed25519 public key. `started_at` (Unix seconds) is when this nonce
    /// memory began: any ticket that a previous process could have accepted is refused (`issued_before_start`).
    pub fn new(keys: HashMap<String, Vec<u8>>, nonce_capacity: usize, started_at: u64) -> Self {
        Verifier { keys, nonces: NonceCache::new(nonce_capacity), started_at }
    }

    /// The earliest `iat` this verifier accepts.
    pub fn first_accepted_iat(&self) -> u64 {
        self.started_at + CLOCK_SKEW_SECONDS + 1
    }

    /// Trusted key ids, sorted; public fingerprints the IQ compares with the app's issuer key.
    pub fn key_ids(&self) -> Vec<String> {
        let mut ids: Vec<String> = self.keys.keys().cloned().collect();
        ids.sort();
        ids
    }

    /// Signature, canonical form, schema, time window, then the nonce is burned.
    pub fn verify(&self, token: Option<&str>, now_seconds: u64) -> Result<Ticket, Refusal> {
        let token = token.ok_or(Refusal::Missing)?;
        let (payload, signature) = split(token)?;
        let ticket = parse(&payload)?;
        let key = self.keys.get(&ticket.kid).ok_or(Refusal::UnknownKey)?;
        UnparsedPublicKey::new(&ED25519, key).verify(&payload, &signature).map_err(|_| Refusal::BadSignature)?;
        check_window(&ticket, now_seconds)?;
        issued_after_start(&ticket, self.started_at)?;
        self.nonces.consume(&ticket.nonce, ticket.exp, now_seconds)?;
        Ok(ticket)
    }
}

fn split(token: &str) -> Result<(Vec<u8>, Vec<u8>), Refusal> {
    if token.len() > MAX_TOKEN_LENGTH {
        return Err(Refusal::Malformed);
    }
    let parts: Vec<&str> = token.split('.').collect();
    if parts.len() != 3 || parts[0] != PREFIX {
        return Err(Refusal::Malformed);
    }
    let payload = URL_SAFE_NO_PAD.decode(parts[1]).map_err(|_| Refusal::Malformed)?;
    let signature = URL_SAFE_NO_PAD.decode(parts[2]).map_err(|_| Refusal::Malformed)?;
    if payload.is_empty() || signature.len() != 64 {
        return Err(Refusal::Malformed);
    }
    Ok((payload, signature))
}

fn parse(payload: &[u8]) -> Result<Ticket, Refusal> {
    let ticket: Ticket = serde_json::from_slice(payload).map_err(|_| Refusal::Malformed)?;
    if !in_domain(&ticket) {
        return Err(Refusal::Malformed);
    }
    // One ticket, one byte encoding: the signed bytes must be the RFC 8785 form.
    if canonical(&ticket).as_bytes() != payload {
        return Err(Refusal::NonCanonical);
    }
    Ok(ticket)
}

fn check_window(ticket: &Ticket, now: u64) -> Result<(), Refusal> {
    if ticket.exp <= ticket.iat || ticket.exp - ticket.iat > MAX_TTL_SECONDS {
        return Err(Refusal::TtlTooLong);
    }
    if now + CLOCK_SKEW_SECONDS < ticket.iat {
        return Err(Refusal::NotYetValid);
    }
    if now >= ticket.exp + CLOCK_SKEW_SECONDS {
        return Err(Refusal::Expired);
    }
    Ok(())
}

/// The nonce memory is per process. A ticket presented to an earlier process was issued before this one started,
/// by the issuer's clock at most `CLOCK_SKEW_SECONDS` ahead of ours, and `iat` is rounded down: so every such ticket
/// has `iat <= started_at + CLOCK_SKEW_SECONDS`, and refusing those closes the replay-after-restart window without
/// persisting nonces. The cost: tickets issued up to about six seconds after a (re)start are refused too; the
/// engines do not retry an attempt, so the caller sees a refusal and a new attempt gets a new ticket.
fn issued_after_start(ticket: &Ticket, started_at: u64) -> Result<(), Refusal> {
    if ticket.iat <= started_at + CLOCK_SKEW_SECONDS {
        return Err(Refusal::IssuedBeforeStart);
    }
    Ok(())
}

/// RFC 8785 text of a version 1 ticket. Its domain (printable ASCII without quote or backslash, safe integers)
/// needs no escaping, and members are listed in UTF-16 code-unit order, which for ASCII names is byte order.
pub fn canonical(t: &Ticket) -> String {
    let reservation = match &t.reservation {
        Some(value) => format!("\"{value}\""),
        None => "null".to_string(),
    };
    format!(
        concat!(
            "{{\"attempt\":\"{}\",\"exp\":{},\"host\":\"{}\",\"iat\":{},\"kid\":\"{}\",\"maxBodyBytes\":{},",
            "\"maxTokens\":{},\"method\":\"{}\",\"model\":\"{}\",\"nonce\":\"{}\",\"path\":\"{}\",",
            "\"provider\":\"{}\",\"reservation\":{},\"revision\":\"{}\",\"route\":\"{}\",\"run\":\"{}\",",
            "\"turn\":{},\"v\":{}}}"
        ),
        t.attempt,
        t.exp,
        t.host,
        t.iat,
        t.kid,
        t.max_body_bytes,
        t.max_tokens,
        t.method,
        t.model,
        t.nonce,
        t.path,
        t.provider,
        reservation,
        t.revision,
        t.route,
        t.run,
        t.turn,
        t.v
    )
}

fn in_domain(t: &Ticket) -> bool {
    let texts = [&t.kid, &t.run, &t.attempt, &t.route, &t.revision, &t.provider, &t.model, &t.host, &t.path, &t.nonce];
    let ints = [t.turn, t.max_tokens, t.max_body_bytes, t.iat, t.exp];
    t.v == 1
        && t.method == "POST"
        && texts.iter().all(|s| is_text(s))
        && t.reservation.as_deref().is_none_or(is_text)
        && ints.iter().all(|n| *n <= MAX_SAFE_INTEGER)
}

fn is_text(value: &str) -> bool {
    (1..=256).contains(&value.len()) && value.bytes().all(|b| (0x20..=0x7e).contains(&b) && b != b'"' && b != b'\\')
}

/// A nonce is kept until its ticket can no longer verify; a full cache refuses rather than forgets.
pub struct NonceCache {
    seen: Mutex<HashMap<String, u64>>,
    capacity: usize,
}

impl NonceCache {
    pub fn new(capacity: usize) -> Self {
        NonceCache { seen: Mutex::new(HashMap::new()), capacity }
    }

    fn consume(&self, nonce: &str, exp: u64, now: u64) -> Result<(), Refusal> {
        let mut seen = self.seen.lock().map_err(|_| Refusal::ReplayCacheFull)?;
        seen.retain(|_, until| *until > now);
        if seen.contains_key(nonce) {
            return Err(Refusal::Replayed);
        }
        if seen.len() >= self.capacity {
            return Err(Refusal::ReplayCacheFull);
        }
        seen.insert(nonce.to_string(), exp + CLOCK_SKEW_SECONDS);
        Ok(())
    }
}

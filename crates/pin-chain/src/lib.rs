//! Pin Trail verification, shared by the anchor witness and offline tools.
//!
//! Pure functions over bytes: nothing here opens files, sockets or databases, and nothing needs the network.
//! The rules mirror `pin_append_event` (deploy/migrations/0014_trail_anchors.sql) and
//! `apps/server/src/trail-chain.ts`:
//!
//! - each event hash is `sha256_hex(prev_hash + "\n" + payload_text)` over the exact stored payload text, and the
//!   first event of a workspace links to 64 zeros;
//! - an anchor signs the exact bytes of its JSON statement with Ed25519, and its `keyId` is the first 16 hex digits
//!   of the SHA-256 of the DER (SPKI) public key;
//! - an RFC 3161 token is checked as CMS SignedData against a trust anchor the caller supplies (see [`tsa`]).
#![forbid(unsafe_code)]

pub mod anchor;
pub mod chain;
pub mod keys;
pub mod tsa;

mod hex;

pub use anchor::{open_anchor, parse_anchor_file, AnchorProblem, AnchorStatement, SignedAnchor, Trigger, TsaStamp};
pub use chain::{
    check_extension, check_links, link_hash, ChainReport, ChainVerifier, Extension, ExtensionError, Head, Link, GENESIS,
};
pub use hex::{sha256_hex, to_hex};
pub use keys::{key_id, public_key_from_pem, KeyError};

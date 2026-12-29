//! Pin anchor witness: holds the Trail anchor signing key outside the app, and signs a workspace's new head only
//! when the submitted chain segment extends the last head it signed. See docs/architecture/trail-anchoring.md.
#![forbid(unsafe_code)]

pub mod config;
pub mod http;
pub mod log;
pub mod rotation;
pub mod tsa_client;
pub mod witness;

//! Ed25519 key handling in the formats Pin already uses: PKCS#8 PEM private keys (`openssl genpkey -algorithm
//! ed25519`) and SPKI PEM public keys (`anchor-key-<keyId>.pub`).
use std::fmt;

use ed25519_dalek::pkcs8::{
    spki::der::pem::LineEnding, DecodePrivateKey, DecodePublicKey, EncodePrivateKey, EncodePublicKey,
};
use ed25519_dalek::{SigningKey, VerifyingKey};

use crate::hex::sha256_hex;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum KeyError {
    NotEd25519PublicKey,
    NotEd25519PrivateKey,
}

impl fmt::Display for KeyError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            KeyError::NotEd25519PublicKey => "not an Ed25519 public key in SPKI PEM form",
            KeyError::NotEd25519PrivateKey => "not an Ed25519 private key in PKCS#8 PEM form",
        })
    }
}

impl std::error::Error for KeyError {}

/// The first 16 hex digits of SHA-256 over the DER (SPKI) public key, as `keyIdOf` in `trail-chain.ts`.
pub fn key_id(key: &VerifyingKey) -> String {
    sha256_hex(spki_der(key).as_slice())[..16].to_string()
}

pub fn spki_der(key: &VerifyingKey) -> Vec<u8> {
    key.to_public_key_der().expect("an Ed25519 key always encodes").as_bytes().to_vec()
}

pub fn public_key_pem(key: &VerifyingKey) -> String {
    key.to_public_key_pem(LineEnding::LF).expect("an Ed25519 key always encodes")
}

pub fn public_key_from_pem(pem: &str) -> Result<VerifyingKey, KeyError> {
    VerifyingKey::from_public_key_pem(pem.trim()).map_err(|_| KeyError::NotEd25519PublicKey)
}

pub fn signing_key_from_pem(pem: &str) -> Result<SigningKey, KeyError> {
    SigningKey::from_pkcs8_pem(pem.trim()).map_err(|_| KeyError::NotEd25519PrivateKey)
}

/// PKCS#8 PEM of a new key, readable by Node's `createPrivateKey` and by `openssl pkey`.
pub fn signing_key_pem(key: &SigningKey) -> String {
    key.to_pkcs8_pem(LineEnding::LF).expect("an Ed25519 key always encodes").to_string()
}

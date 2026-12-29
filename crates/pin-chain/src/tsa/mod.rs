//! RFC 3161 timestamps: request building, response unwrapping and full token verification.
//!
//! [`verify_token`] checks, without any network access:
//!
//! 1. the token is CMS `SignedData` with exactly one signer and `id-ct-TSTInfo` content;
//! 2. the TSTInfo message imprint is the SHA-256 (or SHA-384/512) of the anchor statement, and the nonce matches
//!    when the caller knows it;
//! 3. the signed attributes carry the TSTInfo content type and the digest of the encapsulated TSTInfo, and
//!    an ESS `signingCertificateV2` hash, when present, names the signer certificate;
//! 4. the signature over the DER signed attributes verifies with the signer certificate's key (RSA PKCS#1 v1.5,
//!    ECDSA P-256/P-384, or Ed25519);
//! 5. the signer certificate has a critical extended key usage containing `id-kp-timeStamping`;
//! 6. a path from the signer to one of the caller's trust anchors verifies signature by signature, every
//!    certificate on it is valid at `genTime`, and every issuer below the anchor is a CA.
//!
//! Not checked: revocation (CRL/OCSP), name and policy constraints, path length limits, RSA-PSS signatures and the
//! SHA-1 hash of a legacy ESS `signingCertificate` (v1). The trust anchors are the verifier's choice; nothing is
//! fetched.
mod der_walk;
mod path;
mod sig;
mod time;
mod token;

use std::fmt;

use sha2::{Digest, Sha256};
use x509_cert::Certificate;

use der_walk::{malformed, tlv, Tlv};
pub use time::{format_rfc3339_millis, generalized_time_to_unix};
pub use token::TokenInfo;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TsaError {
    Malformed(String),
    Refused(u64),
    NoToken,
    ImprintMismatch,
    NonceMismatch,
    Unsupported(String),
    BadSignature(String),
    Untrusted(String),
}

impl fmt::Display for TsaError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            TsaError::Malformed(what) => write!(f, "malformed timestamp: {what}"),
            TsaError::Refused(status) => write!(f, "TSA refused the request (status {status})"),
            TsaError::NoToken => f.write_str("TSA response carries no token"),
            TsaError::ImprintMismatch => f.write_str("token does not cover this statement"),
            TsaError::NonceMismatch => f.write_str("token nonce differs from the request"),
            TsaError::Unsupported(what) => write!(f, "unsupported: {what}"),
            TsaError::BadSignature(what) => write!(f, "signature does not verify: {what}"),
            TsaError::Untrusted(what) => write!(f, "not trusted: {what}"),
        }
    }
}

impl std::error::Error for TsaError {}

/// Trust anchors for TSA certificates, from a PEM bundle the verifier controls.
pub struct TrustAnchors {
    pub(crate) certificates: Vec<Certificate>,
    pub(crate) raw: Vec<Vec<u8>>,
}

impl TrustAnchors {
    pub fn from_pem(pem: &str) -> Result<Self, TsaError> {
        let certificates = Certificate::load_pem_chain(pem.as_bytes()).map_err(|_| malformed("trust anchor PEM"))?;
        if certificates.is_empty() {
            return Err(malformed("trust anchor PEM holds no certificate"));
        }
        let raw = certificates.iter().map(|c| der::Encode::to_der(c).expect("parsed certificates encode")).collect();
        Ok(TrustAnchors { certificates, raw })
    }
}

/// A TimeStampReq for SHA-256(statement) with a nonce, asking for the TSA certificate (`tsa.ts` does the same).
pub fn time_stamp_request(statement: &[u8], nonce: &[u8]) -> Vec<u8> {
    let imprint = Sha256::digest(statement);
    let sha256 = tlv(0x30, &[tlv(0x06, &oids::SHA256_DER), vec![0x05, 0x00]].concat());
    let message_imprint = tlv(0x30, &[sha256, tlv(0x04, &imprint)].concat());
    let body = [tlv(0x02, &[1]), message_imprint, tlv(0x02, &positive(nonce)), tlv(0x01, &[0xff])].concat();
    tlv(0x30, &body)
}

/// Unwraps a TimeStampResp: the token (ContentInfo DER) when the status is granted (0 or 1).
pub fn granted_token(response: &[u8]) -> Result<Vec<u8>, TsaError> {
    let mut outer = Tlv::parse(response, "TimeStampResp")?
        .expect(der::Tag::Sequence, "TimeStampResp")?
        .children("TimeStampResp")?;
    let mut status =
        outer.next("PKIStatusInfo")?.expect(der::Tag::Sequence, "PKIStatusInfo")?.children("PKIStatusInfo")?;
    let code = status.next("PKIStatus")?.small_uint("PKIStatus")?;
    if code > 1 {
        return Err(TsaError::Refused(code));
    }
    if outer.is_empty() {
        return Err(TsaError::NoToken);
    }
    Ok(outer.next("timeStampToken")?.expect(der::Tag::Sequence, "timeStampToken")?.raw.to_vec())
}

/// The structural check `tsa.ts` makes: the token bytes contain SHA-256(statement). Not a signature check.
pub fn token_covers(token: &[u8], statement: &[u8]) -> bool {
    let imprint = Sha256::digest(statement);
    token.windows(imprint.len()).any(|w| w == imprint.as_slice())
}

/// Full verification of a token for this statement against the caller's trust anchors (see the module docs).
pub fn verify_token(
    token: &[u8],
    statement: &[u8],
    nonce: Option<&[u8]>,
    trust: &TrustAnchors,
) -> Result<TokenInfo, TsaError> {
    let signed = token::SignedToken::parse(token)?;
    signed.check_imprint(statement)?;
    if let Some(nonce) = nonce {
        if signed.info.nonce.as_deref() != Some(strip_zeros(nonce)) {
            return Err(TsaError::NonceMismatch);
        }
    }
    let signer = signed.verify_signer()?;
    path::verify_path(signer, &signed.certificates, trust, signed.info.gen_time_unix)?;
    Ok(signed.info.summary(&signer.certificate))
}

/// DER INTEGER content for unsigned bytes: no leading zeros, a zero pad when the top bit is set.
fn positive(bytes: &[u8]) -> Vec<u8> {
    let trimmed = strip_zeros(bytes);
    if trimmed.is_empty() {
        return vec![0];
    }
    let mut out = Vec::with_capacity(trimmed.len() + 1);
    if trimmed[0] & 0x80 != 0 {
        out.push(0);
    }
    out.extend_from_slice(trimmed);
    out
}

fn strip_zeros(bytes: &[u8]) -> &[u8] {
    let start = bytes.iter().position(|b| *b != 0).unwrap_or(bytes.len());
    &bytes[start..]
}

pub(crate) mod oids {
    use der::asn1::ObjectIdentifier as Oid;

    pub const SHA256_DER: [u8; 9] = [0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04, 0x02, 0x01];
    pub const SIGNED_DATA: Oid = Oid::new_unwrap("1.2.840.113549.1.7.2");
    pub const TST_INFO: Oid = Oid::new_unwrap("1.2.840.113549.1.9.16.1.4");
    pub const CONTENT_TYPE: Oid = Oid::new_unwrap("1.2.840.113549.1.9.3");
    pub const MESSAGE_DIGEST: Oid = Oid::new_unwrap("1.2.840.113549.1.9.4");
    pub const SIGNING_CERTIFICATE_V2: Oid = Oid::new_unwrap("1.2.840.113549.1.9.16.2.47");
    pub const SHA256: Oid = Oid::new_unwrap("2.16.840.1.101.3.4.2.1");
    pub const SHA384: Oid = Oid::new_unwrap("2.16.840.1.101.3.4.2.2");
    pub const SHA512: Oid = Oid::new_unwrap("2.16.840.1.101.3.4.2.3");
    pub const RSA: Oid = Oid::new_unwrap("1.2.840.113549.1.1.1");
    pub const RSA_SHA256: Oid = Oid::new_unwrap("1.2.840.113549.1.1.11");
    pub const RSA_SHA384: Oid = Oid::new_unwrap("1.2.840.113549.1.1.12");
    pub const RSA_SHA512: Oid = Oid::new_unwrap("1.2.840.113549.1.1.13");
    pub const ECDSA_SHA256: Oid = Oid::new_unwrap("1.2.840.10045.4.3.2");
    pub const ECDSA_SHA384: Oid = Oid::new_unwrap("1.2.840.10045.4.3.3");
    pub const ECDSA_SHA512: Oid = Oid::new_unwrap("1.2.840.10045.4.3.4");
    pub const EC_PUBLIC_KEY: Oid = Oid::new_unwrap("1.2.840.10045.2.1");
    pub const P256: Oid = Oid::new_unwrap("1.2.840.10045.3.1.7");
    pub const P384: Oid = Oid::new_unwrap("1.3.132.0.34");
    pub const ED25519: Oid = Oid::new_unwrap("1.3.101.112");
    pub const EXTENDED_KEY_USAGE: Oid = Oid::new_unwrap("2.5.29.37");
    pub const TIME_STAMPING: Oid = Oid::new_unwrap("1.3.6.1.5.5.7.3.8");
    pub const BASIC_CONSTRAINTS: Oid = Oid::new_unwrap("2.5.29.19");
    pub const SUBJECT_KEY_ID: Oid = Oid::new_unwrap("2.5.29.14");
}

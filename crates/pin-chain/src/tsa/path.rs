//! Certification path from the TSA signer to a caller-supplied trust anchor (signatures, validity, CA flag).
use der::{Encode, Tag};
use x509_cert::Certificate;

use super::der_walk::Tlv;
use super::sig;
use super::token::CertEntry;
use super::{oids, TrustAnchors, TsaError};

const MAX_DEPTH: usize = 8;

/// Walks issuer by issuer until a trust anchor signs the current certificate. Every certificate on the way must be
/// valid at `at` (the token's genTime); every intermediate must be a CA.
pub(crate) fn verify_path(
    signer: &CertEntry,
    pool: &[CertEntry],
    trust: &TrustAnchors,
    at: i64,
) -> Result<(), TsaError> {
    let mut current = signer;
    for _ in 0..MAX_DEPTH {
        valid_at(&current.certificate, at)?;
        if trust.raw.iter().any(|raw| raw == &current.raw) {
            return Ok(());
        }
        let issuer = current.certificate.tbs_certificate().issuer();
        for anchor in trust.certificates.iter().filter(|a| a.tbs_certificate().subject() == issuer) {
            if signed_by(current, anchor).is_ok() {
                return valid_at(anchor, at);
            }
        }
        current = pool
            .iter()
            .filter(|c| !std::ptr::eq(*c, current) && c.certificate.tbs_certificate().subject() == issuer)
            .find(|c| is_ca(&c.certificate) && signed_by(current, &c.certificate).is_ok())
            .ok_or_else(|| TsaError::Untrusted("no certification path to a trust anchor".into()))?;
    }
    Err(TsaError::Untrusted("certification path too long".into()))
}

fn signed_by(child: &CertEntry, issuer: &Certificate) -> Result<(), TsaError> {
    let tbs = Tlv::parse(&child.raw, "certificate")?.children("certificate")?.next("tbsCertificate")?.raw;
    let spki = issuer
        .tbs_certificate()
        .subject_public_key_info()
        .to_der()
        .map_err(|_| TsaError::Malformed("issuer key".into()))?;
    let algorithm = &child.certificate.signature_algorithm().oid;
    let signature =
        child.certificate.signature().as_bytes().ok_or_else(|| TsaError::Malformed("certificate signature".into()))?;
    sig::verify(&spki, algorithm, None, tbs, signature)
}

fn valid_at(cert: &Certificate, at: i64) -> Result<(), TsaError> {
    let validity = cert.tbs_certificate().validity();
    let from = validity.not_before.to_unix_duration().as_secs() as i64;
    let until = validity.not_after.to_unix_duration().as_secs() as i64;
    if (from..=until).contains(&at) {
        Ok(())
    } else {
        Err(TsaError::Untrusted(format!(
            "certificate {} is not valid at the timestamp time",
            cert.tbs_certificate().subject()
        )))
    }
}

fn is_ca(cert: &Certificate) -> bool {
    let Some(extension) =
        cert.tbs_certificate().extensions().and_then(|e| e.iter().find(|e| e.extn_id == oids::BASIC_CONSTRAINTS))
    else {
        return false;
    };
    let first = Tlv::parse(extension.extn_value.as_bytes(), "basicConstraints")
        .and_then(|t| t.children("basicConstraints")?.next("cA"));
    matches!(first, Ok(t) if t.tag == Tag::Boolean && t.value == [0xff])
}

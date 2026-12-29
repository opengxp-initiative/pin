//! Signature verification for the algorithms TSAs and their CAs use in practice.
use der::{asn1::ObjectIdentifier, Decode};
use sha2::{Digest, Sha256, Sha384, Sha512};
use spki::SubjectPublicKeyInfoRef;

use super::{oids, TsaError};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum HashAlg {
    Sha256,
    Sha384,
    Sha512,
}

impl HashAlg {
    pub fn from_oid(oid: &ObjectIdentifier) -> Result<Self, TsaError> {
        match *oid {
            oids::SHA256 => Ok(HashAlg::Sha256),
            oids::SHA384 => Ok(HashAlg::Sha384),
            oids::SHA512 => Ok(HashAlg::Sha512),
            _ => Err(TsaError::Unsupported(format!("digest algorithm {oid}"))),
        }
    }

    pub fn digest(self, data: &[u8]) -> Vec<u8> {
        match self {
            HashAlg::Sha256 => Sha256::digest(data).to_vec(),
            HashAlg::Sha384 => Sha384::digest(data).to_vec(),
            HashAlg::Sha512 => Sha512::digest(data).to_vec(),
        }
    }
}

enum Scheme {
    Rsa(HashAlg),
    Ecdsa(HashAlg),
    Ed25519,
}

/// Verifies `signature` over `message` with the key in `spki` (DER). `digest` is the CMS digest algorithm, used
/// when the signature algorithm names only the key type (`rsaEncryption`, `id-ecPublicKey`).
pub(crate) fn verify(
    spki: &[u8],
    algorithm: &ObjectIdentifier,
    digest: Option<HashAlg>,
    message: &[u8],
    signature: &[u8],
) -> Result<(), TsaError> {
    let needs_digest =
        || digest.ok_or_else(|| TsaError::Unsupported(format!("signature algorithm {algorithm} without a digest")));
    let scheme = match *algorithm {
        oids::RSA => Scheme::Rsa(needs_digest()?),
        oids::RSA_SHA256 => Scheme::Rsa(HashAlg::Sha256),
        oids::RSA_SHA384 => Scheme::Rsa(HashAlg::Sha384),
        oids::RSA_SHA512 => Scheme::Rsa(HashAlg::Sha512),
        oids::EC_PUBLIC_KEY => Scheme::Ecdsa(needs_digest()?),
        oids::ECDSA_SHA256 => Scheme::Ecdsa(HashAlg::Sha256),
        oids::ECDSA_SHA384 => Scheme::Ecdsa(HashAlg::Sha384),
        oids::ECDSA_SHA512 => Scheme::Ecdsa(HashAlg::Sha512),
        oids::ED25519 => Scheme::Ed25519,
        _ => return Err(TsaError::Unsupported(format!("signature algorithm {algorithm}"))),
    };
    let ok = match scheme {
        Scheme::Rsa(hash) => verify_rsa(spki, hash, message, signature)?,
        Scheme::Ecdsa(hash) => verify_ecdsa(spki, &hash.digest(message), signature)?,
        Scheme::Ed25519 => verify_ed25519(spki, message, signature)?,
    };
    if ok {
        Ok(())
    } else {
        Err(TsaError::BadSignature(format!("{algorithm}")))
    }
}

fn verify_rsa(spki: &[u8], hash: HashAlg, message: &[u8], signature: &[u8]) -> Result<bool, TsaError> {
    use rsa::{pkcs8::DecodePublicKey, Pkcs1v15Sign, PublicKey};
    let key = PublicKey::from_public_key_der(spki).map_err(|_| key_error("RSA"))?;
    let scheme = match hash {
        HashAlg::Sha256 => Pkcs1v15Sign::new::<Sha256>(),
        HashAlg::Sha384 => Pkcs1v15Sign::new::<Sha384>(),
        HashAlg::Sha512 => Pkcs1v15Sign::new::<Sha512>(),
    };
    Ok(key.verify(scheme, &hash.digest(message), signature).is_ok())
}

fn verify_ecdsa(spki: &[u8], prehash: &[u8], signature: &[u8]) -> Result<bool, TsaError> {
    use p256::ecdsa::signature::hazmat::PrehashVerifier;
    let info = SubjectPublicKeyInfoRef::from_der(spki).map_err(|_| key_error("EC"))?;
    let curve = info.algorithm.parameters_oid().map_err(|_| key_error("EC"))?;
    match curve {
        oids::P256 => {
            use p256::pkcs8::DecodePublicKey;
            let key = p256::ecdsa::VerifyingKey::from_public_key_der(spki).map_err(|_| key_error("P-256"))?;
            let sig = p256::ecdsa::Signature::from_der(signature)
                .map_err(|_| TsaError::BadSignature("ECDSA encoding".into()))?;
            Ok(key.verify_prehash(prehash, &sig).is_ok())
        }
        oids::P384 => {
            use p384::pkcs8::DecodePublicKey;
            let key = p384::ecdsa::VerifyingKey::from_public_key_der(spki).map_err(|_| key_error("P-384"))?;
            let sig = p384::ecdsa::Signature::from_der(signature)
                .map_err(|_| TsaError::BadSignature("ECDSA encoding".into()))?;
            Ok(key.verify_prehash(prehash, &sig).is_ok())
        }
        other => Err(TsaError::Unsupported(format!("elliptic curve {other}"))),
    }
}

fn verify_ed25519(spki: &[u8], message: &[u8], signature: &[u8]) -> Result<bool, TsaError> {
    use ed25519_dalek::pkcs8::DecodePublicKey;
    let key = ed25519_dalek::VerifyingKey::from_public_key_der(spki).map_err(|_| key_error("Ed25519"))?;
    let sig =
        ed25519_dalek::Signature::from_slice(signature).map_err(|_| TsaError::BadSignature("Ed25519 length".into()))?;
    Ok(key.verify_strict(message, &sig).is_ok())
}

fn key_error(kind: &str) -> TsaError {
    TsaError::Malformed(format!("{kind} public key"))
}

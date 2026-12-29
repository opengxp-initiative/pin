//! The CMS SignedData of a timestamp token (RFC 5652, RFC 3161 §2.4.2) and its TSTInfo.
use der::{Decode, Encode, Tag};
use serde::Serialize;
use x509_cert::Certificate;

use super::der_walk::{context, malformed, tlv, Tlv};
use super::sig::{self, HashAlg};
use super::{oids, TsaError};
use crate::hex::to_hex;

pub(crate) struct CertEntry {
    pub raw: Vec<u8>,
    pub certificate: Certificate,
}

enum SignerId<'a> {
    IssuerSerial { issuer: &'a [u8], serial: &'a [u8] },
    KeyId(&'a [u8]),
}

struct SignerInfo<'a> {
    id: SignerId<'a>,
    digest: HashAlg,
    signed_attrs: &'a [u8],
    algorithm: der::asn1::ObjectIdentifier,
    signature: &'a [u8],
}

pub(crate) struct TstInfo {
    policy: String,
    imprint_alg: HashAlg,
    imprint: Vec<u8>,
    serial: Vec<u8>,
    gen_time: String,
    pub gen_time_unix: i64,
    pub nonce: Option<Vec<u8>>,
}

/// What a verified token says, for reports.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenInfo {
    pub gen_time: String,
    pub policy: String,
    pub serial_number: String,
    pub nonce: Option<String>,
    pub tsa_subject: String,
}

pub(crate) struct SignedToken<'a> {
    pub info: TstInfo,
    pub certificates: Vec<CertEntry>,
    e_content: &'a [u8],
    signer: SignerInfo<'a>,
}

impl<'a> SignedToken<'a> {
    pub fn parse(token: &'a [u8]) -> Result<Self, TsaError> {
        let mut content_info =
            Tlv::parse(token, "ContentInfo")?.expect(Tag::Sequence, "ContentInfo")?.children("ContentInfo")?;
        if content_info.next("contentType")?.oid("contentType")? != oids::SIGNED_DATA {
            return Err(malformed("token is not SignedData"));
        }
        let explicit = content_info.next("content")?.expect(context(0, true), "content")?;
        let signed_data = explicit.children("content")?.next("SignedData")?.expect(Tag::Sequence, "SignedData")?;
        let mut fields = signed_data.children("SignedData")?;
        // RFC 5652 §5.1: version 3 whenever the content is not id-data.
        if fields.next("version")?.small_uint("version")? != 3 {
            return Err(malformed("SignedData version"));
        }
        fields.next("digestAlgorithms")?.expect(Tag::Set, "digestAlgorithms")?;
        let e_content = encapsulated_tst_info(fields.next("encapContentInfo")?)?;
        let certificates = match fields.optional(context(0, true), "certificates")? {
            Some(set) => certificates(set)?,
            None => Vec::new(),
        };
        fields.optional(context(1, true), "crls")?;
        let signers =
            fields.next("signerInfos")?.expect(Tag::Set, "signerInfos")?.children("signerInfos")?.rest("SignerInfo")?;
        let [signer] = signers.as_slice() else {
            return Err(malformed("a timestamp token has exactly one signer"));
        };
        Ok(SignedToken { info: tst_info(e_content)?, certificates, e_content, signer: signer_info(*signer)? })
    }

    pub fn check_imprint(&self, statement: &[u8]) -> Result<(), TsaError> {
        if self.info.imprint_alg.digest(statement) == self.info.imprint {
            Ok(())
        } else {
            Err(TsaError::ImprintMismatch)
        }
    }

    /// Finds the signer certificate, checks the signed attributes and the signature, and the timestamping EKU.
    pub fn verify_signer(&self) -> Result<&CertEntry, TsaError> {
        let cert = self.find_signer()?;
        self.check_attributes(cert)?;
        let message = tlv(0x31, self.signer.signed_attrs);
        let spki = cert
            .certificate
            .tbs_certificate()
            .subject_public_key_info()
            .to_der()
            .map_err(|_| malformed("signer key"))?;
        sig::verify(&spki, &self.signer.algorithm, Some(self.signer.digest), &message, self.signer.signature)?;
        require_timestamping(&cert.certificate)?;
        Ok(cert)
    }

    fn find_signer(&self) -> Result<&CertEntry, TsaError> {
        self.certificates
            .iter()
            .find(|entry| match self.signer.id {
                SignerId::IssuerSerial { issuer, serial } => {
                    let tbs = entry.certificate.tbs_certificate();
                    tbs.issuer().to_der().ok().as_deref() == Some(issuer)
                        && trim(tbs.serial_number().as_bytes()) == trim(serial)
                }
                SignerId::KeyId(id) => subject_key_id(&entry.certificate).as_deref() == Some(id),
            })
            .ok_or_else(|| TsaError::Untrusted("the token does not carry its signer certificate".into()))
    }

    fn check_attributes(&self, cert: &CertEntry) -> Result<(), TsaError> {
        let mut content_type = None;
        let mut message_digest = None;
        let mut signing_cert = None;
        let set = tlv(0x31, self.signer.signed_attrs);
        for attribute in Tlv::parse(&set, "signedAttrs")?.children("signedAttrs")?.rest("Attribute")? {
            let mut parts = attribute.expect(Tag::Sequence, "Attribute")?.children("Attribute")?;
            let oid = parts.next("attrType")?.oid("attrType")?;
            let value =
                parts.next("attrValues")?.expect(Tag::Set, "attrValues")?.children("attrValues")?.next("attrValue")?;
            match oid {
                oids::CONTENT_TYPE => content_type = Some(value.oid("content-type")?),
                oids::MESSAGE_DIGEST => message_digest = Some(value.expect(Tag::OctetString, "message-digest")?.value),
                oids::SIGNING_CERTIFICATE_V2 => signing_cert = Some(value),
                _ => {}
            }
        }
        if content_type != Some(oids::TST_INFO) {
            return Err(TsaError::BadSignature("signed content type is not TSTInfo".into()));
        }
        if message_digest != Some(self.signer.digest.digest(self.e_content).as_slice()) {
            return Err(TsaError::BadSignature("message digest does not match the TSTInfo".into()));
        }
        match signing_cert {
            Some(value) => check_ess_cert_id(value, &cert.raw),
            None => Ok(()),
        }
    }
}

impl TstInfo {
    pub fn summary(&self, signer: &Certificate) -> TokenInfo {
        TokenInfo {
            gen_time: self.gen_time.clone(),
            policy: self.policy.clone(),
            serial_number: to_hex(&self.serial),
            nonce: self.nonce.as_deref().map(to_hex),
            tsa_subject: signer.tbs_certificate().subject().to_string(),
        }
    }
}

fn encapsulated_tst_info(tlv: Tlv<'_>) -> Result<&[u8], TsaError> {
    let mut parts = tlv.expect(Tag::Sequence, "encapContentInfo")?.children("encapContentInfo")?;
    if parts.next("eContentType")?.oid("eContentType")? != oids::TST_INFO {
        return Err(malformed("content is not TSTInfo"));
    }
    let explicit = parts.next("eContent")?.expect(context(0, true), "eContent")?;
    Ok(explicit.children("eContent")?.next("eContent")?.expect(Tag::OctetString, "eContent")?.value)
}

fn certificates(set: Tlv<'_>) -> Result<Vec<CertEntry>, TsaError> {
    let mut entries = Vec::new();
    for choice in set.children("certificates")?.rest("certificate")? {
        // Other CertificateChoices are context-tagged; only plain X.509 certificates matter here.
        if choice.tag == Tag::Sequence {
            let certificate = Certificate::from_der(choice.raw).map_err(|_| malformed("certificate"))?;
            entries.push(CertEntry { raw: choice.raw.to_vec(), certificate });
        }
    }
    Ok(entries)
}

fn signer_info(tlv: Tlv<'_>) -> Result<SignerInfo<'_>, TsaError> {
    let mut parts = tlv.expect(Tag::Sequence, "SignerInfo")?.children("SignerInfo")?;
    let version = parts.next("version")?.small_uint("version")?;
    let sid = parts.next("sid")?;
    // RFC 5652 §5.3: version 1 with issuerAndSerialNumber, 3 with subjectKeyIdentifier.
    if version != if sid.tag == Tag::Sequence { 1 } else { 3 } {
        return Err(malformed("SignerInfo version"));
    }
    let id = if sid.tag == Tag::Sequence {
        let mut issuer_serial = sid.children("issuerAndSerialNumber")?;
        let issuer = issuer_serial.next("issuer")?.expect(Tag::Sequence, "issuer")?.raw;
        SignerId::IssuerSerial { issuer, serial: issuer_serial.next("serial")?.expect(Tag::Integer, "serial")?.value }
    } else {
        SignerId::KeyId(sid.expect(context(0, false), "subjectKeyIdentifier")?.value)
    };
    let digest = HashAlg::from_oid(&algorithm(parts.next("digestAlgorithm")?)?)?;
    let signed_attrs = parts
        .optional(context(0, true), "signedAttrs")?
        .ok_or_else(|| malformed("a timestamp signer must have signed attributes"))?
        .value;
    let algorithm = algorithm(parts.next("signatureAlgorithm")?)?;
    let signature = parts.next("signature")?.expect(Tag::OctetString, "signature")?.value;
    Ok(SignerInfo { id, digest, signed_attrs, algorithm, signature })
}

fn tst_info(bytes: &[u8]) -> Result<TstInfo, TsaError> {
    let mut parts = Tlv::parse(bytes, "TSTInfo")?.expect(Tag::Sequence, "TSTInfo")?.children("TSTInfo")?;
    if parts.next("version")?.small_uint("version")? != 1 {
        return Err(TsaError::Unsupported("TSTInfo version".into()));
    }
    let policy = parts.next("policy")?.oid("policy")?.to_string();
    let mut imprint =
        parts.next("messageImprint")?.expect(Tag::Sequence, "messageImprint")?.children("messageImprint")?;
    let imprint_alg = HashAlg::from_oid(&algorithm(imprint.next("hashAlgorithm")?)?)?;
    let imprint = imprint.next("hashedMessage")?.expect(Tag::OctetString, "hashedMessage")?.value.to_vec();
    let serial = parts.next("serialNumber")?.unsigned("serialNumber")?.to_vec();
    let time = parts.next("genTime")?.expect(Tag::GeneralizedTime, "genTime")?;
    let gen_time = String::from_utf8(time.value.to_vec()).map_err(|_| malformed("genTime"))?;
    let gen_time_unix = super::generalized_time_to_unix(&gen_time).ok_or_else(|| malformed("genTime"))?;
    parts.optional(Tag::Sequence, "accuracy")?;
    parts.optional(Tag::Boolean, "ordering")?;
    let nonce = parts.optional(Tag::Integer, "nonce")?.map(|n| n.unsigned("nonce").map(<[u8]>::to_vec)).transpose()?;
    Ok(TstInfo { policy, imprint_alg, imprint, serial, gen_time, gen_time_unix, nonce })
}

/// The algorithm OID. Every algorithm accepted here takes no parameters or NULL, so anything else is refused.
pub(crate) fn algorithm(tlv: Tlv<'_>) -> Result<der::asn1::ObjectIdentifier, TsaError> {
    let mut parts = tlv.expect(Tag::Sequence, "AlgorithmIdentifier")?.children("AlgorithmIdentifier")?;
    let oid = parts.next("algorithm")?.oid("algorithm")?;
    if !parts.is_empty() {
        let parameters = parts.next("parameters")?;
        if parameters.tag != Tag::Null || !parameters.value.is_empty() || !parts.is_empty() {
            return Err(TsaError::Unsupported(format!("parameters for {oid}")));
        }
    }
    Ok(oid)
}

/// ESS signingCertificateV2: the first ESSCertIDv2 must hash the signer certificate (RFC 5816).
fn check_ess_cert_id(value: Tlv<'_>, signer: &[u8]) -> Result<(), TsaError> {
    let mut certs = value.expect(Tag::Sequence, "SigningCertificateV2")?.children("SigningCertificateV2")?;
    let mut first = certs
        .next("certs")?
        .expect(Tag::Sequence, "certs")?
        .children("certs")?
        .next("ESSCertIDv2")?
        .children("ESSCertIDv2")?;
    let mut field = first.next("ESSCertIDv2")?;
    let hash = if field.tag == Tag::Sequence {
        let alg = HashAlg::from_oid(&algorithm(field)?)?;
        field = first.next("certHash")?;
        alg
    } else {
        HashAlg::Sha256
    };
    if field.expect(Tag::OctetString, "certHash")?.value == hash.digest(signer).as_slice() {
        Ok(())
    } else {
        Err(TsaError::BadSignature("ESS signing certificate does not name the signer".into()))
    }
}

/// The timestamping EKU must be present and critical (RFC 3161 §2.3).
fn require_timestamping(cert: &Certificate) -> Result<(), TsaError> {
    let extension = cert
        .tbs_certificate()
        .extensions()
        .and_then(|exts| exts.iter().find(|e| e.extn_id == oids::EXTENDED_KEY_USAGE))
        .ok_or_else(|| TsaError::Untrusted("signer certificate has no extended key usage".into()))?;
    let usages =
        Tlv::parse(extension.extn_value.as_bytes(), "extKeyUsage")?.children("extKeyUsage")?.rest("KeyPurposeId")?;
    let stamps = usages.into_iter().any(|u| u.oid("KeyPurposeId").ok() == Some(oids::TIME_STAMPING));
    if extension.critical && stamps {
        Ok(())
    } else {
        Err(TsaError::Untrusted("signer certificate is not a critical timestamping certificate".into()))
    }
}

pub(crate) fn subject_key_id(cert: &Certificate) -> Option<Vec<u8>> {
    let extension = cert.tbs_certificate().extensions()?.iter().find(|e| e.extn_id == oids::SUBJECT_KEY_ID)?;
    Some(
        Tlv::parse(extension.extn_value.as_bytes(), "subjectKeyIdentifier")
            .ok()?
            .expect(Tag::OctetString, "ski")
            .ok()?
            .value
            .to_vec(),
    )
}

fn trim(bytes: &[u8]) -> &[u8] {
    let start = bytes.iter().position(|b| *b != 0).unwrap_or(bytes.len().saturating_sub(1));
    &bytes[start..]
}

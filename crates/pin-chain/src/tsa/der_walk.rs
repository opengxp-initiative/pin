//! A strict DER walker over raw bytes. CMS signature checks need the exact encoded bytes of some fields
//! (signed attributes, encapsulated content, the TBS certificate), so the token is walked TLV by TLV with the
//! `der` crate's reader rather than decoded into owned structures and re-encoded.
use der::{asn1::ObjectIdentifier, AnyRef, Decode, Reader, SliceReader, Tag, TagNumber, Tagged};

use super::TsaError;

/// One TLV: its tag, its content bytes and its whole encoding.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Tlv<'a> {
    pub tag: Tag,
    pub value: &'a [u8],
    pub raw: &'a [u8],
}

impl<'a> Tlv<'a> {
    /// Parses exactly one TLV; trailing bytes are an error.
    pub fn parse(bytes: &'a [u8], what: &str) -> Result<Self, TsaError> {
        let any = AnyRef::from_der(bytes).map_err(|_| malformed(what))?;
        Ok(Tlv { tag: any.tag(), value: any.value(), raw: bytes })
    }

    pub fn expect(self, tag: Tag, what: &str) -> Result<Self, TsaError> {
        if self.tag == tag {
            Ok(self)
        } else {
            Err(malformed(what))
        }
    }

    pub fn children(self, what: &str) -> Result<Children<'a>, TsaError> {
        Ok(Children { reader: SliceReader::new(self.value).map_err(|_| malformed(what))? })
    }

    pub fn oid(self, what: &str) -> Result<ObjectIdentifier, TsaError> {
        self.expect(Tag::ObjectIdentifier, what)?;
        ObjectIdentifier::from_bytes(self.value).map_err(|_| malformed(what))
    }

    /// The bytes of a non-negative INTEGER without its sign-padding zero.
    pub fn unsigned(self, what: &str) -> Result<&'a [u8], TsaError> {
        self.expect(Tag::Integer, what)?;
        match self.value {
            [] => Err(malformed(what)),
            [first, ..] if first & 0x80 != 0 => Err(malformed(what)),
            [0, rest @ ..] if !rest.is_empty() => Ok(rest),
            value => Ok(value),
        }
    }

    pub fn small_uint(self, what: &str) -> Result<u64, TsaError> {
        let bytes = self.unsigned(what)?;
        if bytes.len() > 8 {
            return Err(malformed(what));
        }
        Ok(bytes.iter().fold(0u64, |n, b| (n << 8) | u64::from(*b)))
    }
}

/// The elements of a constructed TLV, in order.
pub(crate) struct Children<'a> {
    reader: SliceReader<'a>,
}

impl<'a> Children<'a> {
    pub fn next(&mut self, what: &str) -> Result<Tlv<'a>, TsaError> {
        if self.reader.is_finished() {
            return Err(malformed(what));
        }
        let raw = self.reader.tlv_bytes().map_err(|_| malformed(what))?;
        Tlv::parse(raw, what)
    }

    /// The next element only when it carries `tag` (an OPTIONAL field).
    pub fn optional(&mut self, tag: Tag, what: &str) -> Result<Option<Tlv<'a>>, TsaError> {
        match Tag::peek(&self.reader) {
            Ok(next) if next == tag && !self.reader.is_finished() => self.next(what).map(Some),
            _ => Ok(None),
        }
    }

    pub fn is_empty(&self) -> bool {
        self.reader.is_finished()
    }

    pub fn rest(mut self, what: &str) -> Result<Vec<Tlv<'a>>, TsaError> {
        let mut all = Vec::new();
        while !self.is_empty() {
            all.push(self.next(what)?);
        }
        Ok(all)
    }
}

pub(crate) fn context(number: u32, constructed: bool) -> Tag {
    Tag::ContextSpecific { constructed, number: TagNumber(number) }
}

pub(crate) fn malformed(what: &str) -> TsaError {
    TsaError::Malformed(what.to_string())
}

/// DER tag-length-value, for building requests and the signed-attributes SET.
pub(crate) fn tlv(tag: u8, content: &[u8]) -> Vec<u8> {
    let mut out = vec![tag];
    let n = content.len();
    if n < 0x80 {
        out.push(n as u8);
    } else {
        let bytes: Vec<u8> = n.to_be_bytes().into_iter().skip_while(|b| *b == 0).collect();
        out.push(0x80 | bytes.len() as u8);
        out.extend(bytes);
    }
    out.extend_from_slice(content);
    out
}

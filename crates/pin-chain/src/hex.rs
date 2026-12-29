use sha2::{Digest, Sha256};

/// Lower-case hex, the form Pin stores hashes in.
pub fn to_hex(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push(DIGITS[(byte >> 4) as usize] as char);
        out.push(DIGITS[(byte & 0x0f) as usize] as char);
    }
    out
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    to_hex(&Sha256::digest(bytes))
}

/// True for exactly 64 lower-case hex digits, the shape of every stored hash.
pub fn is_hash(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// @req FR-36 INV-07
    #[test]
    fn hex_matches_node_sha256() {
        // node -e "console.log(require('crypto').createHash('sha256').update('abc').digest('hex'))"
        assert_eq!(sha256_hex(b"abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
        assert!(is_hash(&sha256_hex(b"")));
        assert!(!is_hash(&"A".repeat(64)));
        assert!(!is_hash("00"));
    }
}

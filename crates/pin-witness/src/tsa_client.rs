//! Optional RFC 3161 client. It speaks plain HTTP/1.1 to one allowlisted TSA (or a local relay): the token is
//! self-authenticating, so for any non-loopback TSA the witness verifies it against a configured CA before
//! keeping it. A failed timestamp is recorded on the anchor, which stays signed.
use std::io::{Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::time::{Duration, Instant};

use pin_chain::tsa::{granted_token, time_stamp_request, token_covers, verify_token, TrustAnchors};
use pin_chain::TsaStamp;

const TIMEOUT: Duration = Duration::from_secs(10);
const MAX_RESPONSE: u64 = 256 * 1024;

pub struct TsaClient {
    url: String,
    host: String,
    port: u16,
    path: String,
    trust: Option<TrustAnchors>,
    /// For connecting, and again for the whole exchange after it: the witness holds its lock while it waits.
    timeout: Duration,
}

impl TsaClient {
    /// `url` must be `http://host[:port]/path` with `host` in `allowed`. A non-loopback host needs `trust`.
    pub fn new(url: &str, allowed: &[String], trust: Option<TrustAnchors>) -> Result<Self, String> {
        let rest = url
            .strip_prefix("http://")
            .ok_or("PIN_WITNESS_TSA_URL must be http:// (the token signature, not TLS, is what the witness trusts)")?;
        let (authority, path) = rest.split_once('/').map(|(a, p)| (a, format!("/{p}"))).unwrap_or((rest, "/".into()));
        let (host, port) = match authority.rsplit_once(':') {
            Some((host, port)) => {
                (host.to_string(), port.parse::<u16>().map_err(|_| "PIN_WITNESS_TSA_URL has a bad port")?)
            }
            None => (authority.to_string(), 80),
        };
        if host.is_empty() || authority.contains('@') {
            return Err("PIN_WITNESS_TSA_URL must name a host and carry no credentials".into());
        }
        if !allowed.iter().any(|a| a.eq_ignore_ascii_case(&host)) {
            return Err("PIN_WITNESS_TSA_URL names a host that is not listed in PIN_WITNESS_TSA_ALLOWED_HOSTS".into());
        }
        if trust.is_none() && !matches!(host.as_str(), "127.0.0.1" | "localhost" | "[::1]") {
            return Err(
                "a non-loopback TSA needs PIN_WITNESS_TSA_CA_FILE: tokens are verified before they are kept".into()
            );
        }
        Ok(TsaClient { url: url.to_string(), host, port, path, trust, timeout: TIMEOUT })
    }

    pub fn url(&self) -> &str {
        &self.url
    }

    /// Never fails: a problem is recorded as the stamp's error.
    pub fn stamp(&self, statement: &[u8]) -> TsaStamp {
        let mut nonce = [0u8; 8];
        let stamp = getrandom::fill(&mut nonce)
            .map_err(|e| e.to_string())
            .and_then(|()| self.request(statement, &der_stable(nonce)));
        match stamp {
            Ok(token) => TsaStamp { url: self.url.clone(), token: Some(base64(&token)), error: None },
            Err(error) => {
                TsaStamp { url: self.url.clone(), token: None, error: Some(error.chars().take(200).collect()) }
            }
        }
    }

    fn request(&self, statement: &[u8], nonce: &[u8]) -> Result<Vec<u8>, String> {
        let body = self.post(&time_stamp_request(statement, nonce))?;
        let token = granted_token(&body).map_err(|e| e.to_string())?;
        if !token_covers(&token, statement) || !token.windows(nonce.len()).any(|w| w == nonce) {
            return Err("TSA token does not cover this anchor".into());
        }
        if let Some(trust) = &self.trust {
            verify_token(&token, statement, Some(nonce), trust).map_err(|e| format!("TSA token rejected: {e}"))?;
        }
        Ok(token)
    }

    fn post(&self, body: &[u8]) -> Result<Vec<u8>, String> {
        let address = (self.host.trim_matches(['[', ']']), self.port)
            .to_socket_addrs()
            .map_err(|e| e.to_string())?
            .next()
            .ok_or("TSA host does not resolve")?;
        let mut stream = TcpStream::connect_timeout(&address, self.timeout).map_err(|e| e.to_string())?;
        let deadline = Instant::now() + self.timeout;
        stream.set_write_timeout(Some(self.timeout)).map_err(|e| e.to_string())?;
        let head = format!(
            "POST {} HTTP/1.1\r\nHost: {}\r\nContent-Type: application/timestamp-query\r\nAccept: application/timestamp-reply\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            self.path,
            self.host,
            body.len()
        );
        stream.write_all(head.as_bytes()).and_then(|()| stream.write_all(body)).map_err(|e| e.to_string())?;
        http_body(&read_reply(&mut stream, deadline)?)
    }
}

/// Reads to the end of the connection, within the size bound and before `deadline`: a per-read timeout alone
/// would let a TSA that trickles bytes hold the witness for as long as it likes.
fn read_reply(stream: &mut TcpStream, deadline: Instant) -> Result<Vec<u8>, String> {
    let mut response = Vec::new();
    let mut chunk = [0u8; 8192];
    loop {
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return Err("TSA response timed out".into());
        }
        stream.set_read_timeout(Some(left)).map_err(|e| e.to_string())?;
        match stream.read(&mut chunk) {
            Ok(0) => return Ok(response),
            Ok(n) => response.extend_from_slice(&chunk[..n]),
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
            Err(e) if matches!(e.kind(), std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut) => {
                return Err("TSA response timed out".into())
            }
            Err(e) => return Err(e.to_string()),
        }
        if response.len() as u64 > MAX_RESPONSE {
            return Err("TSA response too large".into());
        }
    }
}

/// Status 200 only (redirects are refused); body by Content-Length, or to the end of the connection.
fn http_body(response: &[u8]) -> Result<Vec<u8>, String> {
    let split = response.windows(4).position(|w| w == b"\r\n\r\n").ok_or("TSA answered with no HTTP header")?;
    let head = String::from_utf8_lossy(&response[..split]).to_ascii_lowercase();
    let body = &response[split + 4..];
    let status = head.split_whitespace().nth(1).unwrap_or("");
    if status != "200" {
        return Err(format!("TSA answered HTTP {status}"));
    }
    if head.lines().any(|l| l.starts_with("transfer-encoding:") && l.contains("chunked")) {
        return Err("TSA answered with a chunked body, which this client does not read".into());
    }
    let length = head.lines().find_map(|l| l.strip_prefix("content-length:").map(|v| v.trim().parse::<usize>()));
    match length {
        Some(Ok(n)) if n <= body.len() => Ok(body[..n].to_vec()),
        Some(_) => Err("TSA response is truncated".into()),
        None => Ok(body.to_vec()),
    }
}

/// A nonce that is its own DER INTEGER content: top bit clear and first byte non-zero, so no encoder pads or trims
/// it and `request` finds the eight bytes verbatim in the token.
fn der_stable(mut nonce: [u8; 8]) -> [u8; 8] {
    nonce[0] = nonce[0] & 0x7f | 0x40;
    nonce
}

fn base64(bytes: &[u8]) -> String {
    use base64::{engine::general_purpose::STANDARD, Engine};
    STANDARD.encode(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// @req FR-36 INV-12
    #[test]
    fn tsa_egress_is_allowlisted_and_plain_http_needs_a_trust_anchor() {
        let allowed = vec!["tsa.example".to_string(), "127.0.0.1".to_string()];
        assert!(TsaClient::new("https://tsa.example/", &allowed, None).err().unwrap().contains("http://"));
        assert!(TsaClient::new("http://other.example/", &allowed, None).err().unwrap().contains("not listed"));
        assert!(TsaClient::new("http://tsa.example/", &allowed, None).err().unwrap().contains("CA_FILE"));
        assert!(TsaClient::new("http://user@tsa.example/", &allowed, None).is_err());
        let local = TsaClient::new("http://127.0.0.1:3180/tsa", &allowed, None).unwrap();
        assert_eq!((local.port, local.path.as_str()), (3180, "/tsa"));
    }

    /// @req FR-36
    #[test]
    fn a_nonce_appears_verbatim_in_its_der_encoding() {
        // A leading zero byte is trimmed by DER, so a token echoing such a nonce would not contain the raw bytes.
        for raw in [[0u8; 8], [0, 0x1a, 1, 2, 3, 4, 5, 6], [0x80, 0, 0, 0, 0, 0, 0, 0], [0xff; 8]] {
            let nonce = der_stable(raw);
            let request = time_stamp_request(b"statement", &nonce);
            assert!(request.windows(nonce.len()).any(|w| w == nonce), "{raw:02x?}");
        }
    }

    /// @req FR-36 INV-12
    #[test]
    fn a_tsa_that_trickles_its_reply_is_cut_off_at_the_deadline() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://127.0.0.1:{}/", listener.local_addr().unwrap().port());
        std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            // Each byte arrives well inside the timeout; the reply as a whole never ends.
            while stream.write_all(b"x").is_ok() {
                std::thread::sleep(Duration::from_millis(20));
            }
        });
        let mut client = TsaClient::new(&url, &["127.0.0.1".to_string()], None).unwrap();
        client.timeout = Duration::from_millis(300);
        let started = Instant::now();
        let stamp = client.stamp(b"statement");
        assert_eq!((stamp.token, stamp.error.as_deref()), (None, Some("TSA response timed out")));
        assert!(started.elapsed() < Duration::from_secs(5), "{:?}", started.elapsed());
    }

    /// @req FR-36
    #[test]
    fn only_complete_200_responses_are_read() {
        assert_eq!(http_body(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nabc").unwrap(), b"ab");
        assert_eq!(http_body(b"HTTP/1.0 200 OK\r\n\r\nabc").unwrap(), b"abc");
        assert!(http_body(b"HTTP/1.1 302 Found\r\nLocation: x\r\n\r\n").unwrap_err().contains("302"));
        assert!(http_body(b"HTTP/1.1 200 OK\r\nContent-Length: 9\r\n\r\nabc").is_err());
        assert!(http_body(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc").is_err());
    }
}

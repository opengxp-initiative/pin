//! Gateway configuration: listener, trusted ticket keys, and the allow-list of upstreams with their credentials.
//! Startup fails on any misconfiguration; secret values are never printed.

use crate::network::{Network, Reach};
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use ring::digest::{digest, SHA256};
use serde::Deserialize;
use std::collections::HashMap;
use std::path::Path;

/// DER prefix of an Ed25519 SubjectPublicKeyInfo (RFC 8410); the raw key follows.
const ED25519_SPKI_PREFIX: [u8; 12] = [0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00];

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct File {
    listen: String,
    ticket_keys: Vec<String>,
    upstreams: Vec<UpstreamFile>,
    ca_file: Option<String>,
    nonce_capacity: Option<usize>,
    connect_timeout_ms: Option<u64>,
    response_timeout_ms: Option<u64>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct UpstreamFile {
    host: String,
    origin: String,
    credential_file: Option<String>,
    #[serde(default)]
    require_reservation: bool,
    /// `public` (default) or `private`; see `network::Reach`.
    reach: Option<String>,
    allowed_networks: Option<Vec<String>>,
}

pub struct Config {
    pub listen: String,
    /// Key id (16 hex characters of SHA-256 over the SPKI DER) to raw public key.
    pub ticket_keys: HashMap<String, Vec<u8>>,
    pub upstreams: HashMap<String, Upstream>,
    pub ca_file: Option<String>,
    pub nonce_capacity: usize,
    pub connect_timeout_ms: u64,
    pub response_timeout_ms: u64,
}

pub struct Upstream {
    pub tls: bool,
    /// Host and port to connect to, from the configuration, never from the request.
    pub authority: String,
    pub server_name: String,
    pub port: u16,
    pub credential: Option<String>,
    pub require_reservation: bool,
    /// Where the resolved addresses of `server_name` may lie; checked on every connection.
    pub reach: Reach,
}

impl Upstream {
    /// Debug output must never show the credential.
    pub fn describe(&self) -> String {
        let scheme = if self.tls { "https" } else { "http" };
        format!("{scheme}://{} credential={} reach={}", self.authority, self.credential.is_some(), self.reach)
    }
}

pub fn load(path: &Path) -> Result<Config, String> {
    let text = std::fs::read_to_string(path).map_err(|_| format!("cannot read config {}", path.display()))?;
    let file: File = serde_json::from_str(&text).map_err(|e| format!("invalid config: {e}"))?;
    let mut ticket_keys = HashMap::new();
    for key_path in &file.ticket_keys {
        let (kid, raw) = read_public_key(Path::new(key_path))?;
        ticket_keys.insert(kid, raw);
    }
    if ticket_keys.is_empty() {
        return Err("config lists no ticket keys".into());
    }
    let mut upstreams = HashMap::new();
    for entry in file.upstreams {
        let host = entry.host.to_ascii_lowercase();
        if upstreams.insert(host.clone(), upstream(entry)?).is_some() {
            return Err(format!("upstream {host} is listed twice"));
        }
    }
    Ok(Config {
        listen: file.listen,
        ticket_keys,
        upstreams,
        ca_file: file.ca_file,
        nonce_capacity: file.nonce_capacity.unwrap_or(100_000),
        connect_timeout_ms: file.connect_timeout_ms.unwrap_or(10_000),
        response_timeout_ms: file.response_timeout_ms.unwrap_or(60_000),
    })
}

/// A PEM `PUBLIC KEY` file holding an Ed25519 key; returns its key id and the raw 32 bytes.
pub fn read_public_key(path: &Path) -> Result<(String, Vec<u8>), String> {
    let pem = std::fs::read_to_string(path).map_err(|_| format!("cannot read ticket key {}", path.display()))?;
    let body: String = pem.lines().filter(|line| !line.starts_with("-----")).collect();
    let der = STANDARD.decode(body.trim()).map_err(|_| format!("ticket key {} is not PEM", path.display()))?;
    if der.len() != 44 || der[..12] != ED25519_SPKI_PREFIX {
        return Err(format!("ticket key {} is not an Ed25519 public key", path.display()));
    }
    Ok((key_id(&der), der[12..].to_vec()))
}

pub fn key_id(spki_der: &[u8]) -> String {
    digest(&SHA256, spki_der).as_ref()[..8].iter().map(|b| format!("{b:02x}")).collect()
}

fn upstream(entry: UpstreamFile) -> Result<Upstream, String> {
    let (tls, rest) = match entry.origin.split_once("://") {
        Some(("https", rest)) => (true, rest),
        Some(("http", rest)) => (false, rest),
        _ => return Err(format!("upstream {} needs an http(s) origin", entry.host)),
    };
    if rest.is_empty() || rest.contains(['/', '@', '?', '#']) {
        return Err(format!("upstream {} origin must be scheme://host[:port] only", entry.host));
    }
    let (server_name, port) = match rest.rsplit_once(':') {
        Some((name, port)) => (name.to_string(), port.parse().map_err(|_| format!("bad port in {}", entry.origin))?),
        None => (rest.to_string(), if tls { 443 } else { 80 }),
    };
    let credential = match &entry.credential_file {
        Some(file) => Some(read_secret(file)?),
        None => None,
    };
    let reach = reach(&entry)?;
    Ok(Upstream {
        tls,
        authority: rest.to_string(),
        server_name,
        port,
        credential,
        require_reservation: entry.require_reservation,
        reach,
    })
}

/// `public` needs no list; `private` needs a non-empty `allowedNetworks`. Absent means `public`.
fn reach(entry: &UpstreamFile) -> Result<Reach, String> {
    match (entry.reach.as_deref().unwrap_or("public"), &entry.allowed_networks) {
        ("public", None) => Ok(Reach::Public),
        ("public", Some(_)) => Err(format!("upstream {}: allowedNetworks needs reach \"private\"", entry.host)),
        ("private", Some(list)) if !list.is_empty() => {
            let networks = list.iter().map(|text| Network::parse(text)).collect::<Result<_, _>>();
            Ok(Reach::Private(networks.map_err(|e| format!("upstream {}: {e}", entry.host))?))
        }
        ("private", _) => Err(format!("upstream {}: reach \"private\" needs allowedNetworks", entry.host)),
        (other, _) => Err(format!("upstream {}: reach must be \"public\" or \"private\", not {other:?}", entry.host)),
    }
}

fn read_secret(path: &str) -> Result<String, String> {
    let value = std::fs::read_to_string(path).map_err(|_| format!("cannot read credential file {path}"))?;
    let value = value.trim().to_string();
    if value.len() <= 10 || value.contains(['\r', '\n']) {
        return Err(format!("credential file {path} is empty or invalid"));
    }
    Ok(value)
}

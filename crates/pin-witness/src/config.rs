//! Configuration from the environment, checked at start: a misconfigured witness refuses to run.
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};

use ed25519_dalek::SigningKey;
use pin_chain::keys::signing_key_from_pem;
use pin_chain::tsa::TrustAnchors;

use crate::log::HeadLog;
use crate::tsa_client::TsaClient;
use crate::witness::Witness;

const DEFAULT_MAX_BODY: u64 = 64 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Listen {
    Tcp(String),
    Unix(PathBuf),
}

#[derive(Debug, Clone)]
pub struct Config {
    pub key_file: PathBuf,
    pub data_dir: PathBuf,
    pub listen: Listen,
    pub max_body: u64,
    pub tsa_url: Option<String>,
    pub tsa_allowed: Vec<String>,
    pub tsa_ca_file: Option<PathBuf>,
}

impl Config {
    /// `PIN_WITNESS_KEY_FILE`, `PIN_WITNESS_DATA_DIR` (required); `PIN_WITNESS_LISTEN` (`host:port` or
    /// `unix:/path`, default `127.0.0.1:3400`); `PIN_WITNESS_MAX_BODY_BYTES`; `PIN_WITNESS_TSA_URL`,
    /// `PIN_WITNESS_TSA_ALLOWED_HOSTS`, `PIN_WITNESS_TSA_CA_FILE`.
    pub fn from_env(get: impl Fn(&str) -> Option<String>) -> Result<Self, String> {
        let required = |name: &str| get(name).filter(|v| !v.is_empty()).ok_or(format!("{name} is required"));
        let listen = match get("PIN_WITNESS_LISTEN").unwrap_or_else(|| "127.0.0.1:3400".into()) {
            value if value.starts_with("unix:") => Listen::Unix(PathBuf::from(&value[5..])),
            value => Listen::Tcp(value),
        };
        let max_body = match get("PIN_WITNESS_MAX_BODY_BYTES") {
            Some(v) => v
                .parse::<u64>()
                .ok()
                .filter(|n| *n >= 1024)
                .ok_or("PIN_WITNESS_MAX_BODY_BYTES must be a whole number of bytes (at least 1024)")?,
            None => DEFAULT_MAX_BODY,
        };
        let tsa_allowed = get("PIN_WITNESS_TSA_ALLOWED_HOSTS")
            .unwrap_or_default()
            .split(',')
            .map(|h| h.trim().to_ascii_lowercase())
            .filter(|h| !h.is_empty())
            .collect();
        Ok(Config {
            key_file: required("PIN_WITNESS_KEY_FILE")?.into(),
            data_dir: required("PIN_WITNESS_DATA_DIR")?.into(),
            listen,
            max_body,
            tsa_url: get("PIN_WITNESS_TSA_URL").filter(|v| !v.is_empty()),
            tsa_allowed,
            tsa_ca_file: get("PIN_WITNESS_TSA_CA_FILE").filter(|v| !v.is_empty()).map(PathBuf::from),
        })
    }

    /// Loads the key, replays the head log and sets up the TSA client.
    pub fn witness(&self) -> Result<Witness, String> {
        let key = load_key(&self.key_file)?;
        fs::create_dir_all(&self.data_dir).map_err(|e| format!("PIN_WITNESS_DATA_DIR: {e}"))?;
        let log = HeadLog::open(&self.data_dir, &key.verifying_key())?;
        let tsa = match &self.tsa_url {
            Some(url) => Some(TsaClient::new(url, &self.tsa_allowed, self.trust()?)?),
            None if self.tsa_ca_file.is_some() => {
                return Err("PIN_WITNESS_TSA_CA_FILE is set without PIN_WITNESS_TSA_URL".into())
            }
            None => None,
        };
        Ok(Witness::new(key, log, tsa))
    }

    fn trust(&self) -> Result<Option<TrustAnchors>, String> {
        let Some(path) = &self.tsa_ca_file else { return Ok(None) };
        let pem = fs::read_to_string(path).map_err(|e| format!("PIN_WITNESS_TSA_CA_FILE: {e}"))?;
        TrustAnchors::from_pem(&pem).map(Some).map_err(|e| format!("PIN_WITNESS_TSA_CA_FILE: {e}"))
    }
}

/// The private key: Ed25519 PKCS#8 PEM, not readable by other users. Its content is never echoed.
pub fn load_key(path: &Path) -> Result<SigningKey, String> {
    let metadata = fs::metadata(path).map_err(|_| "PIN_WITNESS_KEY_FILE cannot be read".to_string())?;
    if metadata.permissions().mode() & 0o007 != 0 {
        return Err("PIN_WITNESS_KEY_FILE is accessible to other users; make it 0600 or 0400".into());
    }
    let pem = fs::read_to_string(path).map_err(|_| "PIN_WITNESS_KEY_FILE cannot be read".to_string())?;
    signing_key_from_pem(&pem)
        .map_err(|_| "PIN_WITNESS_KEY_FILE does not hold an Ed25519 private key (PKCS#8 PEM)".into())
}

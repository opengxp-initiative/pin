use serde::{Deserialize, Serialize};
use std::{collections::HashMap, fs::File};
use tokio::sync::Mutex;

pub const MAX_BYTES: u64 = 10 * 1024 * 1024;
pub const MAX_FILES: usize = 1000;
pub type Result<T> = std::result::Result<T, String>;
pub struct NativeState(pub Mutex<Executor>);
#[derive(Default)]
pub struct Executor {
    pub session: Option<Session>,
    pub grants: HashMap<String, Folder>,
    pub staged: HashMap<String, Staged>,
    pub attempted: HashMap<String, String>,
    /// Per open folder: its fingerprint and, when restored from a bookmark, the held sandbox access.
    pub scopes: HashMap<String, Held>,
}
pub struct Held {
    pub fingerprint: String,
    /// Held only for its Drop, which ends the sandbox access.
    pub _access: Option<crate::bookmarks::Access>,
}
pub struct Session {
    pub client: reqwest::Client,
    pub base: String,
    pub token: String,
    pub device_id: String,
    pub actor_id: String,
    pub workspace: String,
}
pub struct Folder {
    pub root: File,
    pub path: std::path::PathBuf,
    pub grant: Grant,
}
#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Grant {
    pub id: String,
    #[serde(deserialize_with = "deserialize_expiry")]
    pub expires_at: String,
    pub actor_id: String,
    pub workspace: String,
    pub device_id: String,
    #[serde(default)]
    pub revoked: bool,
}
#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Proposal {
    pub id: String,
    pub run_id: String,
    pub kind: String,
    pub digest: String,
    pub content: String,
    pub destination: String,
    pub format: String,
    pub source_digests: Vec<String>,
    pub source_paths: Vec<String>,
    pub destination_digest: Option<String>,
    pub device_id: String,
    pub grant_id: String,
    pub raw_base64: Option<String>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Authorization {
    pub command_id: String,
    pub proposal: Proposal,
    #[serde(deserialize_with = "deserialize_expiry")]
    pub expires_at: String,
}
#[derive(Clone)]
pub struct Staged {
    pub proposal: Proposal,
    pub bytes: Vec<u8>,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Document {
    pub name: String,
    pub relative_path: String,
    pub digest: String,
    pub raw_base64: String,
    pub text: Option<String>,
    pub extraction: String,
    pub device_id: String,
    pub grant_id: String,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub relative_path: String,
    pub size: u64,
    pub format: String,
}
pub fn unexpired(value: &str) -> Result<()> {
    let time = time::OffsetDateTime::parse(value, &time::format_description::well_known::Rfc3339)
        .map_err(|_| "Invalid expiry")?;
    if time <= time::OffsetDateTime::now_utc() {
        return Err("Authority expired; reconnect or request a new grant".into());
    }
    Ok(())
}

fn deserialize_expiry<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> std::result::Result<String, D::Error> {
    let value = serde_json::Value::deserialize(deserializer)?;
    match value {
        serde_json::Value::String(value) => Ok(value),
        serde_json::Value::Number(value) => {
            let millis = value
                .as_i64()
                .ok_or_else(|| serde::de::Error::custom("Invalid expiry"))?;
            let timestamp =
                time::OffsetDateTime::from_unix_timestamp_nanos(i128::from(millis) * 1_000_000)
                    .map_err(|_| serde::de::Error::custom("Invalid expiry"))?;
            timestamp
                .format(&time::format_description::well_known::Rfc3339)
                .map_err(|_| serde::de::Error::custom("Invalid expiry"))
        }
        _ => Err(serde::de::Error::custom("Invalid expiry")),
    }
}

pub fn identifier(value: &str) -> Result<()> {
    if value.is_empty()
        || value.len() > 100
        || !value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
    {
        return Err("Invalid opaque identifier".into());
    }
    Ok(())
}

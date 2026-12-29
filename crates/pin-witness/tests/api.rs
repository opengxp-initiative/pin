//! The witness over its real HTTP listener and its command line.
use std::fs;
use std::io::{Read, Write};
use std::net::TcpStream;
use std::os::unix::fs::PermissionsExt;
use std::process::Command;
use std::sync::Arc;
use std::thread;

use ed25519_dalek::SigningKey;
use pin_chain::{link_hash, GENESIS};
use pin_witness::config::{load_key, Config};
use pin_witness::http::Api;
use pin_witness::log::HeadLog;
use pin_witness::witness::Witness;
use serde_json::{json, Value};
use tempfile::TempDir;

const BIN: &str = env!("CARGO_BIN_EXE_pin-witness");

fn start(dir: &TempDir, max_body: u64) -> String {
    let key = SigningKey::from_bytes(&[5; 32]);
    let witness = Witness::new(key.clone(), HeadLog::open(dir.path(), &key.verifying_key()).unwrap(), None);
    let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
    let address = server.server_addr().to_ip().unwrap().to_string();
    let api = Api::new(witness, max_body);
    thread::spawn(move || Arc::clone(&api).serve(server, 2));
    address
}

fn call(address: &str, method: &str, path: &str, body: &str) -> (u16, Value) {
    let mut stream = TcpStream::connect(address).unwrap();
    let request = format!("{method} {path} HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
    stream.write_all(request.as_bytes()).unwrap();
    let mut response = String::new();
    stream.read_to_string(&mut response).unwrap();
    let status = response[9..12].parse().unwrap();
    let body = response.split_once("\r\n\r\n").map(|(_, b)| b).unwrap_or("");
    (status, serde_json::from_str(body).unwrap_or(Value::Null))
}

fn segment(payloads: &[&str], prev: &str, first_seq: u64) -> Vec<Value> {
    let mut prev = prev.to_string();
    payloads
        .iter()
        .enumerate()
        .map(|(i, payload)| {
            let hash = link_hash(&prev, payload);
            let link = json!({"seq": first_seq + i as u64, "prevHash": prev, "hash": hash, "payload": payload});
            prev = hash;
            link
        })
        .collect()
}

fn anchor_body(links: &[Value]) -> String {
    let tip = links.last().unwrap();
    json!({"workspace": "w1", "tenant": "t1", "trigger": "on-demand", "head": {"seq": tip["seq"], "hash": tip["hash"]}, "segment": links}).to_string()
}

/// @req FR-36 FR-04
#[test]
fn the_http_api_signs_extensions_and_names_every_refusal() {
    let dir = TempDir::new().unwrap();
    let address = start(&dir, 64 * 1024);
    let (status, key) = call(&address, "GET", "/v1/key", "");
    assert_eq!(status, 200);
    assert!(key["publicKey"].as_str().unwrap().contains("BEGIN PUBLIC KEY"));
    assert_eq!(call(&address, "POST", "/v1/head", r#"{"workspace":"w1"}"#).1["head"], Value::Null);

    let first = segment(&["a", "b"], GENESIS, 1);
    let (status, anchor) = call(&address, "POST", "/v1/anchors", &anchor_body(&first));
    assert_eq!(status, 200, "{anchor}");
    assert!(anchor["statement"].as_str().unwrap().contains(r#""trigger":"on-demand""#));
    let head = call(&address, "POST", "/v1/head", r#"{"workspace":"w1"}"#).1;
    assert_eq!((head["head"]["seq"].as_u64(), head["tenant"].as_str()), (Some(2), Some("t1")));

    assert_eq!(
        call(&address, "POST", "/v1/anchors", &anchor_body(&first)),
        (409, json!({"error": "replay", "message": "this head is already signed"}))
    );
    let fork = segment(&["a", "B"], GENESIS, 1);
    assert_eq!(call(&address, "POST", "/v1/anchors", &anchor_body(&fork)).1["error"], "fork");
    let detached = segment(&["c"], &link_hash("x", "y"), 3);
    assert_eq!(call(&address, "POST", "/v1/anchors", &anchor_body(&detached)).1["error"], "not-extending");
    let mut corrupt = segment(&["c"], first[1]["hash"].as_str().unwrap(), 3);
    corrupt[0]["payload"] = json!("changed");
    assert_eq!(call(&address, "POST", "/v1/anchors", &anchor_body(&corrupt)).0, 422);
    assert_eq!(call(&address, "POST", "/v1/anchors", "{").0, 400);
    assert_eq!(call(&address, "POST", "/v1/anchors", &"x".repeat(70 * 1024)).1["error"], "too-large");
    assert_eq!(call(&address, "DELETE", "/v1/anchors", "").0, 405);
    assert_eq!(call(&address, "GET", "/nope", "").0, 404);

    let next = segment(&["c"], first[1]["hash"].as_str().unwrap(), 3);
    assert_eq!(call(&address, "POST", "/v1/anchors", &anchor_body(&next)).0, 200);
}

/// @req FR-36 FR-04
#[test]
fn keygen_writes_a_private_key_only_its_owner_reads_and_verify_log_checks_the_log() {
    let dir = TempDir::new().unwrap();
    let key_path = dir.path().join("witness-key");
    let out = Command::new(BIN).args(["keygen", "--out"]).arg(&key_path).output().unwrap();
    assert!(out.status.success());
    assert_eq!(fs::metadata(&key_path).unwrap().permissions().mode() & 0o777, 0o600);
    assert!(
        !Command::new(BIN).args(["keygen", "--out"]).arg(&key_path).status().unwrap().success(),
        "never overwrites"
    );
    let printed = String::from_utf8(out.stdout).unwrap();
    let key = load_key(&key_path).unwrap();
    assert!(printed.contains(&pin_chain::key_id(&key.verifying_key())));

    let data = dir.path().join("data");
    let config = Config::from_env(|name| match name {
        "PIN_WITNESS_KEY_FILE" => Some(key_path.display().to_string()),
        "PIN_WITNESS_DATA_DIR" => Some(data.display().to_string()),
        _ => None,
    })
    .unwrap();
    let witness = config.witness().unwrap();
    let body: Value = serde_json::from_str(&anchor_body(&segment(&["a"], GENESIS, 1))).unwrap();
    witness.anchor(serde_json::from_value(body).unwrap()).unwrap();

    let public = dir.path().join("witness.pub");
    let printed = Command::new(BIN).args(["public-key", "--key"]).arg(&key_path).output().unwrap();
    fs::write(&public, printed.stdout).unwrap();
    let log = fs::read_dir(&data).unwrap().next().unwrap().unwrap().path();
    let verify = |log: &std::path::Path| {
        Command::new(BIN).arg("verify-log").arg("--log").arg(log).arg("--public-key").arg(&public).output().unwrap()
    };
    let good = verify(&log);
    assert!(good.status.success(), "{}", String::from_utf8_lossy(&good.stdout));
    let report: Value = serde_json::from_slice(&good.stdout).unwrap();
    assert_eq!(report["workspaces"]["w1"]["seq"], 1);
    fs::write(&log, fs::read_to_string(&log).unwrap().replace("\"n\":1", "\"n\":2")).unwrap();
    assert_eq!(verify(&log).status.code(), Some(1));
}

/// @req FR-36
#[test]
fn a_key_readable_by_other_users_or_a_bad_config_stops_the_witness() {
    let dir = TempDir::new().unwrap();
    let key_path = dir.path().join("witness-key");
    assert!(Command::new(BIN).args(["keygen", "--out"]).arg(&key_path).status().unwrap().success());
    fs::set_permissions(&key_path, fs::Permissions::from_mode(0o644)).unwrap();
    assert!(load_key(&key_path).unwrap_err().contains("other users"));
    fs::write(dir.path().join("rsa"), "-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----\n").unwrap();
    fs::set_permissions(dir.path().join("rsa"), fs::Permissions::from_mode(0o600)).unwrap();
    assert!(load_key(&dir.path().join("rsa")).unwrap_err().contains("Ed25519"));
    assert!(Config::from_env(|_| None).unwrap_err().contains("PIN_WITNESS_KEY_FILE"));
    let env = |name: &str| match name {
        "PIN_WITNESS_KEY_FILE" | "PIN_WITNESS_DATA_DIR" => Some("x".to_string()),
        "PIN_WITNESS_MAX_BODY_BYTES" => Some("12".to_string()),
        _ => None,
    };
    assert!(Config::from_env(env).unwrap_err().contains("MAX_BODY"));
    let serve = Command::new(BIN).arg("serve").env_clear().output().unwrap();
    assert_eq!(serve.status.code(), Some(2));
}

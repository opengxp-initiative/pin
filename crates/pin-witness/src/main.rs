//! `pin-witness serve | health | keygen --out FILE | public-key --key FILE | rotate --old-key FILE --new-key FILE
//! [--data-dir DIR] | verify-log --log FILE --public-key FILE [--tsa-ca FILE] [--rotations FILE]`
#![forbid(unsafe_code)]

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::os::unix::fs::OpenOptionsExt;
use std::process::ExitCode;

use pin_chain::keys::{public_key_from_pem, public_key_pem, signing_key_pem};
use pin_chain::{key_id, parse_anchor_file};
use pin_witness::config::{load_key, Config, Listen};
use pin_witness::http::Api;
use pin_witness::log::replay_from;
use pin_witness::rotation;
use serde_json::json;

const WORKERS: usize = 4;

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let result = match args.first().map(String::as_str) {
        Some("serve") => serve(),
        Some("keygen") => keygen(&args),
        Some("public-key") => public_key(&args),
        Some("rotate") => rotate(&args),
        Some("verify-log") => return verify_log(&args),
        Some("health") => health(),
        _ => Err("usage: pin-witness serve | keygen --out FILE | public-key --key FILE | rotate --old-key FILE --new-key FILE [--data-dir DIR] | verify-log --log FILE --public-key FILE [--tsa-ca FILE] [--rotations FILE]".into()),
    };
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(message) => {
            eprintln!("pin-witness: {message}");
            ExitCode::from(2)
        }
    }
}

fn serve() -> Result<(), String> {
    let config = Config::from_env(|name| std::env::var(name).ok())?;
    let witness = config.witness()?;
    let server = match &config.listen {
        Listen::Tcp(address) => tiny_http::Server::http(address.as_str()),
        Listen::Unix(path) => {
            let _ = fs::remove_file(path);
            tiny_http::Server::http_unix(path)
        }
    }
    .map_err(|e| format!("cannot listen on {:?}: {e}", config.listen))?;
    eprintln!(
        "{}",
        json!({"event": "witness.started", "keyId": witness.key_id(), "entries": witness.entries(), "listen": format!("{:?}", config.listen), "tsa": witness.tsa_url()})
    );
    Api::new(witness, config.max_body).serve(server, WORKERS);
    Ok(())
}

/// Container health check (the image has no shell or curl): `GET /health` on the TCP listener.
fn health() -> Result<(), String> {
    use std::io::Read;
    let address = std::env::var("PIN_WITNESS_LISTEN").unwrap_or_else(|_| "127.0.0.1:3400".into());
    let address = address.replace("0.0.0.0", "127.0.0.1");
    let mut stream = std::net::TcpStream::connect(&address).map_err(|e| format!("{address}: {e}"))?;
    stream
        .write_all(b"GET /health HTTP/1.1\r\nHost: witness\r\nConnection: close\r\n\r\n")
        .map_err(|e| e.to_string())?;
    let mut reply = String::new();
    stream.read_to_string(&mut reply).map_err(|e| e.to_string())?;
    if reply.starts_with("HTTP/1.1 200") {
        Ok(())
    } else {
        Err("unhealthy".into())
    }
}

/// Writes a new PKCS#8 key (mode 0600, never overwriting) and prints its key id and public key.
fn keygen(args: &[String]) -> Result<(), String> {
    let out = flag(args, "--out").ok_or("keygen needs --out FILE")?;
    let mut seed = [0u8; 32];
    getrandom::fill(&mut seed).map_err(|e| e.to_string())?;
    let key = ed25519_dalek::SigningKey::from_bytes(&seed);
    let mut file =
        OpenOptions::new().write(true).create_new(true).mode(0o600).open(&out).map_err(|e| format!("{out}: {e}"))?;
    file.write_all(signing_key_pem(&key).as_bytes())
        .and_then(|()| file.sync_all())
        .map_err(|e| format!("{out}: {e}"))?;
    println!("keyId {}\n{}", key_id(&key.verifying_key()), public_key_pem(&key.verifying_key()));
    Ok(())
}

fn public_key(args: &[String]) -> Result<(), String> {
    let key = load_key(flag(args, "--key").ok_or("public-key needs --key FILE")?.as_ref())?;
    print!("{}", public_key_pem(&key.verifying_key()));
    Ok(())
}

/// Records the hand-over from the old key to the new one in `rotations.jsonl` (both keys sign it), carrying the last
/// signed head of every workspace. Run with the witness stopped; the data directory defaults to PIN_WITNESS_DATA_DIR.
fn rotate(args: &[String]) -> Result<(), String> {
    let old = load_key(flag(args, "--old-key").ok_or("rotate needs --old-key FILE")?.as_ref())?;
    let new = load_key(flag(args, "--new-key").ok_or("rotate needs --new-key FILE")?.as_ref())?;
    let dir = flag(args, "--data-dir")
        .or_else(|| std::env::var("PIN_WITNESS_DATA_DIR").ok())
        .ok_or("rotate needs --data-dir DIR or PIN_WITNESS_DATA_DIR")?;
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis() as i64);
    let rotation = rotation::rotate(dir.as_ref(), &old, &new, now)?;
    println!(
        "{}",
        json!({"event": "witness.rotated", "from": rotation.from.key_id, "to": rotation.to.key_id, "oldLogEntries": rotation.from.entries, "workspaces": rotation.heads.len()})
    );
    Ok(())
}

/// Offline check of a head log: its chain, every signature, per-workspace growth and, with `--tsa-ca`, every
/// timestamp token. Exit 0 valid, 1 invalid, 2 usage.
fn verify_log(args: &[String]) -> ExitCode {
    let (Some(log), Some(key)) = (flag(args, "--log"), flag(args, "--public-key")) else {
        eprintln!("usage: pin-witness verify-log --log FILE --public-key FILE [--tsa-ca FILE]");
        return ExitCode::from(2);
    };
    let read = |path: &str| fs::read_to_string(path).map_err(|e| format!("{path}: {e}"));
    let report = (|| -> Result<serde_json::Value, String> {
        let key = public_key_from_pem(&read(&key)?).map_err(|e| e.to_string())?;
        let text = read(&log)?;
        let trust = flag(args, "--tsa-ca")
            .map(|ca| read(&ca).and_then(|pem| pin_chain::tsa::TrustAnchors::from_pem(&pem).map_err(|e| e.to_string())))
            .transpose()?;
        let mut issues = Vec::new();
        let mut rejected = 0;
        // With the rotation log, a key that took over from another starts from the heads its hand-over carried.
        let rotations = match flag(args, "--rotations") {
            Some(path) => rotation::replay_rotations(&read(&path)?).map_err(|e| issues.push(e)).unwrap_or_default(),
            None => Vec::new(),
        };
        let handover = rotations.iter().find(|r| r.to.key_id == key_id(&key));
        let carried = handover.map(rotation::seed_of).unwrap_or_default();
        let state = replay_from(&text, &key, carried).map_err(|e| issues.push(e)).ok();
        let (anchors, _) = parse_anchor_file(&text);
        let stamped = anchors.iter().filter(|a| a.tsa.as_ref().is_some_and(|t| t.token.is_some())).count();
        if let Some(trust) = &trust {
            for (index, anchor) in anchors.iter().enumerate() {
                if let Some(token) = anchor.tsa.as_ref().and_then(|t| t.token.as_deref()) {
                    use base64::{engine::general_purpose::STANDARD, Engine};
                    let der = STANDARD.decode(token).unwrap_or_default();
                    if let Err(e) = pin_chain::tsa::verify_token(&der, anchor.statement.as_bytes(), None, trust) {
                        issues.push(format!("entry {}: timestamp {e}", index + 1));
                        rejected += 1;
                    }
                }
            }
        }
        Ok(json!({
            "valid": issues.is_empty(),
            "issues": issues,
            "keyId": key_id(&key),
            "rotations": rotations.iter().map(|r| json!({"from": r.from.key_id, "to": r.to.key_id, "rotatedAt": r.rotated_at, "oldLogEntries": r.from.entries})).collect::<Vec<_>>(),
            "continuesFrom": handover.map(|r| r.from.key_id.clone()),
            "entries": state.as_ref().map(|s| s.entries),
            "workspaces": state.as_ref().map(|s| s.heads.iter().map(|(w, l)| (w.clone(), json!({"seq": l.head.seq, "hash": l.head.hash, "tenant": l.tenant}))).collect::<serde_json::Map<_, _>>()),
            "timestamps": {"stamped": stamped, "verified": if trust.is_some() { json!(stamped - rejected) } else { json!(null) }},
        }))
    })();
    match report {
        Ok(report) => {
            println!("{}", serde_json::to_string_pretty(&report).expect("json"));
            if report["valid"] == true {
                ExitCode::SUCCESS
            } else {
                ExitCode::from(1)
            }
        }
        Err(message) => {
            eprintln!("pin-witness: {message}");
            ExitCode::from(2)
        }
    }
}

fn flag(args: &[String], name: &str) -> Option<String> {
    args.iter().position(|a| a == name).and_then(|i| args.get(i + 1)).cloned()
}

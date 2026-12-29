use crate::{
    files,
    model::{Executor, Grant, Proposal, Session},
};
use serde_json::{json, Value};
use std::{
    io::{Read, Write},
    net::TcpListener,
};

#[test]
fn native_authorization_write_receipt_and_no_retry() {
    scenario("none");
}
#[test]
fn native_rejects_source_drift_after_authorization() {
    scenario("source-drift");
}
#[test]
fn native_rejects_revoked_grant_after_authorization() {
    scenario("revoked");
}
#[test]
fn native_rejects_changed_authorization() {
    scenario("authority-drift");
}
#[test]
fn native_rejects_expired_authorization() {
    scenario("expired");
}
#[test]
fn native_rejects_destination_drift() {
    scenario("destination-drift");
}
#[test]
fn native_marks_lost_receipt_uncertain() {
    scenario("receipt-loss");
}
#[test]
fn native_marks_lost_authorization_admission_uncertain() {
    scenario("admission-loss");
}
fn scenario(mode: &'static str) {
    let drift = mode == "source-drift";
    let revoked = mode == "revoked";
    let folder = tempfile::tempdir().unwrap();
    std::fs::write(folder.path().join("source.md"), "synthetic source").unwrap();
    let proposal = Proposal {
        id: "proposal".into(),
        run_id: "run".into(),
        kind: "document".into(),
        digest: files::digest(b"reviewed draft"),
        content: "reviewed draft".into(),
        destination: "draft.md".into(),
        format: "md".into(),
        source_digests: vec![files::digest(b"synthetic source")],
        source_paths: vec!["source.md".into()],
        destination_digest: None,
        device_id: "device".into(),
        grant_id: "grant".into(),
        raw_base64: None,
    };
    let grant: Grant = serde_json::from_value(json!({"id":"grant","expiresAt":4070908800000_i64,"actorId":"user","workspace":"workspace","deviceId":"device","revoked":false})).unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}/api/v1", listener.local_addr().unwrap());
    let server_proposal = proposal.clone();
    let server_grant = grant.clone();
    let source = folder.path().join("source.md");
    let server = std::thread::spawn(move || {
        let mut calls = Vec::new();
        for (step, connection) in listener.incoming().take(5).enumerate() {
            let mut stream = connection.unwrap();
            let (header, body) = request(&mut stream);
            assert!(header
                .to_lowercase()
                .contains("authorization: bearer device-secret"));
            let route = header
                .lines()
                .next()
                .unwrap()
                .split_whitespace()
                .nth(1)
                .unwrap()
                .to_string();
            calls.push(route.clone());
            let mut status = "200 OK";
            let response = if route.ends_with("/execute") {
                assert!(header.starts_with("POST "));
                if drift {
                    std::fs::write(&source, "changed source").unwrap();
                }
                if mode == "destination-drift" {
                    std::fs::write(source.with_file_name("draft.md"), "external change").unwrap();
                }
                let mut authorized = server_proposal.clone();
                if mode == "authority-drift" {
                    authorized.content = "unreviewed".into();
                }
                json!({"commandId":"command","proposal":authorized,"expiresAt":if mode=="expired" { 1000_i64 } else {4070908800000_i64}})
            } else if route.ends_with("/receipt") {
                assert_eq!(
                    body["status"],
                    if matches!(mode, "none" | "receipt-loss") {
                        "succeeded"
                    } else {
                        "failed"
                    }
                );
                if matches!(mode, "none" | "receipt-loss") {
                    assert!(body.get("error").is_none());
                }
                if mode == "receipt-loss" {
                    status = "500 Internal Server Error";
                }
                json!({"status":body["status"]})
            } else if route.contains("/grants/") {
                if revoked && step == 3 {
                    status = "403 Forbidden";
                    json!({"error":"revoked"})
                } else {
                    serde_json::to_value(&server_grant).unwrap()
                }
            } else {
                serde_json::to_value(&server_proposal).unwrap()
            };
            let response = if mode == "admission-loss" && route.ends_with("/execute") {
                json!({"commandId":"command"})
            } else {
                response
            };
            let bytes = serde_json::to_vec(&response).unwrap();
            write!(stream,"HTTP/1.1 {status}\r\nContent-Length: {}\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n",bytes.len()).unwrap();
            stream.write_all(&bytes).unwrap();
            if route.ends_with("/receipt")
                || (mode == "admission-loss" && route.ends_with("/execute"))
            {
                break;
            }
        }
        calls
    });
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    runtime.block_on(async {
        let mut executor = Executor {
            session: Some(Session {
                client: reqwest::Client::new(),
                base,
                token: "device-secret".into(),
                device_id: "device".into(),
                actor_id: "user".into(),
                workspace: "workspace".into(),
            }),
            ..Executor::default()
        };
        executor.grants.insert(
            "grant".into(),
            crate::model::Folder {
                root: files::open_root(folder.path()).unwrap(),
                path: folder.path().into(),
                grant,
            },
        );
        executor.stage("proposal").await.unwrap();
        let result = executor.write("proposal").await;
        assert_eq!(result.is_ok(), mode == "none");
        if matches!(mode, "receipt-loss" | "admission-loss") {
            assert!(result.unwrap_err().starts_with("Uncertain"));
        }
        // Succeeded and uncertain attempts are never repeated natively; definite failures may be (retry_tests.rs).
        if matches!(mode, "none" | "receipt-loss" | "admission-loss") {
            let again = executor.write("proposal").await.unwrap_err();
            assert!(
                again.starts_with("Native attempt already recorded"),
                "{again}"
            );
        }
    });
    let calls = server.join().unwrap();
    assert!(calls[2].ends_with("/execute"));
    if mode == "admission-loss" {
        assert_eq!(calls.len(), 3);
    } else {
        assert!(calls.last().unwrap().ends_with("/receipt"));
    }
    assert_eq!(
        folder.path().join("draft.md").exists(),
        matches!(mode, "none" | "receipt-loss" | "destination-drift")
    );
    if mode == "destination-drift" {
        assert_eq!(
            std::fs::read_to_string(folder.path().join("draft.md")).unwrap(),
            "external change"
        );
    }
}
pub(crate) fn request(stream: &mut std::net::TcpStream) -> (String, Value) {
    let mut bytes = Vec::new();
    let mut buffer = [0; 4096];
    let (end, length) = loop {
        let size = stream.read(&mut buffer).unwrap();
        assert!(size > 0);
        bytes.extend_from_slice(&buffer[..size]);
        if let Some(end) = bytes.windows(4).position(|v| v == b"\r\n\r\n") {
            let header = String::from_utf8_lossy(&bytes[..end]);
            let length = header
                .lines()
                .find_map(|line| {
                    line.to_lowercase()
                        .strip_prefix("content-length:")
                        .map(|s| s.trim().parse::<usize>().unwrap())
                })
                .unwrap_or(0);
            break (end + 4, length);
        }
    };
    while bytes.len() < end + length {
        let size = stream.read(&mut buffer).unwrap();
        assert!(size > 0);
        bytes.extend_from_slice(&buffer[..size]);
    }
    (
        String::from_utf8_lossy(&bytes[..end]).to_string(),
        serde_json::from_slice(&bytes[end..end + length]).unwrap_or(Value::Null),
    )
}

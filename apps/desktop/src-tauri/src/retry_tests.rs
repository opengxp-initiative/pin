//! A reviewed write that failed before commit (permission denied, disk full) can be tried again.
use crate::{
    files,
    model::{Executor, Folder, Grant, Proposal, Session},
    service_tests::request,
};
use serde_json::{json, Value};
use std::{io::Write, net::TcpListener, os::unix::fs::PermissionsExt, path::Path};

#[test]
fn a_write_that_failed_before_commit_leaves_nothing_and_can_be_retried() {
    let folder = tempfile::tempdir().unwrap();
    std::fs::write(folder.path().join("source.md"), "synthetic source").unwrap();
    let proposal = proposal();
    let (base, server) = serve(proposal.clone());
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    runtime.block_on(async {
        let mut executor = executor(base, folder.path());
        executor.stage("proposal").await.unwrap();
        // Read-only folder: the temporary file cannot be created, so nothing is committed.
        set_mode(folder.path(), 0o500);
        let failed = executor.write("proposal").await;
        set_mode(folder.path(), 0o700);
        assert!(failed
            .unwrap_err()
            .to_lowercase()
            .contains("permission denied"));
        assert_eq!(leftovers(folder.path()), Vec::<String>::new());
        assert!(!folder.path().join("draft.md").exists());
        let retried = executor.write("proposal").await.unwrap();
        assert_eq!(retried["status"], "succeeded");
    });
    let receipts = server.join().unwrap();
    assert_eq!(receipts[0]["status"], "failed");
    assert!(receipts[0]["error"].is_string());
    assert_eq!(receipts[1]["status"], "succeeded");
    assert_eq!(
        std::fs::read_to_string(folder.path().join("draft.md")).unwrap(),
        "reviewed draft"
    );
}

/// Answers by route until the second receipt; returns the receipts it was sent.
fn serve(proposal: Proposal) -> (String, std::thread::JoinHandle<Vec<Value>>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}/api/v1", listener.local_addr().unwrap());
    let server = std::thread::spawn(move || {
        let mut receipts = Vec::new();
        for connection in listener.incoming() {
            let mut stream = connection.unwrap();
            let (header, body) = request(&mut stream);
            let route = header.split_whitespace().nth(1).unwrap().to_string();
            let response = if route.ends_with("/execute") {
                json!({"commandId":"command","proposal":proposal,"expiresAt":4070908800000_i64})
            } else if route.ends_with("/receipt") {
                receipts.push(body.clone());
                json!({"status":body["status"]})
            } else if route.contains("/grants/") {
                serde_json::to_value(grant()).unwrap()
            } else {
                serde_json::to_value(&proposal).unwrap()
            };
            let bytes = serde_json::to_vec(&response).unwrap();
            write!(stream, "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n", bytes.len()).unwrap();
            stream.write_all(&bytes).unwrap();
            if receipts.len() == 2 {
                break;
            }
        }
        receipts
    });
    (base, server)
}

fn executor(base: String, path: &Path) -> Executor {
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
        Folder {
            root: files::open_root(path).unwrap(),
            path: path.into(),
            grant: grant(),
        },
    );
    executor
}

fn proposal() -> Proposal {
    Proposal {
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
    }
}

fn grant() -> Grant {
    serde_json::from_value(json!({"id":"grant","expiresAt":4070908800000_i64,"actorId":"user","workspace":"workspace","deviceId":"device","revoked":false})).unwrap()
}

fn set_mode(path: &Path, mode: u32) {
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode)).unwrap();
}

fn leftovers(path: &Path) -> Vec<String> {
    std::fs::read_dir(path)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
        .filter(|name| name.starts_with(".pin-"))
        .collect()
}

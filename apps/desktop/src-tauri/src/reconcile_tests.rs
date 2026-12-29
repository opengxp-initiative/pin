use crate::{
    files,
    model::{Executor, Folder, Grant, Session},
    reconcile::{observe, Observation},
    service_tests::request,
};
use serde_json::{json, Value};
use std::{io::Write, net::TcpListener};

const REVIEWED: &str = "reviewed draft";
const BEFORE: &str = "original content";

#[test]
fn observation_branches() {
    let reviewed = files::digest(REVIEWED.as_bytes());
    let before = files::digest(BEFORE.as_bytes());
    assert_eq!(
        observe(Some(&reviewed), &reviewed, None),
        Observation::Succeeded
    );
    assert_eq!(observe(None, &reviewed, None), Observation::Failed);
    assert_eq!(
        observe(None, &reviewed, Some(&before)),
        Observation::Changed
    );
    assert_eq!(
        observe(Some(&before), &reviewed, Some(&before)),
        Observation::Failed
    );
    assert_eq!(
        observe(Some("other"), &reviewed, Some(&before)),
        Observation::Changed
    );
    assert_eq!(
        observe(Some("other"), &reviewed, None),
        Observation::Changed
    );
}
#[test]
fn reports_succeeded_when_destination_has_reviewed_digest() {
    let body = reconcile("uncertain", Some(REVIEWED), None, Some("succeeded")).unwrap();
    assert_eq!(body["status"], "succeeded");
}
#[test]
fn reports_failed_when_destination_is_absent() {
    reconcile("uncertain", None, None, Some("failed")).unwrap();
}
#[test]
fn reports_failed_when_destination_still_holds_snapshot() {
    reconcile("uncertain", Some(BEFORE), Some(BEFORE), Some("failed")).unwrap();
}
#[test]
fn leaves_command_uncertain_when_destination_changed_by_someone_else() {
    let error = reconcile("uncertain", Some("someone else"), Some(BEFORE), None).unwrap_err();
    assert!(error.contains("manual review needed"));
}
#[test]
fn refuses_a_command_that_is_not_uncertain() {
    assert!(reconcile("succeeded", Some(REVIEWED), None, None).is_err());
}
#[test]
fn refuses_a_command_of_another_device() {
    assert!(reconcile("uncertain@other", Some(REVIEWED), None, None).is_err());
}

/// Runs reconcile against a simulated service. `expected` is the status the executor
/// must post, or None when it must not post. The destination is never modified.
fn reconcile(
    command_status: &'static str,
    file: Option<&str>,
    snapshot: Option<&str>,
    expected: Option<&'static str>,
) -> Result<Value, String> {
    let folder = tempfile::tempdir().unwrap();
    if let Some(content) = file {
        std::fs::write(folder.path().join("draft.md"), content).unwrap();
    }
    let (status, device) = command_status
        .split_once('@')
        .unwrap_or((command_status, "device"));
    let command = json!({"status":status,"proposalId":"proposal","deviceId":device,"digest":files::digest(REVIEWED.as_bytes()),"destination":"draft.md"});
    let proposal = json!({"id":"proposal","runId":"run","kind":"document","digest":files::digest(REVIEWED.as_bytes()),"content":REVIEWED,"destination":"draft.md","format":"md","sourceDigests":[],"sourcePaths":[],"destinationDigest":snapshot.map(|v| files::digest(v.as_bytes())),"deviceId":"device","grantId":"grant","rawBase64":null});
    let grant: Grant = serde_json::from_value(json!({"id":"grant","expiresAt":4070908800000_i64,"actorId":"user","workspace":"workspace","deviceId":"device","revoked":false})).unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}/api/v1", listener.local_addr().unwrap());
    let reaches_folder = status == "uncertain" && device == "device";
    let calls = match (reaches_folder, expected) {
        (false, _) => 1,
        (true, Some(_)) => 4,
        (true, None) => 3,
    };
    let served_grant = serde_json::to_value(&grant).unwrap();
    let server = std::thread::spawn(move || {
        let mut seen = Vec::new();
        for connection in listener.incoming().take(calls) {
            let mut stream = connection.unwrap();
            let (header, body) = request(&mut stream);
            assert!(header
                .to_lowercase()
                .contains("authorization: bearer device-secret"));
            let line = header.lines().next().unwrap().to_string();
            let response = if line.contains("/reconcile") {
                assert!(line.starts_with("POST "));
                assert_eq!(Some(body["status"].as_str().unwrap()), expected);
                if expected == Some("succeeded") {
                    assert_eq!(body["digest"], command["digest"]);
                    assert_eq!(body["destination"], "draft.md");
                }
                json!({"status":body["status"]})
            } else if line.contains("/grants/") {
                served_grant.clone()
            } else if line.contains("/proposals/") {
                proposal.clone()
            } else {
                command.clone()
            };
            seen.push(line);
            let bytes = serde_json::to_vec(&response).unwrap();
            write!(stream, "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n", bytes.len()).unwrap();
            stream.write_all(&bytes).unwrap();
        }
        seen
    });
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let result = runtime.block_on(async {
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
                root: files::open_root(folder.path()).unwrap(),
                path: folder.path().into(),
                grant,
            },
        );
        executor.reconcile("command").await
    });
    let seen = server.join().unwrap();
    assert_eq!(seen.len(), calls);
    let after = std::fs::read(folder.path().join("draft.md")).ok();
    assert_eq!(
        after,
        file.map(|v| v.as_bytes().to_vec()),
        "reconciliation must never write"
    );
    result
}

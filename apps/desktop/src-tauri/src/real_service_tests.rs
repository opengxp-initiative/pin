//! Automated real-service acceptance against a disposable local Pin service.
//! Start it with `npx tsx scripts/acceptance-service.ts`, which supplies the
//! PIN_ACCEPT_* variables. Never point these at a demo or customer service.
use crate::{
    files,
    model::{Executor, Session},
};
use serde_json::{json, Value};
use std::{future::Future, path::Path};
use tempfile::TempDir;

pub(crate) struct World {
    pub(crate) user: Session,
    pub(crate) reviewer: Session,
    pub(crate) password: String,
    pub(crate) native: Executor,
    pub(crate) device_id: String,
    pub(crate) grant_id: String,
    pub(crate) run_id: String,
    pub(crate) folder: TempDir,
}

pub(crate) fn variable(name: &str) -> String {
    std::env::var(name)
        .unwrap_or_else(|_| panic!("{name} missing; run via scripts/acceptance-service.ts"))
}
pub(crate) fn run<F: Future<Output = ()>>(test: F) {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap()
        .block_on(test);
}
fn fixture(name: &str) -> Vec<u8> {
    std::fs::read(
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../../tests/fixtures")
            .join(name),
    )
    .unwrap()
}
async fn session(token: String) -> Session {
    let mut session = Session {
        client: reqwest::Client::new(),
        base: variable("PIN_ACCEPT_BASE"),
        token,
        device_id: String::new(),
        actor_id: String::new(),
        workspace: String::new(),
    };
    let me: Value = session
        .get("/me")
        .await
        .expect("Synthetic session rejected");
    session.actor_id = me["actor"]["id"].as_str().unwrap().into();
    session.workspace = me["actor"]["workspace"].as_str().unwrap().into();
    session
}
async fn pair(user: &Session, name: &str) -> Session {
    let device: Value = user.post("/devices", json!({"name":name})).await.unwrap();
    Session {
        client: reqwest::Client::new(),
        base: user.base.clone(),
        token: device["token"].as_str().unwrap().into(),
        device_id: device["id"].as_str().unwrap().into(),
        actor_id: user.actor_id.clone(),
        workspace: user.workspace.clone(),
    }
}
pub(crate) async fn world() -> World {
    let user = session(variable("PIN_ACCEPT_USER_TOKEN")).await;
    let reviewer = session(variable("PIN_ACCEPT_REVIEWER_TOKEN")).await;
    let folder = tempfile::tempdir().unwrap();
    for name in [
        "training.txt",
        "training.md",
        "training.pdf",
        "training.docx",
    ] {
        std::fs::write(folder.path().join(name), fixture(name)).unwrap();
    }
    let device = pair(&user, "Native synthetic acceptance").await;
    let device_id = device.device_id.clone();
    let mut native = Executor {
        session: Some(device),
        ..Executor::default()
    };
    let grant_id = native.register(folder.path().into()).await.unwrap()["grantId"]
        .as_str()
        .unwrap()
        .to_string();
    let run: Value = user.post("/runs", json!({"mode":"documents","model":"test","preset":"completeness","input":"Native synthetic source acceptance; no inference dispatch"})).await.unwrap();
    World {
        user,
        reviewer,
        password: variable("PIN_ACCEPT_REVIEWER_PASSWORD"),
        native,
        device_id,
        grant_id,
        run_id: run["id"].as_str().unwrap().into(),
        folder,
    }
}
impl World {
    pub(crate) async fn retain_sources(&self) -> Vec<Value> {
        let mut ids = Vec::new();
        for name in [
            "training.txt",
            "training.md",
            "training.pdf",
            "training.docx",
        ] {
            let source = self
                .native
                .upload(&self.run_id, &self.grant_id, name)
                .await
                .unwrap();
            assert_eq!(source["provenance"], "paired-device-snapshot", "{name}");
            assert!(!source["text"].as_str().unwrap().is_empty(), "{name}");
            ids.push(source["id"].clone());
        }
        ids
    }
    pub(crate) async fn propose(
        &self,
        sources: &[Value],
        format: &str,
        destination: &str,
    ) -> Value {
        let body = json!({"kind":"document","content":"# Reviewed native synthetic draft\n","format":format,"destination":destination,"destinationDigest":null,"sourceIds":sources,"deviceId":self.device_id,"grantId":self.grant_id});
        self.user
            .post(&format!("/runs/{}/proposals", self.run_id), body)
            .await
            .unwrap()
    }
    pub(crate) async fn decide(&self, proposal: &Value) -> Result<Value, String> {
        self.decide_as(&self.reviewer, proposal).await
    }
    async fn decide_as(&self, reviewer: &Session, proposal: &Value) -> Result<Value, String> {
        let body = json!({"decision":"approve","digest":proposal["digest"],"destination":proposal["destination"],"reason":"Scripted synthetic native acceptance exact revision","approvalMeaning":"Synthetic test authorization; no claim of a human electronic signature","password":self.password});
        reviewer
            .post(
                &format!("/proposals/{}/decision", proposal["id"].as_str().unwrap()),
                body,
            )
            .await
    }
    pub(crate) async fn approved(
        &mut self,
        sources: &[Value],
        format: &str,
        destination: &str,
    ) -> String {
        let proposal = self.propose(sources, format, destination).await;
        self.decide(&proposal).await.unwrap();
        let id = proposal["id"].as_str().unwrap().to_string();
        self.native.stage(&id).await.unwrap();
        id
    }
    pub(crate) fn path(&self, name: &str) -> std::path::PathBuf {
        self.folder.path().join(name)
    }
}

#[test]
#[ignore = "Requires scripts/acceptance-service.ts disposable service"]
fn real_service_reviewed_markdown_and_docx_writes() {
    run(async {
        let mut w = world().await;
        let sources = w.retain_sources().await;
        let analysis: Value = w
            .user
            .post(
                &format!("/runs/{}/analyze", w.run_id),
                json!({"destination":"completeness.md","format":"md"}),
            )
            .await
            .unwrap();
        let proposal = &analysis["proposal"];
        assert_eq!(proposal["status"], "pending");
        let self_approval = w.decide_as(&w.user, proposal).await;
        assert!(
            self_approval.is_err(),
            "Requester must not approve own proposal"
        );
        let id = proposal["id"].as_str().unwrap();
        w.native.stage(id).await.unwrap();
        assert!(
            w.native.write(id).await.is_err(),
            "Unapproved proposal must not execute"
        );
        assert!(!w.path("completeness.md").exists());
        for (format, name) in [("md", "draft.md"), ("docx", "draft.docx")] {
            let proposal = w.propose(&sources, format, name).await;
            w.decide(&proposal).await.unwrap();
            let id = proposal["id"].as_str().unwrap();
            w.native.stage(id).await.unwrap();
            let result = w.native.write(id).await.unwrap();
            let bytes = std::fs::read(w.path(name)).unwrap();
            assert_eq!(files::digest(&bytes), proposal["digest"]);
            if format == "docx" {
                assert_eq!(&bytes[..2], b"PK");
            }
            let command: Value = w
                .user
                .get(&format!(
                    "/commands/{}",
                    result["commandId"].as_str().unwrap()
                ))
                .await
                .unwrap();
            assert_eq!(command["status"], "succeeded");
            assert!(w.native.write(id).await.is_err(), "Replay must be refused");
        }
    });
}

#[test]
#[ignore = "Requires scripts/acceptance-service.ts disposable service"]
fn real_service_denies_traversal_and_symlink_escape() {
    run(async {
        let mut w = world().await;
        let outside = tempfile::tempdir().unwrap();
        std::fs::write(outside.path().join("secret.md"), "synthetic outside file").unwrap();
        std::os::unix::fs::symlink(outside.path().join("secret.md"), w.path("link.md")).unwrap();
        std::os::unix::fs::symlink(outside.path(), w.path("escape")).unwrap();
        for path in [
            "../secret.md",
            "/etc/hosts.md",
            "link.md",
            "escape/secret.md",
        ] {
            assert!(
                w.native.upload(&w.run_id, &w.grant_id, path).await.is_err(),
                "read {path}"
            );
        }
        let sources = w.retain_sources().await;
        let unsafe_destination = w.user.post::<Value>(&format!("/runs/{}/proposals", w.run_id), json!({"kind":"document","content":"x","format":"md","destination":"../escape.md","sourceIds":sources,"deviceId":w.device_id,"grantId":w.grant_id})).await;
        assert!(
            unsafe_destination.is_err(),
            "Server must refuse traversal destinations"
        );
        let proposal = w.propose(&sources, "md", "escape/written.md").await;
        w.decide(&proposal).await.unwrap();
        let id = proposal["id"].as_str().unwrap();
        assert!(
            w.native.stage(id).await.is_err(),
            "Stage through symlinked directory"
        );
        assert!(
            w.native.write(id).await.is_err(),
            "Write through symlinked directory"
        );
        assert!(!outside.path().join("written.md").exists());
        assert_eq!(std::fs::read_dir(outside.path()).unwrap().count(), 1);
    });
}

#[test]
#[ignore = "Requires scripts/acceptance-service.ts disposable service"]
fn real_service_denies_wrong_device() {
    run(async {
        let mut w = world().await;
        let sources = w.retain_sources().await;
        let proposal = w.propose(&sources, "md", "other.md").await;
        w.decide(&proposal).await.unwrap();
        let id = proposal["id"].as_str().unwrap();
        let other = pair(&w.user, "Second synthetic device").await;
        let rejected = other
            .post::<Value>(&format!("/proposals/{id}/execute"), json!({}))
            .await;
        assert!(
            rejected.is_err(),
            "Another device must not receive authorization"
        );
        let mut other_native = Executor {
            session: Some(other),
            ..Executor::default()
        };
        assert!(
            other_native.stage(id).await.is_err(),
            "Another device must not stage"
        );
        assert!(w.native.write(id).await.is_err(), "Unstaged write refused");
        w.native.stage(id).await.unwrap();
        w.native.write(id).await.unwrap();
        assert!(w.path("other.md").exists());
    });
}

#[test]
#[ignore = "Requires scripts/acceptance-service.ts disposable service"]
fn real_service_blocks_source_and_destination_drift() {
    run(async {
        let mut w = world().await;
        let sources = w.retain_sources().await;
        let id = w.approved(&sources, "md", "source-drift.md").await;
        std::fs::write(w.path("training.md"), "external synthetic source change").unwrap();
        assert!(w.native.write(&id).await.is_err());
        assert!(!w.path("source-drift.md").exists());
        std::fs::write(w.path("training.md"), fixture("training.md")).unwrap();
        let id = w.approved(&sources, "md", "destination-drift.md").await;
        std::fs::write(
            w.path("destination-drift.md"),
            "external synthetic destination change",
        )
        .unwrap();
        assert!(w.native.write(&id).await.is_err());
        assert_eq!(
            std::fs::read_to_string(w.path("destination-drift.md")).unwrap(),
            "external synthetic destination change"
        );
    });
}

#[test]
#[ignore = "Requires scripts/acceptance-service.ts disposable service"]
fn real_service_revocation_blocks_write_and_upload() {
    run(async {
        let mut w = world().await;
        let sources = w.retain_sources().await;
        let id = w.approved(&sources, "md", "revoked.md").await;
        w.native
            .session()
            .unwrap()
            .revoke(&w.grant_id)
            .await
            .unwrap();
        assert!(w.native.write(&id).await.is_err());
        assert!(!w.path("revoked.md").exists());
        assert!(w
            .native
            .upload(&w.run_id, &w.grant_id, "training.md")
            .await
            .is_err());
    });
}

impl World {
    /// Takes execute authority like `Executor::write` does, but stops before any receipt.
    async fn authorize_without_receipt(&self, id: &str) -> String {
        let authorization: Value = self
            .native
            .session()
            .unwrap()
            .post(&format!("/proposals/{id}/execute"), json!({}))
            .await
            .unwrap();
        authorization["commandId"].as_str().unwrap().into()
    }
    async fn status(&self, command: &str) -> String {
        let value: Value = self
            .user
            .get(&format!("/commands/{command}"))
            .await
            .unwrap();
        value["status"].as_str().unwrap().into()
    }
}

#[test]
#[ignore = "Requires scripts/acceptance-service.ts disposable service; waits for the 60 s command expiry"]
fn real_service_reconciles_uncertain_native_commands() {
    run(async {
        let mut w = world().await;
        let sources = w.retain_sources().await;
        let written = w.approved(&sources, "md", "reconcile-written.md").await;
        let missing = w.approved(&sources, "md", "reconcile-missing.md").await;
        let changed = w.approved(&sources, "md", "reconcile-changed.md").await;
        let mut commands = Vec::new();
        for id in [&written, &missing, &changed] {
            commands.push(w.authorize_without_receipt(id).await);
        }
        let staged = w.native.staged[&written].clone();
        files::reviewed_write(
            &w.native.grants[&w.grant_id].root,
            "reconcile-written.md",
            &staged.bytes,
            None,
        )
        .unwrap();
        std::fs::write(w.path("reconcile-changed.md"), "external synthetic change").unwrap();
        // No server-side shortcut exists for a shorter expiry: wait for the 60 s window to pass.
        tokio::time::sleep(std::time::Duration::from_secs(62)).await;
        for command in &commands {
            assert_eq!(w.status(command).await, "uncertain");
        }
        let result = w.native.reconcile(&commands[0]).await.unwrap();
        assert_eq!(result["status"], "succeeded");
        assert_eq!(w.status(&commands[0]).await, "succeeded");
        assert_eq!(
            w.native.reconcile(&commands[1]).await.unwrap()["status"],
            "failed"
        );
        assert_eq!(w.status(&commands[1]).await, "failed");
        assert!(
            !w.path("reconcile-missing.md").exists(),
            "Reconciliation must not write"
        );
        let error = w.native.reconcile(&commands[2]).await.unwrap_err();
        assert!(error.contains("manual review needed"));
        assert_eq!(w.status(&commands[2]).await, "uncertain");
        assert_eq!(
            std::fs::read_to_string(w.path("reconcile-changed.md")).unwrap(),
            "external synthetic change"
        );
        assert!(
            w.native.reconcile(&commands[0]).await.is_err(),
            "Resolved command cannot be reconciled again"
        );
    });
}

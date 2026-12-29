//! Real-service acceptance of device and folder continuity across sign-out and sign-in.
//! Run through `npx tsx scripts/acceptance-service.ts`; the vault is in memory, never the Keychain.
use crate::{
    credential::MemoryVault,
    model::{Executor, Session},
    real_service_tests::{run, variable, world, World},
};
use serde_json::{json, Value};

/// Signs in as the synthetic user: restores the retained device if there is one, else pairs.
async fn sign_in(vault: &MemoryVault) -> (Executor, Value) {
    let (session, result) = Session::pair_with(
        vault,
        variable("PIN_ACCEPT_BASE"),
        variable("PIN_ACCEPT_USER_TOKEN"),
    )
    .await
    .unwrap();
    (
        Executor {
            session: Some(session),
            ..Executor::default()
        },
        result,
    )
}

async fn open_folder(native: &mut Executor, path: &std::path::Path) -> Value {
    native.register(path.into()).await.unwrap()
}

async fn signed_in_world(vault: &MemoryVault) -> World {
    let mut w = world().await;
    let (native, result) = sign_in(vault).await;
    w.native = native;
    w.device_id = result["deviceId"].as_str().unwrap().into();
    let folder = open_folder(&mut w.native, w.folder.path()).await;
    w.grant_id = folder["grantId"].as_str().unwrap().into();
    w
}

fn copy_sources(from: &std::path::Path, to: &std::path::Path) {
    for name in [
        "training.txt",
        "training.md",
        "training.pdf",
        "training.docx",
    ] {
        std::fs::copy(from.join(name), to.join(name)).unwrap();
    }
}

#[test]
#[ignore = "Requires scripts/acceptance-service.ts disposable service"]
fn real_service_approved_write_survives_sign_out_and_sign_in() {
    run(async {
        let vault = MemoryVault::default();
        let mut w = signed_in_world(&vault).await;
        let sources = w.retain_sources().await;
        let id = w.approved(&sources, "md", "after-sign-in.md").await;
        let waiting: Value = w
            .user
            .get(&format!("/devices/{}/pending-writes", w.device_id))
            .await
            .unwrap();
        assert_eq!(waiting[0]["id"], id.as_str());

        w.native.end_session(); // sign out: native memory only
        let (mut native, result) = sign_in(&vault).await;
        assert_eq!(
            result["reconnected"], true,
            "same user gets the same device back"
        );
        assert_eq!(result["deviceId"], w.device_id.as_str());
        assert!(
            native.write(&id).await.is_err(),
            "no folder yet: staged draft is gone"
        );
        let again = open_folder(&mut native, w.folder.path()).await;
        assert_eq!(again["renewed"], true);
        assert_eq!(
            again["grantId"],
            w.grant_id.as_str(),
            "same folder identity renews the grant"
        );
        native.stage(&id).await.unwrap();
        native.write(&id).await.unwrap();
        assert!(w.path("after-sign-in.md").exists());
    });
}

#[test]
#[ignore = "Requires scripts/acceptance-service.ts disposable service"]
fn real_service_rebinds_to_the_same_folder_when_the_grant_was_replaced() {
    run(async {
        let vault = MemoryVault::default();
        let mut w = signed_in_world(&vault).await;
        let sources = w.retain_sources().await;
        let id = w.approved(&sources, "md", "rebound.md").await;
        w.native
            .session()
            .unwrap()
            .revoke(&w.grant_id)
            .await
            .unwrap(); // expired or revoked meanwhile
        w.native.end_session();

        let (mut native, _) = sign_in(&vault).await;
        let reopened = open_folder(&mut native, w.folder.path()).await;
        assert_eq!(
            reopened["renewed"], false,
            "a revoked grant is never renewed"
        );
        let grant_id = reopened["grantId"].as_str().unwrap().to_string();
        assert_ne!(grant_id, w.grant_id);
        let stale = native.stage(&id).await.unwrap_err();
        assert!(stale.contains("not selected"), "{stale}");

        let outcome = native.rebind(&id, &grant_id).await.unwrap();
        assert_eq!(outcome["rebound"], true);
        native.stage(&id).await.unwrap();
        native.write(&id).await.unwrap();
        assert!(w.path("rebound.md").exists());
        let proposal: Value = w.user.get(&format!("/proposals/{id}")).await.unwrap();
        assert_eq!(proposal["status"], "succeeded");
        assert_eq!(proposal["grantId"], grant_id.as_str());
    });
}

#[test]
#[ignore = "Requires scripts/acceptance-service.ts disposable service"]
fn real_service_refuses_another_folder_and_requires_a_new_review() {
    run(async {
        let vault = MemoryVault::default();
        let mut w = signed_in_world(&vault).await;
        let sources = w.retain_sources().await;
        let id = w.approved(&sources, "md", "other-folder.md").await;
        w.native.end_session();

        let other = tempfile::tempdir().unwrap();
        copy_sources(w.folder.path(), other.path());
        let (mut native, _) = sign_in(&vault).await;
        let moved = open_folder(&mut native, other.path()).await;
        assert_eq!(moved["renewed"], false);
        let grant_id = moved["grantId"].as_str().unwrap().to_string();
        let outcome = native.rebind(&id, &grant_id).await.unwrap();
        assert_eq!(outcome["rebound"], false);
        assert_eq!(outcome["reason"], "folder-changed");
        assert!(native.stage(&id).await.is_err());
        assert!(native.write(&id).await.is_err());
        assert!(!other.path().join("other-folder.md").exists());

        let body = json!({"deviceId":w.device_id,"grantId":grant_id,"destinationDigest":null,"destinationContent":null});
        let revised: Value = w
            .user
            .post(&format!("/proposals/{id}/revise"), body)
            .await
            .unwrap();
        assert_eq!(revised["status"], "pending");
        let new_id = revised["id"].as_str().unwrap();
        w.decide(&revised).await.unwrap();
        native.stage(new_id).await.unwrap();
        native.write(new_id).await.unwrap();
        assert!(other.path().join("other-folder.md").exists());
        assert!(!w.path("other-folder.md").exists());
        let old: Value = w.user.get(&format!("/proposals/{id}")).await.unwrap();
        assert_eq!(old["status"], "superseded");
    });
}

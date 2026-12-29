//! Real-service acceptance of the runtime server setting and of restoring bookmarked folders.
//! Run through `npx tsx scripts/acceptance-service.ts`; the vault is in memory, never the Keychain.
use crate::{
    bookmarks::Bookmarks,
    credential::MemoryVault,
    managed::tests::Table,
    model::{Executor, Session},
    real_service_tests::{run, variable, world},
    scope_os::Foundation,
    server_config::{tests::state, Source},
};

fn copy_of(session: &Session) -> Session {
    Session {
        client: reqwest::Client::new(),
        base: session.base.clone(),
        token: session.token.clone(),
        device_id: session.device_id.clone(),
        actor_id: session.actor_id.clone(),
        workspace: session.workspace.clone(),
    }
}

#[test]
#[ignore = "Requires scripts/acceptance-service.ts disposable service"]
fn real_service_runtime_server_setting_gates_the_connection() {
    run(async {
        let base = variable("PIN_ACCEPT_BASE");
        let dir = tempfile::tempdir().unwrap();
        let server = state(dir.path(), Table::default());
        assert!(server.bound(&base).is_err(), "nothing is configured yet");

        let config = server
            .change(&base)
            .await
            .expect("the real /health answers service: Pin");
        assert_eq!((config.source, config.locked), (Source::User, false));
        assert_eq!(
            state(dir.path(), Table::default()).config().url,
            config.url,
            "kept across restarts"
        );

        let bound = server.bound(&base).unwrap();
        assert!(server.bound("https://other.example/api/v1").is_err());
        let vault = MemoryVault::default();
        let (session, result) =
            Session::pair_with(&vault, bound, variable("PIN_ACCEPT_USER_TOKEN"))
                .await
                .unwrap();
        assert!(result["deviceId"].is_string());
        assert_eq!(session.base, base);
    });
}

#[test]
#[ignore = "Requires scripts/acceptance-service.ts disposable service"]
fn real_service_restores_a_bookmarked_folder_after_restart() {
    run(async {
        let w = world().await;
        let store = tempfile::tempdir().unwrap();
        let bookmarks = Bookmarks::new(store.path().into(), Box::new(Foundation));
        let mut native = Executor {
            session: Some(copy_of(w.native.session().unwrap())),
            ..Executor::default()
        };
        let selected = native
            .register_with(w.folder.path().into(), Some(&bookmarks))
            .await
            .unwrap();
        let grant_id = selected["grantId"].as_str().unwrap().to_string();
        assert_eq!(bookmarks.fingerprints().len(), 1);

        // A restart: a fresh executor with the same paired device and no folders.
        let mut restarted = Executor {
            session: Some(copy_of(native.session().unwrap())),
            ..Executor::default()
        };
        assert_eq!(restarted.restore(&bookmarks).await, 1);
        restarted
            .validate_folder(&grant_id)
            .await
            .expect("the live grant is usable again");
        assert_eq!(
            restarted.scopes[&grant_id].fingerprint,
            bookmarks.fingerprints()[0]
        );

        // A revoked grant is not restored: access alone never creates authority.
        native.session().unwrap().revoke(&grant_id).await.unwrap();
        restarted.end_session();
        restarted.session = Some(copy_of(native.session().unwrap()));
        assert_eq!(restarted.restore(&bookmarks).await, 0);
    });
}

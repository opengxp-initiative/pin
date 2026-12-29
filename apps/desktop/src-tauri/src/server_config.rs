//! Which Pin server this app talks to, chosen at runtime. Precedence: managed (MDM) value, then the user's
//! choice, then nothing (first run). The renderer can read this but never write it: only `change`, reached
//! through a label-checked native command, validates, health-checks and persists a new server.
use crate::{
    managed::{self, Managed, Preferences},
    model::Result,
    server_health,
    server_store::{Store, Stored},
    server_url,
};
use serde::Serialize;
use std::sync::Mutex;

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Source {
    User,
    Managed,
    /// Nothing chosen yet; `suggestion` may carry the build's default.
    Default,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerConfig {
    /// `<origin>/api/v1`, or none until a server is chosen.
    pub url: Option<String>,
    pub source: Source,
    pub locked: bool,
    /// A managed value that cannot be used. The app stays locked and unconnected rather than falling back.
    pub invalid: bool,
    pub suggestion: Option<String>,
    pub workspace_hint: Option<String>,
}

pub fn resolve(
    managed: &Managed,
    stored: Option<&Stored>,
    suggestion: Option<&str>,
) -> ServerConfig {
    let base = ServerConfig {
        url: None,
        source: Source::Default,
        locked: !managed.allow_change,
        invalid: false,
        suggestion: suggestion.and_then(|s| server_url::normalise(s).ok()),
        workspace_hint: managed.workspace_hint.clone(),
    };
    if let Some(raw) = &managed.server_url {
        let url = server_url::normalise(raw).ok();
        return ServerConfig {
            invalid: url.is_none(),
            url,
            source: Source::Managed,
            locked: true,
            suggestion: None,
            ..base
        };
    }
    match stored {
        Some(stored) => ServerConfig {
            url: Some(stored.server_url.clone()),
            source: Source::User,
            workspace_hint: base
                .workspace_hint
                .or_else(|| stored.workspace_hint.clone()),
            suggestion: None,
            locked: base.locked,
            ..base
        },
        None => base,
    }
}

pub struct ServerState {
    store: Store,
    prefs: Box<dyn Preferences>,
    suggestion: Option<String>,
    stored: Mutex<Option<Stored>>,
    /// One change at a time: validation, health check and persistence are a single step.
    gate: tokio::sync::Mutex<()>,
}

impl ServerState {
    pub fn new(store: Store, prefs: Box<dyn Preferences>, suggestion: Option<&str>) -> Self {
        let stored = Mutex::new(store.load());
        Self {
            store,
            prefs,
            suggestion: suggestion.map(String::from),
            stored,
            gate: tokio::sync::Mutex::new(()),
        }
    }
    pub fn config(&self) -> ServerConfig {
        let stored = self.stored.lock().ok().and_then(|held| held.clone());
        resolve(
            &managed::read(self.prefs.as_ref()),
            stored.as_ref(),
            self.suggestion.as_deref(),
        )
    }
    /// A renderer-supplied base URL must be the configured server.
    pub fn bound(&self, supplied: &str) -> Result<String> {
        server_url::matches(self.config().url.as_deref(), supplied)
    }
    /// The only way the server changes. Returns the new configuration; the caller then disconnects.
    pub async fn change(&self, input: &str) -> Result<ServerConfig> {
        let _one_at_a_time = self.gate.lock().await;
        let current = self.config();
        if current.locked {
            return Err("Your organization manages this setting.".into());
        }
        let url = server_url::normalise(input)?;
        server_health::check(&url).await?;
        let stored = Stored {
            server_url: url,
            workspace_hint: None,
        };
        self.store.save(&stored)?;
        *self
            .stored
            .lock()
            .map_err(|_| "Server setting unavailable")? = Some(stored);
        Ok(self.config())
    }
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use crate::managed::tests::Table;
    use crate::server_health::tests::{pin, run, serve};

    pub fn state(dir: &std::path::Path, table: Table) -> ServerState {
        ServerState::new(Store::new(dir.into()), Box::new(table), None)
    }
    fn managed(url: Option<&str>, allow: bool) -> Managed {
        Managed {
            server_url: url.map(String::from),
            workspace_hint: None,
            allow_change: allow,
        }
    }
    fn stored(url: &str) -> Stored {
        Stored {
            server_url: url.into(),
            workspace_hint: None,
        }
    }

    #[test]
    fn first_run_has_no_server_and_offers_the_suggestion() {
        let config = resolve(&managed(None, true), None, Some("http://localhost:3000"));
        assert_eq!(config.url, None);
        assert_eq!(config.source, Source::Default);
        assert!(!config.locked);
        assert_eq!(
            config.suggestion.as_deref(),
            Some("http://localhost:3000/api/v1")
        );
    }
    #[test]
    fn the_users_choice_is_used_and_changeable() {
        let config = resolve(
            &managed(None, true),
            Some(&stored("https://a.example/api/v1")),
            None,
        );
        assert_eq!(config.url.as_deref(), Some("https://a.example/api/v1"));
        assert_eq!((config.source, config.locked), (Source::User, false));
    }
    #[test]
    fn a_managed_server_wins_and_locks() {
        let config = resolve(
            &managed(Some("https://corp.example"), true),
            Some(&stored("https://a.example/api/v1")),
            Some("http://localhost:3000"),
        );
        assert_eq!(config.url.as_deref(), Some("https://corp.example/api/v1"));
        assert_eq!(
            (config.source, config.locked, config.invalid),
            (Source::Managed, true, false)
        );
    }
    #[test]
    fn an_unusable_managed_server_fails_closed() {
        let config = resolve(
            &managed(Some("http://corp.example"), true),
            Some(&stored("https://a.example/api/v1")),
            None,
        );
        assert_eq!(config.url, None);
        assert_eq!(
            (config.source, config.locked, config.invalid),
            (Source::Managed, true, true)
        );
    }
    #[test]
    fn allow_server_change_false_locks_the_users_choice_too() {
        let config = resolve(
            &managed(None, false),
            Some(&stored("https://a.example/api/v1")),
            None,
        );
        assert_eq!((config.source, config.locked), (Source::User, true));
        assert!(resolve(&managed(None, false), None, None).locked);
    }
    #[test]
    fn serialises_for_the_renderer() {
        let json = serde_json::to_value(resolve(
            &managed(Some("https://c.example"), true),
            None,
            None,
        ))
        .unwrap();
        assert_eq!(json["source"], "managed");
        assert_eq!(json["locked"], true);
        assert_eq!(json["url"], "https://c.example/api/v1");
    }

    #[test]
    fn changing_validates_health_checks_persists_and_survives_restart() {
        run(async {
            let dir = tempfile::tempdir().unwrap();
            let state = state(dir.path(), Table::default());
            let base = serve(vec![pin()]);
            let config = state.change(&base).await.unwrap();
            assert_eq!(config.url.as_deref(), Some(base.as_str()));
            assert_eq!(config.source, Source::User);
            assert_eq!(state.bound(&base).unwrap(), base);
            assert!(state.bound("https://other.example/api/v1").is_err());
            let restarted = self::state(dir.path(), Table::default());
            assert_eq!(restarted.config().url.as_deref(), Some(base.as_str()));
        });
    }
    #[test]
    fn a_failed_check_changes_nothing() {
        run(async {
            let dir = tempfile::tempdir().unwrap();
            let state = state(dir.path(), Table::default());
            let first = serve(vec![pin()]);
            state.change(&first).await.unwrap();
            let impostor = serve(vec![crate::server_health::tests::ok(
                r#"{"service":"Other"}"#,
            )]);
            assert!(state.change(&impostor).await.is_err());
            assert!(state.change("http://pin.example").await.is_err());
            assert_eq!(state.config().url.as_deref(), Some(first.as_str()));
        });
    }
    #[test]
    fn a_locked_server_cannot_be_changed() {
        run(async {
            let dir = tempfile::tempdir().unwrap();
            let mut table = Table::default();
            table.bools.insert("AllowServerChange", false);
            let state = state(dir.path(), table);
            let error = state.change(&serve(vec![pin()])).await.unwrap_err();
            assert!(error.contains("organization"));
            assert_eq!(state.config().url, None);
        });
    }
}

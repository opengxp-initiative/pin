use crate::model::{Result, Session};
use serde::{Deserialize, Serialize};

const SERVICE: &str = "org.opengxp.pin.device";
// Before per-user entries one shared item held the device of whoever signed in last.
const LEGACY_ACCOUNT: &str = "paired-device";

/// Where paired-device credentials live. The Mac Keychain in the app, a map in tests.
pub trait Vault: Sync {
    fn load(&self, account: &str) -> Result<Option<Vec<u8>>>;
    fn store(&self, account: &str, bytes: &[u8]) -> Result<()>;
    fn delete(&self, account: &str) -> Result<()>;
}

#[cfg(windows)]
pub use CredentialManager as Native;
/// The vault of this platform: the Mac Keychain or the Windows Credential Manager.
#[cfg(target_os = "macos")]
pub use Keychain as Native;

#[cfg(target_os = "macos")]
pub struct Keychain;

#[cfg(target_os = "macos")]
impl Vault for Keychain {
    fn load(&self, account: &str) -> Result<Option<Vec<u8>>> {
        match security_framework::passwords::get_generic_password(SERVICE, account) {
            Ok(bytes) => Ok(Some(bytes)),
            Err(error) if error.code() == ERR_SEC_ITEM_NOT_FOUND => Ok(None),
            Err(_) => Err("Mac Keychain refused device credential lookup".into()),
        }
    }
    fn store(&self, account: &str, bytes: &[u8]) -> Result<()> {
        security_framework::passwords::set_generic_password(SERVICE, account, bytes)
            .map_err(|_| "Mac Keychain refused device credential storage".into())
    }
    fn delete(&self, account: &str) -> Result<()> {
        match security_framework::passwords::delete_generic_password(SERVICE, account) {
            Ok(()) => Ok(()),
            Err(error) if error.code() == ERR_SEC_ITEM_NOT_FOUND => Ok(()),
            Err(_) => Err("Mac Keychain refused credential deletion".into()),
        }
    }
}
#[cfg(target_os = "macos")]
const ERR_SEC_ITEM_NOT_FOUND: i32 = -25300;

/// Generic credentials in the signed-in user's Windows Credential Manager (DPAPI-protected, per user).
/// Credential Manager caps one secret at 2560 bytes; the device credential is far below that.
#[cfg(windows)]
pub struct CredentialManager;

#[cfg(windows)]
impl CredentialManager {
    fn entry(account: &str) -> std::result::Result<keyring::Entry, keyring::Error> {
        keyring::Entry::new(SERVICE, account)
    }
}
#[cfg(windows)]
impl Vault for CredentialManager {
    fn load(&self, account: &str) -> Result<Option<Vec<u8>>> {
        match Self::entry(account).and_then(|entry| entry.get_secret()) {
            Ok(bytes) => Ok(Some(bytes)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(_) => Err("Windows Credential Manager refused device credential lookup".into()),
        }
    }
    fn store(&self, account: &str, bytes: &[u8]) -> Result<()> {
        Self::entry(account)
            .and_then(|entry| entry.set_secret(bytes))
            .map_err(|_| "Windows Credential Manager refused device credential storage".into())
    }
    fn delete(&self, account: &str) -> Result<()> {
        match Self::entry(account).and_then(|entry| entry.delete_credential()) {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(_) => Err("Windows Credential Manager refused credential deletion".into()),
        }
    }
}

/// One entry per service and user: a device is never shared between users of this Mac.
pub fn account(base: &str, actor_id: &str) -> String {
    format!("device|{base}|{actor_id}")
}

#[derive(Serialize, Deserialize)]
struct Credential {
    base: String,
    token: String,
    device_id: String,
    actor_id: String,
    workspace: String,
}

impl Session {
    pub fn retain(&self, vault: &dyn Vault) -> Result<()> {
        let value = Credential {
            base: self.base.clone(),
            token: self.token.clone(),
            device_id: self.device_id.clone(),
            actor_id: self.actor_id.clone(),
            workspace: self.workspace.clone(),
        };
        let bytes = serde_json::to_vec(&value).map_err(|_| "Could not encode device credential")?;
        vault.store(&account(&self.base, &self.actor_id), &bytes)
    }

    /// Restores this user's retained device if the service still accepts it for this user.
    pub async fn restore_for(&mut self, vault: &dyn Vault) -> Result<bool> {
        let Some(value) = self.retained(vault)? else {
            return Ok(false);
        };
        let token = std::mem::replace(&mut self.token, value.token);
        if let Ok(me) = self.get::<serde_json::Value>("/me").await {
            if me["actor"]["id"] == value.actor_id
                && me["actor"]["workspace"] == value.workspace
                && me["actor"]["deviceId"] == value.device_id
            {
                self.device_id = value.device_id;
                return Ok(true);
            }
        }
        self.token = token;
        Ok(false)
    }

    fn retained(&self, vault: &dyn Vault) -> Result<Option<Credential>> {
        let Some(bytes) = vault.load(&account(&self.base, &self.actor_id))? else {
            return Ok(None);
        };
        let value: Credential =
            serde_json::from_slice(&bytes).map_err(|_| "Invalid stored device credential")?;
        let matches = value.base == self.base
            && value.actor_id == self.actor_id
            && value.workspace == self.workspace;
        Ok(matches.then_some(value))
    }
}

/// Explicit "Disconnect this Mac": forgets this user's device (and any pre-upgrade shared entry).
pub fn forget(vault: &dyn Vault, base: &str, actor_id: &str) -> Result<()> {
    vault.delete(&account(base, actor_id))?;
    vault.delete(LEGACY_ACCOUNT)
}

#[cfg(test)]
use std::{collections::HashMap, sync::Mutex};

/// In-memory stand-in for the Keychain.
#[cfg(test)]
#[derive(Default)]
pub struct MemoryVault(pub Mutex<HashMap<String, Vec<u8>>>);
#[cfg(test)]
impl Vault for MemoryVault {
    fn load(&self, account: &str) -> Result<Option<Vec<u8>>> {
        Ok(self.0.lock().unwrap().get(account).cloned())
    }
    fn store(&self, account: &str, bytes: &[u8]) -> Result<()> {
        self.0
            .lock()
            .unwrap()
            .insert(account.into(), bytes.to_vec());
        Ok(())
    }
    fn delete(&self, account: &str) -> Result<()> {
        self.0.lock().unwrap().remove(account);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn session(base: &str, actor: &str, workspace: &str, device: &str) -> Session {
        Session {
            client: reqwest::Client::new(),
            base: base.into(),
            token: format!("token-{device}"),
            device_id: device.into(),
            actor_id: actor.into(),
            workspace: workspace.into(),
        }
    }

    #[test]
    fn each_user_and_service_has_its_own_entry() {
        let vault = MemoryVault::default();
        session("https://a/api/v1", "ann", "w", "dev-ann")
            .retain(&vault)
            .unwrap();
        session("https://a/api/v1", "bob", "w", "dev-bob")
            .retain(&vault)
            .unwrap();
        session("https://b/api/v1", "ann", "w", "dev-ann-b")
            .retain(&vault)
            .unwrap();
        assert_eq!(vault.0.lock().unwrap().len(), 3);
        let ann = session("https://a/api/v1", "ann", "w", "");
        assert_eq!(ann.retained(&vault).unwrap().unwrap().device_id, "dev-ann");
        let bob = session("https://a/api/v1", "bob", "w", "");
        assert_eq!(bob.retained(&vault).unwrap().unwrap().device_id, "dev-bob");
        let carol = session("https://a/api/v1", "carol", "w", "");
        assert!(carol.retained(&vault).unwrap().is_none());
    }

    #[test]
    fn a_user_is_never_given_a_device_of_another_workspace() {
        let vault = MemoryVault::default();
        session("https://a/api/v1", "ann", "w1", "dev")
            .retain(&vault)
            .unwrap();
        assert!(session("https://a/api/v1", "ann", "w2", "")
            .retained(&vault)
            .unwrap()
            .is_none());
    }

    #[test]
    fn a_tampered_entry_is_not_handed_to_another_user() {
        let vault = MemoryVault::default();
        session("https://a/api/v1", "bob", "w", "dev-bob")
            .retain(&vault)
            .unwrap();
        let bytes = vault
            .load(&account("https://a/api/v1", "bob"))
            .unwrap()
            .unwrap();
        vault
            .store(&account("https://a/api/v1", "ann"), &bytes)
            .unwrap();
        assert!(session("https://a/api/v1", "ann", "w", "")
            .retained(&vault)
            .unwrap()
            .is_none());
    }

    #[test]
    fn forget_removes_only_that_users_entry_and_the_legacy_one() {
        let vault = MemoryVault::default();
        session("https://a/api/v1", "ann", "w", "dev-ann")
            .retain(&vault)
            .unwrap();
        session("https://a/api/v1", "bob", "w", "dev-bob")
            .retain(&vault)
            .unwrap();
        vault.store(LEGACY_ACCOUNT, b"old").unwrap();
        forget(&vault, "https://a/api/v1", "ann").unwrap();
        assert!(vault
            .load(&account("https://a/api/v1", "ann"))
            .unwrap()
            .is_none());
        assert!(vault.load(LEGACY_ACCOUNT).unwrap().is_none());
        assert!(vault
            .load(&account("https://a/api/v1", "bob"))
            .unwrap()
            .is_some());
    }

    #[test]
    fn signing_out_leaves_the_entry_for_the_next_sign_in() {
        // Ending a session only drops native memory; it never touches the vault.
        let vault = MemoryVault::default();
        session("https://a/api/v1", "ann", "w", "dev-ann")
            .retain(&vault)
            .unwrap();
        let mut executor = crate::model::Executor {
            session: Some(session("https://a/api/v1", "ann", "w", "dev-ann")),
            ..Default::default()
        };
        executor.end_session();
        assert!(executor.session.is_none());
        assert!(vault
            .load(&account("https://a/api/v1", "ann"))
            .unwrap()
            .is_some());
    }

    #[test]
    fn a_workspace_switch_keeps_one_device_per_membership() {
        // A person in two workspaces has a membership record (and so an actor id) in each; a switch ends the
        // native session, and each membership finds only its own retained device.
        let vault = MemoryVault::default();
        session("https://a/api/v1", "ann", "demo", "dev-demo")
            .retain(&vault)
            .unwrap();
        let mut executor = crate::model::Executor {
            session: Some(session("https://a/api/v1", "ann", "demo", "dev-demo")),
            ..Default::default()
        };
        executor.end_session();
        assert!(executor.session.is_none());
        session("https://a/api/v1", "ann@beta", "beta", "dev-beta")
            .retain(&vault)
            .unwrap();
        let beta = session("https://a/api/v1", "ann@beta", "beta", "");
        assert_eq!(
            beta.retained(&vault).unwrap().unwrap().device_id,
            "dev-beta"
        );
        let demo = session("https://a/api/v1", "ann", "demo", "");
        assert_eq!(
            demo.retained(&vault).unwrap().unwrap().device_id,
            "dev-demo"
        );
        assert!(session("https://a/api/v1", "ann", "beta", "")
            .retained(&vault)
            .unwrap()
            .is_none());
    }

    #[test]
    fn entries_are_keyed_by_server_so_switching_back_finds_the_pairing() {
        let vault = MemoryVault::default();
        session("https://a/api/v1", "ann", "w", "dev-on-a")
            .retain(&vault)
            .unwrap();
        session("https://b/api/v1", "ann", "w", "dev-on-b")
            .retain(&vault)
            .unwrap();
        for (server, device) in [
            ("https://a/api/v1", "dev-on-a"),
            ("https://b/api/v1", "dev-on-b"),
        ] {
            let bytes = vault.load(&account(server, "ann")).unwrap().unwrap();
            assert!(String::from_utf8(bytes).unwrap().contains(device));
        }
    }

    // The sandbox check signs the test binary with Entitlements.plist and runs this inside the App Sandbox,
    // to confirm the app's own Keychain items need no extra entitlement (docs/development/mac-app-store.md).
    #[test]
    #[cfg(target_os = "macos")]
    #[ignore = "Touches the real Keychain; run by the sandbox check"]
    fn real_keychain_round_trip_without_extra_entitlements() {
        let user = uuid::Uuid::new_v4().to_string();
        let key = account("https://sandbox-check.invalid/api/v1", &user);
        Keychain.store(&key, b"secret").unwrap();
        assert_eq!(
            Keychain.load(&key).unwrap().as_deref(),
            Some(&b"secret"[..])
        );
        Keychain.delete(&key).unwrap();
        assert_eq!(Keychain.load(&key).unwrap(), None);
    }

    // Run on a Windows machine with `cargo test -- --ignored`; it needs a signed-in user profile.
    #[test]
    #[cfg(windows)]
    #[ignore = "Touches the real Windows Credential Manager"]
    fn real_credential_manager_round_trip() {
        let user = uuid::Uuid::new_v4().to_string();
        let key = account("https://credential-check.invalid/api/v1", &user);
        CredentialManager.store(&key, b"secret").unwrap();
        assert_eq!(
            CredentialManager.load(&key).unwrap().as_deref(),
            Some(&b"secret"[..])
        );
        CredentialManager.delete(&key).unwrap();
        assert_eq!(CredentialManager.load(&key).unwrap(), None);
    }
}

//! Enterprise (MDM) configuration. An administrator delivers a configuration profile for this app's own
//! preference domain; macOS puts it under /Library/Managed Preferences and marks the keys as forced.
//! Only forced values count, so a user-writable default can never lock or redirect the app.
//! Reading it is an ordinary `CFPreferences` call on the app's own domain and works inside the App Sandbox.
//! On Windows, Intune or Group Policy writes the same three keys under HKLM\SOFTWARE\Policies\Normivo\Pin
//! (or HKCU for per-user policy); machine policy wins (see `Layered`).
#[cfg(target_os = "macos")]
use core_foundation::{
    base::{CFType, TCFType},
    boolean::CFBoolean,
    string::CFString,
};
#[cfg(target_os = "macos")]
use core_foundation_sys::preferences::{CFPreferencesAppValueIsForced, CFPreferencesCopyAppValue};

/// Must equal the bundle identifier in tauri.conf.json (checked by a test).
#[cfg(any(target_os = "macos", test))]
const DOMAIN: &str = "org.opengxp.pin";
const SERVER_URL: &str = "ServerURL";
const ALLOW_CHANGE: &str = "AllowServerChange";
const WORKSPACE_HINT: &str = "WorkspaceHint";
const MAX_HINT: usize = 100;

#[derive(Clone, Debug, PartialEq)]
pub struct Managed {
    pub server_url: Option<String>,
    pub workspace_hint: Option<String>,
    /// `AllowServerChange=false` locks the server even when no `ServerURL` is delivered.
    pub allow_change: bool,
}

/// A forced preference value. The OS in the app, a table in tests.
pub trait Preferences: Send + Sync {
    fn forced_string(&self, key: &str) -> Option<String>;
    fn forced_bool(&self, key: &str) -> Option<bool>;
}

pub fn read(prefs: &dyn Preferences) -> Managed {
    Managed {
        server_url: text(prefs.forced_string(SERVER_URL)),
        workspace_hint: text(prefs.forced_string(WORKSPACE_HINT))
            .map(|hint| hint.chars().take(MAX_HINT).collect()),
        allow_change: prefs.forced_bool(ALLOW_CHANGE).unwrap_or(true),
    }
}

fn text(value: Option<String>) -> Option<String> {
    value
        .map(|text| text.trim().to_string())
        .filter(|text| !text.is_empty())
}

/// Machine policy beats user policy, key by key. A machine policy that locks the server
/// (`AllowServerChange=false`) closes the user layer entirely: a user-writable key must never fill in or
/// redirect a server that an administrator has locked.
#[cfg_attr(not(windows), allow(dead_code))]
pub struct Layered {
    pub machine: Box<dyn Preferences>,
    pub user: Box<dyn Preferences>,
}
#[cfg_attr(not(windows), allow(dead_code))]
impl Layered {
    fn user_counts(&self) -> bool {
        self.machine.forced_bool(ALLOW_CHANGE) != Some(false)
    }
}
impl Preferences for Layered {
    fn forced_string(&self, key: &str) -> Option<String> {
        self.machine
            .forced_string(key)
            .or_else(|| self.user_counts().then(|| self.user.forced_string(key))?)
    }
    fn forced_bool(&self, key: &str) -> Option<bool> {
        self.machine
            .forced_bool(key)
            .or_else(|| self.user_counts().then(|| self.user.forced_bool(key))?)
    }
}

/// Registry flags arrive as DWORD 0/1 (ADMX, Intune) or occasionally as text. Anything unreadable is read as
/// `false`: for a lock that fails closed rather than silently unlocking the server.
#[cfg_attr(not(windows), allow(dead_code))]
fn flag(text: &str) -> bool {
    matches!(
        text.trim().to_lowercase().as_str(),
        "1" | "true" | "yes" | "on"
    )
}

#[cfg(windows)]
pub use registry::policy as system;
#[cfg(target_os = "macos")]
pub fn system() -> System {
    System
}

#[cfg(windows)]
mod registry {
    use super::{flag, Layered, Preferences};
    use winreg::{
        enums::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, KEY_READ},
        RegKey,
    };

    const POLICY_KEY: &str = r"SOFTWARE\Policies\Normivo\Pin";

    // Machine or user hive; the raw HKEY handle is a pointer and is not `Send`.
    struct Hive {
        machine: bool,
    }

    impl Hive {
        fn policy(&self) -> Option<RegKey> {
            RegKey::predef(if self.machine {
                HKEY_LOCAL_MACHINE
            } else {
                HKEY_CURRENT_USER
            })
            .open_subkey_with_flags(POLICY_KEY, KEY_READ)
            .ok()
        }
    }
    impl Preferences for Hive {
        // REG_SZ or REG_EXPAND_SZ only; a value of another type is not a server URL.
        fn forced_string(&self, key: &str) -> Option<String> {
            self.policy()?.get_value::<String, _>(key).ok()
        }
        fn forced_bool(&self, key: &str) -> Option<bool> {
            let policy = self.policy()?;
            if let Ok(number) = policy.get_value::<u32, _>(key) {
                return Some(number != 0);
            }
            if let Ok(text) = policy.get_value::<String, _>(key) {
                return Some(flag(&text));
            }
            // Present but of an unusable type: read it as false, which locks rather than unlocks.
            policy.get_raw_value(key).ok().map(|_| false)
        }
    }

    pub fn policy() -> Layered {
        Layered {
            machine: Box::new(Hive { machine: true }),
            user: Box::new(Hive { machine: false }),
        }
    }
}

#[cfg(target_os = "macos")]
pub struct System;

#[cfg(target_os = "macos")]
impl Preferences for System {
    fn forced_string(&self, key: &str) -> Option<String> {
        forced(key)?.downcast::<CFString>().map(|s| s.to_string())
    }
    fn forced_bool(&self, key: &str) -> Option<bool> {
        // Forced but not a boolean: read it as false, which locks rather than unlocks (as on Windows).
        Some(
            forced(key)?
                .downcast::<CFBoolean>()
                .map(bool::from)
                .unwrap_or(false),
        )
    }
}

#[cfg(target_os = "macos")]
fn forced(key: &str) -> Option<CFType> {
    let (key, domain) = (CFString::new(key), CFString::new(DOMAIN));
    unsafe {
        if CFPreferencesAppValueIsForced(key.as_concrete_TypeRef(), domain.as_concrete_TypeRef())
            == 0
        {
            return None;
        }
        let value =
            CFPreferencesCopyAppValue(key.as_concrete_TypeRef(), domain.as_concrete_TypeRef());
        (!value.is_null()).then(|| CFType::wrap_under_create_rule(value))
    }
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use std::collections::HashMap;

    #[derive(Default)]
    pub struct Table {
        pub strings: HashMap<&'static str, &'static str>,
        pub bools: HashMap<&'static str, bool>,
    }
    impl Preferences for Table {
        fn forced_string(&self, key: &str) -> Option<String> {
            self.strings.get(key).map(|v| v.to_string())
        }
        fn forced_bool(&self, key: &str) -> Option<bool> {
            self.bools.get(key).copied()
        }
    }

    #[test]
    fn nothing_delivered_means_unmanaged_and_changeable() {
        assert_eq!(
            read(&Table::default()),
            Managed {
                server_url: None,
                workspace_hint: None,
                allow_change: true
            }
        );
    }
    #[test]
    fn reads_the_three_keys() {
        let mut table = Table::default();
        table.strings.insert("ServerURL", "  https://pin.example ");
        table.strings.insert("WorkspaceHint", "acme");
        table.bools.insert("AllowServerChange", false);
        let managed = read(&table);
        assert_eq!(managed.server_url.as_deref(), Some("https://pin.example"));
        assert_eq!(managed.workspace_hint.as_deref(), Some("acme"));
        assert!(!managed.allow_change);
    }
    #[test]
    fn blank_values_count_as_absent() {
        let mut table = Table::default();
        table.strings.insert("ServerURL", "   ");
        assert_eq!(read(&table).server_url, None);
    }
    #[test]
    fn the_domain_is_the_bundle_identifier() {
        let config: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        assert_eq!(config["identifier"], DOMAIN);
    }
    #[test]
    fn machine_policy_beats_user_policy_key_by_key() {
        let mut machine = Table::default();
        machine
            .strings
            .insert("ServerURL", "https://machine.example");
        let mut user = Table::default();
        user.strings.insert("ServerURL", "https://user.example");
        user.strings.insert("WorkspaceHint", "from-user");
        let managed = read(&Layered {
            machine: Box::new(machine),
            user: Box::new(user),
        });
        assert_eq!(
            managed.server_url.as_deref(),
            Some("https://machine.example")
        );
        assert_eq!(managed.workspace_hint.as_deref(), Some("from-user"));
        assert!(managed.allow_change);
    }
    #[test]
    fn user_policy_applies_when_machine_policy_is_silent() {
        let mut user = Table::default();
        user.strings.insert("ServerURL", "https://user.example");
        let managed = read(&Layered {
            machine: Box::new(Table::default()),
            user: Box::new(user),
        });
        assert_eq!(managed.server_url.as_deref(), Some("https://user.example"));
    }
    #[test]
    fn a_machine_lock_closes_the_user_layer() {
        let mut machine = Table::default();
        machine.bools.insert("AllowServerChange", false);
        let mut user = Table::default();
        user.strings.insert("ServerURL", "https://attacker.example");
        user.bools.insert("AllowServerChange", true);
        let managed = read(&Layered {
            machine: Box::new(machine),
            user: Box::new(user),
        });
        assert_eq!(managed.server_url, None);
        assert!(!managed.allow_change);
    }
    #[test]
    fn flags_read_as_text_fail_closed() {
        assert!(flag("1") && flag(" True ") && flag("on"));
        assert!(!flag("0") && !flag("false") && !flag("garbage") && !flag(""));
    }
    #[test]
    #[cfg(target_os = "macos")]
    fn the_system_reads_only_forced_values() {
        // Nothing delivers org.opengxp.pin on a development Mac or CI, and a user default is never forced.
        assert_eq!(System.forced_string("ServerURL"), None);
        assert_eq!(System.forced_bool("AllowServerChange"), None);
    }
}

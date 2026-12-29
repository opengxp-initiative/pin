//! The page's `connect-src` names the one configured server (SR-26). tauri.conf.json holds the policy without
//! any server; the server is chosen at run time, so it is added to the CSP header each time the bundle serves
//! an HTML page (`webviews::create`), and every window reloads after a server change (`webviews::reload_all`).
use tauri::Url;

/// Adds `server_origin` to the policy's `connect-src`. Without a usable origin the policy is returned unchanged,
/// so the page reaches no server at all; a policy without `connect-src` is also left as it is.
pub fn with_server(policy: &str, server_origin: Option<&str>) -> String {
    let Some(origin) = server_origin.filter(|origin| is_plain_origin(origin)) else {
        return policy.to_string();
    };
    policy
        .split(';')
        .map(str::trim)
        .filter(|directive| !directive.is_empty())
        .map(|directive| match directive.split_whitespace().next() {
            Some("connect-src") => format!("{directive} {origin}"),
            _ => directive.to_string(),
        })
        .collect::<Vec<_>>()
        .join("; ")
}

/// Exactly `scheme://host[:port]` over http(s): nothing that could add a source or end the directive.
fn is_plain_origin(origin: &str) -> bool {
    Url::parse(origin).is_ok_and(|url| {
        matches!(url.scheme(), "http" | "https") && url.origin().ascii_serialization() == origin
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const POLICY: &str = "default-src 'self'; connect-src 'self' ipc: http://ipc.localhost; script-src 'self' 'sha256-x'";

    #[test]
    fn adds_only_the_configured_server_to_connect_src() {
        assert_eq!(
            with_server(POLICY, Some("https://pin.example")),
            "default-src 'self'; connect-src 'self' ipc: http://ipc.localhost https://pin.example; script-src 'self' 'sha256-x'"
        );
        assert!(with_server(POLICY, Some("http://localhost:3000"))
            .contains("http://ipc.localhost http://localhost:3000;"));
    }
    #[test]
    fn no_server_means_no_server_in_the_policy() {
        assert_eq!(with_server(POLICY, None), POLICY);
        let policy = with_server(POLICY, None);
        assert!(!policy.contains("https:") && !policy.contains("localhost:"));
    }
    #[test]
    fn refuses_anything_that_is_not_a_bare_origin() {
        for bad in [
            "https://pin.example/api/v1",
            "https://pin.example; script-src *",
            "https://pin.example https:",
            "https:",
            "*",
            "ftp://pin.example",
            "https://PIN.example",
            "",
        ] {
            assert_eq!(with_server(POLICY, Some(bad)), POLICY, "{bad}");
        }
    }
    #[test]
    fn leaves_a_policy_without_connect_src_alone() {
        assert_eq!(
            with_server("default-src 'self'", Some("https://pin.example")),
            "default-src 'self'"
        );
    }
}

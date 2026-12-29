//! Single sign-on in the system browser (RFC 8252). Pin never shows an identity provider inside its own webview:
//! the app opens the sign-in page in the user's browser, and the server ends the round trip with
//! `pin://auth/callback?code=<one-time code>`. The code is useless without the PKCE verifier that only this
//! app instance holds, so another app that also claims the `pin` scheme cannot redeem it.
use crate::{model::Result, shell};
use serde::Serialize;
use tauri::{AppHandle, Emitter, WebviewWindow};

/// Renderer event carrying a parsed callback. The renderer redeems the code at the configured server.
pub const CALLBACK_EVENT: &str = "pin://auth-callback";

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Callback {
    pub code: Option<String>,
    pub error: Option<String>,
    pub flow: Option<String>,
}

/// Accepts exactly `pin://auth/callback` with either a one-time `code` or an `error`. Anything else
/// (another host or path, credentials, a port, a fragment, odd characters) is ignored, never forwarded.
pub fn parse(url: &str) -> Option<Callback> {
    let url = reqwest::Url::parse(url).ok()?;
    let exact = url.scheme() == "pin"
        && url.host_str() == Some("auth")
        && url.path() == "/callback"
        && url.username().is_empty()
        && url.password().is_none()
        && url.port().is_none()
        && url.fragment().is_none();
    if !exact {
        return None;
    }
    let (mut code, mut error, mut flow) = (None, None, None);
    for (key, value) in url.query_pairs() {
        match key.as_ref() {
            "code" if code.is_none() => code = Some(value.into_owned()),
            "error" if error.is_none() => error = Some(value.into_owned()),
            "flow" if flow.is_none() => flow = Some(value.into_owned()),
            _ => {}
        }
    }
    let code_ok = |c: &str| (20..=200).contains(&c.len()) && c.chars().all(is_code_char);
    let flow_ok = |f: &str| f == "login" || f == "step-up";
    if flow.as_deref().is_some_and(|f| !flow_ok(f)) {
        return None;
    }
    match (code, error) {
        (Some(code), None) if code_ok(&code) => Some(Callback {
            code: Some(code),
            error: None,
            flow,
        }),
        (None, Some(error)) if !error.is_empty() => Some(Callback {
            code: None,
            error: Some(
                error
                    .chars()
                    .filter(|c| !c.is_control())
                    .take(300)
                    .collect(),
            ),
            flow,
        }),
        _ => None,
    }
}

fn is_code_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '-' || c == '_'
}

/// Hands every valid callback to the main window and brings it forward. Invalid URLs are dropped.
pub fn deliver(app: &AppHandle, urls: impl IntoIterator<Item = String>) {
    for callback in urls.into_iter().filter_map(|url| parse(&url)) {
        if app.emit_to("main", CALLBACK_EVENT, callback).is_ok() {
            shell::show_main(app, None);
        }
    }
}

/// Only the sign-in and step-up pages the server or its identity provider serves may be opened: https, or
/// http on loopback for local development; no credentials, no other scheme (so no `file:` or app links).
fn browsable(url: &str) -> Result<reqwest::Url> {
    let url = reqwest::Url::parse(url).map_err(|_| "Not a valid address")?;
    let loopback = matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
    let allowed = (url.scheme() == "https" || (url.scheme() == "http" && loopback))
        && url.username().is_empty()
        && url.password().is_none()
        && url.as_str().len() <= 4096;
    if allowed {
        Ok(url)
    } else {
        Err("Sign-in pages must use https".into())
    }
}

// The address is a single argument, never parsed by a shell: `cmd /c start` would treat `&` as a command.
#[cfg(target_os = "macos")]
fn browser_command() -> std::process::Command {
    std::process::Command::new("/usr/bin/open")
}
#[cfg(windows)]
fn browser_command() -> std::process::Command {
    let mut command = std::process::Command::new("rundll32.exe");
    command.arg("url.dll,FileProtocolHandler");
    command
}

/// Opens a sign-in page in the user's default browser. The renderer never embeds the provider's page.
#[tauri::command]
pub fn open_system_browser(window: WebviewWindow, url: String) -> Result<()> {
    shell::only(window.label(), &["main"])?;
    open_in_browser(browsable(&url)?.as_str())
}

/// Callers check the address first: sign-in pages through `browsable`, links through `navigation_guard`.
pub fn open_in_browser(url: &str) -> Result<()> {
    browser_command()
        .arg(url)
        .spawn()
        .map(|_| ())
        .map_err(|_| "The browser could not be opened".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    const CODE: &str = "abcdefghijklmnopqrstuvwxyz0123456789_-ABCDE";

    #[test]
    fn parses_a_login_code() {
        let callback = parse(&format!("pin://auth/callback?code={CODE}&flow=login")).unwrap();
        assert_eq!(callback.code.as_deref(), Some(CODE));
        assert_eq!(callback.flow.as_deref(), Some("login"));
        assert!(callback.error.is_none());
    }

    #[test]
    fn parses_an_error_without_a_code() {
        let callback = parse("pin://auth/callback?error=No%20Pin%20account%20is%20linked").unwrap();
        assert_eq!(callback.error.as_deref(), Some("No Pin account is linked"));
        assert!(callback.code.is_none());
    }

    #[test]
    fn ignores_everything_that_is_not_the_exact_callback() {
        for url in [
            format!("pin://auth/other?code={CODE}"),
            format!("pin://evil/callback?code={CODE}"),
            format!("pin://auth/callback/extra?code={CODE}"),
            format!("pin://user:pw@auth/callback?code={CODE}"),
            format!("pin://auth:8080/callback?code={CODE}"),
            format!("pin://auth/callback?code={CODE}#frag"),
            format!("https://auth/callback?code={CODE}"),
            format!("pin2://auth/callback?code={CODE}"),
            "not a url".to_string(),
        ] {
            assert_eq!(parse(&url), None, "{url}");
        }
    }

    #[test]
    fn needs_exactly_one_well_formed_code_or_error() {
        assert_eq!(parse("pin://auth/callback"), None);
        assert_eq!(parse("pin://auth/callback?code=short"), None);
        assert_eq!(
            parse(&format!("pin://auth/callback?code={CODE}&error=x")),
            None
        );
        assert_eq!(
            parse("pin://auth/callback?code=has%20space%20and%20symbols%21%21%21%21"),
            None
        );
        assert_eq!(
            parse(&format!("pin://auth/callback?code={}", "a".repeat(201))),
            None
        );
        assert_eq!(
            parse(&format!("pin://auth/callback?code={CODE}&flow=other")),
            None
        );
    }

    #[test]
    fn the_first_value_wins_so_a_duplicate_cannot_swap_the_code() {
        let callback = parse(&format!(
            "pin://auth/callback?code={CODE}&code=zzzzzzzzzzzzzzzzzzzzzzzz"
        ))
        .unwrap();
        assert_eq!(callback.code.as_deref(), Some(CODE));
    }

    #[test]
    fn strips_control_characters_from_an_error_and_bounds_it() {
        let callback = parse(&format!(
            "pin://auth/callback?error=a%0Ab{}",
            "x".repeat(400)
        ))
        .unwrap();
        let error = callback.error.unwrap();
        assert!(error.starts_with("ab") && error.chars().count() == 300);
    }

    #[test]
    fn only_https_or_loopback_http_pages_open_in_the_browser() {
        assert!(browsable("https://login.microsoftonline.com/x/oauth2/v2.0/authorize?a=b").is_ok());
        assert!(browsable("http://localhost:3000/api/v1/auth/oidc/start?x=1").is_ok());
        for url in [
            "http://pin.example/x",
            "file:///etc/passwd",
            "pin://auth/callback",
            "https://user:pw@pin.example/",
            "javascript:alert(1)",
        ] {
            assert!(browsable(url).is_err(), "{url}");
        }
    }
}

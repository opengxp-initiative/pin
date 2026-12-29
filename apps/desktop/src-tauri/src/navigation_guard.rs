//! Where a Pin webview may go (SR-27). Only the app's own bundle loads inside a Pin window; a web link opens
//! in the system browser instead, and anything else (file:, pin:, data:, javascript:, ...) goes nowhere.
use tauri::Url;

const MAX_LINK: usize = 4096;

#[derive(Debug, PartialEq)]
pub enum Decision {
    Stay,
    OpenInBrowser,
    Refuse,
}

/// `dev` is the development server, honoured only by debug builds (see `webviews::dev_origin`).
pub fn decide(url: &Url, dev: Option<&Url>) -> Decision {
    if is_app(url, dev) {
        Decision::Stay
    } else if is_web_link(url) {
        Decision::OpenInBrowser
    } else {
        Decision::Refuse
    }
}

/// The bundle origin is `tauri://localhost` on macOS and `http(s)://tauri.localhost` on Windows.
fn is_app(url: &Url, dev: Option<&Url>) -> bool {
    if !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    match url.scheme() {
        "tauri" => url.host_str() == Some("localhost") && url.port().is_none(),
        "http" | "https" => {
            (url.host_str() == Some("tauri.localhost") && url.port().is_none())
                || dev.is_some_and(|dev| same_origin(url, dev))
        }
        // An empty frame, or a download link the app built from its own data.
        "about" => matches!(url.path(), "blank" | "srcdoc"),
        "blob" => Url::parse(url.path())
            .is_ok_and(|inner| inner.scheme() != "blob" && is_app(&inner, dev)),
        _ => false,
    }
}

fn is_web_link(url: &Url) -> bool {
    let plain = url.username().is_empty() && url.password().is_none();
    let web = matches!(url.scheme(), "http" | "https") && url.host_str().is_some();
    plain && (web || url.scheme() == "mailto") && url.as_str().len() <= MAX_LINK
}

fn same_origin(a: &Url, b: &Url) -> bool {
    a.scheme() == b.scheme()
        && a.host_str() == b.host_str()
        && a.port_or_known_default() == b.port_or_known_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(url: &str, dev: Option<&str>) -> Decision {
        let dev = dev.map(|d| Url::parse(d).unwrap());
        decide(&Url::parse(url).unwrap(), dev.as_ref())
    }

    #[test]
    fn the_bundle_stays_in_the_window() {
        for url in [
            "tauri://localhost/index.html?view=quick",
            "tauri://localhost/#review",
            "http://tauri.localhost/index.html",
            "https://tauri.localhost/index.html?view=settings",
            "about:blank",
            "blob:tauri://localhost/0b1f-22",
        ] {
            assert_eq!(at(url, None), Decision::Stay, "{url}");
        }
    }
    #[test]
    fn web_links_open_in_the_browser() {
        for url in [
            "https://example.org/guidance",
            "http://example.org/",
            "https://pin.example/api/v1/records/1",
            "mailto:qa@example.org",
            "https://tauri.localhost.evil.test/",
            "http://tauri.localhost:8080/",
            "http://localhost:5173/",
        ] {
            assert_eq!(at(url, None), Decision::OpenInBrowser, "{url}");
        }
    }
    #[test]
    fn everything_else_goes_nowhere() {
        for url in [
            "file:///etc/passwd",
            "pin://auth/callback?code=x",
            "data:text/html,<p>x</p>",
            "javascript:alert(1)",
            "tauri://evil/index.html",
            "tauri://localhost:1/index.html",
            "tauri://user@localhost/index.html",
            "https://user:pw@example.org/",
            "blob:https://example.org/0b1f",
            "blob:blob:tauri://localhost/x",
            "about:config",
        ] {
            assert_eq!(at(url, None), Decision::Refuse, "{url}");
        }
        let long = format!("https://example.org/{}", "a".repeat(MAX_LINK));
        assert_eq!(at(&long, None), Decision::Refuse);
    }
    #[test]
    fn the_dev_server_counts_only_when_given() {
        let dev = Some("http://localhost:5173");
        assert_eq!(at("http://localhost:5173/?view=quick", dev), Decision::Stay);
        assert_eq!(at("http://localhost:3000/", dev), Decision::OpenInBrowser);
        assert_eq!(at("https://localhost:5173/", dev), Decision::OpenInBrowser);
        assert_eq!(at("http://localhost:5173/", None), Decision::OpenInBrowser);
    }
}

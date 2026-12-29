//! Which Pin servers this app accepts, and the one canonical spelling of them (`<origin>/api/v1`).
//! Used for the user's choice, the managed value and every renderer-supplied base URL.
use crate::model::Result;

const API_PATH: &str = "/api/v1";

/// Accepts an origin, with or without `/api/v1`: HTTPS, or HTTP on loopback only (local development);
/// no credentials, query or fragment. Returns `<origin>/api/v1` in lower-case host form.
pub fn normalise(input: &str) -> Result<String> {
    let url = reqwest::Url::parse(input.trim()).map_err(|_| "Enter a valid server address")?;
    let path = url.path().trim_end_matches('/');
    let acceptable = (url.scheme() == "https" || (url.scheme() == "http" && is_loopback(&url)))
        && url.host_str().is_some()
        && url.username().is_empty()
        && url.password().is_none()
        && url.query().is_none()
        && url.fragment().is_none()
        && (path.is_empty() || path == API_PATH);
    if !acceptable {
        return Err(
            "Use an https:// address with no path, credentials or query. Plain http works only for localhost."
                .into(),
        );
    }
    Ok(format!("{}{API_PATH}", url.origin().ascii_serialization()))
}

fn is_loopback(url: &reqwest::Url) -> bool {
    matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"))
}

/// `https://pin.example/api/v1` -> `https://pin.example`.
pub fn origin(api_base: &str) -> &str {
    api_base.strip_suffix(API_PATH).unwrap_or(api_base)
}

/// A renderer may only name the server that is configured; anything else is an error naming the configured one.
pub fn matches(configured: Option<&str>, supplied: &str) -> Result<String> {
    let configured = configured.ok_or("Choose a Pin server first")?;
    let supplied = normalise(supplied)?;
    if supplied != configured {
        return Err(format!(
            "This app is set up for {} and cannot connect to {}",
            origin(configured),
            origin(&supplied)
        ));
    }
    Ok(supplied)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalises_to_origin_plus_api_path() {
        for (input, expected) in [
            ("https://pin.example", "https://pin.example/api/v1"),
            (" https://PIN.example/ ", "https://pin.example/api/v1"),
            ("https://pin.example/api/v1/", "https://pin.example/api/v1"),
            ("https://pin.example:443", "https://pin.example/api/v1"),
            (
                "https://pin.example:8443",
                "https://pin.example:8443/api/v1",
            ),
            ("http://localhost:3000", "http://localhost:3000/api/v1"),
            (
                "http://127.0.0.1:3000/api/v1",
                "http://127.0.0.1:3000/api/v1",
            ),
            ("http://[::1]:3000", "http://[::1]:3000/api/v1"),
        ] {
            assert_eq!(normalise(input).unwrap(), expected, "{input}");
        }
    }
    #[test]
    fn refuses_anything_else() {
        for bad in [
            "",
            "pin.example",
            "not a url",
            "http://pin.example",
            "http://localhost.evil.test",
            "http://192.168.1.5:3000",
            "ftp://pin.example",
            "https://user:pw@pin.example",
            "https://pin.example?x=1",
            "https://pin.example#f",
            "https://pin.example/other",
            "https://pin.example/x/api/v1",
            "https://pin.example/api/v1/extra",
        ] {
            assert!(normalise(bad).is_err(), "{bad}");
        }
    }
    #[test]
    fn origin_drops_the_api_path() {
        assert_eq!(origin("https://pin.example/api/v1"), "https://pin.example");
    }
    #[test]
    fn a_renderer_may_only_name_the_configured_server() {
        let configured = Some("https://pin.example/api/v1");
        assert_eq!(
            matches(configured, "https://PIN.example/api/v1/").unwrap(),
            "https://pin.example/api/v1"
        );
        for other in [
            "https://other.example/api/v1",
            "https://pin.example:8443/api/v1",
            "https://pin.example.evil.test/api/v1",
            "http://localhost:3000/api/v1",
        ] {
            assert!(matches(configured, other).is_err(), "{other}");
        }
        assert_eq!(
            matches(None, "https://pin.example/api/v1").unwrap_err(),
            "Choose a Pin server first"
        );
        assert!(matches(configured, "https://u:p@pin.example/api/v1").is_err());
    }
}

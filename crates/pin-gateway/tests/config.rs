//! Configuration challenge tests (FR-37): startup refuses what it cannot enforce, and never shows a credential.

use pin_gateway::config::load;
use pin_gateway::proxy::Gateway;
use std::path::{Path, PathBuf};

/// Public key of the shared test vector, PEM SPKI.
const VECTOR_PEM: &str = "-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAziYPK5H1ecuKA5683TjVEva2ZxmCstIdLum4pBEuTWI=
-----END PUBLIC KEY-----
";

fn dir(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("pin-gateway-{name}-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("key.pub"), VECTOR_PEM).unwrap();
    std::fs::write(dir.join("secret"), "sk-synthetic-provider-credential\n").unwrap();
    dir
}

fn config(dir: &Path, upstreams: &str, extra: &str) -> PathBuf {
    let path = dir.join("gateway.json");
    let key = dir.join("key.pub");
    let text =
        format!(r#"{{"listen":"127.0.0.1:0","ticketKeys":["{}"],"upstreams":[{upstreams}]{extra}}}"#, key.display());
    std::fs::write(&path, text).unwrap();
    path
}

/// @req FR-37 INV-08
#[test]
fn a_valid_configuration_loads_with_the_vector_key_and_never_describes_the_secret() {
    let dir = dir("valid");
    let secret = dir.join("secret");
    let upstream = format!(
        r#"{{"host":"Relay.Internal:14000","origin":"http://relay.internal:14000","credentialFile":"{}"}}"#,
        secret.display()
    );
    let loaded = load(&config(&dir, &upstream, "")).unwrap();
    assert!(loaded.ticket_keys.contains_key("f2cc90c689284216"));
    let gateway = Gateway::new(loaded).unwrap();
    let described = gateway.describe().join(" ");
    assert!(described.contains("relay.internal:14000 -> http://relay.internal:14000 credential=true"), "{described}");
    assert!(!described.contains("sk-synthetic"));
}

/// @req FR-37 INV-12
#[test]
fn origins_with_paths_credentials_or_unknown_schemes_and_https_without_trust_anchors_are_refused() {
    let dir = dir("invalid");
    for origin in ["http://host/v1", "http://user@host", "ftp://host", "https://host?x=1"] {
        let upstream = format!(r#"{{"host":"host","origin":"{origin}"}}"#);
        assert!(load(&config(&dir, &upstream, "")).is_err(), "{origin}");
    }
    let https = r#"{"host":"api.example","origin":"https://api.example"}"#;
    let loaded = load(&config(&dir, https, "")).unwrap();
    assert!(Gateway::new(loaded).err().unwrap().contains("no caFile"));
    let twice = r#"{"host":"a","origin":"http://a"},{"host":"A","origin":"http://a"}"#;
    assert!(load(&config(&dir, twice, "")).err().unwrap().contains("twice"));
    assert!(load(&config(&dir, https, r#","followRedirects":true"#)).is_err());
}

/// @req FR-37 INV-12
#[test]
fn reach_defaults_to_public_and_a_private_upstream_must_list_its_networks() {
    let dir = dir("reach");
    let describe =
        |upstream: &str| Gateway::new(load(&config(&dir, upstream, "")).unwrap()).unwrap().describe().join(" ");
    assert!(describe(r#"{"host":"a","origin":"http://a"}"#).ends_with("reach=public"));
    let relay = r#"{"host":"relay:14000","origin":"http://relay:14000","reach":"private","allowedNetworks":["10.213.240.1/32","fd00::/8"]}"#;
    assert!(describe(relay).ends_with("reach=private[10.213.240.1/32,fd00::/8]"));
    for (upstream, problem) in [
        (r#"{"host":"a","origin":"http://a","reach":"private"}"#, "needs allowedNetworks"),
        (r#"{"host":"a","origin":"http://a","reach":"private","allowedNetworks":[]}"#, "needs allowedNetworks"),
        (r#"{"host":"a","origin":"http://a","allowedNetworks":["10.0.0.0/8"]}"#, "needs reach"),
        (r#"{"host":"a","origin":"http://a","reach":"internal"}"#, "must be"),
        (r#"{"host":"a","origin":"http://a","reach":"private","allowedNetworks":["10.0.0.1/8"]}"#, "host bits"),
    ] {
        let error = load(&config(&dir, upstream, "")).err().unwrap();
        assert!(error.contains(problem), "{upstream}: {error}");
    }
}

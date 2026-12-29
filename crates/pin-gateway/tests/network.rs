//! Upstream addresses (FR-37, INV-12): the gateway decides on the addresses an upstream name resolves to, on every
//! connection, and connects only to addresses it checked.

mod support;

use pin_gateway::network::{Class, Network, Reach};
use pin_gateway::ticket::Ticket;
use pin_gateway::upstream::Resolver;
use std::collections::HashMap;
use std::net::IpAddr;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use support::*;

fn ip(text: &str) -> IpAddr {
    text.parse().unwrap()
}

fn target(ticket: &Ticket) -> String {
    format!("/{}{}", ticket.host, ticket.path)
}

/// A resolver with fixed answers; names it does not know resolve to nothing.
fn answers(table: &[(&str, &str)]) -> Resolver {
    let table: HashMap<String, Vec<IpAddr>> = table.iter().map(|(name, a)| (name.to_string(), vec![ip(a)])).collect();
    Resolver::Stub(Arc::new(move |name| table.get(name).cloned().unwrap_or_default()))
}

/// Sends one ticketed request for `host`; returns the gateway's whole reply. A request the gateway wrongly forwards
/// would wait on the fake upstream's held-back stream, so the wait is bounded.
async fn send(port: u16, signer: &Signer, host: &str) -> String {
    let ticket = signer.ticket(host);
    let (target, token, body) = (target(&ticket), signer.sign(&ticket), body(10));
    let headers = [("pin-admission-ticket", token.as_str())];
    let reply = exchange(port, &target, &headers, &body);
    tokio::time::timeout(std::time::Duration::from_secs(5), reply).await.unwrap_or_else(|_| "no reply".into())
}

/// Sends one ticketed request for `host` that the fake upstream answers with a stream; returns the reply head.
async fn send_streamed(port: u16, signer: &Signer, host: &str, upstream: &FakeUpstream) -> String {
    let ticket = signer.ticket(host);
    let mut stream = post(port, &target(&ticket), &[("pin-admission-ticket", &signer.sign(&ticket))], &body(10)).await;
    let head = read_until(&mut stream, "data: first").await;
    upstream.release.notify_one();
    head
}

/// @req FR-37 INV-12
#[test]
fn addresses_are_classified_like_the_server_on_the_shared_vector() {
    let vector: serde_json::Value =
        serde_json::from_str(include_str!("../../../docs/architecture/network-classes-vector.json")).unwrap();
    let cases = vector["reach"].as_object().unwrap();
    assert_eq!(cases.keys().collect::<Vec<_>>(), ["loopback", "non-public", "public"]);
    for (reach, addresses) in cases {
        for address in addresses.as_array().unwrap() {
            let address = address.as_str().unwrap();
            assert_eq!(Class::of(ip(address)).reach(), reach, "{address}");
        }
    }
}

/// @req FR-37 INV-12
#[test]
fn the_classifier_names_metadata_cgnat_unique_local_link_local_mapped_and_nat64_addresses() {
    let cases = [
        ("::ffff:127.0.0.1", Class::Loopback),
        ("169.254.169.254", Class::LinkLocal),
        ("::ffff:169.254.169.254", Class::LinkLocal),
        ("100.64.0.0", Class::Private),
        ("100.127.255.255", Class::Private),
        ("fc00::", Class::Private),
        ("fdff:ffff::1", Class::Private),
        ("fe80::1", Class::LinkLocal),
        ("0.0.0.0", Class::Unspecified),
        ("::", Class::Unspecified),
        ("64:ff9b::a00:1", Class::Reserved), // NAT64 form of 10.0.0.1
        ("ff02::1", Class::Multicast),
        ("100.128.0.0", Class::Public),
        ("::ffff:8.8.8.8", Class::Public),
    ];
    for (address, class) in cases {
        assert_eq!(Class::of(ip(address)), class, "{address}");
    }
}

/// @req FR-37 INV-12
#[test]
fn public_and_private_reach_decide_on_the_address_and_never_allow_link_local() {
    assert_eq!(Reach::Public.refusal(ip("8.8.8.8")), None);
    for address in ["127.0.0.1", "::ffff:127.0.0.1", "169.254.169.254", "10.213.240.1", "fd00::1", "64:ff9b::a00:1"] {
        assert!(Reach::Public.refusal(ip(address)).is_some(), "{address}");
    }
    let relay = Reach::Private(vec![Network::parse("10.213.240.1/32").unwrap()]);
    assert_eq!(relay.refusal(ip("10.213.240.1")), None);
    assert_eq!(relay.refusal(ip("::ffff:10.213.240.1")), None);
    for address in ["10.213.240.2", "127.0.0.1", "8.8.8.8"] {
        assert!(relay.refusal(ip(address)).unwrap().contains("outside allowedNetworks"), "{address}");
    }
    // Listing a link-local or catch-all network does not open the metadata address.
    let careless = Reach::Private(["169.254.0.0/16", "0.0.0.0/0"].map(|n| Network::parse(n).unwrap()).to_vec());
    for address in ["169.254.169.254", "0.0.0.0", "224.0.0.1"] {
        assert!(careless.refusal(ip(address)).unwrap().contains("never allowed"), "{address}");
    }
    assert_eq!(careless.refusal(ip("127.0.0.1")), None);
}

/// @req FR-37 INV-12
#[test]
fn allowed_networks_are_parsed_strictly() {
    assert_eq!(Network::parse("10.213.240.1").unwrap().to_string(), "10.213.240.1/32");
    assert_eq!(Network::parse("fc00::/7").unwrap().to_string(), "fc00::/7");
    assert!(Network::parse("10.0.0.0/8").unwrap().contains(ip("10.255.0.1")));
    assert!(!Network::parse("10.0.0.0/8").unwrap().contains(ip("11.0.0.1")));
    for text in ["10.213.240.1/24", "10.0.0.0/33", "10.0.0.0/x", "::ffff:10.0.0.1/128", "relay.internal/32", ""] {
        assert!(Network::parse(text).is_err(), "{text}");
    }
}

/// @req FR-37 INV-12
#[tokio::test]
async fn a_public_upstream_that_resolves_to_a_private_address_is_refused_before_connecting() {
    let signer = Signer::new([31; 32]);
    let upstream = FakeUpstream::start(Script::Stream).await;
    let upstreams = HashMap::from([
        ("api.test".to_string(), plain("api.test", upstream.port, Reach::Public)),
        ("split.test".to_string(), plain("split.test", upstream.port, Reach::Public)),
    ]);
    // The provider's name now answers with loopback (where the fake listens) or with a mix of public and private.
    let resolver = Resolver::Stub(Arc::new(|name: &str| match name {
        "api.test" => vec![ip("127.0.0.1")],
        _ => vec![ip("93.184.216.34"), ip("::ffff:169.254.169.254")],
    }));
    let port = gateway_resolving(&signer, upstreams, resolver).await;
    for host in ["api.test", "split.test"] {
        let reply = send(port, &signer, host).await;
        assert!(reply.starts_with("HTTP/1.1 502"), "{reply}");
        assert!(reply.contains("upstream-address-refused"), "{reply}");
    }
    assert_eq!(upstream.count(), 0);
}

/// @req FR-37 INV-12
#[tokio::test]
async fn a_name_rebound_between_two_connections_is_refused_on_the_second() {
    let signer = Signer::new([32; 32]);
    let upstream = FakeUpstream::start(Script::Stream).await;
    let upstreams =
        HashMap::from([("relay.test".to_string(), plain("relay.test", upstream.port, private(&["127.0.0.1/32"])))]);
    let calls = Arc::new(AtomicUsize::new(0));
    let counter = calls.clone();
    // First answer inside the allow-list, then the name is rebound to an internal address outside it.
    let resolver = Resolver::Stub(Arc::new(move |_: &str| match counter.fetch_add(1, Ordering::SeqCst) {
        0 => vec![ip("127.0.0.1")],
        _ => vec![ip("10.0.0.9")],
    }));
    let port = gateway_resolving(&signer, upstreams, resolver).await;
    // `relay.test` exists only in the stub, so this request reached the fake through the address that was checked.
    let first = send_streamed(port, &signer, "relay.test", &upstream).await;
    assert!(first.starts_with("HTTP/1.1 200"), "{first}");
    let second = send(port, &signer, "relay.test").await;
    assert!(second.contains("upstream-address-refused"), "{second}");
    assert_eq!(calls.load(Ordering::SeqCst), 2, "resolved once per connection");
    assert_eq!(upstream.count(), 1);
}

/// @req FR-37 INV-12
#[tokio::test]
async fn the_relay_is_reached_only_inside_its_allowed_networks() {
    let signer = Signer::new([33; 32]);
    let upstream = FakeUpstream::start(Script::Stream).await;
    let entry = |name: &str, networks: &[&str]| (name.to_string(), plain(name, upstream.port, private(networks)));
    let upstreams = HashMap::from([
        entry("relay.test", &["127.0.0.1/32"]),
        // The gateway's own loopback is not reachable unless listed.
        entry("elsewhere.test", &["10.213.240.1/32"]),
        // Listing the link-local range does not open the cloud metadata address.
        entry("metadata.test", &["169.254.0.0/16"]),
    ]);
    let resolver =
        answers(&[("relay.test", "127.0.0.1"), ("elsewhere.test", "127.0.0.1"), ("metadata.test", "169.254.169.254")]);
    let port = gateway_resolving(&signer, upstreams, resolver).await;
    let reached = send_streamed(port, &signer, "relay.test", &upstream).await;
    assert!(reached.starts_with("HTTP/1.1 200"), "{reached}");
    for host in ["elsewhere.test", "metadata.test"] {
        let reply = send(port, &signer, host).await;
        assert!(reply.contains("upstream-address-refused"), "{host}: {reply}");
    }
    assert_eq!(upstream.count(), 1);
}

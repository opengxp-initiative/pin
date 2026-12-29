//! Test harness: a ticket signer, a gateway on a loopback port, a scripted raw-TCP upstream and a raw client.
#![allow(dead_code)]

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use pin_gateway::config::{key_id, Config, Upstream};
use pin_gateway::network::{Network, Reach};
use pin_gateway::proxy::Gateway;
use pin_gateway::ticket::{canonical, Ticket};
use pin_gateway::upstream::Resolver;
use ring::signature::{Ed25519KeyPair, KeyPair};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::Notify;

pub const SECRET: &str = "sk-synthetic-provider-credential";
const SPKI_PREFIX: [u8; 12] = [0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00];

pub struct Signer {
    pair: Ed25519KeyPair,
    pub kid: String,
}

impl Signer {
    pub fn new(seed: [u8; 32]) -> Signer {
        let pair = Ed25519KeyPair::from_seed_unchecked(&seed).expect("seed");
        let kid = key_id(&spki(pair.public_key().as_ref()));
        Signer { pair, kid }
    }

    pub fn public_key(&self) -> Vec<u8> {
        self.pair.public_key().as_ref().to_vec()
    }

    pub fn sign(&self, ticket: &Ticket) -> String {
        let payload = canonical(ticket);
        let signature = self.pair.sign(payload.as_bytes());
        format!("pin-at1.{}.{}", URL_SAFE_NO_PAD.encode(payload), URL_SAFE_NO_PAD.encode(signature.as_ref()))
    }

    /// A fresh, valid ticket for `host` with a 30 s validity and a random-enough nonce.
    pub fn ticket(&self, host: &str) -> Ticket {
        let iat = now();
        Ticket {
            v: 1,
            kid: self.kid.clone(),
            run: "run-1".into(),
            attempt: format!("att-{}", unique()),
            turn: 1,
            reservation: Some("att-1".into()),
            route: "synthetic".into(),
            revision: "model-rev:synthetic:v1".into(),
            provider: "openai-compatible".into(),
            model: "synthetic-model".into(),
            host: host.into(),
            method: "POST".into(),
            path: "/v1/chat/completions".into(),
            max_tokens: 512,
            max_body_bytes: 4096,
            iat,
            exp: iat + 30,
            nonce: format!("nonce{}", unique()),
        }
    }
}

pub fn spki(raw: &[u8]) -> Vec<u8> {
    [SPKI_PREFIX.as_slice(), raw].concat()
}

pub fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_secs()
}

fn unique() -> u64 {
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
    NEXT.fetch_add(1, std::sync::atomic::Ordering::SeqCst)
}

pub fn body(max_tokens: u64) -> String {
    format!(
        r#"{{"model":"synthetic-model","max_tokens":{max_tokens},"stream":true,"messages":[{{"role":"user","content":"hi"}}]}}"#
    )
}

/// What the upstream answers: a two-part event stream (the second part waits for `release`), or a redirect.
#[derive(Clone)]
pub enum Script {
    Stream,
    Redirect(String),
}

pub struct FakeUpstream {
    pub port: u16,
    pub requests: Arc<Mutex<Vec<String>>>,
    pub release: Arc<Notify>,
}

impl FakeUpstream {
    pub async fn start(script: Script) -> FakeUpstream {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let requests = Arc::new(Mutex::new(Vec::new()));
        let release = Arc::new(Notify::new());
        let (seen, gate) = (requests.clone(), release.clone());
        tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                let raw = read_request(&mut stream).await;
                seen.lock().unwrap().push(raw);
                answer(&mut stream, &script, &gate).await;
            }
        });
        FakeUpstream { port, requests, release }
    }

    pub fn host(&self) -> String {
        format!("127.0.0.1:{}", self.port)
    }

    pub fn count(&self) -> usize {
        self.requests.lock().unwrap().len()
    }
}

async fn answer(stream: &mut TcpStream, script: &Script, release: &Notify) {
    match script {
        Script::Redirect(location) => {
            let head =
                format!("HTTP/1.1 302 Found\r\nlocation: {location}\r\ncontent-length: 0\r\nconnection: close\r\n\r\n");
            let _ = stream.write_all(head.as_bytes()).await;
        }
        Script::Stream => {
            let head = "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\nx-tap-configured-item-id: sha256:1111111111111111111111111111111111111111111111111111111111111111\r\ntransfer-encoding: chunked\r\nconnection: close\r\n\r\n";
            let _ = stream.write_all(head.as_bytes()).await;
            let _ = stream.write_all(&chunk("data: first\n\n")).await;
            let _ = stream.flush().await;
            release.notified().await;
            let _ = stream.write_all(&chunk("data: second\n\ndata: [DONE]\n\n")).await;
            let _ = stream.write_all(b"0\r\n\r\n").await;
        }
    }
}

fn chunk(text: &str) -> Vec<u8> {
    format!("{:x}\r\n{text}\r\n", text.len()).into_bytes()
}

/// Reads one request: headers, then `content-length` bytes of body.
async fn read_request(stream: &mut TcpStream) -> String {
    let mut data = Vec::new();
    let mut buf = [0u8; 4096];
    loop {
        let n = stream.read(&mut buf).await.unwrap_or(0);
        if n == 0 {
            break;
        }
        data.extend_from_slice(&buf[..n]);
        let text = String::from_utf8_lossy(&data).to_string();
        if let Some(end) = text.find("\r\n\r\n") {
            let length = text[..end]
                .lines()
                .find_map(|l| {
                    l.to_ascii_lowercase().strip_prefix("content-length:").map(|v| v.trim().parse::<usize>().unwrap())
                })
                .unwrap_or(0);
            if data.len() >= end + 4 + length {
                break;
            }
        }
    }
    String::from_utf8_lossy(&data).to_string()
}

/// A gateway on a loopback port that trusts `signer` and knows `upstreams` (host -> (credential, reservation)).
/// Its replay memory counts as started long ago, so tickets signed "now" are accepted.
pub async fn gateway(signer: &Signer, upstreams: Vec<(String, Option<&str>, bool)>, now: Option<fn() -> u64>) -> u16 {
    gateway_started(signer, upstreams, now, 0).await
}

/// As `gateway`, with the process start (Unix seconds) that bounds which tickets it accepts.
pub async fn gateway_started(
    signer: &Signer,
    upstreams: Vec<(String, Option<&str>, bool)>,
    now: Option<fn() -> u64>,
    started_at: u64,
) -> u16 {
    let mut map = HashMap::new();
    for (host, credential, require_reservation) in upstreams {
        let (name, port) = host.rsplit_once(':').unwrap();
        // The fake upstreams listen on loopback, which only a private upstream that lists it may reach.
        let mut upstream = plain(name, port.parse().unwrap(), private(&["127.0.0.1/32"]));
        upstream.authority = host.clone();
        upstream.credential = credential.map(String::from);
        upstream.require_reservation = require_reservation;
        map.insert(host, upstream);
    }
    spawn(signer, map, now, started_at, Resolver::System).await
}

/// A gateway whose upstreams (by ticket host) are resolved by `resolver` instead of the system.
pub async fn gateway_resolving(signer: &Signer, upstreams: HashMap<String, Upstream>, resolver: Resolver) -> u16 {
    spawn(signer, upstreams, None, 0, resolver).await
}

/// A plain-HTTP upstream without credential, named `name` and reached on `port`.
pub fn plain(name: &str, port: u16, reach: Reach) -> Upstream {
    Upstream {
        tls: false,
        authority: name.into(),
        server_name: name.into(),
        port,
        credential: None,
        require_reservation: false,
        reach,
    }
}

pub fn private(networks: &[&str]) -> Reach {
    Reach::Private(networks.iter().map(|n| Network::parse(n).unwrap()).collect())
}

async fn spawn(
    signer: &Signer,
    upstreams: HashMap<String, Upstream>,
    now: Option<fn() -> u64>,
    started_at: u64,
    resolver: Resolver,
) -> u16 {
    let config = Config {
        listen: "127.0.0.1:0".into(),
        ticket_keys: HashMap::from([(signer.kid.clone(), signer.public_key())]),
        upstreams,
        ca_file: None,
        nonce_capacity: 1000,
        connect_timeout_ms: 2000,
        response_timeout_ms: 5000,
    };
    let mut gateway = Gateway::started_at(config, started_at).unwrap().with_resolver(resolver);
    if let Some(now) = now {
        gateway.now = now;
    }
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(pin_gateway::serve(listener, Arc::new(gateway)));
    port
}

/// A raw HTTP/1.1 POST to the gateway; returns the connection after the request is written.
pub async fn post(port: u16, target: &str, headers: &[(&str, &str)], body: &str) -> TcpStream {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    let mut head = format!("POST {target} HTTP/1.1\r\nhost: gateway\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n", body.len());
    for (name, value) in headers {
        head.push_str(&format!("{name}: {value}\r\n"));
    }
    head.push_str("\r\n");
    stream.write_all(head.as_bytes()).await.unwrap();
    stream.write_all(body.as_bytes()).await.unwrap();
    stream
}

/// Reads until `needle` appears or the connection closes.
pub async fn read_until(stream: &mut TcpStream, needle: &str) -> String {
    let mut data = Vec::new();
    let mut buf = [0u8; 4096];
    loop {
        if String::from_utf8_lossy(&data).contains(needle) {
            break;
        }
        let n = stream.read(&mut buf).await.unwrap_or(0);
        if n == 0 {
            break;
        }
        data.extend_from_slice(&buf[..n]);
    }
    String::from_utf8_lossy(&data).to_string()
}

pub async fn exchange(port: u16, target: &str, headers: &[(&str, &str)], body: &str) -> String {
    let mut stream = post(port, target, headers, body).await;
    read_until(&mut stream, "\u{0}never").await
}

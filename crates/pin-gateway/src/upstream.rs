//! One request to one configured upstream over a fresh connection: TLS (rustls with the ring provider) or plain
//! HTTP for a private relay. No pooling, no retries, and hyper never follows redirects (its client connection has no
//! redirect logic at all; the proxy turns any 3xx into `redirect-refused`).
//!
//! Every connection resolves the upstream name anew, refuses unless every address fits the upstream's `reach`, and
//! connects only to those checked addresses, so no later DNS answer can change where it goes. TLS still verifies the
//! certificate against the configured host name.

use crate::config::Upstream;
use bytes::Bytes;
use http_body_util::Full;
use hyper::body::Incoming;
use hyper::client::conn::http1;
use hyper::{Request, Response};
use hyper_util::rt::TokioIo;
use rustls::RootCertStore;
use rustls_pki_types::pem::PemObject;
use rustls_pki_types::{CertificateDer, ServerName};
use std::net::{IpAddr, SocketAddr};
use std::sync::Arc;
use std::time::Duration;
use tokio::net::TcpStream;
use tokio::time::timeout;
use tokio_rustls::TlsConnector;

pub struct Connector {
    tls: Option<TlsConnector>,
    connect_timeout: Duration,
    response_timeout: Duration,
    pub resolver: Resolver,
}

/// Why a request did not reach the upstream.
#[derive(Debug, PartialEq, Eq)]
pub enum Failure {
    /// A resolved address lies outside the upstream's reach; nothing was connected.
    AddressRefused(String),
    Unavailable(String),
}

impl From<String> for Failure {
    fn from(message: String) -> Failure {
        Failure::Unavailable(message)
    }
}

impl From<&str> for Failure {
    fn from(message: &str) -> Failure {
        Failure::Unavailable(message.into())
    }
}

/// A fixed name-to-addresses function standing in for DNS.
pub type StubAnswer = Arc<dyn Fn(&str) -> Vec<IpAddr> + Send + Sync>;

/// Name resolution for each connection: the system resolver (getaddrinfo: `/etc/hosts`, then DNS), or a fixed
/// function in tests.
#[derive(Clone, Default)]
pub enum Resolver {
    #[default]
    System,
    Stub(StubAnswer),
}

impl Resolver {
    pub async fn resolve(&self, name: &str, port: u16) -> Result<Vec<SocketAddr>, Failure> {
        match self {
            Resolver::System => match tokio::net::lookup_host((name, port)).await {
                Ok(addresses) => Ok(addresses.collect()),
                Err(e) => Err(Failure::Unavailable(format!("upstream name does not resolve: {e}"))),
            },
            Resolver::Stub(answer) => Ok(answer(name).into_iter().map(|ip| SocketAddr::new(ip, port)).collect()),
        }
    }
}

impl Connector {
    /// Trust anchors come only from the operator's CA file; the image ships none.
    pub fn new(ca_file: Option<&str>, connect_ms: u64, response_ms: u64) -> Result<Connector, String> {
        let tls = match ca_file {
            Some(path) => Some(TlsConnector::from(Arc::new(client_config(path)?))),
            None => None,
        };
        Ok(Connector {
            tls,
            connect_timeout: Duration::from_millis(connect_ms),
            response_timeout: Duration::from_millis(response_ms),
            resolver: Resolver::System,
        })
    }

    pub fn supports(&self, upstream: &Upstream) -> bool {
        !upstream.tls || self.tls.is_some()
    }

    /// Sends the request and returns the response head; the body streams afterwards.
    pub async fn send(
        &self,
        upstream: &Upstream,
        request: Request<Full<Bytes>>,
    ) -> Result<Response<Incoming>, Failure> {
        let addresses = self.checked_addresses(upstream).await?;
        let tcp = timeout(self.connect_timeout, connect_any(&addresses))
            .await
            .map_err(|_| "upstream connect timed out".to_string())??;
        let response = if upstream.tls {
            let connector = self.tls.as_ref().ok_or("no CA file configured for an https upstream")?;
            let name = ServerName::try_from(upstream.server_name.clone()).map_err(|_| "invalid upstream name")?;
            let stream = timeout(self.connect_timeout, connector.connect(name, tcp))
                .await
                .map_err(|_| "upstream TLS handshake timed out".to_string())?
                .map_err(|e| format!("upstream TLS failed: {e}"))?;
            self.exchange(TokioIo::new(stream), request).await?
        } else {
            self.exchange(TokioIo::new(tcp), request).await?
        };
        Ok(response)
    }

    /// Resolves the upstream name now; refuses if any address lies outside the upstream's reach.
    async fn checked_addresses(&self, upstream: &Upstream) -> Result<Vec<SocketAddr>, Failure> {
        let addresses = self.resolver.resolve(&upstream.server_name, upstream.port).await?;
        if addresses.is_empty() {
            return Err("upstream name does not resolve".into());
        }
        match addresses.iter().find_map(|a| upstream.reach.refusal(a.ip())) {
            Some(problem) => Err(Failure::AddressRefused(format!("{} resolves to {problem}", upstream.server_name))),
            None => Ok(addresses),
        }
    }

    async fn exchange<T>(&self, io: TokioIo<T>, request: Request<Full<Bytes>>) -> Result<Response<Incoming>, String>
    where
        T: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send + 'static,
    {
        let (mut sender, connection) =
            http1::handshake(io).await.map_err(|e| format!("upstream handshake failed: {e}"))?;
        tokio::spawn(async move {
            let _ = connection.await;
        });
        timeout(self.response_timeout, sender.send_request(request))
            .await
            .map_err(|_| "upstream response timed out".to_string())?
            .map_err(|e| format!("upstream request failed: {e}"))
    }
}

/// Connects to the first of the checked addresses that answers, in resolver order.
async fn connect_any(addresses: &[SocketAddr]) -> Result<TcpStream, Failure> {
    let mut last = String::new();
    for address in addresses {
        match TcpStream::connect(address).await {
            Ok(tcp) => return Ok(tcp),
            Err(e) => last = format!("upstream connect failed: {e}"),
        }
    }
    Err(Failure::Unavailable(last))
}

fn client_config(path: &str) -> Result<rustls::ClientConfig, String> {
    let certs: Vec<CertificateDer> = CertificateDer::pem_file_iter(path)
        .map_err(|_| format!("cannot read CA file {path}"))?
        .collect::<Result<_, _>>()
        .map_err(|_| format!("invalid certificate in {path}"))?;
    // System bundles may hold a few certificates webpki cannot use; those are skipped, the rest trusted.
    let mut roots = RootCertStore::empty();
    roots.add_parsable_certificates(certs);
    if roots.is_empty() {
        return Err(format!("CA file {path} holds no certificates"));
    }
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let config = rustls::ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|e| format!("TLS configuration failed: {e}"))?
        .with_root_certificates(roots)
        .with_no_client_auth();
    Ok(config)
}

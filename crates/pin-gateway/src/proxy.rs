//! The request path: ticket, destination, body caps, credential injection, forwarding and streaming back.

use crate::binding::{check_body, check_route, Target};
use crate::config::{Config, Upstream};
use crate::ticket::{Refusal, Ticket, Verifier};
use crate::upstream::{Connector, Failure, Resolver};
use bytes::Bytes;
use http_body_util::{BodyExt, Either, Full, Limited};
use hyper::body::Incoming;
use hyper::header::{HeaderMap, HeaderValue, ACCEPT, AUTHORIZATION, CONTENT_LENGTH, CONTENT_TYPE, HOST, USER_AGENT};
use hyper::{Request, Response, StatusCode};
use std::collections::HashMap;
use std::time::{SystemTime, UNIX_EPOCH};

pub const TICKET_HEADER: &str = "pin-admission-ticket";
pub type Reply = Response<Either<Incoming, Full<Bytes>>>;

/// Response headers never passed back: hop-by-hop ones, and `location`, because no redirect is followed or relayed.
const DROPPED: [&str; 10] = [
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-connection",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
    "location",
    "set-cookie",
];

pub struct Gateway {
    verifier: Verifier,
    upstreams: HashMap<String, Upstream>,
    connector: Connector,
    /// Replaceable clock for tests; Unix seconds.
    pub now: fn() -> u64,
}

impl Gateway {
    /// A gateway whose replay memory starts now (see `ticket::Verifier::new`).
    pub fn new(config: Config) -> Result<Gateway, String> {
        Gateway::started_at(config, unix_now())
    }

    /// As `new`, with the start of the replay memory given in Unix seconds (tests that sign tickets "now").
    pub fn started_at(config: Config, started_at: u64) -> Result<Gateway, String> {
        let connector =
            Connector::new(config.ca_file.as_deref(), config.connect_timeout_ms, config.response_timeout_ms)?;
        if let Some(host) = config.upstreams.iter().find(|(_, u)| !connector.supports(u)).map(|(h, _)| h) {
            return Err(format!("upstream {host} uses https but no caFile is configured"));
        }
        Ok(Gateway {
            verifier: Verifier::new(config.ticket_keys, config.nonce_capacity, started_at),
            upstreams: config.upstreams,
            connector,
            now: unix_now,
        })
    }

    /// Replaces name resolution for upstream connections (tests: a stub resolver).
    pub fn with_resolver(mut self, resolver: Resolver) -> Gateway {
        self.connector.resolver = resolver;
        self
    }

    /// The earliest ticket `iat` accepted: tickets issued before this process started may already have been used.
    pub fn first_accepted_iat(&self) -> u64 {
        self.verifier.first_accepted_iat()
    }

    pub fn describe(&self) -> Vec<String> {
        self.upstreams.iter().map(|(host, u)| format!("{host} -> {}", u.describe())).collect()
    }

    pub async fn handle(&self, request: Request<Incoming>) -> Reply {
        if request.method() == hyper::Method::GET && request.uri().path() == "/healthz" {
            return self.health();
        }
        match self.admit(request).await {
            Ok((ticket, upstream, forward)) => self.forward(&ticket, upstream, forward).await,
            Err((refusal, ticket)) => {
                log("refused", ticket.as_ref(), refusal.reason());
                refused(refusal)
            }
        }
    }

    /// Liveness plus the trusted key ids, so the installation check can match them to the app's issuer key.
    fn health(&self) -> Reply {
        let body = serde_json::json!({ "status": "ok", "ticketKeys": self.verifier.key_ids() });
        Response::builder()
            .header(CONTENT_TYPE, "application/json")
            .body(Either::Right(Full::new(Bytes::from(body.to_string()))))
            .unwrap_or_else(|_| Response::new(Either::Right(Full::new(Bytes::new()))))
    }

    /// Every check before anything leaves: the ticket (which burns its nonce), destination, allow-list, body.
    async fn admit(
        &self,
        request: Request<Incoming>,
    ) -> Result<(Ticket, &Upstream, Request<Full<Bytes>>), (Refusal, Option<Ticket>)> {
        let target = request.uri().path_and_query().map(|p| p.as_str()).unwrap_or("/");
        let token = request.headers().get(TICKET_HEADER).and_then(|v| v.to_str().ok());
        let ticket = self.verifier.verify(token, (self.now)()).map_err(|r| (r, None))?;
        let fail = |refusal: Refusal| (refusal, Some(ticket.clone()));
        let target = Target::parse(target).map_err(fail)?;
        check_route(&ticket, request.method().as_str(), &target).map_err(fail)?;
        let upstream = self.upstreams.get(&ticket.host).ok_or_else(|| fail(Refusal::HostNotAllowed))?;
        if upstream.require_reservation && ticket.reservation.is_none() {
            return Err(fail(Refusal::ReservationRequired));
        }
        let accept = request.headers().get(ACCEPT).cloned();
        let body = read_body(request.into_body(), ticket.max_body_bytes).await.map_err(fail)?;
        check_body(&ticket, &body).map_err(fail)?;
        let forward = upstream_request(&ticket, upstream, accept, body).map_err(|_| fail(Refusal::Malformed))?;
        Ok((ticket, upstream, forward))
    }

    async fn forward(&self, ticket: &Ticket, upstream: &Upstream, forward: Request<Full<Bytes>>) -> Reply {
        let response = match self.connector.send(upstream, forward).await {
            Ok(response) => response,
            Err(Failure::AddressRefused(detail)) => {
                log("upstream-address-refused", Some(ticket), &detail);
                let message = "Upstream address refused: the host resolves outside its configured reach; not connected";
                return error(StatusCode::BAD_GATEWAY, "upstream-address-refused", message);
            }
            Err(Failure::Unavailable(message)) => {
                log("upstream-error", Some(ticket), &message);
                return error(StatusCode::BAD_GATEWAY, "upstream-unavailable", "Upstream request failed");
            }
        };
        if response.status().is_redirection() {
            log("redirect-refused", Some(ticket), response.status().as_str());
            return error(StatusCode::BAD_GATEWAY, "redirect-refused", "Upstream redirect refused; not followed");
        }
        log("forwarded", Some(ticket), response.status().as_str());
        let (mut head, body) = response.into_parts();
        strip(&mut head.headers);
        Response::from_parts(head, Either::Left(body))
    }
}

/// A fresh header set: nothing from the app reaches the provider except `accept`; the credential is added here.
fn upstream_request(
    ticket: &Ticket,
    upstream: &Upstream,
    accept: Option<HeaderValue>,
    body: Bytes,
) -> Result<Request<Full<Bytes>>, hyper::http::Error> {
    let mut builder = Request::post(ticket.path.as_str())
        .header(HOST, upstream.authority.as_str())
        .header(CONTENT_TYPE, "application/json")
        .header(CONTENT_LENGTH, body.len())
        .header(USER_AGENT, concat!("pin-gateway/", env!("CARGO_PKG_VERSION")));
    if let Some(accept) = accept {
        builder = builder.header(ACCEPT, accept);
    }
    if let Some(credential) = &upstream.credential {
        let mut value = HeaderValue::from_str(&format!("Bearer {credential}")).map_err(hyper::http::Error::from)?;
        value.set_sensitive(true);
        builder = builder.header(AUTHORIZATION, value);
    }
    builder.body(Full::new(body))
}

async fn read_body(body: Incoming, max: u64) -> Result<Bytes, Refusal> {
    let limit = usize::try_from(max).unwrap_or(usize::MAX);
    match Limited::new(body, limit).collect().await {
        Ok(collected) => Ok(collected.to_bytes()),
        Err(error) if error.downcast_ref::<http_body_util::LengthLimitError>().is_some() => Err(Refusal::BodyTooLarge),
        Err(_) => Err(Refusal::BodyNotJson),
    }
}

fn strip(headers: &mut HeaderMap) {
    for name in DROPPED {
        headers.remove(name);
    }
}

fn refused(refusal: Refusal) -> Reply {
    let status = if refusal == Refusal::BodyTooLarge { StatusCode::PAYLOAD_TOO_LARGE } else { StatusCode::FORBIDDEN };
    error(status, refusal.reason(), &format!("Admission ticket refused: {}", refusal.reason()))
}

/// OpenAI-style error body, so both engines report it like a provider error.
fn error(status: StatusCode, code: &str, message: &str) -> Reply {
    let body = serde_json::json!({ "error": { "message": message, "type": "pin_gateway", "code": code } });
    Response::builder()
        .status(status)
        .header(CONTENT_TYPE, "application/json")
        .body(Either::Right(Full::new(Bytes::from(body.to_string()))))
        .unwrap_or_else(|_| Response::new(Either::Right(Full::new(Bytes::new()))))
}

/// One line per request: identifiers and the verdict only; never the ticket, body or credential.
fn log(event: &str, ticket: Option<&Ticket>, detail: &str) {
    let line = serde_json::json!({
        "event": event,
        "detail": detail,
        "run": ticket.map(|t| t.run.as_str()),
        "attempt": ticket.map(|t| t.attempt.as_str()),
        "route": ticket.map(|t| t.route.as_str()),
        "host": ticket.map(|t| t.host.as_str()),
    });
    eprintln!("{line}");
}

fn unix_now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

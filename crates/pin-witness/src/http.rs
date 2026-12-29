//! The witness API over HTTP/1.1 (TCP or a Unix socket). JSON in, JSON out; no authentication, so the listener
//! belongs on a network only the Pin app can reach (docs/architecture/trail-anchoring.md, "Anchor witness").
//!
//! - `GET /health`                    liveness and the key id
//! - `GET /v1/key`                    `{keyId, publicKey, tsaUrl}`
//! - `POST /v1/head {workspace}`      `{workspace, tenant, head}`: the last head signed for it, or null
//! - `POST /v1/anchors {workspace, tenant, trigger, head, segment}`: 200 with the signed anchor, or 4xx/5xx
//!   `{error, message}`
use std::io::Read;
use std::sync::Arc;
use std::thread;

use serde::Deserialize;
use serde_json::{json, Value};
use tiny_http::{Header, Method, Request, Response, Server};

use crate::witness::{AnchorRequest, Refusal, Witness};

pub struct Api {
    witness: Witness,
    max_body: u64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct HeadQuery {
    workspace: String,
}

impl Api {
    pub fn new(witness: Witness, max_body: u64) -> Arc<Self> {
        Arc::new(Api { witness, max_body })
    }

    pub fn witness(&self) -> &Witness {
        &self.witness
    }

    /// Serves until the process ends, with a few workers; signing itself is serialised inside the witness.
    pub fn serve(self: &Arc<Self>, server: Server, workers: usize) {
        let server = Arc::new(server);
        let handles: Vec<_> = (0..workers.max(1))
            .map(|_| {
                let (api, server) = (Arc::clone(self), Arc::clone(&server));
                thread::spawn(move || {
                    for request in server.incoming_requests() {
                        api.handle(request);
                    }
                })
            })
            .collect();
        for handle in handles {
            let _ = handle.join();
        }
    }

    pub fn handle(&self, mut request: Request) {
        let (status, body) = self.route(&mut request);
        let header = Header::from_bytes("content-type", "application/json").expect("static header");
        let response = Response::from_string(body.to_string()).with_status_code(status).with_header(header);
        let _ = request.respond(response);
    }

    fn route(&self, request: &mut Request) -> (u16, Value) {
        let path = request.url().split('?').next().unwrap_or("").to_string();
        match (request.method(), path.as_str()) {
            (Method::Get, "/health") => (200, json!({"status": "ok", "keyId": self.witness.key_id()})),
            (Method::Get, "/v1/key") => (200, self.key()),
            (Method::Post, "/v1/head") => self.read(request).map_or_else(error, |body| self.head(&body)),
            (Method::Post, "/v1/anchors") => self.read(request).map_or_else(error, |body| self.anchor(&body)),
            (_, "/health" | "/v1/key" | "/v1/head" | "/v1/anchors") => (405, json!({"error": "method-not-allowed"})),
            _ => (404, json!({"error": "not-found"})),
        }
    }

    fn key(&self) -> Value {
        json!({
            "keyId": self.witness.key_id(),
            "publicKey": self.witness.public_key_pem(),
            "tsaUrl": self.witness.tsa_url(),
            "version": env!("CARGO_PKG_VERSION"),
        })
    }

    fn head(&self, body: &[u8]) -> (u16, Value) {
        let Ok(query) = serde_json::from_slice::<HeadQuery>(body) else {
            return error(Refusal::Malformed("expected {\"workspace\": \"…\"}".into()));
        };
        let last = self.witness.last(&query.workspace);
        (
            200,
            json!({"workspace": query.workspace, "tenant": last.as_ref().map(|l| &l.tenant), "head": last.map(|l| l.head)}),
        )
    }

    fn anchor(&self, body: &[u8]) -> (u16, Value) {
        let request = match serde_json::from_slice::<AnchorRequest>(body) {
            Ok(request) => request,
            Err(e) => return error(Refusal::Malformed(format!("not an anchor request: {e}"))),
        };
        let (workspace, proposed) = (request.workspace.clone(), request.head.seq);
        match self.witness.anchor(request) {
            Ok(anchor) => {
                eprintln!("{}", json!({"event": "anchor.signed", "workspace": workspace, "seq": proposed}));
                (200, serde_json::to_value(anchor).expect("an anchor serialises"))
            }
            Err(refusal) => {
                let level = if matches!(refusal.code(), "fork" | "not-extending" | "tenant-mismatch") {
                    "alert"
                } else {
                    "warn"
                };
                eprintln!(
                    "{}",
                    json!({"event": "anchor.refused", "level": level, "workspace": workspace, "seq": proposed, "error": refusal.code(), "message": refusal.message()})
                );
                error(refusal)
            }
        }
    }

    fn read(&self, request: &mut Request) -> Result<Vec<u8>, Refusal> {
        if request.body_length().is_some_and(|n| n as u64 > self.max_body) {
            return Err(Refusal::TooLarge(self.max_body));
        }
        let mut body = Vec::new();
        request
            .as_reader()
            .take(self.max_body + 1)
            .read_to_end(&mut body)
            .map_err(|e| Refusal::Malformed(e.to_string()))?;
        if body.len() as u64 > self.max_body {
            return Err(Refusal::TooLarge(self.max_body));
        }
        Ok(body)
    }
}

fn error(refusal: Refusal) -> (u16, Value) {
    (refusal.status(), json!({"error": refusal.code(), "message": refusal.message()}))
}

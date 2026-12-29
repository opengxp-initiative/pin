//! What a ticket admits: the destination named in the request target, method, path, and the caps in the body.

use crate::ticket::{Refusal, Ticket};
use serde::de::{Deserializer, Error, MapAccess, Visitor};
use serde::Deserialize;
use serde_json::{Map, Value};

/// The app addresses `http://gateway/<host><path>`, so the request itself names its destination and the ticket must
/// agree with it. A query string is never admitted.
pub struct Target {
    pub host: String,
    pub path: String,
}

impl Target {
    pub fn parse(path_and_query: &str) -> Result<Target, Refusal> {
        if path_and_query.contains('?') || path_and_query.contains('#') {
            return Err(Refusal::PathMismatch);
        }
        let rest = path_and_query.strip_prefix('/').ok_or(Refusal::PathMismatch)?;
        let (host, path) = rest.split_once('/').ok_or(Refusal::PathMismatch)?;
        if host.is_empty() {
            return Err(Refusal::HostMismatch);
        }
        Ok(Target { host: host.to_ascii_lowercase(), path: format!("/{path}") })
    }
}

/// Destination, method and path of the request against the ticket.
pub fn check_route(ticket: &Ticket, method: &str, target: &Target) -> Result<(), Refusal> {
    if target.host != ticket.host {
        return Err(Refusal::HostMismatch);
    }
    if !method.eq_ignore_ascii_case(&ticket.method) {
        return Err(Refusal::MethodMismatch);
    }
    if target.path != ticket.path {
        return Err(Refusal::PathMismatch);
    }
    Ok(())
}

/// The body the ticket admits: within the byte bound, the ticket's model, an output cap within `maxTokens`, one choice.
pub fn check_body(ticket: &Ticket, body: &[u8]) -> Result<(), Refusal> {
    if body.len() as u64 > ticket.max_body_bytes {
        return Err(Refusal::BodyTooLarge);
    }
    let Members(object) = serde_json::from_slice(body).map_err(|_| Refusal::BodyNotJson)?;
    if object.get("model").and_then(Value::as_str) != Some(ticket.model.as_str()) {
        return Err(Refusal::ModelMismatch);
    }
    let max_tokens = object.get("max_tokens").ok_or(Refusal::MaxTokensMissing)?;
    within_cap(max_tokens, ticket.max_tokens)?;
    if let Some(other) = object.get("max_completion_tokens") {
        within_cap(other, ticket.max_tokens)?;
    }
    match object.get("n") {
        None => Ok(()),
        Some(n) if n.as_u64() == Some(1) => Ok(()),
        Some(_) => Err(Refusal::SeveralChoices),
    }
}

/// The members of the body object, each name at most once. The body is forwarded as received, and JSON parsers
/// disagree on which of two equal members counts, so a repeated name could show the gateway one cap and the provider
/// another.
struct Members(Map<String, Value>);

impl<'de> Deserialize<'de> for Members {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        deserializer.deserialize_map(MembersVisitor)
    }
}

struct MembersVisitor;

impl<'de> Visitor<'de> for MembersVisitor {
    type Value = Members;

    fn expecting(&self, formatter: &mut std::fmt::Formatter) -> std::fmt::Result {
        formatter.write_str("a JSON object")
    }

    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Members, A::Error> {
        let mut members = Map::new();
        while let Some((name, value)) = map.next_entry::<String, Value>()? {
            if members.insert(name, value).is_some() {
                return Err(A::Error::custom("a member is named twice"));
            }
        }
        Ok(Members(members))
    }
}

fn within_cap(value: &Value, cap: u64) -> Result<(), Refusal> {
    match value.as_u64() {
        Some(n) if (1..=cap).contains(&n) => Ok(()),
        Some(_) => Err(Refusal::MaxTokensExceeded),
        None if value.is_number() => Err(Refusal::MaxTokensExceeded),
        None => Err(Refusal::MaxTokensMissing),
    }
}

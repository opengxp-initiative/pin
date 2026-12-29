//! Resolves an `uncertain` native command by observing the destination. Never writes.
use crate::{
    files,
    model::{Executor, Proposal, Result},
};
use serde::Deserialize;
use serde_json::{json, Value};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Command {
    status: String,
    proposal_id: String,
    device_id: Option<String>,
    digest: String,
    destination: String,
}
#[derive(Debug, PartialEq)]
pub enum Observation {
    Succeeded,
    Failed,
    Changed,
}

/// `before` is the destination digest the reviewed proposal was bound to (None: file did not exist).
pub fn observe(current: Option<&str>, command_digest: &str, before: Option<&str>) -> Observation {
    match current {
        Some(digest) if digest == command_digest => Observation::Succeeded,
        // A reviewed file that vanished was removed by someone else, not by a failed write.
        None if before.is_some() => Observation::Changed,
        None => Observation::Failed,
        Some(digest) if Some(digest) == before => Observation::Failed,
        Some(_) => Observation::Changed,
    }
}

impl Executor {
    pub async fn reconcile(&mut self, command_id: &str) -> Result<Value> {
        crate::model::identifier(command_id)?;
        let session = self.session()?;
        let command: Command = session.get(&format!("/commands/{command_id}")).await?;
        if command.status != "uncertain" {
            return Err(format!(
                "Command is {}; nothing to reconcile",
                command.status
            ));
        }
        if command.device_id.as_deref() != Some(session.device_id.as_str()) {
            return Err("Command belongs to another device".into());
        }
        let proposal: Proposal = session
            .get(&format!("/proposals/{}", command.proposal_id))
            .await?;
        if proposal.digest != command.digest || proposal.destination != command.destination {
            return Err("Command and proposal disagree; manual review needed".into());
        }
        let folder = self.validate_folder(&proposal.grant_id).await?;
        let current = files::destination_digest(&folder.root, &command.destination)?;
        let body = match observe(
            current.as_deref(),
            &command.digest,
            proposal.destination_digest.as_deref(),
        ) {
            Observation::Succeeded => json!({"status":"succeeded","digest":command.digest,"destination":command.destination}),
            Observation::Failed => json!({"status":"failed","error":"Destination does not contain the reviewed content; write not observed"}),
            Observation::Changed => return Err("Destination changed by someone else; manual review needed. The command stays uncertain.".into()),
        };
        let status = body["status"].as_str().unwrap_or("failed").to_string();
        session
            .post::<Value>(&format!("/commands/{command_id}/reconcile"), body)
            .await?;
        self.attempted.insert(command.proposal_id, status.clone());
        Ok(json!({"commandId":command_id,"status":status,"destination":command.destination}))
    }
}

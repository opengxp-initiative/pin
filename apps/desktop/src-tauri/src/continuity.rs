//! Grant continuity: re-selecting a folder renews its grant, and approved drafts follow it.
use crate::{
    files,
    model::{Executor, Folder, Grant, Result},
};
use serde_json::{json, Value};

impl Executor {
    /// Ends the user session in native memory. The paired device stays in the Keychain.
    pub fn end_session(&mut self) {
        *self = Executor::default();
    }

    /// Forgets this Mac for the user: revokes the folders opened now, then drops native state.
    /// Returns the service and user whose retained device the caller must delete.
    pub async fn disconnect(&mut self) -> Option<(String, String)> {
        let identity = self
            .session
            .as_ref()
            .map(|s| (s.base.clone(), s.actor_id.clone()));
        if let Some(session) = &self.session {
            for id in self.grants.keys() {
                let _ = session.revoke(id).await;
            }
        }
        self.end_session();
        identity
    }

    /// Renews a live grant for the same folder identity, otherwise creates a new one.
    pub async fn obtain_grant(&self, label: &str, fingerprint: &str) -> Result<(Grant, bool)> {
        let session = self.session()?;
        let found: Vec<Grant> = session
            .get(&format!(
                "/devices/{}/grants?folder={fingerprint}",
                session.device_id
            ))
            .await
            .unwrap_or_default();
        for old in found {
            let route = format!("/devices/{}/grants/{}/renew", session.device_id, old.id);
            if let Ok(renewed) = session.post::<Grant>(&route, json!({})).await {
                return Ok((renewed, true));
            }
        }
        let route = format!("/devices/{}/grants", session.device_id);
        let created = session
            .post(
                &route,
                json!({"label":label,"folderFingerprint":fingerprint}),
            )
            .await?;
        Ok((created, false))
    }

    /// Public view of this native session: the paired device and the folders opened in it.
    pub fn status(&self) -> Result<Value> {
        let session = self.session()?;
        let folders: Vec<Value> = self.grants.values().map(folder_view).collect();
        Ok(json!({"deviceId":session.device_id,"folders":folders}))
    }

    /// Re-binds an approved, unwritten draft to a folder opened in this session. The server accepts it
    /// only if that grant carries the same folder identity as the grant the draft was approved against.
    pub async fn rebind(&mut self, proposal_id: &str, grant_id: &str) -> Result<Value> {
        crate::model::identifier(proposal_id)?;
        let folder = self
            .grants
            .get(grant_id)
            .ok_or("Open the folder in this session before re-binding")?;
        files::check_root(folder)?;
        let session = self.session()?;
        session.grant(grant_id).await?;
        let route = format!("/proposals/{proposal_id}/rebind");
        match session
            .post::<Value>(&route, json!({"grantId":grant_id}))
            .await
        {
            Ok(_) => {
                // The staged copy still names the old grant; stage again.
                self.staged.remove(proposal_id);
                Ok(json!({"rebound":true,"proposalId":proposal_id,"grantId":grant_id}))
            }
            Err(error) if error.starts_with("Service rejected request (409") => {
                Ok(json!({"rebound":false,"reason":"folder-changed"}))
            }
            Err(error) => Err(error),
        }
    }
}

fn folder_view(folder: &Folder) -> Value {
    let label = folder
        .path
        .file_name()
        .and_then(|v| v.to_str())
        .unwrap_or("Selected folder");
    json!({"grantId":folder.grant.id,"label":label,"expiresAt":folder.grant.expires_at})
}

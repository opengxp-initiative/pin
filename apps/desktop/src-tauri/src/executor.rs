use crate::{
    bookmarks::Bookmarks,
    files, folder,
    model::Session,
    model::{Authorization, Executor, Folder, Held, Proposal, Result, Staged, MAX_BYTES},
};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use std::path::PathBuf;

impl Executor {
    pub async fn connect(&mut self, base: String, token: String) -> Result<Value> {
        let (session, result) = Session::pair(base, token).await?;
        self.grants.clear();
        self.scopes.clear();
        self.staged.clear();
        self.attempted.clear();
        self.session = Some(session);
        Ok(result)
    }
    #[cfg(test)]
    pub async fn register(&mut self, path: PathBuf) -> Result<Value> {
        self.register_with(path, None).await
    }
    /// With `bookmarks`, the selection is also saved as a security-scoped bookmark so a later launch can reach it.
    pub async fn register_with(
        &mut self,
        path: PathBuf,
        bookmarks: Option<&Bookmarks>,
    ) -> Result<Value> {
        if std::fs::symlink_metadata(&path)
            .map_err(|e| e.to_string())?
            .file_type()
            .is_symlink()
        {
            return Err("Select a real folder, not a symlink".into());
        }
        let path = path.canonicalize().map_err(|e| e.to_string())?;
        let root = files::open_root(&path)?;
        let label = path
            .file_name()
            .and_then(|v| v.to_str())
            .unwrap_or("Selected folder")
            .to_string();
        let fingerprint = folder::of_root(&path, &root)?;
        let (grant, renewed) = self.obtain_grant(&label, &fingerprint).await?;
        self.session()?.check_grant(&grant)?;
        let result = json!({"grantId":grant.id,"label":label,"expiresAt":grant.expires_at,"deviceId":grant.device_id,"renewed":renewed});
        if let Some(bookmarks) = bookmarks {
            // Without it the folder still works this session; only reuse after a restart needs a new selection.
            let _ = bookmarks.remember(&fingerprint, &path);
        }
        self.scopes.insert(
            grant.id.clone(),
            Held {
                fingerprint,
                _access: None,
            },
        );
        self.grants
            .insert(grant.id.clone(), Folder { root, path, grant });
        Ok(result)
    }
    pub async fn validate_folder(&self, id: &str) -> Result<&Folder> {
        let folder = self
            .grants
            .get(id)
            .ok_or("Folder was not selected in this native session")?;
        let session = self.session()?;
        let grant = session.grant(id).await?;
        if grant.id != folder.grant.id {
            return Err("Grant identity changed".into());
        }
        files::check_root(folder)?;
        Ok(folder)
    }
    pub async fn upload(&self, run_id: &str, grant_id: &str, relative_path: &str) -> Result<Value> {
        crate::model::identifier(run_id)?;
        files::format(relative_path)?;
        let bytes = files::read(&self.validate_folder(grant_id).await?.root, relative_path)?;
        let session = self.session()?;
        session.post(&format!("/runs/{run_id}/sources"),json!({
            "name":relative_path,"relativePath":relative_path,"digest":files::digest(&bytes),
            "rawBase64":STANDARD.encode(bytes),"extraction":"native-device-upload",
            "deviceId":session.device_id,"grantId":grant_id
        })).await
    }
    pub async fn stage(&mut self, id: &str) -> Result<Value> {
        crate::model::identifier(id)?;
        let proposal: Proposal = self.session()?.get(&format!("/proposals/{id}")).await?;
        let folder = self.proposal_folder(&proposal).await?;
        check_sources(folder, &proposal)?;
        if files::destination_digest(&folder.root, &proposal.destination)?
            != proposal.destination_digest
        {
            return Err("Destination changed since proposal".into());
        }
        let bytes = proposal_bytes(&proposal)?;
        let result = json!({"proposalId":id,"digest":proposal.digest,"destination":proposal.destination,"format":proposal.format});
        self.staged.insert(id.into(), Staged { proposal, bytes });
        Ok(result)
    }
    pub async fn write(&mut self, id: &str) -> Result<Value> {
        crate::model::identifier(id)?;
        if let Some(status) = self.attempted.get(id).filter(|status| !retryable(status)) {
            return Err(format!(
                "Native attempt already recorded ({status}); reconcile before retry"
            ));
        }
        let staged = self
            .staged
            .get(id)
            .ok_or("Stage the exact proposal before writing")?
            .clone();
        self.attempted
            .insert(id.into(), "authorization requested".into());
        let response = self
            .session()?
            .post::<Authorization>(&format!("/proposals/{id}/execute"), json!({}))
            .await;
        let authorization = match response {
            Ok(authorization) => authorization,
            Err(error) if error.starts_with("Service rejected request") => {
                self.attempted.insert(id.into(), "rejected".into());
                return Err(error);
            }
            Err(_) => {
                self.attempted
                    .insert(id.into(), "uncertain authorization admission".into());
                return Err("Uncertain authorization admission: no local write attempted; reconcile the server command before retry".into());
            }
        };
        self.attempted.insert(id.into(), "authorized".into());
        let result = self.execute(&staged, &authorization).await;
        let status = match &result {
            Ok(_) => "succeeded",
            Err(e) if e.starts_with("Uncertain") => "uncertain",
            Err(_) => "failed",
        };
        self.attempted.insert(id.into(), status.into());
        let mut receipt = json!({"status":status,"digest":staged.proposal.digest,"destination":staged.proposal.destination,"deviceId":staged.proposal.device_id,"grantId":staged.proposal.grant_id,"error":result.as_ref().err()});
        if receipt["error"].is_null() {
            receipt.as_object_mut().unwrap().remove("error");
        }
        let response = self
            .session()?
            .post::<Value>(
                &format!("/commands/{}/receipt", authorization.command_id),
                receipt,
            )
            .await;
        if response.is_err() {
            self.attempted.insert(id.into(), "uncertain receipt".into());
            return Err("Uncertain: execution receipt could not be retained; do not retry".into());
        }
        result?;
        Ok(
            json!({"status":status,"commandId":authorization.command_id,"digest":staged.proposal.digest,"destination":staged.proposal.destination}),
        )
    }
    async fn execute(&self, staged: &Staged, authorization: &Authorization) -> Result<()> {
        crate::model::unexpired(&authorization.expires_at)?;
        if serde_json::to_value(&authorization.proposal).map_err(|e| e.to_string())?
            != serde_json::to_value(&staged.proposal).map_err(|e| e.to_string())?
        {
            return Err("Authorization differs from staged proposal".into());
        }
        if files::digest(&staged.bytes) != authorization.proposal.digest {
            return Err("Staged content changed".into());
        }
        let folder = self.proposal_folder(&authorization.proposal).await?;
        check_sources(folder, &authorization.proposal)?;
        crate::model::unexpired(&authorization.expires_at)?;
        files::reviewed_write(
            &folder.root,
            &authorization.proposal.destination,
            &staged.bytes,
            authorization.proposal.destination_digest.as_deref(),
        )?;
        files::check_root(folder)
            .map_err(|e| format!("Uncertain selected root changed after commit: {e}"))
    }
    async fn proposal_folder(&self, proposal: &Proposal) -> Result<&Folder> {
        if proposal.kind != "document" || proposal.device_id != self.session()?.device_id {
            return Err("Proposal device/action mismatch".into());
        }
        let extension = files::writable_format(&proposal.destination)?;
        if proposal.format != extension {
            return Err("Draft destination must match Markdown/DOCX format".into());
        }
        self.validate_folder(&proposal.grant_id).await
    }
    pub fn session(&self) -> Result<&Session> {
        self.session
            .as_ref()
            .ok_or("Connect and pair this device first".into())
    }
}
/// A definite outcome that wrote nothing may be tried again: the server refused (`rejected`), or the local write
/// failed before commit and its temporary file was removed (`failed`, retained as such on the server, which admits
/// the retry under the same command). In-flight, uncertain and succeeded attempts still need reconciliation.
fn retryable(status: &str) -> bool {
    matches!(status, "failed" | "rejected")
}
fn check_sources(folder: &Folder, proposal: &Proposal) -> Result<()> {
    if proposal.source_paths.len() != proposal.source_digests.len()
        || proposal.source_paths.is_empty()
    {
        return Err("Proposal source bindings are incomplete".into());
    }
    for (path, digest) in proposal.source_paths.iter().zip(&proposal.source_digests) {
        if files::digest(&files::read(&folder.root, path)?) != *digest {
            return Err(format!("Source changed: {path}"));
        }
    }
    Ok(())
}
fn proposal_bytes(proposal: &Proposal) -> Result<Vec<u8>> {
    let bytes = match &proposal.raw_base64 {
        Some(value) => STANDARD.decode(value).map_err(|_| "Invalid staged bytes")?,
        None if proposal.format == "md" => proposal.content.as_bytes().to_vec(),
        None => return Err("DOCX proposal has no retained bytes".into()),
    };
    if bytes.len() as u64 > MAX_BYTES || files::digest(&bytes) != proposal.digest {
        return Err("Proposal bytes/digest mismatch or size limit exceeded".into());
    }
    Ok(bytes)
}

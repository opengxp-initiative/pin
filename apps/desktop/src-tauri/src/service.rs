use crate::credential::{Native, Vault};
use crate::model::{Grant, Result, Session, MAX_BYTES};
use serde::{de::DeserializeOwned, Deserialize};
use serde_json::{json, Value};
use std::time::Duration;

impl Session {
    pub async fn pair(base: String, token: String) -> Result<(Self, Value)> {
        Self::pair_with(&Native, base, token).await
    }
    pub async fn pair_with(
        vault: &dyn Vault,
        base: String,
        token: String,
    ) -> Result<(Self, Value)> {
        let url =
            reqwest::Url::parse(base.trim_end_matches('/')).map_err(|_| "Invalid service URL")?;
        let local = matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
        if (url.scheme() != "https" && !(local && url.scheme() == "http"))
            || !url.username().is_empty()
            || url.password().is_some()
            || url.query().is_some()
            || url.fragment().is_some()
            || !url.path().ends_with("/api/v1")
        {
            return Err(
                "Use an HTTPS service ending /api/v1, or local HTTP for development".into(),
            );
        }
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(30))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|e| e.to_string())?;
        let mut session = Self {
            client,
            base: base.trim_end_matches('/').into(),
            token,
            device_id: String::new(),
            actor_id: String::new(),
            workspace: String::new(),
        };
        let me: Value = session.get("/me").await?;
        session.actor_id = me["actor"]["id"]
            .as_str()
            .ok_or("Missing actor identity")?
            .into();
        session.workspace = me["actor"]["workspace"]
            .as_str()
            .ok_or("Missing workspace identity")?
            .into();
        if session.restore_for(vault).await? {
            let result =
                json!({"deviceId":session.device_id,"actor":me["actor"],"reconnected":true});
            return Ok((session, result));
        }
        #[derive(Deserialize)]
        struct Device {
            id: String,
            token: String,
        }
        let device: Device = session
            .post("/devices", json!({"name":device_name()}))
            .await?;
        session.device_id = device.id;
        session.token = device.token;
        session.retain(vault)?;
        let result = json!({"deviceId":session.device_id,"actor":me["actor"]});
        Ok((session, result))
    }
    pub async fn get<T: DeserializeOwned>(&self, route: &str) -> Result<T> {
        self.request(reqwest::Method::GET, route, None).await
    }
    pub async fn post<T: DeserializeOwned>(&self, route: &str, body: Value) -> Result<T> {
        self.request(reqwest::Method::POST, route, Some(body)).await
    }
    pub async fn revoke(&self, id: &str) -> Result<Value> {
        // The id comes from the renderer and lands in a URL path; `..` there would reach another route.
        crate::model::identifier(id)?;
        self.request(
            reqwest::Method::DELETE,
            &format!("/devices/{}/grants/{id}", self.device_id),
            None,
        )
        .await
    }
    pub async fn grant(&self, id: &str) -> Result<Grant> {
        crate::model::identifier(id)?;
        let grant: Grant = self
            .get(&format!("/devices/{}/grants/{id}", self.device_id))
            .await?;
        self.check_grant(&grant)?;
        Ok(grant)
    }
    pub fn check_grant(&self, grant: &Grant) -> Result<()> {
        crate::model::unexpired(&grant.expires_at)?;
        if grant.revoked
            || grant.actor_id != self.actor_id
            || grant.workspace != self.workspace
            || grant.device_id != self.device_id
        {
            return Err("Grant revoked or identity binding mismatch".into());
        }
        Ok(())
    }
    async fn request<T: DeserializeOwned>(
        &self,
        method: reqwest::Method,
        route: &str,
        body: Option<Value>,
    ) -> Result<T> {
        let mut request = self
            .client
            .request(method, format!("{}{route}", self.base))
            .bearer_auth(&self.token);
        if let Some(body) = body {
            request = request.json(&body);
        }
        let response = request
            .send()
            .await
            .map_err(|_| "Service connection failed")?;
        if !response.status().is_success() {
            return Err(format!("Service rejected request ({})", response.status()));
        }
        if response.content_length().unwrap_or(0) > MAX_BYTES * 2 {
            return Err("Service response exceeds size cap".into());
        }
        let mut response = response;
        let mut bytes = Vec::new();
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|_| "Incomplete service response")?
        {
            if bytes.len() + chunk.len() > (MAX_BYTES * 2) as usize {
                return Err("Service response exceeds size cap".into());
            }
            bytes.extend_from_slice(&chunk);
        }
        serde_json::from_slice(&bytes).map_err(|_| "Invalid service response".into())
    }
}

// Shown to the user to tell their computers apart ("Approved on another Mac").
fn device_name() -> String {
    match host_name() {
        Some(host) => format!("Pin on {}", host.chars().take(80).collect::<String>()),
        None => format!("Pin on {}", if cfg!(windows) { "Windows" } else { "Mac" }),
    }
}
#[cfg(unix)]
fn host_name() -> Option<String> {
    let mut buffer = [0_u8; 256];
    let found = unsafe { libc::gethostname(buffer.as_mut_ptr().cast(), buffer.len()) } == 0;
    let host = String::from_utf8_lossy(&buffer)
        .trim_end_matches('\0')
        .to_string();
    (found && !host.is_empty()).then_some(host)
}
#[cfg(windows)]
fn host_name() -> Option<String> {
    std::env::var("COMPUTERNAME")
        .ok()
        .filter(|host| !host.is_empty())
}

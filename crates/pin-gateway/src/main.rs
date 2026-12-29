#![forbid(unsafe_code)]

use pin_gateway::{config, proxy::Gateway, serve};
use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::Arc;
use tokio::net::TcpListener;
use tokio::signal::unix::{signal, SignalKind};

/// `pin-gateway [CONFIG]`; the path defaults to PIN_GATEWAY_CONFIG, then /etc/pin-gateway/gateway.json.
#[tokio::main]
async fn main() -> ExitCode {
    let path = std::env::args()
        .nth(1)
        .or_else(|| std::env::var("PIN_GATEWAY_CONFIG").ok())
        .unwrap_or_else(|| "/etc/pin-gateway/gateway.json".into());
    match run(PathBuf::from(path)).await {
        Ok(()) => ExitCode::SUCCESS,
        Err(message) => {
            eprintln!("{}", serde_json::json!({ "event": "startup-failed", "detail": message }));
            ExitCode::FAILURE
        }
    }
}

async fn run(path: PathBuf) -> Result<(), String> {
    let config = config::load(&path)?;
    let listen = config.listen.clone();
    let keys: Vec<String> = config.ticket_keys.keys().cloned().collect();
    let gateway = Arc::new(Gateway::new(config)?);
    let listener = TcpListener::bind(&listen).await.map_err(|e| format!("cannot listen on {listen}: {e}"))?;
    let started = serde_json::json!({
        "event": "started",
        "listen": listen,
        "ticketKeys": keys,
        "upstreams": gateway.describe(),
        "firstAcceptedIat": gateway.first_accepted_iat(),
    });
    eprintln!("{started}");
    let mut terminate = signal(SignalKind::terminate()).map_err(|e| e.to_string())?;
    tokio::select! {
        _ = serve(listener, gateway) => Ok(()),
        _ = terminate.recv() => Ok(()),
        _ = tokio::signal::ctrl_c() => Ok(()),
    }
}

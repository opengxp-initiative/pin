//! Pin egress gateway (docs/architecture/egress-gateway-decision.md): the only process with model egress and the
//! only holder of provider credentials. It forwards a request only when it carries a valid admission ticket that
//! admits exactly that request, injects the credential, refuses redirects and streams the response back.
#![forbid(unsafe_code)]

pub mod binding;
pub mod config;
pub mod network;
pub mod proxy;
pub mod ticket;
pub mod upstream;

use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper_util::rt::{TokioIo, TokioTimer};
use std::convert::Infallible;
use std::sync::Arc;
use std::time::Duration;
use tokio::net::TcpListener;

/// Accepts connections until the task is dropped. Each connection is HTTP/1.1 with a header read timeout.
pub async fn serve(listener: TcpListener, gateway: Arc<proxy::Gateway>) {
    loop {
        let Ok((stream, _)) = listener.accept().await else {
            continue;
        };
        let gateway = gateway.clone();
        tokio::spawn(async move {
            let service = service_fn(move |request| {
                let gateway = gateway.clone();
                async move { Ok::<_, Infallible>(gateway.handle(request).await) }
            });
            let _ = http1::Builder::new()
                .timer(TokioTimer::new())
                .header_read_timeout(Duration::from_secs(10))
                .serve_connection(TokioIo::new(stream), service)
                .await;
        });
    }
}

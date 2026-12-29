//! Confirms an address is a Pin server before the app will use it: `<origin>/health` must answer `service: "Pin"`.
use crate::{model::Result, server_url};
use reqwest::redirect::Policy;
use serde::Deserialize;
use std::time::Duration;

const TIMEOUT: Duration = Duration::from_secs(5);
const MAX_BODY: usize = 4096;
const MAX_REDIRECTS: usize = 3;
const NOT_PIN: &str = "That address did not answer like a Pin server.";

#[derive(Deserialize)]
struct Health {
    service: String,
}

/// `api_base` is the normalised `<origin>/api/v1`. Redirects are followed only within the same origin.
pub async fn check(api_base: &str) -> Result<()> {
    let client = reqwest::Client::builder()
        .timeout(TIMEOUT)
        .redirect(Policy::custom(|attempt| {
            let same_origin = attempt
                .previous()
                .first()
                .is_some_and(|first| first.origin() == attempt.url().origin());
            if same_origin && attempt.previous().len() < MAX_REDIRECTS {
                attempt.follow()
            } else {
                attempt.stop()
            }
        }))
        .build()
        .map_err(|_| "Could not start the connection check")?;
    let mut response = client
        .get(format!("{}/health", server_url::origin(api_base)))
        .send()
        .await
        .map_err(|error| unreachable_message(&error))?;
    if !response.status().is_success() {
        return Err(NOT_PIN.into());
    }
    let mut body = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| "The server stopped answering.")?
    {
        if body.len() + chunk.len() > MAX_BODY {
            return Err(NOT_PIN.into());
        }
        body.extend_from_slice(&chunk);
    }
    match serde_json::from_slice::<Health>(&body) {
        Ok(health) if health.service == "Pin" => Ok(()),
        _ => Err(NOT_PIN.into()),
    }
}

fn unreachable_message(error: &reqwest::Error) -> String {
    if error.is_timeout() {
        "The server took too long to answer.".into()
    } else {
        "Could not reach that server. Check the address and your network.".into()
    }
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;

    /// Serves each canned raw HTTP response once, in order, on a loopback port. Returns the API base.
    pub fn serve(responses: Vec<String>) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        std::thread::spawn(move || {
            for response in responses {
                let Ok((mut stream, _)) = listener.accept() else {
                    return;
                };
                let mut buffer = [0_u8; 2048];
                let _ = stream.read(&mut buffer);
                let _ = stream.write_all(response.as_bytes());
            }
        });
        format!("http://127.0.0.1:{port}/api/v1")
    }
    pub fn ok(body: &str) -> String {
        format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        )
    }
    /// Runs one async test body to completion.
    pub fn run<F: std::future::Future>(future: F) -> F::Output {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(future)
    }
    pub fn pin() -> String {
        ok(r#"{"status":"ok","service":"Pin","version":"0.1.0"}"#)
    }

    #[test]
    fn accepts_a_pin_server() {
        run(async {
            assert!(check(&serve(vec![pin()])).await.is_ok());
        });
    }
    #[test]
    fn refuses_other_services_and_non_json() {
        run(async {
            for body in [r#"{"service":"Other"}"#, "<html>hi</html>", "{}"] {
                assert!(check(&serve(vec![ok(body)])).await.is_err(), "{body}");
            }
        });
    }
    #[test]
    fn refuses_error_statuses() {
        run(async {
            let failing =
            "HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
            assert!(check(&serve(vec![failing.into()])).await.is_err());
        });
    }
    #[test]
    fn refuses_a_redirect_to_another_origin() {
        run(async {
            let elsewhere = serve(vec![pin()]);
            let redirect = format!(
            "HTTP/1.1 302 Found\r\nLocation: {}/health\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            server_url::origin(&elsewhere).replace("127.0.0.1", "localhost")
        );
            assert!(check(&serve(vec![redirect])).await.is_err());
        });
    }
    #[test]
    fn refuses_an_oversized_answer() {
        run(async {
            let pad = "x".repeat(MAX_BODY);
            let huge = ok(&format!(r#"{{"service":"Pin","pad":"{pad}"}}"#));
            assert!(check(&serve(vec![huge])).await.is_err());
        });
    }
    #[test]
    fn an_unreachable_server_is_reported() {
        run(async {
            let closed = {
                let listener = TcpListener::bind("127.0.0.1:0").unwrap();
                let port = listener.local_addr().unwrap().port();
                format!("http://127.0.0.1:{port}/api/v1")
            };
            assert!(check(&closed)
                .await
                .unwrap_err()
                .starts_with("Could not reach"));
        });
    }
}

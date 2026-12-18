//! Small JSON-over-HTTP helpers with timeouts and readable errors.

use std::error::Error as _;
use std::fmt;
use std::future::Future;
use std::sync::LazyLock;
use std::time::{Duration, Instant};

use anyhow::{Result, anyhow};
use reqwest::Method;
use serde_json::Value;

/// A failed request. `status` is 0 when no response came back.
#[derive(Debug)]
pub struct HttpError {
    pub message: String,
    pub status: u16,
    pub body: Value,
}

impl fmt::Display for HttpError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for HttpError {}

/// The HTTP status of an error from `request`, if it got a response.
pub fn status_of(err: &anyhow::Error) -> Option<u16> {
    err.downcast_ref::<HttpError>().map(|e| e.status).filter(|s| *s != 0)
}

static CLIENT: LazyLock<reqwest::Client> =
    LazyLock::new(|| reqwest::Client::builder().no_proxy().build().expect("HTTP client"));

pub struct Req {
    pub method: Method,
    pub headers: Vec<(String, String)>,
    pub body: Option<Value>,
    pub timeout: Duration,
}

impl Default for Req {
    fn default() -> Self {
        Req { method: Method::GET, headers: Vec::new(), body: None, timeout: Duration::from_secs(20) }
    }
}

impl Req {
    pub fn get() -> Self {
        Req::default()
    }

    pub fn send(method: Method, body: Value) -> Self {
        Req { method, body: Some(body), ..Default::default() }
    }

    pub fn header(mut self, name: impl Into<String>, value: impl Into<String>) -> Self {
        self.headers.push((name.into(), value.into()));
        self
    }

    pub fn bearer(self, token: &str) -> Self {
        self.header("authorization", format!("Bearer {token}"))
    }

    pub fn timeout_secs(mut self, secs: u64) -> Self {
        self.timeout = Duration::from_secs(secs);
        self
    }
}

fn error_text(body: &Value) -> String {
    let clip = |s: &str| s.chars().take(300).collect::<String>();
    match body {
        Value::Null => String::new(),
        Value::String(s) => clip(s),
        _ => {
            let e = &body["error"];
            if let Some(s) = e.as_str() {
                s.to_string()
            } else if let Some(m) = e["message"].as_str().filter(|m| !m.is_empty()) {
                m.to_string()
            } else if let Some(m) = body["message"].as_str().filter(|m| !m.is_empty()) {
                m.to_string()
            } else {
                clip(&body.to_string())
            }
        }
    }
}

/// Why a request got no response, in the words Node would use.
fn why(err: &reqwest::Error) -> String {
    if err.is_timeout() {
        return "TimeoutError".into();
    }
    let mut source = err.source();
    while let Some(s) = source {
        if let Some(io) = s.downcast_ref::<std::io::Error>() {
            use std::io::ErrorKind::*;
            return match io.kind() {
                ConnectionRefused => "ECONNREFUSED".into(),
                ConnectionReset => "ECONNRESET".into(),
                TimedOut => "ETIMEDOUT".into(),
                _ => io.to_string(),
            };
        }
        source = s.source();
    }
    err.to_string()
}

pub async fn request(url: &str, req: Req) -> Result<Value> {
    let method = req.method.clone();
    let mut b = CLIENT.request(req.method, url).timeout(req.timeout).header("accept", "application/json");
    for (k, v) in &req.headers {
        b = b.header(k.as_str(), v);
    }
    if let Some(body) = &req.body {
        b = b.header("content-type", "application/json").body(serde_json::to_vec(body)?);
    }
    let res = b.send().await.map_err(|e| HttpError {
        message: format!("{method} {url} failed: {}", why(&e)),
        status: 0,
        body: Value::Null,
    })?;
    let status = res.status();
    let text = res.text().await.unwrap_or_default();
    let data = if text.is_empty() { Value::Null } else { serde_json::from_str(&text).unwrap_or(Value::String(text)) };
    if !status.is_success() {
        let path = reqwest::Url::parse(url).map(|u| u.path().to_string()).unwrap_or_else(|_| url.to_string());
        let message = format!("{method} {path} → {} {}", status.as_u16(), error_text(&data)).trim().to_string();
        return Err(HttpError { message, status: status.as_u16(), body: data }.into());
    }
    Ok(data)
}

/// True when `url` answers with any 2xx within 2.5 seconds.
pub async fn is_up(url: &str) -> bool {
    match CLIENT.get(url).timeout(Duration::from_millis(2500)).send().await {
        Ok(res) => res.status().is_success(),
        Err(_) => false,
    }
}

/// Poll until `check()` is true, or fail after `timeout`.
pub async fn wait_for<F, Fut>(check: F, timeout: Duration, what: &str) -> Result<()>
where
    F: Fn() -> Fut,
    Fut: Future<Output = bool>,
{
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if check().await {
            return Ok(());
        }
        tokio::time::sleep(Duration::from_millis(1500)).await;
    }
    Err(anyhow!("Timed out waiting for {what}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn error_texts() {
        assert_eq!(error_text(&json!({"error": "nope"})), "nope");
        assert_eq!(error_text(&json!({"error": {"message": "bad key"}})), "bad key");
        assert_eq!(error_text(&json!({"message": "m"})), "m");
        assert_eq!(error_text(&json!({"x": 1})), r#"{"x":1}"#);
        assert_eq!(error_text(&Value::Null), "");
    }

    #[tokio::test]
    async fn refused_connection_reads_like_node() {
        let err = request("http://127.0.0.1:9/x", Req::get().timeout_secs(5)).await.unwrap_err();
        assert!(err.to_string().starts_with("GET http://127.0.0.1:9/x failed: "), "{err}");
        assert_eq!(status_of(&err), None);
    }
}

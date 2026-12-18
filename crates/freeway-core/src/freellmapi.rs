//! FreeLLMAPI: the free-tier pool. Runs as a Docker container on loopback,
//! keeps provider keys encrypted, tracks every free quota and syncs a signed
//! catalog of free models twice a day. Freeway provisions its admin account
//! through FreeLLMAPI's declarative startup config, so no browser step is
//! needed, then drives it over its admin API.

use std::time::{Duration, Instant};

use anyhow::{Result, anyhow, bail};
use reqwest::Method;
use serde_json::{Value, json};

use crate::http::{Req, is_up, request, status_of, wait_for};
use crate::json::{id_text, items, or, text};
use crate::paths::{FLA_CONTAINER, FLA_IMAGE, FLA_VOLUME, P};
use crate::run::{IS_WIN, LineFn, Output, RunOpts, run};
use crate::state::write_secret_file;

async fn docker(args: &[&str], opts: RunOpts<'_>) -> Output {
    run("docker", args, opts).await
}

fn last_line(text: &str) -> String {
    text.trim().lines().last().unwrap_or("").trim().to_string()
}

/// Is Docker installed, is the daemon reachable, may this user talk to it?
/// `{ok: true, version}` or `{ok: false, reason}`.
pub async fn docker_status() -> Value {
    let r = docker(&["version", "--format", "{{.Server.Version}}"], RunOpts::timeout(15)).await;
    if r.code == 0 {
        return json!({ "ok": true, "version": r.stdout.trim() });
    }
    let err = format!("{}{}", r.stderr, r.stdout);
    let last = last_line(&err);
    let reason = if IS_WIN {
        if err.contains("ENOENT") || err.to_lowercase().contains("not recognized") {
            "Docker is not installed: get Docker Desktop from https://www.docker.com/products/docker-desktop/"
                .to_string()
        } else {
            format!("Docker Desktop is not running: start it and wait until it says \"Engine running\". ({last})")
        }
    } else {
        let lower = err.to_lowercase();
        if lower.contains("not found") || err.contains("ENOENT") {
            "Docker is not installed (sudo apt install docker.io).".to_string()
        } else if lower.contains("permission denied") {
            "No permission for Docker: add yourself to the docker group (sudo usermod -aG docker $USER) and log in again.".to_string()
        } else {
            format!("Docker is not running: {last}")
        }
    };
    json!({ "ok": false, "reason": reason })
}

/// 'running' | 'exited' | 'created' | … | 'missing'
pub async fn container_state() -> String {
    let r = docker(&["inspect", "-f", "{{.State.Status}}", FLA_CONTAINER], RunOpts::timeout(15)).await;
    if r.code == 0 { r.stdout.trim().to_string() } else { "missing".into() }
}

fn write_env_file(state: &Value) -> Result<()> {
    let fla = &state["freellmapi"];
    // --env-file takes everything after `=` literally, so a one-line JSON value
    // needs no quoting. The admin entry only applies while no account exists.
    let config = json!({ "admin": { "email": fla["adminEmail"], "password": fla["adminPassword"] } });
    let lines = [
        format!("ENCRYPTION_KEY={}", text(&fla["encryptionKey"])),
        "NODE_ENV=production".into(),
        "PORT=3001".into(),
        "FREELLMAPI_HOST_BIND=127.0.0.1".into(),
        format!("FREEAPI_CONFIG_JSON={}", serde_json::to_string(&config)?),
    ];
    write_secret_file(&P.fla_env_file, &format!("{}\n", lines.join("\n")))?;
    Ok(())
}

async fn image_present() -> bool {
    docker(&["image", "inspect", FLA_IMAGE], RunOpts::timeout(15)).await.code == 0
}

async fn pull_image(log: LineFn<'_>) -> Result<()> {
    log(&format!("Pulling {FLA_IMAGE} (first time only, ~150 MB)…"));
    let last = std::sync::Mutex::new(Instant::now() - Duration::from_secs(10));
    let on_line = |line: &str| {
        let mut last = last.lock().unwrap();
        if last.elapsed() > Duration::from_secs(4) || line.contains("Status") || line.contains("Digest") {
            *last = Instant::now();
            log(&format!("  {}", line.trim()));
        }
    };
    let r = docker(&["pull", FLA_IMAGE], RunOpts { on_line: Some(&on_line), ..RunOpts::timeout(15 * 60) }).await;
    if r.code != 0 {
        bail!("docker pull failed: {}", last_line(if r.stderr.trim().is_empty() { &r.stdout } else { &r.stderr }));
    }
    Ok(())
}

async fn create_container() -> Result<()> {
    let publish = format!("127.0.0.1:{}:3001", P.fla_port);
    let volume = format!("{FLA_VOLUME}:/app/server/data");
    let env_file = P.fla_env_file.to_string_lossy().into_owned();
    let args = [
        "run",
        "-d",
        "--name",
        FLA_CONTAINER,
        "--label",
        "app=freeway",
        "-p",
        &publish,
        "-v",
        &volume,
        "--env-file",
        &env_file,
        "--add-host",
        "host.docker.internal:host-gateway",
        FLA_IMAGE,
    ];
    let r = docker(&args, RunOpts::timeout(60)).await;
    if r.code != 0 {
        bail!("docker run failed: {}", last_line(if r.stderr.trim().is_empty() { &r.stdout } else { &r.stderr }));
    }
    Ok(())
}

pub async fn recent_logs(lines: usize) -> String {
    let n = lines.to_string();
    let r = docker(&["logs", "--tail", &n, FLA_CONTAINER], RunOpts::timeout(15)).await;
    format!("{}{}", r.stdout, r.stderr).trim().to_string()
}

pub async fn is_serving() -> bool {
    is_up(&format!("{}/api/ping", P.fla_url())).await
}

/// Make sure the container exists, runs, and answers.
pub async fn ensure_running(state: &Value, log: LineFn<'_>) -> Result<()> {
    let d = docker_status().await;
    if d["ok"] != true {
        bail!("{}", text(&d["reason"]));
    }
    write_env_file(state)?;
    let st = container_state().await;
    if st == "missing" {
        if !image_present().await {
            pull_image(log).await?;
        }
        log("Creating the FreeLLMAPI container…");
        create_container().await?;
    } else if st != "running" {
        log("Starting the FreeLLMAPI container…");
        let r = docker(&["start", FLA_CONTAINER], RunOpts::timeout(60)).await;
        if r.code != 0 {
            bail!("docker start failed: {}", r.stderr.trim());
        }
    }
    if let Err(err) = wait_for(is_serving, Duration::from_secs(120), "FreeLLMAPI to answer").await {
        bail!("{err}. Last log lines:\n{}", recent_logs(15).await);
    }
    Ok(())
}

/// Pull the newest image and recreate the container when it changed.
pub async fn update_image(state: &Value, log: LineFn<'_>) -> Result<bool> {
    let id = || async {
        docker(&["image", "inspect", "-f", "{{.Id}}", FLA_IMAGE], RunOpts::default()).await.stdout.trim().to_string()
    };
    let before = id().await;
    pull_image(log).await?;
    if before == id().await {
        log("FreeLLMAPI is already the newest image.");
        return Ok(false);
    }
    log("New FreeLLMAPI image: recreating the container (data volume is kept)…");
    docker(&["rm", "-f", FLA_CONTAINER], RunOpts::default()).await;
    ensure_running(state, log).await?;
    Ok(true)
}

pub async fn stop() {
    docker(&["stop", FLA_CONTAINER], RunOpts::timeout(60)).await;
}

// ── Admin API ───────────────────────────────────────────────────────────────

fn api(path: &str) -> String {
    format!("{}{path}", P.fla_url())
}

pub async fn login(state: &Value) -> Result<String> {
    let fla = &state["freellmapi"];
    let body = json!({ "email": fla["adminEmail"], "password": fla["adminPassword"] });
    match request(&api("/api/auth/login"), Req::send(Method::POST, body)).await {
        Ok(r) => Ok(text(&r["token"]).to_string()),
        Err(err) if status_of(&err) == Some(401) => Err(anyhow!(
            "FreeLLMAPI rejected Freeway's admin login: this data volume already has a different account. \
             Remove it with \"docker rm -f {FLA_CONTAINER} && docker volume rm {FLA_VOLUME}\" to start fresh."
        )),
        Err(err) => Err(err),
    }
}

pub async fn unified_key(token: &str) -> Result<String> {
    let r = request(&api("/api/settings/api-key"), Req::get().bearer(token)).await?;
    Ok(text(&r["apiKey"]).to_string())
}

/// Turn on every no-signup provider the catalog offers. Returns their names.
pub async fn enable_keyless(token: &str) -> Result<Vec<String>> {
    let r =
        request(&api("/api/keys/keyless-available/enable"), Req::send(Method::POST, json!({})).bearer(token)).await?;
    Ok(items(&r["enabled"])
        .iter()
        .filter_map(|e| match e {
            Value::String(s) => Some(s.clone()),
            _ => [&e["platform"], &e["name"]]
                .into_iter()
                .find_map(|v| v.as_str().filter(|s| !s.is_empty()))
                .map(String::from),
        })
        .filter(|s| !s.is_empty())
        .collect())
}

pub async fn providers(token: &str) -> Result<Vec<Value>> {
    Ok(items(&request(&api("/api/keys/providers"), Req::get().bearer(token)).await?["providers"]))
}

pub async fn add_key(token: &str, platform: &str, key: &str) -> Result<Value> {
    let body = json!({ "platform": platform, "key": key, "label": "freeway" });
    request(&api("/api/keys"), Req::send(Method::POST, body).bearer(token).timeout_secs(60)).await
}

/// Ask FreeLLMAPI to call the provider with this key now. `{status, error}`.
pub async fn check_key(token: &str, id: &Value) -> Result<Value> {
    let r = request(
        &api(&format!("/api/health/check/{}", id_text(id))),
        Req::send(Method::POST, json!({})).bearer(token).timeout_secs(60),
    )
    .await?;
    let keys = list_keys(token).await?;
    let row = keys.iter().find(|k| &k["id"] == id).cloned().unwrap_or(Value::Null);
    let status = if r["status"] == "healthy" { or(&row["status"], &r["status"]).clone() } else { r["status"].clone() };
    Ok(json!({ "status": status, "error": row["lastHealthError"] }))
}

pub async fn list_keys(token: &str) -> Result<Vec<Value>> {
    let r = request(&api("/api/keys"), Req::get().bearer(token)).await?;
    Ok(if r.is_array() { items(&r) } else { items(&r["keys"]) })
}

pub async fn remove_key(token: &str, id: &Value) -> Result<Value> {
    request(&api(&format!("/api/keys/{}", id_text(id))), Req { method: Method::DELETE, ..Req::get() }.bearer(token))
        .await
}

/// The OpenAI-style roster, with context windows and availability.
pub async fn models(api_key: &str) -> Result<Vec<Value>> {
    Ok(items(&request(&api("/v1/models"), Req::get().bearer(api_key).timeout_secs(30)).await?["data"]))
}

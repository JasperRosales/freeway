//! OmniRoute: the front door OpenCode talks to. Freeway registers FreeLLMAPI
//! as a custom OpenAI-compatible provider node, imports its models (with their
//! context windows), builds fallback combos and mints the API key OpenCode
//! uses. Management calls authenticate with OmniRoute's machine-bound CLI
//! token, the same credential its own `omniroute` CLI uses on loopback.

use std::time::{Duration, Instant};

use anyhow::{Result, anyhow, bail};
use reqwest::Method;
use serde_json::{Value, json};
use tokio::sync::Mutex;

use crate::http::{Req, is_up, request, wait_for};
use crate::json::{id_text, items, or, text, truthy};
use crate::paths::{OMNI_KEY_NAME, OMNI_NODE_NAME, OMNI_NODE_PREFIX, P};
use crate::run::{LineFn, RunOpts, Runtime, find_node_runtime, forget_runtime, run_tool};

async fn runtime_or_err() -> Result<Runtime> {
    find_node_runtime()
        .await
        .ok_or_else(|| anyhow!("No Node.js 22.22.2+ or 24+ found. Install one with nvm (nvm install 24)."))
}

fn last_lines(text: &str, n: usize) -> String {
    let lines: Vec<&str> = text.trim().lines().collect();
    lines[lines.len().saturating_sub(n)..].join(" ")
}

/// Install OmniRoute globally into the chosen Node runtime if it is missing.
pub async fn ensure_installed(log: LineFn<'_>) -> Result<Runtime> {
    let rt = runtime_or_err().await?;
    if rt.omniroute.is_some() {
        return Ok(rt);
    }
    let Some(npm) = &rt.npm else {
        bail!("npm was not found next to {}. Install OmniRoute yourself: npm i -g omniroute", rt.node.display());
    };
    log(&format!("Installing OmniRoute with npm (node {}, one time)…", rt.version));
    let r = run_tool(&rt, npm, &["install", "-g", "omniroute"], RunOpts::timeout(15 * 60)).await;
    if r.code != 0 {
        bail!("npm install -g omniroute failed: {}", last_lines(&r.stderr, 1));
    }
    forget_runtime();
    let rt = runtime_or_err().await?;
    if rt.omniroute.is_none() {
        bail!("OmniRoute installed but its binary was not found.");
    }
    Ok(rt)
}

pub async fn is_serving() -> bool {
    is_up(&format!("{}/api/health", P.omni_url())).await
}

pub async fn ensure_running(log: LineFn<'_>) -> Result<Runtime> {
    let rt = ensure_installed(log).await?;
    if is_serving().await {
        return Ok(rt);
    }
    log("Starting OmniRoute in the background…");
    let port = P.omni_port.to_string();
    let omni = rt.omniroute.as_ref().expect("installed");
    let r =
        run_tool(&rt, omni, &["serve", "--daemon", "--no-open", "--no-tray", "--port", &port], RunOpts::timeout(180))
            .await;
    if r.code != 0 && !is_serving().await {
        let out = if r.stderr.trim().is_empty() { &r.stdout } else { &r.stderr };
        bail!("omniroute serve failed: {}", last_lines(out, 3));
    }
    wait_for(is_serving, Duration::from_secs(120), "OmniRoute to answer").await?;
    Ok(rt)
}

pub async fn stop() {
    if let Some(rt) = find_node_runtime().await
        && let Some(omni) = &rt.omniroute
    {
        run_tool(&rt, omni, &["stop"], RunOpts::timeout(60)).await;
    }
}

static TOKEN: Mutex<Option<(String, String)>> = Mutex::const_new(None);

/// The machine token OmniRoute's CLI sends to a loopback server, computed by
/// OmniRoute's own code so it always matches the installed version.
async fn cli_token() -> Result<(String, String)> {
    let mut cached = TOKEN.lock().await;
    if let Some(t) = cached.as_ref() {
        return Ok(t.clone());
    }
    let rt = runtime_or_err().await?;
    let Some(root) = &rt.omniroute_root else { bail!("OmniRoute is not installed.") };
    let module = root.join("bin").join("cli").join("utils").join("cliToken.mjs");
    let script = "(async () => {\
        const m = await import(require('node:url').pathToFileURL(process.argv[1]).href);\
        const value = await m.getCliToken();\
        process.stdout.write(JSON.stringify({ header: m.CLI_TOKEN_HEADER || 'x-omniroute-cli-token', value }));\
    })().catch((e) => { console.error(e.message); process.exit(1); });";
    let module_arg = module.to_string_lossy().into_owned();
    let r = crate::run::run(&rt.node, &["-e", script, &module_arg], RunOpts::timeout(30)).await;
    if r.code != 0 {
        bail!("Could not read OmniRoute's CLI token: {}", last_lines(&r.stderr, 1));
    }
    let v: Value =
        serde_json::from_str(r.stdout.trim()).map_err(|e| anyhow!("Could not read OmniRoute's CLI token: {e}"))?;
    let token = (text(&v["header"]).to_string(), text(&v["value"]).to_string());
    *cached = Some(token.clone());
    Ok(token)
}

pub async fn api(method: Method, path: &str, body: Option<Value>, timeout_secs: u64) -> Result<Value> {
    let (header, value) = cli_token().await?;
    let req = Req { method, body, ..Req::get() }.header(header, value).timeout_secs(timeout_secs);
    request(&format!("{}{path}", P.omni_url()), req).await
}

async fn get(path: &str) -> Result<Value> {
    api(Method::GET, path, None, 20).await
}

// ── FreeLLMAPI as a provider node ───────────────────────────────────────────

/// Create or update the FreeLLMAPI node and its connection. `{nodeId, connectionId}`.
pub async fn ensure_free_llm_api_node(unified_key: &str, log: LineFn<'_>) -> Result<Value> {
    let base_url = format!("{}/v1", P.fla_url());
    let nodes = items(&get("/api/provider-nodes").await?["nodes"]);
    let mut node = nodes.into_iter().find(|n| n["prefix"] == OMNI_NODE_PREFIX).unwrap_or(Value::Null);
    if node.is_null() {
        log("Registering FreeLLMAPI as an OmniRoute provider…");
        let body = json!({ "name": OMNI_NODE_NAME, "prefix": OMNI_NODE_PREFIX, "type": "openai-compatible", "apiType": "chat", "baseUrl": base_url });
        node = api(Method::POST, "/api/provider-nodes", Some(body), 20).await?["node"].clone();
    } else if node["baseUrl"] != base_url.as_str() {
        let body = json!({ "name": node["name"], "prefix": node["prefix"], "apiType": "chat", "baseUrl": base_url });
        let r = api(Method::PUT, &format!("/api/provider-nodes/{}", id_text(&node["id"])), Some(body), 20).await?;
        node = or(&r["node"], &node).clone();
    }

    let connections = items(&get("/api/providers").await?["connections"]);
    let mut conn = connections.into_iter().find(|c| c["provider"] == node["id"]).unwrap_or(Value::Null);
    if conn.is_null() {
        let body = json!({ "provider": node["id"], "name": OMNI_NODE_NAME, "apiKey": unified_key });
        conn = api(Method::POST, "/api/providers", Some(body), 20).await?["connection"].clone();
    } else {
        // The unified key may have been regenerated in FreeLLMAPI's dashboard.
        let body = json!({ "apiKey": unified_key, "isActive": true });
        api(Method::PUT, &format!("/api/providers/{}", id_text(&conn["id"])), Some(body), 20).await?;
    }
    let test = api(Method::POST, &format!("/api/providers/{}/test", id_text(&conn["id"])), Some(json!({})), 60).await?;
    if !truthy(&test["valid"]) {
        let why = test["error"].as_str().filter(|s| !s.is_empty()).unwrap_or("test failed");
        bail!("OmniRoute could not reach FreeLLMAPI: {why}");
    }
    Ok(json!({ "nodeId": node["id"], "connectionId": conn["id"] }))
}

/// Re-import FreeLLMAPI's model list into OmniRoute. Returns the models.
pub async fn import_models(connection_id: &Value) -> Result<Vec<Value>> {
    let path = format!("/api/providers/{}/models?refresh=true", id_text(connection_id));
    Ok(items(&api(Method::GET, &path, None, 120).await?["models"]))
}

// ── API key for OpenCode ────────────────────────────────────────────────────

/// Reuse the stored key if OmniRoute still has it, else mint a new one.
/// `{apiKey, apiKeyId, created}`.
pub async fn ensure_api_key(saved: &Value) -> Result<Value> {
    let keys = items(&get("/api/keys").await?["keys"]);
    if truthy(&saved["apiKey"]) && truthy(&saved["apiKeyId"]) && keys.iter().any(|k| k["id"] == saved["apiKeyId"]) {
        return Ok(json!({ "apiKey": saved["apiKey"], "apiKeyId": saved["apiKeyId"], "created": false }));
    }
    // A key with our name but no stored secret is unusable: replace it.
    for k in keys.iter().filter(|k| k["name"] == OMNI_KEY_NAME) {
        api(Method::DELETE, &format!("/api/keys/{}", id_text(&k["id"])), None, 20).await?;
    }
    let created = api(Method::POST, "/api/keys", Some(json!({ "name": OMNI_KEY_NAME })), 20).await?;
    Ok(json!({ "apiKey": created["key"], "apiKeyId": created["id"], "created": true }))
}

// ── Combos ──────────────────────────────────────────────────────────────────

pub async fn upsert_combo(combo: &Value) -> Result<Value> {
    let combos = list_combos().await?;
    match combos.iter().find(|c| c["name"] == combo["name"]) {
        Some(existing) => {
            api(Method::PUT, &format!("/api/combos/{}", id_text(&existing["id"])), Some(combo.clone()), 20).await
        }
        None => api(Method::POST, "/api/combos", Some(combo.clone()), 20).await,
    }
}

pub async fn list_combos() -> Result<Vec<Value>> {
    Ok(items(&get("/api/combos").await?["combos"]))
}

// ── Inference check ─────────────────────────────────────────────────────────

/// One tiny request through OmniRoute, as OpenCode would send it.
/// `{ms, servedBy, reply}`.
pub async fn chat_test(api_key: &str, model: &str) -> Result<Value> {
    let started = Instant::now();
    let body = json!({
        "model": model,
        "messages": [{ "role": "user", "content": "Reply with the single word: ready" }],
        "max_tokens": 400,
    });
    let url = format!("{}/v1/chat/completions", P.omni_url());
    let data = match request(&url, Req::send(Method::POST, body).bearer(api_key).timeout_secs(180)).await {
        Ok(data) => data,
        Err(err) => match err.downcast_ref::<crate::http::HttpError>() {
            Some(h) if h.status != 0 => {
                let msg =
                    h.body["error"]["message"].as_str().filter(|s| !s.is_empty()).map(String::from).unwrap_or_else(
                        || {
                            let raw = match &h.body {
                                Value::String(s) => s.clone(),
                                Value::Null => String::new(),
                                other => other.to_string(),
                            };
                            raw.chars().take(200).collect()
                        },
                    );
                bail!("Test request failed ({}): {msg}", h.status);
            }
            _ => return Err(err),
        },
    };
    let msg = &data["choices"][0]["message"];
    let reply = [&msg["content"], &msg["reasoning"]].into_iter().find(|v| truthy(v)).map(|v| match v {
        Value::String(s) => s.clone(),
        other => other.to_string(),
    });
    Ok(json!({
        "ms": started.elapsed().as_millis() as u64,
        "servedBy": data["model"].as_str().filter(|s| !s.is_empty()).unwrap_or(model),
        "reply": reply.unwrap_or_default().trim().chars().take(120).collect::<String>(),
    }))
}

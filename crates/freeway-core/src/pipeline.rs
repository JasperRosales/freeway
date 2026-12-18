//! The one button. Every step is idempotent, so "Set up" and "Sync again" are
//! the same call: start what is stopped, refresh what changed, rewrite the
//! OpenCode config, then prove it works with a real request.

use std::io::Write;

use anyhow::{Result, anyhow, bail};
use serde::Serialize;
use serde_json::{Value, json};

use crate::json::{items, merge, num, text, truthy};
use crate::paths::P;
use crate::{freellmapi as fla, models, now_iso, omniroute as omni, opencode as oc, providers, state};

pub struct Step {
    pub id: &'static str,
    pub label: &'static str,
}

pub const STEPS: &[Step] = &[
    Step { id: "freellmapi", label: "Start FreeLLMAPI (free-tier pool)" },
    Step { id: "catalog", label: "Fetch free models" },
    Step { id: "omniroute", label: "Start OmniRoute (router)" },
    Step { id: "wire", label: "Connect FreeLLMAPI to OmniRoute" },
    Step { id: "opencode", label: "Configure OpenCode" },
    Step { id: "test", label: "Test a real request" },
];

pub fn steps_json() -> Value {
    Value::Array(STEPS.iter().map(|s| json!({ "id": s.id, "label": s.label })).collect())
}

pub fn label(id: &str) -> &'static str {
    STEPS.iter().find(|s| s.id == id).map_or("", |s| s.label)
}

/// What `setup` reports as it goes. Serializes to the same JSON the window's
/// script expects: `{type: "step", id, status, detail}` or `{type: "log", line}`.
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum Event {
    Step {
        id: String,
        /// run | ok | fail | skip
        status: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        detail: Option<String>,
    },
    Log {
        line: String,
    },
}

pub type Emit<'a> = &'a (dyn Fn(Event) + Send + Sync);

fn append_log(line: &str) {
    if state::ensure_dir(&P.app_dir).is_err() {
        return;
    }
    if let Ok(mut f) = state::open_private(&P.log_file, true) {
        let _ = writeln!(f, "{} {line}", now_iso());
    }
}

async fn step(
    emit: Emit<'_>,
    log: &(dyn Fn(&str) + Send + Sync),
    id: &str,
    f: impl AsyncFnOnce() -> Result<String>,
) -> Result<()> {
    emit(Event::Step { id: id.into(), status: "run".into(), detail: None });
    match f().await {
        Ok(detail) => {
            let shown = (!detail.is_empty()).then(|| detail.clone());
            emit(Event::Step { id: id.into(), status: "ok".into(), detail: shown });
            log(&format!("✔ {}{}", label(id), if detail.is_empty() { String::new() } else { format!(" — {detail}") }));
            Ok(())
        }
        Err(err) => {
            emit(Event::Step { id: id.into(), status: "fail".into(), detail: Some(err.to_string()) });
            log(&format!("✖ {id}: {err}"));
            Err(err)
        }
    }
}

/// Run the whole setup. Resolves to the summary saved in state.opencode.lastSync.
pub async fn setup(emit: Emit<'_>, skip_test: bool) -> Result<Value> {
    let log = |line: &str| {
        append_log(line);
        emit(Event::Log { line: line.to_string() });
    };
    let log: &(dyn Fn(&str) + Send + Sync) = &log;

    let st = state::load_with_secrets()?;
    let mut unified = String::new();
    let mut picked: Option<models::Plan> = None;
    let mut key = Value::Null;
    let mut written: Option<oc::Written> = None;
    let mut test = Value::Null;

    step(emit, log, "freellmapi", async || {
        fla::ensure_running(&st, log).await?;
        let token = fla::login(&st).await?;
        unified = fla::unified_key(&token).await?;
        let added = fla::enable_keyless(&token).await?;
        let ps = fla::providers(&token).await?;
        let configured = ps
            .iter()
            .filter(|p| truthy(&p["configured"]) && p["kind"] == "chat" && num(&p["modelCount"]) > 0.0)
            .count();
        let extra = if added.is_empty() { String::new() } else { format!(" (+{})", added.join(", ")) };
        Ok(format!("{configured} providers active{extra}"))
    })
    .await?;

    step(emit, log, "catalog", async || {
        let roster = fla::models(&unified).await?;
        let pinned: Vec<String> =
            items(&st["opencode"]["pinned"]).iter().filter_map(|v| v.as_str().map(String::from)).collect();
        let p = models::plan(&roster, &pinned);
        if p.available == 0 {
            bail!("FreeLLMAPI has no usable models yet. Add a free provider key and try again.");
        }
        let detail = format!("{} of {} free models usable right now", p.available, p.total);
        picked = Some(p);
        Ok(detail)
    })
    .await?;
    let picked = picked.expect("catalog step sets the plan");

    step(emit, log, "omniroute", async || {
        let rt = omni::ensure_running(log).await?;
        Ok(format!("node {}", rt.version))
    })
    .await?;

    step(emit, log, "wire", async || {
        let wired = omni::ensure_free_llm_api_node(&unified, log).await?;
        let imported = omni::import_models(&wired["connectionId"]).await?;
        for combo in &picked.combos {
            omni::upsert_combo(combo).await?;
        }
        key = omni::ensure_api_key(&st["omniroute"]).await?;
        state::update("omniroute", merge(&wired, &json!({ "apiKey": key["apiKey"], "apiKeyId": key["apiKeyId"] })))?;
        let names: Vec<&str> = picked.combos.iter().map(|c| text(&c["name"])).collect();
        Ok(format!("{} models imported, combos: {}", imported.len(), names.join(", ")))
    })
    .await?;

    step(emit, log, "opencode", async || {
        let w = oc::write_provider(
            text(&key["apiKey"]),
            &picked.opencode_models,
            picked.default_model,
            picked.small_model,
        )?;
        let shadows = oc::overriding_files();
        if !shadows.is_empty() {
            let list: Vec<String> = shadows.iter().map(|f| f.display().to_string()).collect();
            log(&format!(
                "⚠ These files also define provider \"omniroute\" and may override Freeway: {}",
                list.join(", ")
            ));
        }
        if let Some(b) = &w.backup {
            log(&format!("Previous OpenCode config saved to {}", b.display()));
        }
        if oc::status().await["installed"] != true {
            log("⚠ OpenCode is not installed yet; the config is ready for when it is.");
        }
        let detail = format!("{} models, default {}", picked.opencode_models.len(), w.model);
        written = Some(w);
        Ok(detail)
    })
    .await?;
    let written = written.expect("opencode step writes the config");

    if skip_test {
        emit(Event::Step { id: "test".into(), status: "skip".into(), detail: None });
    } else {
        step(emit, log, "test", async || {
            test = omni::chat_test(text(&key["apiKey"]), picked.default_model).await?;
            Ok(format!("answered in {:.1}s via {}", num(&test["ms"]) / 1000.0, text(&test["servedBy"])))
        })
        .await?;
    }

    let summary = json!({
        "at": now_iso(),
        "available": picked.available,
        "total": picked.total,
        "autoContext": picked.auto_ctx,
        "listed": picked.listed,
        "combos": picked.combos.iter().map(|c| json!({
            "name": c["name"], "label": c["displayName"], "context": c["context_length"], "models": c["models"],
        })).collect::<Vec<_>>(),
        "model": written.model,
        "test": test,
    });
    state::update("opencode", json!({ "lastSync": summary }))?;
    Ok(summary)
}

/// Fast, read-only health of every piece, for the dashboard header.
pub async fn status() -> Value {
    let st = state::load();
    let (docker, container, fla_up, omni_up, oc, rt) = tokio::join!(
        fla::docker_status(),
        fla::container_state(),
        fla::is_serving(),
        omni::is_serving(),
        oc::status(),
        crate::run::find_node_runtime(),
    );
    let node = match rt {
        Some(rt) => json!({ "ok": true, "version": rt.version, "bin": rt.node, "omniroute": rt.omniroute.is_some() }),
        None => json!({ "ok": false }),
    };
    json!({
        "docker": docker,
        "node": node,
        "freellmapi": { "container": container, "serving": fla_up, "url": P.fla_url() },
        "omniroute": { "serving": omni_up, "url": P.omni_url() },
        "opencode": oc,
        "lastSync": st["opencode"]["lastSync"],
    })
}

async fn fla_token() -> Result<String> {
    let st = state::load_with_secrets()?;
    if !fla::is_serving().await {
        bail!("FreeLLMAPI is not running. Press \"Set up\" first.");
    }
    fla::login(&st).await
}

pub async fn provider_list() -> Result<Value> {
    let token = fla_token().await?;
    Ok(providers::decorate(&fla::providers(&token).await?))
}

/// `{status, platform}`. A key the provider rejects is removed again.
pub async fn add_provider_key(platform: &str, key: &str) -> Result<Value> {
    let token = fla_token().await?;
    let saved = fla::add_key(&token, platform, key.trim()).await?;
    if saved["id"].is_null() {
        let status = if saved["status"].is_null() { json!("unknown") } else { saved["status"].clone() };
        return Ok(json!({ "status": status, "platform": platform }));
    }
    let check = fla::check_key(&token, &saved["id"]).await?;
    if check["status"] == "invalid" {
        fla::remove_key(&token, &saved["id"]).await?;
        let why = check["error"].as_str().filter(|s| !s.is_empty()).map(|e| format!(" ({e})")).unwrap_or_default();
        return Err(anyhow!("The provider rejected that key{why}. Nothing was saved."));
    }
    Ok(json!({ "status": check["status"], "platform": platform }))
}

/// `{removed}`: how many keys for this platform were deleted.
pub async fn remove_provider_keys(platform: &str) -> Result<Value> {
    let token = fla_token().await?;
    let keys: Vec<Value> = fla::list_keys(&token).await?.into_iter().filter(|k| k["platform"] == platform).collect();
    for k in &keys {
        fla::remove_key(&token, &k["id"]).await?;
    }
    Ok(json!({ "removed": keys.len() }))
}

pub async fn stop_all() {
    tokio::join!(fla::stop(), omni::stop());
}

/// Login details for FreeLLMAPI's own dashboard, for power users.
pub fn dashboard_login() -> Result<Value> {
    let st = state::load_with_secrets()?;
    Ok(
        json!({ "url": P.fla_url(), "email": st["freellmapi"]["adminEmail"], "password": st["freellmapi"]["adminPassword"] }),
    )
}

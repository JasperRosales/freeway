//! Turning FreeLLMAPI's roster into what OpenCode should see: a few combos plus
//! the strongest tool-capable models, each sized to its real context window so
//! OpenCode compacts before a provider rejects the prompt.

use std::collections::HashSet;
use std::sync::LazyLock;

use regex::Regex;
use serde_json::{Map, Value, json};

use crate::json::{items, number, text, truthy};
use crate::paths::{COMBO_FAST_NAME, COMBO_NAME, OMNI_NODE_PREFIX};

const MIN_CODING_CONTEXT: f64 = 32_768.0;
const LONG_CONTEXT: f64 = 400_000.0;
const MAX_LISTED: usize = 12;

// Role-play, safety-classifier and OCR fine-tunes are useless for coding.
static NOT_FOR_CODING: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)guard|uncensored|heretic|abliterat|(^|[-_.])rp([-_.]|$)|roleplay|stheno|nymph|ocr|embed")
        .expect("valid regex")
});
static SIZE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)(?:^|[-_.])(\d+(?:\.\d+)?)b(?:$|[-_.])").expect("valid regex"));

fn has_tools(m: &Value) -> bool {
    items(&m["supported_parameters"]).iter().any(|p| p == "tools")
}

/// `m.context_window ?? m.context_length`, as the original JSON value.
fn ctx_value(m: &Value) -> Value {
    let w = &m["context_window"];
    if w.is_null() { m["context_length"].clone() } else { w.clone() }
}

fn ctx_of(m: &Value) -> Option<f64> {
    ctx_value(m).as_f64()
}

/// Parameter count in billions parsed from an id like `qwen3.5-9b`.
fn size_b(id: &str) -> Option<f64> {
    SIZE.captures(id).and_then(|c| c[1].parse().ok())
}

fn is_virtual(id: &str) -> bool {
    id == "auto" || id == "fusion" || id.starts_with("auto:") || id.starts_with("claude-")
}

/// Reserve room for the reply: a quarter of the window, capped at 32k.
pub fn output_limit(context: f64) -> Value {
    number((context / 4.0).floor().clamp(4096.0, 32_768.0))
}

fn id(m: &Value) -> &str {
    text(&m["id"])
}

/// Pick the models worth listing in OpenCode, best first. FreeLLMAPI already
/// orders /v1/models by its own quality ranking, so order is preserved.
pub fn coding_models(roster: &[Value]) -> Vec<&Value> {
    roster
        .iter()
        .filter(|m| {
            if is_virtual(id(m)) || m["available"] == false || !has_tools(m) {
                return false;
            }
            match ctx_of(m) {
                Some(c) if c != 0.0 && c >= MIN_CODING_CONTEXT => {}
                _ => return false,
            }
            if size_b(id(m)).is_some_and(|s| s < 7.0) {
                return false;
            }
            !NOT_FOR_CODING.is_match(id(m))
        })
        .collect()
}

pub struct Plan {
    pub auto_ctx: Value,
    pub combos: Vec<Value>,
    pub listed: Vec<Value>,
    pub available: usize,
    pub total: usize,
    pub opencode_models: Map<String, Value>,
    pub default_model: &'static str,
    pub small_model: &'static str,
}

/// Everything the pipeline needs to write combos and the OpenCode config.
pub fn plan(roster: &[Value], pinned: &[String]) -> Plan {
    let auto = roster.iter().find(|m| id(m) == "auto");
    let auto_ctx = auto.map(ctx_value).filter(truthy).unwrap_or_else(|| json!(65_536));
    let auto_num = auto_ctx.as_f64().unwrap_or(65_536.0);
    let coding = coding_models(roster);
    let pinned_set: HashSet<&str> = pinned.iter().map(String::as_str).collect();
    let mut listed: Vec<&Value> = coding.iter().copied().filter(|m| pinned_set.contains(id(m))).collect();
    listed.extend(coding.iter().copied().filter(|m| !pinned_set.contains(id(m))));
    listed.truncate(MAX_LISTED.max(pinned.len()));
    let long: Vec<&Value> =
        coding.iter().copied().filter(|m| ctx_of(m).is_some_and(|c| c >= LONG_CONTEXT)).take(6).collect();
    let fla = |id: &str| format!("{OMNI_NODE_PREFIX}/{id}");

    let mut combos = vec![
        json!({
            "name": COMBO_NAME,
            "displayName": "Free auto (smartest available)",
            "description": "Freeway: FreeLLMAPI smart routing, then any available free model.",
            "strategy": "priority",
            "models": [fla("auto:smart"), fla("auto")],
            "context_length": auto_ctx,
        }),
        json!({
            "name": COMBO_FAST_NAME,
            "displayName": "Free fast",
            "description": "Freeway: fastest available free model (titles, summaries).",
            "strategy": "priority",
            "models": [fla("auto:fast"), fla("auto")],
            "context_length": auto_ctx,
        }),
    ];
    if !long.is_empty() {
        let min = long.iter().filter_map(|m| ctx_of(m)).fold(f64::INFINITY, f64::min);
        combos.push(json!({
            "name": "free-long",
            "displayName": "Free long context",
            "description": "Freeway: free models with very large context windows.",
            "strategy": "context-optimized",
            "models": long.iter().map(|m| fla(id(m))).collect::<Vec<_>>(),
            "context_length": number(min),
        }));
    }

    let mut opencode_models = Map::new();
    for c in &combos {
        let ctx = c["context_length"].as_f64().unwrap_or(auto_num);
        opencode_models.insert(
            text(&c["name"]).to_string(),
            json!({ "name": c["displayName"], "tool_call": true, "limit": { "context": c["context_length"], "output": output_limit(ctx) } }),
        );
    }
    let name_of = |m: &Value| if truthy(&m["name"]) { m["name"].clone() } else { m["id"].clone() };
    for m in &listed {
        let label = format!("{} (free)", text(&name_of(m)));
        opencode_models.insert(
            fla(id(m)),
            json!({ "name": label, "tool_call": true, "limit": { "context": ctx_value(m), "output": output_limit(ctx_of(m).unwrap_or(0.0)) } }),
        );
    }

    Plan {
        listed: listed.iter().map(|m| json!({ "id": m["id"], "name": name_of(m), "context": ctx_value(m) })).collect(),
        available: roster.iter().filter(|m| m["available"] != false && !is_virtual(id(m))).count(),
        total: roster.iter().filter(|m| !is_virtual(id(m))).count(),
        auto_ctx,
        combos,
        opencode_models,
        default_model: COMBO_NAME,
        small_model: COMBO_FAST_NAME,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn model(id: &str, ctx: u64, tools: bool) -> Value {
        json!({ "id": id, "name": id.to_uppercase(), "context_window": ctx, "supported_parameters": if tools { vec!["tools"] } else { vec![] } })
    }

    #[test]
    fn picks_coding_models() {
        let roster = vec![
            json!({ "id": "auto", "context_window": 131_072 }),
            model("big-coder-70b", 131_072, true),
            model("tiny-3b", 131_072, true),
            model("no-tools", 131_072, false),
            model("short", 8_192, true),
            model("llama-guard-4", 131_072, true),
            model("gemini-flash", 1_000_000, true),
            json!({ "id": "gone", "available": false, "context_window": 131_072, "supported_parameters": ["tools"] }),
        ];
        let p = plan(&roster, &[]);
        let ids: Vec<&str> = p.listed.iter().map(|m| m["id"].as_str().unwrap()).collect();
        assert_eq!(ids, ["big-coder-70b", "gemini-flash"]);
        assert_eq!(p.auto_ctx, json!(131_072));
        assert_eq!(p.available, 6);
        assert_eq!(p.total, 7);
        assert_eq!(p.combos.len(), 3);
        assert_eq!(p.combos[2]["context_length"], json!(1_000_000));
        assert_eq!(p.opencode_models["free-auto"]["limit"], json!({ "context": 131_072, "output": 32_768 }));
        assert_eq!(p.opencode_models["fla/big-coder-70b"]["name"], "BIG-CODER-70B (free)");
    }

    #[test]
    fn pinned_models_come_first() {
        let roster = vec![model("a-70b", 65_536, true), model("b-70b", 65_536, true)];
        let p = plan(&roster, &["b-70b".to_string()]);
        assert_eq!(p.listed[0]["id"], "b-70b");
        assert_eq!(p.auto_ctx, json!(65_536));
        assert_eq!(p.combos.len(), 2);
    }

    #[test]
    fn output_limits() {
        assert_eq!(output_limit(8_000.0), json!(4096));
        assert_eq!(output_limit(65_536.0), json!(16_384));
        assert_eq!(output_limit(1_000_000.0), json!(32_768));
    }
}

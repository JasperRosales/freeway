//! Free-tier providers worth a one-time signup, with where to get the key.
//! FreeLLMAPI decides which models each key unlocks; this list only supplies
//! the human bits (signup page, what the key looks like, why bother).

use std::collections::HashSet;

use serde_json::{Value, json};

use crate::json::{merge, num, text, truthy};

pub struct Signup {
    pub platform: &'static str,
    pub url: &'static str,
    pub hint: &'static str,
    pub example: &'static str,
}

const fn s(platform: &'static str, url: &'static str, hint: &'static str, example: &'static str) -> Signup {
    Signup { platform, url, hint, example }
}

pub const SIGNUP: &[Signup] = &[
    s("google", "https://aistudio.google.com/apikey", "Gemini Flash models with 1M context", "AIza…"),
    s("nvidia", "https://build.nvidia.com/settings/api-keys", "NIM: GLM, Kimi, DeepSeek, Qwen, Nemotron", "nvapi-…"),
    s("groq", "https://console.groq.com/keys", "Very fast Llama, Qwen and GPT-OSS", "gsk_…"),
    s("cerebras", "https://cloud.cerebras.ai", "Fast inference, generous daily tokens", "csk-…"),
    s("openrouter", "https://openrouter.ai/keys", "The :free model family", "sk-or-…"),
    s("mistral", "https://console.mistral.ai/api-keys/", "Mistral and Codestral free tier", ""),
    s(
        "cloudflare",
        "https://dash.cloudflare.com/profile/api-tokens",
        "Workers AI daily allowance. Paste as accountId:apiToken",
        "accountId:token",
    ),
    s("cohere", "https://dashboard.cohere.com/api-keys", "Command models (trial key)", ""),
    s("zhipu", "https://z.ai/manage-apikey/apikey-list", "GLM Flash models", ""),
    s("huggingface", "https://huggingface.co/settings/tokens", "HF inference router monthly credits", "hf_…"),
    s("llm7", "https://llm7.io", "Higher limits than anonymous use", ""),
];

fn signup(platform: &str) -> Option<(usize, &'static Signup)> {
    SIGNUP.iter().enumerate().find(|(_, s)| s.platform == platform)
}

/// Merge FreeLLMAPI's provider list with the signup info. Keyed chat providers
/// that unlock at least one model, the recommended ones first.
pub fn decorate(fla_providers: &[Value]) -> Value {
    let platform = |p: &Value| text(&p["platform"]).to_string();
    let is_chat = |p: &Value| p["kind"] == "chat";
    let count = |p: &Value| num(&p["modelCount"]);
    let known: HashSet<String> = fla_providers.iter().map(platform).collect();
    let keyed: Vec<&Value> = fla_providers
        .iter()
        .filter(|p| is_chat(p) && !truthy(&p["keyless"]) && (count(p) > 0.0 || signup(&platform(p)).is_some()))
        .collect();
    let rank = |p: &Value| match signup(&platform(p)) {
        Some((i, _)) => i as f64,
        None => 1000.0 - count(p).min(999.0),
    };

    let mut recommended: Vec<&Value> = keyed.iter().copied().filter(|p| signup(&platform(p)).is_some()).collect();
    recommended.sort_by(|a, b| rank(a).total_cmp(&rank(b)));
    let recommended: Vec<Value> = recommended
        .into_iter()
        .map(|p| {
            let (_, s) = signup(&platform(p)).expect("filtered");
            merge(p, &json!({ "url": s.url, "hint": s.hint, "example": s.example, "recommended": true }))
        })
        .collect();

    let mut others: Vec<&Value> =
        keyed.iter().copied().filter(|p| signup(&platform(p)).is_none() && count(p) > 0.0).collect();
    others.sort_by(|a, b| count(b).total_cmp(&count(a)));
    let others: Vec<Value> = others
        .into_iter()
        .map(|p| {
            merge(p, &json!({ "url": null, "hint": format!("{} free models", p["modelCount"]), "recommended": false }))
        })
        .collect();

    let keyless: Vec<Value> = fla_providers
        .iter()
        .filter(|p| truthy(&p["keyless"]) && is_chat(p) && count(p) > 0.0)
        .map(|p| json!({ "platform": p["platform"], "name": p["name"], "configured": p["configured"], "modelCount": p["modelCount"] }))
        .collect();

    json!({ "recommended": recommended, "others": others, "keyless": keyless, "known": known.len() })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sorts_and_decorates() {
        let ps = vec![
            json!({ "platform": "groq", "name": "Groq", "kind": "chat", "modelCount": 5, "configured": false }),
            json!({ "platform": "google", "name": "Google", "kind": "chat", "modelCount": 3, "configured": true }),
            json!({ "platform": "other", "name": "Other", "kind": "chat", "modelCount": 9 }),
            json!({ "platform": "small", "name": "Small", "kind": "chat", "modelCount": 2 }),
            json!({ "platform": "kilo", "name": "Kilo", "kind": "chat", "modelCount": 4, "keyless": true, "configured": true }),
            json!({ "platform": "embed", "name": "Embed", "kind": "embedding", "modelCount": 4 }),
        ];
        let d = decorate(&ps);
        let names = |k: &str| {
            d[k].as_array().unwrap().iter().map(|p| p["platform"].as_str().unwrap().to_string()).collect::<Vec<_>>()
        };
        assert_eq!(names("recommended"), ["google", "groq"]);
        assert_eq!(names("others"), ["other", "small"]);
        assert_eq!(names("keyless"), ["kilo"]);
        assert_eq!(d["others"][0]["hint"], "9 free models");
        assert_eq!(d["recommended"][0]["url"], "https://aistudio.google.com/apikey");
        assert_eq!(d["known"], 6);
    }
}

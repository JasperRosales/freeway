//! OpenCode: merge an `omniroute` provider into ~/.config/opencode/opencode.json
//! without touching anything else in it (MCP servers, other providers, agents).
//! The previous file is backed up first.

use std::fs;
use std::path::{Path, PathBuf};

use anyhow::Result;
use serde_json::{Map, Value, json};

use crate::json::{entries, text, truthy};
use crate::paths::{OPENCODE_PROVIDER_ID, P};
use crate::run::{RunOpts, run, which};
use crate::state::{ensure_dir, open_private, write_secret_file};

/// Remove // and /* */ comments and trailing commas outside strings.
pub fn strip_jsonc(input: &str) -> String {
    let chars: Vec<char> = input.chars().collect();
    let mut out = String::with_capacity(input.len());
    let mut in_str = false;
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        let n = chars.get(i + 1).copied();
        if in_str {
            out.push(c);
            if c == '\\' {
                if let Some(n) = n {
                    out.push(n);
                }
                i += 1;
            } else if c == '"' {
                in_str = false;
            }
        } else if c == '"' {
            in_str = true;
            out.push(c);
        } else if c == '/' && n == Some('/') {
            while i < chars.len() && chars[i] != '\n' {
                i += 1;
            }
            out.push('\n');
        } else if c == '/' && n == Some('*') {
            i += 2;
            while i < chars.len() && !(chars[i] == '*' && chars.get(i + 1) == Some(&'/')) {
                i += 1;
            }
            i += 1;
        } else {
            out.push(c);
        }
        i += 1;
    }
    let trailing = regex::Regex::new(r",(\s*[}\]])").expect("valid regex");
    trailing.replace_all(&out, "$1").into_owned()
}

/// A config file's data (`{}` when missing or empty) and its raw text.
pub fn read_config(file: &Path) -> Result<(Value, Option<String>)> {
    if !file.exists() {
        return Ok((json!({}), None));
    }
    let raw = fs::read_to_string(file)?;
    if raw.trim().is_empty() {
        return Ok((json!({}), Some(raw)));
    }
    let data = match serde_json::from_str(&raw) {
        Ok(v) => v,
        Err(_) => serde_json::from_str(&strip_jsonc(&raw))?,
    };
    Ok((data, Some(raw)))
}

fn backup(raw: &str) -> Result<PathBuf> {
    ensure_dir(&P.backup_dir)?;
    let stamp = crate::now_iso().replace([':', '.'], "-");
    let dest = P.backup_dir.join(format!("opencode-{stamp}.json"));
    std::io::Write::write_all(&mut open_private(&dest, false)?, raw.as_bytes())?;
    let mut old: Vec<String> = fs::read_dir(&P.backup_dir)?
        .flatten()
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .filter(|f| f.starts_with("opencode-"))
        .collect();
    old.sort();
    let extra = old.len().saturating_sub(10);
    for f in &old[..extra] {
        let _ = fs::remove_file(P.backup_dir.join(f));
    }
    Ok(dest)
}

pub struct Written {
    pub file: PathBuf,
    pub changed: bool,
    pub backup: Option<PathBuf>,
    pub model: String,
}

/// Write the provider block. Keeps the user's chosen model when it is still an
/// omniroute model we list; otherwise points OpenCode at the default combo.
pub fn write_provider(
    api_key: &str,
    models: &Map<String, Value>,
    default_model: &str,
    small_model: &str,
) -> Result<Written> {
    let file = P.opencode_config.clone();
    let (data, raw) = read_config(&file)?;
    let id = OPENCODE_PROVIDER_ID;

    // Same key order as `{ $schema, ...data }` in JavaScript.
    let mut next = Map::new();
    next.insert("$schema".into(), json!("https://opencode.ai/config.json"));
    for (k, v) in entries(&data) {
        next.insert(k, v);
    }
    let old = &data["provider"][id];
    let mut options = entries(&old["options"]);
    options.insert("baseURL".into(), json!(format!("{}/v1", P.omni_url())));
    options.insert("apiKey".into(), json!(api_key));
    let mut block = entries(old);
    block.insert("npm".into(), json!("@ai-sdk/openai-compatible"));
    block.insert("name".into(), json!("OmniRoute (free models)"));
    block.insert("options".into(), Value::Object(options));
    block.insert("models".into(), Value::Object(models.clone()));
    let mut provider = entries(&data["provider"]);
    provider.insert(id.into(), Value::Object(block));
    next.insert("provider".into(), Value::Object(provider));

    let prefix = format!("{id}/");
    let keep =
        |r: &Value| r.as_str().and_then(|s| s.strip_prefix(&prefix)).is_some_and(|m| models.get(m).is_some_and(truthy));
    let model = if keep(&data["model"]) { data["model"].clone() } else { json!(format!("{id}/{default_model}")) };
    let small =
        if keep(&data["small_model"]) { data["small_model"].clone() } else { json!(format!("{id}/{small_model}")) };
    next.insert("model".into(), model.clone());
    next.insert("small_model".into(), small);

    let out = format!("{}\n", serde_json::to_string_pretty(&Value::Object(next))?);
    let model = text(&model).to_string();
    if raw.as_deref() == Some(out.as_str()) {
        return Ok(Written { file, changed: false, backup: None, model });
    }
    let saved = match raw.as_deref() {
        Some(r) if !r.is_empty() => Some(backup(r)?),
        _ => None,
    };
    write_secret_file(&file, &out)?;
    Ok(Written { file, changed: true, backup: saved, model })
}

/// Other OpenCode config files that would override our provider block.
pub fn overriding_files() -> Vec<PathBuf> {
    [
        P.config_home.join("opencode").join("opencode.jsonc"),
        P.config_home.join("opencode").join("config.json"),
        P.home.join("opencode.json"),
        P.home.join("opencode.jsonc"),
    ]
    .into_iter()
    .filter(|f| read_config(f).is_ok_and(|(d, _)| truthy(&d["provider"][OPENCODE_PROVIDER_ID])))
    .collect()
}

/// `{installed: false}` or `{installed, bin, version, configured, model}`.
pub async fn status() -> Value {
    let Some(bin) = which("opencode") else { return json!({ "installed": false }) };
    let r = run(&bin, &["--version"], RunOpts::timeout(20)).await;
    let (configured, model) = match read_config(&P.opencode_config) {
        Ok((data, _)) => (truthy(&data["provider"][OPENCODE_PROVIDER_ID]["options"]["apiKey"]), data["model"].clone()),
        Err(_) => (false, Value::Null),
    };
    json!({
        "installed": true,
        "bin": bin,
        "version": r.stdout.trim().lines().last().unwrap_or(""),
        "configured": configured,
        "model": model,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strips_comments_and_trailing_commas() {
        let src = "{\n  // a comment\n  \"a\": \"x // not a comment\", /* block */\n  \"b\": [1, 2,],\n}";
        let v: Value = serde_json::from_str(&strip_jsonc(src)).unwrap();
        assert_eq!(v, json!({ "a": "x // not a comment", "b": [1, 2] }));
    }

    #[test]
    fn keeps_escaped_quotes() {
        let v: Value = serde_json::from_str(&strip_jsonc(r#"{"a": "say \"hi\" // ok"}"#)).unwrap();
        assert_eq!(v["a"], r#"say "hi" // ok"#);
    }
}

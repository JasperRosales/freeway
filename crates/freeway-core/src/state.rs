//! Freeway's own state: generated secrets and what the last sync produced.
//! Stored 0600 in ~/.config/freeway because it holds the FreeLLMAPI encryption
//! key, its admin password and the OmniRoute API key OpenCode uses.

use std::fs;
use std::io::{self, Write};
use std::path::Path;

use anyhow::Result;
use base64::Engine;
use serde_json::{Map, Value, json};

use crate::json::{entries, merge, truthy};
use crate::paths::P;

pub fn ensure_dir(dir: &Path) -> io::Result<()> {
    let mut b = fs::DirBuilder::new();
    b.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut b, 0o700);
    b.create(dir)
}

/// Open a file for writing, created 0600 on Unix.
pub fn open_private(file: &Path, append: bool) -> io::Result<fs::File> {
    let mut o = fs::OpenOptions::new();
    o.create(true);
    if append {
        o.append(true)
    } else {
        o.write(true).truncate(true)
    };
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut o, 0o600);
    o.open(file)
}

/// Write a file atomically, readable only by its owner.
pub fn write_secret_file(file: &Path, text: &str) -> io::Result<()> {
    if let Some(dir) = file.parent() {
        ensure_dir(dir)?;
    }
    let tmp = file.with_file_name(format!(
        "{}.{}.tmp",
        file.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default(),
        std::process::id()
    ));
    open_private(&tmp, false)?.write_all(text.as_bytes())?;
    fs::rename(&tmp, file)?;
    #[cfg(unix)]
    fs::set_permissions(file, std::os::unix::fs::PermissionsExt::from_mode(0o600))?;
    Ok(())
}

/// The saved state, or an empty object when there is none.
pub fn load() -> Value {
    fs::read_to_string(&P.state_file)
        .ok()
        .and_then(|t| serde_json::from_str::<Value>(&t).ok())
        .filter(Value::is_object)
        .unwrap_or_else(|| json!({}))
}

pub fn save(state: &Value) -> Result<()> {
    write_secret_file(&P.state_file, &format!("{}\n", serde_json::to_string_pretty(state)?))?;
    Ok(())
}

fn random_bytes(n: usize) -> Vec<u8> {
    let mut buf = vec![0u8; n];
    getrandom::fill(&mut buf).expect("the system random source failed");
    buf
}

/// Load the state, generating any secret that does not exist yet.
pub fn load_with_secrets() -> Result<Value> {
    let mut state = load();
    let mut changed = false;
    let root = state.as_object_mut().expect("state is an object");
    let fla = root.entry("freellmapi").or_insert_with(|| json!({}));
    if !fla.is_object() {
        *fla = json!({});
    }
    let fla = fla.as_object_mut().expect("object");
    let mut fill = |key: &str, make: &dyn Fn() -> String| {
        if !truthy(fla.get(key).unwrap_or(&Value::Null)) {
            fla.insert(key.into(), Value::String(make()));
            changed = true;
        }
    };
    fill("encryptionKey", &|| random_bytes(32).iter().map(|b| format!("{b:02x}")).collect());
    fill("adminEmail", &|| "freeway@localhost.dev".into());
    fill("adminPassword", &|| base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(random_bytes(24)));
    for section in ["omniroute", "opencode"] {
        let v = root.entry(section).or_insert_with(|| json!({}));
        if v.is_null() {
            *v = json!({});
        }
    }
    if changed {
        save(&state)?;
    }
    Ok(state)
}

/// Shallow-merge a patch into one section and save.
pub fn update(section: &str, patch: Value) -> Result<Value> {
    let mut state = load();
    let root: &mut Map<String, Value> = state.as_object_mut().expect("state is an object");
    let current = root.get(section).cloned().unwrap_or(Value::Null);
    root.insert(section.into(), merge(&Value::Object(entries(&current)), &patch));
    save(&state)?;
    Ok(state)
}

//! Headless Freeway: the same pipeline the window runs.
//!
//! ```text
//! freeway up [--no-test]     set up / re-sync everything
//! freeway status             what is running and what OpenCode uses
//! freeway providers          free providers you can add keys for
//! freeway add-key <platform> read a key from stdin (or prompt) and add it
//! freeway remove-key <platform>
//! freeway stop               stop FreeLLMAPI and OmniRoute
//! freeway gui                open the window
//! ```

use std::io::{IsTerminal, Read};

use anyhow::{Result, anyhow, bail};
use serde_json::Value;

use crate::json::{items, num, text, truthy};
use crate::pipeline::{self, Event};

fn color(code: u8, s: &str) -> String {
    if std::io::stdout().is_terminal() { format!("\x1b[{code}m{s}\x1b[0m") } else { s.to_string() }
}

fn mark(status: &str) -> String {
    match status {
        "ok" => color(32, "✔"),
        "fail" => color(31, "✖"),
        "skip" => color(90, "–"),
        _ => color(36, "…"),
    }
}

/// 65536 → "65,536", as toLocaleString() prints it in English.
fn grouped(v: &Value) -> String {
    let n = num(v).round() as i64;
    let digits = n.unsigned_abs().to_string();
    let mut out = String::new();
    for (i, c) in digits.chars().enumerate() {
        if i > 0 && (digits.len() - i).is_multiple_of(3) {
            out.push(',');
        }
        out.push(c);
    }
    if n < 0 { format!("-{out}") } else { out }
}

fn read_secret(prompt: &str) -> Result<String> {
    if !std::io::stdin().is_terminal() {
        let mut data = String::new();
        std::io::stdin().read_to_string(&mut data)?;
        return Ok(data.trim().to_string());
    }
    Ok(rpassword::prompt_password(prompt)?.trim().to_string())
}

async fn up(args: &[String]) -> Result<()> {
    let emit = |e: Event| match e {
        Event::Log { line } if !line.starts_with('✔') && !line.starts_with('✖') => {
            println!("{}", color(90, &format!("   {line}")))
        }
        Event::Step { id, status, detail } if status != "run" => {
            let detail = detail.map(|d| color(90, &format!(" — {d}"))).unwrap_or_default();
            println!("{} {}{detail}", mark(&status), pipeline::label(&id));
        }
        _ => {}
    };
    let summary = pipeline::setup(&emit, args.iter().any(|a| a == "--no-test")).await?;
    println!("\nOpenCode default model: {}", color(1, text(&summary["model"])));
    println!("Context for free-auto: {} tokens", grouped(&summary["autoContext"]));
    println!("Run `opencode` in any project folder.");
    Ok(())
}

async fn status() -> Result<()> {
    let s = pipeline::status().await;
    let yn = |v: &Value| if truthy(v) { color(32, "up") } else { color(31, "down") };
    let docker = if truthy(&s["docker"]["ok"]) {
        color(32, text(&s["docker"]["version"]))
    } else {
        color(31, text(&s["docker"]["reason"]))
    };
    println!("Docker      {docker}");
    let node = &s["node"];
    if truthy(&node["ok"]) {
        let note = if truthy(&node["omniroute"]) { "" } else { ", OmniRoute not installed yet" };
        println!("Node.js     {} {}{note}", color(32, text(&node["version"])), color(90, text(&node["bin"])));
    } else {
        println!(
            "Node.js     {}",
            color(31, "no Node.js 22.22.2+ or 24+ found (OmniRoute needs it): https://nodejs.org")
        );
    }
    let fla = &s["freellmapi"];
    println!("FreeLLMAPI  {} ({}) {}", yn(&fla["serving"]), text(&fla["container"]), text(&fla["url"]));
    println!("OmniRoute   {} {}", yn(&s["omniroute"]["serving"]), text(&s["omniroute"]["url"]));
    let oc = &s["opencode"];
    let installed =
        if truthy(&oc["installed"]) { text(&oc["version"]).to_string() } else { color(31, "not installed") };
    let configured =
        if truthy(&oc["configured"]) { format!(", model {}", text(&oc["model"])) } else { ", not configured".into() };
    println!("OpenCode    {installed}{configured}");
    let sync = &s["lastSync"];
    if truthy(sync) {
        println!("Last sync   {}: {} free models usable", text(&sync["at"]), sync["available"]);
    }
    Ok(())
}

async fn providers() -> Result<()> {
    let p = pipeline::provider_list().await?;
    let on: Vec<&str> = p["keyless"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|k| truthy(&k["configured"]))
        .map(|k| text(&k["name"]))
        .collect();
    println!("Keyless (already on): {}", if on.is_empty() { "none".to_string() } else { on.join(", ") });
    println!("\nAdd a free key with: freeway add-key <platform>\n");
    for r in items(&p["recommended"]).iter().chain(items(&p["others"]).iter()) {
        let state = if truthy(&r["configured"]) { color(32, "added ") } else { "      ".into() };
        let url = r["url"]
            .as_str()
            .filter(|u| !u.is_empty())
            .map(|u| format!("\n        {}", color(36, u)))
            .unwrap_or_default();
        println!("{state} {:<14} {:<26} {}{url}", text(&r["platform"]), text(&r["name"]), color(90, text(&r["hint"])));
    }
    Ok(())
}

/// Open the window: the `freeway-app` program next to this one.
fn gui() -> Result<()> {
    let me = std::env::current_exe()?;
    let name = if cfg!(windows) { "freeway-app.exe" } else { "freeway-app" };
    let app = me.with_file_name(name);
    if !app.exists() {
        bail!("The Freeway window ({}) is not installed next to this command.", app.display());
    }
    let mut cmd = std::process::Command::new(&app);
    cmd.stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null());
    #[cfg(unix)]
    std::os::unix::process::CommandExt::process_group(&mut cmd, 0);
    cmd.spawn()?;
    Ok(())
}

async fn dispatch(args: Vec<String>) -> Result<()> {
    let cmd = args.first().map(String::as_str).unwrap_or("up");
    let rest = args.get(1..).unwrap_or_default();
    match cmd {
        "--version" | "version" => println!("{}", env!("CARGO_PKG_VERSION")),
        "up" => up(rest).await?,
        "status" => status().await?,
        "providers" => providers().await?,
        "gui" => gui()?,
        "add-key" => {
            let platform = rest.first().ok_or_else(|| anyhow!("usage: freeway add-key <platform>"))?;
            let key = read_secret(&format!("API key for {platform}: "))?;
            if key.is_empty() {
                bail!("No key given.");
            }
            let r = pipeline::add_provider_key(platform, &key).await?;
            println!(
                "Added {platform} (health: {}). Run \"freeway up\" to refresh OpenCode's model list.",
                text(&r["status"])
            );
        }
        "remove-key" => {
            let platform = rest.first().ok_or_else(|| anyhow!("usage: freeway remove-key <platform>"))?;
            let r = pipeline::remove_provider_keys(platform).await?;
            println!("Removed {} key(s) for {platform}.", r["removed"]);
        }
        "stop" => {
            pipeline::stop_all().await;
            println!("Stopped.");
        }
        other => bail!("Unknown command \"{other}\". Try: up, status, providers, add-key, remove-key, stop, gui"),
    }
    Ok(())
}

/// Run the CLI with this process's arguments. Returns the exit code.
pub fn main() -> i32 {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let runtime = tokio::runtime::Builder::new_multi_thread().enable_all().build().expect("tokio runtime");
    match runtime.block_on(dispatch(args)) {
        Ok(()) => 0,
        Err(err) => {
            eprintln!("{}", color(31, &format!("✖ {err}")));
            1
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn groups_thousands() {
        assert_eq!(grouped(&json!(65_536)), "65,536");
        assert_eq!(grouped(&json!(1_000_000)), "1,000,000");
        assert_eq!(grouped(&json!(512)), "512");
    }
}

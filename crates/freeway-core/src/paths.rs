//! Where everything lives and which ports it uses. One place, so the CLI, the
//! window and the docs never disagree.

use std::env;
use std::path::PathBuf;
use std::sync::LazyLock;

// FreeLLMAPI runs in Docker, published on loopback only.
pub const FLA_IMAGE: &str = "ghcr.io/tashfeenahmed/freellmapi:latest";
pub const FLA_CONTAINER: &str = "freeway-freellmapi";
pub const FLA_VOLUME: &str = "freeway-freellmapi-data";

// Name of the custom provider node OmniRoute gets for FreeLLMAPI. OmniRoute
// exposes its models as `<prefix>/<model id>`.
pub const OMNI_NODE_NAME: &str = "FreeLLMAPI";
pub const OMNI_NODE_PREFIX: &str = "fla";
pub const OMNI_KEY_NAME: &str = "freeway-opencode";
pub const COMBO_NAME: &str = "free-auto";
pub const COMBO_FAST_NAME: &str = "free-fast";

pub const OPENCODE_PROVIDER_ID: &str = "omniroute";

pub struct Paths {
    pub home: PathBuf,
    pub config_home: PathBuf,
    pub data_home: PathBuf,
    pub app_dir: PathBuf,
    pub state_file: PathBuf,
    pub fla_env_file: PathBuf,
    pub backup_dir: PathBuf,
    pub log_file: PathBuf,
    pub fla_port: u16,
    /// OmniRoute's own default port; it also opens 20131/20132 for internals.
    pub omni_port: u16,
    pub omni_data_dir: PathBuf,
    pub opencode_config: PathBuf,
}

impl Paths {
    pub fn fla_url(&self) -> String {
        format!("http://127.0.0.1:{}", self.fla_port)
    }

    pub fn omni_url(&self) -> String {
        format!("http://127.0.0.1:{}", self.omni_port)
    }

    fn from_env() -> Self {
        let home = home_dir();
        let config_home = env_dir("XDG_CONFIG_HOME").unwrap_or_else(|| home.join(".config"));
        let data_home = env_dir("XDG_DATA_HOME").unwrap_or_else(|| home.join(".local").join("share"));
        let app_dir = config_home.join("freeway");
        Paths {
            state_file: app_dir.join("state.json"),
            fla_env_file: app_dir.join("freellmapi.env"),
            backup_dir: app_dir.join("backups"),
            log_file: app_dir.join("freeway.log"),
            fla_port: port("FREEWAY_FLA_PORT", 20140),
            omni_port: port("FREEWAY_OMNI_PORT", 20128),
            omni_data_dir: env_dir("DATA_DIR").unwrap_or_else(|| home.join(".omniroute")),
            opencode_config: config_home.join("opencode").join("opencode.json"),
            app_dir,
            data_home,
            config_home,
            home,
        }
    }
}

pub static P: LazyLock<Paths> = LazyLock::new(Paths::from_env);

#[allow(deprecated)] // home_dir is correct on every platform since Rust 1.85.
fn home_dir() -> PathBuf {
    env::home_dir().unwrap_or_else(|| PathBuf::from("."))
}

/// A directory from the environment, ignoring empty or blank values.
fn env_dir(name: &str) -> Option<PathBuf> {
    let value = env::var_os(name)?;
    let text = value.to_string_lossy();
    let trimmed = text.trim();
    (!trimmed.is_empty()).then(|| PathBuf::from(trimmed))
}

fn port(name: &str, default: u16) -> u16 {
    env::var(name).ok().and_then(|v| v.trim().parse::<u16>().ok()).filter(|p| *p != 0).unwrap_or(default)
}

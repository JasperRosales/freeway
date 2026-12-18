//! Freeway's engine, shared by the `freeway` CLI and the Freeway window.
//!
//! ```text
//! OpenCode ──► OmniRoute :20128 ──► FreeLLMAPI :20140 ──► free providers
//! ```

pub mod cli;
pub mod freellmapi;
pub mod http;
pub mod json;
pub mod models;
pub mod omniroute;
pub mod opencode;
pub mod paths;
pub mod pipeline;
pub mod providers;
pub mod run;
pub mod state;

pub use pipeline::Event;

/// The current time as JavaScript's `new Date().toISOString()` prints it.
pub fn now_iso() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

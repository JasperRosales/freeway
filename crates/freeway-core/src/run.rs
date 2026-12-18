//! Running external programs (docker, omniroute, opencode) and finding a Node
//! runtime new enough for OmniRoute, which refuses anything below 22.22.2.
//! Works on Linux and Windows: Windows needs PATHEXT-style lookups, and npm's
//! global prefix there is not the Node folder.

use std::collections::HashSet;
use std::env;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Mutex;
use std::time::Duration;

use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWriteExt, BufReader};
use tokio::process::Command;

use crate::paths::P;

pub const IS_WIN: bool = cfg!(windows);

/// Extensions `which` tries. Never the bare name on Windows: npm puts an
/// extensionless sh shim next to every `.cmd` one.
const EXTS: &[&str] = if IS_WIN { &[".exe", ".cmd", ".bat", ".com"] } else { &[""] };

#[derive(Debug, Clone)]
pub struct Output {
    pub code: i32,
    pub stdout: String,
    pub stderr: String,
}

pub type LineFn<'a> = &'a (dyn Fn(&str) + Send + Sync);

pub struct RunOpts<'a> {
    /// Variables to set on top of this process's environment.
    pub env: Vec<(OsString, OsString)>,
    /// Written to stdin, so secrets stay out of argv.
    pub input: Option<String>,
    pub timeout: Duration,
    pub cwd: Option<PathBuf>,
    pub on_line: Option<LineFn<'a>>,
}

impl Default for RunOpts<'_> {
    fn default() -> Self {
        RunOpts { env: Vec::new(), input: None, timeout: Duration::from_secs(120), cwd: None, on_line: None }
    }
}

impl RunOpts<'_> {
    pub fn timeout(secs: u64) -> Self {
        RunOpts { timeout: Duration::from_secs(secs), ..Default::default() }
    }
}

/// Hide the console window Windows would open for a console program.
#[cfg(windows)]
fn hide_window(cmd: &mut Command) {
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    cmd.creation_flags(CREATE_NO_WINDOW);
}
#[cfg(not(windows))]
fn hide_window(_cmd: &mut Command) {}

async fn pump(stream: Option<impl AsyncRead + Unpin>, on_line: Option<LineFn<'_>>) -> String {
    let Some(stream) = stream else { return String::new() };
    let mut reader = BufReader::new(stream);
    let mut all = Vec::new();
    let mut line = Vec::new();
    loop {
        line.clear();
        match reader.read_until(b'\n', &mut line).await {
            Ok(0) | Err(_) => break,
            Ok(_) => {
                all.extend_from_slice(&line);
                if let Some(f) = on_line {
                    let text = String::from_utf8_lossy(&line);
                    let text = text.trim_end_matches(['\n', '\r']);
                    if !text.is_empty() {
                        f(text);
                    }
                }
            }
        }
    }
    String::from_utf8_lossy(&all).into_owned()
}

/// Run a command and collect its output. Never fails: the caller inspects
/// `code`, which is -1 when the program could not start or was killed.
pub async fn run(cmd: impl AsRef<Path>, args: &[impl AsRef<std::ffi::OsStr>], opts: RunOpts<'_>) -> Output {
    let cmd = cmd.as_ref();
    let mut c = Command::new(cmd);
    c.args(args).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
    for (k, v) in &opts.env {
        c.env(k, v);
    }
    if let Some(dir) = &opts.cwd {
        c.current_dir(dir);
    }
    hide_window(&mut c);
    let mut child = match c.spawn() {
        Ok(child) => child,
        Err(err) => {
            let why = if err.kind() == std::io::ErrorKind::NotFound { "ENOENT".to_string() } else { err.to_string() };
            return Output { code: -1, stdout: String::new(), stderr: format!("spawn {} {why}", cmd.display()) };
        }
    };
    if let Some(mut stdin) = child.stdin.take() {
        if let Some(input) = &opts.input {
            let _ = stdin.write_all(input.as_bytes()).await;
        }
        drop(stdin);
    }
    let (out, err) = (child.stdout.take(), child.stderr.take());
    let on_line = opts.on_line;
    let work = async {
        let (stdout, stderr) = tokio::join!(pump(out, on_line), pump(err, on_line));
        let status = child.wait().await;
        (stdout, stderr, status)
    };
    match tokio::time::timeout(opts.timeout, work).await {
        Ok((stdout, stderr, status)) => match status {
            Ok(s) => Output { code: s.code().unwrap_or(-1), stdout, stderr },
            Err(e) => Output { code: -1, stdout, stderr: format!("{stderr}{e}") },
        },
        // kill_on_drop stops the child when the timed-out future is dropped.
        Err(_) => Output { code: -1, stdout: String::new(), stderr: format!("{} timed out", cmd.display()) },
    }
}

pub fn parse_version(text: &str) -> Option<[u64; 3]> {
    let re = regex::Regex::new(r"v?(\d+)\.(\d+)\.(\d+)").expect("valid regex");
    let m = re.captures(text)?;
    Some([1, 2, 3].map(|i| m[i].parse().unwrap_or(0)))
}

/// OmniRoute's own floor: 22.22.2+ on 22.x, or any 24+.
pub fn node_is_supported(v: Option<[u64; 3]>) -> bool {
    match v {
        Some([maj, _, _]) if maj >= 24 => true,
        Some([22, min, pat]) => min > 22 || (min == 22 && pat >= 2),
        _ => false,
    }
}

/// An executable file (on Windows, any file).
fn exists(file: &Path) -> bool {
    let Ok(meta) = std::fs::metadata(file) else { return false };
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.is_file() && meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        meta.is_file()
    }
}

fn appdata() -> PathBuf {
    env::var_os("APPDATA").map(PathBuf::from).unwrap_or_else(|| P.home.join("AppData").join("Roaming"))
}

fn path_dirs() -> Vec<PathBuf> {
    env::var_os("PATH")
        .map(|p| env::split_paths(&p).filter(|d| !d.as_os_str().is_empty()).collect())
        .unwrap_or_default()
}

/// Node versions installed with nvm (or nvm-windows), newest first.
fn nvm_dirs() -> Vec<PathBuf> {
    let root = if IS_WIN {
        env::var_os("NVM_HOME").map(PathBuf::from).unwrap_or_else(|| appdata().join("nvm"))
    } else {
        P.home.join(".nvm").join("versions").join("node")
    };
    let Ok(read) = std::fs::read_dir(&root) else { return Vec::new() };
    let mut versions: Vec<(String, [u64; 3])> = read
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            parse_version(&name).map(|v| (name, v))
        })
        .collect();
    versions.sort_by_key(|v| std::cmp::Reverse(v.1));
    versions
        .into_iter()
        // nvm-windows keeps node.exe at the top of each version folder.
        .map(|(name, _)| if IS_WIN { root.join(name) } else { root.join(name).join("bin") })
        .collect()
}

fn dedupe(dirs: Vec<PathBuf>) -> Vec<PathBuf> {
    let mut seen = HashSet::new();
    dirs.into_iter().filter(|d| seen.insert(d.clone())).collect()
}

/// Candidate bin directories: nvm installs (newest first), then PATH.
fn candidate_bin_dirs() -> Vec<PathBuf> {
    let mut dirs = nvm_dirs();
    dirs.extend(path_dirs());
    if IS_WIN {
        // Where the Node.js installer puts it, in case PATH is stale.
        if let Some(pf) = env::var_os("ProgramFiles") {
            dirs.push(PathBuf::from(pf).join("nodejs"));
        }
        if let Some(local) = env::var_os("LOCALAPPDATA") {
            dirs.push(PathBuf::from(local).join("Programs").join("nodejs"));
        }
    }
    dedupe(dirs)
}

/// Find `name` in one directory, trying Windows extensions.
fn in_dir(dir: &Path, name: &str) -> Option<PathBuf> {
    EXTS.iter().map(|ext| dir.join(format!("{name}{ext}"))).find(|f| exists(f))
}

/// A program and the arguments that come before yours. On Windows npm and
/// OmniRoute run as `node <script>`.
#[derive(Debug, Clone)]
pub struct Tool {
    pub cmd: PathBuf,
    pub args: Vec<OsString>,
}

impl Tool {
    fn bare(cmd: PathBuf) -> Self {
        Tool { cmd, args: Vec::new() }
    }

    pub fn describe(&self) -> String {
        std::iter::once(self.cmd.as_os_str())
            .chain(self.args.iter().map(|a| a.as_os_str()))
            .map(|s| s.to_string_lossy())
            .collect::<Vec<_>>()
            .join(" ")
    }
}

#[derive(Debug, Clone)]
pub struct Runtime {
    pub dir: PathBuf,
    pub node: PathBuf,
    pub version: String,
    pub npm: Option<Tool>,
    /// None until OmniRoute is installed.
    pub omniroute: Option<Tool>,
    pub omniroute_root: Option<PathBuf>,
}

/// npm for the Node in `dir`.
fn npm_in(dir: &Path, node: &Path) -> Option<Tool> {
    if IS_WIN {
        let cli = dir.join("node_modules").join("npm").join("bin").join("npm-cli.js");
        if cli.exists() {
            return Some(Tool { cmd: node.to_path_buf(), args: vec![cli.into_os_string()] });
        }
    }
    in_dir(dir, "npm").map(Tool::bare)
}

/// OmniRoute's package root and how to run it, for one Node runtime.
async fn omniroute_in(dir: &Path, node: &Path, npm: Option<&Tool>) -> Option<(Tool, PathBuf)> {
    if !IS_WIN {
        // bin/omniroute → …/node_modules/omniroute/bin/omniroute.mjs
        let bin = dir.join("omniroute");
        if !exists(&bin) {
            return None;
        }
        let root = std::fs::canonicalize(&bin).ok()?.parent()?.parent()?.to_path_buf();
        return Some((Tool::bare(bin), root));
    }
    // Windows: global packages live under npm's prefix, usually %APPDATA%\npm.
    let mut prefixes = Vec::new();
    if let Some(npm) = npm {
        let mut args = npm.args.clone();
        args.extend(["prefix".into(), "-g".into()]);
        let r = run(&npm.cmd, &args, RunOpts::timeout(30)).await;
        if r.code == 0
            && let Some(line) = r.stdout.lines().map(str::trim).rfind(|l| !l.is_empty())
        {
            prefixes.push(PathBuf::from(line));
        }
    }
    prefixes.push(dir.to_path_buf());
    prefixes.push(appdata().join("npm"));
    prefixes.into_iter().find_map(|prefix| {
        let root = prefix.join("node_modules").join("omniroute");
        let script = root.join("bin").join("omniroute.mjs");
        script.exists().then(|| (Tool { cmd: node.to_path_buf(), args: vec![script.into_os_string()] }, root))
    })
}

static CACHED_RUNTIME: Mutex<Option<Runtime>> = Mutex::new(None);

/// A Node runtime OmniRoute accepts. Prefers one that already has OmniRoute.
pub async fn find_node_runtime() -> Option<Runtime> {
    if let Some(rt) = CACHED_RUNTIME.lock().unwrap().clone() {
        return Some(rt);
    }
    let mut fallback = None;
    for dir in candidate_bin_dirs() {
        let Some(node) = in_dir(&dir, "node") else { continue };
        let out = run(&node, &["--version"], RunOpts::timeout(10)).await;
        if !node_is_supported(parse_version(&out.stdout)) {
            continue;
        }
        let npm = npm_in(&dir, &node);
        let omni = omniroute_in(&dir, &node, npm.as_ref()).await;
        let (omniroute, omniroute_root) = match omni {
            Some((tool, root)) => (Some(tool), Some(root)),
            None => (None, None),
        };
        let entry = Runtime { dir, node, version: out.stdout.trim().to_string(), npm, omniroute, omniroute_root };
        if entry.omniroute.is_some() {
            *CACHED_RUNTIME.lock().unwrap() = Some(entry.clone());
            return Some(entry);
        }
        fallback.get_or_insert(entry);
    }
    CACHED_RUNTIME.lock().unwrap().clone_from(&fallback);
    fallback
}

pub fn forget_runtime() {
    *CACHED_RUNTIME.lock().unwrap() = None;
}

/// PATH with the runtime's Node folder first.
pub fn env_with_runtime(rt: &Runtime) -> Vec<(OsString, OsString)> {
    let mut dirs = vec![rt.dir.clone()];
    dirs.extend(path_dirs());
    let joined = env::join_paths(dirs).unwrap_or_else(|_| env::var_os("PATH").unwrap_or_default());
    // Command matches PATH case-insensitively on Windows, so this replaces Path.
    vec![("PATH".into(), joined)]
}

/// Run a tool from `find_node_runtime` with that runtime's Node on PATH.
pub async fn run_tool(rt: &Runtime, tool: &Tool, args: &[&str], mut opts: RunOpts<'_>) -> Output {
    let mut all = tool.args.clone();
    all.extend(args.iter().map(OsString::from));
    opts.env.extend(env_with_runtime(rt));
    run(&tool.cmd, &all, opts).await
}

/// Directories some installers use without adding them to PATH.
fn extra_dirs() -> Vec<PathBuf> {
    let mut dirs = vec![P.home.join(".opencode").join("bin")];
    if IS_WIN {
        dirs.push(appdata().join("npm"));
        dirs.push(P.home.join("scoop").join("shims"));
    } else {
        dirs.push(P.home.join(".local").join("bin"));
    }
    dirs
}

pub fn which(name: &str) -> Option<PathBuf> {
    let mut dirs = path_dirs();
    dirs.extend(candidate_bin_dirs());
    dirs.extend(extra_dirs());
    dedupe(dirs).iter().find_map(|d| in_dir(d, name))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn versions() {
        assert_eq!(parse_version("v24.22.0\n"), Some([24, 22, 0]));
        assert!(node_is_supported(Some([22, 22, 2])));
        assert!(!node_is_supported(Some([22, 22, 1])));
        assert!(node_is_supported(Some([22, 23, 0])));
        assert!(!node_is_supported(Some([20, 99, 0])));
        assert!(node_is_supported(Some([25, 0, 0])));
        assert!(!node_is_supported(None));
    }

    #[tokio::test]
    async fn missing_program_reports_enoent() {
        let out = run("freeway-no-such-program", &["x"], RunOpts::default()).await;
        assert_eq!(out.code, -1);
        assert!(out.stderr.contains("ENOENT"), "{}", out.stderr);
    }

    /// Needs Node 22.22.2+ or 24+. CI runs it with --include-ignored.
    #[tokio::test]
    #[ignore]
    async fn finds_node_and_runs_npm() {
        let rt = find_node_runtime().await.expect("no Node.js 22.22.2+ or 24+ found");
        let npm = rt.npm.clone().expect("no npm next to node");
        let out = run_tool(&rt, &npm, &["--version"], RunOpts::timeout(60)).await;
        assert_eq!(out.code, 0, "npm --version failed: {}", out.stderr);
        println!("runtime {} {} npm {} via {}", rt.version, rt.node.display(), out.stdout.trim(), npm.describe());
        if let Some(omni) = &rt.omniroute {
            let out = run_tool(&rt, omni, &["--version"], RunOpts::timeout(60)).await;
            assert_eq!(out.code, 0, "omniroute --version failed: {}", out.stderr);
        }
        // which() finds npm.cmd on Windows; Command runs it through cmd.exe.
        let bin = which("npm").expect("which(npm) found nothing");
        let out = run(&bin, &["--version"], RunOpts::timeout(60)).await;
        assert_eq!(out.code, 0, "{} --version failed: {}", bin.display(), out.stderr);
        let path = &env_with_runtime(&rt)[0].1;
        assert_eq!(env::split_paths(path).next().as_deref(), Some(rt.dir.as_path()));
    }
}

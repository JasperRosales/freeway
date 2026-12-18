'use strict';
// Running external programs (docker, omniroute, opencode) and finding a Node
// runtime new enough for OmniRoute, which refuses anything below 22.22.2.
// Works on Linux and Windows: Windows needs PATHEXT-style lookups, `.cmd`
// shims run through cmd.exe, and npm's global prefix is not the Node dir.

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const P = require('./paths');

const IS_WIN = process.platform === 'win32';
// Extensions `which` tries. Never the bare name on Windows: npm puts an
// extensionless sh shim next to every `.cmd` one.
const EXTS = IS_WIN ? ['.exe', '.cmd', '.bat', '.com'] : [''];

/** Quote one argument for a cmd.exe command line. */
function cmdQuote(s) {
  const text = String(s);
  return /[\s"&|<>^()]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/**
 * Run a command and collect its output. Never rejects: the caller inspects
 * `code`. `input` is written to stdin so secrets stay out of argv.
 */
function run(cmd, args, { env, input, timeoutMs = 120_000, cwd, onLine } = {}) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let child;
    // Node refuses to spawn .cmd/.bat files without a shell on Windows.
    const viaShell = IS_WIN && /\.(cmd|bat)$/i.test(cmd);
    const file = viaShell ? [cmd, ...args].map(cmdQuote).join(' ') : cmd;
    try {
      child = spawn(file, viaShell ? [] : args, {
        env: env ?? process.env, cwd, shell: viaShell, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      resolve({ code: -1, stdout, stderr: String(err.message || err) });
      return;
    }
    const timer = setTimeout(() => child.kill('SIGTERM'), timeoutMs);
    const pump = (chunk, sink) => {
      const text = chunk.toString();
      if (onLine) text.split(/\r?\n/).filter(Boolean).forEach((line) => onLine(line));
      return sink + text;
    };
    child.stdout.on('data', (c) => { stdout = pump(c, stdout); });
    child.stderr.on('data', (c) => { stderr = pump(c, stderr); });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: stderr + String(err.message || err) });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, stdout, stderr });
    });
    if (input != null) child.stdin.end(input);
    else child.stdin.end();
  });
}

function parseVersion(text) {
  const m = /v?(\d+)\.(\d+)\.(\d+)/.exec(text || '');
  return m ? m.slice(1, 4).map(Number) : null;
}

/** OmniRoute's own floor: 22.22.2+ on 22.x, or any 24+. */
function nodeIsSupported(v) {
  if (!v) return false;
  const [maj, min, pat] = v;
  if (maj >= 24) return true;
  if (maj === 22) return min > 22 || (min === 22 && pat >= 2);
  return false;
}

function exists(file) {
  try { fs.accessSync(file, fs.constants.X_OK); return fs.statSync(file).isFile(); } catch { return false; }
}

const APPDATA = process.env.APPDATA || path.join(P.HOME, 'AppData', 'Roaming');

function pathDirs() {
  return (process.env.PATH || '').split(path.delimiter).filter(Boolean);
}

/** Node versions installed with nvm (or nvm-windows), newest first. */
function nvmDirs() {
  const root = IS_WIN ? (process.env.NVM_HOME || path.join(APPDATA, 'nvm')) : path.join(P.HOME, '.nvm', 'versions', 'node');
  try {
    return fs.readdirSync(root)
      .map((name) => ({ name, v: parseVersion(name) }))
      .filter((e) => e.v)
      .sort((a, b) => b.v[0] - a.v[0] || b.v[1] - a.v[1] || b.v[2] - a.v[2])
      // nvm-windows keeps node.exe at the top of each version folder.
      .map((e) => (IS_WIN ? path.join(root, e.name) : path.join(root, e.name, 'bin')));
  } catch {
    return [];
  }
}

/** Candidate bin directories: nvm installs (newest first), then PATH. */
function candidateBinDirs() {
  const dirs = [...nvmDirs(), ...pathDirs()];
  if (IS_WIN) {
    // Where the Node.js installer puts it, in case PATH is stale.
    for (const base of [process.env.ProgramFiles, process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs')]) {
      if (base) dirs.push(path.join(base, 'nodejs'));
    }
  }
  return [...new Set(dirs)];
}

/** Find `name` in one directory, trying Windows extensions. */
function inDir(dir, name) {
  for (const ext of EXTS) {
    const file = path.join(dir, name + ext);
    if (exists(file)) return file;
  }
  return null;
}

// A tool is { cmd, args }: run it as run(cmd, [...args, ...yours]). On
// Windows npm and OmniRoute run as `node <script>`, which needs no shell.

/** npm for the Node in `dir`. */
function npmIn(dir, node) {
  if (IS_WIN) {
    const cli = path.join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js');
    if (fs.existsSync(cli)) return { cmd: node, args: [cli] };
  }
  const bin = inDir(dir, 'npm');
  return bin ? { cmd: bin, args: [] } : null;
}

/** OmniRoute's package root and how to run it, for one Node runtime. */
async function omnirouteIn(dir, node, npm) {
  if (!IS_WIN) {
    // bin/omniroute → …/node_modules/omniroute/bin/omniroute.mjs
    const bin = path.join(dir, 'omniroute');
    if (!exists(bin)) return null;
    return { tool: { cmd: bin, args: [] }, root: path.dirname(path.dirname(fs.realpathSync(bin))) };
  }
  // Windows: global packages live under npm's prefix, usually %APPDATA%\npm.
  const prefixes = [];
  if (npm) {
    const r = await run(npm.cmd, [...npm.args, 'prefix', '-g'], { timeoutMs: 30_000 });
    if (r.code === 0 && r.stdout.trim()) prefixes.push(r.stdout.trim().split(/\r?\n/).pop().trim());
  }
  prefixes.push(dir, path.join(APPDATA, 'npm'));
  for (const prefix of prefixes) {
    const root = path.join(prefix, 'node_modules', 'omniroute');
    const script = path.join(root, 'bin', 'omniroute.mjs');
    if (fs.existsSync(script)) return { tool: { cmd: node, args: [script] }, root };
  }
  return null;
}

let cachedRuntime = null;

/**
 * A Node runtime OmniRoute accepts: { dir, node, version, npm, omniroute,
 * omnirouteRoot }, where npm and omniroute are tools (omniroute is null until
 * it is installed). Prefers a runtime that already has OmniRoute.
 */
async function findNodeRuntime() {
  if (cachedRuntime) return cachedRuntime;
  let fallback = null;
  for (const dir of candidateBinDirs()) {
    const node = inDir(dir, 'node');
    if (!node) continue;
    const { stdout } = await run(node, ['--version'], { timeoutMs: 10_000 });
    const version = parseVersion(stdout);
    if (!nodeIsSupported(version)) continue;
    const npm = npmIn(dir, node);
    const omni = await omnirouteIn(dir, node, npm);
    const entry = { dir, node, npm, version: stdout.trim(), omniroute: omni?.tool ?? null, omnirouteRoot: omni?.root ?? null };
    if (entry.omniroute) { cachedRuntime = entry; return entry; }
    fallback ??= entry;
  }
  cachedRuntime = fallback;
  return fallback;
}

function forgetRuntime() { cachedRuntime = null; }

/** process.env with the chosen Node bin dir first on PATH. */
function envWithRuntime(runtime, extra = {}) {
  const env = { ...process.env };
  // Windows spells it Path; setting a second PATH key would be ambiguous.
  const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
  if (runtime) env[key] = [runtime.dir, env[key]].filter(Boolean).join(path.delimiter);
  return { ...env, ...extra };
}

/** Run a tool from findNodeRuntime() with that runtime's Node on PATH. */
function runTool(runtime, tool, args, opts = {}) {
  return run(tool.cmd, [...tool.args, ...args], { env: envWithRuntime(runtime), ...opts });
}

/** Directories some installers use without adding them to PATH. */
function extraDirs() {
  const dirs = [path.join(P.HOME, '.opencode', 'bin')];
  if (IS_WIN) dirs.push(path.join(APPDATA, 'npm'), path.join(P.HOME, 'scoop', 'shims'));
  else dirs.push(path.join(P.HOME, '.local', 'bin'));
  return dirs;
}

async function which(name) {
  for (const dir of new Set([...pathDirs(), ...candidateBinDirs(), ...extraDirs()])) {
    const file = inDir(dir, name);
    if (file) return file;
  }
  return null;
}

module.exports = {
  IS_WIN, run, runTool, findNodeRuntime, forgetRuntime, envWithRuntime, which, parseVersion, cmdQuote,
};

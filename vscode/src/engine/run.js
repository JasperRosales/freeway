// @ts-check
'use strict';
// Running external programs and finding a Node runtime new enough for
// OmniRoute (22.22.2+ or 24+) and FreeLLMAPI (below 25). Works on Linux,
// macOS and Windows: Windows needs PATHEXT-style lookups, and npm's global
// prefix there is not the Node folder.

const cp = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { IS_WIN, P } = require('./paths');

/** Extensions `which` tries. Never the bare name on Windows: npm puts an
 * extensionless sh shim next to every `.cmd` one. */
const EXTS = IS_WIN ? ['.exe', '.cmd', '.bat', '.com'] : [''];

/** This process's environment without what VS Code's extension host adds. */
function cleanEnv(extra = {}) {
  /** @type {Record<string, string>} */
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (k.startsWith('VSCODE_') || k.startsWith('ELECTRON_')) continue;
    env[k] = v;
  }
  for (const [k, v] of Object.entries(extra)) {
    // Windows keys are case-insensitive: replace "Path" when setting PATH.
    const existing = IS_WIN ? Object.keys(env).find((e) => e.toLowerCase() === k.toLowerCase()) : undefined;
    if (existing && existing !== k) delete env[existing];
    env[k] = v;
  }
  return env;
}

/** Quote one argument for cmd.exe, which runs .cmd and .bat files. */
function cmdQuote(arg) {
  return /[\s"&|<>^%]/.test(arg) ? `"${arg.replace(/"/g, '""')}"` : arg;
}

/**
 * Run a command and collect its output. Never throws: `code` is -1 when the
 * program could not start or was killed.
 * @param {string} cmd
 * @param {string[]} args
 * @param {{ env?: Record<string,string>, input?: string, timeout?: number, cwd?: string, onLine?: (line: string) => void, signal?: AbortSignal }} [opts]
 *   signal: kill the program when it aborts (Stop pressed during a setup).
 * @returns {Promise<{ code: number, stdout: string, stderr: string }>}
 */
function run(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    if (opts.signal && opts.signal.aborted) {
      resolve({ code: -1, stdout: '', stderr: `${cmd} stopped` });
      return;
    }
    const viaShell = IS_WIN && /\.(cmd|bat)$/i.test(cmd);
    let child;
    try {
      child = viaShell
        ? cp.spawn([cmd, ...args].map(cmdQuote).join(' '), {
            shell: true,
            cwd: opts.cwd,
            env: cleanEnv(opts.env),
            windowsHide: true,
          })
        : cp.spawn(cmd, args, { cwd: opts.cwd, env: cleanEnv(opts.env), windowsHide: true });
    } catch (err) {
      resolve({ code: -1, stdout: '', stderr: `spawn ${cmd} ${err && err.code ? err.code : err}` });
      return;
    }
    let stdout = '';
    let stderr = '';
    let done = false;
    const finish = (code, extra = '') => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (opts.signal) opts.signal.removeEventListener('abort', onAbort);
      resolve({ code, stdout, stderr: stderr + extra });
    };
    const onAbort = () => {
      child.kill();
      finish(-1, `${cmd} stopped`);
    };
    if (opts.signal) opts.signal.addEventListener('abort', onAbort, { once: true });
    const lines = (onChunk) => {
      let rest = '';
      return (chunk) => {
        const text = chunk.toString();
        onChunk(text);
        if (!opts.onLine) return;
        rest += text;
        const parts = rest.split(/\r?\n|\r/);
        rest = parts.pop() || '';
        for (const p of parts) if (p.trim()) opts.onLine(p);
      };
    };
    child.stdout.on('data', lines((t) => { stdout += t; }));
    child.stderr.on('data', lines((t) => { stderr += t; }));
    child.on('error', (err) => finish(-1, `spawn ${cmd} ${/** @type {any} */ (err).code || err.message}`));
    child.on('close', (code) => finish(code == null ? -1 : code));
    const timer = setTimeout(() => {
      child.kill();
      finish(-1, `${cmd} timed out`);
    }, (opts.timeout || 120) * 1000);
    if (opts.input != null) child.stdin.end(opts.input);
    else child.stdin.end();
  });
}

function parseVersion(text) {
  const m = /v?(\d+)\.(\d+)\.(\d+)/.exec(text || '');
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** OmniRoute's own floor: 22.22.2+ on 22.x, or any 24+. */
function nodeIsSupported(v) {
  if (!v) return false;
  const [maj, min, pat] = v;
  if (maj >= 24) return true;
  return maj === 22 && (min > 22 || (min === 22 && pat >= 2));
}

function isExecutable(file) {
  try {
    const st = fs.statSync(file);
    if (!st.isFile()) return false;
    if (IS_WIN) return true;
    fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function appdata() {
  return process.env.APPDATA || path.join(P.home, 'AppData', 'Roaming');
}

function pathDirs() {
  const raw = process.env.PATH || process.env.Path || '';
  return raw.split(path.delimiter).filter(Boolean);
}

/** Node versions installed with nvm (or nvm-windows), newest first. */
function nvmDirs() {
  const root = IS_WIN ? process.env.NVM_HOME || path.join(appdata(), 'nvm') : path.join(P.home, '.nvm', 'versions', 'node');
  let names;
  try {
    names = fs.readdirSync(root);
  } catch {
    return [];
  }
  return names
    .map((name) => ({ name, v: parseVersion(name) }))
    .filter((e) => e.v)
    .sort((a, b) => b.v[0] - a.v[0] || b.v[1] - a.v[1] || b.v[2] - a.v[2])
    // nvm-windows keeps node.exe at the top of each version folder.
    .map((e) => (IS_WIN ? path.join(root, e.name) : path.join(root, e.name, 'bin')));
}

const dedupe = (dirs) => [...new Set(dirs)];

/** Candidate bin directories: a configured one, nvm installs, then PATH. */
function candidateBinDirs() {
  const dirs = [];
  if (nodeOverride) dirs.push(path.dirname(nodeOverride));
  dirs.push(...nvmDirs(), ...pathDirs());
  if (IS_WIN) {
    if (process.env.ProgramFiles) dirs.push(path.join(process.env.ProgramFiles, 'nodejs'));
    if (process.env.LOCALAPPDATA) dirs.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'nodejs'));
  } else {
    dirs.push('/usr/local/bin', '/opt/homebrew/bin', '/usr/bin');
  }
  return dedupe(dirs);
}

/** Find `name` in one directory, trying Windows extensions. */
function inDir(dir, name) {
  for (const ext of EXTS) {
    const f = path.join(dir, `${name}${ext}`);
    if (isExecutable(f)) return f;
  }
  return null;
}

/**
 * A program plus the arguments that come before yours. On Windows npm and
 * OmniRoute run as `node <script>`.
 * @typedef {{ cmd: string, args: string[] }} Tool
 * @typedef {{ dir: string, node: string, version: string, major: number, npm: Tool | null, omniroute: Tool | null, omnirouteRoot: string | null }} Runtime
 */

/** @returns {Tool | null} */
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
    if (!isExecutable(bin)) return null;
    try {
      const root = path.dirname(path.dirname(fs.realpathSync(bin)));
      return { tool: { cmd: bin, args: [] }, root };
    } catch {
      return null;
    }
  }
  // Windows: global packages live under npm's prefix, usually %APPDATA%\npm.
  const prefixes = [];
  if (npm) {
    const r = await run(npm.cmd, [...npm.args, 'prefix', '-g'], { timeout: 30 });
    const line = r.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).pop();
    if (r.code === 0 && line) prefixes.push(line);
  }
  prefixes.push(dir, path.join(appdata(), 'npm'));
  for (const prefix of prefixes) {
    const root = path.join(prefix, 'node_modules', 'omniroute');
    const script = path.join(root, 'bin', 'omniroute.mjs');
    if (fs.existsSync(script)) return { tool: { cmd: node, args: [script] }, root };
  }
  return null;
}

/** @type {Runtime[] | null} */
let cached = null;
let nodeOverride = '';

/** Use this node binary first (the `freeway.nodePath` setting). */
function setNodeOverride(file) {
  if ((file || '') !== nodeOverride) {
    nodeOverride = file || '';
    cached = null;
  }
}

/** Every Node runtime OmniRoute accepts, in search order. */
async function nodeRuntimes() {
  if (cached) return cached;
  const found = [];
  for (const dir of candidateBinDirs()) {
    const node = nodeOverride && path.dirname(nodeOverride) === dir && isExecutable(nodeOverride) ? nodeOverride : inDir(dir, 'node');
    if (!node || found.some((r) => r.node === node)) continue;
    const out = await run(node, ['--version'], { timeout: 10 });
    const v = parseVersion(out.stdout);
    if (!nodeIsSupported(v)) continue;
    const npm = npmIn(dir, node);
    const omni = await omnirouteIn(dir, node, npm);
    found.push({
      dir,
      node,
      version: out.stdout.trim(),
      major: v ? v[0] : 0,
      npm,
      omniroute: omni ? omni.tool : null,
      omnirouteRoot: omni ? omni.root : null,
    });
  }
  cached = found;
  return found;
}

/** The runtime for OmniRoute: prefers one that already has it. */
async function findNodeRuntime() {
  const all = await nodeRuntimes();
  return all.find((r) => r.omniroute) || all[0] || null;
}

/** The runtime for FreeLLMAPI, which supports Node below 25 and needs npm. */
async function findFlaRuntime() {
  const all = (await nodeRuntimes()).filter((r) => r.npm);
  return all.find((r) => r.major < 25) || all[0] || null;
}

function forgetRuntimes() {
  cached = null;
}

/** PATH with the runtime's Node folder first. */
function envWithRuntime(rt) {
  return { PATH: [rt.dir, ...pathDirs()].join(path.delimiter) };
}

/**
 * Run a tool from a runtime with that runtime's Node on PATH.
 * @param {Runtime} rt
 * @param {Tool} tool
 * @param {string[]} args
 * @param {Parameters<typeof run>[2]} [opts]
 */
function runTool(rt, tool, args, opts = {}) {
  return run(tool.cmd, [...tool.args, ...args], { ...opts, env: { ...envWithRuntime(rt), ...(opts.env || {}) } });
}

/** Directories some installers use without adding them to PATH. */
function extraDirs() {
  const dirs = [path.join(P.home, '.opencode', 'bin')];
  if (IS_WIN) dirs.push(path.join(appdata(), 'npm'), path.join(P.home, 'scoop', 'shims'));
  else dirs.push(path.join(P.home, '.local', 'bin'), path.join(P.home, '.bun', 'bin'));
  return dirs;
}

function which(name) {
  for (const d of dedupe([...pathDirs(), ...candidateBinDirs(), ...extraDirs()])) {
    const f = inDir(d, name);
    if (f) return f;
  }
  return null;
}

module.exports = {
  run,
  runTool,
  cleanEnv,
  parseVersion,
  nodeIsSupported,
  nodeRuntimes,
  findNodeRuntime,
  findFlaRuntime,
  forgetRuntimes,
  setNodeOverride,
  envWithRuntime,
  which,
};

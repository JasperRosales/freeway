'use strict';
// Running external programs (docker, omniroute, opencode) and finding a Node
// runtime new enough for OmniRoute, which refuses anything below 22.22.2.

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const P = require('./paths');

/**
 * Run a command and collect its output. Never rejects: the caller inspects
 * `code`. `input` is written to stdin so secrets stay out of argv.
 */
function run(cmd, args, { env, input, timeoutMs = 120_000, cwd, onLine } = {}) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let child;
    try {
      child = spawn(cmd, args, { env: env ?? process.env, cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (err) {
      resolve({ code: -1, stdout, stderr: String(err.message || err) });
      return;
    }
    const timer = setTimeout(() => child.kill('SIGTERM'), timeoutMs);
    const pump = (chunk, sink) => {
      const text = chunk.toString();
      if (onLine) text.split('\n').filter(Boolean).forEach((line) => onLine(line));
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
  try { fs.accessSync(file, fs.constants.X_OK); return true; } catch { return false; }
}

/** Candidate bin directories: nvm installs (newest first), then PATH. */
function candidateBinDirs() {
  const dirs = [];
  const nvm = path.join(P.HOME, '.nvm', 'versions', 'node');
  try {
    const versions = fs.readdirSync(nvm)
      .map((name) => ({ name, v: parseVersion(name) }))
      .filter((e) => e.v)
      .sort((a, b) => b.v[0] - a.v[0] || b.v[1] - a.v[1] || b.v[2] - a.v[2]);
    for (const e of versions) dirs.push(path.join(nvm, e.name, 'bin'));
  } catch { /* no nvm */ }
  for (const d of (process.env.PATH || '').split(':')) if (d && !dirs.includes(d)) dirs.push(d);
  return dirs;
}

let cachedRuntime = null;

/**
 * A bin dir whose `node` OmniRoute accepts, plus the `omniroute` binary when
 * it is installed there. Prefers a dir that has both.
 */
async function findNodeRuntime() {
  if (cachedRuntime) return cachedRuntime;
  let fallback = null;
  for (const dir of candidateBinDirs()) {
    const node = path.join(dir, 'node');
    if (!exists(node)) continue;
    const { stdout } = await run(node, ['--version'], { timeoutMs: 10_000 });
    const version = parseVersion(stdout);
    if (!nodeIsSupported(version)) continue;
    const omniroute = path.join(dir, 'omniroute');
    const npm = path.join(dir, 'npm');
    const entry = { dir, node, npm, version: stdout.trim(), omniroute: exists(omniroute) ? omniroute : null };
    if (entry.omniroute) { cachedRuntime = entry; return entry; }
    fallback ??= entry;
  }
  cachedRuntime = fallback;
  return fallback;
}

function forgetRuntime() { cachedRuntime = null; }

/** process.env with the chosen Node bin dir first on PATH. */
function envWithRuntime(runtime, extra = {}) {
  const PATH = runtime ? `${runtime.dir}:${process.env.PATH || ''}` : process.env.PATH;
  return { ...process.env, PATH, ...extra };
}

async function which(name) {
  for (const dir of (process.env.PATH || '').split(':').concat(candidateBinDirs())) {
    const file = path.join(dir, name);
    if (dir && exists(file)) return file;
  }
  const extra = [path.join(P.HOME, '.opencode', 'bin', name), path.join(P.HOME, '.local', 'bin', name)];
  return extra.find(exists) ?? null;
}

module.exports = { run, findNodeRuntime, forgetRuntime, envWithRuntime, which, parseVersion };

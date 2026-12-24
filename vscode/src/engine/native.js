// @ts-check
'use strict';
// FreeLLMAPI without Docker: download its source release, build the server
// and dashboard once with npm, then run `node server/dist/index.js` on
// loopback as a background process that outlives the VS Code window.

const cp = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { P, IS_WIN, FLA_REPO, FLA_TESTED_TAG } = require('./paths');
const { run, runTool, cleanEnv, envWithRuntime, findFlaRuntime } = require('./run');
const { waitFor, sleep } = require('./http');
const fla = require('./freellmapi');
const state = require('./state');

const ENTRY = path.join('server', 'dist', 'index.js');
// The Freeway app's container, whose data the first start can import.
const DOCKER_CONTAINER = 'freeway-freellmapi';
const lastLines = (text, n) => String(text || '').trim().split(/\r?\n/).slice(-n).join('\n');

/** The installed build, or null. `{version, dir}` */
function installed() {
  const n = state.load().freellmapiNative;
  if (!n || !n.dir || !fs.existsSync(path.join(n.dir, ENTRY))) return null;
  return { version: String(n.version || ''), dir: String(n.dir) };
}

/** The newest release tag on GitHub, or the one this version was tested with. */
async function latestTag() {
  try {
    const res = await fetch(`https://api.github.com/repos/${FLA_REPO}/releases/latest`, {
      headers: { accept: 'application/vnd.github+json', 'user-agent': 'freeway-vscode' },
      signal: AbortSignal.timeout(15000),
    });
    if (res.ok) {
      const tag = /** @type {any} */ (await res.json()).tag_name;
      if (typeof tag === 'string' && /^v?\d+\.\d+\.\d+$/.test(tag)) return tag;
    }
  } catch {
    // Offline or rate limited: fall through.
  }
  return FLA_TESTED_TAG;
}

function tarBin() {
  // GNU tar from Git Bash reads "C:\…" as a remote host; Windows' own is bsdtar.
  if (IS_WIN) {
    const sys = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
    if (fs.existsSync(sys)) return sys;
  }
  return 'tar';
}

/** Throttled progress lines from npm, so the log stays readable. */
function throttled(log) {
  let last = 0;
  return (line) => {
    const now = Date.now();
    if (now - last > 4000 || /\b(ERR|error|added \d+)/i.test(line)) {
      last = now;
      log(`  ${line.trim().slice(0, 200)}`);
    }
  };
}

/** Hold a lock while installing, so two VS Code windows don't both build. */
async function withInstallLock(log, fn) {
  const lock = path.join(P.flaRoot, 'install.lock');
  state.ensureDir(P.flaRoot);
  for (let waited = 0; ; waited += 3) {
    try {
      fs.mkdirSync(lock);
      break;
    } catch {
      const age = Date.now() - fs.statSync(lock).mtimeMs;
      if (age > 30 * 60 * 1000) {
        fs.rmSync(lock, { recursive: true, force: true });
        continue;
      }
      if (waited === 0) log('Another window is installing FreeLLMAPI; waiting for it…');
      await sleep(3000);
    }
  }
  try {
    return await fn();
  } finally {
    fs.rmSync(lock, { recursive: true, force: true });
  }
}

/**
 * Download and build one release. Returns `{version, dir}`.
 * @param {string} tag
 * @param {(line: string) => void} log
 * @param {AbortSignal} [signal] Stop pressed: abandon the build.
 */
async function install(tag, log, signal) {
  const rt = await findFlaRuntime();
  if (!rt || !rt.npm) {
    throw new Error('FreeLLMAPI needs Node.js 22.22.2+ or 24 with npm. Install it from https://nodejs.org (or nvm install 24).');
  }
  const npm = rt.npm;
  const version = tag.replace(/^v/, '');
  const dir = path.join(P.flaRoot, `app-${version}`);
  const work = `${dir}.partial`;
  fs.rmSync(work, { recursive: true, force: true });
  fs.mkdirSync(work, { recursive: true });

  log(`Downloading FreeLLMAPI ${version} (source, ~10 MB)…`);
  const url = `https://codeload.github.com/${FLA_REPO}/tar.gz/refs/tags/${tag}`;
  const timeout = AbortSignal.timeout(5 * 60 * 1000);
  const res = await fetch(url, { signal: signal ? AbortSignal.any([timeout, signal]) : timeout }).catch((err) => {
    throw new Error(`Could not download FreeLLMAPI: ${err.cause?.code || err.message}`);
  });
  if (!res.ok) throw new Error(`Could not download FreeLLMAPI ${tag}: HTTP ${res.status}`);
  const archive = path.join(P.flaRoot, `freellmapi-${version}.tar.gz`);
  fs.writeFileSync(archive, Buffer.from(await res.arrayBuffer()));
  const x = await run(tarBin(), ['-xzf', archive, '-C', work, '--strip-components=1'], { timeout: 300, signal });
  fs.rmSync(archive, { force: true });
  if (x.code !== 0) throw new Error(`Could not unpack FreeLLMAPI: ${lastLines(x.stderr, 2)}`);

  const env = { npm_config_update_notifier: 'false', npm_config_fund: 'false', npm_config_audit: 'false' };
  const npmRun = (args, timeout) =>
    runTool(rt, npm, args, { cwd: work, env, timeout, signal, onLine: throttled(log) });

  log(`Installing FreeLLMAPI's packages with npm (node ${rt.version}, a few minutes the first time)…`);
  let r = await npmRun(['ci', '--workspace=shared', '--workspace=server', '--workspace=client'], 20 * 60);
  if (r.code !== 0 && !(signal && signal.aborted)) {
    log('  Retrying with a full install…');
    r = await npmRun(['ci'], 20 * 60);
  }
  if (r.code !== 0) throw new Error(`npm ci failed: ${lastLines(r.stderr || r.stdout, 3)}`);

  log('Building the FreeLLMAPI server…');
  r = await npmRun(['run', 'build', '--workspace=server'], 10 * 60);
  if (r.code !== 0 || !fs.existsSync(path.join(work, ENTRY))) {
    throw new Error(`Building FreeLLMAPI failed: ${lastLines(r.stderr || r.stdout, 3)}`);
  }
  log('Building the FreeLLMAPI dashboard…');
  r = await npmRun(['run', 'build', '--workspace=client'], 10 * 60);
  if (r.code !== 0) log(`⚠ The dashboard did not build, so only the API runs: ${lastLines(r.stderr || r.stdout, 1)}`);

  fs.rmSync(dir, { recursive: true, force: true });
  fs.renameSync(work, dir);
  return { version, dir };
}

/** Our server's pid, when it runs. Checks the pid still belongs to it. */
async function ownPid() {
  let saved;
  try {
    saved = JSON.parse(fs.readFileSync(P.flaPidFile, 'utf8'));
  } catch {
    return null;
  }
  const pid = Number(saved && saved.pid);
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    process.kill(pid, 0);
  } catch {
    return null;
  }
  let cmdline = '';
  if (process.platform === 'linux') {
    try {
      cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ');
    } catch {
      return null;
    }
  } else if (IS_WIN) {
    cmdline = (await run('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { timeout: 15 })).stdout;
    return /node/i.test(cmdline) ? pid : null;
  } else {
    cmdline = (await run('ps', ['-p', String(pid), '-o', 'command='], { timeout: 15 })).stdout;
  }
  return cmdline.includes('index.js') && cmdline.includes(path.basename(String(saved.dir || ''))) ? pid : null;
}

/** Start the installed build in the background. */
async function start(build, st, log, signal) {
  const rt = await findFlaRuntime();
  if (!rt) throw new Error('No Node.js 22.22.2+ or 24 found to run FreeLLMAPI. Install one with nvm (nvm install 24).');
  state.ensureDir(P.flaDataDir);
  try {
    if (fs.statSync(P.flaLogFile).size > 5 * 1024 * 1024) fs.rmSync(P.flaLogFile);
  } catch {
    // No log yet.
  }
  const out = fs.openSync(P.flaLogFile, 'a', 0o600);
  const s = st.freellmapi;
  const child = cp.spawn(rt.node, [path.join(build.dir, ENTRY)], {
    cwd: build.dir,
    detached: true,
    windowsHide: true,
    stdio: ['ignore', out, out],
    env: cleanEnv({
      ...envWithRuntime(rt),
      NODE_ENV: 'production',
      PORT: String(P.flaPort),
      HOST: '127.0.0.1',
      ENCRYPTION_KEY: s.encryptionKey,
      FREEAPI_DB_PATH: P.flaDbFile,
      // The admin entry only applies while no account exists.
      FREEAPI_CONFIG_JSON: JSON.stringify({ admin: { email: s.adminEmail, password: s.adminPassword } }),
    }),
  });
  fs.closeSync(out);
  let exited = false;
  child.on('exit', () => { exited = true; });
  child.unref();
  state.writeSecretFile(P.flaPidFile, JSON.stringify({ pid: child.pid, dir: build.dir, version: build.version }));
  log(`Started FreeLLMAPI ${build.version} (pid ${child.pid}).`);
  try {
    await waitFor(fla.isServing, 120, 'FreeLLMAPI to answer', () => exited || Boolean(signal && signal.aborted));
  } catch (err) {
    const why = exited ? 'FreeLLMAPI stopped right after starting' : err.message;
    throw new Error(`${why}. Last log lines:\n${recentLog(15)}`);
  }
}

function recentLog(n) {
  try {
    return lastLines(fs.readFileSync(P.flaLogFile, 'utf8'), n);
  } catch {
    return '';
  }
}

/** Remove builds other than `keep`. */
function removeOldBuilds(keep) {
  for (const name of fs.readdirSync(P.flaRoot)) {
    const full = path.join(P.flaRoot, name);
    if (name.startsWith('app-') && full !== keep) fs.rmSync(full, { recursive: true, force: true });
  }
}

/**
 * First start only: bring over the keys and settings of the Freeway app's
 * Docker FreeLLMAPI, if that container exists and is stopped. Both use the
 * encryption key in state.json, so its database works as it is. Docker is
 * never required: without it this does nothing.
 */
async function importFromDocker(log) {
  if (fs.existsSync(P.flaDbFile)) return;
  const st = await run('docker', ['inspect', '-f', '{{.State.Status}}', DOCKER_CONTAINER], { timeout: 15 });
  if (st.code !== 0 || st.stdout.trim() === 'running') return;
  state.ensureDir(P.flaDataDir);
  const r = await run('docker', ['cp', `${DOCKER_CONTAINER}:/app/server/data/.`, P.flaDataDir], { timeout: 120 });
  if (r.code === 0 && fs.existsSync(P.flaDbFile)) {
    log("Copied the keys and settings of the Freeway app's Docker FreeLLMAPI (the container is left as it is).");
  } else {
    log(`Could not copy the Freeway app's Docker FreeLLMAPI data, starting fresh: ${lastLines(r.stderr, 1)}`);
  }
}

/**
 * Make sure FreeLLMAPI answers on its port: use whatever already serves it,
 * else start our build, installing it first if needed. Returns the mode.
 * @returns {Promise<'native' | 'external'>}
 */
async function ensureRunning(st, log, signal) {
  if (await fla.isServing()) return (await ownPid()) ? 'native' : 'external';
  let build = installed();
  if (!build) {
    build = await withInstallLock(log, async () => {
      const again = installed();
      if (again) return again;
      // First install: the release this version was tested with. "Update
      // FreeLLMAPI" moves to the newest one when the user asks for it.
      const made = await install(FLA_TESTED_TAG, log, signal);
      state.update('freellmapiNative', { ...made, installedAt: new Date().toISOString() });
      return made;
    });
  }
  if (signal && signal.aborted) throw new Error('stopped');
  await importFromDocker(log);
  await start(build, st, log, signal);
  return 'native';
}

/** Stop our server. False when it was not running (or is not ours). */
async function stop() {
  const pid = await ownPid();
  if (!pid) return false;
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    // Already gone.
  }
  for (let i = 0; i < 20; i++) {
    await sleep(500);
    try {
      process.kill(pid, 0);
    } catch {
      break;
    }
    if (i === 19) process.kill(pid, 'SIGKILL');
  }
  fs.rmSync(P.flaPidFile, { force: true });
  return true;
}

/**
 * Install the newest release if it is newer, and restart on it.
 * `{updated, version}`
 */
async function update(st, log) {
  const tag = await latestTag();
  const version = tag.replace(/^v/, '');
  const have = installed();
  if (have && have.version === version) {
    log(`FreeLLMAPI ${version} is the newest release.`);
    return { updated: false, version };
  }
  const made = await withInstallLock(log, () => install(tag, log));
  const wasOurs = await stop();
  if (!wasOurs && (await fla.isServing())) {
    throw new Error(`Another FreeLLMAPI serves port ${P.flaPort}; stop it before updating Freeway's copy.`);
  }
  state.update('freellmapiNative', { ...made, installedAt: new Date().toISOString() });
  await start(made, st, log);
  removeOldBuilds(made.dir);
  return { updated: true, version };
}

module.exports = { installed, latestTag, ensureRunning, ownPid, stop, update, recentLog };

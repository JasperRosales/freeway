'use strict';
// FreeLLMAPI: the free-tier pool. Runs as a Docker container on loopback,
// keeps provider keys encrypted, tracks every free quota and syncs a signed
// catalog of free models twice a day. Freeway provisions its admin account
// through FreeLLMAPI's declarative startup config, so no browser step is
// needed, then drives it over its admin API.

const P = require('./paths');
const { run, IS_WIN } = require('./run');
const { request, isUp, waitFor } = require('./http');
const { writeSecretFile } = require('./state');

async function docker(args, opts) {
  return run('docker', args, opts);
}

/** Is Docker installed, is the daemon reachable, may this user talk to it? */
async function dockerStatus() {
  const r = await docker(['version', '--format', '{{.Server.Version}}'], { timeoutMs: 15_000 });
  if (r.code === 0) return { ok: true, version: r.stdout.trim() };
  const err = `${r.stderr}${r.stdout}`;
  const last = err.trim().split(/\r?\n/).pop();
  if (IS_WIN) {
    if (/ENOENT|not recognized/i.test(err)) return { ok: false, reason: 'Docker is not installed: get Docker Desktop from https://www.docker.com/products/docker-desktop/' };
    return { ok: false, reason: `Docker Desktop is not running: start it and wait until it says "Engine running". (${last})` };
  }
  if (/not found|ENOENT/i.test(err)) return { ok: false, reason: 'Docker is not installed (sudo apt install docker.io).' };
  if (/permission denied/i.test(err)) return { ok: false, reason: 'No permission for Docker: add yourself to the docker group (sudo usermod -aG docker $USER) and log in again.' };
  return { ok: false, reason: `Docker is not running: ${last}` };
}

/** 'running' | 'exited' | 'created' | … | 'missing' */
async function containerState() {
  const r = await docker(['inspect', '-f', '{{.State.Status}}', P.FLA_CONTAINER], { timeoutMs: 15_000 });
  return r.code === 0 ? r.stdout.trim() : 'missing';
}

function writeEnvFile(state) {
  const fla = state.freellmapi;
  // --env-file takes everything after `=` literally, so a one-line JSON value
  // needs no quoting. The admin entry only applies while no account exists.
  const config = { admin: { email: fla.adminEmail, password: fla.adminPassword } };
  const lines = [
    `ENCRYPTION_KEY=${fla.encryptionKey}`,
    'NODE_ENV=production',
    'PORT=3001',
    'FREELLMAPI_HOST_BIND=127.0.0.1',
    `FREEAPI_CONFIG_JSON=${JSON.stringify(config)}`,
  ];
  writeSecretFile(P.FLA_ENV_FILE, `${lines.join('\n')}\n`);
}

async function imagePresent() {
  return (await docker(['image', 'inspect', P.FLA_IMAGE], { timeoutMs: 15_000 })).code === 0;
}

async function pullImage(log) {
  log(`Pulling ${P.FLA_IMAGE} (first time only, ~150 MB)…`);
  let last = 0;
  const r = await docker(['pull', P.FLA_IMAGE], {
    timeoutMs: 15 * 60_000,
    onLine: (line) => {
      if (Date.now() - last > 4000 || /Status|Digest/.test(line)) { last = Date.now(); log(`  ${line.trim()}`); }
    },
  });
  if (r.code !== 0) throw new Error(`docker pull failed: ${(r.stderr || r.stdout).trim().split('\n').pop()}`);
}

async function createContainer() {
  const args = [
    'run', '-d',
    '--name', P.FLA_CONTAINER,
    '--label', 'app=freeway',
    '-p', `127.0.0.1:${P.FLA_PORT}:3001`,
    '-v', `${P.FLA_VOLUME}:/app/server/data`,
    '--env-file', P.FLA_ENV_FILE,
    '--add-host', 'host.docker.internal:host-gateway',
    P.FLA_IMAGE,
  ];
  const r = await docker(args, { timeoutMs: 60_000 });
  if (r.code !== 0) throw new Error(`docker run failed: ${(r.stderr || r.stdout).trim().split('\n').pop()}`);
}

async function recentLogs(lines = 15) {
  const r = await docker(['logs', '--tail', String(lines), P.FLA_CONTAINER], { timeoutMs: 15_000 });
  return `${r.stdout}${r.stderr}`.trim();
}

async function isServing() {
  return isUp(`${P.FLA_URL}/api/ping`);
}

/** Make sure the container exists, runs, and answers. */
async function ensureRunning(state, log) {
  const d = await dockerStatus();
  if (!d.ok) throw new Error(d.reason);
  writeEnvFile(state);
  let st = await containerState();
  if (st === 'missing') {
    if (!(await imagePresent())) await pullImage(log);
    log('Creating the FreeLLMAPI container…');
    await createContainer();
  } else if (st !== 'running') {
    log('Starting the FreeLLMAPI container…');
    const r = await docker(['start', P.FLA_CONTAINER], { timeoutMs: 60_000 });
    if (r.code !== 0) throw new Error(`docker start failed: ${r.stderr.trim()}`);
  }
  try {
    await waitFor(isServing, { timeoutMs: 120_000, what: 'FreeLLMAPI to answer' });
  } catch (err) {
    throw new Error(`${err.message}. Last log lines:\n${await recentLogs()}`);
  }
}

/** Pull the newest image and recreate the container when it changed. */
async function updateImage(state, log) {
  const before = (await docker(['image', 'inspect', '-f', '{{.Id}}', P.FLA_IMAGE])).stdout.trim();
  await pullImage(log);
  const after = (await docker(['image', 'inspect', '-f', '{{.Id}}', P.FLA_IMAGE])).stdout.trim();
  if (before === after) { log('FreeLLMAPI is already the newest image.'); return false; }
  log('New FreeLLMAPI image: recreating the container (data volume is kept)…');
  await docker(['rm', '-f', P.FLA_CONTAINER]);
  await ensureRunning(state, log);
  return true;
}

async function stop() {
  await docker(['stop', P.FLA_CONTAINER], { timeoutMs: 60_000 });
}

// ── Admin API ───────────────────────────────────────────────────────────────

async function login(state) {
  const { adminEmail: email, adminPassword: password } = state.freellmapi;
  try {
    const r = await request(`${P.FLA_URL}/api/auth/login`, { method: 'POST', body: { email, password } });
    return r.token;
  } catch (err) {
    if (err.status === 401) {
      throw new Error('FreeLLMAPI rejected Freeway\'s admin login: this data volume already has a different account. '
        + `Remove it with "docker rm -f ${P.FLA_CONTAINER} && docker volume rm ${P.FLA_VOLUME}" to start fresh.`);
    }
    throw err;
  }
}

const auth = (token) => ({ authorization: `Bearer ${token}` });

async function unifiedKey(token) {
  return (await request(`${P.FLA_URL}/api/settings/api-key`, { headers: auth(token) })).apiKey;
}

/** Turn on every no-signup provider the catalog offers. Returns their names. */
async function enableKeyless(token) {
  const r = await request(`${P.FLA_URL}/api/keys/keyless-available/enable`, { method: 'POST', headers: auth(token), body: {} });
  const enabled = Array.isArray(r.enabled) ? r.enabled : [];
  return enabled.map((e) => (typeof e === 'string' ? e : e.platform || e.name)).filter(Boolean);
}

async function providers(token) {
  return (await request(`${P.FLA_URL}/api/keys/providers`, { headers: auth(token) })).providers ?? [];
}

async function addKey(token, platform, key, label = 'freeway') {
  return request(`${P.FLA_URL}/api/keys`, {
    method: 'POST', headers: auth(token), body: { platform, key, label }, timeoutMs: 60_000,
  });
}

/** Ask FreeLLMAPI to call the provider with this key now. */
async function checkKey(token, id) {
  const r = await request(`${P.FLA_URL}/api/health/check/${id}`, { method: 'POST', headers: auth(token), body: {}, timeoutMs: 60_000 });
  const row = (await listKeys(token)).find((k) => k.id === id);
  return { status: r.status === 'healthy' ? (row?.status ?? r.status) : r.status, error: row?.lastHealthError ?? null };
}

async function listKeys(token) {
  const r = await request(`${P.FLA_URL}/api/keys`, { headers: auth(token) });
  return Array.isArray(r) ? r : (r.keys ?? []);
}

async function removeKey(token, id) {
  return request(`${P.FLA_URL}/api/keys/${id}`, { method: 'DELETE', headers: auth(token) });
}

/** The OpenAI-style roster, with context windows and availability. */
async function models(apiKey) {
  const r = await request(`${P.FLA_URL}/v1/models`, { headers: { authorization: `Bearer ${apiKey}` }, timeoutMs: 30_000 });
  return r.data ?? [];
}

module.exports = {
  dockerStatus, containerState, ensureRunning, updateImage, stop, isServing, recentLogs,
  login, unifiedKey, enableKeyless, providers, addKey, checkKey, listKeys, removeKey, models,
};

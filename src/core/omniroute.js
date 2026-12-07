'use strict';
// OmniRoute: the front door OpenCode talks to. Freeway registers FreeLLMAPI
// as a custom OpenAI-compatible provider node, imports its models (with their
// context windows), builds fallback combos and mints the API key OpenCode
// uses. Management calls authenticate with OmniRoute's machine-bound CLI
// token, the same credential its own `omniroute` CLI uses on loopback.

const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const P = require('./paths');
const { run, findNodeRuntime, forgetRuntime, envWithRuntime } = require('./run');
const { request, isUp, waitFor } = require('./http');

async function runtimeOrThrow() {
  const rt = await findNodeRuntime();
  if (!rt) throw new Error('No Node.js 22.22.2+ or 24+ found. Install one with nvm (nvm install 24).');
  return rt;
}

/** Install OmniRoute globally into the chosen Node runtime if it is missing. */
async function ensureInstalled(log) {
  let rt = await runtimeOrThrow();
  if (rt.omniroute) return rt;
  log(`Installing OmniRoute with ${rt.npm} (one time)…`);
  const r = await run(rt.npm, ['install', '-g', 'omniroute'], { env: envWithRuntime(rt), timeoutMs: 15 * 60_000 });
  if (r.code !== 0) throw new Error(`npm install -g omniroute failed: ${r.stderr.trim().split('\n').pop()}`);
  forgetRuntime();
  rt = await runtimeOrThrow();
  if (!rt.omniroute) throw new Error('OmniRoute installed but its binary was not found.');
  return rt;
}

async function isServing() {
  return isUp(`${P.OMNI_URL}/api/health`);
}

async function ensureRunning(log) {
  const rt = await ensureInstalled(log);
  if (await isServing()) return rt;
  log('Starting OmniRoute in the background…');
  const r = await run(rt.omniroute, ['serve', '--daemon', '--no-open', '--no-tray', '--port', String(P.OMNI_PORT)], {
    env: envWithRuntime(rt), timeoutMs: 180_000,
  });
  if (r.code !== 0 && !(await isServing())) {
    throw new Error(`omniroute serve failed: ${(r.stderr || r.stdout).trim().split('\n').slice(-3).join(' ')}`);
  }
  await waitFor(isServing, { timeoutMs: 120_000, what: 'OmniRoute to answer' });
  return rt;
}

async function stop() {
  const rt = await findNodeRuntime();
  if (rt?.omniroute) await run(rt.omniroute, ['stop'], { env: envWithRuntime(rt), timeoutMs: 60_000 });
}

let tokenCache = null;

/** The machine token OmniRoute's CLI sends to a loopback server. */
async function cliToken() {
  if (tokenCache) return tokenCache;
  const rt = await runtimeOrThrow();
  if (!rt.omniroute) throw new Error('OmniRoute is not installed.');
  // bin/omniroute → …/node_modules/omniroute/bin/omniroute.mjs
  const pkgRoot = path.dirname(path.dirname(fs.realpathSync(rt.omniroute)));
  const mod = await import(pathToFileURL(path.join(pkgRoot, 'bin', 'cli', 'utils', 'cliToken.mjs')).href);
  tokenCache = { header: mod.CLI_TOKEN_HEADER || 'x-omniroute-cli-token', value: await mod.getCliToken() };
  return tokenCache;
}

async function api(method, p, body, timeoutMs) {
  const t = await cliToken();
  return request(`${P.OMNI_URL}${p}`, { method, body, headers: { [t.header]: t.value }, timeoutMs });
}

// ── FreeLLMAPI as a provider node ───────────────────────────────────────────

/** Create or update the FreeLLMAPI node and its connection. Returns ids. */
async function ensureFreeLlmApiNode(unifiedKey, log) {
  const baseUrl = `${P.FLA_URL}/v1`;
  const { nodes = [] } = await api('GET', '/api/provider-nodes');
  let node = nodes.find((n) => n.prefix === P.OMNI_NODE_PREFIX);
  if (!node) {
    log('Registering FreeLLMAPI as an OmniRoute provider…');
    node = (await api('POST', '/api/provider-nodes', {
      name: P.OMNI_NODE_NAME, prefix: P.OMNI_NODE_PREFIX, type: 'openai-compatible', apiType: 'chat', baseUrl,
    })).node;
  } else if (node.baseUrl !== baseUrl) {
    node = (await api('PUT', `/api/provider-nodes/${node.id}`, {
      name: node.name, prefix: node.prefix, apiType: 'chat', baseUrl,
    })).node ?? node;
  }

  const { connections = [] } = await api('GET', '/api/providers');
  let conn = connections.find((c) => c.provider === node.id);
  if (!conn) {
    conn = (await api('POST', '/api/providers', { provider: node.id, name: P.OMNI_NODE_NAME, apiKey: unifiedKey })).connection;
  } else {
    // The unified key may have been regenerated in FreeLLMAPI's dashboard.
    await api('PUT', `/api/providers/${conn.id}`, { apiKey: unifiedKey, isActive: true });
  }
  const test = await api('POST', `/api/providers/${conn.id}/test`, {}, 60_000);
  if (!test.valid) throw new Error(`OmniRoute could not reach FreeLLMAPI: ${test.error || 'test failed'}`);
  return { nodeId: node.id, connectionId: conn.id };
}

/** Re-import FreeLLMAPI's model list into OmniRoute. Returns the models. */
async function importModels(connectionId) {
  const r = await api('GET', `/api/providers/${connectionId}/models?refresh=true`, undefined, 120_000);
  return r.models ?? [];
}

// ── API key for OpenCode ────────────────────────────────────────────────────

/** Reuse the stored key if OmniRoute still has it, else mint a new one. */
async function ensureApiKey(saved = {}) {
  const { keys = [] } = await api('GET', '/api/keys');
  if (saved.apiKey && saved.apiKeyId && keys.some((k) => k.id === saved.apiKeyId)) {
    return { apiKey: saved.apiKey, apiKeyId: saved.apiKeyId, created: false };
  }
  // A key with our name but no stored secret is unusable: replace it.
  for (const k of keys.filter((k) => k.name === P.OMNI_KEY_NAME)) await api('DELETE', `/api/keys/${k.id}`);
  const created = await api('POST', '/api/keys', { name: P.OMNI_KEY_NAME });
  return { apiKey: created.key, apiKeyId: created.id, created: true };
}

// ── Combos ──────────────────────────────────────────────────────────────────

async function upsertCombo(combo) {
  const { combos = [] } = await api('GET', '/api/combos');
  const existing = combos.find((c) => c.name === combo.name);
  if (existing) return api('PUT', `/api/combos/${existing.id}`, combo);
  return api('POST', '/api/combos', combo);
}

async function listCombos() {
  return (await api('GET', '/api/combos')).combos ?? [];
}

// ── Inference check ─────────────────────────────────────────────────────────

/** One tiny request through OmniRoute, as OpenCode would send it. */
async function chatTest(apiKey, model) {
  const started = Date.now();
  const res = await fetch(`${P.OMNI_URL}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model, messages: [{ role: 'user', content: 'Reply with the single word: ready' }], max_tokens: 400 }),
    signal: AbortSignal.timeout(180_000),
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { /* keep text */ }
  if (!res.ok) throw new Error(`Test request failed (${res.status}): ${data?.error?.message || text.slice(0, 200)}`);
  const msg = data?.choices?.[0]?.message ?? {};
  return {
    ms: Date.now() - started,
    servedBy: data?.model || model,
    reply: String(msg.content || msg.reasoning || '').trim().slice(0, 120),
  };
}

module.exports = {
  ensureInstalled, ensureRunning, isServing, stop, api,
  ensureFreeLlmApiNode, importModels, ensureApiKey, upsertCombo, listCombos, chatTest,
};

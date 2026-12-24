// @ts-check
'use strict';
// OmniRoute: the front door OpenCode talks to. Freeway registers FreeLLMAPI
// as a custom OpenAI-compatible provider node, imports its models (with their
// context windows), builds fallback combos and mints the API key OpenCode
// uses. Management calls authenticate with OmniRoute's machine-bound CLI
// token, the same credential its own `omniroute` CLI uses on loopback.

const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { P, OMNI_NODE_NAME, OMNI_NODE_PREFIX, OMNI_KEY_NAME, OMNIROUTE_SPEC } = require('./paths');
const { request, isUp, waitFor, HttpError } = require('./http');
const { run, runTool, findNodeRuntime, forgetRuntimes } = require('./run');

const lastLines = (text, n) => String(text || '').trim().split(/\r?\n/).slice(-n).join(' ');

async function runtimeOrErr() {
  const rt = await findNodeRuntime();
  if (!rt) throw new Error('No Node.js 22.22.2+ or 24+ found. Install it from https://nodejs.org (or nvm install 24).');
  return rt;
}

/** Install OmniRoute globally into the chosen Node runtime if it is missing. */
async function ensureInstalled(log, signal) {
  let rt = await runtimeOrErr();
  if (rt.omniroute) return rt;
  if (!rt.npm) throw new Error(`npm was not found next to ${rt.node}. Install OmniRoute yourself: npm i -g omniroute`);
  log(`Installing OmniRoute with npm (${OMNIROUTE_SPEC}, node ${rt.version}, one time)…`);
  const r = await runTool(rt, rt.npm, ['install', '-g', OMNIROUTE_SPEC], { timeout: 15 * 60, signal });
  if (r.code !== 0) throw new Error(`npm install -g ${OMNIROUTE_SPEC} failed: ${lastLines(r.stderr, 1)}`);
  forgetRuntimes();
  rt = await runtimeOrErr();
  if (!rt.omniroute) throw new Error('OmniRoute installed but its binary was not found.');
  return rt;
}

async function isServing() {
  return isUp(`${P.omniUrl()}/api/health`);
}

async function ensureRunning(log, signal) {
  const rt = await ensureInstalled(log, signal);
  if (await isServing()) return rt;
  log('Starting OmniRoute in the background…');
  const omni = /** @type {import('./run').Tool} */ (rt.omniroute);
  const r = await runTool(rt, omni, ['serve', '--daemon', '--no-open', '--no-tray', '--port', String(P.omniPort)], {
    timeout: 180,
    signal,
  });
  if (signal && signal.aborted) throw new Error('stopped');
  if (r.code !== 0 && !(await isServing())) {
    throw new Error(`omniroute serve failed: ${lastLines(r.stderr.trim() ? r.stderr : r.stdout, 3)}`);
  }
  await waitFor(isServing, 120, 'OmniRoute to answer', () => Boolean(signal && signal.aborted));
  return rt;
}

async function stop() {
  const rt = await findNodeRuntime();
  if (rt && rt.omniroute) await runTool(rt, rt.omniroute, ['stop'], { timeout: 60 });
}

/** @type {{ header: string, value: string } | null} */
let token = null;

/** The machine token OmniRoute's CLI sends to a loopback server, computed by
 * OmniRoute's own code so it always matches the installed version. */
async function cliToken() {
  if (token) return token;
  const rt = await runtimeOrErr();
  if (!rt.omnirouteRoot) throw new Error('OmniRoute is not installed.');
  const module = pathToFileURL(path.join(rt.omnirouteRoot, 'bin', 'cli', 'utils', 'cliToken.mjs')).href;
  const script =
    '(async () => {' +
    ' const m = await import(process.argv[1]);' +
    ' const value = await m.getCliToken();' +
    " process.stdout.write(JSON.stringify({ header: m.CLI_TOKEN_HEADER || 'x-omniroute-cli-token', value }));" +
    '})().catch((e) => { console.error(e.message); process.exit(1); });';
  const r = await run(rt.node, ['-e', script, module], { timeout: 30 });
  if (r.code !== 0) throw new Error(`Could not read OmniRoute's CLI token: ${lastLines(r.stderr, 1)}`);
  const v = JSON.parse(r.stdout.trim());
  token = { header: String(v.header), value: String(v.value) };
  return token;
}

function forgetToken() {
  token = null;
}

/** A management call. */
async function api(method, p, body, timeout = 20) {
  const t = await cliToken();
  return request(`${P.omniUrl()}${p}`, { method, body, headers: { [t.header]: t.value }, timeout });
}

const asList = (v) => (Array.isArray(v) ? v : []);

/** Create or update the FreeLLMAPI node and its connection. `{nodeId, connectionId}` */
async function ensureFreeLlmApiNode(unifiedKey, log) {
  const baseUrl = `${P.flaUrl()}/v1`;
  const nodes = asList((await api('GET', '/api/provider-nodes')).nodes);
  let node = nodes.find((n) => n.prefix === OMNI_NODE_PREFIX) || null;
  if (!node) {
    log('Registering FreeLLMAPI as an OmniRoute provider…');
    const body = { name: OMNI_NODE_NAME, prefix: OMNI_NODE_PREFIX, type: 'openai-compatible', apiType: 'chat', baseUrl };
    node = (await api('POST', '/api/provider-nodes', body)).node;
  } else if (node.baseUrl !== baseUrl) {
    const body = { name: node.name, prefix: node.prefix, apiType: 'chat', baseUrl };
    const r = await api('PUT', `/api/provider-nodes/${node.id}`, body);
    node = r.node ?? node;
  }

  const connections = asList((await api('GET', '/api/providers')).connections);
  let conn = connections.find((c) => c.provider === node.id) || null;
  if (!conn) {
    conn = (await api('POST', '/api/providers', { provider: node.id, name: OMNI_NODE_NAME, apiKey: unifiedKey })).connection;
  } else {
    // The unified key may have been regenerated in FreeLLMAPI's dashboard.
    await api('PUT', `/api/providers/${conn.id}`, { apiKey: unifiedKey, isActive: true });
  }
  const test = await api('POST', `/api/providers/${conn.id}/test`, {}, 60);
  if (!test || !test.valid) throw new Error(`OmniRoute could not reach FreeLLMAPI: ${(test && test.error) || 'test failed'}`);
  return { nodeId: node.id, connectionId: conn.id };
}

/** Re-import FreeLLMAPI's model list into OmniRoute. */
async function importModels(connectionId) {
  return asList((await api('GET', `/api/providers/${connectionId}/models?refresh=true`, undefined, 120)).models);
}

/** Reuse the stored key if OmniRoute still has it, else mint one. `{apiKey, apiKeyId, created}` */
async function ensureApiKey(saved) {
  const keys = asList((await api('GET', '/api/keys')).keys);
  if (saved && saved.apiKey && saved.apiKeyId && keys.some((k) => k.id === saved.apiKeyId)) {
    return { apiKey: saved.apiKey, apiKeyId: saved.apiKeyId, created: false };
  }
  // A key with our name but no stored secret is unusable: replace it.
  for (const k of keys.filter((k) => k.name === OMNI_KEY_NAME)) await api('DELETE', `/api/keys/${k.id}`);
  const created = await api('POST', '/api/keys', { name: OMNI_KEY_NAME });
  return { apiKey: created.key, apiKeyId: created.id, created: true };
}

async function listCombos() {
  return asList((await api('GET', '/api/combos')).combos);
}

async function upsertCombo(combo) {
  const existing = (await listCombos()).find((c) => c.name === combo.name);
  return existing ? api('PUT', `/api/combos/${existing.id}`, combo) : api('POST', '/api/combos', combo);
}

/** One tiny request through OmniRoute, as OpenCode would send it. `{ms, servedBy, reply}` */
async function chatTest(apiKey, model, signal) {
  const started = Date.now();
  const body = {
    model,
    messages: [{ role: 'user', content: 'Reply with the single word: ready' }],
    max_tokens: 400,
  };
  let data;
  try {
    data = await request(`${P.omniUrl()}/v1/chat/completions`, { method: 'POST', body, bearer: apiKey, timeout: 180, signal });
  } catch (err) {
    if (err instanceof HttpError && err.status) {
      const b = err.body;
      const msg = (b && b.error && b.error.message) || (typeof b === 'string' ? b : b ? JSON.stringify(b) : '');
      throw new Error(`Test request failed (${err.status}): ${String(msg).slice(0, 200)}`);
    }
    throw err;
  }
  const msg = (data && data.choices && data.choices[0] && data.choices[0].message) || {};
  const reply = msg.content || msg.reasoning || '';
  return {
    ms: Date.now() - started,
    servedBy: (data && data.model) || model,
    reply: (typeof reply === 'string' ? reply : JSON.stringify(reply)).trim().slice(0, 120),
  };
}

module.exports = {
  ensureInstalled,
  ensureRunning,
  isServing,
  stop,
  forgetToken,
  ensureFreeLlmApiNode,
  importModels,
  ensureApiKey,
  upsertCombo,
  listCombos,
  chatTest,
};

// @ts-check
'use strict';
// The one button. Every step is idempotent, so "Set up" and "Sync again" are
// the same call: start what is stopped, refresh what changed, rewrite the
// OpenCode config, then prove it works with a real request.

const { EventEmitter } = require('node:events');
const { P } = require('./paths');
const fla = require('./freellmapi');
const native = require('./native');
const omni = require('./omniroute');
const oc = require('./opencode');
const models = require('./models');
const providers = require('./providers');
const state = require('./state');
const { findNodeRuntime, findFlaRuntime } = require('./run');

const STEPS = [
  { id: 'freellmapi', label: 'Start FreeLLMAPI (free-tier pool)' },
  { id: 'catalog', label: 'Fetch free models' },
  { id: 'omniroute', label: 'Start OmniRoute (router)' },
  { id: 'wire', label: 'Connect FreeLLMAPI to OmniRoute' },
  { id: 'opencode', label: 'Configure OpenCode' },
  { id: 'test', label: 'Test a real request' },
];

const label = (id) => (STEPS.find((s) => s.id === id) || { label: id }).label;

/** What a setup ended by Stop rejects with. The sidebar and commands stay quiet about it. */
const STOPPED = 'Setup stopped.';

class StoppedError extends Error {
  constructor() {
    super(STOPPED);
    this.name = 'StoppedError';
  }
}

/**
 * Everything setup reports: `{type: 'step', id, status, detail}` with status
 * run | ok | fail | skip, or `{type: 'log', line}`.
 */
const events = new EventEmitter();

function log(line) {
  state.appendLog(line);
  events.emit('event', { type: 'log', line });
}

/**
 * @param {string} id
 * @param {() => Promise<string | void>} fn
 * @param {AbortSignal} signal
 */
async function step(id, fn, signal) {
  if (signal.aborted) throw new StoppedError();
  events.emit('event', { type: 'step', id, status: 'run' });
  try {
    const detail = (await fn()) || '';
    if (signal.aborted) throw new StoppedError();
    events.emit('event', { type: 'step', id, status: 'ok', detail: detail || undefined });
    log(`✔ ${label(id)}${detail ? ` — ${detail}` : ''}`);
  } catch (err) {
    if (signal.aborted) {
      events.emit('event', { type: 'step', id, status: 'skip', detail: STOPPED });
      log(`■ ${label(id)} — stopped`);
      throw new StoppedError();
    }
    const message = err && err.message ? err.message : String(err);
    events.emit('event', { type: 'step', id, status: 'fail', detail: message });
    log(`✖ ${id}: ${message}`);
    throw err instanceof Error ? err : new Error(message);
  }
}

/**
 * @param {boolean} skipTest
 * @param {AbortSignal} signal
 */
async function runSetup(skipTest, signal) {
  const st = state.loadWithSecrets();
  let unified = '';
  /** @type {ReturnType<typeof models.plan> | null} */
  let picked = null;
  /** @type {{ apiKey: string, apiKeyId: string } | null} */
  let key = null;
  /** @type {ReturnType<typeof oc.writeProvider> | null} */
  let written = null;
  let test = null;

  await step('freellmapi', async () => {
    const mode = await native.ensureRunning(st, log, signal);
    const token = await fla.login(st);
    unified = await fla.unifiedKey(token);
    const added = await fla.enableKeyless(token);
    const ps = await fla.providers(token);
    const configured = ps.filter((p) => p.configured && p.kind === 'chat' && p.modelCount > 0).length;
    const extra = added.length ? ` (+${added.join(', ')})` : '';
    const where = mode === 'external' ? `, using the FreeLLMAPI already on port ${P.flaPort}` : '';
    return `${configured} providers active${extra}${where}`;
  }, signal);

  await step('catalog', async () => {
    const roster = await fla.models(unified);
    const pinned = Array.isArray(st.opencode.pinned) ? st.opencode.pinned.filter((v) => typeof v === 'string') : [];
    picked = models.plan(roster, pinned);
    if (picked.available === 0) throw new Error('FreeLLMAPI has no usable models yet. Add a free provider key and try again.');
    return `${picked.available} of ${picked.total} free models usable right now`;
  }, signal);
  const plan = /** @type {ReturnType<typeof models.plan>} */ (/** @type {unknown} */ (picked));

  await step('omniroute', async () => {
    const rt = await omni.ensureRunning(log, signal);
    return `node ${rt.version}`;
  }, signal);

  await step('wire', async () => {
    const wired = await omni.ensureFreeLlmApiNode(unified, log);
    const imported = await omni.importModels(wired.connectionId);
    for (const combo of plan.combos) await omni.upsertCombo(combo);
    key = await omni.ensureApiKey(st.omniroute);
    state.update('omniroute', { ...wired, apiKey: key.apiKey, apiKeyId: key.apiKeyId });
    return `${imported.length} models imported, combos: ${plan.combos.map((c) => c.name).join(', ')}`;
  }, signal);
  const apiKey = /** @type {{ apiKey: string }} */ (/** @type {unknown} */ (key)).apiKey;

  await step('opencode', async () => {
    written = oc.writeProvider(apiKey, plan.opencodeModels, plan.defaultModel, plan.smallModel);
    const shadows = oc.overridingFiles();
    if (shadows.length) {
      log(`⚠ These files also define provider "omniroute" and may override Freeway: ${shadows.join(', ')}`);
    }
    if (written.backup) log(`Previous OpenCode config saved to ${written.backup}`);
    if (!(await oc.status()).installed) log('⚠ OpenCode is not installed yet; the config is ready for when it is.');
    return `${Object.keys(plan.opencodeModels).length} models, default ${written.model}`;
  }, signal);
  const model = /** @type {{ model: string }} */ (/** @type {unknown} */ (written)).model;

  if (skipTest) {
    events.emit('event', { type: 'step', id: 'test', status: 'skip' });
  } else {
    await step('test', async () => {
      test = await omni.chatTest(apiKey, plan.defaultModel, signal);
      return `answered in ${(test.ms / 1000).toFixed(1)}s via ${test.servedBy}`;
    }, signal);
  }

  const summary = {
    at: new Date().toISOString(),
    available: plan.available,
    total: plan.total,
    autoContext: plan.autoCtx,
    listed: plan.listed,
    combos: plan.combos.map((c) => ({ name: c.name, label: c.displayName, context: c.context_length, models: c.models })),
    model,
    test,
  };
  state.update('opencode', { lastSync: summary });
  return summary;
}

/** @type {Promise<any> | null} */
let running = null;
/** Aborts the running setup. @type {AbortController | null} */
let controller = null;

/** Run the whole setup; a second call while one runs joins it. */
function setup(skipTest = false) {
  if (!running) {
    const own = new AbortController();
    controller = own;
    running = runSetup(skipTest, own.signal).finally(() => {
      running = null;
      if (controller === own) controller = null;
      events.emit('event', { type: 'done' });
    });
  }
  return running;
}

const isStopped = (err) => Boolean(err && (err.name === 'StoppedError' || err.message === STOPPED));

const isRunning = () => running != null;

/** Fast, read-only health of every piece, for the sidebar and status bar. */
async function status() {
  const st = state.load();
  const [flaUp, ownPid, omniUp, opencode, rt, flaRt] = await Promise.all([
    fla.isServing(),
    native.ownPid(),
    omni.isServing(),
    oc.status(),
    findNodeRuntime(),
    findFlaRuntime(),
  ]);
  const build = native.installed();
  return {
    node: rt
      ? { ok: true, version: rt.version, bin: rt.node, omniroute: Boolean(rt.omniroute), npm: Boolean(flaRt) }
      : { ok: false },
    freellmapi: {
      serving: flaUp,
      // native: ours; external: something else on the port (e.g. the Freeway app's Docker container)
      mode: flaUp ? (ownPid ? 'native' : 'external') : 'stopped',
      installed: build ? build.version : null,
      url: P.flaUrl(),
    },
    omniroute: { serving: omniUp, url: P.omniUrl() },
    opencode,
    lastSync: st.opencode && st.opencode.lastSync ? st.opencode.lastSync : null,
    setupRunning: isRunning(),
  };
}

async function flaToken() {
  const st = state.loadWithSecrets();
  if (!(await fla.isServing())) throw new Error('FreeLLMAPI is not running. Press "Set up free AI" first.');
  return fla.login(st);
}

async function providerList() {
  return providers.decorate(await fla.providers(await flaToken()));
}

/** `{status, platform}`. A key the provider rejects is removed again. */
async function addProviderKey(platform, key) {
  const token = await flaToken();
  const saved = await fla.addKey(token, platform, key.trim());
  if (saved == null || saved.id == null) return { status: (saved && saved.status) ?? 'unknown', platform };
  const check = await fla.checkKey(token, saved.id);
  if (check.status === 'invalid') {
    await fla.removeKey(token, saved.id);
    throw new Error(`The provider rejected that key${check.error ? ` (${check.error})` : ''}. Nothing was saved.`);
  }
  log(`Added a ${platform} key (${check.status}).`);
  return { status: check.status, platform };
}

/** `{removed}`: how many keys for this platform were deleted. */
async function removeProviderKeys(platform) {
  const token = await flaToken();
  const keys = (await fla.listKeys(token)).filter((k) => k.platform === platform);
  for (const k of keys) await fla.removeKey(token, k.id);
  log(`Removed ${keys.length} ${platform} key(s).`);
  return { removed: keys.length };
}

/** Stop both services. `{freellmapi: 'stopped' | 'not-ours' | 'not-running'}` */
async function stopAll() {
  // A setup in flight would otherwise keep waiting for, or restart, what we
  // stop. End it first; it unwinds within a couple of seconds.
  const job = running;
  if (job && controller) {
    log('Stopping the setup that is running…');
    controller.abort();
    await job.catch(() => undefined);
  }
  const [ours] = await Promise.all([native.stop(), omni.stop()]);
  omni.forgetToken();
  const left = !ours && (await fla.isServing());
  log('Stopped OmniRoute and FreeLLMAPI.');
  return { freellmapi: ours ? 'stopped' : left ? 'not-ours' : 'not-running' };
}

/** Login details for FreeLLMAPI's own dashboard, for power users. */
function dashboardLogin() {
  const st = state.loadWithSecrets();
  return { url: P.flaUrl(), email: st.freellmapi.adminEmail, password: st.freellmapi.adminPassword };
}

async function updateFreeLlmApi() {
  return native.update(state.loadWithSecrets(), log);
}

module.exports = {
  STEPS,
  STOPPED,
  isStopped,
  events,
  setup,
  isRunning,
  status,
  providerList,
  addProviderKey,
  removeProviderKeys,
  stopAll,
  dashboardLogin,
  updateFreeLlmApi,
  log,
};

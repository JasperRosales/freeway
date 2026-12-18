'use strict';
// The one button. Every step is idempotent, so "Set up" and "Sync again" are
// the same call: start what is stopped, refresh what changed, rewrite the
// OpenCode config, then prove it works with a real request.

const fs = require('node:fs');
const P = require('./paths');
const S = require('./state');
const FLA = require('./freellmapi');
const OMNI = require('./omniroute');
const OC = require('./opencode');
const { plan } = require('./models');
const { decorate } = require('./providers');
const { findNodeRuntime } = require('./run');

const STEPS = [
  { id: 'freellmapi', label: 'Start FreeLLMAPI (free-tier pool)' },
  { id: 'catalog', label: 'Fetch free models' },
  { id: 'omniroute', label: 'Start OmniRoute (router)' },
  { id: 'wire', label: 'Connect FreeLLMAPI to OmniRoute' },
  { id: 'opencode', label: 'Configure OpenCode' },
  { id: 'test', label: 'Test a real request' },
];

function fileLogger() {
  S.ensureDir(P.APP_DIR);
  return (line) => {
    try { fs.appendFileSync(P.LOG_FILE, `${new Date().toISOString()} ${line}\n`, { mode: 0o600 }); } catch { /* best effort */ }
  };
}

/**
 * Run the whole setup. `emit` receives {type:'step', id, status, detail} and
 * {type:'log', line}. Resolves to the summary saved in state.lastSync.
 */
async function setup(emit = () => {}, { skipTest = false } = {}) {
  const toFile = fileLogger();
  const log = (line) => { toFile(line); emit({ type: 'log', line }); };
  const step = async (id, fn) => {
    emit({ type: 'step', id, status: 'run' });
    try {
      const detail = await fn();
      emit({ type: 'step', id, status: 'ok', detail });
      log(`✔ ${STEPS.find((s) => s.id === id).label}${detail ? ` — ${detail}` : ''}`);
    } catch (err) {
      emit({ type: 'step', id, status: 'fail', detail: err.message });
      log(`✖ ${id}: ${err.message}`);
      throw err;
    }
  };

  const state = S.loadWithSecrets();
  let unified;
  let roster;
  let picked;
  let wired;
  let key;
  let written;
  let test = null;

  await step('freellmapi', async () => {
    await FLA.ensureRunning(state, log);
    const token = await FLA.login(state);
    unified = await FLA.unifiedKey(token);
    const added = await FLA.enableKeyless(token);
    const ps = await FLA.providers(token);
    const configured = ps.filter((p) => p.configured && p.kind === 'chat' && p.modelCount > 0);
    return `${configured.length} providers active${added.length ? ` (+${added.join(', ')})` : ''}`;
  });

  await step('catalog', async () => {
    roster = await FLA.models(unified);
    picked = plan(roster, { pinned: state.opencode.pinned ?? [] });
    if (!picked.available) throw new Error('FreeLLMAPI has no usable models yet. Add a free provider key and try again.');
    return `${picked.available} of ${picked.total} free models usable right now`;
  });

  await step('omniroute', async () => {
    const rt = await OMNI.ensureRunning(log);
    return `node ${rt.version}`;
  });

  await step('wire', async () => {
    wired = await OMNI.ensureFreeLlmApiNode(unified, log);
    const imported = await OMNI.importModels(wired.connectionId);
    for (const combo of picked.combos) await OMNI.upsertCombo(combo);
    key = await OMNI.ensureApiKey(state.omniroute);
    S.update('omniroute', { ...wired, apiKey: key.apiKey, apiKeyId: key.apiKeyId });
    return `${imported.length} models imported, combos: ${picked.combos.map((c) => c.name).join(', ')}`;
  });

  await step('opencode', async () => {
    written = OC.writeProvider({
      apiKey: key.apiKey,
      models: picked.opencodeModels,
      defaultModel: picked.defaultModel,
      smallModel: picked.smallModel,
    });
    const shadows = OC.overridingFiles();
    if (shadows.length) log(`⚠ These files also define provider "omniroute" and may override Freeway: ${shadows.join(', ')}`);
    if (written.backup) log(`Previous OpenCode config saved to ${written.backup}`);
    const oc = await OC.status();
    if (!oc.installed) log('⚠ OpenCode is not installed yet; the config is ready for when it is.');
    return `${Object.keys(picked.opencodeModels).length} models, default ${written.model}`;
  });

  if (!skipTest) {
    await step('test', async () => {
      test = await OMNI.chatTest(key.apiKey, picked.defaultModel);
      return `answered in ${(test.ms / 1000).toFixed(1)}s via ${test.servedBy}`;
    });
  } else {
    emit({ type: 'step', id: 'test', status: 'skip' });
  }

  const summary = {
    at: new Date().toISOString(),
    available: picked.available,
    total: picked.total,
    autoContext: picked.autoCtx,
    listed: picked.listed,
    combos: picked.combos.map((c) => ({ name: c.name, label: c.displayName, context: c.context_length, models: c.models })),
    model: written.model,
    test,
  };
  S.update('opencode', { lastSync: summary });
  return summary;
}

/** Fast, read-only health of every piece, for the dashboard header. */
async function status() {
  const state = S.load();
  const [docker, container, flaUp, omniUp, oc, rt] = await Promise.all([
    FLA.dockerStatus(),
    FLA.containerState(),
    FLA.isServing(),
    OMNI.isServing(),
    OC.status(),
    findNodeRuntime(),
  ]);
  return {
    docker,
    node: rt ? { ok: true, version: rt.version, bin: rt.node, omniroute: Boolean(rt.omniroute) } : { ok: false },
    freellmapi: { container, serving: flaUp, url: P.FLA_URL },
    omniroute: { serving: omniUp, url: P.OMNI_URL },
    opencode: oc,
    lastSync: state.opencode?.lastSync ?? null,
  };
}

async function flaToken() {
  const state = S.loadWithSecrets();
  if (!(await FLA.isServing())) throw new Error('FreeLLMAPI is not running. Press "Set up" first.');
  return FLA.login(state);
}

async function providerList() {
  return decorate(await FLA.providers(await flaToken()));
}

async function addProviderKey(platform, key) {
  const token = await flaToken();
  const saved = await FLA.addKey(token, platform, key.trim());
  if (saved.id == null) return { status: saved.status ?? 'unknown', platform };
  const check = await FLA.checkKey(token, saved.id);
  if (check.status === 'invalid') {
    await FLA.removeKey(token, saved.id);
    throw new Error(`The provider rejected that key${check.error ? ` (${check.error})` : ''}. Nothing was saved.`);
  }
  return { status: check.status, platform };
}

async function removeProviderKeys(platform) {
  const token = await flaToken();
  const keys = (await FLA.listKeys(token)).filter((k) => k.platform === platform);
  for (const k of keys) await FLA.removeKey(token, k.id);
  return { removed: keys.length };
}

async function stopAll() {
  await Promise.allSettled([FLA.stop(), OMNI.stop()]);
}

/** Login details for FreeLLMAPI's own dashboard, for power users. */
function dashboardLogin() {
  const st = S.loadWithSecrets();
  return { url: P.FLA_URL, email: st.freellmapi.adminEmail, password: st.freellmapi.adminPassword };
}

module.exports = {
  STEPS, setup, status, providerList, addProviderKey, removeProviderKeys, stopAll, dashboardLogin,
};

// Wiring: buttons → extension requests, setup events → DOM.
(() => {
'use strict';

const { renderSigns, renderSteps, renderModels, renderProviders } = window.render;
const vscode = acquireVsCodeApi();
const $ = (id) => document.getElementById(id);

let seq = 0;
const pending = new Map();

/** Ask the extension for something. Rejects with its error message. */
function call(method, ...args) {
  return new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    vscode.postMessage({ id, method, args });
  });
}

let steps = [];
let stepStates = {};
let running = false;
let status = null;
let providersShown = false;

function toast(text, kind = 'ok') {
  const t = $('toast');
  t.textContent = text;
  t.dataset.kind = kind;
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { t.hidden = true; }, 6000);
}

function log(line) {
  const pre = $('log');
  pre.textContent += `${line}\n`;
  pre.scrollTop = pre.scrollHeight;
}

function showError(message) {
  const box = $('error');
  box.hidden = !message;
  box.textContent = message || '';
}

function paintButtons() {
  const go = $('go');
  go.disabled = running || !status;
  go.textContent = running ? 'Setting up…' : status && status.lastSync ? 'Sync again' : 'Set up free AI';
  $('go-note').textContent = status && status.lastSync && !running
    ? 'Re-fetches the free models, restarts anything stopped and rewrites the OpenCode config.'
    : status && !status.freellmapi.installed && !status.freellmapi.serving
      ? 'Installs FreeLLMAPI on Node (a few minutes, first time only), starts OmniRoute, fetches every free model and points OpenCode at them. No Docker needed.'
      : 'Starts FreeLLMAPI and OmniRoute, fetches every free model and points OpenCode at them. No Docker needed.';
  $('launch').disabled = !(status && status.opencode.installed && status.opencode.configured);
  // Once everything runs, opening OpenCode is the main thing to do.
  const ready = status && status.freellmapi.serving && status.omniroute.serving && status.opencode.configured;
  go.classList.toggle('secondary', Boolean(ready) && !running);
}

function paint(s) {
  status = s;
  renderSigns(s);
  renderModels($('models'), s.lastSync);
  running = running || s.setupRunning;
  paintButtons();
  if (s.freellmapi.serving && !providersShown) loadProviders();
}

async function loadProviders() {
  try {
    const data = await call('providers');
    providersShown = true;
    renderProviders($('providers'), data, {
      onAdd: addKey,
      onRemove: removeKey,
      onOpen: (url) => call('openUrl', url),
    });
  } catch (err) {
    log(`Providers: ${err.message}`);
  }
}

async function runSetup() {
  if (running) return;
  running = true;
  showError('');
  stepStates = {};
  renderSteps($('steps'), steps, stepStates);
  paintButtons();
  try {
    const summary = await call('setup');
    // null: the user declined the download, or pressed Stop.
    if (summary) toast(`Ready: ${summary.available} free models, OpenCode uses ${String(summary.model).replace('omniroute/', '')}.`);
  } catch (err) {
    showError(err.message);
  } finally {
    running = false;
    providersShown = false;
    paint(await call('status'));
  }
}

async function addKey(provider, key, input) {
  input.disabled = true;
  try {
    const r = await call('addKey', provider.platform, key);
    input.value = '';
    toast(r.status === 'healthy' || r.status === 'unknown'
      ? `Added ${provider.name}. Syncing its models into OpenCode…`
      : `Added ${provider.name}, but its key check said "${r.status}". Syncing anyway…`);
    providersShown = false;
    loadProviders();
  } catch (err) {
    toast(`${provider.name}: ${err.message}`, 'fail');
  } finally {
    input.disabled = false;
  }
}

async function removeKey(provider) {
  const r = await call('removeKey', provider).catch((err) => { toast(err.message, 'fail'); return null; });
  if (r) {
    providersShown = false;
    loadProviders();
  }
}

function onEvent(e) {
  if (e.type === 'log') log(e.line);
  if (e.type === 'step') {
    if (e.status === 'run' && e.id === steps[0]?.id) {
      stepStates = {};
      showError('');
    }
    running = true;
    stepStates[e.id] = { status: e.status, detail: e.detail };
    if (e.status === 'fail') showError(e.detail);
    renderSteps($('steps'), steps, stepStates);
    paintButtons();
  }
  if (e.type === 'done') {
    running = false;
    paintButtons();
  }
}

window.addEventListener('message', (event) => {
  const m = event.data;
  if (m.type === 'reply') {
    const p = pending.get(m.id);
    if (!p) return;
    pending.delete(m.id);
    if (m.ok) p.resolve(m.value);
    else p.reject(new Error(m.error));
  } else if (m.type === 'event') {
    onEvent(m.event);
  } else if (m.type === 'status') {
    paint(m.status);
  }
});

$('go').addEventListener('click', runSetup);
$('launch').addEventListener('click', () => call('openOpenCode').catch((err) => toast(err.message, 'fail')));
$('open-fla').addEventListener('click', () => call('dashboard', 'freellmapi'));
$('open-omni').addEventListener('click', () => call('dashboard', 'omniroute'));
$('stop').addEventListener('click', async () => {
  $('stop').disabled = true;
  await call('stop').catch((err) => toast(err.message, 'fail'));
  $('stop').disabled = false;
  stepStates = {};
  renderSteps($('steps'), steps, stepStates);
});
for (const b of document.querySelectorAll('[data-command]')) {
  b.addEventListener('click', () => call('command', b.dataset.command));
}

(async () => {
  const snap = await call('snapshot');
  steps = snap.steps;
  stepStates = snap.run.steps || {};
  running = snap.running;
  for (const line of snap.run.log || []) log(line);
  const s = snap.status;
  const allUp = s && s.lastSync && s.freellmapi.serving && s.omniroute.serving;
  if (!Object.keys(stepStates).length && allUp) {
    for (const st of steps) stepStates[st.id] = { status: 'ok' };
    if (s.lastSync.test) stepStates.test = { status: 'ok', detail: `Last answer took ${(s.lastSync.test.ms / 1000).toFixed(1)}s` };
  }
  const failed = Object.values(stepStates).find((st) => st.status === 'fail');
  if (failed && !running) showError(failed.detail);
  renderSteps($('steps'), steps, stepStates);
  if (s) paint(s);
})();
})();

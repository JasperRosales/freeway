'use strict';
// Wiring: buttons → IPC, pipeline events → DOM.

const { renderSigns, renderSteps, renderModels, renderProviders } = window.render;
const api = window.freeway;
const $ = (id) => document.getElementById(id);

let steps = [];
let stepStates = {};
let running = false;
let lastStatus = null;

function toast(text, kind = 'ok') {
  const t = $('toast');
  t.textContent = text;
  t.dataset.kind = kind;
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { t.hidden = true; }, 5000);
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

function setGoLabel() {
  const go = $('go');
  go.disabled = running;
  if (running) go.textContent = 'Setting up…';
  else go.textContent = lastStatus?.lastSync ? 'Sync again' : 'Set up free AI';
  $('go-note').textContent = lastStatus?.lastSync && !running
    ? 'Re-fetches the free models, restarts anything stopped and rewrites the OpenCode config.'
    : 'Starts FreeLLMAPI and OmniRoute, fetches every free model, and points OpenCode at them.';
}

async function refresh() {
  try {
    lastStatus = await api.status();
  } catch (err) {
    showError(err.message);
    return;
  }
  renderSigns(lastStatus);
  renderModels($('models'), lastStatus.lastSync);
  $('launch').disabled = !(lastStatus.opencode.installed && lastStatus.opencode.configured);
  setGoLabel();
  if (lastStatus.freellmapi.serving) loadProviders();
}

async function loadProviders() {
  try {
    const data = await api.providers();
    renderProviders($('providers'), data, { onAdd: addKey, onRemove: removeKey, onOpen: (url) => api.open(url) });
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
  setGoLabel();
  try {
    const summary = await api.setup();
    toast(`Ready: ${summary.available} free models, OpenCode uses ${summary.model.replace('omniroute/', '')}.`);
  } catch (err) {
    showError(String(err.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''));
  } finally {
    running = false;
    await refresh();
  }
}

async function addKey(provider, key, input) {
  input.disabled = true;
  try {
    const r = await api.addKey(provider.platform, key);
    input.value = '';
    toast(r.status === 'healthy' || r.status === 'unknown'
      ? `Added ${provider.name}. Syncing its models into OpenCode…`
      : `Added ${provider.name}, but its key check said "${r.status}". Syncing anyway…`);
    await loadProviders();
    await runSetup();
  } catch (err) {
    toast(`${provider.name}: ${err.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')}`, 'fail');
  } finally {
    input.disabled = false;
  }
}

async function removeKey(provider) {
  if (!confirm(`Remove your ${provider.name} key from FreeLLMAPI?`)) return;
  const r = await api.removeKey(provider.platform);
  toast(`Removed ${r.removed} ${provider.name} key${r.removed === 1 ? '' : 's'}. Press Sync again to update OpenCode.`);
  loadProviders();
}

api.onEvent((e) => {
  if (e.type === 'log') log(e.line);
  if (e.type === 'step') {
    stepStates[e.id] = { status: e.status, detail: e.detail };
    renderSteps($('steps'), steps, stepStates);
  }
});

$('go').addEventListener('click', runSetup);
$('launch').addEventListener('click', async () => {
  try {
    const r = await api.launchOpenCode();
    if (r.launched) toast(`OpenCode opened in ${r.dir}`);
  } catch (err) {
    toast(err.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, ''), 'fail');
  }
});
$('open-omni').addEventListener('click', () => api.open('omniroute'));
$('open-fla').addEventListener('click', async () => {
  const login = await api.dashboardLogin();
  await api.copy(login.password);
  toast(`Sign in as ${login.email}. The password is on your clipboard.`);
  api.open('freellmapi');
});
$('stop').addEventListener('click', async () => {
  $('stop').disabled = true;
  await api.stop();
  $('stop').disabled = false;
  toast('Stopped FreeLLMAPI and OmniRoute. OpenCode needs them running.');
  refresh();
});

(async () => {
  steps = await api.steps();
  renderSteps($('steps'), steps, stepStates);
  await refresh();
  const allUp = lastStatus?.freellmapi.serving && lastStatus?.omniroute.serving;
  if (lastStatus?.lastSync && allUp) {
    for (const s of steps) stepStates[s.id] = { status: 'ok' };
    stepStates.test = { status: 'ok', detail: lastStatus.lastSync.test ? `Last answer took ${(lastStatus.lastSync.test.ms / 1000).toFixed(1)}s` : null };
    renderSteps($('steps'), steps, stepStates);
  }
  setInterval(refresh, 30_000);
})();

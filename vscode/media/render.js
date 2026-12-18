// Pure rendering: data in, DOM out. All text goes through textContent.
(() => {
'use strict';

function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c != null && c !== false) el.append(c instanceof Node ? c : String(c));
  return el;
}

function tokens(n) {
  if (!n) return '?';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n % 1_000_000 ? 1 : 0)}M`;
  return `${Math.round(n / 1000)}k`;
}

function ago(iso) {
  const s = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} days ago`;
}

function setSign(id, sub, plate, state) {
  const sign = document.getElementById(id);
  sign.querySelector('[data-sub]').textContent = sub;
  const p = sign.querySelector('[data-plate]');
  p.textContent = plate;
  p.dataset.state = state;
}

const bare = (model) => String(model || '').replace('omniroute/', '');

function renderSigns(s) {
  const sync = s.lastSync;
  const oc = s.opencode;
  if (!oc.installed) setSign('sign-opencode', 'Not installed', 'Get it', 'fail');
  else if (oc.configured && s.omniroute.serving) setSign('sign-opencode', `Uses ${bare(oc.model)}`, 'Ready', 'ok');
  else if (oc.configured) setSign('sign-opencode', `Uses ${bare(oc.model)}`, 'No router', 'warn');
  else setSign('sign-opencode', oc.version || 'Installed', 'Not set up', 'warn');

  const combos = sync && sync.combos && sync.combos.length ? `${sync.combos.length} fallback combos` : 'Routes and falls back';
  setSign('sign-omniroute', combos, s.omniroute.serving ? 'Running' : 'Stopped', s.omniroute.serving ? 'ok' : 'warn');

  const f = s.freellmapi;
  let sub = sync ? `${sync.available} free models usable` : 'Pools free tiers';
  if (f.mode === 'external') sub = 'Already running (not started here)';
  else if (!f.installed && !f.serving) sub = 'Installs on Node, no Docker';
  let plate = f.serving ? 'Running' : 'Stopped';
  let state = f.serving ? 'ok' : 'warn';
  if (!s.node.ok) { sub = 'Needs Node.js 22.22+ or 24'; plate = 'No Node'; state = 'fail'; }
  setSign('sign-freellmapi', sub, plate, state);
}

function renderSteps(list, steps, states = {}) {
  list.replaceChildren(...steps.map((step, i) => {
    const st = states[step.id] || { status: 'pending' };
    return h('li', { class: 'exit', 'data-state': st.status, 'data-id': step.id },
      h('span', { class: 'exit-tab' }, `${i + 1}`),
      h('div', { class: 'exit-body' },
        h('span', { class: 'exit-label' }, step.label),
        st.detail ? h('span', { class: 'exit-detail' }, st.detail) : null));
  }));
}

function renderModels(box, sync) {
  if (!sync) {
    box.replaceChildren(h('p', { class: 'empty' }, 'Press Set up free AI to fetch the free models.'));
    return;
  }
  const defaultId = bare(sync.model);
  const combos = sync.combos.map((c) => h('div', { class: 'combo' },
    h('div', { class: 'combo-head' },
      h('span', { class: 'combo-name' }, c.label, c.name === defaultId ? h('span', { class: 'tag' }, 'default') : null),
      h('span', { class: 'ctx', title: 'context window' }, tokens(c.context))),
    h('code', {}, `omniroute/${c.name}`),
    h('span', { class: 'muted' }, `Tries ${c.models.map((m) => m.replace(/^fla\//, '')).join(', then ')}`)));
  const models = h('ul', { class: 'model-list', 'aria-label': 'Individual free models' },
    sync.listed.map((m) => h('li', {},
      h('span', { title: `omniroute/fla/${m.id}` }, m.name),
      h('span', { class: 'ctx' }, tokens(m.context)))));
  box.replaceChildren(
    ...combos,
    h('p', { class: 'muted synced' }, `Synced ${ago(sync.at)}. Pick any of these with /models in OpenCode:`),
    models);
}

function renderProviders(box, data, { onAdd, onRemove, onOpen }) {
  const row = (p) => {
    const head = h('div', { class: 'provider-head' },
      h('span', { class: 'provider-name' }, p.name),
      p.configured
        ? h('span', { class: 'provider-actions' }, h('span', { class: 'added' }, 'Added'),
          h('button', { class: 'link', type: 'button', onclick: () => onRemove(p) }, 'Remove'))
        : p.url ? h('button', { class: 'link', type: 'button', onclick: () => onOpen(p.url) }, 'Get a free key') : null);
    const hint = p.hint ? h('span', { class: 'muted' }, p.hint) : null;
    if (p.configured) return h('div', { class: 'provider' }, head, hint);
    const input = h('input', {
      type: 'password', autocomplete: 'off', spellcheck: 'false',
      placeholder: p.example ? `Paste key (${p.example})` : 'Paste key', 'aria-label': `${p.name} API key`,
    });
    const form = h('form', {
      class: 'key-form',
      onsubmit: (e) => { e.preventDefault(); if (input.value.trim()) onAdd(p, input.value.trim(), input); },
    }, input, h('button', { class: 'btn', type: 'submit' }, 'Add'));
    return h('div', { class: 'provider' }, head, hint, form);
  };
  const on = data.keyless.filter((k) => k.configured).map((k) => k.name);
  box.replaceChildren(
    h('p', { class: 'keyless' }, on.length
      ? `On already, no signup: ${on.join(', ')}.`
      : 'No keyless providers are on yet. Press Set up free AI.'),
    ...data.recommended.map(row),
    data.others.length
      ? h('details', { class: 'more' }, h('summary', {}, `More free providers (${data.others.length})`), ...data.others.map(row))
      : null);
}

window.render = { h, renderSigns, renderSteps, renderModels, renderProviders, tokens };
})();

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
  if (!n) return 'unknown';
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
  const wrap = document.getElementById(id).parentElement;
  wrap.querySelector('[data-sub]').textContent = sub;
  const p = wrap.querySelector('[data-plate]');
  p.textContent = plate;
  p.dataset.state = state;
}

function renderSigns(s) {
  const sync = s.lastSync;
  const oc = s.opencode;
  if (!oc.installed) setSign('sign-opencode', 'Not installed', 'Install OpenCode', 'fail');
  else if (oc.configured && s.omniroute.serving) setSign('sign-opencode', `Uses ${String(oc.model || '').replace('omniroute/', '')}`, 'Ready', 'ok');
  else if (oc.configured) setSign('sign-opencode', `Uses ${String(oc.model || '').replace('omniroute/', '')}`, 'Router stopped', 'warn');
  else setSign('sign-opencode', oc.version || 'Installed', 'Not set up', 'warn');

  const combos = sync?.combos?.length ? `${sync.combos.length} fallback combos` : 'Routes and falls back';
  setSign('sign-omniroute', combos, s.omniroute.serving ? 'Running' : 'Stopped', s.omniroute.serving ? 'ok' : 'warn');

  let flaSub = sync ? `${sync.available} free models usable` : 'Pools free tiers';
  let flaPlate = s.freellmapi.serving ? 'Running' : 'Stopped';
  let flaState = s.freellmapi.serving ? 'ok' : 'warn';
  if (!s.docker.ok) { flaSub = 'Needs Docker'; flaPlate = 'Docker unavailable'; flaState = 'fail'; }
  setSign('sign-freellmapi', flaSub, flaPlate, flaState);
}

function renderSteps(list, steps, states = {}) {
  list.replaceChildren(...steps.map((step, i) => {
    const st = states[step.id] ?? { status: 'pending' };
    return h('li', { class: 'exit', 'data-state': st.status, 'data-id': step.id },
      h('span', { class: 'exit-tab' }, `Exit ${i + 1}`),
      h('div', {},
        h('span', { class: 'exit-label' }, step.label),
        st.detail ? h('span', { class: 'exit-detail' }, st.detail) : null));
  }));
}

function renderModels(box, sync) {
  if (!sync) {
    box.replaceChildren(h('p', { class: 'empty' }, 'Press Set up free AI to fetch the free models.'));
    return;
  }
  const defaultId = String(sync.model || '').replace('omniroute/', '');
  const combos = sync.combos.map((c) => h('div', { class: 'combo' },
    h('div', { class: 'combo-head' },
      h('span', {},
        h('span', { class: 'combo-name' }, c.label),
        c.name === defaultId ? h('span', { class: 'default-tag' }, 'default') : null,
        h('span', { class: 'combo-id' }, ` omniroute/${c.name}`)),
      h('span', { class: 'ctx' }, tokens(c.context), h('small', {}, ' context'))),
    h('span', { class: 'combo-id' }, `Tries ${c.models.map((m) => m.replace(/^fla\//, '')).join(', then ')}`)));
  const models = h('ul', { class: 'model-list', 'aria-label': 'Individual free models' },
    sync.listed.map((m) => h('li', {},
      h('span', { title: `omniroute/fla/${m.id}` }, m.name),
      h('span', { class: 'ctx' }, tokens(m.context)))));
  box.replaceChildren(
    ...combos,
    h('p', { class: 'combo-id synced' }, `Synced ${ago(sync.at)}. Pick any of these with /models in OpenCode:`),
    models);
}

function renderProviders(box, data, { onAdd, onRemove, onOpen }) {
  const row = (p) => {
    const head = h('div', { class: 'provider-head' },
      h('span', {}, h('span', { class: 'provider-name' }, p.name), ' ', h('span', { class: 'provider-hint' }, p.hint || '')),
      p.configured
        ? h('span', {}, h('span', { class: 'added' }, 'Added'), ' ',
          h('button', { class: 'btn', type: 'button', onclick: () => onRemove(p) }, 'Remove'))
        : p.url ? h('button', { class: 'btn', type: 'button', onclick: () => onOpen(p.url) }, 'Get a free key') : null);
    if (p.configured) return h('div', { class: 'provider' }, head);
    const input = h('input', {
      type: 'password', autocomplete: 'off', spellcheck: 'false',
      placeholder: p.example ? `Paste key (${p.example})` : 'Paste key', 'aria-label': `${p.name} API key`,
    });
    const form = h('form', {
      onsubmit: (e) => { e.preventDefault(); if (input.value.trim()) onAdd(p, input.value.trim(), input); },
    }, input, h('button', { class: 'btn primary', type: 'submit' }, 'Add key'));
    return h('div', { class: 'provider' }, head, form);
  };
  const on = data.keyless.filter((k) => k.configured).map((k) => k.name);
  box.replaceChildren(
    h('p', { class: 'keyless' }, on.length
      ? `Already on, no signup needed: ${on.join(', ')}.`
      : 'No keyless providers are on yet. Press Set up free AI.'),
    ...data.recommended.map(row),
    data.others.length
      ? h('details', { class: 'more' }, h('summary', {}, `More free providers (${data.others.length})`), ...data.others.map(row))
      : null);
}

window.render = { h, renderSigns, renderSteps, renderModels, renderProviders, tokens };
})();

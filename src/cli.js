#!/usr/bin/env node
'use strict';
// Headless Freeway: the same pipeline the window runs.
//   freeway up [--no-test]     set up / re-sync everything
//   freeway status             what is running and what OpenCode uses
//   freeway providers          free providers you can add keys for
//   freeway add-key <platform> read a key from stdin (or prompt) and add it
//   freeway remove-key <platform>
//   freeway stop               stop FreeLLMAPI and OmniRoute

// Packaged builds run this file with their own Electron as Node; programs it
// starts must not inherit that switch.
delete process.env.ELECTRON_RUN_AS_NODE;

const readline = require('node:readline');
const pipeline = require('./core/pipeline');

const c = (code, s) => (process.stdout.isTTY ? `\x1b[${code}m${s}\x1b[0m` : s);
const mark = { run: c(36, '…'), ok: c(32, '✔'), fail: c(31, '✖'), skip: c(90, '–') };

async function readSecret(prompt) {
  if (!process.stdin.isTTY) {
    let data = '';
    for await (const chunk of process.stdin) data += chunk;
    return data.trim();
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  rl._writeToOutput = (s) => { if (s.includes(prompt)) process.stdout.write(s); };
  const answer = await new Promise((resolve) => rl.question(prompt, resolve));
  rl.close();
  process.stdout.write('\n');
  return answer.trim();
}

async function up(args) {
  const labels = Object.fromEntries(pipeline.STEPS.map((s) => [s.id, s.label]));
  const summary = await pipeline.setup((e) => {
    if (e.type === 'log' && !/^[✔✖]/.test(e.line)) console.log(c(90, `   ${e.line}`));
    if (e.type === 'step' && e.status !== 'run') {
      console.log(`${mark[e.status]} ${labels[e.id]}${e.detail ? c(90, ` — ${e.detail}`) : ''}`);
    }
  }, { skipTest: args.includes('--no-test') });
  console.log(`\nOpenCode default model: ${c(1, summary.model)}`);
  console.log(`Context for free-auto: ${summary.autoContext.toLocaleString()} tokens`);
  console.log('Run `opencode` in any project folder.');
}

async function status() {
  const s = await pipeline.status();
  const yn = (b) => (b ? c(32, 'up') : c(31, 'down'));
  console.log(`Docker      ${s.docker.ok ? c(32, s.docker.version) : c(31, s.docker.reason)}`);
  console.log(`Node.js     ${s.node.ok ? `${c(32, s.node.version)} ${c(90, s.node.bin)}${s.node.omniroute ? '' : ', OmniRoute not installed yet'}`
    : c(31, 'no Node.js 22.22.2+ or 24+ found (OmniRoute needs it): https://nodejs.org')}`);
  console.log(`FreeLLMAPI  ${yn(s.freellmapi.serving)} (${s.freellmapi.container}) ${s.freellmapi.url}`);
  console.log(`OmniRoute   ${yn(s.omniroute.serving)} ${s.omniroute.url}`);
  console.log(`OpenCode    ${s.opencode.installed ? s.opencode.version : c(31, 'not installed')}`
    + `${s.opencode.configured ? `, model ${s.opencode.model}` : ', not configured'}`);
  if (s.lastSync) console.log(`Last sync   ${s.lastSync.at}: ${s.lastSync.available} free models usable`);
}

async function providers() {
  const p = await pipeline.providerList();
  console.log('Keyless (already on):', p.keyless.filter((k) => k.configured).map((k) => k.name).join(', ') || 'none');
  console.log('\nAdd a free key with: freeway add-key <platform>\n');
  for (const r of [...p.recommended, ...p.others]) {
    const state = r.configured ? c(32, 'added ') : '      ';
    console.log(`${state} ${r.platform.padEnd(14)} ${r.name.padEnd(26)} ${c(90, r.hint || '')}${r.url ? `\n        ${c(36, r.url)}` : ''}`);
  }
}

async function main() {
  const [cmd = 'up', ...args] = process.argv.slice(2);
  if (cmd === '--version' || cmd === 'version') { console.log(require('../package.json').version); return undefined; }
  if (cmd === 'up') return up(args);
  if (cmd === 'status') return status();
  if (cmd === 'providers') return providers();
  if (cmd === 'add-key') {
    if (!args[0]) throw new Error('usage: freeway add-key <platform>');
    const key = await readSecret(`API key for ${args[0]}: `);
    if (!key) throw new Error('No key given.');
    const r = await pipeline.addProviderKey(args[0], key);
    console.log(`Added ${args[0]} (health: ${r.status}). Run "freeway up" to refresh OpenCode's model list.`);
    return undefined;
  }
  if (cmd === 'remove-key') {
    const r = await pipeline.removeProviderKeys(args[0]);
    console.log(`Removed ${r.removed} key(s) for ${args[0]}.`);
    return undefined;
  }
  if (cmd === 'stop') { await pipeline.stopAll(); console.log('Stopped.'); return undefined; }
  throw new Error(`Unknown command "${cmd}". Try: up, status, providers, add-key, remove-key, stop, gui`);
}

main().catch((err) => {
  console.error(c(31, `✖ ${err.message}`));
  process.exit(1);
});

// @ts-check
'use strict';
// The engine's pure parts, with the same cases as the Rust engine's tests.
// Run with `node --test test/`.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'freeway-test-'));
process.env.XDG_CONFIG_HOME = path.join(tmp, 'config');
process.env.XDG_DATA_HOME = path.join(tmp, 'data');
process.env.LOCALAPPDATA = path.join(tmp, 'data');
require('../src/engine/paths').reset();

const { plan, outputLimit } = require('../src/engine/models');
const { decorate } = require('../src/engine/providers');
const { stripJsonc, writeProvider, readConfig } = require('../src/engine/opencode');
const { parseVersion, nodeIsSupported, run } = require('../src/engine/run');
const { errorText, request } = require('../src/engine/http');
const state = require('../src/engine/state');
const { P } = require('../src/engine/paths');

test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const model = (id, ctx, tools) => ({
  id,
  name: id.toUpperCase(),
  context_window: ctx,
  supported_parameters: tools ? ['tools'] : [],
});

test('picks coding models', () => {
  const roster = [
    { id: 'auto', context_window: 131072 },
    model('big-coder-70b', 131072, true),
    model('tiny-3b', 131072, true),
    model('no-tools', 131072, false),
    model('short', 8192, true),
    model('llama-guard-4', 131072, true),
    model('gemini-flash', 1000000, true),
    { id: 'gone', available: false, context_window: 131072, supported_parameters: ['tools'] },
  ];
  const p = plan(roster);
  assert.deepEqual(p.listed.map((m) => m.id), ['big-coder-70b', 'gemini-flash']);
  assert.equal(p.autoCtx, 131072);
  assert.equal(p.available, 6);
  assert.equal(p.total, 7);
  assert.equal(p.combos.length, 3);
  assert.equal(p.combos[2].context_length, 1000000);
  assert.deepEqual(p.opencodeModels['free-auto'].limit, { context: 131072, output: 32768 });
  assert.equal(p.opencodeModels['fla/big-coder-70b'].name, 'BIG-CODER-70B (free)');
});

test('pinned models come first', () => {
  const p = plan([model('a-70b', 65536, true), model('b-70b', 65536, true)], ['b-70b']);
  assert.equal(p.listed[0].id, 'b-70b');
  assert.equal(p.autoCtx, 65536);
  assert.equal(p.combos.length, 2);
});

test('output limits', () => {
  assert.equal(outputLimit(8000), 4096);
  assert.equal(outputLimit(65536), 16384);
  assert.equal(outputLimit(1000000), 32768);
});

test('sorts and decorates providers', () => {
  const d = decorate([
    { platform: 'groq', name: 'Groq', kind: 'chat', modelCount: 5, configured: false },
    { platform: 'google', name: 'Google', kind: 'chat', modelCount: 3, configured: true },
    { platform: 'other', name: 'Other', kind: 'chat', modelCount: 9 },
    { platform: 'small', name: 'Small', kind: 'chat', modelCount: 2 },
    { platform: 'kilo', name: 'Kilo', kind: 'chat', modelCount: 4, keyless: true, configured: true },
    { platform: 'embed', name: 'Embed', kind: 'embedding', modelCount: 4 },
  ]);
  const names = (k) => d[k].map((p) => p.platform);
  assert.deepEqual(names('recommended'), ['google', 'groq']);
  assert.deepEqual(names('others'), ['other', 'small']);
  assert.deepEqual(names('keyless'), ['kilo']);
  assert.equal(d.others[0].hint, '9 free models');
  assert.equal(d.recommended[0].url, 'https://aistudio.google.com/apikey');
  assert.equal(d.known, 6);
});

test('strips JSONC comments and trailing commas', () => {
  const src = '{\n  // a comment\n  "a": "x // not a comment", /* block */\n  "b": [1, 2,],\n}';
  assert.deepEqual(JSON.parse(stripJsonc(src)), { a: 'x // not a comment', b: [1, 2] });
  assert.equal(JSON.parse(stripJsonc('{"a": "say \\"hi\\" // ok"}')).a, 'say "hi" // ok');
});

test('writes the OpenCode provider and keeps everything else', () => {
  fs.mkdirSync(path.dirname(P.opencodeConfig), { recursive: true });
  const before = '{\n  // mine\n  "mcp": { "x": { "type": "local" } },\n  "model": "other/thing",\n}\n';
  fs.writeFileSync(P.opencodeConfig, before);
  const models = { 'free-auto': { name: 'Free auto' }, 'free-fast': { name: 'Free fast' } };
  const w = writeProvider('sk-test', models, 'free-auto', 'free-fast');
  assert.equal(w.changed, true);
  assert.ok(w.backup && fs.readFileSync(w.backup, 'utf8') === before);
  const { data } = readConfig(P.opencodeConfig);
  assert.deepEqual(Object.keys(data), ['$schema', 'mcp', 'model', 'provider', 'small_model']);
  assert.deepEqual(data.mcp, { x: { type: 'local' } });
  assert.equal(data.model, 'omniroute/free-auto');
  assert.equal(data.provider.omniroute.options.apiKey, 'sk-test');
  assert.equal(data.provider.omniroute.options.baseURL, 'http://127.0.0.1:20128/v1');
  // A model the user picked from our list survives the next sync.
  data.model = 'omniroute/free-fast';
  fs.writeFileSync(P.opencodeConfig, JSON.stringify(data));
  assert.equal(writeProvider('sk-test', models, 'free-auto', 'free-fast').model, 'omniroute/free-fast');
  // Unchanged input writes nothing.
  assert.equal(writeProvider('sk-test', models, 'free-auto', 'free-fast').changed, false);
});

test('state keeps the secrets it generated', () => {
  const a = state.loadWithSecrets();
  const b = state.loadWithSecrets();
  assert.match(a.freellmapi.encryptionKey, /^[0-9a-f]{64}$/);
  assert.equal(a.freellmapi.adminPassword, b.freellmapi.adminPassword);
  state.update('omniroute', { apiKey: 'k' });
  assert.equal(state.load().omniroute.apiKey, 'k');
  assert.equal(state.load().freellmapi.adminEmail, 'freeway@localhost.dev');
  if (process.platform !== 'win32') assert.equal(fs.statSync(P.stateFile).mode & 0o777, 0o600);
});

test('node versions', () => {
  assert.deepEqual(parseVersion('v24.22.0\n'), [24, 22, 0]);
  assert.ok(nodeIsSupported([22, 22, 2]));
  assert.ok(!nodeIsSupported([22, 22, 1]));
  assert.ok(nodeIsSupported([22, 23, 0]));
  assert.ok(!nodeIsSupported([20, 99, 0]));
  assert.ok(nodeIsSupported([25, 0, 0]));
  assert.ok(!nodeIsSupported(null));
});

test('a missing program reports ENOENT', async () => {
  const out = await run('freeway-no-such-program', ['x']);
  assert.equal(out.code, -1);
  assert.match(out.stderr, /ENOENT/);
});

test('error texts', () => {
  assert.equal(errorText({ error: 'nope' }), 'nope');
  assert.equal(errorText({ error: { message: 'bad key' } }), 'bad key');
  assert.equal(errorText({ message: 'm' }), 'm');
  assert.equal(errorText({ x: 1 }), '{"x":1}');
  assert.equal(errorText(null), '');
});

test('a refused connection reads like Node', async () => {
  await assert.rejects(request('http://127.0.0.1:9/x', { timeout: 5 }), (/** @type {any} */ err) => {
    assert.match(String(err.message), /^GET http:\/\/127\.0\.0\.1:9\/x failed: /);
    assert.equal(err.status, 0);
    return true;
  });
});

test('an aborted signal kills a running program at once', async () => {
  const ctl = new AbortController();
  const started = Date.now();
  const job = run(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { timeout: 60, signal: ctl.signal });
  setTimeout(() => ctl.abort(), 200);
  const r = await job;
  assert.equal(r.code, -1);
  assert.match(r.stderr, /stopped/);
  assert.ok(Date.now() - started < 5000, 'run() returned promptly');
  const again = await run(process.execPath, ['-e', ''], { signal: ctl.signal });
  assert.equal(again.code, -1, 'an already-aborted signal does not start the program');
});

test('an aborted signal ends a request that waits for an answer', async () => {
  const http = require('node:http');
  const server = http.createServer(() => {}); // never answers
  await new Promise((r) => server.listen({ port: 0, host: '127.0.0.1' }, () => r(null)));
  const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
  const ctl = new AbortController();
  setTimeout(() => ctl.abort(), 200);
  const started = Date.now();
  await assert.rejects(request(`http://127.0.0.1:${port}/`, { timeout: 60, signal: ctl.signal }), /stopped/);
  assert.ok(Date.now() - started < 5000);
  server.closeAllConnections();
  server.close();
});

'use strict';
// Checks the parts of Freeway that differ between Linux and Windows, without
// Docker or network: finding a Node runtime and its npm, running tools through
// it, and running a `.cmd` shim on Windows. CI runs it on both systems.
// Run: node scripts/smoke-test.js

const assert = require('node:assert/strict');
const path = require('node:path');
const R = require('../src/core/run');

(async () => {
  const rt = await R.findNodeRuntime();
  assert.ok(rt, 'no Node.js 22.22.2+ or 24+ found');
  assert.ok(rt.npm, `no npm next to ${rt.node}`);
  console.log(`runtime  ${rt.version} ${rt.node}`);
  console.log(`omniroute ${rt.omniroute ? rt.omnirouteRoot : 'not installed'}`);

  const npm = await R.runTool(rt, rt.npm, ['--version'], { timeoutMs: 60_000 });
  assert.equal(npm.code, 0, `npm --version failed: ${npm.stderr}`);
  console.log(`npm      ${npm.stdout.trim()} via ${[rt.npm.cmd, ...rt.npm.args].join(' ')}`);

  if (rt.omniroute) {
    const omni = await R.runTool(rt, rt.omniroute, ['--version'], { timeoutMs: 60_000 });
    assert.equal(omni.code, 0, `omniroute --version failed: ${omni.stderr}`);
    console.log(`omniroute ${omni.stdout.trim()}`);
  }

  // `which` finds npm.cmd on Windows, and run() has to go through cmd.exe.
  const bin = await R.which('npm');
  assert.ok(bin, 'which(npm) found nothing');
  const viaWhich = await R.run(bin, ['--version'], { timeoutMs: 60_000 });
  assert.equal(viaWhich.code, 0, `${bin} --version failed: ${viaWhich.stderr}`);
  console.log(`which    ${bin}`);

  const env = R.envWithRuntime(rt);
  const keys = Object.keys(env).filter((k) => k.toUpperCase() === 'PATH');
  assert.equal(keys.length, 1, `PATH appears as ${keys.join(', ')}`);
  assert.ok(env[keys[0]].startsWith(rt.dir + path.delimiter), 'runtime dir is not first on PATH');

  assert.equal(R.cmdQuote('C:\\Program Files\\x.cmd'), '"C:\\Program Files\\x.cmd"');
  assert.equal(R.cmdQuote('--version'), '--version');
  console.log('smoke test passed');
})().catch((err) => {
  console.error(`smoke test failed: ${err.message}`);
  process.exit(1);
});

'use strict';
// OpenCode: merge an `omniroute` provider into ~/.config/opencode/opencode.json
// without touching anything else in it (MCP servers, other providers, agents).
// The previous file is backed up first.

const fs = require('node:fs');
const path = require('node:path');
const P = require('./paths');
const { run, which } = require('./run');
const { writeSecretFile, ensureDir } = require('./state');

/** Remove // and /* *\/ comments and trailing commas outside strings. */
function stripJsonc(text) {
  let out = '';
  let inStr = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    const n = text[i + 1];
    if (inStr) {
      out += c;
      if (c === '\\') { out += n ?? ''; i++; } else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') { inStr = true; out += c; continue; }
    if (c === '/' && n === '/') { while (i < text.length && text[i] !== '\n') i++; out += '\n'; continue; }
    if (c === '/' && n === '*') { i += 2; while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++; i++; continue; }
    out += c;
  }
  return out.replace(/,(\s*[}\]])/g, '$1');
}

function readConfig(file) {
  if (!fs.existsSync(file)) return { data: {}, raw: null };
  const raw = fs.readFileSync(file, 'utf8');
  if (!raw.trim()) return { data: {}, raw };
  try {
    return { data: JSON.parse(raw), raw };
  } catch {
    return { data: JSON.parse(stripJsonc(raw)), raw };
  }
}

function backup(file, raw) {
  ensureDir(P.BACKUP_DIR);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dest = path.join(P.BACKUP_DIR, `opencode-${stamp}.json`);
  fs.writeFileSync(dest, raw, { mode: 0o600 });
  const old = fs.readdirSync(P.BACKUP_DIR).filter((f) => f.startsWith('opencode-')).sort();
  for (const f of old.slice(0, Math.max(0, old.length - 10))) fs.rmSync(path.join(P.BACKUP_DIR, f));
  return dest;
}

/**
 * Write the provider block. Keeps the user's chosen model when it is still an
 * omniroute model we list; otherwise points OpenCode at the default combo.
 */
function writeProvider({ apiKey, models, defaultModel, smallModel }) {
  const file = P.OPENCODE_CONFIG;
  const { data, raw } = readConfig(file);
  const id = P.OPENCODE_PROVIDER_ID;
  const next = { $schema: 'https://opencode.ai/config.json', ...data };
  next.provider = { ...(data.provider ?? {}) };
  next.provider[id] = {
    ...(data.provider?.[id] ?? {}),
    npm: '@ai-sdk/openai-compatible',
    name: 'OmniRoute (free models)',
    options: { ...(data.provider?.[id]?.options ?? {}), baseURL: `${P.OMNI_URL}/v1`, apiKey },
    models,
  };
  const keep = (ref) => typeof ref === 'string' && ref.startsWith(`${id}/`) && models[ref.slice(id.length + 1)];
  next.model = keep(data.model) ? data.model : `${id}/${defaultModel}`;
  next.small_model = keep(data.small_model) ? data.small_model : `${id}/${smallModel}`;

  const text = `${JSON.stringify(next, null, 2)}\n`;
  if (text === raw) return { file, changed: false, backup: null, model: next.model };
  const saved = raw ? backup(file, raw) : null;
  writeSecretFile(file, text);
  return { file, changed: true, backup: saved, model: next.model };
}

/** Other OpenCode config files that would override our provider block. */
function overridingFiles() {
  const candidates = [
    path.join(P.CONFIG_HOME, 'opencode', 'opencode.jsonc'),
    path.join(P.CONFIG_HOME, 'opencode', 'config.json'),
    path.join(P.HOME, 'opencode.json'),
    path.join(P.HOME, 'opencode.jsonc'),
  ];
  return candidates.filter((f) => {
    try { return Boolean(readConfig(f).data?.provider?.[P.OPENCODE_PROVIDER_ID]); } catch { return false; }
  });
}

async function status() {
  const bin = await which('opencode');
  if (!bin) return { installed: false };
  const r = await run(bin, ['--version'], { timeoutMs: 20_000 });
  let configured = false;
  let model = null;
  try {
    const { data } = readConfig(P.OPENCODE_CONFIG);
    configured = Boolean(data.provider?.[P.OPENCODE_PROVIDER_ID]?.options?.apiKey);
    model = data.model ?? null;
  } catch { /* unreadable config */ }
  return { installed: true, bin, version: r.stdout.trim().split('\n').pop(), configured, model };
}

/** Install OpenCode with its official installer script (only when missing). */
async function install(log) {
  log('Installing OpenCode (curl -fsSL https://opencode.ai/install | bash)…');
  const r = await run('bash', ['-c', 'curl -fsSL https://opencode.ai/install | bash'], { timeoutMs: 10 * 60_000 });
  if (r.code !== 0) throw new Error(`OpenCode install failed: ${r.stderr.trim().split('\n').pop()}`);
}

module.exports = { writeProvider, overridingFiles, status, install, readConfig, stripJsonc };

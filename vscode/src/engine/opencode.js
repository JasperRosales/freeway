// @ts-check
'use strict';
// OpenCode: merge an `omniroute` provider into ~/.config/opencode/opencode.json
// without touching anything else in it (MCP servers, other providers, agents).
// The previous file is backed up first.

const fs = require('node:fs');
const path = require('node:path');
const { P, OPENCODE_PROVIDER_ID } = require('./paths');
const { run, which } = require('./run');
const { ensureDir, writeSecretFile } = require('./state');

/** Remove // and /* *\/ comments and trailing commas outside strings. */
function stripJsonc(input) {
  let out = '';
  let inStr = false;
  for (let i = 0; i < input.length; i++) {
    const c = input[i];
    const n = input[i + 1];
    if (inStr) {
      out += c;
      if (c === '\\') {
        if (n !== undefined) out += n;
        i++;
      } else if (c === '"') {
        inStr = false;
      }
    } else if (c === '"') {
      inStr = true;
      out += c;
    } else if (c === '/' && n === '/') {
      while (i < input.length && input[i] !== '\n') i++;
      out += '\n';
    } else if (c === '/' && n === '*') {
      i += 2;
      while (i < input.length && !(input[i] === '*' && input[i + 1] === '/')) i++;
      i++;
    } else {
      out += c;
    }
  }
  return out.replace(/,(\s*[}\]])/g, '$1');
}

/** A config file's data (`{}` when missing or empty) and its raw text. */
function readConfig(file) {
  if (!fs.existsSync(file)) return { data: {}, raw: null };
  const raw = fs.readFileSync(file, 'utf8');
  if (!raw.trim()) return { data: {}, raw };
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    data = JSON.parse(stripJsonc(raw));
  }
  return { data: data && typeof data === 'object' && !Array.isArray(data) ? data : {}, raw };
}

function backup(raw) {
  ensureDir(P.backupDir);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dest = path.join(P.backupDir, `opencode-${stamp}.json`);
  fs.writeFileSync(dest, raw, { mode: 0o600 });
  const old = fs.readdirSync(P.backupDir).filter((f) => f.startsWith('opencode-')).sort();
  for (const f of old.slice(0, Math.max(0, old.length - 10))) fs.rmSync(path.join(P.backupDir, f), { force: true });
  return dest;
}

const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});

/**
 * Write the provider block. Keeps the user's chosen model when it is still an
 * omniroute model we list; otherwise points OpenCode at the default combo.
 * @returns {{ file: string, changed: boolean, backup: string | null, model: string }}
 */
function writeProvider(apiKey, models, defaultModel, smallModel) {
  const file = P.opencodeConfig;
  const { data, raw } = readConfig(file);
  const id = OPENCODE_PROVIDER_ID;

  /** @type {Record<string, any>} */
  const next = { $schema: 'https://opencode.ai/config.json', ...data };
  const old = obj(obj(data.provider)[id]);
  const block = {
    ...old,
    npm: '@ai-sdk/openai-compatible',
    name: 'OmniRoute (free models)',
    options: { ...obj(old.options), baseURL: `${P.omniUrl()}/v1`, apiKey },
    models,
  };
  next.provider = { ...obj(data.provider), [id]: block };

  const prefix = `${id}/`;
  const keep = (r) => typeof r === 'string' && r.startsWith(prefix) && Boolean(models[r.slice(prefix.length)]);
  next.model = keep(data.model) ? data.model : `${id}/${defaultModel}`;
  next.small_model = keep(data.small_model) ? data.small_model : `${id}/${smallModel}`;

  const out = `${JSON.stringify(next, null, 2)}\n`;
  if (raw === out) return { file, changed: false, backup: null, model: next.model };
  const saved = raw ? backup(raw) : null;
  writeSecretFile(file, out);
  return { file, changed: true, backup: saved, model: next.model };
}

/** Other OpenCode config files that would override our provider block. */
function overridingFiles() {
  return [
    path.join(P.configHome, 'opencode', 'opencode.jsonc'),
    path.join(P.configHome, 'opencode', 'config.json'),
    path.join(P.home, 'opencode.json'),
    path.join(P.home, 'opencode.jsonc'),
  ].filter((f) => {
    try {
      return Boolean(obj(readConfig(f).data.provider)[OPENCODE_PROVIDER_ID]);
    } catch {
      return false;
    }
  });
}

/** `{installed: false}` or `{installed, bin, version, configured, model}`. */
async function status() {
  const bin = which('opencode');
  if (!bin) return { installed: false };
  const r = await run(bin, ['--version'], { timeout: 20 });
  let configured = false;
  let model = null;
  try {
    const { data } = readConfig(P.opencodeConfig);
    configured = Boolean(obj(obj(obj(data.provider)[OPENCODE_PROVIDER_ID]).options).apiKey);
    model = data.model ?? null;
  } catch {
    // An unreadable config counts as not configured.
  }
  return {
    installed: true,
    bin,
    version: r.stdout.trim().split(/\r?\n/).pop() || '',
    configured,
    model,
  };
}

module.exports = { stripJsonc, readConfig, writeProvider, overridingFiles, status };

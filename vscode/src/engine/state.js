// @ts-check
'use strict';
// Freeway's own state: generated secrets and what the last sync produced.
// Stored 0600 in ~/.config/freeway/state.json, shared with the Freeway app,
// because it holds the FreeLLMAPI encryption key, its admin password and the
// OmniRoute API key OpenCode uses.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { P } = require('./paths');

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
}

/** Write a file atomically, readable only by its owner. */
function writeSecretFile(file, text) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.renameSync(tmp, file);
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    // Windows has no Unix modes.
  }
}

/** Append one line to the activity log the Freeway app also writes. */
function appendLog(line) {
  try {
    ensureDir(P.appDir);
    fs.appendFileSync(P.logFile, `${new Date().toISOString()} ${line}\n`, { mode: 0o600 });
  } catch {
    // Logging must never break a setup.
  }
}

/** @returns {Record<string, any>} */
function load() {
  try {
    const v = JSON.parse(fs.readFileSync(P.stateFile, 'utf8'));
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}

function save(state) {
  writeSecretFile(P.stateFile, `${JSON.stringify(state, null, 2)}\n`);
}

/** Load the state, generating any secret that does not exist yet. */
function loadWithSecrets() {
  const state = load();
  let changed = false;
  if (!state.freellmapi || typeof state.freellmapi !== 'object') state.freellmapi = {};
  const fla = state.freellmapi;
  const fill = (key, make) => {
    if (!fla[key]) {
      fla[key] = make();
      changed = true;
    }
  };
  fill('encryptionKey', () => crypto.randomBytes(32).toString('hex'));
  fill('adminEmail', () => 'freeway@localhost.dev');
  fill('adminPassword', () => crypto.randomBytes(24).toString('base64url'));
  for (const section of ['omniroute', 'opencode']) {
    if (state[section] == null) state[section] = {};
  }
  if (changed) save(state);
  return state;
}

/** Shallow-merge a patch into one section and save. */
function update(section, patch) {
  const state = load();
  const current = state[section] && typeof state[section] === 'object' ? state[section] : {};
  state[section] = { ...current, ...patch };
  save(state);
  return state;
}

module.exports = { ensureDir, writeSecretFile, appendLog, load, save, loadWithSecrets, update };

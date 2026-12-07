'use strict';
// Freeway's own state: generated secrets and what the last sync produced.
// Stored 0600 in ~/.config/freeway because it holds the FreeLLMAPI encryption
// key, its admin password and the OmniRoute API key OpenCode uses.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const P = require('./paths');

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
}

function writeSecretFile(file, text) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.renameSync(tmp, file);
  fs.chmodSync(file, 0o600);
}

function load() {
  try {
    return JSON.parse(fs.readFileSync(P.STATE_FILE, 'utf8'));
  } catch {
    return {};
  }
}

function save(state) {
  writeSecretFile(P.STATE_FILE, `${JSON.stringify(state, null, 2)}\n`);
}

/** Load the state, generating any secret that does not exist yet. */
function loadWithSecrets() {
  const state = load();
  let changed = false;
  state.freellmapi ??= {};
  const fla = state.freellmapi;
  if (!fla.encryptionKey) {
    fla.encryptionKey = crypto.randomBytes(32).toString('hex');
    changed = true;
  }
  if (!fla.adminEmail) {
    fla.adminEmail = 'freeway@localhost.dev';
    changed = true;
  }
  if (!fla.adminPassword) {
    fla.adminPassword = crypto.randomBytes(24).toString('base64url');
    changed = true;
  }
  state.omniroute ??= {};
  state.opencode ??= {};
  if (changed) save(state);
  return state;
}

/** Shallow-merge a patch into one section and save. */
function update(section, patch) {
  const state = load();
  state[section] = { ...(state[section] ?? {}), ...patch };
  save(state);
  return state;
}

module.exports = { load, save, loadWithSecrets, update, writeSecretFile, ensureDir };

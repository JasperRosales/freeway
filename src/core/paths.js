'use strict';
// Where everything lives and which ports it uses. One place, so the CLI, the
// Electron app and the docs never disagree.

const os = require('node:os');
const path = require('node:path');

const HOME = os.homedir();
const CONFIG_HOME = process.env.XDG_CONFIG_HOME?.trim() || path.join(HOME, '.config');
const DATA_HOME = process.env.XDG_DATA_HOME?.trim() || path.join(HOME, '.local', 'share');

const APP_DIR = path.join(CONFIG_HOME, 'freeway');

module.exports = {
  HOME,
  CONFIG_HOME,
  DATA_HOME,
  APP_DIR,
  STATE_FILE: path.join(APP_DIR, 'state.json'),
  FLA_ENV_FILE: path.join(APP_DIR, 'freellmapi.env'),
  BACKUP_DIR: path.join(APP_DIR, 'backups'),
  LOG_FILE: path.join(APP_DIR, 'freeway.log'),

  // FreeLLMAPI runs in Docker, published on loopback only.
  FLA_IMAGE: 'ghcr.io/tashfeenahmed/freellmapi:latest',
  FLA_CONTAINER: 'freeway-freellmapi',
  FLA_VOLUME: 'freeway-freellmapi-data',
  FLA_PORT: Number(process.env.FREEWAY_FLA_PORT) || 20140,
  get FLA_URL() { return `http://127.0.0.1:${this.FLA_PORT}`; },

  // OmniRoute's own default port; it also opens 20131/20132 for internals.
  OMNI_PORT: Number(process.env.FREEWAY_OMNI_PORT) || 20128,
  get OMNI_URL() { return `http://127.0.0.1:${this.OMNI_PORT}`; },
  OMNI_DATA_DIR: process.env.DATA_DIR?.trim() || path.join(HOME, '.omniroute'),

  // Name of the custom provider node OmniRoute gets for FreeLLMAPI. OmniRoute
  // exposes its models as `<prefix>/<model id>`.
  OMNI_NODE_NAME: 'FreeLLMAPI',
  OMNI_NODE_PREFIX: 'fla',
  OMNI_KEY_NAME: 'freeway-opencode',
  COMBO_NAME: 'free-auto',
  COMBO_FAST_NAME: 'free-fast',

  OPENCODE_CONFIG: path.join(CONFIG_HOME, 'opencode', 'opencode.json'),
  OPENCODE_PROVIDER_ID: 'omniroute',
};

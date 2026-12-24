// @ts-check
'use strict';
// Where everything lives and which ports it uses. The same places as the
// Freeway app (crates/freeway-core/src/paths.rs), so the two share one
// state file, one OmniRoute and one OpenCode config.

const os = require('node:os');
const path = require('node:path');

const IS_WIN = process.platform === 'win32';

// OmniRoute exposes FreeLLMAPI's models as `<prefix>/<model id>`.
const OMNI_NODE_NAME = 'FreeLLMAPI';
const OMNI_NODE_PREFIX = 'fla';
const OMNI_KEY_NAME = 'freeway-opencode';
const COMBO_NAME = 'free-auto';
const COMBO_FAST_NAME = 'free-fast';
const OPENCODE_PROVIDER_ID = 'omniroute';

// FreeLLMAPI runs from its source release on Node, no Docker.
const FLA_REPO = 'tashfeenahmed/freellmapi';
// What a first setup installs: the release this version was tested with.
const FLA_TESTED_TAG = 'v0.16.79';
// OmniRoute's major version this version was tested with (npm i -g).
const OMNIROUTE_SPEC = 'omniroute@3';

/** A directory from the environment, ignoring blank values. */
function envDir(name) {
  const v = (process.env[name] || '').trim();
  return v ? v : null;
}

function port(name, fallback) {
  const n = Number.parseInt((process.env[name] || '').trim(), 10);
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : fallback;
}

function build() {
  const home = os.homedir();
  const configHome = envDir('XDG_CONFIG_HOME') || path.join(home, '.config');
  const appDir = path.join(configHome, 'freeway');
  // Programs and data for the Docker-free FreeLLMAPI. Kept out of the config
  // folder: the build is a few hundred MB of node_modules.
  const dataHome = IS_WIN
    ? path.join(envDir('LOCALAPPDATA') || path.join(home, 'AppData', 'Local'), 'Freeway')
    : path.join(envDir('XDG_DATA_HOME') || path.join(home, '.local', 'share'), 'freeway');
  const flaRoot = path.join(dataHome, 'freellmapi');
  return {
    home,
    configHome,
    appDir,
    stateFile: path.join(appDir, 'state.json'),
    backupDir: path.join(appDir, 'backups'),
    logFile: path.join(appDir, 'freeway.log'),
    flaRoot,
    flaDataDir: path.join(flaRoot, 'data'),
    flaDbFile: path.join(flaRoot, 'data', 'freeapi.db'),
    flaLogFile: path.join(flaRoot, 'server.log'),
    flaPidFile: path.join(flaRoot, 'server.pid'),
    flaPort: port('FREEWAY_FLA_PORT', 20140),
    // OmniRoute's own default port; it also opens 20131/20132 for internals.
    omniPort: port('FREEWAY_OMNI_PORT', 20128),
    opencodeConfig: path.join(configHome, 'opencode', 'opencode.json'),
    flaUrl() {
      return `http://127.0.0.1:${this.flaPort}`;
    },
    omniUrl() {
      return `http://127.0.0.1:${this.omniPort}`;
    },
  };
}

/** @type {ReturnType<typeof build>} */
let current = build();

/** The paths. Tests re-read the environment with `reset()`. */
const P = new Proxy(/** @type {ReturnType<typeof build>} */ ({}), {
  get: (_t, key) => Reflect.get(current, key, current),
});

function reset() {
  current = build();
}

module.exports = {
  IS_WIN,
  P,
  reset,
  OMNI_NODE_NAME,
  OMNI_NODE_PREFIX,
  OMNI_KEY_NAME,
  COMBO_NAME,
  COMBO_FAST_NAME,
  OPENCODE_PROVIDER_ID,
  FLA_REPO,
  FLA_TESTED_TAG,
  OMNIROUTE_SPEC,
};

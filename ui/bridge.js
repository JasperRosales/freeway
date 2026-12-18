// The page's only door to the system: a fixed list of actions, sent to the
// Rust side over Tauri's IPC. app.js uses window.freeway and nothing else.
(() => {
'use strict';

const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;

// Commands reject with a plain string; app.js expects an Error.
const call = (cmd, args) => invoke(cmd, args).catch((err) => {
  throw err instanceof Error ? err : new Error(String(err));
});

window.freeway = {
  steps: () => call('steps'),
  status: () => call('status'),
  setup: () => call('setup'),
  providers: () => call('providers'),
  addKey: (platform, key) => call('add_key', { platform, key }),
  removeKey: (platform) => call('remove_key', { platform }),
  stop: () => call('stop'),
  copy: (text) => call('copy', { text: String(text) }),
  dashboardLogin: () => call('dashboard_login'),
  open: (target) => call('open', { target }),
  launchOpenCode: () => call('launch_opencode'),
  onEvent: (fn) => {
    const off = listen('freeway:event', (event) => fn(event.payload));
    return () => off.then((unlisten) => unlisten());
  },
};
})();

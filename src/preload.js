'use strict';
// The renderer's only door to the system: a fixed list of actions.

const { contextBridge, ipcRenderer } = require('electron');

const call = (channel) => (...args) => ipcRenderer.invoke(`freeway:${channel}`, ...args);

contextBridge.exposeInMainWorld('freeway', {
  steps: call('steps'),
  status: call('status'),
  setup: call('setup'),
  providers: call('providers'),
  addKey: call('add-key'),
  removeKey: call('remove-key'),
  stop: call('stop'),
  copy: call('copy'),
  dashboardLogin: call('dashboard-login'),
  open: call('open'),
  launchOpenCode: call('launch-opencode'),
  onEvent: (fn) => {
    const handler = (_e, event) => fn(event);
    ipcRenderer.on('freeway:event', handler);
    return () => ipcRenderer.removeListener('freeway:event', handler);
  },
});

'use strict';
// Electron shell: one window, and IPC that hands every action to the same
// core modules the CLI uses.

const path = require('node:path');
const fs = require('node:fs');
const { app, BrowserWindow, ipcMain, shell, dialog, clipboard } = require('electron');
const pipeline = require('./core/pipeline');
const { which } = require('./core/run');
const { spawn } = require('node:child_process');
const P = require('./core/paths');

app.commandLine.appendSwitch('ozone-platform-hint', 'auto');
app.setName('Freeway');
// Matches build.appId, so the taskbar groups the window with its shortcut.
if (process.platform === 'win32') app.setAppUserModelId('io.github.jasperrosales.freeway');

const screenshotArg = process.argv.find((a) => a.startsWith('--screenshot='));
let win = null;
let busy = false;

if (!screenshotArg && !app.requestSingleInstanceLock()) app.quit();
app.on('second-instance', () => {
  if (win) { if (win.isMinimized()) win.restore(); win.focus(); }
});

function createWindow() {
  win = new BrowserWindow({
    width: 1180,
    height: 820,
    minWidth: 920,
    minHeight: 640,
    title: 'Freeway',
    backgroundColor: '#3a3e41',
    icon: path.join(__dirname, '..', 'assets', 'icon.png'),
    autoHideMenuBar: true,
    show: !screenshotArg,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });
  if (screenshotArg && process.env.FREEWAY_SHOT_HEIGHT) win.setSize(1180, Number(process.env.FREEWAY_SHOT_HEIGHT));
  win.loadFile(path.join(__dirname, 'ui', 'index.html'));
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  if (screenshotArg) {
    // Used to review the UI headlessly: render, wait for data, save a PNG.
    const out = screenshotArg.split('=')[1];
    win.webContents.on('console-message', (e) => console.log(`[renderer] ${e.message}`));
    win.webContents.once('did-finish-load', () => {
      // FREEWAY_SHOT_CLICK=1 presses the main button first, to test the full flow.
      if (process.env.FREEWAY_SHOT_CLICK) setTimeout(() => win.webContents.executeJavaScript("document.getElementById('go').click()"), 2000);
      setTimeout(async () => {
        const img = await win.webContents.capturePage();
        fs.writeFileSync(out, img.toPNG());
        app.quit();
      }, Number(process.env.FREEWAY_SHOT_DELAY) || 6000);
    });
  }
}

const send = (event) => { if (win && !win.isDestroyed()) win.webContents.send('freeway:event', event); };

ipcMain.handle('freeway:steps', () => pipeline.STEPS);
ipcMain.handle('freeway:status', () => pipeline.status());
ipcMain.handle('freeway:setup', async () => {
  if (busy) throw new Error('Setup is already running.');
  busy = true;
  try {
    return await pipeline.setup(send);
  } finally {
    busy = false;
  }
});
ipcMain.handle('freeway:providers', () => pipeline.providerList());
ipcMain.handle('freeway:add-key', (_e, platform, key) => pipeline.addProviderKey(platform, key));
ipcMain.handle('freeway:remove-key', (_e, platform) => pipeline.removeProviderKeys(platform));
ipcMain.handle('freeway:stop', () => pipeline.stopAll());
ipcMain.handle('freeway:copy', (_e, text) => clipboard.writeText(String(text)));
ipcMain.handle('freeway:dashboard-login', () => pipeline.dashboardLogin());

ipcMain.handle('freeway:open', (_e, target) => {
  if (target === 'log') return shell.openPath(P.LOG_FILE);
  const urls = { freellmapi: P.FLA_URL, omniroute: P.OMNI_URL };
  if (urls[target]) return shell.openExternal(urls[target]);
  if (typeof target === 'string' && /^https?:\/\//.test(target)) return shell.openExternal(target);
  return undefined;
});

/** Pick a folder and open OpenCode in a terminal there. */
ipcMain.handle('freeway:launch-opencode', async () => {
  const bin = await which('opencode');
  if (!bin) throw new Error('OpenCode is not installed. Install it from https://opencode.ai, then press Sync again.');
  const start = fs.existsSync(path.join(P.HOME, 'projects')) ? path.join(P.HOME, 'projects') : P.HOME;
  const pick = await dialog.showOpenDialog(win, { title: 'Open OpenCode in…', defaultPath: start, properties: ['openDirectory'] });
  if (pick.canceled || !pick.filePaths[0]) return { launched: false };
  const dir = pick.filePaths[0];
  if (process.platform === 'win32') {
    // `start` opens a new console window (Windows Terminal, if it is the
    // default) in that folder. Paths cannot contain quotes on Windows.
    spawn('cmd.exe', ['/d', '/c', 'start', '"OpenCode"', '/D', `"${dir}"`, `"${bin}"`], {
      cwd: dir, detached: true, stdio: 'ignore', windowsVerbatimArguments: true,
    }).unref();
    return { launched: true, dir };
  }
  const term = (await which('gnome-terminal')) || (await which('x-terminal-emulator'));
  if (!term) throw new Error('No terminal emulator found. Run "opencode" in a terminal yourself.');
  const args = term.endsWith('gnome-terminal') ? [`--working-directory=${dir}`, '--', bin] : ['-e', bin];
  spawn(term, args, { cwd: dir, detached: true, stdio: 'ignore' }).unref();
  return { launched: true, dir };
});

app.whenReady().then(createWindow);
app.on('window-all-closed', () => app.quit());

'use strict';
// Render assets/icon.svg to assets/icon.png with Electron (no ImageMagick
// needed). Run: npx electron scripts/render-icon.js
const path = require('node:path');
const fs = require('node:fs');
const { app, BrowserWindow } = require('electron');

app.whenReady().then(async () => {
  const svg = path.join(__dirname, '..', 'assets', 'icon.svg');
  const win = new BrowserWindow({ width: 512, height: 512, show: false, transparent: true, frame: false, useContentSize: true });
  await win.loadFile(svg);
  await new Promise((r) => setTimeout(r, 500));
  const img = await win.webContents.capturePage({ x: 0, y: 0, width: 512, height: 512 });
  fs.writeFileSync(path.join(__dirname, '..', 'assets', 'icon.png'), img.resize({ width: 512, height: 512 }).toPNG());
  app.quit();
});

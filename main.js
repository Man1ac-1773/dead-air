'use strict';
const path = require('path');
const { app, BrowserWindow, session } = require('electron');
const { bindSmartSpectraIpc } = require('@smartspectra/node-sdk/main');
const { bindDeadAirIpc } = require('./dead-air/ipc');

let deadAir = null;
let cleanupDone = false;
let cleanupStarted = false;

// Hold the quit until the recorder has stopped and temporary takes are deleted.
function holdQuitForCleanup(event) {
  if (cleanupDone || !deadAir) return;
  event.preventDefault();
  if (cleanupStarted) return;
  cleanupStarted = true;
  const timeout = new Promise((resolve) => setTimeout(resolve, 5000));
  Promise.race([deadAir.cleanup(), timeout])
    .catch((e) => console.error('[cleanup]', e))
    .finally(() => {
      cleanupDone = true;
      app.quit();
    });
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1040,
    height: 740,
    minWidth: 640,
    minHeight: 480,
    backgroundColor: '#0c0d10',
    webPreferences: {
      preload: path.join(__dirname, 'dist', 'preload.bundle.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });
  bindSmartSpectraIpc(win);
  deadAir = bindDeadAirIpc(win);
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.loadFile(path.join(__dirname, 'index.html'));
  if (process.env.DEVTOOLS === '1') win.webContents.openDevTools({ mode: 'detach' });
}

app.whenReady().then(() => {
  session.defaultSession.setPermissionRequestHandler((wc, permission, cb, details) => {
    const url = (details && details.requestingUrl) || (wc && wc.getURL()) || '';
    const types = (details && details.mediaTypes) || [];
    // Camera-only or mic-only requests, only for our bundled page.
    const one = types.length === 1 && (types[0] === 'video' || types[0] === 'audio');
    cb(permission === 'media' && one && url.startsWith('file://'));
  });
  // Exports are saved locally to recordings/ (never uploaded).
  session.defaultSession.on('will-download', (_e, item) => {
    item.setSavePath(path.join(__dirname, 'recordings', path.basename(item.getFilename())));
  });
  createWindow();
});

app.on('before-quit', holdQuitForCleanup);
app.on('window-all-closed', () => app.quit());

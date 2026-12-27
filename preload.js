'use strict';
// Combined preload: SmartSpectra SDK bridge + Dead Air IPC API.
// Bundled into dist/preload.bundle.js so Electron sandbox: true stays enabled.
require('@smartspectra/node-sdk/preload');
const { contextBridge, ipcRenderer } = require('electron');

const onChannel = (channel, cb) => {
  if (typeof cb !== 'function') return () => {};
  const listener = (_event, data) => cb(data);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
};

contextBridge.exposeInMainWorld('deadAir', {
  startDemo: (cfg) => ipcRenderer.invoke('deadair:start-demo', cfg),
  startReplay: () => ipcRenderer.invoke('deadair:start-replay'),
  stop: () => ipcRenderer.invoke('deadair:stop'),
  setFault: (kind, enabled) => ipcRenderer.invoke('deadair:set-fault', { kind, enabled }),
  keepFile: (keep) => ipcRenderer.invoke('deadair:keep-file', { keep }),
  watchFolder: (dir) => ipcRenderer.invoke('deadair:watch-folder', { dir }),
  pickFolder: () => ipcRenderer.invoke('deadair:pick-folder'),
  pickFile: () => ipcRenderer.invoke('deadair:pick-file'),
  connectObs: (url, password) => ipcRenderer.invoke('deadair:connect-obs', { url, password }),
  disconnectObs: () => ipcRenderer.invoke('deadair:disconnect-obs'),
  selectTrack: (streamIndex) => ipcRenderer.invoke('deadair:select-track', { streamIndex }),
  audition: (startSec, endSec) => ipcRenderer.invoke('deadair:audition', { startSec, endSec }),
  pushTalking: (sample) => ipcRenderer.invoke('deadair:push-talking', sample),
  setCameraMode: (enabled) => ipcRenderer.invoke('deadair:set-camera-mode', { enabled }),
  setMiniMode: (enabled) => ipcRenderer.invoke('deadair:set-mini-mode', { enabled }),
  setPrefs: (prefs) => ipcRenderer.invoke('deadair:set-prefs', prefs),
  exportMarkers: (format) => ipcRenderer.invoke('deadair:export-markers', { format }),
  getState: () => ipcRenderer.invoke('deadair:get-state'),
  onUpdate: (cb) => onChannel('deadair:update', cb),
  onMicLevel: (cb) => onChannel('deadair:mic-level', cb),
  onObsLog: (cb) => onChannel('deadair:obs-log', cb),
  onGapAlert: (cb) => onChannel('deadair:gap-alert', cb),
  onGapEnriched: (cb) => onChannel('deadair:gap-enriched', cb),
  onError: (cb) => onChannel('deadair:error', cb),
});

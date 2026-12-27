'use strict';
// Main-process IPC coordinator tying together GrowingMkvAuditor, DeadAirCorrelator,
// and pluggable RecorderAdapters for Dead Air.
const fs = require('fs');
const path = require('path');
const { ipcMain, dialog, Notification } = require('electron');
const { GrowingMkvAuditor, extractWavPeaks } = require('./auditor');
const { DeadAirCorrelator } = require('./correlator');
const { formatEdl, formatCsv } = require('./markers');
const {
  FolderWatchAdapter,
  ObsWebSocketAdapter,
  DemoFaultRecorderAdapter,
} = require('./adapters');

function bindDeadAirIpc(win, opts = {}) {
  const recordingsDir = opts.recordingsDir || path.join(__dirname, '..', 'recordings');
  const auditor = new GrowingMkvAuditor();
  const correlator = new DeadAirCorrelator();
  const demoAdapter = new DemoFaultRecorderAdapter();
  const folderAdapter = new FolderWatchAdapter();
  const obsAdapter = new ObsWebSocketAdapter();

  let activeAdapter = null;
  let activeFile = null;
  let lastAuditionFile = null;
  let lastExportFileName = '';
  let lastExportBase = '';
  let activeStreamIdx = 0;
  let activeSourceName = 'None';
  let activeSourceKind = 'none'; // 'none' | 'demo' | 'replay' | 'folder' | 'obs'
  let activeStreams = [];
  let activeIsTemp = false;
  let activeFollow = true;
  let obsLog = [];
  let stateTimer = null;
  let replayTimer = null;
  let replayActive = false;
  let replayPhase = '';
  let savedCameraEnabledBeforeReplay = null;
  let miniMode = false;
  let savedBounds = null;
  let micTelemetrySeen = false;
  let lastMicActiveWallMs = 0;
  let desktopNotifyEnabled = true;

  const send = (channel, payload) => {
    if (win && !win.isDestroyed() && win.webContents && !win.webContents.isDestroyed()) {
      win.webContents.send(channel, payload);
    }
  };

  const buildPayload = (extra = {}) => {
    const snap = correlator.getSnapshot(Date.now());
    const hasAuditionFile = !!(activeFile || (lastAuditionFile && fs.existsSync(lastAuditionFile)));
    return {
      ...snap,
      activeFile,
      hasAuditionFile,
      activeStreamIdx,
      activeSourceName,
      activeSourceKind,
      activeStreams,
      activeIsTemp,
      activeFollow,
      replayActive,
      replayPhase,
      miniMode,
      desktopNotifyEnabled,
      demo: demoAdapter.getInfo(),
      obs: obsAdapter.getInfo(),
      folder: folderAdapter.getInfo(),
      obsLog: obsLog.slice(-12),
      ...extra,
    };
  };

  const pushState = (extra = {}) => {
    send('deadair:update', buildPayload(extra));
  };

  function stopReplayTimer() {
    if (replayTimer) {
      clearInterval(replayTimer);
      replayTimer = null;
    }
    if (replayActive) {
      replayActive = false;
      replayPhase = '';
      if (savedCameraEnabledBeforeReplay !== null) {
        correlator.setCameraEnabled(savedCameraEnabledBeforeReplay);
        savedCameraEnabledBeforeReplay = null;
      }
    }
  }

  async function stopCurrent({ stopObs = false } = {}) {
    stopReplayTimer();
    auditor.stop();
    await demoAdapter.stop();
    await folderAdapter.stop();
    if (stopObs) await obsAdapter.stop();
    activeAdapter = null;
    activeFile = null;
    activeStreams = [];
    activeSourceName = 'None';
    activeSourceKind = 'none';
    activeIsTemp = false;
    micTelemetrySeen = false;
    lastMicActiveWallMs = 0;
    correlator.setStopped();
  }

  const addObsLog = (msg) => {
    const t = new Date().toLocaleTimeString('en-GB', { hour12: false });
    obsLog.push(`[${t}] ${msg}`);
    if (obsLog.length > 40) obsLog = obsLog.slice(-40);
    send('deadair:obs-log', { lines: obsLog.slice(-12) });
  };

  async function attachFile({ filePath, startWallMs, audioStreamIdx = 0, sourceName, sourceKind, follow = true, isTemp = false }) {
    auditor.stop();
    activeFile = filePath;
    lastAuditionFile = filePath;
    lastExportFileName = path.basename(filePath);
    lastExportBase = path.basename(filePath, path.extname(filePath));
    activeStreamIdx = audioStreamIdx;
    activeSourceName = sourceName || path.basename(filePath);
    if (sourceKind) {
      activeSourceKind = sourceKind;
    } else if (activeAdapter === obsAdapter) {
      activeSourceKind = 'obs';
    } else if (activeAdapter === folderAdapter) {
      activeSourceKind = 'folder';
    } else if (activeAdapter === demoAdapter) {
      activeSourceKind = replayActive ? 'replay' : 'demo';
    }
    activeFollow = follow;
    activeIsTemp = !!isTemp;
    activeStreams = [];
    micTelemetrySeen = false;
    lastMicActiveWallMs = 0;
    correlator.reset(startWallMs || Date.now());
    pushState();

    // Probe audio streams (retry briefly if file is brand new)
    for (let attempt = 0; attempt < 6; attempt++) {
      try {
        const probe = await auditor.probeStreams(filePath);
        if (probe.audioStreams.length > 0) {
          activeStreams = probe.audioStreams;
          if (activeStreamIdx >= activeStreams.length) activeStreamIdx = 0;
          break;
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 250));
    }

    auditor.startFollowing(filePath, activeStreamIdx, {
      silenceDb: -45,
      minSilenceSec: 0.6,
      follow,
    });
    pushState();
  }

  async function enrichGap(gap) {
    const targetFile = activeFile;
    const targetStreamIdx = activeStreamIdx;
    const targetStreams = activeStreams.slice();
    if (!gap) return;

    let diag;
    const isExternalSource = activeSourceKind === 'folder' || activeSourceKind === 'obs';
    if (gap.mode === 'audio_only') {
      diag = {
        kind: 'audio_only_silence',
        headline: 'No-camera mode: track silent',
        detail: 'Saved track is silent in no-camera mode. Without the camera, Dead Air cannot tell a pause from a fault.',
      };
    } else if (micTelemetrySeen && !isExternalSource) {
      if (Date.now() - lastMicActiveWallMs <= 3500) {
        diag = {
          kind: 'routing_drop',
          headline: 'Routing drop — mic is live, saved file is silent',
          detail: 'Your mic input is active, but nothing is reaching the saved voice track. Check OBS "Monitor Only" or Track assignment.',
        };
      } else {
        diag = {
          kind: 'upstream_mute',
          headline: 'Mic muted or disconnected',
          detail: 'Both your mic input and the saved voice track went silent while you were speaking. Check your hardware mute switch or OS default input.',
        };
      }
    } else {
      diag = {
        kind: 'file_silent',
        headline: 'Saved voice track is silent',
        detail: `Saved track (Track ${targetStreamIdx + 1}) is silent (mic muted or misrouted — external recorder).`,
      };
    }

    correlator.setGapDiagnosis(gap.id, diag);
    pushState();

    const probeTask = (targetFile && targetStreams.length > 1)
      ? auditor.probeAlternateTracks(
          targetFile,
          targetStreamIdx,
          targetStreams,
          gap.startSec,
          Math.min(gap.endSec, gap.startSec + 3.0),
        ).catch(() => [])
      : Promise.resolve([]);

    const cliffStart = Math.max(0, gap.startSec - 3.5);
    const cliffEnd = Math.min(Math.max(gap.endSec, gap.startSec + 1.2), gap.startSec + 1.5);
    const cliffTask = targetFile
      ? auditor.extractAuditionWav(targetFile, targetStreamIdx, cliffStart, cliffEnd)
          .then((wav) => {
            const peaks = extractWavPeaks(wav, 64);
            const splitRatio = Math.max(0.05, Math.min(0.95, (gap.startSec - cliffStart) / Math.max(0.4, cliffEnd - cliffStart)));
            return { peaks, splitRatio, startSec: +cliffStart.toFixed(2), endSec: +cliffEnd.toFixed(2) };
          })
          .catch(() => null)
      : Promise.resolve(null);

    const [altResults, cliff] = await Promise.all([probeTask, cliffTask]);
    if (activeFile !== targetFile || activeStreamIdx !== targetStreamIdx) return;

    const voiceAlts = (altResults || []).filter((r) => r && r.likelyVoice);
    if (voiceAlts.length > 0) {
      voiceAlts.sort((a, b) => b.maxDb - a.maxDb);
      const best = voiceAlts[0];
      diag = {
        kind: 'wrong_track',
        headline: `Voice is on Track ${best.streamIndex + 1} (not Track ${targetStreamIdx + 1})`,
        detail: `Track ${targetStreamIdx + 1} is silent, but Track ${best.streamIndex + 1} (${best.title}) has live audio (${best.maxDb} dB).`,
        suggestedTrackIdx: best.streamIndex,
        suggestedTrackTitle: best.title,
        suggestedMaxDb: best.maxDb,
      };
    }

    correlator.setGapDiagnosis(gap.id, diag);
    if (cliff) correlator.setGapCliff(gap.id, cliff);
    pushState();
    send('deadair:gap-enriched', { id: gap.id, diagnosis: diag });

    if (desktopNotifyEnabled && typeof Notification !== 'undefined' && Notification.isSupported && Notification.isSupported()) {
      try {
        new Notification({
          title: `Dead Air · ${diag.headline}`,
          body: diag.detail,
          silent: true,
        }).show();
      } catch {}
    }
  }

  // Auditor events -> correlator -> renderer
  auditor.on('progress', (prog) => {
    const newAlerts = correlator.onAudioProgress(prog, Date.now());
    for (const alert of newAlerts) {
      send('deadair:gap-alert', alert);
      enrichGap(alert).catch(() => {});
    }
    pushState();
  });

  // Wire all three adapters with the exact same contract
  for (const adapter of [demoAdapter, folderAdapter, obsAdapter]) {
    adapter.on('recording-started', (info) => {
      activeAdapter = adapter;
      attachFile(info).catch((e) => send('deadair:error', { message: e.message }));
    });
    adapter.on('file-changed', ({ filePath }) => {
      if (filePath && adapter === activeAdapter) {
        attachFile({
          filePath,
          startWallMs: Date.now(),
          audioStreamIdx: activeStreamIdx,
          sourceName: activeSourceName,
          follow: true,
        }).catch(() => {});
      }
    });
    adapter.on('recording-stopped', () => {
      if (adapter === activeAdapter || adapter === demoAdapter) {
        stopReplayTimer();
        auditor.stop();
        activeFile = null;
        activeStreams = [];
        activeSourceName = 'None';
        activeSourceKind = 'none';
        activeIsTemp = false;
        micTelemetrySeen = false;
        correlator.setStopped();
      }
      pushState();
    });
    adapter.on('mic-level', (lvl) => {
      micTelemetrySeen = true;
      if (lvl && lvl.active) lastMicActiveWallMs = Date.now();
      send('deadair:mic-level', lvl);
    });
    adapter.on('status', (st) => {
      if (adapter === obsAdapter) addObsLog(st.message);
      pushState({ adapterStatus: { adapter: adapter.name, ...st } });
    });
    adapter.on('error', (err) => {
      if (adapter === obsAdapter) addObsLog(`ERROR: ${err.message}`);
      send('deadair:error', { message: err.message || String(err) });
    });
  }

  // Keep UI snapshot fresh even during quiet pauses
  stateTimer = setInterval(() => {
    if (activeFile) pushState();
  }, 350);

  // ---- IPC handlers ----
  const handle = (ch, fn) => {
    try { ipcMain.removeHandler(ch); } catch {}
    ipcMain.handle(ch, fn);
  };

  handle('deadair:start-demo', async (_e, cfg = {}) => {
    await stopCurrent();
    activeAdapter = demoAdapter;
    activeSourceKind = cfg.useSyntheticVoice ? 'replay' : 'demo';
    await demoAdapter.start({
      recordingsDir,
      useSyntheticVoice: !!cfg.useSyntheticVoice,
      pulseSource: cfg.pulseSource || 'default',
    });
    return { ok: true, filePath: demoAdapter.filePath };
  });

  handle('deadair:start-replay', async () => {
    await stopCurrent();
    savedCameraEnabledBeforeReplay = correlator.cameraEnabled;
    correlator.setCameraEnabled(true);
    replayActive = true;
    replayPhase = 'Starting sample take…';
    activeAdapter = demoAdapter;
    activeSourceKind = 'replay';

    await demoAdapter.start({
      recordingsDir,
      useSyntheticVoice: true,
    });

    const pushScripted = (talking) => {
      const alerts = correlator.onTalkingSample({ wallMs: Date.now(), talking, validOk: true });
      for (const alert of alerts) {
        send('deadair:gap-alert', alert);
        enrichGap(alert).catch(() => {});
      }
    };
    const startWall = Date.now();
    let lastPhaseKey = '';
    const tick = async () => {
      if (!replayActive) return;
      const elapsedSec = (Date.now() - startWall) / 1000;
      if (elapsedSec < 5.0) {
        if (lastPhaseKey !== 'talk_ok') {
          lastPhaseKey = 'talk_ok';
          replayPhase = 'Speaking (healthy — verifying voice on disk)';
          demoAdapter.setUpstreamMute(false);
          demoAdapter.setDownstreamDrop(false);
        }
        pushScripted(true);
      } else if (elapsedSec < 9.0) {
        if (lastPhaseKey !== 'pause') {
          lastPhaseKey = 'pause';
          replayPhase = 'Quiet pause (should stay calm — 0 false alarms)';
          demoAdapter.setUpstreamMute(true);
          demoAdapter.setDownstreamDrop(false);
        }
        pushScripted(false);
      } else if (elapsedSec < 15.0) {
        if (lastPhaseKey !== 'drop') {
          lastPhaseKey = 'drop';
          replayPhase = 'Simulated voice drop (mic green, saved track silent)';
          demoAdapter.setUpstreamMute(false);
          demoAdapter.setDownstreamDrop(true);
        }
        pushScripted(true);
      } else if (elapsedSec < 25.0) {
        // Longer than the alert hold, so the screen visibly returns to healthy.
        if (lastPhaseKey !== 'recover') {
          lastPhaseKey = 'recover';
          replayPhase = 'Voice restored — try "Hear last good line"';
          demoAdapter.setUpstreamMute(false);
          demoAdapter.setDownstreamDrop(false);
        }
        pushScripted(true);
      } else {
        await stopCurrent();
        pushState();
        return;
      }
      pushState();
    };
    replayTimer = setInterval(() => { tick().catch(() => {}); }, 200);
    tick().catch(() => {});
    return { ok: true, filePath: demoAdapter.filePath };
  });

  handle('deadair:stop', async () => {
    await stopCurrent();
    pushState();
    return { ok: true };
  });

  handle('deadair:set-fault', (_e, { kind, enabled }) => {
    if (kind === 'downstream') demoAdapter.setDownstreamDrop(!!enabled);
    if (kind === 'upstream') demoAdapter.setUpstreamMute(!!enabled);
    pushState();
    return demoAdapter.getInfo();
  });

  handle('deadair:keep-file', (_e, { keep }) => {
    demoAdapter.setKeepFile(!!keep);
    pushState();
    return { keepFile: demoAdapter.keepFile };
  });

  handle('deadair:watch-folder', async (_e, { dir }) => {
    await stopCurrent();
    activeAdapter = folderAdapter;
    activeSourceKind = 'folder';
    await folderAdapter.start({ dir });
    pushState();
    return { ok: true, dir };
  });

  handle('deadair:pick-folder', async () => {
    const res = await dialog.showOpenDialog(win, { properties: ['openDirectory'] });
    if (res.canceled || !res.filePaths.length) return { canceled: true };
    const dir = res.filePaths[0];
    await stopCurrent();
    activeAdapter = folderAdapter;
    activeSourceKind = 'folder';
    await folderAdapter.start({ dir });
    pushState();
    return { ok: true, dir };
  });

  handle('deadair:pick-file', async () => {
    const res = await dialog.showOpenDialog(win, {
      properties: ['openFile'],
      filters: [{ name: 'Matroska / WebM', extensions: ['mkv', 'webm'] }],
    });
    if (res.canceled || !res.filePaths.length) return { canceled: true };
    await stopCurrent();
    activeAdapter = folderAdapter;
    activeSourceKind = 'folder';
    folderAdapter.openStaticFile(res.filePaths[0]);
    return { ok: true, filePath: res.filePaths[0] };
  });

  handle('deadair:connect-obs', async (_e, { url, password }) => {
    await obsAdapter.start({ url, password });
    pushState();
    return { ok: true };
  });

  handle('deadair:disconnect-obs', async () => {
    await obsAdapter.stop();
    addObsLog('Disconnected.');
    pushState();
    return { ok: true };
  });

  handle('deadair:select-track', (_e, { streamIndex }) => {
    activeStreamIdx = Math.max(0, Number(streamIndex) || 0);
    if (activeFollow) {
      correlator.onTrackSwitched(Date.now());
    } else {
      // A finished file is re-read from the start, so check the new track in full.
      correlator.reset(Date.now());
    }
    if (activeFile) {
      auditor.startFollowing(activeFile, activeStreamIdx, {
        silenceDb: -45,
        minSilenceSec: 0.6,
        follow: activeFollow,
      });
    }
    pushState();
    return { ok: true, streamIndex: activeStreamIdx };
  });

  handle('deadair:audition', async (_e, { startSec, endSec }) => {
    const targetFile = activeFile || (lastAuditionFile && fs.existsSync(lastAuditionFile) ? lastAuditionFile : null);
    if (!targetFile) throw new Error('No recording file available to play.');
    const wav = await auditor.extractAuditionWav(targetFile, activeStreamIdx, startSec, endSec);
    return { wavBase64: wav.toString('base64'), bytes: wav.length, peaks: extractWavPeaks(wav, 64) };
  });

  handle('deadair:push-talking', (_e, sample) => {
    if (replayActive) return { ok: true, ignored: 'replay' };
    const alerts = correlator.onTalkingSample({
      wallMs: Date.now(),
      talking: !!(sample && sample.talking),
      validOk: sample && sample.validOk !== undefined ? !!sample.validOk : true,
    });
    for (const alert of alerts) {
      send('deadair:gap-alert', alert);
      enrichGap(alert).catch(() => {});
    }
    return { ok: true };
  });

  handle('deadair:set-prefs', (_e, prefs = {}) => {
    if (typeof prefs.desktopNotifyEnabled === 'boolean') {
      desktopNotifyEnabled = prefs.desktopNotifyEnabled;
    }
    pushState();
    return { ok: true, desktopNotifyEnabled };
  });

  handle('deadair:set-camera-mode', (_e, { enabled }) => {
    correlator.setCameraEnabled(!!enabled);
    pushState();
    return { ok: true, enabled: !!enabled };
  });

  handle('deadair:set-mini-mode', (_e, { enabled }) => {
    const next = !!enabled;
    if (!win || win.isDestroyed()) return { ok: false, miniMode };
    if (next && !miniMode) {
      savedBounds = win.getBounds();
      miniMode = true;
      win.setMinimumSize(320, 104);
      win.setAlwaysOnTop(true, 'floating');
      win.setBounds({ x: savedBounds.x, y: savedBounds.y, width: 420, height: 124 }, true);
    } else if (!next && miniMode) {
      miniMode = false;
      win.setAlwaysOnTop(false);
      win.setMinimumSize(640, 480);
      const restore = savedBounds || { width: 1040, height: 740 };
      win.setBounds(restore, true);
    }
    pushState();
    return { ok: true, miniMode };
  });

  handle('deadair:export-markers', async (_e, { format = 'edl' } = {}) => {
    const snap = correlator.getSnapshot(Date.now());
    const gaps = snap.gaps || [];
    const ext = format === 'csv' ? 'csv' : 'edl';
    const base = activeFile
      ? path.basename(activeFile, path.extname(activeFile))
      : (lastExportBase || `dead-air-${new Date().toISOString().slice(0, 10)}`);
    const defaultDir = activeFile ? path.dirname(activeFile) : recordingsDir;
    const defaultPath = path.join(defaultDir, `${base}-markers.${ext}`);
    const filterName = ext === 'csv' ? 'CSV Markers' : 'CMX 3600 EDL Markers';

    const res = await dialog.showSaveDialog(win, {
      defaultPath,
      filters: [{ name: filterName, extensions: [ext] }],
    });
    if (res.canceled || !res.filePath) return { canceled: true };

    const fileName = activeFile ? path.basename(activeFile) : lastExportFileName;
    const content = ext === 'csv'
      ? formatCsv(gaps, { fileName })
      : formatEdl(gaps, { title: base });
    fs.writeFileSync(res.filePath, content, 'utf8');
    return { ok: true, savedPath: res.filePath, count: gaps.length };
  });

  handle('deadair:get-state', () => buildPayload());

  async function cleanup() {
    if (stateTimer) { clearInterval(stateTimer); stateTimer = null; }
    stopReplayTimer();
    auditor.stop();
    await demoAdapter.stop();
    demoAdapter.cleanupTempFile();
    await folderAdapter.stop();
    await obsAdapter.stop();
  }

  return { cleanup, pushState };
}

module.exports = { bindDeadAirIpc };

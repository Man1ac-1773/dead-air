'use strict';
// Backend tests that drive the real IPC coordinator with a stubbed Electron.
// Started by test.js; can also be run alone: node dead-air/ipc-test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');
const { spawnSync } = require('child_process');

const FFMPEG_BIN = process.env.FFMPEG_BIN || 'ffmpeg';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ipcMain is global in Electron, so each binding gets its own handler map here.
let handlers = {};
let pickedFile = null;
const electronStub = {
  ipcMain: {
    removeHandler() {},
    handle(ch, fn) { handlers[ch] = fn; },
  },
  dialog: { showOpenDialog: async () => ({ canceled: false, filePaths: [pickedFile] }) },
  Notification: undefined,
};
const realLoad = Module._load;
Module._load = function load(request, ...rest) {
  return request === 'electron' ? electronStub : realLoad.call(this, request, ...rest);
};
const { bindDeadAirIpc } = require('./ipc');

function makeApp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deadair-ipc-'));
  const sent = [];
  const app = { dir, sent, last: null };
  handlers = {};
  const win = {
    isDestroyed: () => false,
    webContents: {
      isDestroyed: () => false,
      send: (ch, payload) => {
        if (ch === 'deadair:update') app.last = payload;
        sent.push({ ch, payload });
      },
    },
  };
  const bound = bindDeadAirIpc(win, { recordingsDir: dir });
  const own = handlers;
  app.call = (ch, payload = {}) => own[`deadair:${ch}`](null, payload);
  app.close = async () => {
    await bound.cleanup();
    fs.rmSync(dir, { recursive: true, force: true });
  };
  return app;
}

// Replay must play its whole script: healthy, calm pause, one alert, recovery, end.
async function testReplay() {
  const app = makeApp();
  try {
    await app.call('start-replay');
    assert.strictEqual(app.last.replayActive, true, 'replay must stay active after starting');
    const seen = [];
    const deadline = Date.now() + 32000;
    while (Date.now() < deadline) {
      const s = app.last;
      const key = `${s.replayPhase.split(' ')[0]}:${s.status}`;
      if (seen[seen.length - 1] !== key) seen.push(key);
      if (s.status === 'idle' && !s.replayActive && seen.length > 3) break;
      await sleep(50);
    }
    const trace = seen.join(' > ');
    const alerts = app.sent.filter((m) => m.ch === 'deadair:gap-alert');
    assert(seen.includes('Speaking:healthy_voice'), `replay never healthy: ${trace}`);
    assert(seen.includes('Quiet:quiet_pause'), `replay never calm in the pause: ${trace}`);
    assert(!seen.includes('Quiet:dead_air'), `replay alarmed during the pause: ${trace}`);
    assert(seen.includes('Simulated:dead_air'), `replay never alerted on the drop: ${trace}`);
    assert(seen.includes('Voice:healthy_voice'), `replay never recovered: ${trace}`);
    assert.strictEqual(alerts.length, 1, `replay must alert exactly once, got ${alerts.length}`);
    assert.strictEqual(app.last.gaps[0].diagnosis.kind, 'routing_drop');
    assert.strictEqual(app.last.status, 'idle', 'replay must end by itself');
    return trace;
  } finally {
    await app.close();
  }
}

// Unticking "Keep demo file" must not delete a finished take that was kept.
async function testKeptTakeSurvives() {
  const app = makeApp();
  try {
    await app.call('keep-file', { keep: true });
    const kept = (await app.call('start-demo', { useSyntheticVoice: true })).filePath;
    await app.call('stop');
    await app.call('keep-file', { keep: false });
    const temp = (await app.call('start-demo', { useSyntheticVoice: true })).filePath;
    await app.call('stop');
    assert(fs.existsSync(kept), 'kept take was deleted after unticking Keep');
    const late = (await app.call('start-demo', { useSyntheticVoice: true })).filePath;
    assert(!fs.existsSync(temp), 'unkept take should be removed');
    await app.call('stop');
    await app.call('keep-file', { keep: true });
    await app.call('keep-file', { keep: false });
    assert(fs.existsSync(late), 'ticking Keep after stopping must save that take');
    await app.call('start-demo', { useSyntheticVoice: true });
    assert(fs.existsSync(late), 'take kept after stopping was deleted');
  } finally {
    await app.close();
  }
}

// On a finished file, a newly selected track is checked from the beginning.
async function testFinishedFileSwitch() {
  const app = makeApp();
  try {
    const file = path.join(app.dir, 'finished.mkv');
    const made = spawnSync(FFMPEG_BIN, [
      '-nostdin', '-v', 'error', '-y',
      '-f', 'lavfi', '-t', '40', '-i', 'sine=300:r=48000',
      '-f', 'lavfi', '-t', '40', '-i', "aevalsrc='0.2*sin(2*PI*300*t)*lt(t,10)':s=48000",
      '-map', '0', '-map', '1', '-c:a', 'aac', file,
    ]);
    assert.strictEqual(made.status, 0, String(made.stderr));
    pickedFile = file;
    await app.call('set-camera-mode', { enabled: false });
    await app.call('pick-file');
    const settle = async () => {
      const end = Date.now() + 8000;
      while (Date.now() < end && !(app.last.coverageState === 'stopped' && app.last.verifiedThroughSec > 39)) await sleep(50);
      await sleep(300);
    };
    await settle();
    assert.strictEqual(app.last.gaps.length, 0, 'good track must report no loss');
    await app.call('select-track', { streamIndex: 1 });
    await settle();
    assert.strictEqual(app.last.gaps.length, 1, 'dead track on a finished file must report its loss');
    assert(app.last.gaps[0].durationSec > 28, `loss too short: ${app.last.gaps[0].durationSec}`);
    await app.call('select-track', { streamIndex: 0 });
    await settle();
    assert.strictEqual(app.last.gaps.length, 0, 'losses from another track must not carry over');
  } finally {
    await app.close();
  }
}

(async () => {
  const results = await Promise.allSettled([testReplay(), testKeptTakeSurvives(), testFinishedFileSwitch()]);
  const names = ['Replay sample', 'Kept take survives', 'Finished-file track switch'];
  results.forEach((r, i) => {
    console.log(`7.${i + 1} ${names[i]}: ${r.status === 'fulfilled' ? 'OK' : `FAILED - ${r.reason.message}`}`);
  });
  process.exit(results.every((r) => r.status === 'fulfilled') ? 0 : 1);
})();

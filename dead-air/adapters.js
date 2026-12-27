'use strict';
// Open-source pluggable RecorderAdapter framework for Dead Air.
// Any recorder (OBS, FFmpeg, screen-capture tools, custom pipelines) can plug in
// by extending RecorderAdapter and emitting recording-started / file-changed / recording-stopped.
const { EventEmitter } = require('events');
const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const FFMPEG_BIN = process.env.FFMPEG_BIN || 'ffmpeg';

/**
 * Base contract for Dead Air recorder integrations.
 *
 * Events:
 *   'recording-started'  { filePath, startWallMs, audioStreamIdx, sourceName, isTemp? }
 *   'file-changed'       { filePath }
 *   'recording-stopped'  { filePath? }
 *   'mic-level'          { db, linear, active }
 *   'status'             { state, message }
 *   'error'              Error
 */
class RecorderAdapter extends EventEmitter {
  constructor(name = 'base') {
    super();
    this.name = name;
  }
  async start(_config = {}) { throw new Error('start() not implemented'); }
  async stop() {}
  getInfo() { return { name: this.name }; }
}

/**
 * Watches a directory for any newly created & actively growing .mkv / .webm file.
 * Works out of the box with OBS Studio or any other recorder writing to a folder.
 */
class FolderWatchAdapter extends RecorderAdapter {
  constructor() {
    super('folder-watch');
    this.dir = null;
    this.watcher = null;
    this.pollTimer = null;
    this.seenSizes = new Map();
    this.activeFile = null;
  }

  async start({ dir } = {}) {
    await this.stop();
    if (!dir) throw new Error('No folder path supplied.');
    this.dir = dir;
    this.seenSizes.clear();
    this.activeFile = null;

    // Seed existing files so only newly growing ones auto-attach.
    try {
      for (const entry of fs.readdirSync(dir)) {
        const full = path.join(dir, entry);
        try {
          const st = fs.statSync(full);
          if (st.isFile()) this.seenSizes.set(full, st.size);
        } catch {}
      }
    } catch (e) {
      this.emit('status', { state: 'error', message: `Cannot read folder: ${e.message}` });
      return;
    }

    const scan = () => {
      if (!this.dir) return;
      let entries = [];
      try { entries = fs.readdirSync(this.dir); } catch { return; }
      const now = Date.now();
      for (const entry of entries) {
        if (!/\.(mkv|webm)$/i.test(entry)) continue;
        const full = path.join(this.dir, entry);
        let st;
        try { st = fs.statSync(full); } catch { continue; }
        if (!st.isFile()) continue;
        const prevSize = this.seenSizes.get(full);
        this.seenSizes.set(full, st.size);
        const growing = prevSize !== undefined && st.size > prevSize;
        const fresh = now - st.mtimeMs < 15000;
        if (growing && fresh && full !== this.activeFile) {
          this.activeFile = full;
          this.emit('recording-started', {
            filePath: full,
            startWallMs: st.birthtimeMs && st.birthtimeMs > 0 ? st.birthtimeMs : now,
            audioStreamIdx: 0,
            sourceName: `Folder Watch (${path.basename(full)})`,
            follow: true,
          });
        }
      }
    };

    try {
      this.watcher = fs.watch(dir, () => scan());
    } catch {}
    this.pollTimer = setInterval(scan, 1000);
    this.emit('status', { state: 'watching', message: `Watching ${dir} for growing .mkv / .webm files` });
  }

  openStaticFile(filePath) {
    this.activeFile = filePath;
    this.emit('recording-started', {
      filePath,
      startWallMs: Date.now(),
      audioStreamIdx: 0,
      sourceName: `File (${path.basename(filePath)})`,
      follow: false,
    });
  }

  async stop() {
    if (this.watcher) { try { this.watcher.close(); } catch {} this.watcher = null; }
    if (this.pollTimer) { clearInterval(this.pollTimer); this.pollTimer = null; }
    this.dir = null;
  }

  getInfo() {
    return { name: this.name, dir: this.dir, activeFile: this.activeFile };
  }
}

/**
 * obs-websocket 5.x integration adapter (zero external npm dependencies).
 * Uses Node's built-in WebSocket + crypto for SHA-256 auth and Outputs events.
 */
class ObsWebSocketAdapter extends RecorderAdapter {
  constructor() {
    super('obs-websocket');
    this.ws = null;
    this.url = 'ws://127.0.0.1:4455';
    this.connected = false;
    this.reqId = 1;
  }

  async start({ url = 'ws://127.0.0.1:4455', password = '' } = {}) {
    await this.stop();
    this.url = url.trim() || 'ws://127.0.0.1:4455';
    this.connected = false;

    if (typeof WebSocket === 'undefined') {
      this.emit('status', { state: 'error', message: 'Built-in WebSocket unavailable in this Node runtime.' });
      return;
    }

    this.emit('status', { state: 'connecting', message: `Connecting to OBS at ${this.url}…` });
    let ws;
    try {
      ws = new WebSocket(this.url);
    } catch (e) {
      this.emit('status', { state: 'error', message: `Invalid OBS WebSocket URL: ${e.message}` });
      return;
    }
    this.ws = ws;

    ws.onmessage = (ev) => {
      let msg;
      try { msg = JSON.parse(String(ev.data)); } catch { return; }
      this._handleMessage(msg, password);
    };
    ws.onerror = () => {
      if (this.ws !== ws) return;
      this.connected = false;
      this.emit('status', {
        state: 'offline',
        message: `OBS WebSocket not detected at ${this.url}. Enable Tools → WebSocket Server Settings in OBS, or use Folder Watch.`,
      });
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      if (this.connected) {
        this.connected = false;
        this.emit('status', { state: 'disconnected', message: 'OBS WebSocket disconnected.' });
      }
    };
  }

  _send(payload) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(payload));
    }
  }

  _handleMessage(msg, password) {
    const op = msg.op;
    const d = msg.d || {};

    if (op === 0) {
      // Hello -> Identify (eventSubscriptions: 64 = Outputs)
      const identify = { rpcVersion: 1, eventSubscriptions: 64 };
      if (d.authentication && d.authentication.challenge && d.authentication.salt) {
        const secret = crypto
          .createHash('sha256')
          .update(String(password || '') + d.authentication.salt)
          .digest('base64');
        identify.authentication = crypto
          .createHash('sha256')
          .update(secret + d.authentication.challenge)
          .digest('base64');
      }
      this._send({ op: 1, d: identify });
    } else if (op === 2) {
      // Identified
      this.connected = true;
      this.emit('status', { state: 'connected', message: `Connected to OBS WebSocket 5.x (${this.url}). Waiting for recording…` });
      this._send({
        op: 6,
        d: { requestType: 'GetRecordStatus', requestId: String(this.reqId++) },
      });
    } else if (op === 5) {
      // Event
      const et = d.eventType;
      const ed = d.eventData || {};
      if (et === 'RecordStateChanged') {
        const state = ed.outputState || '';
        this.emit('status', { state: 'event', message: `OBS event: ${state}${ed.outputPath ? ` → ${path.basename(ed.outputPath)}` : ''}` });
        if (state === 'OBS_WEBSOCKET_OUTPUT_STARTED' && ed.outputPath) {
          this.emit('recording-started', {
            filePath: ed.outputPath,
            startWallMs: Date.now(),
            audioStreamIdx: 0,
            sourceName: 'OBS WebSocket 5.x',
            follow: true,
          });
        } else if (state === 'OBS_WEBSOCKET_OUTPUT_STOPPED') {
          this.emit('recording-stopped', { filePath: ed.outputPath || null });
        }
      } else if (et === 'RecordFileChanged' && ed.newOutputPath) {
        this.emit('status', { state: 'event', message: `OBS split file: ${path.basename(ed.newOutputPath)}` });
        this.emit('file-changed', { filePath: ed.newOutputPath });
      }
    } else if (op === 7 && d.requestType === 'GetRecordStatus' && d.responseData) {
      const r = d.responseData;
      if (r.outputActive) {
        this.emit('status', {
          state: 'connected',
          message: `OBS is already recording (${r.outputTimecode || 'active'}). Start a fresh recording or pick the file in Folder Watch.`,
        });
      }
    }
  }

  async stop() {
    const ws = this.ws;
    this.ws = null;
    this.connected = false;
    if (ws) {
      try { ws.close(); } catch {}
    }
  }

  getInfo() {
    return { name: this.name, url: this.url, connected: this.connected };
  }
}

/**
 * Built-in 2-track flushed MKV demo & fault-injection adapter.
 * Track 0 ("Commentary"): live microphone (or synthetic 340 Hz tone in headless tests).
 * Track 1 ("BackgroundBed"): continuous quiet 220 Hz bed (never drops).
 *
 * setDownstreamDrop(true) zeroes PCM *after* the mic meter so the mic meter stays green
 * while Track 0 written to disk goes silent.
 * setUpstreamMute(true) zeroes PCM *before* both the mic meter and the muxer.
 */
class DemoFaultRecorderAdapter extends RecorderAdapter {
  constructor() {
    super('demo-fault');
    this.micProc = null;
    this.muxProc = null;
    this.filePath = null;
    this.downstreamDrop = false;
    this.upstreamMute = false;
    this.lastMeterMs = 0;
    this.running = false;
    this.keepFile = false;
    this.tempFiles = new Map(); // filePath -> boolean keep
    this.startWallMs = 0;
  }

  setDownstreamDrop(enabled) {
    this.downstreamDrop = !!enabled;
    this.emit('status', {
      state: this.running ? 'recording' : 'idle',
      message: this.downstreamDrop
        ? 'FAULT ACTIVE: Voice track dropped downstream (mic meter still reads live input).'
        : 'Voice track restored to MKV writer.',
    });
  }

  setUpstreamMute(enabled) {
    this.upstreamMute = !!enabled;
    this.emit('status', {
      state: this.running ? 'recording' : 'idle',
      message: this.upstreamMute
        ? 'FAULT ACTIVE: Upstream hardware mic muted (meter and file both silent).'
        : 'Hardware mic unmuted.',
    });
  }

  setKeepFile(keep) {
    this.keepFile = !!keep;
    // Ticking Keep saves the latest take. Unticking only affects a take still being
    // recorded, so a finished take the user chose to keep is never deleted.
    if (this.filePath && (this.keepFile || this.running)) {
      this.tempFiles.set(this.filePath, this.keepFile);
    }
  }

  async start({ recordingsDir, useSyntheticVoice = false, pulseSource = 'default' } = {}) {
    await this.stop();
    if (!recordingsDir) throw new Error('recordingsDir required');
    fs.mkdirSync(recordingsDir, { recursive: true });

    // Remove any previous unkept temp files before creating a new one
    for (const [prevPath, keep] of Array.from(this.tempFiles.entries())) {
      if (!keep) {
        try { fs.unlinkSync(prevPath); } catch {}
        this.tempFiles.delete(prevPath);
        if (this.filePath === prevPath) this.filePath = null;
      }
    }

    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    const outPath = path.join(recordingsDir, `deadair-demo-${ts}.mkv`);
    this.filePath = outPath;
    this.tempFiles.set(outPath, this.keepFile);
    this.downstreamDrop = false;
    this.upstreamMute = false;
    this.running = true;

    // 1. Live mic PCM capture (or synthetic speech-band tone for Replay / headless tests)
    const micArgs = useSyntheticVoice
      ? [
          '-nostdin', '-v', 'error', '-re',
          '-f', 'lavfi', '-i', 'aevalsrc=0.14*(sin(2*PI*220*t)+0.6*sin(2*PI*440*t))*(0.7+0.3*sin(2*PI*3.5*t)):s=48000',
          '-f', 's16le', '-ac', '1', '-ar', '48000', 'pipe:1',
        ]
      : [
          '-nostdin', '-v', 'error',
          '-f', 'pulse', '-i', pulseSource,
          '-f', 's16le', '-ac', '1', '-ar', '48000', 'pipe:1',
        ];

    // 2. Two-track flushed Matroska muxer (fast 400 ms clusters)
    const muxArgs = [
      '-nostdin', '-v', 'error', '-y',
      '-f', 's16le', '-ac', '1', '-ar', '48000', '-i', 'pipe:0',
      '-re', '-f', 'lavfi', '-i', 'sine=frequency=220:sample_rate=48000',
      '-filter_complex', '[1:a]volume=-32dB[bed]',
      '-map', '0:a', '-map', '[bed]',
      '-metadata:s:a:0', 'title=Commentary',
      '-metadata:s:a:1', 'title=BackgroundBed',
      '-c:a', 'aac', '-b:a', '96k',
      '-cluster_time_limit', '400',
      '-flush_packets', '1',
      '-f', 'matroska',
      outPath,
    ];

    const muxProc = spawn(FFMPEG_BIN, muxArgs, { stdio: ['pipe', 'ignore', 'pipe'] });
    const micProc = spawn(FFMPEG_BIN, micArgs, { stdio: ['ignore', 'pipe', 'pipe'] });
    this.muxProc = muxProc;
    this.micProc = micProc;
    this.startWallMs = Date.now();

    let muxErr = '';
    let micErr = '';
    muxProc.stderr.on('data', (d) => { muxErr += d.toString(); });
    micProc.stderr.on('data', (d) => { micErr += d.toString(); });

    muxProc.stdin.on('error', () => { /* expected during shutdown */ });

    micProc.stdout.on('data', (chunk) => {
      if (!this.running || this.micProc !== micProc) return;
      const meterBuf = this.upstreamMute ? Buffer.alloc(chunk.length) : chunk;

      // Compute RMS mic level (~16 Hz max)
      const now = Date.now();
      if (now - this.lastMeterMs >= 60) {
        this.lastMeterMs = now;
        const samples = Math.floor(meterBuf.length / 2);
        let sumSq = 0;
        for (let i = 0; i < samples; i++) {
          const s = meterBuf.readInt16LE(i * 2) / 32768;
          sumSq += s * s;
        }
        const rms = samples > 0 ? Math.sqrt(sumSq / samples) : 0;
        const db = rms > 1e-5 ? Math.max(-60, 20 * Math.log10(rms)) : -60;
        const linear = Math.max(0, Math.min(1, (db + 60) / 54));
        this.emit('mic-level', { db: +db.toFixed(1), linear: +linear.toFixed(3), active: db > -40 });
      }

      // Downstream drop replaces written audio with zeros AFTER the mic meter read it
      const writeBuf = (this.upstreamMute || this.downstreamDrop)
        ? Buffer.alloc(chunk.length)
        : chunk;
      if (this.muxProc === muxProc && muxProc.stdin.writable) {
        muxProc.stdin.write(writeBuf);
      }
    });

    micProc.on('close', (code) => {
      if (this.running && code !== 0 && code !== null) {
        this.emit('error', new Error(micErr.trim() || `Mic capture exited ${code}`));
      }
    });

    muxProc.on('close', (code) => {
      if (this.running && code !== 0 && code !== null) {
        this.emit('error', new Error(muxErr.trim() || `MKV muxer exited ${code}`));
      }
    });

    // Wait briefly until the MKV header is flushed on disk before starting the auditor
    const deadline = Date.now() + 1800;
    while (Date.now() < deadline && this.running) {
      try {
        const st = fs.statSync(outPath);
        if (st.size >= 1024) break;
      } catch {}
      await new Promise((r) => setTimeout(r, 40));
    }

    if (!this.running) return;
    this.emit('status', {
      state: 'recording',
      message: useSyntheticVoice
        ? `Recording synthetic 2-track demo: ${path.basename(outPath)}`
        : `Recording live 2-track demo (mic + bed): ${path.basename(outPath)}`,
    });
    this.emit('recording-started', {
      filePath: outPath,
      startWallMs: this.startWallMs,
      audioStreamIdx: 0,
      sourceName: useSyntheticVoice ? 'Synthetic 2-Track Demo' : 'Live 2-Track MKV Demo',
      follow: true,
      isTemp: true,
    });
  }

  async stop() {
    const wasRunning = this.running;
    this.running = false;
    const micProc = this.micProc;
    const muxProc = this.muxProc;
    this.micProc = null;
    this.muxProc = null;

    if (micProc) {
      try { micProc.kill('SIGTERM'); } catch {}
    }

    if (muxProc) {
      await new Promise((resolve) => {
        let done = false;
        const finish = () => { if (!done) { done = true; resolve(); } };
        muxProc.once('close', finish);
        try { if (muxProc.stdin.writable) muxProc.stdin.end(); } catch {}
        setTimeout(() => {
          try { if (!muxProc.killed) muxProc.kill('SIGTERM'); } catch {}
        }, 600);
        setTimeout(finish, 1200);
      });
    }

    // start() calls stop() first; only report a stop when something was recording.
    if (wasRunning) this.emit('recording-stopped', { filePath: this.filePath });
  }

  cleanupTempFile() {
    for (const [filePath, keep] of Array.from(this.tempFiles.entries())) {
      if (!keep) {
        try { fs.unlinkSync(filePath); } catch {}
        this.tempFiles.delete(filePath);
        if (this.filePath === filePath) this.filePath = null;
      }
    }
  }

  getInfo() {
    return {
      name: this.name,
      running: this.running,
      filePath: this.filePath,
      downstreamDrop: this.downstreamDrop,
      upstreamMute: this.upstreamMute,
      keepFile: this.keepFile,
    };
  }
}

module.exports = {
  RecorderAdapter,
  FolderWatchAdapter,
  ObsWebSocketAdapter,
  DemoFaultRecorderAdapter,
};

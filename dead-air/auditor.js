'use strict';
// Core on-disk growing MKV audio auditor using ffmpeg / ffprobe.
// Never guesses silence from a stalled writer or missing track:
// stalls emit coverageState = 'stale' (unknown coverage).
const { EventEmitter } = require('events');
const { spawn } = require('child_process');

const FFMPEG_BIN = process.env.FFMPEG_BIN || 'ffmpeg';
const FFPROBE_BIN = process.env.FFPROBE_BIN || 'ffprobe';

class GrowingMkvAuditor extends EventEmitter {
  constructor() {
    super();
    this.proc = null;
    this.watchdog = null;
    this.filePath = null;
    this.audioStreamIdx = 0;
    this.decodedPtsSec = 0;
    this.lastDecodedWallMs = 0;
    this.startedWallMs = 0;
    this.coverageState = 'idle'; // 'idle' | 'waiting' | 'live' | 'stale' | 'stopped' | 'error'
    this.silenceIntervals = [];  // [{ startSec, endSec: number | null }]
    this.currentSilent = false;
    this.curAudibleStart = null;
    this.lastAudible = null;     // { startSec, endSec }
    this.lastEmitWallMs = 0;
    this.lastError = null;
    this._stopTimer = null;
  }

  /**
   * Enumerate container audio streams using ffprobe.
   * Returns 0-based audioStreamIdx suitable for `-map 0:a:<audioStreamIdx>`.
   */
  probeStreams(filePath) {
    return new Promise((resolve, reject) => {
      const args = ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', filePath];
      const p = spawn(FFPROBE_BIN, args, { stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      let err = '';
      p.stdout.on('data', (d) => { out += d.toString(); });
      p.stderr.on('data', (d) => { err += d.toString(); });
      p.on('error', (e) => reject(e));
      p.on('close', (code) => {
        if (code !== 0) {
          return reject(new Error(err.trim() || `ffprobe exited ${code}`));
        }
        try {
          const parsed = JSON.parse(out);
          const streams = parsed.streams || [];
          const audioStreams = [];
          let aIdx = 0;
          for (const s of streams) {
            if (s.codec_type === 'audio') {
              const tags = s.tags || {};
              audioStreams.push({
                streamIndex: aIdx,
                containerIndex: s.index,
                codec: s.codec_name || 'unknown',
                channels: s.channels || 0,
                sampleRate: s.sample_rate ? Number(s.sample_rate) : 0,
                title: tags.title || tags.handler_name || `Track ${aIdx}`,
              });
              aIdx++;
            }
          }
          resolve({ audioStreams, format: parsed.format || {} });
        } catch (e) {
          reject(e);
        }
      });
    });
  }

  startFollowing(filePath, audioStreamIdx = 0, opts = {}) {
    this.stop();

    const silenceDb = typeof opts.silenceDb === 'number' ? opts.silenceDb : -45;
    const minSilenceSec = typeof opts.minSilenceSec === 'number' ? opts.minSilenceSec : 0.6;
    const follow = opts.follow !== false;

    this.filePath = filePath;
    this.audioStreamIdx = Math.max(0, Number(audioStreamIdx) || 0);
    this.decodedPtsSec = 0;
    this.lastDecodedWallMs = 0;
    this.startedWallMs = Date.now();
    this.coverageState = 'waiting';
    this.silenceIntervals = [];
    this.currentSilent = false;
    this.curAudibleStart = null;
    this.lastAudible = null;
    this.lastEmitWallMs = 0;
    this.lastError = null;

    const inputSpec = follow ? `file:${filePath}` : filePath;
    const args = [
      '-nostdin',
      '-hide_banner',
      '-nostats',
      '-copyts',
    ];
    if (follow) {
      args.push('-follow', '1', '-rw_timeout', '5000000');
    }
    args.push(
      '-analyzeduration', '250000',
      '-probesize', '65536',
      '-i', inputSpec,
      '-map', `0:a:${this.audioStreamIdx}`,
      '-af', `silencedetect=noise=${silenceDb}dB:d=${minSilenceSec},ashowinfo`,
      '-f', 'null',
      '-'
    );

    const proc = spawn(FFMPEG_BIN, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    this.proc = proc;

    let buf = '';
    proc.stderr.on('data', (chunk) => {
      if (this.proc !== proc) return;
      buf += chunk.toString();
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() || '';
      for (const line of lines) {
        this._parseLine(line);
      }
    });

    proc.on('error', (err) => {
      if (this.proc !== proc) return;
      this.lastError = err.message || String(err);
      this.coverageState = 'error';
      this._emitProgress(true);
    });

    proc.on('close', (code) => {
      if (this.proc !== proc) return;
      if (buf) this._parseLine(buf);
      this.proc = null;
      this._clearWatchdog();
      if (this.coverageState !== 'stopped' && this.coverageState !== 'error') {
        if (!follow && code === 0) {
          this.coverageState = 'stopped';
        } else if (code !== 0 && code !== null && this.lastDecodedWallMs === 0) {
          this.lastError = `ffmpeg exited ${code}`;
          this.coverageState = 'error';
        } else {
          this.coverageState = 'stale';
        }
      }
      this._emitProgress(true);
    });

    this.watchdog = setInterval(() => {
      if (!this.proc) return;
      const now = Date.now();
      if (this.lastDecodedWallMs > 0) {
        if (now - this.lastDecodedWallMs > 3500 && this.coverageState !== 'stale') {
          this.coverageState = 'stale';
          this._emitProgress(true);
        }
      } else if (now - this.startedWallMs > 4000) {
        this.coverageState = 'waiting';
        this._emitProgress(true);
      }
    }, 500);

    this._emitProgress(true);
  }

  _parseLine(line) {
    let forceEmit = false;

    const mPts = line.match(/pts_time:([0-9.]+)/);
    if (mPts) {
      const pts = Number(mPts[1]);
      if (Number.isFinite(pts)) {
        if (pts >= this.decodedPtsSec) this.decodedPtsSec = pts;
        this.lastDecodedWallMs = Date.now();
        this.coverageState = 'live';
        if (!this.currentSilent) {
          if (this.curAudibleStart === null) this.curAudibleStart = pts;
          if (pts - this.curAudibleStart >= 0.4) {
            this.lastAudible = {
              startSec: Math.max(this.curAudibleStart, pts - 6),
              endSec: pts,
            };
          }
        }
      }
    }

    const mStart = line.match(/silence_start:\s*(-?[0-9.]+)/);
    if (mStart) {
      const startSec = Math.max(0, Number(mStart[1]));
      if (Number.isFinite(startSec)) {
        if (this.curAudibleStart !== null && startSec - this.curAudibleStart >= 0.4) {
          this.lastAudible = {
            startSec: Math.max(this.curAudibleStart, startSec - 6),
            endSec: startSec,
          };
        }
        this.curAudibleStart = null;
        this.currentSilent = true;
        const last = this.silenceIntervals[this.silenceIntervals.length - 1];
        if (!last || last.endSec !== null) {
          this.silenceIntervals.push({ startSec, endSec: null });
        }
        this.emit('silence-start', { startSec, streamIndex: this.audioStreamIdx });
        forceEmit = true;
      }
    }

    const mEnd = line.match(/silence_end:\s*([0-9.]+)/);
    if (mEnd) {
      const endSec = Math.max(0, Number(mEnd[1]));
      if (Number.isFinite(endSec)) {
        const last = this.silenceIntervals[this.silenceIntervals.length - 1];
        if (last && last.endSec === null) {
          last.endSec = endSec;
        }
        this.currentSilent = false;
        this.curAudibleStart = endSec;
        this.emit('silence-end', { endSec, streamIndex: this.audioStreamIdx });
        forceEmit = true;
      }
    }

    if (forceEmit || Date.now() - this.lastEmitWallMs >= 220) {
      this._emitProgress(forceEmit);
    }
  }

  _emitProgress(force = false) {
    const now = Date.now();
    if (!force && now - this.lastEmitWallMs < 180) return;
    this.lastEmitWallMs = now;
    this.emit('progress', {
      filePath: this.filePath,
      audioStreamIdx: this.audioStreamIdx,
      decodedPtsSec: this.decodedPtsSec,
      coverageState: this.coverageState,
      silenceIntervals: this.silenceIntervals.map((s) => ({ startSec: s.startSec, endSec: s.endSec })),
      lastAudible: this.lastAudible ? { ...this.lastAudible } : null,
      currentSilent: this.currentSilent,
      lastError: this.lastError,
    });
  }

  _clearWatchdog() {
    if (this.watchdog) {
      clearInterval(this.watchdog);
      this.watchdog = null;
    }
  }

  stop() {
    this._clearWatchdog();
    if (this._stopTimer) {
      clearTimeout(this._stopTimer);
      this._stopTimer = null;
    }
    const proc = this.proc;
    this.proc = null;
    if (proc) {
      this.coverageState = 'stopped';
      try { proc.kill('SIGTERM'); } catch {}
      this._stopTimer = setTimeout(() => {
        try { if (!proc.killed) proc.kill('SIGKILL'); } catch {}
      }, 800);
      if (this._stopTimer.unref) this._stopTimer.unref();
    }
  }

  /**
   * Probe alternate audio tracks in the same container over [startSec, endSec]
   * using ffmpeg volumedetect to catch multi-track routing mistakes ("wrong_track").
   */
  async probeAlternateTracks(filePath, currentIdx, audioStreams = [], startSec = 0, endSec = 2.0) {
    const alts = (audioStreams || [])
      .filter((s) => s && s.streamIndex !== currentIdx)
      .slice(0, 4);
    if (!alts.length) return [];

    const s = Math.max(0, Number(startSec) || 0);
    const e = Number(endSec);
    const dur = Math.max(0.6, Math.min(3.0, Number.isFinite(e) && e > s ? e - s : 1.5));

    const probeOne = (track) => new Promise((resolve) => {
      const args = [
        '-nostdin',
        '-hide_banner',
        '-ss', s.toFixed(3),
        '-t', dur.toFixed(3),
        '-i', filePath,
        '-map', `0:a:${track.streamIndex}`,
        '-af', 'volumedetect',
        '-f', 'null',
        '-',
      ];
      const p = spawn(FFMPEG_BIN, args, { stdio: ['ignore', 'ignore', 'pipe'] });
      let err = '';
      p.stderr.on('data', (d) => { err += d.toString(); });
      p.on('error', () => resolve({
        streamIndex: track.streamIndex,
        title: track.title || `Track ${track.streamIndex}`,
        meanDb: -Infinity,
        maxDb: -Infinity,
        hasAudio: false,
        likelyVoice: false,
      }));
      p.on('close', () => {
        const mMean = err.match(/mean_volume:\s*(-?[0-9.]+|-inf)\s*dB/i);
        const mMax = err.match(/max_volume:\s*(-?[0-9.]+|-inf)\s*dB/i);
        const parseDb = (m) => {
          if (!m) return -Infinity;
          if (m[1].toLowerCase() === '-inf') return -Infinity;
          const v = Number(m[1]);
          return Number.isFinite(v) ? v : -Infinity;
        };
        const meanDb = parseDb(mMean);
        const maxDb = parseDb(mMax);
        const hasAudio = Number.isFinite(maxDb) && maxDb > -42;
        const likelyVoice = Number.isFinite(maxDb) && Number.isFinite(meanDb) && maxDb > -26 && meanDb > -42;
        resolve({
          streamIndex: track.streamIndex,
          title: track.title || `Track ${track.streamIndex}`,
          meanDb: Number.isFinite(meanDb) ? +meanDb.toFixed(1) : -Infinity,
          maxDb: Number.isFinite(maxDb) ? +maxDb.toFixed(1) : -Infinity,
          hasAudio,
          likelyVoice,
        });
      });
    });

    return Promise.all(alts.map(probeOne));
  }

  /**
   * Extract a short mono WAV snippet directly from the recording on disk.
   */
  extractAuditionWav(filePath, audioStreamIdx, startSec, endSec) {
    return new Promise((resolve, reject) => {
      const s = Math.max(0, Number(startSec) || 0);
      let e = Number(endSec);
      if (!Number.isFinite(e) || e <= s) e = s + 2.5;
      const dur = Math.max(0.3, Math.min(10.0, e - s));
      const args = [
        '-nostdin',
        '-v', 'error',
        '-ss', s.toFixed(3),
        '-t', dur.toFixed(3),
        '-i', filePath,
        '-map', `0:a:${Math.max(0, Number(audioStreamIdx) || 0)}`,
        '-ac', '1',
        '-ar', '24000',
        '-f', 'wav',
        'pipe:1',
      ];
      const p = spawn(FFMPEG_BIN, args, { stdio: ['ignore', 'pipe', 'pipe'] });
      const chunks = [];
      let err = '';
      p.stdout.on('data', (d) => chunks.push(d));
      p.stderr.on('data', (d) => { err += d.toString(); });
      p.on('error', (er) => reject(er));
      p.on('close', (code) => {
        const buf = Buffer.concat(chunks);
        if (code !== 0) {
          return reject(new Error(err.trim() || `ffmpeg audition exited ${code}`));
        }
        if (buf.length < 44) {
          return reject(new Error('No audio decoded for that window yet.'));
        }
        resolve(buf);
      });
    });
  }
}

/**
 * Extract normalized RMS waveform peaks (0..1) from a 16-bit PCM mono/stereo WAV Buffer.
 * Locates the RIFF 'data' chunk dynamically so LIST/INFO metadata chunks never skew offsets.
 */
function extractWavPeaks(wavBuf, bars = 64) {
  const nBars = Math.max(4, Math.min(256, Math.floor(Number(bars) || 64)));
  if (!Buffer.isBuffer(wavBuf) || wavBuf.length < 44) {
    return new Array(nBars).fill(0);
  }

  let dataOffset = 44;
  let dataSize = wavBuf.length - 44;

  if (
    wavBuf.slice(0, 4).toString('ascii') === 'RIFF' &&
    wavBuf.slice(8, 12).toString('ascii') === 'WAVE'
  ) {
    let off = 12;
    while (off + 8 <= wavBuf.length) {
      const id = wavBuf.slice(off, off + 4).toString('ascii');
      const chunkSize = wavBuf.readUInt32LE(off + 4);
      const bodyStart = off + 8;
      if (id === 'data') {
        dataOffset = bodyStart;
        dataSize = Math.min(chunkSize, Math.max(0, wavBuf.length - bodyStart));
        break;
      }
      // Chunks are word-aligned (padded to even byte length)
      off = bodyStart + chunkSize + (chunkSize % 2);
    }
  }

  const totalSamples = Math.floor(dataSize / 2);
  if (totalSamples <= 0) return new Array(nBars).fill(0);

  const rawRms = new Array(nBars).fill(0);
  let maxRms = 0;
  for (let i = 0; i < nBars; i++) {
    const start = Math.floor((i * totalSamples) / nBars);
    const end = Math.max(start + 1, Math.floor(((i + 1) * totalSamples) / nBars));
    let sumSq = 0;
    let count = 0;
    for (let s = start; s < end && s < totalSamples; s++) {
      const sample = wavBuf.readInt16LE(dataOffset + s * 2) / 32768;
      sumSq += sample * sample;
      count++;
    }
    const rms = count > 0 ? Math.sqrt(sumSq / count) : 0;
    rawRms[i] = rms;
    if (rms > maxRms) maxRms = rms;
  }

  // Keep a mild floor (0.04) so digital silence stays 0.0 instead of magnifying tiny noise.
  const scale = Math.max(0.04, maxRms);
  return rawRms.map((r) => (r < 1e-4 ? 0 : +Math.min(1, r / scale).toFixed(3)));
}

module.exports = { GrowingMkvAuditor, extractWavPeaks };

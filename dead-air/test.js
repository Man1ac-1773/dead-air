'use strict';
// Automated unit + live FFmpeg integration tests for Dead Air.
// Run via: npm test (from app/)
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const { computeMar, LandmarkSpeechGuard } = require('./speech-guard');
const { DeadAirCorrelator } = require('./correlator');
const { secToTimecode, formatEdl, formatCsv } = require('./markers');
const { GrowingMkvAuditor, extractWavPeaks } = require('./auditor');
const { DemoFaultRecorderAdapter } = require('./adapters');

const FFMPEG_BIN = process.env.FFMPEG_BIN || 'ffmpeg';

function makeLandmarks(mar) {
  const pts = new Array(478).fill(null).map(() => ({ x: 50, y: 50 }));
  pts[33] = { x: 0, y: 0 };
  pts[263] = { x: 100, y: 0 };
  const gapPx = mar * 100;
  pts[13] = { x: 50, y: 50 };
  pts[14] = { x: 50, y: 50 + gapPx };
  pts[82] = { x: 42, y: 50 };
  pts[87] = { x: 42, y: 50 + gapPx };
  pts[312] = { x: 58, y: 50 };
  pts[317] = { x: 58, y: 50 + gapPx };
  return pts;
}

function makeSyntheticWav({ firstHalfAmp = 0.4, secondHalfAmp = 0, samples = 2400, withListChunk = false } = {}) {
  const pcmBytes = samples * 2;
  const listChunk = withListChunk
    ? (() => {
        const body = Buffer.from('INFOINAM\x04\x00\x00\x00Test', 'ascii');
        const hdr = Buffer.alloc(8);
        hdr.write('LIST', 0, 'ascii');
        hdr.writeUInt32LE(body.length, 4);
        return Buffer.concat([hdr, body]);
      })()
    : Buffer.alloc(0);

  const fmtChunk = Buffer.alloc(24);
  fmtChunk.write('fmt ', 0, 'ascii');
  fmtChunk.writeUInt32LE(16, 4);
  fmtChunk.writeUInt16LE(1, 8);      // PCM
  fmtChunk.writeUInt16LE(1, 10);     // mono
  fmtChunk.writeUInt32LE(24000, 12); // sample rate
  fmtChunk.writeUInt32LE(48000, 16); // byte rate
  fmtChunk.writeUInt16LE(2, 20);     // block align
  fmtChunk.writeUInt16LE(16, 22);    // bits per sample

  const dataHdr = Buffer.alloc(8);
  dataHdr.write('data', 0, 'ascii');
  dataHdr.writeUInt32LE(pcmBytes, 4);
  const dataBody = Buffer.alloc(pcmBytes);
  const half = Math.floor(samples / 2);
  for (let i = 0; i < samples; i++) {
    const amp = i < half ? firstHalfAmp : secondHalfAmp;
    const val = Math.round(amp * Math.sin((2 * Math.PI * 300 * i) / 24000) * 32767);
    dataBody.writeInt16LE(val, i * 2);
  }

  const riffPayload = Buffer.concat([Buffer.from('WAVE', 'ascii'), fmtChunk, listChunk, dataHdr, dataBody]);
  const riffHdr = Buffer.alloc(8);
  riffHdr.write('RIFF', 0, 'ascii');
  riffHdr.writeUInt32LE(riffPayload.length, 4);
  return Buffer.concat([riffHdr, riffPayload]);
}

function runFfmpeg(args) {
  return new Promise((resolve, reject) => {
    const p = spawn(FFMPEG_BIN, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    p.stderr.on('data', (d) => { err += d.toString(); });
    p.on('error', reject);
    p.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(err.trim() || `ffmpeg exited ${code}`));
    });
  });
}

function testSpeechGuard() {
  assert.strictEqual(computeMar(null), null);
  assert.strictEqual(computeMar([]), null);
  const m = computeMar(makeLandmarks(0.06));
  assert(Math.abs(m - 0.06) < 1e-6, `Expected MAR 0.06, got ${m}`);

  // 1. Oscillating syllable-rate speech (30 fps x 1.2 s) -> confirmed
  let g = new LandmarkSpeechGuard();
  for (let i = 0; i <= 36; i++) {
    const t = i * 33;
    const mar = 0.055 + 0.04 * Math.sin((2 * Math.PI * 3.0 * t) / 1000);
    g.pushLandmarks(makeLandmarks(mar), t);
  }
  let res = g.evaluate(true, 1188);
  assert.strictEqual(res.mode, 'active');
  assert.strictEqual(res.talking, true);
  assert.strictEqual(res.filtered, false);
  assert.strictEqual(res.reason, 'confirmed');

  // 2. Static wide-open yawn -> filtered
  g = new LandmarkSpeechGuard();
  for (let i = 0; i <= 36; i++) {
    const t = i * 33;
    const mar = 0.13 + (i % 2 === 0 ? 0.002 : -0.002);
    g.pushLandmarks(makeLandmarks(mar), t);
  }
  res = g.evaluate(true, 1188);
  assert.strictEqual(res.talking, false);
  assert.strictEqual(res.filtered, true);
  assert.strictEqual(res.reason, 'static_yawn');

  // 3. Closed immobile lips -> filtered
  g = new LandmarkSpeechGuard();
  for (let i = 0; i <= 36; i++) {
    const t = i * 33;
    const mar = 0.01 + (i % 2 === 0 ? 0.001 : -0.001);
    g.pushLandmarks(makeLandmarks(mar), t);
  }
  res = g.evaluate(true, 1188);
  assert.strictEqual(res.talking, false);
  assert.strictEqual(res.filtered, true);
  assert.strictEqual(res.reason, 'closed_still');

  // 4. Sparse/missing landmarks -> graceful fallback to rawTalking
  g = new LandmarkSpeechGuard();
  for (let i = 0; i < 3; i++) {
    g.pushLandmarks(makeLandmarks(0.01), i * 100);
  }
  res = g.evaluate(true, 300);
  assert.strictEqual(res.mode, 'fallback');
  assert.strictEqual(res.talking, true);
  assert.strictEqual(res.filtered, false);

  // Quiet stays quiet
  res = g.evaluate(false, 400);
  assert.strictEqual(res.talking, false);
  assert.strictEqual(res.reason, 'quiet');

  console.log('1. LandmarkSpeechGuard unit tests OK.');
}

function testCorrelatorAndMarkers() {
  // Preflight check + merged continuous outage (3 speech runs in 1 silence -> 1 gap / 1 alert)
  let c = new DeadAirCorrelator();
  c.reset(0);
  assert.strictEqual(c.getSnapshot(500).preflightPassed, false);

  // Speech-gated preflight (A8): audible noise without talking must NOT pass;
  // audible audio overlapping visible speech MUST pass.
  c.onAudioProgress({
    decodedPtsSec: 3.0,
    silenceIntervals: [],
    lastAudible: { startSec: 1.0, endSec: 2.5 },
    coverageState: 'live',
    currentSilent: false,
  }, 3000);
  assert.strictEqual(c.getSnapshot(3100).preflightPassed, false);

  for (let t = 1000; t <= 2500; t += 200) c.onTalkingSample({ wallMs: t, talking: true, validOk: true });
  c.onAudioProgress({
    decodedPtsSec: 3.2,
    silenceIntervals: [],
    lastAudible: { startSec: 1.0, endSec: 2.5 },
    coverageState: 'live',
    currentSilent: false,
  }, 3200);
  assert.strictEqual(c.getSnapshot(3300).preflightPassed, true);
  assert.strictEqual(c.getSnapshot(3300).preflightMode, 'voice_verified');
  c.onTalkingSample({ wallMs: 3400, talking: false, validOk: true });

  for (let t = 24800; t <= 26500; t += 200) c.onTalkingSample({ wallMs: t, talking: true, validOk: true });
  assert.strictEqual(c.onAudioProgress({
    decodedPtsSec: 27.0,
    silenceIntervals: [{ startSec: 24.8, endSec: null }],
    lastAudible: { startSec: 18.8, endSec: 24.8 },
    coverageState: 'live',
    currentSilent: true,
  }, 27000).length, 1);

  c.onTalkingSample({ wallMs: 27200, talking: false, validOk: true });
  for (let t = 27900; t <= 29600; t += 200) c.onTalkingSample({ wallMs: t, talking: true, validOk: true });
  assert.strictEqual(c.onAudioProgress({
    decodedPtsSec: 30.1,
    silenceIntervals: [{ startSec: 24.8, endSec: null }],
    coverageState: 'live',
    currentSilent: true,
  }, 30100).length, 0);

  c.onTalkingSample({ wallMs: 30200, talking: false, validOk: true });
  for (let t = 30600; t <= 32200; t += 200) c.onTalkingSample({ wallMs: t, talking: true, validOk: true });
  assert.strictEqual(c.onAudioProgress({
    decodedPtsSec: 32.7,
    silenceIntervals: [{ startSec: 24.8, endSec: null }],
    coverageState: 'live',
    currentSilent: true,
  }, 32700).length, 0);

  // Attach diagnosis + cliff metadata
  assert.strictEqual(c.setGapDiagnosis(1, {
    kind: 'routing_drop',
    headline: 'Routing drop',
    detail: 'Mic is live but disk track is silent.',
  }), true);
  assert.strictEqual(c.setGapCliff(1, {
    peaks: [0.8, 0.7, 0, 0],
    splitRatio: 0.5,
    startSec: 21.3,
    endSec: 26.3,
  }), true);

  let snap = c.getSnapshot(32800);
  assert.strictEqual(snap.gaps.length, 1);
  assert.strictEqual(snap.status, 'dead_air');
  assert(snap.gaps[0].durationSec >= 7.0);
  assert.strictEqual(snap.gaps[0].speechRunIds.length, 3);
  assert.strictEqual(snap.activeGap.diagnosis.kind, 'routing_drop');
  assert.strictEqual(snap.statusReason, 'Mic is live but disk track is silent.');
  assert.deepStrictEqual(snap.activeGap.cliff.peaks, [0.8, 0.7, 0, 0]);

  // Recovery (audio reports silence closed, then live camera talking sample) + 2nd distinct silence -> Outage #2
  c.onAudioProgress({
    decodedPtsSec: 57.0,
    silenceIntervals: [{ startSec: 24.8, endSec: 33.0 }],
    lastAudible: { startSec: 51.0, endSec: 57.0 },
    coverageState: 'live',
    currentSilent: false,
  }, 57000);
  c.onTalkingSample({ wallMs: 57050, talking: true, validOk: true });
  assert.strictEqual(c.getSnapshot(57100).status, 'healthy_voice');
  c.onTalkingSample({ wallMs: 57200, talking: false, validOk: true });
  assert.strictEqual(c.getSnapshot(57300).status, 'quiet_pause');

  for (let t = 58500; t <= 60300; t += 200) c.onTalkingSample({ wallMs: t, talking: true, validOk: true });
  assert.strictEqual(c.onAudioProgress({
    decodedPtsSec: 60.8,
    silenceIntervals: [{ startSec: 24.8, endSec: 33.0 }, { startSec: 57.5, endSec: null }],
    coverageState: 'live',
    currentSilent: true,
  }, 60800).length, 1);
  snap = c.getSnapshot(60900);
  assert.strictEqual(snap.gaps.length, 2);

  // Standard guards
  c = new DeadAirCorrelator();
  c.reset(0);
  for (let t = 0; t <= 20000; t += 500) c.onTalkingSample({ wallMs: t, talking: false, validOk: true });
  assert.strictEqual(c.onAudioProgress({ decodedPtsSec: 20, silenceIntervals: [{ startSec: 0, endSec: 20 }], coverageState: 'live', currentSilent: true }, 20000).length, 0);

  c = new DeadAirCorrelator();
  c.reset(0);
  c.onTalkingSample({ wallMs: 2000, talking: true, validOk: true });
  c.onTalkingSample({ wallMs: 2500, talking: true, validOk: true });
  c.onTalkingSample({ wallMs: 3200, talking: false, validOk: true });
  assert.strictEqual(c.onAudioProgress({ decodedPtsSec: 6, silenceIntervals: [{ startSec: 0, endSec: 6 }], coverageState: 'live', currentSilent: true }, 6000).length, 0);

  c = new DeadAirCorrelator();
  c.reset(0);
  for (let t = 0; t <= 4000; t += 200) c.onTalkingSample({ wallMs: t, talking: true, validOk: true });
  assert.strictEqual(c.onAudioProgress({ decodedPtsSec: 1, silenceIntervals: [{ startSec: 0, endSec: null }], coverageState: 'stale', currentSilent: true }, 5000).length, 0);
  assert.strictEqual(c.getSnapshot(5100).status, 'unverified');

  c = new DeadAirCorrelator();
  c.reset(0);
  for (let t = 0; t <= 4000; t += 200) c.onTalkingSample({ wallMs: t, talking: true, validOk: false });
  assert.strictEqual(c.onAudioProgress({ decodedPtsSec: 6, silenceIntervals: [{ startSec: 0, endSec: 6 }], coverageState: 'live', currentSilent: true }, 6000).length, 0);

  // Markers tests (EDL diagnosis label + CSV cause column)
  assert.strictEqual(secToTimecode(24.8, 30), '00:00:24:24');
  const edl = formatEdl(snap.gaps, { title: 'Test Take', fps: 30 });
  assert(edl.includes('TITLE: Test Take'));
  assert(edl.includes('|C:ResolveColorRed'));
  assert(edl.includes('routing_drop'));
  assert(edl.includes('Dead Air #1') && edl.includes('Dead Air #2'));
  const csv = formatCsv(snap.gaps, { fileName: 'take.mkv', fps: 30 });
  const lines = csv.trim().split('\n');
  assert.strictEqual(lines[0], 'outage_id,start_sec,end_sec,start_tc,end_tc,duration_sec,cause,last_good_start_sec,last_good_end_sec,file');
  assert.strictEqual(lines.length, 3);
  assert(lines[1].includes(',routing_drop,'));

  console.log('2. DeadAirCorrelator & markers unit tests OK.');
}

function testWavPeaks() {
  const wav = makeSyntheticWav({ firstHalfAmp: 0.4, secondHalfAmp: 0, samples: 2400, withListChunk: true });
  const peaks = extractWavPeaks(wav, 16);
  assert.strictEqual(peaks.length, 16);
  const firstHalfAvg = peaks.slice(0, 8).reduce((a, b) => a + b, 0) / 8;
  const secondHalfMax = Math.max(...peaks.slice(8));
  assert(firstHalfAvg > 0.7, `Expected strong first-half peaks, got ${firstHalfAvg}`);
  assert.strictEqual(secondHalfMax, 0, `Expected digital silence (0) in second half, got ${secondHalfMax}`);
  console.log('3. extractWavPeaks unit test OK (including RIFF LIST chunk skip).');
}

async function testLiveGrowingMkv() {
  const adapter = new DemoFaultRecorderAdapter();
  const auditor = new GrowingMkvAuditor();
  let silenceBeforeStop = false;
  let micActive = 0;
  let dropActive = false;

  adapter.on('mic-level', (lvl) => { if (dropActive && lvl.active) micActive++; });
  auditor.on('silence-start', () => { if (adapter.running) silenceBeforeStop = true; });

  const started = new Promise((r) => adapter.once('recording-started', r));
  await adapter.start({ recordingsDir: os.tmpdir(), useSyntheticVoice: true });
  const { filePath } = await started;

  let probe = null;
  for (let i = 0; i < 10; i++) {
    try {
      probe = await auditor.probeStreams(filePath);
      if (probe.audioStreams.length === 2) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  assert(probe && probe.audioStreams.length === 2, 'Expected 2 audio tracks in demo MKV');

  auditor.startFollowing(filePath, 0, { silenceDb: -45, minSilenceSec: 0.6, follow: true });
  await new Promise((r) => setTimeout(r, 2800));
  dropActive = true;
  adapter.setDownstreamDrop(true);
  await new Promise((r) => setTimeout(r, 3600));
  dropActive = false;
  adapter.setDownstreamDrop(false);
  await new Promise((r) => setTimeout(r, 1200));

  // Verify -32 dB BackgroundBed on Track 1 is NOT misclassified as wrong_track voice
  const altResults = await auditor.probeAlternateTracks(filePath, 0, probe.audioStreams, 3.2, 5.2);
  assert.strictEqual(altResults.length, 1);
  assert.strictEqual(altResults[0].streamIndex, 1);
  assert.strictEqual(altResults[0].likelyVoice, false, `BackgroundBed misclassified as voice: ${JSON.stringify(altResults[0])}`);

  const wav = await auditor.extractAuditionWav(filePath, 0, 0.2, 2.0);
  assert(wav.slice(0, 4).toString('ascii') === 'RIFF' && wav.length > 10000);
  const peaks = extractWavPeaks(wav, 32);
  assert.strictEqual(peaks.length, 32);
  assert(Math.max(...peaks) > 0.5, 'Expected audible peaks in audition WAV');

  assert(silenceBeforeStop, 'silence-start did not fire before stop');
  assert(micActive > 5, 'mic meter did not stay active during drop');

  auditor.stop();
  await adapter.stop();
  adapter.cleanupTempFile();
  assert(!fs.existsSync(filePath), 'Expected temp demo MKV to be cleaned up');
  console.log('4. Live growing-MKV integration test OK:', { tracks: probe.audioStreams.length, altBed: altResults[0], micActive, wavBytes: wav.length });
}

async function testWrongTrackDetection() {
  const tmpFile = path.join(os.tmpdir(), `deadair-wrongtrack-${Date.now()}.mkv`);
  const auditor = new GrowingMkvAuditor();
  try {
    await runFfmpeg([
      '-nostdin', '-v', 'error', '-y',
      '-f', 'lavfi', '-i', 'anullsrc=channel_layout=mono:sample_rate=48000',
      '-f', 'lavfi', '-i', 'sine=frequency=340:sample_rate=48000',
      '-filter_complex', '[1:a]volume=6dB[v]',
      '-map', '0:a', '-map', '[v]',
      '-t', '3',
      '-metadata:s:a:0', 'title=EmptyPrimary',
      '-metadata:s:a:1', 'title=MisroutedVoice',
      '-c:a', 'aac', '-b:a', '96k',
      tmpFile,
    ]);
    const probe = await auditor.probeStreams(tmpFile);
    assert.strictEqual(probe.audioStreams.length, 2);
    const alts = await auditor.probeAlternateTracks(tmpFile, 0, probe.audioStreams, 0.5, 2.5);
    assert.strictEqual(alts.length, 1);
    assert.strictEqual(alts[0].streamIndex, 1);
    assert.strictEqual(alts[0].likelyVoice, true, `Expected wrong_track voice on Track 1: ${JSON.stringify(alts[0])}`);
    console.log('5. Wrong-track alternate-stream detection test OK:', alts[0]);
  } finally {
    try { fs.unlinkSync(tmpFile); } catch {}
  }
}

async function testAuditRegressions() {
  // A1: Stop clears healthy_voice immediately and reports idle ("Not recording."), keeping gaps
  let c = new DeadAirCorrelator();
  assert.strictEqual(c.getSnapshot(100).status, 'idle');
  assert(c.getSnapshot(100).statusReason.startsWith('Ready'));
  c.reset(0);
  for (let t = 0; t <= 2000; t += 200) c.onTalkingSample({ wallMs: t, talking: true, validOk: true });
  c.onAudioProgress({
    decodedPtsSec: 2.5,
    silenceIntervals: [],
    lastAudible: { startSec: 0, endSec: 2.5 },
    coverageState: 'live',
    currentSilent: false,
  }, 2500);
  assert.strictEqual(c.getSnapshot(2600).status, 'healthy_voice');
  c.setStopped();
  let snap = c.getSnapshot(2700);
  assert.strictEqual(snap.status, 'idle');
  assert.strictEqual(snap.statusReason, 'Not recording.');

  // A2: Camera stalled for 59 s on silent track -> "unverified" (NEVER "quiet_pause")
  c = new DeadAirCorrelator();
  c.reset(0);
  c.onTalkingSample({ wallMs: 0, talking: false, validOk: true });
  c.onAudioProgress({
    decodedPtsSec: 59.0,
    silenceIntervals: [{ startSec: 0, endSec: 59.0 }],
    coverageState: 'live',
    currentSilent: true,
  }, 59000);
  snap = c.getSnapshot(59000);
  assert.strictEqual(snap.cameraFresh, false);
  assert.strictEqual(snap.status, 'unverified');
  assert(snap.statusReason.includes("Can't verify"));

  // A3: cameraEnabled=false persists across reset(); 12 s silence raises 1 softer audio_only warning
  c = new DeadAirCorrelator();
  c.setCameraEnabled(false);
  c.reset(0);
  assert.strictEqual(c.cameraEnabled, false, 'cameraEnabled=false must persist across reset()');
  assert.strictEqual(c.onAudioProgress({
    decodedPtsSec: 6.0,
    silenceIntervals: [{ startSec: 0, endSec: null }],
    coverageState: 'live',
    currentSilent: true,
  }, 6000).length, 0);
  const noCamAlerts = c.onAudioProgress({
    decodedPtsSec: 12.0,
    silenceIntervals: [{ startSec: 0, endSec: null }],
    coverageState: 'live',
    currentSilent: true,
  }, 12000);
  assert.strictEqual(noCamAlerts.length, 1);
  assert.strictEqual(noCamAlerts[0].mode, 'audio_only');
  assert.strictEqual(c.onAudioProgress({
    decodedPtsSec: 16.0,
    silenceIntervals: [{ startSec: 0, endSec: null }],
    coverageState: 'live',
    currentSilent: true,
  }, 16000).length, 0, 'continuous audio_only silence must not re-alert');
  snap = c.getSnapshot(16100);
  assert.strictEqual(snap.status, 'dead_air');
  assert.strictEqual(snap.activeGapMode, 'audio_only');
  assert(snap.statusReason.includes('No-camera mode'));

  // A4: Track switch clears old speech/silence history so 0.7 s pause raises 0 false alarms
  c = new DeadAirCorrelator();
  c.reset(0);
  for (let t = 0; t <= 27000; t += 500) c.onTalkingSample({ wallMs: t, talking: true, validOk: true });
  c.onAudioProgress({
    decodedPtsSec: 27.5,
    silenceIntervals: [{ startSec: 0.5, endSec: null }],
    lastAudible: { startSec: 0, endSec: 0.5 },
    coverageState: 'live',
    currentSilent: true,
  }, 27500);
  const preCount = c.getSnapshot(27600).gaps.length;
  assert.strictEqual(preCount, 1);
  c.onTrackSwitched(28000);
  c.onTalkingSample({ wallMs: 28200, talking: true, validOk: true });
  const postAlerts = c.onAudioProgress({
    decodedPtsSec: 29.0,
    silenceIntervals: [{ startSec: 28.0, endSec: 28.7 }],
    lastAudible: { startSec: 28.7, endSec: 29.0 },
    coverageState: 'live',
    currentSilent: false,
  }, 29000);
  assert.strictEqual(postAlerts.length, 0);
  assert.strictEqual(c.getSnapshot(29100).gaps.length, preCount, 'track switch must not spawn false outage');

  // A5 & A6: Track all temp demo files & preserve keepFile set BEFORE start()
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'deadair-tmp-'));
  try {
    const adapter = new DemoFaultRecorderAdapter();
    adapter.setKeepFile(false);
    await adapter.start({ recordingsDir: tmpDir, useSyntheticVoice: true });
    const f1 = adapter.filePath;
    await new Promise((r) => setTimeout(r, 100));
    await adapter.stop();
    await adapter.start({ recordingsDir: tmpDir, useSyntheticVoice: true });
    const f2 = adapter.filePath;
    await new Promise((r) => setTimeout(r, 100));
    await adapter.stop();
    assert(!fs.existsSync(f1), 'A5: first unkept temp file should be cleaned before second start');
    adapter.cleanupTempFile();
    assert(!fs.existsSync(f2), 'A5: second unkept temp file should be cleaned on cleanupTempFile()');

    // A6: keepFile=true set BEFORE start() must survive start() and cleanupTempFile()
    adapter.setKeepFile(true);
    await adapter.start({ recordingsDir: tmpDir, useSyntheticVoice: true });
    const fKeep = adapter.filePath;
    assert.strictEqual(adapter.keepFile, true, 'A6: keepFile must not be reset by start()');
    await new Promise((r) => setTimeout(r, 100));
    await adapter.stop();
    adapter.cleanupTempFile();
    assert(fs.existsSync(fKeep), 'A6: kept demo file must survive cleanupTempFile()');
    try { fs.unlinkSync(fKeep); } catch {}
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }

  // A7: 3-hour session stays bounded and fast
  c = new DeadAirCorrelator();
  c.reset(0);
  const tStart = Date.now();
  const sils = [];
  for (let sec = 0; sec < 10800; sec += 6) {
    c.onTalkingSample({ wallMs: sec * 1000, talking: true, validOk: true });
    c.onTalkingSample({ wallMs: (sec + 1.2) * 1000, talking: false, validOk: true });
    sils.push({ startSec: sec + 2, endSec: sec + 3 });
    c.onAudioProgress({
      decodedPtsSec: sec + 5,
      silenceIntervals: sils,
      lastAudible: { startSec: sec, endSec: sec + 2 },
      coverageState: 'live',
      currentSilent: false,
    }, (sec + 5) * 1000);
  }
  const elapsedMs = Date.now() - tStart;
  assert(c.speechRuns.length < 200, `A7: speechRuns unbounded: ${c.speechRuns.length}`);
  assert(c.silenceIntervals.length < 200, `A7: silenceIntervals unbounded: ${c.silenceIntervals.length}`);
  assert(elapsedMs < 250, `A7: 3-hour simulation too slow: ${elapsedMs} ms`);

  // A8: 10 s of audible sound with talking=false must keep preflightPassed=false
  c = new DeadAirCorrelator();
  c.reset(0);
  for (let t = 0; t <= 10000; t += 500) c.onTalkingSample({ wallMs: t, talking: false, validOk: true });
  c.onAudioProgress({
    decodedPtsSec: 10,
    silenceIntervals: [],
    lastAudible: { startSec: 0, endSec: 10 },
    coverageState: 'live',
    currentSilent: false,
  }, 10000);
  assert.strictEqual(c.getSnapshot(10100).preflightPassed, false, 'A8: fan/music must not pass preflight');
  for (let t = 10200; t <= 11200; t += 200) c.onTalkingSample({ wallMs: t, talking: true, validOk: true });
  c.onAudioProgress({
    decodedPtsSec: 11.8,
    silenceIntervals: [],
    lastAudible: { startSec: 0, endSec: 11.8 },
    coverageState: 'live',
    currentSilent: false,
  }, 11800);
  assert.strictEqual(c.getSnapshot(11900).preflightPassed, true, 'A8: speech+audio must pass preflight');
  assert.strictEqual(c.getSnapshot(11900).preflightMode, 'voice_verified');

  console.log(`6. Audit regression tests (A1-A8) OK (3h sim: ${elapsedMs} ms, runs=${c.speechRuns.length}, sils=${c.silenceIntervals.length}).`);
}

// Backend tests run in their own process, alongside the tests below.
function startIpcTests() {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(__dirname, 'ipc-test.js')], { stdio: 'inherit' });
    child.on('error', () => resolve(1));
    child.on('close', (code) => resolve(code));
  });
}

(async () => {
  const ipcTests = startIpcTests();
  testSpeechGuard();
  testCorrelatorAndMarkers();
  testWavPeaks();
  await testLiveGrowingMkv();
  await testWrongTrackDetection();
  await testAuditRegressions();
  assert.strictEqual(await ipcTests, 0, 'backend tests failed (see 7.x above)');
  console.log('ALL TESTS PASSED');
})().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});

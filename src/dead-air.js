'use strict';
// Dead Air — minimal studio tally light & recorded-voice witness sidecar.
// Default view shows only the tally light, primary actions, and a quiet 3-part proof strip.
// Timeline, track picker, edit marker export, and recorder adapters live inside Details.
const { SmartSpectraSDK, ValidationCode, faceMetrics } = require('@smartspectra/node-sdk/renderer');
const { decodeMetrics } = require('@smartspectra/node-sdk/messages');
const { LandmarkSpeechGuard } = require('../dead-air/speech-guard');

const API_KEY = __SS_KEY__;
const api = window.deadAir;
const $ = (id) => document.getElementById(id);
const log = (tag, obj) => console.log(`[${tag}] ` + JSON.stringify({ t: Math.round(performance.now()), ...obj }));

function fmtSec(s) {
  const n = Math.max(0, Number(s) || 0);
  const m = Math.floor(n / 60);
  const rem = n - m * 60;
  return `${String(m).padStart(2, '0')}:${rem.toFixed(1).padStart(4, '0')}`;
}

function fmtWholeSec(s) {
  const n = Math.max(0, Math.floor(Number(s) || 0));
  const m = Math.floor(n / 60);
  const rem = n % 60;
  return `${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
}

function baseName(p) {
  if (!p) return 'None';
  const parts = String(p).split(/[\\/]/);
  return parts[parts.length - 1] || p;
}

function injectStyles() {
  const s = document.createElement('style');
  s.textContent = `
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      overflow-y: auto;
      font-family: system-ui, -apple-system, 'Segoe UI', sans-serif;
      background: #0c0d10;
      color: #eceae4;
      -webkit-font-smoothing: antialiased;
    }
    #hud { display: none; }
    #stage {
      max-width: 820px;
      margin: 0 auto;
      padding: 26px 24px 56px;
      text-align: left;
    }
    .hidden { display: none !important; }

    /* ---- Mini Tally Mode (Always-on-Top floating bar) ---- */
    body.da-mini {
      overflow: hidden;
      min-height: 0;
      height: 100vh;
      background: #101217;
    }
    body.da-mini #stage {
      max-width: none;
      margin: 0;
      padding: 0;
      height: 100vh;
    }
    body.da-mini #da-full-ui { display: none; }
    body.da-mini #da-mini-ui { display: flex; }

    #da-mini-ui {
      display: none;
      height: 100vh;
      padding: 12px 14px;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      border: 1px solid #2b2f3a;
      background: #12141a;
      -webkit-app-region: drag;
    }
    #da-mini-ui.healthy_voice { background: #102016; border-color: #367d4e; }
    #da-mini-ui.dead_air { background: #2c1013; border-color: #dc4c57; }
    #da-mini-ui.unverified { background: #1f1a10; border-color: #8f7031; }
    #da-mini-ui button { -webkit-app-region: no-drag; }
    .mini-left { display: flex; align-items: center; gap: 11px; min-width: 0; }
    .mini-text { display: flex; flex-direction: column; min-width: 0; }
    .mini-title { font-size: 16px; font-weight: 700; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .mini-sub { font-size: 12px; color: #a7adb8; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .mini-actions { display: flex; align-items: center; gap: 6px; flex-shrink: 0; }

    /* ---- Header ---- */
    .da-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      margin-bottom: 22px;
    }
    .da-brand-row { display: flex; align-items: center; gap: 10px; min-width: 0; }
    .da-brand-row h1 { margin: 0; font-size: 20px; font-weight: 700; letter-spacing: -0.2px; }
    .da-source-pill {
      font-size: 12px;
      padding: 3px 10px;
      border-radius: 99px;
      background: #181b22;
      border: 1px solid #2b303c;
      color: #a9afb9;
      white-space: nowrap;
    }
    .da-head-actions { display: flex; align-items: center; gap: 8px; }

    /* ---- Buttons ---- */
    .da-btn {
      margin: 0;
      padding: 9px 15px;
      font-size: 13px;
      font-weight: 600;
      border-radius: 8px;
      border: 1px solid #353a47;
      background: #191c24;
      color: #eceae4;
      cursor: pointer;
      transition: background 0.12s, border-color 0.12s;
      white-space: nowrap;
    }
    .da-btn:hover:not(:disabled) { background: #242833; }
    .da-btn:disabled { opacity: 0.4; cursor: not-allowed; }
    .da-btn.primary { background: #eceae4; color: #0c0d10; border-color: #eceae4; }
    .da-btn.primary:hover:not(:disabled) { background: #ffffff; }
    .da-btn.quiet { background: transparent; border-color: #292d38; color: #b5bac4; padding: 7px 12px; font-size: 12px; }
    .da-btn.quiet:hover:not(:disabled) { background: #171a22; color: #eceae4; }
    .da-btn.quiet.active { background: #232732; color: #fff; border-color: #495062; }
    .da-btn.danger { background: #2a1316; border-color: #823138; color: #ff9da5; }
    .da-btn.danger.active { background: #cf3d49; border-color: #ff7a84; color: #fff; }
    .da-btn.warn { background: #241d11; border-color: #87692e; color: #f4d38a; }
    .da-btn.warn.active { background: #b88a28; border-color: #f4d38a; color: #0c0d10; }
    .da-btn.sm { padding: 6px 11px; font-size: 12px; border-radius: 6px; }

    /* ---- Tally Dot ---- */
    .tally-dot {
      width: 14px;
      height: 14px;
      border-radius: 50%;
      flex-shrink: 0;
      background: #676d7a;
      box-shadow: 0 0 0 4px rgba(103, 109, 122, 0.16);
    }
    .tally-dot.lg { width: 18px; height: 18px; }
    .tally-dot.healthy_voice { background: #4ad47a; box-shadow: 0 0 18px rgba(74, 212, 122, 0.45), 0 0 0 5px rgba(74, 212, 122, 0.16); }
    .tally-dot.quiet_pause { background: #9aa2b1; box-shadow: 0 0 0 5px rgba(154, 162, 177, 0.12); }
    .tally-dot.unverified { background: #eab955; box-shadow: 0 0 14px rgba(234, 185, 85, 0.35), 0 0 0 5px rgba(234, 185, 85, 0.15); }
    .tally-dot.dead_air {
      background: #ff5463;
      box-shadow: 0 0 22px rgba(255, 84, 99, 0.65), 0 0 0 6px rgba(255, 84, 99, 0.22);
      animation: da-pulse 1.1s ease-in-out infinite;
    }
    @keyframes da-pulse {
      0%, 100% { transform: scale(1); opacity: 1; }
      50% { transform: scale(1.12); opacity: 0.85; }
    }
    @keyframes da-flash-ring {
      0%, 100% { box-shadow: 0 0 0 0 rgba(255, 84, 99, 0); }
      25%, 75% { box-shadow: 0 0 0 4px rgba(255, 108, 120, 0.85), 0 0 28px rgba(255, 84, 99, 0.45); }
    }
    .da-flash { animation: da-flash-ring 0.8s ease-in-out 3; }
    .da-diag-pill {
      display: inline-block;
      font-size: 11.5px;
      font-weight: 700;
      padding: 3px 9px;
      border-radius: 99px;
      background: #47161d;
      border: 1px solid #d64550;
      color: #ffb0b7;
      margin-bottom: 10px;
    }
    .da-diag-pill.wrong_track { background: #3b2a10; border-color: #d9a036; color: #f7d98b; }
    .da-cliff-wrap {
      margin-top: 14px;
      padding: 10px 12px;
      background: rgba(8, 10, 14, 0.55);
      border: 1px solid rgba(255, 255, 255, 0.08);
      border-radius: 8px;
    }
    #da-cliff {
      width: 100%;
      height: 42px;
      display: block;
    }
    .da-cliff-cap {
      font-size: 11px;
      color: #9ba1ae;
      margin-top: 5px;
      display: flex;
      justify-content: space-between;
    }

    /* ---- Hero Status Card ---- */
    .da-hero {
      border-radius: 14px;
      padding: 28px 26px 24px;
      border: 1px solid #282c36;
      background: #12141a;
      margin-bottom: 16px;
      transition: background 0.18s, border-color 0.18s;
    }
    .da-hero.idle { background: #12141a; border-color: #282c36; }
    .da-hero.healthy_voice { background: #0f1f15; border-color: #317147; }
    .da-hero.quiet_pause { background: #13151b; border-color: #2f3440; }
    .da-hero.unverified { background: #1d1810; border-color: #7c612b; }
    .da-hero.dead_air { background: #2b1013; border-color: #d64550; }
    .da-hero.dead_air.audio_only { background: #261b0f; border-color: #cf8a2e; }
    .da-hero-head { display: flex; align-items: center; gap: 15px; margin-bottom: 10px; }
    .da-hero-title { font-size: 30px; font-weight: 800; letter-spacing: -0.4px; line-height: 1.1; }
    .da-hero.idle .da-hero-title { color: #e2e5ec; }
    .da-hero.healthy_voice .da-hero-title { color: #7ce69e; }
    .da-hero.quiet_pause .da-hero-title { color: #e2e5ec; }
    .da-hero.unverified .da-hero-title { color: #f2c86e; }
    .da-hero.dead_air .da-hero-title { color: #ff707c; }
    .da-hero.dead_air.audio_only .da-hero-title { color: #f5b962; }
    .da-hero-reason { font-size: 15px; color: #c4c9d3; line-height: 1.45; margin-bottom: 22px; }
    .da-hero-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
    .da-audio { width: 100%; height: 34px; margin-top: 14px; }

    /* ---- Replay Banner ---- */
    .da-replay-banner {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      background: #172033;
      border: 1px solid #35528a;
      color: #c7dcff;
      padding: 9px 14px;
      border-radius: 9px;
      font-size: 12.5px;
      font-weight: 600;
      margin-bottom: 12px;
    }
    .da-replay-phase { font-weight: 500; color: #a7c3f0; }

    /* ---- Errors / Notice ---- */
    .da-err {
      background: #2b1216;
      border: 1px solid #8a343d;
      color: #ffb8be;
      padding: 10px 14px;
      border-radius: 8px;
      font-size: 13px;
      margin-bottom: 14px;
    }

    /* ---- Two Large Live Comparison Lanes + Compact Mic Strip ---- */
    .da-lanes {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 12px;
      margin-bottom: 10px;
    }
    @media (max-width: 680px) { .da-lanes { grid-template-columns: 1fr; } }
    .da-lane {
      background: #12141a;
      border: 1px solid #262a35;
      border-radius: 12px;
      padding: 14px 16px;
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      gap: 10px;
      min-height: 118px;
      transition: border-color 0.16s, background 0.16s, box-shadow 0.16s;
    }
    .da-lane.ok { border-color: #2f6d45; background: #101b14; }
    .da-lane.talk { border-color: #8a692b; background: #1b1710; }
    .da-lane.disagree {
      border-color: #e04855;
      background: #241013;
      box-shadow: 0 0 0 1px rgba(224, 72, 85, 0.35), 0 0 18px rgba(224, 72, 85, 0.18);
    }
    .da-lane-state {
      font-size: 24px;
      font-weight: 800;
      letter-spacing: -0.3px;
      line-height: 1.1;
      color: #b5bac6;
    }
    .da-lane-state.ok { color: #7ce69e; }
    .da-lane-state.talk { color: #f5c362; }
    .da-lane-state.bad { color: #ff707c; }
    .da-lane-state.warn { color: #f2c86e; }
    .da-mic-strip {
      background: #12141a;
      border: 1px solid #242833;
      border-radius: 10px;
      padding: 10px 14px;
      margin-bottom: 18px;
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 12px;
    }
    .da-mic-strip .da-meter-track { flex: 1 1 160px; min-width: 120px; }
    .da-tile-top { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
    .da-tile-label { font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.9px; color: #959ba8; }
    .da-badge {
      font-size: 11px;
      font-weight: 700;
      padding: 2px 8px;
      border-radius: 99px;
      background: #1f232c;
      color: #b4bac6;
    }
    .da-badge.ok { background: #183622; color: #7ae096; }
    .da-badge.talk { background: #382a11; color: #f4be59; }
    .da-badge.bad { background: #3a151a; color: #ff7e88; }
    .da-cam-row { display: flex; align-items: center; gap: 12px; }
    .da-cam-thumb {
      width: 96px;
      height: 60px;
      border-radius: 6px;
      background: #07080a;
      border: 1px solid #262a35;
      overflow: hidden;
      flex-shrink: 0;
      display: flex;
      align-items: center;
      justify-content: center;
      font-size: 10px;
      color: #6f7582;
    }
    #da-cam-video { width: 100%; height: 100%; object-fit: cover; transform: scaleX(-1); }
    .da-cam-meta { display: flex; flex-direction: column; gap: 5px; align-items: flex-start; min-width: 0; flex: 1; }
    .da-meter-track {
      height: 10px;
      background: #090a0d;
      border: 1px solid #282d38;
      border-radius: 99px;
      overflow: hidden;
    }
    .da-meter-fill {
      height: 100%;
      width: 0%;
      background: linear-gradient(90deg, #3ea862 0%, #7ae096 80%, #f0c36d 100%);
      transition: width 0.05s linear;
    }
    .da-file-time { font-size: 18px; font-weight: 700; font-variant-numeric: tabular-nums; color: #e2e5ec; }
    .da-subtle { font-size: 12px; color: #8c929f; line-height: 1.4; }
    .da-link-btn {
      background: none;
      border: none;
      padding: 0;
      color: #9ea5b3;
      font-size: 12px;
      text-decoration: underline;
      text-underline-offset: 2px;
      cursor: pointer;
    }
    .da-link-btn:hover { color: #eceae4; }

    /* ---- Details Drawer (collapsed by default) ---- */
    #da-details {
      background: #12141a;
      border: 1px solid #262a35;
      border-radius: 12px;
      padding: 16px;
    }
    .da-subtabs {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      border-bottom: 1px solid #222630;
      padding-bottom: 12px;
      margin-bottom: 14px;
    }
    .da-subtabs button {
      margin: 0;
      padding: 6px 12px;
      font-size: 12px;
      font-weight: 600;
      border-radius: 6px;
      border: 1px solid transparent;
      background: transparent;
      color: #9da3b0;
      cursor: pointer;
    }
    .da-subtabs button:hover { color: #eceae4; background: #1a1d25; }
    .da-subtabs button.active { background: #222631; color: #eceae4; border-color: #363c4b; }
    .da-row { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
    .da-select, .da-input {
      background: #0b0c10;
      color: #eceae4;
      border: 1px solid #323744;
      border-radius: 6px;
      padding: 7px 10px;
      font: 12px system-ui, sans-serif;
    }
    .da-mono { font: 12px/1.45 ui-monospace, SFMono-Regular, Menlo, monospace; color: #b7bdc8; }
    #da-timeline {
      width: 100%;
      height: 118px;
      display: block;
      background: #090a0d;
      border: 1px solid #232732;
      border-radius: 6px;
      margin-bottom: 12px;
    }
    .da-gaps { display: flex; flex-direction: column; gap: 8px; margin-top: 10px; }
    .da-gap-item {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 10px 12px;
      background: #1d1114;
      border: 1px solid #59262c;
      border-radius: 8px;
      font-size: 13px;
    }
    .da-log {
      background: #090a0d;
      border: 1px solid #232732;
      border-radius: 6px;
      padding: 8px 10px;
      font: 11px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace;
      color: #9fa6b2;
      max-height: 100px;
      overflow-y: auto;
      white-space: pre-wrap;
      margin-top: 10px;
    }
    label.da-check {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      font-size: 12px;
      color: #b4bac6;
      cursor: pointer;
    }
    .da-divider { height: 1px; background: #222630; margin: 14px 0; }
    .da-privacy {
      margin-top: 14px;
      font-size: 11.5px;
      color: #777d8a;
      text-align: center;
    }
  `;
  document.head.appendChild(s);
}

const S = {
  state: null,
  detailsOpen: false,
  subtab: 'timeline',
  miniMode: false,
  sdk: null,
  speechGuard: new LandmarkSpeechGuard(),
  landmarkGuardEnabled: true,
  visualFlashEnabled: true,
  desktopNotifyEnabled: true,
  lastGuardLogMs: 0,
  lastCliff: null,
  auditionCliff: null,
  flashTimer: null,
  camOn: false,
  camManualOff: false,
  validOk: false,
  talking: false,
  rawTalking: false,
  beepEnabled: true,
  audioUrl: null,
  audioCtx: null,
  downstreamFault: false,
  upstreamMute: false,
  keepFile: false,
  lastGapSig: '',
  notice: '',
};

const STATUS_COPY = {
  idle: 'Ready',
  healthy_voice: 'Voice on disk',
  quiet_pause: 'Standing by',
  unverified: 'Checking…',
  dead_air: 'DEAD AIR',
};

function playAlertChime() {
  if (!S.beepEnabled) return;
  try {
    if (!S.audioCtx) S.audioCtx = new AudioContext();
    const t0 = S.audioCtx.currentTime;
    const o = S.audioCtx.createOscillator();
    const g = S.audioCtx.createGain();
    o.type = 'triangle';
    o.frequency.setValueAtTime(620, t0);
    o.frequency.setValueAtTime(440, t0 + 0.09);
    g.gain.setValueAtTime(0.08, t0);
    g.gain.exponentialRampToValueAtTime(0.001, t0 + 0.25);
    o.connect(g);
    g.connect(S.audioCtx.destination);
    o.start(t0);
    o.stop(t0 + 0.26);
  } catch {}
}

function showError(msg) {
  const el = $('da-err');
  if (!el) return;
  if (!msg) {
    el.classList.add('hidden');
    el.textContent = '';
  } else {
    el.classList.remove('hidden');
    el.textContent = msg;
  }
}

function buildUI() {
  const stage = $('stage');
  stage.innerHTML = `
    <!-- Always-on-Top Mini Tally View -->
    <div id="da-mini-ui" class="idle">
      <div class="mini-left">
        <span id="mini-dot" class="tally-dot"></span>
        <div class="mini-text">
          <div id="mini-title" class="mini-title">Ready</div>
          <div id="mini-sub" class="mini-sub">No recording attached</div>
        </div>
      </div>
      <div class="mini-actions">
        <button id="btn-mini-last" class="da-btn sm" disabled>▶ Last line</button>
        <button id="btn-mini-expand" class="da-btn sm quiet">Expand</button>
      </div>
    </div>

    <!-- Main Minimal Studio Tally View -->
    <div id="da-full-ui">
      <div class="da-header">
        <div class="da-brand-row">
          <h1>Dead Air</h1>
          <span id="source-pill" class="da-source-pill">No source</span>
          <span id="preflight-pill" class="da-badge ok hidden">Voice verified ✓</span>
        </div>
        <div class="da-head-actions">
          <button id="btn-mini-enter" class="da-btn quiet" title="Shrink to always-on-top corner tally">Mini Tally</button>
          <button id="btn-details-toggle" class="da-btn quiet">Details</button>
        </div>
      </div>

      <div id="da-replay-banner" class="da-replay-banner hidden">
        <span>REPLAY SAMPLE · synthetic voice + scripted camera (no API key needed)</span>
        <span id="da-replay-phase" class="da-replay-phase"></span>
      </div>

      <div id="da-err" class="da-err hidden"></div>

      <!-- Hero Status Light -->
      <div id="da-hero" class="da-hero idle">
        <div class="da-hero-head">
          <span id="hero-dot" class="tally-dot lg"></span>
          <div id="hero-title" class="da-hero-title">Ready</div>
        </div>
        <div id="hero-diag-pill" class="da-diag-pill hidden"></div>
        <div id="hero-reason" class="da-hero-reason">Ready — start a live test, replay sample, or attach a recorder.</div>

        <!-- Idle Actions -->
        <div id="actions-idle" class="da-hero-actions">
          <button id="btn-demo-start" class="da-btn primary">Enable camera &amp; start live test</button>
          <button id="btn-replay-start" class="da-btn">Replay sample (no camera/key)</button>
          <button id="btn-open-sources" class="da-btn">Watch folder / OBS</button>
          <button id="btn-audition-idle" class="da-btn hidden">▶ Hear last good line</button>
        </div>

        <!-- Active Actions -->
        <div id="actions-active" class="da-hero-actions hidden">
          <button id="btn-audition-last" class="da-btn primary" disabled>▶ Hear last good line</button>
          <button id="btn-switch-suggested" class="da-btn warn hidden">Switch track</button>
          <button id="btn-fault-drop" class="da-btn danger hidden">Simulate voice drop</button>
          <button id="btn-stop" class="da-btn">Stop</button>
        </div>

        <div id="da-cliff-wrap" class="da-cliff-wrap hidden">
          <canvas id="da-cliff"></canvas>
          <div class="da-cliff-cap">
            <span id="da-cliff-label">Last good line → silence drop</span>
            <span id="da-cliff-range"></span>
          </div>
        </div>

        <audio id="da-audio" class="da-audio hidden" controls></audio>
      </div>

      <!-- Two Large Side-by-Side Live Lanes -->
      <div class="da-lanes">
        <div id="lane-cam" class="da-lane">
          <div class="da-tile-top">
            <span class="da-tile-label">Presage sees you</span>
            <span id="cam-talk-badge" class="da-badge">off</span>
          </div>
          <div class="da-cam-row">
            <div class="da-cam-thumb">
              <video id="da-cam-video" autoplay playsinline muted class="hidden"></video>
              <span id="da-cam-placeholder">off</span>
            </div>
            <div class="da-cam-meta">
              <div id="lane-cam-state" class="da-lane-state">CAMERA OFF</div>
              <div class="da-row" style="gap:6px">
                <button id="btn-cam-start" class="da-btn sm">Enable camera</button>
                <button id="btn-cam-stop" class="da-btn sm hidden">Stop camera</button>
                <button id="btn-nocam-toggle" class="da-link-btn">Use without camera</button>
              </div>
            </div>
          </div>
          <div id="lane-cam-sub" class="da-subtle">Camera starts only on click</div>
        </div>

        <div id="lane-disk" class="da-lane">
          <div class="da-tile-top">
            <span class="da-tile-label">Sound in the saved file</span>
            <span id="disk-badge" class="da-badge">idle</span>
          </div>
          <div style="display:flex; align-items:baseline; justify-content:space-between; gap:10px">
            <div id="lane-disk-state" class="da-lane-state">IDLE</div>
            <div id="disk-time" class="da-file-time">00:00</div>
          </div>
          <div id="disk-sub" class="da-subtle">Waiting for recording</div>
        </div>
      </div>

      <!-- Compact Mic Input Strip -->
      <div class="da-mic-strip">
        <span class="da-tile-label">Mic Input</span>
        <span id="mic-badge" class="da-badge">idle</span>
        <div id="mic-meter-wrap" class="da-meter-track">
          <div id="mic-fill" class="da-meter-fill"></div>
        </div>
        <span id="mic-sub" class="da-subtle">Mic meter active during live test.</span>
      </div>

      <!-- Collapsible Details Drawer (hidden by default) -->
      <div id="da-details" class="hidden">
        <div class="da-subtabs">
          <button id="subtab-timeline" class="active">Timeline &amp; Audio</button>
          <button id="subtab-outages">Outages &amp; Markers (<span id="outage-tab-count">0</span>)</button>
          <button id="subtab-sources">Sources &amp; Open Adapters</button>
        </div>

        <!-- Sub-tab 1: Timeline & Audio -->
        <div id="subpanel-timeline">
          <canvas id="da-timeline"></canvas>
          <div class="da-subtle" style="margin-bottom:12px">Amber = camera talking · Green = audio on disk · Dark = silent on disk · Red = dead air caught</div>
          <div class="da-row" style="justify-content:space-between">
            <div class="da-row">
              <label class="da-subtle" for="disk-track">Audio track:</label>
              <select id="disk-track" class="da-select">
                <option value="0">Track 1 (default)</option>
              </select>
              <button id="btn-fault-mute" class="da-btn sm warn" disabled>Hardware mic mute</button>
            </div>
            <div class="da-row">
              <label class="da-check"><input id="cb-beep" type="checkbox" checked> Alert chime</label>
              <label class="da-check"><input id="cb-flash" type="checkbox" checked> Visual flash</label>
              <label class="da-check"><input id="cb-notify" type="checkbox" checked> Desktop alerts</label>
              <label class="da-check"><input id="cb-guard" type="checkbox" checked> Landmark guard</label>
              <label class="da-check"><input id="cb-keep" type="checkbox"> Keep demo file</label>
            </div>
          </div>
          <div id="guard-status" class="da-subtle" style="margin-top:8px">Landmark guard: waiting for camera landmarks</div>
          <div id="detail-file-path" class="da-mono" style="margin-top:6px; color:#868c99">File: None</div>
        </div>

        <!-- Sub-tab 2: Outages & Markers -->
        <div id="subpanel-outages" class="hidden">
          <div class="da-row" style="justify-content:space-between">
            <span class="da-subtle">Continuous outages are merged into one entry with one chime.</span>
            <div class="da-row">
              <button id="btn-export-edl" class="da-btn sm" disabled>Export Resolve / Premiere (.edl)</button>
              <button id="btn-export-csv" class="da-btn sm" disabled>Export CSV</button>
            </div>
          </div>
          <div id="export-status" class="da-subtle hidden" style="margin-top:8px; color:#7ae096"></div>
          <div id="da-gaps" class="da-gaps">
            <div class="da-subtle">No dead air outages caught yet.</div>
          </div>
        </div>

        <!-- Sub-tab 3: Sources & Open Adapters -->
        <div id="subpanel-sources">
          <div class="da-row" style="margin-bottom:8px">
            <button id="btn-pick-folder" class="da-btn primary sm">Watch Recording Folder…</button>
            <button id="btn-pick-file" class="da-btn sm">Open Existing .mkv / .webm…</button>
            <button id="btn-folder-stop" class="da-btn sm">Stop Watching</button>
          </div>
          <div id="folder-status" class="da-subtle">Works alongside OBS Studio, FFmpeg, or any recorder writing growing Matroska/WebM files.</div>

          <div class="da-divider"></div>

          <div class="da-row" style="margin-bottom:8px">
            <input id="obs-url" class="da-input" style="width:205px" value="ws://127.0.0.1:4455" placeholder="ws://127.0.0.1:4455">
            <input id="obs-pass" class="da-input" type="password" style="width:165px" placeholder="Password (optional)">
            <button id="btn-obs-connect" class="da-btn sm primary">Connect OBS</button>
            <button id="btn-obs-disconnect" class="da-btn sm">Disconnect</button>
          </div>
          <div class="da-subtle">Open integration via <code>RecorderAdapter</code> in <code>app/dead-air/adapters.js</code> (obs-websocket 5.x, zero extra deps).</div>
          <div id="obs-log" class="da-log">Not connected.</div>
        </div>
      </div>

      <div class="da-privacy">Video stays on this device · telemetry off · SDK contacts Presage to authenticate · temp demo files delete on exit</div>
    </div>
  `;

  // Details drawer & sub-tabs
  const setDetails = (open, tab) => {
    S.detailsOpen = open;
    $('da-details').classList.toggle('hidden', !open);
    $('btn-details-toggle').classList.toggle('active', open);
    if (tab) switchSubtab(tab);
    if (open && S.state) renderTimeline(S.state);
  };
  const switchSubtab = (t) => {
    S.subtab = t;
    for (const k of ['timeline', 'outages', 'sources']) {
      $(`subtab-${k}`).classList.toggle('active', k === t);
      $(`subpanel-${k}`).classList.toggle('hidden', k !== t);
    }
    if (t === 'timeline' && S.state) renderTimeline(S.state);
  };

  $('btn-details-toggle').onclick = () => setDetails(!S.detailsOpen);
  $('btn-open-sources').onclick = () => setDetails(true, 'sources');
  $('subtab-timeline').onclick = () => switchSubtab('timeline');
  $('subtab-outages').onclick = () => switchSubtab('outages');
  $('subtab-sources').onclick = () => switchSubtab('sources');

  // Mini Tally controls
  $('btn-mini-enter').onclick = () => api.setMiniMode(true);
  $('btn-mini-expand').onclick = () => api.setMiniMode(false);
  $('btn-mini-last').onclick = () => auditionLast();

  // Camera consent & manual mode
  $('btn-cam-start').onclick = startCamera;
  $('btn-cam-stop').onclick = stopCamera;
  $('btn-nocam-toggle').onclick = async () => {
    S.camManualOff = !S.camManualOff;
    $('btn-nocam-toggle').textContent = S.camManualOff ? 'Switch back to camera' : 'Use without camera';
    await api.setCameraMode(!S.camManualOff);
  };

  // Checkboxes
  $('cb-beep').onchange = (e) => { S.beepEnabled = !!e.target.checked; };
  $('cb-flash').onchange = (e) => { S.visualFlashEnabled = !!e.target.checked; };
  $('cb-notify').onchange = async (e) => {
    S.desktopNotifyEnabled = !!e.target.checked;
    await api.setPrefs({ desktopNotifyEnabled: S.desktopNotifyEnabled });
  };
  $('cb-guard').onchange = (e) => {
    S.landmarkGuardEnabled = !!e.target.checked;
    updateGuardStatus();
  };
  $('cb-keep').onchange = async (e) => {
    S.keepFile = !!e.target.checked;
    await api.keepFile(S.keepFile);
  };

  $('btn-switch-suggested').onclick = async () => {
    const idx = Number($('btn-switch-suggested').dataset.trackIdx);
    if (Number.isFinite(idx) && idx >= 0) {
      await api.selectTrack(idx);
    }
  };

  // Demo start / replay / stop / faults
  $('btn-demo-start').onclick = async () => {
    showError('');
    try {
      if (!S.camOn && !S.camManualOff) {
        if (!API_KEY) {
          showError('Missing SMARTSPECTRA_API_KEY. Add it to .env and restart (or click Replay sample to test without a key).');
          return;
        }
        await startCamera();
      }
      await api.startDemo({ useSyntheticVoice: false });
      S.downstreamFault = false;
      S.upstreamMute = false;
      updateFaultButtons();
    } catch (e) {
      showError(`Could not start live test: ${e.message || e}`);
    }
  };

  $('btn-replay-start').onclick = async () => {
    showError('');
    try {
      await api.startReplay();
      S.downstreamFault = false;
      S.upstreamMute = false;
      updateFaultButtons();
    } catch (e) {
      showError(`Could not start replay sample: ${e.message || e}`);
    }
  };

  $('btn-audition-idle').onclick = () => auditionLast();

  $('btn-stop').onclick = async () => {
    await api.stop();
    S.downstreamFault = false;
    S.upstreamMute = false;
    updateFaultButtons();
  };

  $('btn-fault-drop').onclick = async () => {
    S.downstreamFault = !S.downstreamFault;
    updateFaultButtons();
    await api.setFault('downstream', S.downstreamFault);
  };

  $('btn-fault-mute').onclick = async () => {
    S.upstreamMute = !S.upstreamMute;
    updateFaultButtons();
    await api.setFault('upstream', S.upstreamMute);
  };

  // Folder watch / existing file
  $('btn-pick-folder').onclick = async () => {
    showError('');
    const res = await api.pickFolder();
    if (res && res.dir) {
      $('folder-status').textContent = `Watching: ${res.dir} — start recording in OBS to auto-attach.`;
    }
  };
  $('btn-pick-file').onclick = async () => {
    showError('');
    const res = await api.pickFile();
    if (res && res.filePath) {
      $('folder-status').textContent = `Inspecting closed file: ${res.filePath}`;
    }
  };
  $('btn-folder-stop').onclick = async () => {
    await api.stop();
    $('folder-status').textContent = 'Stopped watching.';
  };

  // OBS WebSocket
  $('btn-obs-connect').onclick = async () => {
    showError('');
    await api.connectObs($('obs-url').value, $('obs-pass').value);
  };
  $('btn-obs-disconnect').onclick = async () => {
    await api.disconnectObs();
  };

  // Track picker & audition
  $('disk-track').onchange = async (e) => {
    await api.selectTrack(Number(e.target.value));
  };
  $('btn-audition-last').onclick = () => auditionLast();

  // Edit marker exports
  const doExport = async (format) => {
    showError('');
    const stEl = $('export-status');
    try {
      const res = await api.exportMarkers(format);
      if (res && res.ok) {
        stEl.textContent = `Saved ${res.count} outage marker${res.count === 1 ? '' : 's'} to ${baseName(res.savedPath)}`;
        stEl.classList.remove('hidden');
      }
    } catch (e) {
      showError(`Marker export failed: ${e.message || e}`);
    }
  };
  $('btn-export-edl').onclick = () => doExport('edl');
  $('btn-export-csv').onclick = () => doExport('csv');
}

function updateFaultButtons() {
  const drop = $('btn-fault-drop');
  drop.classList.toggle('active', S.downstreamFault);
  drop.textContent = S.downstreamFault ? 'Restore voice track' : 'Simulate voice drop';

  const mute = $('btn-fault-mute');
  mute.classList.toggle('active', S.upstreamMute);
  mute.textContent = S.upstreamMute ? 'Unmute hardware mic' : 'Hardware mic mute';
}

async function auditionLast() {
  const la = S.state && S.state.lastAudible;
  if (!la) return;
  await playSlice(la.startSec, la.endSec);
}

async function playSlice(startSec, endSec) {
  showError('');
  try {
    const { wavBase64, peaks } = await api.audition(startSec, endSec);
    const bin = atob(wavBase64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const blob = new Blob([bytes], { type: 'audio/wav' });
    if (S.audioUrl) URL.revokeObjectURL(S.audioUrl);
    S.audioUrl = URL.createObjectURL(blob);
    const el = $('da-audio');
    el.src = S.audioUrl;
    el.classList.remove('hidden');
    if (Array.isArray(peaks) && peaks.length) {
      S.auditionCliff = { peaks, splitRatio: 1.0, startSec, endSec, label: 'Auditioned from saved file' };
      renderCliffWaveform(S.auditionCliff);
    }
    await el.play().catch(() => {});
  } catch (e) {
    showError(`Could not play audio from file: ${e.message || e}`);
  }
}

function updateGuardStatus() {
  const el = $('guard-status');
  if (!el) return;
  const gs = S.speechGuard.getStats();
  if (!S.camOn) {
    el.textContent = 'Landmark guard: waiting for camera landmarks';
    return;
  }
  if (!S.landmarkGuardEnabled) {
    el.textContent = `Landmark guard: bypassed (raw talking flag · ${gs.suppressedCount} previously filtered)`;
    return;
  }
  const modeLabel = gs.lastMode === 'active' ? 'active' : 'fallback (sparse landmarks)';
  el.textContent = `Landmark guard: ${modeLabel} · filtered ${gs.suppressedCount} non-speech trigger${gs.suppressedCount === 1 ? '' : 's'}`;
}

function triggerVisualFlash() {
  if (!S.visualFlashEnabled) return;
  const hero = $('da-hero');
  const mini = $('da-mini-ui');
  if (S.flashTimer) clearTimeout(S.flashTimer);
  for (const el of [hero, mini]) {
    if (!el) continue;
    el.classList.remove('da-flash');
    void el.offsetWidth;
    el.classList.add('da-flash');
  }
  S.flashTimer = setTimeout(() => {
    if (hero) hero.classList.remove('da-flash');
    if (mini) mini.classList.remove('da-flash');
  }, 2500);
}

function renderCliffWaveform(cliff) {
  const wrap = $('da-cliff-wrap');
  const c = $('da-cliff');
  if (!wrap || !c) return;
  if (!cliff || !Array.isArray(cliff.peaks) || !cliff.peaks.length) {
    wrap.classList.add('hidden');
    return;
  }
  wrap.classList.remove('hidden');
  $('da-cliff-label').textContent = cliff.label || 'Last good line → silence drop';
  $('da-cliff-range').textContent = `${fmtSec(cliff.startSec)} – ${fmtSec(cliff.endSec)}`;

  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const w = c.clientWidth || 720;
  const h = 42;
  if (c.width !== Math.round(w * dpr) || c.height !== Math.round(h * dpr)) {
    c.width = Math.round(w * dpr);
    c.height = Math.round(h * dpr);
  }
  const ctx = c.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);

  const peaks = cliff.peaks;
  const n = peaks.length;
  const split = Math.max(0, Math.min(1, Number(cliff.splitRatio ?? 1)));
  const step = w / n;
  const barW = Math.max(2, step - 2);
  const midY = h / 2;

  for (let i = 0; i < n; i++) {
    const frac = i / n;
    const isDrop = frac >= split;
    const amp = Math.max(0, Math.min(1, Number(peaks[i]) || 0));
    const barH = isDrop && amp < 0.05 ? 2 : Math.max(3, amp * (h - 6));
    ctx.fillStyle = isDrop ? '#e04855' : '#4ad47a';
    ctx.fillRect(i * step + 1, midY - barH / 2, barW, barH);
  }

  if (split > 0.02 && split < 0.98) {
    const sx = split * w;
    ctx.strokeStyle = '#ff7e88';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(sx, 0);
    ctx.lineTo(sx, h);
    ctx.stroke();
  }
}

async function stopCamera() {
  showError('');
  const sdk = S.sdk;
  S.sdk = null;
  if (sdk) {
    try { await sdk.stop(); } catch {}
    try { sdk.destroy(); } catch {}
  }
  const v = $('da-cam-video');
  if (v && v.srcObject) {
    try { v.srcObject.getTracks().forEach((t) => t.stop()); } catch {}
    v.srcObject = null;
  }
  if (v) v.classList.add('hidden');
  $('da-cam-placeholder').classList.remove('hidden');
  const btnStart = $('btn-cam-start');
  btnStart.classList.remove('hidden');
  btnStart.disabled = false;
  btnStart.textContent = 'Enable camera';
  $('btn-cam-stop').classList.add('hidden');
  S.camOn = false;
  S.validOk = false;
  S.talking = false;
  S.rawTalking = false;
  S.speechGuard.reset();
  const b = $('cam-talk-badge');
  b.textContent = S.camManualOff ? 'manual' : 'off';
  b.className = 'da-badge';
  updateGuardStatus();
  await api.setCameraMode(false);
}

async function startCamera() {
  showError('');
  if (!API_KEY) {
    showError('Missing SMARTSPECTRA_API_KEY. Add it to .env and restart (or click Replay sample to test without a key).');
    return false;
  }
  S.speechGuard.reset();
  const btn = $('btn-cam-start');
  btn.disabled = true;
  btn.textContent = 'Starting…';
  try {
    S.sdk = new SmartSpectraSDK({
      apiKey: API_KEY,
      requestedMetrics: [...faceMetrics],
      enableAccumulatedOutput: false,
      enableTelemetry: false,
    });
    S.sdk.on('streamAvailable', (stream) => {
      const v = $('da-cam-video');
      v.srcObject = stream;
      v.play().catch(() => {});
      v.classList.remove('hidden');
      $('da-cam-placeholder').classList.add('hidden');
      btn.classList.add('hidden');
      $('btn-cam-stop').classList.remove('hidden');
      S.camOn = true;
      updateGuardStatus();
      api.setCameraMode(!S.camManualOff);
    });
    S.sdk.on('validationStatus', (code, _ts, hint) => {
      S.validOk = code === ValidationCode.kOk;
      if (!S.validOk) {
        const b = $('cam-talk-badge');
        b.textContent = hint ? 'adjust view' : 'no face';
        b.className = 'da-badge bad';
      }
    });
    S.sdk.on('metrics', (buf) => {
      try {
        const m = decodeMetrics(buf);
        const nowMs = Date.now();
        const lms = (m.face && m.face.landmarks) || [];
        for (const lm of lms) {
          if (lm && lm.value) S.speechGuard.pushLandmarks(lm.value, nowMs);
        }
        const tk = (m.face && m.face.talking) || [];
        if (tk.length) S.rawTalking = !!tk[tk.length - 1].detected;

        const ev = S.speechGuard.evaluate(S.rawTalking, nowMs);
        S.talking = S.landmarkGuardEnabled ? ev.talking : S.rawTalking;
        if (ev.filtered && nowMs - S.lastGuardLogMs >= 1500) {
          S.lastGuardLogMs = nowMs;
          log('SPEECH_GUARD', {
            suppressed: S.speechGuard.suppressedCount,
            reason: ev.reason,
            marSpan: +ev.marSpan.toFixed(4),
            marMean: +ev.marMean.toFixed(4),
            marTravel: +ev.marTravel.toFixed(4),
          });
        }

        if (S.validOk) {
          const b = $('cam-talk-badge');
          if (S.talking) {
            b.textContent = 'Talking';
            b.className = 'da-badge talk';
          } else if (S.landmarkGuardEnabled && ev.filtered) {
            b.textContent = 'Filtered';
            b.className = 'da-badge';
          } else {
            b.textContent = 'Quiet';
            b.className = 'da-badge ok';
          }
        }
        updateGuardStatus();
        api.pushTalking({ talking: S.talking, validOk: S.validOk });
      } catch (e) {
        console.error(e);
      }
    });
    S.sdk.on('error', (_code, msg) => showError(`Camera SDK error: ${msg}`));
    await S.sdk.start();
    return true;
  } catch (e) {
    btn.disabled = false;
    btn.textContent = 'Enable camera';
    $('btn-cam-stop').classList.add('hidden');
    showError(`Camera start failed: ${e.message || e}`);
    return false;
  }
}

function renderTimeline(st) {
  const c = $('da-timeline');
  if (!c || !S.detailsOpen || S.subtab !== 'timeline') return;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const w = c.clientWidth || 740;
  const h = 118;
  if (c.width !== Math.round(w * dpr) || c.height !== Math.round(h * dpr)) {
    c.width = Math.round(w * dpr);
    c.height = Math.round(h * dpr);
  }
  const ctx = c.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);

  const labelW = 104;
  const plotW = w - labelW - 12;
  const winSec = 45;
  const endSec = Math.max(winSec, st.verifiedThroughSec || 0, st.currentMediaSec || 0);
  const startSec = endSec - winSec;
  const xFor = (sec) => labelW + ((Math.max(startSec, Math.min(endSec, sec)) - startSec) / winSec) * plotW;

  const rows = [
    { y: 12, h: 22, label: 'CAMERA' },
    { y: 46, h: 22, label: 'SAVED FILE' },
    { y: 80, h: 22, label: 'OUTAGES' },
  ];

  ctx.font = '11px system-ui, sans-serif';
  ctx.textBaseline = 'middle';
  for (const r of rows) {
    ctx.fillStyle = '#9ca1ad';
    ctx.fillText(r.label, 10, r.y + r.h / 2);
    ctx.fillStyle = '#14171e';
    ctx.fillRect(labelW, r.y, plotW, r.h);
  }

  ctx.fillStyle = '#e6ad49';
  for (const run of st.speechRuns || []) {
    if (run.endSec < startSec) continue;
    ctx.fillRect(xFor(run.startSec), rows[0].y + 2, Math.max(2, xFor(run.endSec) - xFor(run.startSec)), rows[0].h - 4);
  }

  const verEnd = st.verifiedThroughSec || 0;
  if (verEnd > startSec) {
    ctx.fillStyle = '#2d8f52';
    ctx.fillRect(xFor(0), rows[1].y + 2, Math.max(0, xFor(verEnd) - xFor(0)), rows[1].h - 4);
    for (const sil of st.silenceIntervals || []) {
      const sEnd = sil.endSec === null ? verEnd : sil.endSec;
      if (sEnd < startSec) continue;
      const sx0 = xFor(sil.startSec);
      const sw = Math.max(2, xFor(sEnd) - sx0);
      ctx.fillStyle = '#0f1116';
      ctx.fillRect(sx0, rows[1].y + 2, sw, rows[1].h - 4);
      ctx.strokeStyle = '#474c59';
      ctx.strokeRect(sx0, rows[1].y + 2, sw, rows[1].h - 4);
    }
  }

  ctx.fillStyle = '#e04855';
  for (const g of st.gaps || []) {
    if (g.endSec < startSec) continue;
    ctx.fillRect(xFor(g.startSec), rows[2].y + 2, Math.max(4, xFor(g.endSec) - xFor(g.startSec)), rows[2].h - 4);
  }

  if (verEnd > startSec) {
    const px = xFor(verEnd);
    ctx.strokeStyle = '#7ae096';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(px, 6);
    ctx.lineTo(px, h - 14);
    ctx.stroke();
  }

  ctx.fillStyle = '#6f7480';
  ctx.font = '10px ui-monospace, monospace';
  ctx.fillText(fmtSec(startSec), labelW, h - 6);
  ctx.fillText(fmtSec(endSec), w - 54, h - 6);
}

function renderState(st) {
  if (!st) return;
  S.state = st;

  // Mini mode toggle class
  S.miniMode = !!st.miniMode;
  document.body.classList.toggle('da-mini', S.miniMode);

  const status = st.status || 'idle';
  const activeGap = st.activeGap || null;
  const isAudioOnlyGap = status === 'dead_air' && st.activeGapMode === 'audio_only';
  const isCamStalled = status === 'unverified' && st.coverageState === 'live' && st.cameraEnabled && st.cameraFresh === false;
  const replayActive = !!st.replayActive;
  const sourceKind = st.activeSourceKind || 'none';
  const hasFile = !!st.activeFile;
  const hasAuditionFile = !!st.hasAuditionFile;
  const demoRunning = !!(st.demo && st.demo.running) && !replayActive;

  let titleText = STATUS_COPY[status] || 'Checking…';
  if (status === 'idle') {
    titleText = (st.hasEverRecorded || st.coverageState === 'stopped') ? 'Not recording' : 'Ready';
  } else if (status === 'dead_air' && activeGap) {
    titleText = isAudioOnlyGap
      ? `SILENT TRACK · ${fmtWholeSec(activeGap.durationSec || 0)}`
      : `DEAD AIR · ${fmtWholeSec(activeGap.durationSec || 0)}`;
  } else if (isCamStalled) {
    titleText = "Can't verify";
  }

  // Replay banner
  $('da-replay-banner').classList.toggle('hidden', !replayActive);
  if (replayActive) {
    $('da-replay-phase').textContent = st.replayPhase || '';
  }

  // Hero card
  $('da-hero').className = `da-hero ${status}${isAudioOnlyGap ? ' audio_only' : ''}`;
  $('hero-dot').className = `tally-dot lg ${status === 'dead_air' && isAudioOnlyGap ? 'unverified' : status}`;
  $('hero-title').textContent = titleText;
  $('hero-reason').textContent = st.statusReason || '';

  // Diagnosis pill & one-click track switcher (1-based track labels)
  const DIAG_LABELS = {
    routing_drop: 'Routing drop',
    upstream_mute: 'Mic muted',
    wrong_track: 'Wrong track',
    file_silent: 'Track silent',
    audio_only_silence: 'No-camera silence',
  };
  const diag = status === 'dead_air' && activeGap && activeGap.diagnosis ? activeGap.diagnosis : null;
  const diagPill = $('hero-diag-pill');
  const switchBtn = $('btn-switch-suggested');
  if (diag) {
    diagPill.textContent = diag.kind === 'wrong_track' && Number.isFinite(diag.suggestedTrackIdx)
      ? `Wrong track → Track ${diag.suggestedTrackIdx + 1}`
      : (DIAG_LABELS[diag.kind] || diag.headline || 'Outage');
    diagPill.className = `da-diag-pill ${diag.kind}`;
  } else {
    diagPill.classList.add('hidden');
  }
  if (diag && diag.kind === 'wrong_track' && Number.isFinite(diag.suggestedTrackIdx)) {
    switchBtn.textContent = `Switch to Track ${diag.suggestedTrackIdx + 1}`;
    switchBtn.dataset.trackIdx = String(diag.suggestedTrackIdx);
    switchBtn.classList.remove('hidden');
  } else {
    switchBtn.classList.add('hidden');
  }

  // Last-good-line cliff waveform (live outage cliff takes precedence over audition)
  if (status === 'dead_air' && activeGap && activeGap.cliff && activeGap.cliff.peaks && activeGap.cliff.peaks.length) {
    S.lastCliff = { ...activeGap.cliff, label: 'Last good line → silence drop' };
    renderCliffWaveform(S.lastCliff);
  } else if (S.auditionCliff) {
    renderCliffWaveform(S.auditionCliff);
  } else if (!hasFile && !hasAuditionFile) {
    S.auditionCliff = null;
    S.lastCliff = null;
    $('da-cliff-wrap').classList.add('hidden');
  }

  // Preflight badge & desktop notification checkbox sync
  const pfPill = $('preflight-pill');
  pfPill.classList.toggle('hidden', !st.preflightPassed);
  if (st.preflightPassed) {
    pfPill.textContent = st.preflightMode === 'audio_only' ? 'File audio ✓' : 'Voice verified ✓';
  }
  if (typeof st.desktopNotifyEnabled === 'boolean') {
    S.desktopNotifyEnabled = st.desktopNotifyEnabled;
    $('cb-notify').checked = st.desktopNotifyEnabled;
  }

  // Mini tally bar
  $('da-mini-ui').className = status;
  $('mini-dot').className = `tally-dot ${status === 'dead_air' && isAudioOnlyGap ? 'unverified' : status}`;
  $('mini-title').textContent = titleText;
  $('mini-sub').textContent = hasFile
    ? (status === 'dead_air'
      ? (diag ? diag.headline : (isAudioOnlyGap ? 'Track silent (no camera)' : 'Saved voice track silent'))
      : (isCamStalled ? 'No recent camera frames' : `Saved file ${fmtWholeSec(st.verifiedThroughSec || 0)}`))
    : (st.hasEverRecorded ? 'Not recording' : 'No recording attached');
  $('btn-mini-last').disabled = !(hasAuditionFile && st.lastAudible);

  // Source pill & action row switching
  $('source-pill').textContent = hasFile
    ? (replayActive ? 'Replay Sample' : (demoRunning ? 'Live Test' : (st.activeSourceName || 'Active file')))
    : 'No source';
  $('actions-idle').classList.toggle('hidden', hasFile);
  $('actions-active').classList.toggle('hidden', !hasFile);
  $('btn-demo-start').textContent = (!S.camOn && !S.camManualOff)
    ? 'Enable camera & start live test'
    : 'Start live test';
  $('btn-audition-idle').classList.toggle('hidden', !(hasAuditionFile && st.lastAudible && !hasFile));
  $('btn-fault-drop').classList.toggle('hidden', !demoRunning);
  $('btn-fault-mute').disabled = !demoRunning;
  $('btn-audition-last').disabled = !(hasAuditionFile && st.lastAudible);

  // Two large live comparison lanes
  const camBadge = $('cam-talk-badge');
  const camStateEl = $('lane-cam-state');
  const camSubEl = $('lane-cam-sub');
  const laneCam = $('lane-cam');
  const laneDisk = $('lane-disk');
  const diskStateEl = $('lane-disk-state');
  const db = $('disk-badge');
  const ds = $('disk-sub');

  const camTalkingNow = replayActive
    ? !!st.currentlyTalking
    : (S.camOn && st.cameraEnabled && st.cameraFresh !== false && S.validOk && S.talking);
  const isDisagree = hasFile && st.coverageState === 'live' && st.cameraEnabled && (
    (status === 'dead_air' && !isAudioOnlyGap) ||
    (camTalkingNow && st.currentSilent)
  );

  // Left lane: Presage sees you
  if (replayActive) {
    if (st.currentlyTalking) {
      camBadge.textContent = 'Scripted';
      camBadge.className = 'da-badge talk';
      camStateEl.textContent = 'TALKING';
      camStateEl.className = 'da-lane-state talk';
    } else {
      camBadge.textContent = 'Scripted';
      camBadge.className = 'da-badge ok';
      camStateEl.textContent = 'QUIET';
      camStateEl.className = 'da-lane-state ok';
    }
    camSubEl.textContent = 'Scripted camera stream (no webcam used)';
  } else if (!st.cameraEnabled || S.camManualOff) {
    camBadge.textContent = 'manual';
    camBadge.className = 'da-badge';
    camStateEl.textContent = 'CAMERA OFF';
    camStateEl.className = 'da-lane-state';
    camSubEl.textContent = 'No-camera audio-only watchdog';
  } else if (!S.camOn) {
    camBadge.textContent = 'off';
    camBadge.className = 'da-badge';
    camStateEl.textContent = 'CAMERA OFF';
    camStateEl.className = 'da-lane-state';
    camSubEl.textContent = 'Camera starts only on click';
  } else if (isCamStalled) {
    camBadge.textContent = 'stalled';
    camBadge.className = 'da-badge bad';
    camStateEl.textContent = 'STALLED';
    camStateEl.className = 'da-lane-state warn';
    camSubEl.textContent = 'No recent camera frames';
  } else if (!S.validOk) {
    camBadge.textContent = 'no face';
    camBadge.className = 'da-badge bad';
    camStateEl.textContent = 'NO FACE';
    camStateEl.className = 'da-lane-state warn';
    camSubEl.textContent = 'Waiting for a clear view of your face';
  } else if (S.talking) {
    camBadge.textContent = 'Talking';
    camBadge.className = 'da-badge talk';
    camStateEl.textContent = 'TALKING';
    camStateEl.className = 'da-lane-state talk';
    camSubEl.textContent = S.landmarkGuardEnabled ? 'Speech confirmed with lip dynamics' : 'Raw SDK talking flag';
  } else {
    camBadge.textContent = 'Quiet';
    camBadge.className = 'da-badge ok';
    camStateEl.textContent = 'QUIET';
    camStateEl.className = 'da-lane-state ok';
    camSubEl.textContent = 'No speech detected on camera';
  }

  // Right lane: Sound in the saved file
  $('disk-time').textContent = fmtWholeSec(st.verifiedThroughSec || 0);
  if (!hasFile) {
    db.textContent = 'idle';
    db.className = 'da-badge';
    diskStateEl.textContent = st.hasEverRecorded ? 'STOPPED' : 'IDLE';
    diskStateEl.className = 'da-lane-state';
    ds.textContent = st.hasEverRecorded ? 'Not recording' : 'Waiting for recording';
  } else if (st.coverageState === 'live') {
    if (st.currentSilent) {
      db.textContent = isDisagree ? 'MISMATCH' : 'Silent';
      // Red only means trouble: talking while silent, or no camera to tell the difference.
      const isBad = isDisagree || !st.cameraEnabled;
      db.className = isBad ? 'da-badge bad' : 'da-badge';
      diskStateEl.textContent = 'SILENT';
      diskStateEl.className = isBad ? 'da-lane-state bad' : 'da-lane-state';
      ds.textContent = `No audio on Track ${(st.activeStreamIdx || 0) + 1}`;
    } else {
      db.textContent = 'Reaching disk';
      db.className = 'da-badge ok';
      diskStateEl.textContent = 'VOICE ON DISK';
      diskStateEl.className = 'da-lane-state ok';
      ds.textContent = `Track ${(st.activeStreamIdx || 0) + 1} · ${baseName(st.activeFile)}`;
    }
  } else {
    db.textContent = st.coverageState === 'stale' ? 'Stalled' : 'Waiting';
    db.className = 'da-badge talk';
    diskStateEl.textContent = st.coverageState === 'stale' ? 'STALE' : 'WAITING';
    diskStateEl.className = 'da-lane-state warn';
    ds.textContent = st.coverageState === 'stale' ? 'Reader paused — checking' : baseName(st.activeFile);
  }

  // Highlight lane disagreement
  laneCam.className = `da-lane${isDisagree ? ' disagree' : (camTalkingNow ? ' talk' : (S.camOn && S.validOk ? ' ok' : ''))}`;
  laneDisk.className = `da-lane${isDisagree ? ' disagree' : (hasFile && st.coverageState === 'live' && !st.currentSilent ? ' ok' : '')}`;

  // Compact Mic Input strip wording matches source honestly
  const micSub = $('mic-sub');
  const micWrap = $('mic-meter-wrap');
  const micBadge = $('mic-badge');
  if (sourceKind === 'folder' || sourceKind === 'obs') {
    micWrap.classList.add('hidden');
    micBadge.textContent = 'n/a';
    micBadge.className = 'da-badge';
    micSub.textContent = 'External recorder — file audited directly (mic meter not used).';
  } else if (sourceKind === 'demo' || sourceKind === 'replay') {
    micWrap.classList.remove('hidden');
    micSub.textContent = replayActive
      ? 'Synthetic voice meter — stays green during the scripted routing drop.'
      : 'Live mic meter — stays green during a routing drop.';
  } else {
    micWrap.classList.remove('hidden');
    micBadge.textContent = 'idle';
    micBadge.className = 'da-badge';
    $('mic-fill').style.width = '0%';
    micSub.textContent = 'Mic meter active during live test.';
  }

  $('detail-file-path').textContent = `File: ${st.activeFile || 'None'}`;

  // Track selector (1-based labels, 0-based values)
  const sel = $('disk-track');
  const streamKey = JSON.stringify(st.activeStreams || []);
  if (sel.dataset.key !== streamKey) {
    sel.dataset.key = streamKey;
    sel.innerHTML = '';
    const list = (st.activeStreams && st.activeStreams.length)
      ? st.activeStreams
      : [{ streamIndex: 0, title: 'Default', codec: '' }];
    for (const s of list) {
      const opt = document.createElement('option');
      opt.value = String(s.streamIndex);
      opt.textContent = `Track ${s.streamIndex + 1}: ${s.title}${s.codec ? ` (${s.codec})` : ''}`;
      sel.appendChild(opt);
    }
  }
  sel.value = String(st.activeStreamIdx || 0);

  // OBS log
  if (st.obsLog && st.obsLog.length) {
    $('obs-log').textContent = st.obsLog.join('\n');
  }

  // Merged outages list & marker export buttons
  const gaps = st.gaps || [];
  $('outage-tab-count').textContent = String(gaps.length);
  $('btn-export-edl').disabled = gaps.length === 0;
  $('btn-export-csv').disabled = gaps.length === 0;

  const gapSig = gaps.map((g) => `${g.id}:${g.startSec}:${g.endSec}:${(g.diagnosis && g.diagnosis.kind) || ''}`).join('|');
  if (gapSig !== S.lastGapSig) {
    S.lastGapSig = gapSig;
    const listEl = $('da-gaps');
    if (!gaps.length) {
      listEl.innerHTML = '<div class="da-subtle">No dead air outages caught yet.</div>';
    } else {
      listEl.innerHTML = '';
      for (const g of [...gaps].reverse()) {
        const row = document.createElement('div');
        row.className = 'da-gap-item';
        const dur = Math.max(0, g.endSec - g.startSec).toFixed(1);
        const causeTag = g.diagnosis && g.diagnosis.kind
          ? ` <span class="da-badge bad" style="margin-left:6px">${g.diagnosis.kind}</span>`
          : '';
        row.innerHTML = `<span><b>Outage #${g.id}</b> · ${fmtSec(g.startSec)} – ${fmtSec(g.endSec)} <span class="da-subtle">(${dur}s)</span>${causeTag}</span>`;
        const btns = document.createElement('div');
        btns.className = 'da-row';
        const bBefore = document.createElement('button');
        bBefore.className = 'da-btn sm';
        bBefore.textContent = '▶ Before';
        bBefore.onclick = () => {
          const s = g.lastAudible ? g.lastAudible.startSec : Math.max(0, g.startSec - 4);
          const e = g.lastAudible ? g.lastAudible.endSec : Math.max(0.5, g.startSec - 0.1);
          playSlice(s, e);
        };
        const bIn = document.createElement('button');
        bIn.className = 'da-btn sm';
        bIn.textContent = '▶ Inside';
        bIn.onclick = () => playSlice(g.startSec, Math.min(g.endSec, g.startSec + 4));
        btns.appendChild(bBefore);
        btns.appendChild(bIn);
        row.appendChild(btns);
        listEl.appendChild(row);
      }
    }
  }

  renderTimeline(st);
}

// ---- Boot ----
document.title = 'Dead Air';
injectStyles();
buildUI();

api.onUpdate((st) => renderState(st));
api.onMicLevel((lvl) => {
  $('mic-fill').style.width = `${Math.round((lvl.linear || 0) * 100)}%`;
  const mb = $('mic-badge');
  mb.textContent = lvl.active ? 'Live' : 'Quiet';
  mb.className = lvl.active ? 'da-badge ok' : 'da-badge';
});
api.onObsLog(({ lines }) => {
  if (lines && lines.length) $('obs-log').textContent = lines.join('\n');
});
api.onGapAlert((alert) => {
  log('DEADAIR_GAP', alert);
  playAlertChime();
  triggerVisualFlash();
});
api.onGapEnriched((info) => {
  log('DEADAIR_DIAG', info);
});
api.onError(({ message }) => showError(message));

api.getState().then((st) => renderState(st)).catch(() => {});

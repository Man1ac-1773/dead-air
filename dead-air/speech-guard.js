'use strict';
// Pure landmark mouth-articulation guard (zero Electron/DOM dependencies).
// Cross-checks Presage's face.talking flag against live inner-lip opening (MAR)
// from Presage's 478 MediaPipe landmarks to filter obvious non-speech triggers
// such as static yawns or immobile closed lips. Falls back gracefully when
// landmarks are sparse or unavailable.

function dist(a, b) {
  return Math.hypot((a.x || 0) - (b.x || 0), (a.y || 0) - (b.y || 0));
}

/**
 * Normalized inner-lip vertical opening (Mouth Aspect Ratio) using verified
 * MediaPipe 478-landmark indices:
 *   - inter-ocular baseline: 33, 263
 *   - inner-lip vertical pairs: (13, 14), (82, 87), (312, 317)
 */
function computeMar(points) {
  if (!points || points.length < 468) return null;
  const p33 = points[33];
  const p263 = points[263];
  const p13 = points[13];
  const p14 = points[14];
  const p82 = points[82];
  const p87 = points[87];
  const p312 = points[312];
  const p317 = points[317];
  if (!p33 || !p263 || !p13 || !p14 || !p82 || !p87 || !p312 || !p317) return null;
  const iod = dist(p33, p263) + 1e-6;
  const gap = (dist(p13, p14) + dist(p82, p87) + dist(p312, p317)) / 3;
  const mar = gap / iod;
  return Number.isFinite(mar) ? mar : null;
}

class LandmarkSpeechGuard {
  constructor(opts = {}) {
    this.windowMs = opts.windowMs ?? 1200;
    this.minFrames = opts.minFrames ?? 8;
    this.jitterDeadband = opts.jitterDeadband ?? 0.008;
    this.reset();
  }

  reset() {
    this.samples = []; // [{ t, mar }]
    this.suppressedCount = 0;
    this.confirmedCount = 0;
    this.fallbackCount = 0;
    this.lastReason = 'quiet';
    this.lastMode = 'fallback';
  }

  _prune(nowMs) {
    const cutoff = nowMs - this.windowMs;
    while (this.samples.length > 0 && this.samples[0].t < cutoff) {
      this.samples.shift();
    }
  }

  pushLandmarks(points, nowMs = Date.now()) {
    const mar = computeMar(points);
    if (mar === null) return null;
    this.samples.push({ t: nowMs, mar });
    this._prune(nowMs);
    return mar;
  }

  evaluate(rawTalking, nowMs = Date.now()) {
    this._prune(nowMs);
    const n = this.samples.length;

    let marMin = 0;
    let marMax = 0;
    let marMean = 0;
    let marSpan = 0;
    let marTravel = 0;

    if (n > 0) {
      marMin = Infinity;
      marMax = -Infinity;
      let sum = 0;
      let absDelta = 0;
      for (let i = 0; i < n; i++) {
        const v = this.samples[i].mar;
        if (v < marMin) marMin = v;
        if (v > marMax) marMax = v;
        sum += v;
        if (i > 0) {
          const dv = Math.abs(v - this.samples[i - 1].mar);
          if (dv >= this.jitterDeadband) absDelta += dv;
        }
      }
      marMean = sum / n;
      marSpan = marMax - marMin;
      const elapsedSec = Math.max(0.4, (this.samples[n - 1].t - this.samples[0].t) / 1000);
      marTravel = absDelta / elapsedSec;
    }

    const mode = n >= this.minFrames ? 'active' : 'fallback';
    this.lastMode = mode;

    if (!rawTalking) {
      this.lastReason = 'quiet';
      return {
        rawTalking: false,
        talking: false,
        filtered: false,
        reason: 'quiet',
        mode,
        marSpan,
        marMean,
        marTravel,
      };
    }

    if (n < this.minFrames) {
      this.fallbackCount++;
      this.lastReason = 'fallback';
      return {
        rawTalking: true,
        talking: true,
        filtered: false,
        reason: 'fallback',
        mode: 'fallback',
        marSpan,
        marMean,
        marTravel,
      };
    }

    if (marMean > 0.085 && marTravel < 0.055) {
      this.suppressedCount++;
      this.lastReason = 'static_yawn';
      return {
        rawTalking: true,
        talking: false,
        filtered: true,
        reason: 'static_yawn',
        mode: 'active',
        marSpan,
        marMean,
        marTravel,
      };
    }

    if (marSpan < 0.014 && marTravel < 0.035) {
      this.suppressedCount++;
      this.lastReason = 'closed_still';
      return {
        rawTalking: true,
        talking: false,
        filtered: true,
        reason: 'closed_still',
        mode: 'active',
        marSpan,
        marMean,
        marTravel,
      };
    }

    this.confirmedCount++;
    this.lastReason = 'confirmed';
    return {
      rawTalking: true,
      talking: true,
      filtered: false,
      reason: 'confirmed',
      mode: 'active',
      marSpan,
      marMean,
      marTravel,
    };
  }

  getStats() {
    return {
      bufferedFrames: this.samples.length,
      suppressedCount: this.suppressedCount,
      confirmedCount: this.confirmedCount,
      fallbackCount: this.fallbackCount,
      lastReason: this.lastReason,
      lastMode: this.lastMode,
    };
  }
}

module.exports = { computeMar, LandmarkSpeechGuard };

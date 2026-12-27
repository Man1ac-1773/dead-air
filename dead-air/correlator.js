'use strict';
// Pure deterministic correlator: compares Presage visible-talking intervals
// against decoded on-disk silence intervals. Zero Electron/FFmpeg dependencies.

class DeadAirCorrelator {
  constructor(opts = {}) {
    this.minSpeechSec = opts.minSpeechSec ?? 1.0;
    this.minOverlapSilentSec = opts.minOverlapSilentSec ?? 1.1;
    this.padSec = opts.padSec ?? 0.45;
    this.mergeGapSec = opts.mergeGapSec ?? 0.55;
    this.silenceMatchTolSec = opts.silenceMatchTolSec ?? 0.8;
    this.historyWindowSec = opts.historyWindowSec ?? 60;
    this.historyRetentionSec = opts.historyRetentionSec ?? 90;
    this.alertHoldSec = opts.alertHoldSec ?? 4.0;
    this.cameraStaleTimeoutSec = opts.cameraStaleTimeoutSec ?? 2.0;
    this.noCamSilenceAlertSec = opts.noCamSilenceAlertSec ?? 8.0;
    this.preflightMinSec = opts.preflightMinSec ?? 0.6;
    this.cameraEnabled = opts.cameraEnabled ?? true;
    this.hasEverRecorded = false;
    this.reset(Date.now(), { initial: true });
  }

  reset(recordStartWallMs = Date.now(), opts = {}) {
    this.recordStartWallMs = recordStartWallMs;
    this.lastValidOk = false;
    this.currentlyTalking = false;
    this.lastCameraSampleWallMs = 0;
    this.speechRuns = [];        // [{ id, startSec, endSec, open }]
    this.activeRun = null;
    this.lastTalkingTrueSec = -999;
    this.nextRunId = 1;

    this.verifiedThroughSec = 0;
    this.verifyFromMediaSec = 0;
    this.coverageState = 'idle';
    if (!opts.initial) this.hasEverRecorded = true;
    this.silenceIntervals = [];  // [{ startSec, endSec: number | null }]
    this.lastAudible = null;
    this.currentSilent = false;
    this.preflightPassed = false;
    this.preflightPassedAtSec = null;
    this.preflightMode = null;

    this.gaps = [];              // [{ id, mode, silenceStartSec, runId, speechRunIds, runOverlaps, startSec, endSec, silentOverlapSec, detectedAtMediaSec, lastAudible, diagnosis, cliff }]
    this.lastGapAlertMediaSec = -999;
    this.lastGapAlertWallMs = 0;
  }

  setStopped() {
    this.coverageState = 'stopped';
    this._closeActiveRun();
    this.currentlyTalking = false;
    this.currentSilent = false;
    this.lastGapAlertWallMs = 0;
    this.preflightPassed = false;
    this.preflightPassedAtSec = null;
    this.preflightMode = null;
  }

  onTrackSwitched(nowWallMs = Date.now()) {
    this.speechRuns = [];
    this.activeRun = null;
    this.currentlyTalking = false;
    this.silenceIntervals = [];
    this.currentSilent = false;
    this.lastAudible = null;
    this.lastGapAlertWallMs = 0;
    this.preflightPassed = false;
    this.preflightPassedAtSec = null;
    this.preflightMode = null;
    this.verifyFromMediaSec = Math.max(this.verifiedThroughSec, this._toMediaSec(nowWallMs));
  }

  setCameraEnabled(enabled) {
    this.cameraEnabled = !!enabled;
    if (!this.cameraEnabled) {
      this._closeActiveRun();
      this.currentlyTalking = false;
    }
  }

  _isCameraFresh(nowWallMs) {
    return (
      this.lastCameraSampleWallMs > 0 &&
      (nowWallMs - this.lastCameraSampleWallMs) / 1000 <= this.cameraStaleTimeoutSec
    );
  }

  _toMediaSec(wallMs) {
    return Math.max(0, (wallMs - this.recordStartWallMs) / 1000);
  }

  _closeActiveRun() {
    if (this.activeRun) {
      this.activeRun.open = false;
      this.activeRun = null;
    }
  }

  _audibleOverlapSec(loSec, hiSec) {
    if (hiSec <= loSec) return 0;
    const silent = [];
    for (const sil of this.silenceIntervals) {
      const a = sil.startSec;
      const b = sil.endSec === null ? this.verifiedThroughSec : sil.endSec;
      const o0 = Math.max(loSec, a);
      const o1 = Math.min(hiSec, b);
      if (o1 > o0) silent.push([o0, o1]);
    }
    if (!silent.length) return hiSec - loSec;
    silent.sort((x, y) => x[0] - y[0]);
    let covered = 0;
    let cur0 = silent[0][0];
    let cur1 = silent[0][1];
    for (let i = 1; i < silent.length; i++) {
      if (silent[i][0] <= cur1) {
        if (silent[i][1] > cur1) cur1 = silent[i][1];
      } else {
        covered += cur1 - cur0;
        cur0 = silent[i][0];
        cur1 = silent[i][1];
      }
    }
    covered += cur1 - cur0;
    return Math.max(0, (hiSec - loSec) - covered);
  }

  onTalkingSample({ wallMs = Date.now(), talking = false, validOk = true }) {
    if (!this.cameraEnabled) return [];
    const tSec = this._toMediaSec(wallMs);
    this.lastCameraSampleWallMs = wallMs;
    this.lastValidOk = !!validOk;

    if (!validOk) {
      this._closeActiveRun();
      this.currentlyTalking = false;
      return [];
    }

    if (talking) {
      this.currentlyTalking = true;
      this.lastTalkingTrueSec = tSec;
      if (this.activeRun) {
        if (tSec > this.activeRun.endSec) this.activeRun.endSec = tSec;
      } else {
        const prev = this.speechRuns[this.speechRuns.length - 1];
        if (prev && tSec - prev.endSec <= this.mergeGapSec) {
          prev.open = true;
          prev.endSec = Math.max(prev.endSec, tSec);
          this.activeRun = prev;
        } else {
          const run = { id: this.nextRunId++, startSec: tSec, endSec: tSec, open: true };
          this.speechRuns.push(run);
          this.activeRun = run;
        }
      }
    } else {
      this.currentlyTalking = false;
      if (this.activeRun && tSec - this.lastTalkingTrueSec > this.mergeGapSec) {
        this._closeActiveRun();
      }
    }

    return this._evaluate(wallMs);
  }

  onAudioProgress({
    decodedPtsSec = 0,
    silenceIntervals = [],
    lastAudible = null,
    coverageState = 'live',
    currentSilent = false,
  }, nowWallMs = Date.now()) {
    this.verifiedThroughSec = Math.max(this.verifiedThroughSec, Number(decodedPtsSec) || 0);
    this.coverageState = coverageState;
    if (coverageState === 'live' || coverageState === 'waiting') this.hasEverRecorded = true;
    const rawSil = Array.isArray(silenceIntervals) ? silenceIntervals : [];
    const retentionCutoff = Math.max(0, Math.max(this.verifiedThroughSec - this.padSec, 0) - this.historyRetentionSec);
    this.silenceIntervals = rawSil.filter((s) => s.endSec === null || s.endSec >= retentionCutoff);
    this.currentSilent = !!currentSilent;
    if (lastAudible && lastAudible.endSec > this.verifyFromMediaSec) {
      this.lastAudible = lastAudible;
    }
    return this._evaluate(nowWallMs);
  }

  setGapDiagnosis(gapId, diagnosis) {
    const g = this.gaps.find((x) => x.id === gapId);
    if (!g) return false;
    g.diagnosis = diagnosis ? { ...diagnosis } : null;
    return true;
  }

  setGapCliff(gapId, cliff) {
    const g = this.gaps.find((x) => x.id === gapId);
    if (!g) return false;
    g.cliff = cliff ? {
      peaks: Array.isArray(cliff.peaks) ? [...cliff.peaks] : [],
      splitRatio: Number(cliff.splitRatio) || 0.5,
      startSec: Number(cliff.startSec) || 0,
      endSec: Number(cliff.endSec) || 0,
    } : null;
    return true;
  }

  _serializeGap(g) {
    return {
      id: g.id,
      mode: g.mode || 'camera_verified',
      runId: g.runId,
      silenceStartSec: g.silenceStartSec,
      speechRunIds: Array.from(g.speechRunIds),
      startSec: +g.startSec.toFixed(2),
      endSec: +g.endSec.toFixed(2),
      durationSec: +(Math.max(0, g.endSec - g.startSec)).toFixed(1),
      silentOverlapSec: +g.silentOverlapSec.toFixed(2),
      detectedAtMediaSec: g.detectedAtMediaSec,
      lastAudible: g.lastAudible ? { ...g.lastAudible } : null,
      diagnosis: g.diagnosis ? { ...g.diagnosis } : null,
      cliff: g.cliff ? { ...g.cliff, peaks: [...g.cliff.peaks] } : null,
    };
  }

  _findMatchingGap(silenceStartSec, mode) {
    for (let i = this.gaps.length - 1; i >= 0; i--) {
      const g = this.gaps[i];
      if (mode && g.mode && g.mode !== mode) continue;
      if (Math.abs(g.silenceStartSec - silenceStartSec) <= this.silenceMatchTolSec) {
        return g;
      }
    }
    return null;
  }

  _pruneHistory(evalCap) {
    const cutoff = evalCap - this.historyRetentionSec;
    if (cutoff <= 0) return;
    this.speechRuns = this.speechRuns.filter((r) => r.open || r.endSec >= cutoff);
    this.silenceIntervals = this.silenceIntervals.filter((s) => s.endSec === null || s.endSec >= cutoff);
  }

  _evaluate(nowWallMs = Date.now()) {
    if (this.coverageState !== 'live') return [];
    const newAlerts = [];
    const evalCap = this.verifiedThroughSec - this.padSec;
    if (evalCap <= 0) return newAlerts;

    const cameraFresh = this._isCameraFresh(nowWallMs);

    // No-camera mode: long-silence watchdog with softer audio_only mode
    if (!this.cameraEnabled) {
      if (
        !this.preflightPassed &&
        this.lastAudible &&
        (this.lastAudible.endSec - Math.max(this.lastAudible.startSec, this.verifyFromMediaSec)) >= this.preflightMinSec
      ) {
        this.preflightPassed = true;
        this.preflightPassedAtSec = +Number(this.lastAudible.endSec).toFixed(2);
        this.preflightMode = 'audio_only';
      }

      for (const sil of this.silenceIntervals) {
        const silEnd = sil.endSec === null ? this.verifiedThroughSec : sil.endSec;
        if (silEnd <= this.verifyFromMediaSec) continue;
        const a = Math.max(sil.startSec, this.verifyFromMediaSec);
        const dur = silEnd - a;
        if (dur < this.noCamSilenceAlertSec) continue;

        const existing = this._findMatchingGap(a, 'audio_only');
        if (existing) {
          existing.endSec = Math.max(existing.endSec, silEnd);
          existing.silentOverlapSec = Math.max(existing.silentOverlapSec, dur);
          if (sil.endSec === null || this.verifiedThroughSec - sil.endSec <= 1.0) {
            this.lastGapAlertWallMs = nowWallMs;
            this.lastGapAlertMediaSec = this.verifiedThroughSec;
          }
        } else {
          const gap = {
            id: this.gaps.length + 1,
            mode: 'audio_only',
            runId: 0,
            silenceStartSec: +a.toFixed(2),
            speechRunIds: new Set(),
            runOverlaps: new Map(),
            startSec: +a.toFixed(2),
            endSec: +silEnd.toFixed(2),
            silentOverlapSec: +dur.toFixed(2),
            detectedAtMediaSec: +this.verifiedThroughSec.toFixed(2),
            lastAudible: this.lastAudible ? { ...this.lastAudible } : null,
            diagnosis: null,
            cliff: null,
          };
          this.gaps.push(gap);
          this.lastGapAlertWallMs = nowWallMs;
          this.lastGapAlertMediaSec = this.verifiedThroughSec;
          newAlerts.push(this._serializeGap(gap));
        }
      }

      this._pruneHistory(evalCap);
      return newAlerts;
    }

    // Camera-enabled mode: if camera feed stalled, never emit false alarms or quiet-pause reassurance
    if (!cameraFresh) {
      this._closeActiveRun();
      this.currentlyTalking = false;
      this._pruneHistory(evalCap);
      return [];
    }

    // Speech-gated preflight: require confirmed audible sound on disk overlapping visible speech
    if (!this.preflightPassed && this.lastAudible) {
      for (const run of this.speechRuns) {
        const lo = Math.max(run.startSec, this.verifyFromMediaSec);
        const hi = Math.min(run.endSec, evalCap);
        if (hi - lo < this.preflightMinSec) continue;
        if (this._audibleOverlapSec(lo, hi) >= this.preflightMinSec) {
          this.preflightPassed = true;
          this.preflightPassedAtSec = +hi.toFixed(2);
          this.preflightMode = 'voice_verified';
          break;
        }
      }
    }

    for (const run of this.speechRuns) {
      const runDur = run.endSec - run.startSec;
      if (runDur < this.minSpeechSec) continue;

      const evalEnd = Math.min(run.endSec, evalCap);
      if (evalEnd - run.startSec < this.minOverlapSilentSec) continue;

      for (const sil of this.silenceIntervals) {
        const b = sil.endSec === null ? this.verifiedThroughSec : sil.endSec;
        if (b <= this.verifyFromMediaSec) continue;
        const a = Math.max(sil.startSec, this.verifyFromMediaSec);
        const lo = Math.max(run.startSec, a);
        const hi = Math.min(evalEnd, b);
        const overlap = hi - lo;
        if (overlap < this.minOverlapSilentSec) continue;

        const existing = this._findMatchingGap(a, 'camera_verified');
        if (existing) {
          existing.startSec = Math.min(existing.startSec, lo);
          existing.endSec = Math.max(existing.endSec, hi);
          existing.speechRunIds.add(run.id);
          const prevOv = existing.runOverlaps.get(run.id) || 0;
          if (overlap > prevOv) {
            existing.runOverlaps.set(run.id, overlap);
            let total = 0;
            for (const v of existing.runOverlaps.values()) total += v;
            existing.silentOverlapSec = total;
          }
          if (sil.endSec === null || this.verifiedThroughSec - sil.endSec <= 1.0) {
            this.lastGapAlertWallMs = nowWallMs;
            this.lastGapAlertMediaSec = this.verifiedThroughSec;
          }
        } else {
          const runOverlaps = new Map();
          runOverlaps.set(run.id, overlap);
          const gap = {
            id: this.gaps.length + 1,
            mode: 'camera_verified',
            runId: run.id,
            silenceStartSec: +a.toFixed(2),
            speechRunIds: new Set([run.id]),
            runOverlaps,
            startSec: +lo.toFixed(2),
            endSec: +hi.toFixed(2),
            silentOverlapSec: +overlap.toFixed(2),
            detectedAtMediaSec: +this.verifiedThroughSec.toFixed(2),
            lastAudible: this.lastAudible ? { ...this.lastAudible } : null,
            diagnosis: null,
            cliff: null,
          };
          this.gaps.push(gap);
          this.lastGapAlertWallMs = nowWallMs;
          this.lastGapAlertMediaSec = this.verifiedThroughSec;
          newAlerts.push(this._serializeGap(gap));
        }
      }
    }

    this._pruneHistory(evalCap);
    return newAlerts;
  }

  getSnapshot(nowWallMs = Date.now()) {
    const currentMediaSec = this._toMediaSec(nowWallMs);
    const cameraFresh = this._isCameraFresh(nowWallMs);
    const isIdleOrStopped = this.coverageState === 'idle' || this.coverageState === 'stopped';
    const recentGap =
      !isIdleOrStopped &&
      this.gaps.length > 0 &&
      (nowWallMs - this.lastGapAlertWallMs) / 1000 <= this.alertHoldSec;

    let status = 'quiet_pause';
    let statusReason = 'Quiet pause — nothing wrong.';
    let activeGap = null;
    let activeGapMode = null;

    if (isIdleOrStopped) {
      status = 'idle';
      statusReason = this.coverageState === 'stopped'
        ? 'Not recording.'
        : 'Ready — start a live test, replay sample, or attach a recorder.';
    } else if (recentGap) {
      const g = this._serializeGap(this.gaps[this.gaps.length - 1]);
      status = 'dead_air';
      activeGap = g;
      activeGapMode = g.mode;
      if (g.mode === 'audio_only') {
        const dur = Math.max(0, g.endSec - g.startSec).toFixed(1);
        statusReason = `No-camera mode: saved track has been silent for ${dur}s (cannot tell pause from fault without camera).`;
      } else {
        statusReason = (g.diagnosis && g.diagnosis.detail)
          ? g.diagnosis.detail
          : `You're speaking on camera, but the saved voice track is silent (${g.startSec.toFixed(1)}–${g.endSec.toFixed(1)} s).`;
      }
    } else if (this.coverageState === 'waiting') {
      status = 'unverified';
      statusReason = 'Waiting for the first audio frames from the recording file…';
    } else if (this.coverageState === 'stale' || this.coverageState === 'error') {
      status = 'unverified';
      statusReason = 'File reader stalled — coverage is unknown (never assumed silent).';
    } else if (this.cameraEnabled && !cameraFresh) {
      status = 'unverified';
      statusReason = "Can't verify — no recent camera frames (camera paused or stalled).";
    } else if (this.cameraEnabled && !this.lastValidOk) {
      status = 'unverified';
      statusReason = 'Waiting for a clear camera view of your face.';
    } else if (this.currentlyTalking && !this.currentSilent) {
      status = 'healthy_voice';
      statusReason = "You're speaking and audio is reaching the file.";
    } else if (!this.cameraEnabled && !this.currentSilent && this.coverageState === 'live') {
      status = 'healthy_voice';
      statusReason = 'No-camera mode: audio is reaching the file.';
    } else if (this.currentlyTalking && this.currentSilent) {
      status = 'unverified';
      statusReason = 'Checking live speech against the saved file…';
    } else {
      status = 'quiet_pause';
      statusReason = 'Quiet pause — nothing wrong.';
    }

    const cutoff = Math.max(0, Math.max(currentMediaSec, this.verifiedThroughSec) - this.historyWindowSec);
    return {
      status,
      statusReason,
      activeGap,
      activeGapMode,
      verifiedThroughSec: +this.verifiedThroughSec.toFixed(2),
      coverageState: this.coverageState,
      hasEverRecorded: this.hasEverRecorded,
      cameraEnabled: this.cameraEnabled,
      cameraFresh,
      lastValidOk: this.lastValidOk,
      currentlyTalking: this.currentlyTalking,
      currentSilent: this.currentSilent,
      currentMediaSec: +currentMediaSec.toFixed(2),
      speechRuns: this.speechRuns
        .filter((r) => r.endSec >= cutoff)
        .map((r) => ({ id: r.id, startSec: +r.startSec.toFixed(2), endSec: +r.endSec.toFixed(2), open: r.open })),
      silenceIntervals: this.silenceIntervals
        .filter((s) => s.endSec === null || s.endSec >= cutoff)
        .map((s) => ({ startSec: +s.startSec.toFixed(2), endSec: s.endSec === null ? null : +s.endSec.toFixed(2) })),
      gaps: this.gaps.map((g) => this._serializeGap(g)),
      lastAudible: this.lastAudible ? { ...this.lastAudible } : null,
      preflightPassed: this.preflightPassed,
      preflightPassedAtSec: this.preflightPassedAtSec,
      preflightMode: this.preflightMode,
    };
  }
}

module.exports = { DeadAirCorrelator };

'use strict';
// Pure edit marker exporters for Dead Air outages (zero Electron dependencies).
// Supports CMX 3600 EDL (DaVinci Resolve / Premiere) and plain CSV.

function secToTimecode(sec, fps = 30) {
  const rate = Math.max(1, Math.round(Number(fps) || 30));
  const totalFrames = Math.max(0, Math.round((Number(sec) || 0) * rate));
  const ff = totalFrames % rate;
  const totalSec = Math.floor(totalFrames / rate);
  const ss = totalSec % 60;
  const mm = Math.floor(totalSec / 60) % 60;
  const hh = Math.floor(totalSec / 3600);
  return [hh, mm, ss, ff].map((v) => String(v).padStart(2, '0')).join(':');
}

function formatEdl(gaps = [], { title = 'Dead Air Markers', fps = 30 } = {}) {
  const lines = [
    `TITLE: ${String(title).replace(/[\r\n]+/g, ' ')}`,
    'FCM: NON-DROP FRAME',
    '',
  ];
  gaps.forEach((g, idx) => {
    const num = String(idx + 1).padStart(3, '0');
    const inTc = secToTimecode(g.startSec, fps);
    const outTc = secToTimecode(Math.max(g.startSec + 1 / fps, g.endSec), fps);
    const dur = Math.max(0, g.endSec - g.startSec).toFixed(1);
    const cause = g.diagnosis && g.diagnosis.kind ? g.diagnosis.kind : '';
    const label = cause
      ? `Dead Air #${g.id} (${dur}s · ${cause})`
      : `Dead Air #${g.id} (${dur}s silent while talking)`;
    lines.push(`${num}  001      V     C        ${inTc} ${outTc} ${inTc} ${outTc}`);
    lines.push(` |C:ResolveColorRed |M:${label} |D:1`);
    lines.push('');
  });
  return lines.join('\n');
}

function csvCell(v) {
  const s = v === null || v === undefined ? '' : String(v);
  if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

function formatCsv(gaps = [], { fileName = '', fps = 30 } = {}) {
  const header = 'outage_id,start_sec,end_sec,start_tc,end_tc,duration_sec,cause,last_good_start_sec,last_good_end_sec,file';
  const rows = gaps.map((g) => {
    const dur = Math.max(0, g.endSec - g.startSec).toFixed(2);
    const cause = (g.diagnosis && g.diagnosis.kind) || '';
    const lgStart = g.lastAudible ? Number(g.lastAudible.startSec).toFixed(2) : '';
    const lgEnd = g.lastAudible ? Number(g.lastAudible.endSec).toFixed(2) : '';
    return [
      g.id,
      Number(g.startSec).toFixed(2),
      Number(g.endSec).toFixed(2),
      secToTimecode(g.startSec, fps),
      secToTimecode(g.endSec, fps),
      dur,
      cause,
      lgStart,
      lgEnd,
      fileName,
    ].map(csvCell).join(',');
  });
  return [header, ...rows].join('\n') + '\n';
}

module.exports = { secToTimecode, formatEdl, formatCsv };

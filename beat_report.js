'use strict';
// Planned vs measured cut/fade times for a rendered Hair Reveal-style reel.
// Measurement is frame-diff (MAD) on a 30 fps grayscale downscale; no network, no downloads.
const { spawnSync } = require('child_process');

const FPS = 30;
const ms = t => Math.round(+t * 1000) / 1000;

function nearest(arr, v) {
  if (!arr || !arr.length) return { t: null, err: Infinity };
  let b = arr[0], d = Math.abs(arr[0] - v);
  for (const x of arr) { const k = Math.abs(x - v); if (k < d) { d = k; b = x; } }
  return { t: b, err: v - b };
}

function decodeGray(file, w = 54, h = 96) {
  const r = spawnSync('ffmpeg', ['-v', 'error', '-i', file, '-vf', `scale=${w}:${h},format=gray,fps=${FPS}`, '-f', 'rawvideo', '-'], { encoding: 'buffer', maxBuffer: 200 << 20 });
  if (r.status !== 0) throw new Error('ffmpeg decode failed: ' + String(r.stderr || r.status).slice(0, 200));
  const buf = r.stdout, pix = w * h, n = Math.floor(buf.length / pix);
  const frames = new Array(n);
  for (let i = 0; i < n; i++) frames[i] = buf.subarray(i * pix, (i + 1) * pix);
  return { frames, n, w, h };
}

function mad(a, b) {
  let s = 0; const n = a.length;
  for (let i = 0; i < n; i++) s += Math.abs(a[i] - b[i]);
  return s / n;
}

function diffs(frames) {
  const d = new Array(Math.max(0, frames.length - 1));
  for (let i = 0; i < d.length; i++) d[i] = mad(frames[i], frames[i + 1]);
  return d;
}

function crossing(alphas, target) {
  for (let j = 1; j < alphas.length; j++) {
    const [t0, a0] = alphas[j - 1], [t1, a1] = alphas[j];
    if ((a0 < target && target <= a1) || (a0 > target && target >= a1)) {
      return t0 + (target - a0) / (a1 - a0 + 1e-12) * (t1 - t0);
    }
  }
  return null;
}

// d[i] is MAD between frame i and i+1, so a hard cut is visible at time (i+1)/FPS.
// Crossfade centers are the midpoint of the 0.2–0.8 blend-amount crossings
// (MAD of each frame to anchors just before/after the planned fade). Frame-to-frame
// spikes from in-clip motion are not treated as the fade itself.
function measureEvents(file, planned, { window_s = 0.45 } = {}) {
  const { frames, n } = decodeGray(file);
  const d = diffs(frames);
  const measured = [];
  for (const ev of planned) {
    if (ev.kind === 'cut') {
      const mid = ev.start_s;
      const lo = Math.max(0, Math.round((mid - window_s) * FPS));
      const hi = Math.min(d.length, Math.round((mid + window_s) * FPS));
      let k = lo, best = -1;
      for (let i = lo; i < hi; i++) if (d[i] > best) { best = d[i]; k = i; }
      const t = (k + 1) / FPS;
      measured.push({ ...ev, measured_start: ms(t), measured_center: ms(t), measured_end: ms(t) });
    } else {
      const start0 = ev.start_s, end0 = ev.end_s || (ev.start_s + (ev.fade_s || 0.35));
      const aI = Math.max(0, Math.round(start0 * FPS) - 1);
      const bI = Math.min(frames.length - 1, Math.round(end0 * FPS) + 1);
      const A = frames[aI], B = frames[bI];
      const lo = Math.max(0, Math.round(start0 * FPS) - 1);
      const hi = Math.min(frames.length, Math.round(end0 * FPS) + 2);
      const alphas = [];
      for (let i = lo; i < hi; i++) {
        const dA = mad(frames[i], A), dB = mad(frames[i], B);
        alphas.push([i / FPS, dA / (dA + dB + 1e-9)]);
      }
      const t20 = crossing(alphas, 0.2), t80 = crossing(alphas, 0.8);
      const t50 = crossing(alphas, 0.5);
      const t10 = crossing(alphas, 0.1), t90 = crossing(alphas, 0.9);
      const center = (t20 != null && t80 != null) ? (t20 + t80) / 2 : (t50 != null ? t50 : (start0 + end0) / 2);
      const start = t10 != null ? t10 : (t20 != null ? t20 : start0);
      const end = t90 != null ? t90 : (t80 != null ? t80 : end0);
      measured.push({ ...ev, measured_start: ms(start), measured_center: ms(center), measured_end: ms(end) });
    }
  }
  return { measured, n_frames: n, duration_s: n / FPS };
}

function buildReport({ mood, track, drop_s, drop_s_old, music_start_s, music_grid_offset_s, reveal_cut_s, events, beats, downbeats, measured, file }) {
  const rows = [];
  let nDown = 0, cutErrs = [], fadeErrs = [], planMeas = [];
  for (let i = 0; i < events.length; i++) {
    const ev = events[i], m = (measured && measured[i]) || {};
    const plannedTarget = ev.kind === 'xfade' ? ev.center_s : ev.start_s;
    const measuredTarget = ev.kind === 'xfade' ? (m.measured_center ?? plannedTarget) : (m.measured_start ?? plannedTarget);
    const b = nearest(beats, plannedTarget), d = nearest(downbeats, plannedTarget);
    const bm = nearest(beats, measuredTarget), dm = nearest(downbeats, measuredTarget);
    const onDown = Math.abs(d.err) <= 0.04;
    if (onDown) nDown++;
    const planVsMeas = (m.measured_start != null) ? (m.measured_start - ev.start_s) : null;
    const centerVsMeas = (ev.kind === 'xfade' && m.measured_center != null) ? (m.measured_center - ev.center_s) : planVsMeas;
    if (ev.kind === 'cut') cutErrs.push(Math.abs(bm.err)); else fadeErrs.push(Math.abs(bm.err));
    if (planVsMeas != null) planMeas.push(Math.abs(ev.kind === 'xfade' ? centerVsMeas : planVsMeas));
    rows.push({
      i: ev.i, kind: ev.kind,
      planned_start: ms(ev.start_s), planned_center: ms(ev.center_s), planned_end: ms(ev.end_s || ev.start_s),
      fade_s: ev.fade_s || 0,
      measured_start: m.measured_start ?? null, measured_center: m.measured_center ?? null, measured_end: m.measured_end ?? null,
      planned_vs_beat_ms: ms(b.err * 1000), planned_vs_down_ms: ms(d.err * 1000),
      measured_vs_beat_ms: m.measured_start != null ? ms(bm.err * 1000) : null,
      measured_vs_down_ms: m.measured_start != null ? ms(dm.err * 1000) : null,
      planned_vs_measured_ms: planVsMeas != null ? ms((ev.kind === 'xfade' ? centerVsMeas : planVsMeas) * 1000) : null,
      on_downbeat: onDown
    });
  }
  const reveal = events[events.length - 1];
  const revealTime = reveal ? reveal.start_s : reveal_cut_s;
  const dropAt = drop_s - music_start_s;
  const revealVsDrop = revealTime - dropAt;
  const measReveal = measured && measured[measured.length - 1];
  const measRevealVsDrop = measReveal && measReveal.measured_start != null ? measReveal.measured_start - dropAt : null;
  const stats = arr => arr.length ? { max_ms: ms(Math.max(...arr) * 1000), mean_ms: ms(arr.reduce((a, b) => a + b, 0) / arr.length * 1000) } : { max_ms: null, mean_ms: null };
  const cuts = stats(cutErrs), fades = stats(fadeErrs), pm = stats(planMeas);
  const pct = events.length ? nDown / events.length : 0;
  const pass = {
    cuts_and_fade_centers_within_40ms: [...cutErrs, ...fadeErrs].every(e => e <= 0.04),
    downbeats_pct_ge_80: pct >= 0.8,
    reveal_within_40ms_of_drop: Math.abs(revealVsDrop) <= 0.04,
    planned_vs_measured_within_17ms: !planMeas.length || planMeas.every(e => e <= 0.017),
    grid_offset_equals_music_start: music_grid_offset_s == null || music_grid_offset_s === music_start_s
  };
  pass.ok = Object.values(pass).every(Boolean);
  return {
    mood, file, track,
    drop_s: { old: drop_s_old ?? null, new: drop_s },
    music_start_s, music_grid_offset_s, reveal_cut_s, drop_at_s: ms(dropAt),
    events: rows,
    summary: {
      n: events.length,
      cuts: cuts,
      fade_centers: fades,
      reveal_vs_drop_ms: ms(revealVsDrop * 1000),
      measured_reveal_vs_drop_ms: measRevealVsDrop != null ? ms(measRevealVsDrop * 1000) : null,
      pct_on_downbeats: Math.round(pct * 1000) / 10,
      planned_vs_measured: pm,
      pass
    }
  };
}

function reportForEdit(edit, { file, mood, drop_s_old, beats, downbeats } = {}) {
  const events = (edit.transition_events || []).slice();
  let measured = null, measMeta = null;
  if (file) {
    measMeta = measureEvents(file, events);
    measured = measMeta.measured;
  }
  return buildReport({
    mood, track: edit.track, drop_s: require('./music').dropFor(edit.track),
    drop_s_old, music_start_s: edit.music_start_s, music_grid_offset_s: edit.music_grid_offset_s,
    reveal_cut_s: edit.reveal_cut_s != null ? edit.reveal_cut_s : (edit.timeline || []).slice(-1)[0]?.start_s,
    events, beats, downbeats, measured, file
  });
}

module.exports = { measureEvents, buildReport, reportForEdit, nearest, FPS };

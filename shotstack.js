// Shotstack Edit API: convert SalonReel edit plans and render via sandbox/stage or v1.
'use strict';

const fs = require('fs');
const path = require('path');
const { pipeline } = require('stream/promises');
const { Readable } = require('stream');

const r2 = n => Math.round((+n || 0) * 100) / 100;
const r1 = n => Math.round((+n || 0) * 10) / 10;
const PRE = require('./render_presets');

const TRANSITION_MAP = {
  cut: null,
  fade: 'fade',
  dissolve: 'fade',
  fadewhite: 'fade',
  slideup: 'slideUp',
  slideleft: 'slideLeft',
  smoothleft: 'slideLeft',
  smoothup: 'slideUp',
  wipeleft: 'wipeLeft',
  zoomin: 'zoom',
  circleopen: 'fade', // no clean Shotstack match; fade approx, recorded in meta
};

function resolveProvider(env = process.env) {
  const raw = String(env.RENDER_PROVIDER || 'auto').toLowerCase();
  const hasKey = !!(env.SHOTSTACK_API_KEY && String(env.SHOTSTACK_API_KEY).trim());
  if (raw === 'ffmpeg') return { provider: 'ffmpeg', reason: 'RENDER_PROVIDER=ffmpeg' };
  if (raw === 'shotstack') {
    if (!hasKey) throw new Error('RENDER_PROVIDER=shotstack but SHOTSTACK_API_KEY is not set');
    return { provider: 'shotstack', reason: 'RENDER_PROVIDER=shotstack' };
  }
  // auto (default): Shotstack when key present, else ffmpeg
  if (hasKey) return { provider: 'shotstack', reason: 'auto: SHOTSTACK_API_KEY present' };
  return { provider: 'ffmpeg', reason: 'auto: no SHOTSTACK_API_KEY' };
}

function apiBase(env = process.env) {
  const stage = String(env.SHOTSTACK_ENV || env.SHOTSTACK_STAGE || 'stage').toLowerCase();
  const version = stage === 'v1' || stage === 'production' || stage === 'prod' ? 'v1' : 'stage';
  return { version, base: `https://api.shotstack.io/edit/${version}` };
}

function segmentTimelineDuration(seg) {
  const srcLen = Math.max(0, (+seg.out_s || 0) - (+seg.in_s || 0));
  const speed = Math.max(0.01, +seg.speed || 1);
  if (seg.ramp_to != null && +seg.ramp_to > 0 && Math.abs(+seg.ramp_to - speed) > 0.001) {
    const ramp = Math.max(0.01, +seg.ramp_to);
    return srcLen / 2 / speed + srcLen / 2 / ramp;
  }
  return srcLen / speed;
}

function buildSpeedAsset(seg, srcLen, timelineLen) {
  const speed = Math.max(0.01, +seg.speed || 1);
  if (seg.ramp_to == null || +seg.ramp_to <= 0 || Math.abs(+seg.ramp_to - speed) <= 0.001) {
    return speed === 1 ? undefined : speed;
  }
  // Half of SOURCE at speed, half at ramp_to — matches studio.outDur / ffmpeg segFilter.
  const ramp = Math.max(0.01, +seg.ramp_to);
  const t1 = r2(srcLen / 2 / speed);
  const t2 = r2(Math.max(0.01, timelineLen - t1));
  return [
    { from: speed, to: speed, start: 0, length: t1 },
    { from: ramp, to: ramp, start: t1, length: t2 },
  ];
}

function zoomEffect(seg) {
  if (!seg.zoom || seg.zoom.type === 'none') return { effect: undefined, note: null };
  if (seg.zoom.type === 'push_in') return { effect: 'zoomInSlow', note: 'push_in→effect:zoomInSlow (clip-length zoom; at_s ignored)' };
  if (seg.zoom.type === 'punch_in') return { effect: 'zoomInFast', note: 'punch_in→effect:zoomInFast (approx; at_s not keyed)' };
  return { effect: undefined, note: null };
}

// Reels safe-area zones (1080x1920). Shotstack offsets are fractions of the output, +y = up from centre.
const ZONES = {
  brand: { centerY: 320, height: 90, width: 760, size: 44 },              // top band, below the IG header (~14%)
  caption: { centerY: 1110, height: 240, width: 860, size: 60, x: -30 },  // lower band, above IG caption/UI (~35%), clear of right-side buttons
};
const yOff = cy => r2((960 - cy) / 1920);

// Timeline layout identical to studio.layout: a non-cut transition overlaps the neighbours by its duration.
function timelineLayout(segs) {
  const durs = segs.map(segmentTimelineDuration), starts = [], ds = []; let t = 0;
  segs.forEach((sg, i) => {
    let d = 0;
    if (i && (sg.transition_in?.type || 'cut') !== 'cut') d = Math.min(+sg.transition_in.duration || 0.4, durs[i] * 0.4, durs[i - 1] * 0.4);
    t -= d; ds.push(r2(d)); starts.push(t); t += durs[i];
  });
  return { durs, starts, ds, total: t };
}

/**
 * Build a pure Shotstack Edit payload from a SalonReel edit plan.
 * Transitions are true crossfades: the incoming clip sits on a higher track, overlaps the outgoing clip and
 * tweens its opacity 0->1. Nothing fades through the background, and the timeline total equals the plan total.
 * @param {object} opts
 * @param {object} opts.edit - cleaned edit plan (segments, overlays, music_start_s, track, total)
 * @param {object} opts.clips - project.clips keyed by shot_id
 * @param {Record<string,string>} opts.clipUrls - shot_id -> public HTTPS URL
 * @param {string|null} opts.musicUrl - public HTTPS URL for the track (null if none)
 * @param {object} [opts.profile]
 * @param {Record<string,{top?:number,bottom?:number,left?:number,right?:number}>} [opts.crops] - QC letterbox crops per shot
 * @returns {{ edit: object, meta: object }}
 */
function buildEditPayload({ edit, clips, clipUrls, musicUrl, profile = {}, crops = {}, captionsOn = false, mood, language } = {}) {
  const approximations = [];
  const segs = Array.isArray(edit.segments) ? edit.segments : [];
  if (segs.length < 1) throw new Error('edit plan has no segments');
  // Prefer the cleaned timeline (already frame-quantized, with fades starting at beat - d/2) when it matches the segment list.
  const lay = (Array.isArray(edit.timeline) && edit.timeline.length === segs.length)
    ? (() => {
        const starts = edit.timeline.map(x => +x.start_s), ends = edit.timeline.map(x => +x.end_s);
        const durs = starts.map((s, i) => ends[i] - s);
        const ds = starts.map((s, i) => i ? Math.max(0, (starts[i - 1] + durs[i - 1]) - s) : 0);
        const total = ends[ends.length - 1];
        return { durs, starts, ds, total };
      })()
    : timelineLayout(segs);
  const videoClips = [];

  for (let i = 0; i < segs.length; i++) {
    const sg = segs[i];
    const c = clips[sg.shot_id];
    if (!c) throw new Error(`missing clip for shot ${sg.shot_id}`);
    const src = clipUrls[sg.shot_id];
    if (!src || !/^https:\/\//i.test(src)) throw new Error(`clip URL for ${sg.shot_id} must be a public https URL`);

    const srcStart = (+c.src_start || 0) + (+sg.in_s || 0);
    const srcLen = Math.max(0.05, (+sg.out_s || 0) - (+sg.in_s || 0));
    const length = r2(lay.durs[i]);
    const speedVal = buildSpeedAsset(sg, srcLen, length);
    const { effect, note: zoomNote } = zoomEffect(sg);
    if (zoomNote) approximations.push({ shot_id: sg.shot_id, kind: 'zoom', detail: zoomNote });
    if (Array.isArray(speedVal)) approximations.push({ shot_id: sg.shot_id, kind: 'speed_ramp', detail: 'ramp via Shotstack speed tween (half-source at each rate)' });

    // Measured on a live sandbox render (2026-11-18, project 087001746bf9): with a speed set, Shotstack starts playback at
    // source second trim x speed (frame SSIM 0.95 vs 0.19 for the documented reading). So trim = source start / first rate.
    const rate0 = Array.isArray(speedVal) ? (+speedVal[0]?.from || 1) : (speedVal || 1);
    const asset = { type: 'video', src, trim: r2(srcStart / rate0), volume: 0 };
    if (speedVal !== undefined) asset.speed = speedVal;
    const grade = PRE.gradeFilter(mood || edit.mood);
    const k = crops[sg.shot_id];
    if (k && (k.top || k.bottom || k.left || k.right)) {
      asset.crop = Object.fromEntries(['top', 'bottom', 'left', 'right'].filter(x => k[x]).map(x => [x, r2(k[x])]));
      approximations.push({ shot_id: sg.shot_id, kind: 'crop', detail: 'letterbox bars cropped before fill' });
    }

    const clip = { asset, start: r2(lay.starts[i]), length, fit: 'crop' };
    if (grade?.shotstack) clip.filter = grade.shotstack; // filter is a clip property, not an asset property (asset.filter -> 400)
    const d = lay.ds[i];
    if (d > 0) {
      clip.opacity = [{ from: 0, to: 1, start: 0, length: d, interpolation: 'linear' }];
      const type = sg.transition_in?.type;
      if (type && !['fade', 'dissolve'].includes(type)) approximations.push({ shot_id: sg.shot_id, kind: 'transition', detail: `${type}→crossfade (opacity tween)` });
    }
    if (effect) clip.effect = effect;
    videoClips.push(clip);
  }

  const total = r2(lay.total);
  approximations.push({ kind: 'timeline', detail: 'overlapping clips on stacked tracks; crossfade = opacity tween on the incoming clip; no fade-through-background' });

  const shadow = { offsetX: 0, offsetY: 3, blur: 10, color: '#000000', opacity: 0.75 };
  // Salon name and booking text are never burned in. Captions are opt-in.
  const captionClips = [];
  const on = captionsOn === true || edit.captionsOn === true;
  const overlays = on && Array.isArray(edit.overlays) ? edit.overlays : [];
  const pre = PRE.preset(mood || edit.mood);
  const font = PRE.shotstackFont(mood || edit.mood, language || profile.language);
  for (const line of overlays) {
    const start = r2(Math.max(0, +line.start_s || 0));
    const end = r2(Math.min(total, +line.end_s || start + 1));
    const len = r2(Math.max(0.5, end - start));
    if (start >= total) continue;
    const z = ZONES.caption;
    const asset = {
      type: 'rich-text', text: String(line.text || '').slice(0, 80),
      font: { family: font.family, size: z.size, weight: String(pre.font_weight || '700'), color: pre.color },
      align: { horizontal: 'center', vertical: 'middle' },
    };
    if (pre.shadow) { asset.stroke = { width: 1, color: '#000000', opacity: 0.4 }; asset.shadow = shadow; }
    if (pre.background) asset.background = { color: pre.background, opacity: 1, borderRadius: 24, wrap: true, padding: 20 };
    const trans = pre.animation === 'cut' ? undefined : { in: pre.animation === 'pop' ? 'slideUp' : 'fade', out: 'fade' };
    captionClips.push({
      asset, start, length: Math.min(len, r2(total - start)), width: z.width, height: z.height,
      position: 'center', offset: { x: r2(z.x / 1080), y: yOff(z.centerY) },
      ...(trans ? { transition: trans } : {}),
    });
  }

  // Shotstack: first track renders on top. Text, then video clips with the latest clip highest so it crossfades in over the previous one.
  const tracks = [];
  if (captionClips.length) tracks.push({ clips: captionClips });
  for (let i = videoClips.length - 1; i >= 0; i--) tracks.push({ clips: [videoClips[i]] });

  if (musicUrl) {
    if (!/^https:\/\//i.test(musicUrl)) throw new Error('music URL must be a public https URL');
    tracks.push({
      clips: [{
        asset: { type: 'audio', src: musicUrl, trim: Math.round(Math.max(0, +edit.music_start_s || 0) * 1000) / 1000, volume: 0.6, // lower bed; final loudness is mastered after download (master.js)
        effect: 'fadeOut' },
        start: 0, length: total,
      }],
    });
  }

  const payload = {
    timeline: { background: '#000000', tracks },
    output: { format: 'mp4', size: { width: 1080, height: 1920 }, fps: 30 },
  };

  return {
    edit: payload,
    meta: {
      provider: 'shotstack', total, segmentCount: videoClips.length, approximations,
      // beat_markers / shot ids / QC stay out of the Shotstack payload
      omitted: ['beat_markers', 'shot_id', 'qc'],
    },
  };
}


function sanitizeShotstackBody(json) {
  if (json == null) return json;
  const s = JSON.stringify(json, (k, v) => {
    if (typeof v === 'string' && /^https?:\/\//i.test(v)) return v.split('?')[0];
    if (/key|secret|token|authorization/i.test(String(k))) return '[redacted]';
    return v;
  });
  try { return JSON.parse(s); } catch { return { raw: String(s).slice(0, 1200) }; }
}

function formatShotstackError(json, text, statusText) {
  const resp = json && json.response;
  const parts = [];
  if (json && json.message && json.message !== 'Bad Request') parts.push(String(json.message));
  if (resp && typeof resp === 'object') {
    if (resp.message) parts.push(String(resp.message));
    for (const e of resp.errors || []) parts.push(e.message || e.code || JSON.stringify(e));
  } else if (typeof resp === 'string') parts.push(resp);
  if (!parts.length) parts.push(typeof text === 'string' && text ? text.slice(0, 800) : (statusText || 'Bad Request'));
  return parts.join(' — ').replace(/https?:\/\/[^\s"]+/g, u => u.split('?')[0]).slice(0, 1200);
}

function createClient({ env = process.env, fetchImpl } = {}) {
  const key = String(env.SHOTSTACK_API_KEY || '').trim();
  if (!key) throw new Error('SHOTSTACK_API_KEY is required');
  const { version, base } = apiBase(env);
  const fetchFn = fetchImpl || globalThis.fetch;
  if (!fetchFn) throw new Error('fetch is not available');
  const timeoutMs = Math.max(10_000, +(env.SHOTSTACK_TIMEOUT_MS || 300_000) || 300_000);
  const pollMs = Math.max(500, +(env.SHOTSTACK_POLL_MS || 2500) || 2500);

  async function request(method, urlPath, body) {
    const res = await fetchFn(`${base}${urlPath}`, {
      method,
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'x-api-key': key,
      },
      body: body != null ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json;
    try { json = text ? JSON.parse(text) : {}; } catch { json = { raw: text }; }
    if (!res.ok) {
      const err = new Error(`Shotstack ${method} ${urlPath} failed (${res.status}): ${formatShotstackError(json, text, res.statusText)}`);
      err.status = res.status;
      err.body = sanitizeShotstackBody(json);
      throw err;
    }
    return json;
  }

  async function submit(editPayload) {
    const json = await request('POST', '/render', editPayload);
    const id = json?.response?.id;
    if (!id) throw new Error('Shotstack submit returned no render id');
    return { id, raw: json };
  }

  async function status(renderId) {
    const json = await request('GET', `/render/${encodeURIComponent(renderId)}`);
    const r = json.response || {};
    return {
      id: r.id || renderId,
      status: r.status,
      url: r.url || null,
      error: r.error || r.message || null,
      raw: json,
    };
  }

  /**
   * Poll until done/failed. Does not re-submit.
   * @param {string} renderId
   * @param {{ onTick?: Function, signal?: { aborted?: boolean } }} [opts]
   */
  async function waitForRender(renderId, opts = {}) {
    const started = Date.now();
    let last;
    while (Date.now() - started < timeoutMs) {
      if (opts.signal?.aborted) throw new Error('Shotstack poll aborted');
      last = await status(renderId);
      if (opts.onTick) opts.onTick(last);
      if (last.status === 'done') {
        if (!last.url) throw new Error('Shotstack render done but no url');
        return last;
      }
      if (last.status === 'failed') {
        throw new Error(`Shotstack render failed: ${last.error || 'unknown error'}`);
      }
      await new Promise(r => setTimeout(r, pollMs));
    }
    throw new Error(`Shotstack render timed out after ${timeoutMs}ms (last status: ${last?.status || 'n/a'})`);
  }

  async function downloadToFile(url, dest) {
    const res = await fetchFn(url);
    if (!res.ok) throw new Error(`Failed to download Shotstack output (${res.status})`);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const body = res.body;
    if (body && typeof body.pipe === 'function') {
      await pipeline(body, fs.createWriteStream(dest));
    } else if (body && typeof Readable.fromWeb === 'function') {
      await pipeline(Readable.fromWeb(body), fs.createWriteStream(dest));
    } else {
      const buf = Buffer.from(await res.arrayBuffer());
      fs.writeFileSync(dest, buf);
    }
    return dest;
  }

  return { version, base, submit, status, waitForRender, downloadToFile, timeoutMs, pollMs };
}

function strictMode(env = process.env) {
  return /^(1|true|yes)$/i.test(String(env.SHOTSTACK_STRICT || ''));
}

module.exports = {
  TRANSITION_MAP,
  ZONES,
  timelineLayout,
  resolveProvider,
  apiBase,
  segmentTimelineDuration,
  buildEditPayload,
  createClient,
  strictMode, formatShotstackError, sanitizeShotstackBody,
};

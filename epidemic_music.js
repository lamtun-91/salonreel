'use strict';
// Maps Epidemic Sound search/beats/highlights into SalonReel's music shape: bpm, drop_s, duration_s, beat timestamps.
// Gated by MUSIC_SOURCE=epidemic (default mixkit). Mixkit is the fallback if Epidemic errors.
const fs = require('fs'), path = require('path');
const C = require('./epidemic_client');

const DEFAULT_CATALOG = path.join(__dirname, 'data', 'epidemic', 'catalog.json');
const DEFAULT_CACHE = path.join(__dirname, 'data', 'epidemic', 'cache');
const SHIPPED_CATALOG = path.join(__dirname, 'epidemic_catalog.json');

function catalogPath(env = process.env) { return env.EPIDEMIC_CATALOG || DEFAULT_CATALOG; }
function cacheDir(env = process.env) { return env.EPIDEMIC_CACHE_DIR || DEFAULT_CACHE; }

let _shipped;
function loadShipped() {
  if (_shipped) return _shipped;
  try { _shipped = JSON.parse(fs.readFileSync(SHIPPED_CATALOG, 'utf8')); }
  catch { _shipped = { tracks: [] }; }
  return _shipped;
}

// Runtime catalog (EPIDEMIC_CATALOG) isolates tests. Production merges the shipped 30-track metadata catalog.
function loadCatalog(env = process.env) {
  let runtime = { tracks: [] };
  try { runtime = JSON.parse(fs.readFileSync(catalogPath(env), 'utf8')); } catch {}
  if (env.EPIDEMIC_CATALOG) return runtime;
  const by = {};
  for (const t of (loadShipped().tracks || [])) by[t.id] = t;
  for (const t of (runtime.tracks || [])) by[t.id] = { ...by[t.id], ...t };
  return { tracks: Object.values(by) };
}
function saveCatalog(cat, env = process.env) {
  const f = catalogPath(env);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify(cat, null, 2));
  return cat;
}

function artistsOf(t) {
  const a = [].concat(t.mainArtists || t.artists || []).concat(t.featuredArtists || []);
  return a.map(x => (typeof x === 'string' ? x : x?.name)).filter(Boolean);
}
function moodsOf(t) { return (t.moods || []).map(m => m.id || m.name || m).filter(Boolean); }
function genresOf(t) { return (t.genres || []).map(g => g.id || g.name || g).filter(Boolean); }

function pickHighlight(highlights, prefer = 18) {
  const arr = Array.isArray(highlights) ? highlights : highlights?.highlights || [];
  if (!arr.length) return null;
  return arr.find(h => +h.duration === prefer) || arr[0];
}

// Keep Epidemic beats as {t, pos} (pos 1 = downbeat) plus downbeats_s.
function parseBeats(beats) {
  const arr = Array.isArray(beats) ? beats : beats?.beats || [];
  return arr.map(b => {
    if (typeof b === 'number') return { t: +b, pos: 0 };
    const t = +(b.t != null ? b.t : b.time);
    const pos = +((b.pos != null ? b.pos : b.value) || 0);
    return { t, pos };
  }).filter(b => Number.isFinite(b.t)).sort((a, b) => a.t - b.t);
}
function beatsSeconds(beats) { return parseBeats(beats).map(b => b.t); }
function downbeatsOf(beats) { return parseBeats(beats).filter(b => b.pos === 1).map(b => b.t); }

const ms = t => Math.round(+t * 1000) / 1000;

// Highlight-start fallback: snap to a nearby downbeat.
function highlightDrop({ highlights, beats, preferDuration = 18 } = {}) {
  const h = pickHighlight(highlights, preferDuration);
  const start = h != null ? (+h.from) / 1000 : null;
  const downs = downbeatsOf(beats);
  if (start == null) return downs[0] != null ? ms(downs[0]) : null;
  if (!downs.length) return ms(start);
  const after = downs.find(t => t >= start - 0.05);
  if (after != null && after - start <= 1.5) return ms(after);
  const closest = downs.reduce((a, b) => Math.abs(b - start) < Math.abs(a - start) ? b : a, downs[0]);
  if (Math.abs(closest - start) <= 1.5) return ms(closest);
  return ms(start);
}

// Radix-2 in-place FFT (real+imag). n must be a power of 2.
function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { const tr = re[i]; re[i] = re[j]; re[j] = tr; const ti = im[i]; im[i] = im[j]; im[j] = ti; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = -2 * Math.PI / len, wRe = Math.cos(ang), wIm = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const ur = re[i + k], ui = im[i + k], vr = re[i + k + len / 2] * cr - im[i + k + len / 2] * ci, vi = re[i + k + len / 2] * ci + im[i + k + len / 2] * cr;
        re[i + k] = ur + vr; im[i + k] = ui + vi; re[i + k + len / 2] = ur - vr; im[i + k + len / 2] = ui - vi;
        const ncr = cr * wRe - ci * wIm; ci = cr * wIm + ci * wRe; cr = ncr;
      }
    }
  }
}

// STFT band envelopes (matches the beat-diagnosis drop script: n_fft=2048, hop=512, bass < 200 Hz).
function stftBands(y, sr = 22050, nFft = 2048, hop = 512) {
  const n = 1 + Math.floor(Math.max(0, y.length - nFft) / hop);
  const tot = new Float64Array(n), low = new Float64Array(n), tt = new Float64Array(n);
  const win = new Float64Array(nFft);
  for (let i = 0; i < nFft; i++) win[i] = 0.5 * (1 - Math.cos(2 * Math.PI * i / (nFft - 1)));
  const kLow = Math.floor(200 * nFft / sr); // bins with freq < 200 Hz, exclusive of the 200 Hz edge ~ 18
  for (let i = 0; i < n; i++) {
    const re = new Float64Array(nFft), im = new Float64Array(nFft);
    const off = i * hop;
    for (let j = 0; j < nFft; j++) re[j] = ((y[off + j] || 0) * win[j]);
    fft(re, im);
    let sAll = 0, sLow = 0;
    const last = nFft / 2;
    for (let k = 0; k <= last; k++) {
      const p = re[k] * re[k] + im[k] * im[k];
      sAll += p; if (k * sr / nFft < 200) sLow += p;
    }
    tot[i] = Math.sqrt(sAll); low[i] = Math.sqrt(sLow); tt[i] = off / sr;
  }
  return { tt, tot, low, sr, hop, nFft };
}

function meanRange(tt, x, a, b) {
  let i = 0, j = tt.length;
  while (i < tt.length && tt[i] < a) i++;
  while (j > i && tt[j - 1] >= b) j--;
  if (j <= i) return NaN;
  let s = 0; for (let k = i; k < j; k++) s += x[k];
  return s / (j - i);
}

function loadPcm(file, sr = 22050) {
  const { spawnSync } = require('child_process');
  const r = spawnSync('ffmpeg', ['-v', 'error', '-i', file, '-ac', '1', '-ar', String(sr), '-f', 'f32le', '-'], { maxBuffer: 80 << 20, encoding: 'buffer' });
  if (r.status !== 0) throw new Error('ffmpeg pcm failed: ' + String(r.stderr || r.status).slice(0, 200));
  return new Float32Array(r.stdout.buffer, r.stdout.byteOffset, Math.floor(r.stdout.length / 4));
}

// Downbeat in/near the highlight window with the biggest 2-bar bass+total energy rise vs the previous 2 bars.
// Search starts 2 bars before highlight start so a jump just before the tagged highlight is visible.
function energyDrop({ file, samples, beats, highlights, preferDuration = 18, sr = 22050 } = {}) {
  const parsed = parseBeats(beats);
  const downs = parsed.filter(b => b.pos === 1).map(b => b.t);
  if (downs.length < 5) return null;
  let bands = samples && samples.tt && samples.tot && samples.low ? samples : null;
  if (!bands) {
    let y = samples && (samples.y || samples.pcm);
    if (!y && file && fs.existsSync(file)) {
      try { y = loadPcm(file, sr); } catch { return null; }
    }
    if (!y || !y.length) return null;
    bands = stftBands(y, samples?.sr || sr);
  }
  const { tt, tot, low } = bands;
  const bar = downs.slice(1).reduce((a, t, i) => a + (t - downs[i]), 0) / Math.max(1, downs.length - 1);
  const h = pickHighlight(highlights, preferDuration);
  const h0 = h != null ? (+h.from) / 1000 : downs[2];
  const h1 = h != null ? (+h.to) / 1000 : downs[downs.length - 1];
  const win0 = h0 - 2 * bar, win1 = h1;
  const meanTot = tot.reduce((a, b) => a + b, 0) / (tot.length || 1);
  const meanLow = low.reduce((a, b) => a + b, 0) / (low.length || 1);
  const nov = (d) => {
    let k = downs.findIndex((t, i) => t >= d - 0.01 || i === downs.length - 1);
    while (k < downs.length && downs[k] < d - 0.01) k++;
    k = downs.reduce((a, t, i) => Math.abs(t - d) < Math.abs(downs[a] - d) ? i : a, 0);
    if (k < 2 || k + 2 >= downs.length) return null;
    const a = downs[k - 2], b = downs[k], c = downs[Math.min(downs.length - 1, k + 2)];
    const r = (x, m) => { const pre = meanRange(tt, x, a, b), post = meanRange(tt, x, b, c); if (!Number.isFinite(pre) || !Number.isFinite(post)) return null; return (post - pre) / ((m || 1e-9)); };
    const rt = r(tot, meanTot), rl = r(low, meanLow);
    if (rt == null || rl == null) return null;
    return { total: rt, bass: rl, score: rt + rl };
  };
  let best = null;
  for (const d of downs) {
    if (d < win0 - 0.01 || d > win1 + 0.01) continue;
    const n = nov(d); if (!n) continue;
    if (!best || n.score > best.score) best = { t: d, ...n };
  }
  return best ? { t: ms(best.t), score: best.score, total: best.total, bass: best.bass, fallback: false } : null;
}

function dropFrom(opts = {}) {
  const energy = (opts.file || opts.samples) ? energyDrop(opts) : null;
  if (energy && energy.t != null) return energy.t;
  return highlightDrop(opts);
}

function toTrack(raw, extras = {}) {
  const id = raw.id;
  const parsed = extras.beats ? parseBeats(extras.beats) : (Array.isArray(extras.beats_meta) ? parseBeats(extras.beats_meta) : (extras.beats_s || []).map(t => ({ t, pos: 0 })));
  const beats_s = parsed.length ? parsed.map(b => b.t) : beatsSeconds(extras.beats);
  const downbeats_s = parsed.some(b => b.pos === 1) ? parsed.filter(b => b.pos === 1).map(b => b.t) : (extras.downbeats_s || []);
  const highlights = extras.highlights || null;
  const file = extras.file || path.join(cacheDir(extras.env), id + '.mp3');
  const fileExists = fs.existsSync(file) || (extras.file && fs.existsSync(extras.file));
  const resolvedFile = fs.existsSync(file) ? file : (extras.file && fs.existsSync(extras.file) ? extras.file : file);
  const dropOpts = { highlights, beats: parsed.length ? parsed : (extras.beats || beats_s.map(t => ({ t, pos: 1 }))), preferDuration: extras.preferDuration || 18, file: fileExists ? resolvedFile : null, samples: extras.samples };
  const drop_s = extras.drop_s != null ? extras.drop_s : dropFrom(dropOpts);
  const drop_s_highlight = highlightDrop(dropOpts);
  return {
    id,
    label: raw.title || id,
    name: raw.title || id,
    title: raw.title || id,
    artist: artistsOf(raw).join(', ') || 'Epidemic Sound',
    mood: extras.mood || (moodsOf(raw)[0] || 'epidemic'),
    moodLabel: extras.moodLabel || extras.mood || 'Epidemic Sound',
    bpm: +raw.bpm || 100,
    drop_s,
    drop_s_highlight,
    duration_s: +raw.length || +raw.duration_s || 0,
    beats: parsed,
    beats_s,
    downbeats_s,
    highlights: (Array.isArray(highlights) ? highlights : highlights?.highlights) || [],
    has_beats: beats_s.length > 0,
    has_highlights: !!(Array.isArray(highlights) ? highlights : highlights?.highlights || []).length,
    preview_url: extras.preview_url || null,
    link: extras.link || `https://www.epidemicsound.com/track/${id}/`,
    source: 'epidemic',
    hasVocals: !!raw.hasVocals,
    isPreviewOnly: raw.isPreviewOnly === true,
    genres: genresOf(raw),
    moods: moodsOf(raw),
    file: resolvedFile,
    vocals: raw.vocalType || (raw.hasVocals ? 'vocals' : 'none'),
    license: 'Epidemic Sound Partner API (prototype; not for production or sublicensing)',
  };
}

function trackById(id, env = process.env) {
  const cat = loadCatalog(env);
  const hit = (cat.tracks || []).find(t => t.id === id);
  if (hit) return hit;
  const sl = (loadShortlists().shortlists || {});
  for (const [mood, obj] of Object.entries(sl)) {
    const t = (obj.tracks || []).find(x => x.id === id);
    if (t) return toTrack({ id: t.id, title: t.title, bpm: t.bpm, length: t.duration_s, mainArtists: t.artist ? [t.artist] : [], hasVocals: t.hasVocals, moods: t.moods }, { env, drop_s: t.drop_s, mood, moodLabel: mood[0].toUpperCase() + mood.slice(1) });
  }
  return null;
}
function has(id, env = process.env) { return !!trackById(id, env); }
function upsert(track, env = process.env) {
  const cat = loadCatalog(env);
  cat.tracks = cat.tracks || [];
  const i = cat.tracks.findIndex(t => t.id === track.id);
  if (i >= 0) cat.tracks[i] = { ...cat.tracks[i], ...track };
  else cat.tracks.push(track);
  saveCatalog(cat, env);
  return track;
}

async function enrich(raw, { env = process.env, fetchImpl, preferDuration = 18 } = {}) {
  const id = raw.id;
  const [beatsBody, hiBody] = await Promise.all([
    C.beats(id, { env, fetchImpl }).catch(e => ({ _error: e.message, status: e.status })),
    C.highlights(id, [preferDuration, 25], { env, fetchImpl }).catch(e => ({ _error: e.message, status: e.status })),
  ]);
  const beatsOk = !beatsBody?._error;
  const hiOk = !hiBody?._error;
  const t = toTrack(raw, {
    env, beats: beatsOk ? beatsBody : [], highlights: hiOk ? hiBody : [], preferDuration,
  });
  if (!beatsOk) t.beats_error = beatsBody._error;
  if (!hiOk) t.highlights_error = hiBody._error;
  return t;
}


const SHORTLISTS_FILE = path.join(__dirname, 'epidemic_shortlists.json');
function loadShortlists() {
  try { return JSON.parse(fs.readFileSync(SHORTLISTS_FILE, 'utf8')); } catch { return { shortlists: {} }; }
}
function listPickerTracks(env = process.env) {
  const sl = loadShortlists().shortlists || {};
  const byId = {};
  for (const [mood, obj] of Object.entries(sl)) {
    for (const t of (obj.tracks || [])) {
      const rec = byId[t.id] || { id: t.id, label: t.title, name: t.title, artist: t.artist, bpm: t.bpm, drop_s: t.drop_s ?? null, duration_s: t.duration_s, moods: [], mood: mood, moodLabel: mood[0].toUpperCase() + mood.slice(1), source: 'epidemic', pin: !!t.pin };
      if (!rec.moods.includes(mood)) rec.moods.push(mood);
      if (t.pin) rec.pin = true;
      byId[t.id] = rec;
    }
  }
  // Prefer catalog records when we have enriched drop_s / beats.
  const cat = loadCatalog(env);
  for (const t of (cat.tracks || [])) {
    if (byId[t.id]) {
      byId[t.id] = { ...byId[t.id], ...t, moods: byId[t.id].moods, name: t.name || t.title || byId[t.id].name, label: t.label || t.title || byId[t.id].label, drop_s: t.drop_s ?? byId[t.id].drop_s };
    }
  }
  return Object.values(byId);
}
function shortlistRaw(id) {
  const sl = loadShortlists().shortlists || {};
  for (const obj of Object.values(sl)) {
    const t = (obj.tracks || []).find(x => x.id === id);
    if (t) return t;
  }
  return null;
}
function r2Key(id) { return 'projects/library/music/epidemic/' + id + '.mp3'; }
function r2LedgerKey() { return 'projects/library/music/epidemic/ledger.json'; }
function r2MetaKey(id) { return 'projects/library/music/epidemic/meta/' + id + '.json'; }

function hasBeatData(t) {
  if (!t) return false;
  const beats = t.beats || t.beats_s || [];
  const downs = t.downbeats_s || (Array.isArray(t.beats) ? t.beats.filter(b => b && b.pos === 1) : []);
  return beats.length >= 8 && downs.length >= 2;
}

function slimMeta(t) {
  if (!t) return t;
  const { file, preview_url, link, ...rest } = t;
  return rest;
}

async function fileAvailable(id, { env = process.env, storage } = {}) {
  const dest = path.join(cacheDir(env), String(id) + '.mp3');
  if (fs.existsSync(dest) && fs.statSync(dest).size > 1000) return true;
  try {
    const st = storage || require('./storage');
    if (await st.exists(r2Key(id))) return true;
  } catch {}
  return false;
}

// Free beats/highlights only (never download). Uses shipped catalog, then R2 meta, then the API when a key is present.
async function ensureEnriched(trackId, { env = process.env, fetchImpl, storage } = {}) {
  const id = String(trackId || '');
  if (!id || id === 'none') return null;
  let t = trackById(id, env);
  if (hasBeatData(t)) {
    try {
      const st = storage || require('./storage');
      if (!(await st.exists(r2MetaKey(id)).catch(() => false))) await st.putJSON(r2MetaKey(id), slimMeta(t));
    } catch {}
    return t;
  }
  const st = storage || require('./storage');
  try {
    if (await st.exists(r2MetaKey(id))) {
      const remote = await st.getJSON(r2MetaKey(id));
      if (hasBeatData(remote)) { upsert(remote, env); return trackById(id, env) || remote; }
    }
  } catch {}
  if (!C.hasKey(env)) return t || null;
  const sl = shortlistRaw(id) || {};
  const raw = t || { id, title: sl.title, bpm: sl.bpm, length: sl.duration_s, mainArtists: sl.artist ? [sl.artist] : [], hasVocals: sl.hasVocals, moods: sl.moods };
  const enriched = await enrich(raw, { env, fetchImpl });
  if (sl.drop_s != null) enriched.drop_s = sl.drop_s;
  else if (t && t.drop_s != null) enriched.drop_s = t.drop_s;
  upsert(enriched, env);
  try { await st.putJSON(r2MetaKey(id), slimMeta(enriched)); } catch {}
  return enriched;
}

// Resolve a cached mp3: local file, then R2 (projects/library/music/epidemic/{id}.mp3), then download once (never re-download).
// Throws EpidemicError download_cap when the count would reach DOWNLOAD_HARD_MAX (~19, stop before 20).
async function ensureCached(trackId, { env = process.env, fetchImpl, storage } = {}) {
  const id = String(trackId || '');
  if (!id || id === 'none') return null;
  const dest = path.join(cacheDir(env), id + '.mp3');
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  if (fs.existsSync(dest) && fs.statSync(dest).size > 1000) return dest;
  const st = storage || require('./storage');
  const key = r2Key(id);
  try {
    if (await st.exists(key)) {
      await st.getFile(key, dest);
      if (fs.existsSync(dest) && fs.statSync(dest).size > 1000) return dest;
    }
  } catch (e) { /* R2 optional */ }
  if (!C.canDownload(1, env)) throw new C.EpidemicError(`Epidemic download cap reached (${C.DOWNLOAD_HARD_MAX} hard max; stop before ~20)`, { code: 'download_cap', status: 429 });
  await C.downloadToFile(id, dest, { env, fetchImpl });
  try { await st.putFile(key, dest, 'audio/mpeg'); } catch {}
  try {
    const led = C.readLedger(env);
    if (st.R2 || (await st.exists(r2LedgerKey()).catch(() => false))) await st.putJSON(r2LedgerKey(), led);
  } catch {}
  return dest;
}

async function syncLedgerFromR2(env = process.env, storage) {
  const st = storage || require('./storage');
  try {
    if (!(await st.exists(r2LedgerKey()))) return C.readLedger(env);
    const remote = await st.getJSON(r2LedgerKey());
    const local = C.readLedger(env);
    if ((remote.count || 0) >= (local.count || 0)) C.writeLedger(remote, env);
    return C.readLedger(env);
  } catch { return C.readLedger(env); }
}

module.exports = {
  catalogPath, cacheDir, loadCatalog, saveCatalog, trackById, has, upsert,
  artistsOf, moodsOf, genresOf, pickHighlight, parseBeats, beatsSeconds, downbeatsOf, highlightDrop, energyDrop, dropFrom, stftBands, toTrack, enrich,
  loadShortlists, listPickerTracks, shortlistRaw, ensureCached, syncLedgerFromR2, r2Key, r2MetaKey,
  loadShipped, hasBeatData, slimMeta, fileAvailable, ensureEnriched, SHIPPED_CATALOG
};

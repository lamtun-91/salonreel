'use strict';
// Maps Epidemic Sound search/beats/highlights into SalonReel's music shape: bpm, drop_s, duration_s, beat timestamps.
// Gated by MUSIC_SOURCE=epidemic (default mixkit). Prototype only; production stays on Mixkit.
const fs = require('fs'), path = require('path');
const C = require('./epidemic_client');

const DEFAULT_CATALOG = path.join(__dirname, 'data', 'epidemic', 'catalog.json');
const DEFAULT_CACHE = path.join(__dirname, 'data', 'epidemic', 'cache');

function catalogPath(env = process.env) { return env.EPIDEMIC_CATALOG || DEFAULT_CATALOG; }
function cacheDir(env = process.env) { return env.EPIDEMIC_CACHE_DIR || DEFAULT_CACHE; }

function loadCatalog(env = process.env) {
  try { return JSON.parse(fs.readFileSync(catalogPath(env), 'utf8')); } catch { return { tracks: [] }; }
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

// drop_s: start of the highlight window, snapped to a nearby downbeat when beats are available.
function dropFrom({ highlights, beats, preferDuration = 18 } = {}) {
  const h = pickHighlight(highlights, preferDuration);
  const start = h != null ? (+h.from) / 1000 : null;
  const times = (Array.isArray(beats) ? beats : beats?.beats || []).map(b => ({ time: +b.time, value: +b.value }));
  const downs = times.filter(b => b.value === 1).map(b => b.time);
  if (start == null) return downs[0] != null ? downs[0] : null;
  if (!downs.length) return start;
  const after = downs.find(t => t >= start - 0.05);
  if (after != null && after - start <= 1.5) return Math.round(after * 1000) / 1000;
  const closest = downs.reduce((a, b) => Math.abs(b - start) < Math.abs(a - start) ? b : a, downs[0]);
  if (Math.abs(closest - start) <= 1.5) return Math.round(closest * 1000) / 1000;
  return Math.round(start * 1000) / 1000;
}

function beatsSeconds(beats) {
  const arr = Array.isArray(beats) ? beats : beats?.beats || [];
  return arr.map(b => +b.time).filter(t => Number.isFinite(t)).sort((a, b) => a - b);
}

function toTrack(raw, extras = {}) {
  const id = raw.id;
  const beats_s = extras.beats_s || beatsSeconds(extras.beats);
  const highlights = extras.highlights || null;
  const drop_s = extras.drop_s != null ? extras.drop_s : dropFrom({ highlights, beats: extras.beats || beats_s.map(time => ({ time, value: 1 })) });
  const file = extras.file || path.join(cacheDir(extras.env), id + '.mp3');
  return {
    id,
    label: raw.title || id,
    name: raw.title || id,
    title: raw.title || id,
    artist: artistsOf(raw).join(', ') || 'Epidemic Sound',
    mood: extras.mood || (moodsOf(raw)[0] || 'epidemic'),
    moodLabel: extras.moodLabel || extras.mood || 'Epidemic Sound',
    bpm: +raw.bpm || 100,
    drop_s: drop_s,
    duration_s: +raw.length || +raw.duration_s || 0,
    beats_s,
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
    file: fs.existsSync(file) ? file : (extras.file && fs.existsSync(extras.file) ? extras.file : file),
    vocals: raw.vocalType || (raw.hasVocals ? 'vocals' : 'none'),
    license: 'Epidemic Sound Partner API (prototype; not for production or sublicensing)',
  };
}

function trackById(id, env = process.env) {
  const cat = loadCatalog(env);
  return (cat.tracks || []).find(t => t.id === id) || null;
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

module.exports = {
  catalogPath, cacheDir, loadCatalog, saveCatalog, trackById, has, upsert,
  artistsOf, moodsOf, genresOf, pickHighlight, dropFrom, beatsSeconds, toTrack, enrich
};

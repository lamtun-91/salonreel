// Licensed music library (Mixkit Stock Music Free License; see music/manifest.json for per-track source + licence).
// Optional Epidemic Sound source: MUSIC_SOURCE=epidemic (default mixkit). Mixkit remains the fallback if Epidemic errors.
'use strict';
const fs = require('fs'), path = require('path');
const DIR = path.join(__dirname, 'music');
const manifest = JSON.parse(fs.readFileSync(path.join(DIR, 'manifest.json'), 'utf8'));
const ES = require('./epidemic_music');
const MOOD_LABEL = { warm: 'Warm & confident', luxe: 'Luxe & velvet', upbeat: 'Upbeat pop', chill: 'Chill', edgy: 'Edgy', edm: 'EDM' };
const TRACKS = {};
for (const t of manifest.tracks) {
  const salonMoods = ({ luxe: ['luxe'], chill: ['luxe', 'minimal'], warm: ['luxe', 'minimal'], upbeat: ['fun'], edm: ['fun'], edgy: ['fun'] })[t.mood] || [];
  TRACKS[t.id] = { label: `${t.label} · ${MOOD_LABEL[t.mood] || t.mood}`, name: t.label, mood: t.mood, moodLabel: MOOD_LABEL[t.mood] || t.mood,
    moods: salonMoods, bpm: t.bpm, drop_s: t.drop_s, duration_s: t.duration_s, beat_offset_s: t.beat_offset_s || 0,
    file: path.join(__dirname, t.file), ext: path.extname(t.file).slice(1),
    title: t.title, artist: t.artist, license: t.license, source_url: t.source_url };
}
TRACKS.none = { label: 'No music', name: 'No music', mood: 'none', moodLabel: 'No music', moods: [], bpm: 100 };
// retired ffmpeg-synth placeholders -> closest real track (old projects keep working)
const LEGACY = { velvet: 'velvet-house', glow: 'one-more-dance', silk: 'green-chair' };
const DEFAULT = 'velvet-house';
const C = require('./epidemic_client');
const source = (env = process.env) => String(env.MUSIC_SOURCE || 'mixkit').toLowerCase() === 'epidemic' ? 'epidemic' : 'mixkit';
function epidemicPins() {
  const sl = (ES.loadShortlists().shortlists || {});
  const pins = {};
  for (const [mood, obj] of Object.entries(sl)) {
    const pin = (obj.tracks || []).find(t => t.pin) || (obj.tracks || [])[0];
    if (pin) pins[String(mood).toLowerCase()] = pin.id;
  }
  return pins;
}
function defaultTrack(mood, env = process.env) {
  if (source(env) !== 'epidemic') return DEFAULT;
  const pins = epidemicPins();
  const m = String(mood || 'luxe').toLowerCase();
  return pins[m] || pins.luxe || DEFAULT;
}
function defaultTracks(env = process.env) {
  if (source(env) !== 'epidemic') return { luxe: DEFAULT, fun: DEFAULT, minimal: DEFAULT };
  const pins = epidemicPins();
  return { luxe: pins.luxe || DEFAULT, fun: pins.fun || DEFAULT, minimal: pins.minimal || DEFAULT };
}
const epidemicOf = id => (id && id !== 'none') ? ES.trackById(id) : null;
const resolve = id => TRACKS[id] ? id : (LEGACY[id] || (epidemicOf(id) ? id : DEFAULT));
function record(id) {
  if (id === 'none') return TRACKS.none;
  if (TRACKS[id] || LEGACY[id]) return TRACKS[resolve(id)];
  return epidemicOf(id) || TRACKS[DEFAULT];
}
const fileFor = id => { const t = record(id); return t && t.file && fs.existsSync(t.file) ? t.file : null; };
const bpmFor = id => record(id)?.bpm || 100;
const dropFor = id => record(id)?.drop_s ?? null;
// Epidemic beats as {t, pos} (pos 1 = downbeat). Output times are track time minus musicOffset. Mixkit returns null.
const ms = t => Math.round(+t * 1000) / 1000;
function epidemicRecord(id) {
  return epidemicOf(id) || (TRACKS[resolve(id)] && (TRACKS[resolve(id)].beats_s || TRACKS[resolve(id)].beats) ? TRACKS[resolve(id)] : null);
}
function syntheticBeats(bpm, offset, duration) {
  const p = 60 / (+bpm || 100);
  let t0 = +offset || 0;
  if (t0 >= p) t0 = t0 % p;
  const end = Math.max(+duration || 60, 8) + 2;
  const out = [];
  let i = 0, t = t0;
  while (t <= end + 1e-9) {
    out.push({ t: ms(t), pos: (i % 4 === 0) ? 1 : 0 });
    t += p; i++;
  }
  return out.length >= 2 ? out : null;
}
function beatsMetaFor(id) {
  const t = epidemicRecord(id);
  if (t) {
    if (Array.isArray(t.beats) && t.beats.length) return t.beats.map(b => ({ t: +(b.t != null ? b.t : b.time), pos: +((b.pos != null ? b.pos : b.value) || 0) }));
    const downs = new Set(t.downbeats_s || []);
    const times = t.beats_s || [];
    if (times.length) return times.map(x => ({ t: +x, pos: downs.has(+x) || downs.has(ms(+x)) ? 1 : 0 }));
  }
  const rec = (id && id !== 'none' && (TRACKS[id] || TRACKS[resolve(id)])) ? TRACKS[resolve(id)] : null;
  if (rec && rec.bpm) return syntheticBeats(rec.bpm, rec.beat_offset_s || 0, rec.duration_s || 60);
  return null;
}
function shiftBeats(arr, total, musicOffset = 0) {
  if (!arr || arr.length < 2) return null;
  const off = +musicOffset || 0;
  const out = arr.map(b => ms((typeof b === 'number' ? b : b.t) - off)).filter(b => b >= -0.005 && b <= (+total || 0) + 0.05).map(b => b < 0 ? 0 : b);
  return out.length >= 2 ? out : null;
}
function beatsFor(id, total, musicOffset = 0) {
  const meta = beatsMetaFor(id);
  const times = meta ? meta.map(b => b.t) : null;
  return shiftBeats(times, total, musicOffset);
}
function downbeatsFor(id, total, musicOffset = 0) {
  const meta = beatsMetaFor(id);
  const downs = meta ? meta.filter(b => b.pos === 1).map(b => b.t) : (epidemicRecord(id)?.downbeats_s || null);
  if (!downs || downs.length < 1) return null;
  const off = +musicOffset || 0;
  const out = downs.map(b => ms(b - off)).filter(b => b >= -0.005 && b <= (+total || 0) + 0.05).map(b => b < 0 ? 0 : b);
  return out.length ? out : null;
}
// Pick the track that will actually play so edit planning matches the render.
// Epidemic pins are used when the file is cached (local/R2) or a key is present to download at render.
// Otherwise plan (and render) the Mixkit default so beat reports stay consistent.
async function resolvePlayable(id, { mood, env = process.env, storage, fetchImpl } = {}) {
  if (!id || id === 'none') return { track: 'none', file: null, fallback: false };
  if (TRACKS[id] || LEGACY[id]) {
    const tid = resolve(id);
    return { track: tid, file: fileFor(tid), fallback: false };
  }
  if (source(env) === 'epidemic') {
    try { await ES.ensureEnriched(id, { env, storage, fetchImpl }); } catch {}
    const available = await ES.fileAvailable(id, { env, storage }).catch(() => false);
    if (available || C.hasKey(env)) return { track: id, file: fileFor(id), fallback: false };
    return { track: DEFAULT, file: fileFor(DEFAULT), fallback: true, requested: id, reason: 'no_key' };
  }
  const tid = resolve(id);
  return { track: tid, file: fileFor(tid), fallback: false };
}

// Storage key for the shared library copy (must pass storage.safeKey, which only allows projects/<id>/...)
const storageKey = id => 'projects/library/music/' + require('path').basename(fileFor(id) || (resolve(id) + '.m4a'));
function listTracks() {
  if (source() === 'epidemic') {
    const rows = ES.listPickerTracks();
    const none = { id: 'none', label: 'No music', name: 'No music', mood: 'none', moodLabel: 'No music', moods: [], bpm: null, drop_s: null };
    return [none, ...rows];
  }
  return Object.entries(TRACKS).map(([k, v]) => ({ id: k, label: v.label, name: v.name, mood: v.mood, moodLabel: v.moodLabel, moods: v.moods || [], bpm: v.bpm, drop_s: v.drop_s ?? null }));
}
function orderForMood(tracks, mood) {
  const m = String(mood || '').toLowerCase();
  const none = tracks.filter(t => t.id === 'none');
  const match = tracks.filter(t => t.id !== 'none' && (t.moods || []).map(x => String(x).toLowerCase()).includes(m));
  const rest = tracks.filter(t => t.id !== 'none' && !match.includes(t));
  return { none, match, rest };
}
module.exports = { storageKey, manifest, TRACKS, LEGACY, DEFAULT, MOOD_LABEL, resolve, fileFor, bpmFor, dropFor, beatsFor, beatsMetaFor, downbeatsFor, source, listTracks, orderForMood, defaultTrack, defaultTracks, epidemicPins, resolvePlayable, syntheticBeats };


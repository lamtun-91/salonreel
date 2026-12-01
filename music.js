// Licensed music library (Mixkit Stock Music Free License; see music/manifest.json for per-track source + licence).
// Optional Epidemic Sound prototype: MUSIC_SOURCE=epidemic (default mixkit). Production stays on Mixkit; never enable on Render.
'use strict';
const fs = require('fs'), path = require('path');
const DIR = path.join(__dirname, 'music');
const manifest = JSON.parse(fs.readFileSync(path.join(DIR, 'manifest.json'), 'utf8'));
const ES = require('./epidemic_music');
const MOOD_LABEL = { warm: 'Warm & confident', luxe: 'Luxe & velvet', upbeat: 'Upbeat pop', chill: 'Chill', edgy: 'Edgy', edm: 'EDM' };
const TRACKS = {};
for (const t of manifest.tracks) {
  TRACKS[t.id] = { label: `${t.label} · ${MOOD_LABEL[t.mood] || t.mood}`, name: t.label, mood: t.mood, moodLabel: MOOD_LABEL[t.mood] || t.mood,
    bpm: t.bpm, drop_s: t.drop_s, duration_s: t.duration_s, file: path.join(__dirname, t.file), ext: path.extname(t.file).slice(1),
    title: t.title, artist: t.artist, license: t.license, source_url: t.source_url };
}
TRACKS.none = { label: 'No music', name: 'No music', mood: 'none', moodLabel: 'No music', bpm: 100 };
// retired ffmpeg-synth placeholders -> closest real track (old projects keep working)
const LEGACY = { velvet: 'velvet-house', glow: 'one-more-dance', silk: 'green-chair' };
const DEFAULT = 'velvet-house';
const source = (env = process.env) => String(env.MUSIC_SOURCE || 'mixkit').toLowerCase() === 'epidemic' ? 'epidemic' : 'mixkit';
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
// Epidemic beat timestamps in *output* time (track time minus musicOffset). Mixkit returns null so the studio keeps its uniform BPM grid.
function beatsFor(id, total, musicOffset = 0) {
  const t = epidemicOf(id) || (TRACKS[resolve(id)] && TRACKS[resolve(id)].beats_s ? TRACKS[resolve(id)] : null);
  const times = t && Array.isArray(t.beats_s) ? t.beats_s : null;
  if (!times || times.length < 2) return null;
  const off = +musicOffset || 0, r2 = x => Math.round(x * 100) / 100;
  const out = times.map(b => r2(b - off)).filter(b => b >= -0.005 && b <= (+total || 0) + 0.05).map(b => b < 0 ? 0 : b);
  return out.length >= 2 ? out : null;
}
// Storage key for the shared library copy (must pass storage.safeKey, which only allows projects/<id>/...)
const storageKey = id => 'projects/library/music/' + require('path').basename(fileFor(id) || (resolve(id) + '.m4a'));
module.exports = { storageKey, manifest, TRACKS, LEGACY, DEFAULT, MOOD_LABEL, resolve, fileFor, bpmFor, dropFor, beatsFor, source };

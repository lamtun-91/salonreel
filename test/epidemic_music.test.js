'use strict';
// Epidemic Sound music adapter (MUSIC_SOURCE=epidemic). All network is mocked; Mixkit remains the default.
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('fs'), path = require('path'), os = require('os');
const C = require('../epidemic_client');
const ES = require('../epidemic_music');
const MUSIC = require('../music');
const S = require('../studio');

const TMP = path.join(os.tmpdir(), 'salonreel-epidemic-test-' + process.pid);
const envFor = extra => ({ EPIDEMIC_API_KEY: 'test-epidemic-key', EPIDEMIC_CATALOG: path.join(TMP, 'catalog.json'), EPIDEMIC_DOWNLOAD_LEDGER: path.join(TMP, 'ledger.json'), EPIDEMIC_CACHE_DIR: path.join(TMP, 'cache'), ...extra });

function mockFetch(handler) {
  const calls = [];
  const f = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    const out = await handler(url, init, calls);
    const status = out.status || 200, body = out.body, headers = out.headers || {};
    const text = typeof body === 'string' ? body : JSON.stringify(body ?? {});
    return { ok: status >= 200 && status < 300, status, statusText: 'X', headers: { get: k => headers[k.toLowerCase()] || headers[k] || null }, text: async () => text, arrayBuffer: async () => Buffer.from(out.bytes || text) };
  };
  f.calls = calls;
  return f;
}

test.after(() => { fs.rmSync(TMP, { recursive: true, force: true }); });

test('epidemic: default music source is mixkit and Mixkit resolve/bpm/drop/files are unchanged', () => {
  assert.equal(MUSIC.source({}), 'mixkit');
  assert.equal(MUSIC.source({ MUSIC_SOURCE: 'epidemic' }), 'epidemic');
  assert.equal(MUSIC.source({ MUSIC_SOURCE: 'MIXKIT' }), 'mixkit');
  assert.equal(MUSIC.resolve('velvet-house'), 'velvet-house');
  assert.equal(MUSIC.resolve('velvet'), 'velvet-house');
  assert.ok(MUSIC.fileFor('velvet-house'));
  assert.equal(MUSIC.bpmFor('velvet-house'), MUSIC.TRACKS['velvet-house'].bpm);
  assert.equal(MUSIC.dropFor('velvet-house'), MUSIC.TRACKS['velvet-house'].drop_s);
  const mixBeats = MUSIC.beatsFor('velvet-house', 20, 0);
  assert.ok(Array.isArray(mixBeats) && mixBeats.length >= 4, 'Mixkit exposes a synthetic beat grid so fallback reports can pass');
  const downs = MUSIC.downbeatsFor('velvet-house', 30, 0);
  assert.ok(downs && downs.length, 'Mixkit downbeats exist');
  const drop = MUSIC.dropFor('velvet-house');
  const nearest = downs.reduce((a, b) => Math.abs(b - drop) < Math.abs(a - drop) ? b : a, downs[0]);
  assert.ok(Math.abs(nearest - drop) <= 0.04, 'velvet-house drop sits on a downbeat of the synthetic grid');
});

test('epidemic: API key is a Bearer token; no user-token flow is required', async () => {
  const f = mockFetch(() => ({ status: 200, body: { tracks: [], pagination: { page: 1, limit: 1 } } }));
  await C.search({ term: 'lounge', bpmMin: 80, bpmMax: 100, limit: 1 }, { fetchImpl: f, env: envFor() });
  const auth = f.calls[0].init.headers.Authorization;
  assert.equal(auth, 'Bearer test-epidemic-key');
  assert.equal(f.calls[0].init.headers['x-partner-user-id'], undefined);
  assert.match(f.calls[0].url, /\/v0\/tracks\/search\?/);
  assert.match(f.calls[0].url, /bpmMin=80/);
});

test('epidemic: search repeats mood keys (no bracket notation)', async () => {
  const f = mockFetch(() => ({ status: 200, body: { tracks: [] } }));
  await C.search({ mood: ['elegant', 'lounge'], filterBehaviour: 'anyOf', limit: 5 }, { fetchImpl: f, env: envFor() });
  const u = f.calls[0].url;
  assert.match(u, /mood=elegant/);
  assert.match(u, /mood=lounge/);
  assert.doesNotMatch(u, /mood%5B%5D|mood\[\]/);
  assert.match(u, /filterBehaviour=anyOf/);
});

test('epidemic: errors are redacted and do not include the API key', async () => {
  const f = mockFetch(() => ({ status: 401, body: { message: 'Invalid token test-epidemic-key' } }));
  await assert.rejects(C.search({ term: 'x' }, { fetchImpl: f, env: envFor() }), e => {
    assert.equal(e.status, 401);
    assert.doesNotMatch(e.message, /test-epidemic-key/);
    assert.match(e.message, /\[redacted\]|401/);
    return true;
  });
});

test('epidemic: drop_s snaps the highlight start to a nearby downbeat', () => {
  const highlights = { highlights: [{ from: 15000, to: 33000, duration: 18 }, { from: 15000, to: 40000, duration: 25 }] };
  const beats = { beats: [
    { time: 13.6, value: 1 }, { time: 14.3, value: 2 }, { time: 15.0, value: 1 }, { time: 15.7, value: 2 }
  ] };
  assert.equal(ES.dropFrom({ highlights, beats, preferDuration: 18 }), 15);
  assert.equal(ES.dropFrom({ highlights: { highlights: [{ from: 15120, to: 33120, duration: 18 }] }, beats, preferDuration: 18 }), 15);
  assert.equal(ES.dropFrom({ highlights: null, beats }), 13.6);
  assert.equal(ES.dropFrom({ highlights, beats: [] }), 15);
});

test('epidemic: catalog tracks map into bpm, drop_s, duration_s and beatsFor drives the studio beat grid', () => {
  fs.mkdirSync(TMP, { recursive: true });
  const env = envFor();
  const prevCat = process.env.EPIDEMIC_CATALOG;
  process.env.EPIDEMIC_CATALOG = env.EPIDEMIC_CATALOG;
  try {
  const raw = { id: 'es-track-1', title: 'Velvet Lounge', mainArtists: ['Ada Night'], bpm: 92, length: 140, hasVocals: false, moods: [{ id: 'elegant', name: 'Elegant' }], genres: [{ id: 'lounge', name: 'Lounge' }] };
  const beats = { beats: [ { time: 10, value: 1 }, { time: 10.65, value: 2 }, { time: 11.3, value: 3 }, { time: 11.95, value: 4 }, { time: 12.6, value: 1 }, { time: 20, value: 1 }, { time: 30, value: 1 } ] };
  const highlights = { highlights: [{ from: 12600, to: 30600, duration: 18 }] };
  const t = ES.toTrack(raw, { env, beats, highlights });
  assert.equal(t.bpm, 92);
  assert.equal(t.drop_s, 12.6);
  assert.equal(t.duration_s, 140);
  assert.equal(t.has_beats, true);
  assert.equal(t.has_highlights, true);
  assert.equal(t.artist, 'Ada Night');
  ES.upsert(t, env);
  assert.equal(MUSIC.bpmFor('es-track-1'), 92);
  assert.equal(MUSIC.dropFor('es-track-1'), 12.6);
  assert.equal(MUSIC.resolve('es-track-1'), 'es-track-1');
  // Output grid is track beats minus musicOffset so the drop lands on the reveal cut at t=8.
  const grid = S.beatGrid('es-track-1', 12, 12.6 - 8);
  assert.ok(grid.includes(8) || grid.some(x => Math.abs(x - 8) < 0.02), 'drop-aligned downbeat at reveal');
  assert.ok(grid.every((x, i) => i === 0 || x >= grid[i - 1]));
  const mix = S.beatGrid('velvet-house', 10);
  assert.ok(mix.length >= 2);
  assert.ok(Math.abs((mix[1] - mix[0]) - 60 / MUSIC.bpmFor('velvet-house')) < 0.011);
  } finally { if (prevCat == null) delete process.env.EPIDEMIC_CATALOG; else process.env.EPIDEMIC_CATALOG = prevCat; }
});

test('epidemic: download ledger enforces the hard cap and records count', async () => {
  const env = envFor();
  fs.mkdirSync(TMP, { recursive: true });
  C.writeLedger({ count: C.DOWNLOAD_HARD_MAX, items: [] }, env);
  assert.equal(C.canDownload(1, env), false);
  const f = mockFetch(() => ({ status: 200, body: { url: 'https://cdn.example/x.mp3' } }));
  await assert.rejects(C.downloadToFile('t1', path.join(TMP, 'cache', 't1.mp3'), { fetchImpl: f, env }), e => e.code === 'download_cap');
  assert.equal(f.calls.length, 0, 'no download request once the cap is hit');
  C.writeLedger({ count: 2, items: [] }, env);
  const f2 = mockFetch((url) => {
    if (String(url).includes('/download')) return { status: 200, body: { url: 'https://cdn.example/x.mp3', expires: '2099-01-01T00:00:00Z' } };
    return { status: 200, body: 'AUDIO', bytes: Buffer.from('AUDIO') };
  });
  const r = await C.downloadToFile('t2', path.join(TMP, 'cache', 't2.mp3'), { fetchImpl: f2, env });
  assert.equal(r.count, 3);
  assert.equal(C.downloadCount(env), 3);
  assert.ok(fs.existsSync(path.join(TMP, 'cache', 't2.mp3')));
});

test('epidemic: enrich uses beats and highlights endpoints (not download)', async () => {
  const env = envFor();
  const f = mockFetch((url) => {
    if (String(url).includes('/beats')) return { status: 200, body: { beats: [{ time: 2, value: 1 }, { time: 2.7, value: 2 }] } };
    if (String(url).includes('/highlights')) return { status: 200, body: { highlights: [{ from: 2000, to: 20000, duration: 18 }] } };
    throw new Error('unexpected ' + url);
  });
  const t = await ES.enrich({ id: 'abc', title: 'Soft Light', mainArtists: ['Nia'], bpm: 96, length: 120, hasVocals: false }, { env, fetchImpl: f });
  assert.equal(t.drop_s, 2);
  assert.equal(t.has_beats, true);
  assert.ok(f.calls.every(c => !/\/download/.test(c.url)));
});

test('epidemic: dropFrom falls back to highlight start when no audio is provided; energy picks the biggest 2-bar rise in the window', () => {
  const beats = { beats: [
    { time: 4, value: 1 }, { time: 4.7, value: 2 }, { time: 5.4, value: 3 }, { time: 6.1, value: 4 },
    { time: 6.8, value: 1 }, { time: 7.5, value: 2 }, { time: 8.2, value: 3 }, { time: 8.9, value: 4 },
    { time: 9.6, value: 1 }, { time: 10.3, value: 2 }, { time: 11.0, value: 3 }, { time: 11.7, value: 4 },
    { time: 12.4, value: 1 }, { time: 13.1, value: 2 }, { time: 13.8, value: 3 }, { time: 14.5, value: 4 },
    { time: 15.2, value: 1 }
  ] };
  const highlights = { highlights: [{ from: 12400, to: 30400, duration: 18 }] };
  assert.equal(ES.dropFrom({ highlights, beats, preferDuration: 18 }), 12.4, 'highlight fallback snaps to the 12.4 downbeat');
  // Synthetic STFT envelopes: jump at 9.6 (1 bar before the tagged highlight).
  const hop = 512 / 22050, n = Math.ceil(20 / hop);
  const tt = Float64Array.from({ length: n }, (_, i) => i * hop);
  const tot = new Float64Array(n), low = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const t = tt[i];
    const on = t >= 9.6 ? 2 : 0.4;
    tot[i] = on; low[i] = t >= 9.6 ? 3 : 0.3;
  }
  const e = ES.energyDrop({ samples: { tt, tot, low }, beats, highlights, preferDuration: 18 });
  assert.equal(e.t, 9.6);
  assert.equal(ES.dropFrom({ highlights, beats, samples: { tt, tot, low }, preferDuration: 18 }), 9.6);
});

test('epidemic: beats are kept as {t,pos} plus downbeats_s', () => {
  const beats = { beats: [{ time: 1, value: 1 }, { time: 1.5, value: 2 }, { time: 2, value: 1 }] };
  const parsed = ES.parseBeats(beats);
  assert.deepEqual(parsed, [{ t: 1, pos: 1 }, { t: 1.5, pos: 2 }, { t: 2, pos: 1 }]);
  assert.deepEqual(ES.downbeatsOf(beats), [1, 2]);
  const t = ES.toTrack({ id: 'es-pos', title: 'X', bpm: 90, length: 60, mainArtists: ['A'] }, { beats, highlights: { highlights: [{ from: 2000, to: 20000, duration: 18 }] } });
  assert.equal(t.drop_s, 2);
  assert.deepEqual(t.downbeats_s, [1, 2]);
  assert.equal(t.beats[0].pos, 1);
});

test('epidemic: cleanEdit grid offset equals final music_start_s and is not recomputed after snapping', () => {
  fs.mkdirSync(TMP, { recursive: true });
  const env = envFor();
  const prevCat = process.env.EPIDEMIC_CATALOG;
  process.env.EPIDEMIC_CATALOG = env.EPIDEMIC_CATALOG;
  try {
    const beats = { beats: [] };
    for (let i = 0; i < 80; i++) beats.beats.push({ time: Math.round((2 + i * 0.5) * 1000) / 1000, value: (i % 4) + 1 });
    const highlights = { highlights: [{ from: 20000, to: 38000, duration: 18 }] };
    const raw = { id: 'es-sync', title: 'Sync Track', mainArtists: ['Test'], bpm: 120, length: 180, hasVocals: false };
    const t = ES.toTrack(raw, { env, beats, highlights, drop_s: 20 }); // pin drop so the test does not depend on energy
    ES.upsert(t, env);
    const shots = [];
    const clips = {}, qc = { clips: [] };
    for (let i = 1; i <= 6; i++) {
      const id = 's' + i;
      shots.push({ id, type: i === 6 ? 'reveal' : 'detail', target_s: i === 5 ? 2.5 : 3 });
      clips[id] = { duration: 8, src_start: 0 };
      qc.clips.push({ shot_id: id, best: { start_s: 0.25, end_s: 7.5 }, avoid_ranges_s: [] });
    }
    const segments = shots.map((s, i) => ({
      shot_id: s.id, in_s: 0.25, out_s: s.type === 'reveal' ? 6.2 : 0.25 + s.target_s, speed: 1,
      zoom: { type: 'none', at_s: 0, scale: 1 },
      transition_in: { type: i === 0 ? 'cut' : (s.type === 'reveal' ? 'cut' : 'fade'), duration: i === 0 ? 0 : 0.35 }
    }));
    const e = S.cleanEdit({ segments }, { shots, clips, qc, music: 'es-sync' });
    assert.equal(e.music_grid_offset_s, e.music_start_s, 'grid offset must equal final music_start_s');
    assert.equal(e.music_start_source, 'drop');
    const drop = MUSIC.dropFor('es-sync');
    const reveal = e.timeline[e.timeline.length - 1].start_s;
    assert.ok(Math.abs((drop - e.music_start_s) - reveal) <= 1 / 30 + 1e-6, 'reveal cut is drop_s - music_start_s');
    // Rebuilding the grid with the final offset still places the drop on the reveal cut
    const grid = S.beatGrid('es-sync', e.total, e.music_start_s);
    assert.ok(grid.some(x => Math.abs(x - reveal) < 0.02), 'drop-aligned beat sits on the reveal cut');
    const downs = MUSIC.downbeatsFor('es-sync', e.total, e.music_start_s) || [];
    assert.ok(downs.some(x => Math.abs(x - reveal) < 0.04), 'reveal sits on a downbeat');
  } finally {
    if (prevCat == null) delete process.env.EPIDEMIC_CATALOG; else process.env.EPIDEMIC_CATALOG = prevCat;
  }
});

test('epidemic: shipped catalog covers all 30 shortlist tracks with beats and downbeats', () => {
  const sl = require('../epidemic_shortlists.json').shortlists;
  const cat = require('../epidemic_catalog.json');
  assert.equal((cat.tracks || []).length, 30);
  const by = Object.fromEntries(cat.tracks.map(t => [t.id, t]));
  let n = 0;
  for (const obj of Object.values(sl)) {
    for (const t of obj.tracks || []) {
      n++;
      const rec = by[t.id];
      assert.ok(rec, t.id);
      assert.ok((rec.beats || rec.beats_s || []).length >= 8, t.id + ' beats');
      assert.ok((rec.downbeats_s || []).length >= 2, t.id + ' downbeats');
      assert.equal(rec.drop_s, t.drop_s, t.id + ' drop');
      assert.ok(!rec.preview_url && !rec.file, 'no preview/file on shipped catalog');
    }
  }
  assert.equal(n, 30);
  assert.equal(by['ca634078-c15b-3e2f-b806-6931bc1c394d'].drop_s, 11.32);
  assert.equal(by['0b964bf5-f69c-4b5e-bb32-98a5f111a0b3'].drop_s, 20.68);
});

test('epidemic: defaultTrack follows MUSIC_SOURCE and mood', () => {
  assert.equal(MUSIC.defaultTrack('Luxe', {}), 'velvet-house');
  assert.equal(MUSIC.defaultTrack('Fun', { MUSIC_SOURCE: 'mixkit' }), 'velvet-house');
  const env = { MUSIC_SOURCE: 'epidemic' };
  assert.equal(MUSIC.defaultTrack('Luxe', env), 'ca634078-c15b-3e2f-b806-6931bc1c394d');
  assert.equal(MUSIC.defaultTrack('Fun', env), 'd962e139-ced7-43fb-a208-0739dde7a58f');
  assert.equal(MUSIC.defaultTrack('Minimal', env), '0b964bf5-f69c-4b5e-bb32-98a5f111a0b3');
  const all = MUSIC.defaultTracks(env);
  assert.equal(all.luxe, 'ca634078-c15b-3e2f-b806-6931bc1c394d');
  assert.equal(MUSIC.defaultTracks({}).luxe, 'velvet-house');
});

test('epidemic: resolvePlayable falls back to Mixkit when the key is missing and the file is not cached', async () => {
  const env = { MUSIC_SOURCE: 'epidemic', EPIDEMIC_CACHE_DIR: path.join(TMP, 'empty-cache-resolve'), EPIDEMIC_CATALOG: path.join(TMP, 'empty-cat-resolve.json') };
  fs.mkdirSync(env.EPIDEMIC_CACHE_DIR, { recursive: true });
  const pin = 'ca634078-c15b-3e2f-b806-6931bc1c394d';
  const storage = { exists: async () => false, getJSON: async () => null, putJSON: async () => {}, getFile: async () => {}, putFile: async () => {} };
  const r = await MUSIC.resolvePlayable(pin, { mood: 'Luxe', env, storage });
  assert.equal(r.fallback, true);
  assert.equal(r.track, 'velvet-house');
  assert.equal(r.reason, 'no_key');
  assert.ok(r.file && fs.existsSync(r.file));
});

test('epidemic: resolvePlayable keeps the Epidemic pin when a key is present (no download in this test)', async () => {
  const env = { MUSIC_SOURCE: 'epidemic', EPIDEMIC_API_KEY: 'test-epidemic-key', EPIDEMIC_CACHE_DIR: path.join(TMP, 'empty-cache-keep') };
  fs.mkdirSync(env.EPIDEMIC_CACHE_DIR, { recursive: true });
  const pin = 'd962e139-ced7-43fb-a208-0739dde7a58f';
  const storage = { exists: async () => false, getJSON: async () => null, putJSON: async () => {}, getFile: async () => {}, putFile: async () => {} };
  const r = await MUSIC.resolvePlayable(pin, { mood: 'Fun', env, storage });
  assert.equal(r.fallback, false);
  assert.equal(r.track, pin);
});

test('epidemic: ensureEnriched uses shipped/R2 metadata and never hits download', async () => {
  const calls = [];
  const fetchImpl = async (url) => { calls.push(String(url)); return { ok: true, status: 200, text: async () => '{}', arrayBuffer: async () => Buffer.from([]) }; };
  const writes = [];
  const storage = { exists: async () => false, getJSON: async () => null, putJSON: async (k, v) => { writes.push(k); }, getFile: async () => { throw new Error('no'); }, putFile: async () => {} };
  const t = await ES.ensureEnriched('ca634078-c15b-3e2f-b806-6931bc1c394d', { fetchImpl, storage });
  assert.ok(t && t.beats && t.beats.length);
  assert.equal(t.drop_s, 11.32);
  assert.ok(calls.every(u => !/\/download/.test(u)), 'no download URL');
  assert.ok(writes.some(k => /\/meta\//.test(k)));
});

test('epidemic: Mixkit fallback plan snaps to Mixkit drop and sets music_grid_offset_s', () => {
  const shots = S.mockShots({ style: 'Reveal-only', mood: 'Luxe' }).shots;
  const clips = {};
  for (const s of shots) clips[s.id] = { duration: 8, src_start: 0 };
  const qc = { clips: shots.map(s => ({ shot_id: s.id, usable: true, has_haircut: s.type === 'reveal' })) };
  const segs = shots.map(s => ({ shot_id: s.id, in_s: 0, out_s: 4, speed: 1, transition_in: 'cut' }));
  const e = S.cleanEdit({ segments: segs }, { shots, clips, qc, music: 'velvet-house', mood: 'Luxe', style: 'Reveal-only' });
  assert.equal(e.track, 'velvet-house');
  assert.ok(e.music_grid_offset_s != null, 'snap path sets music_grid_offset_s');
  assert.equal(e.music_grid_offset_s, e.music_start_s);
  const drop = MUSIC.dropFor('velvet-house');
  const dropAt = drop - e.music_start_s;
  assert.ok(Math.abs(e.reveal_cut_s - dropAt) <= 0.04, 'reveal pinned to Mixkit drop');
});

test('epidemic: hasKey is a boolean and never returns the key value', () => {
  assert.equal(C.hasKey({}), false);
  assert.equal(C.hasKey({ EPIDEMIC_API_KEY: 'secret-value-xyz' }), true);
  assert.equal(typeof C.hasKey({ EPIDEMIC_API_KEY: 'secret-value-xyz' }), 'boolean');
  assert.notEqual(C.hasKey({ EPIDEMIC_API_KEY: 'secret-value-xyz' }), 'secret-value-xyz');
});

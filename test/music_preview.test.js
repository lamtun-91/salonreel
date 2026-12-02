'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('fs'), path = require('path'), os = require('os'), crypto = require('crypto');
const { execFileSync } = require('child_process');
const express = require('express'), http = require('http');
const MP = require('../music_preview');
const ES = require('../epidemic_music');
const C = require('../epidemic_client');
const MUSIC = require('../music');

const KEY = 'test-epidemic-key-DO-NOT-LEAK-948271';
const PIN = 'ca634078-c15b-3e2f-b806-6931bc1c394d'; // Before Chill, drop_s 11.32, cached in repo
const UNCACHED = '208556fc-620b-42d0-a870-39ac98c5ad54'; // After Hours, in shipped catalog, not in repo cache
const MIX = 'confident-glow';
const ROOT = path.join(__dirname, '..');

function tmpDir(p = 'sr-preview-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), p));
}
function snapshotDir(dir) {
  if (!fs.existsSync(dir)) return {};
  const out = {};
  for (const f of fs.readdirSync(dir)) {
    const p = path.join(dir, f);
    const st = fs.statSync(p);
    out[f] = { size: st.size, mtimeMs: st.mtimeMs };
  }
  return out;
}
function ffprobeDur(buf) {
  const f = path.join(os.tmpdir(), 'sr-probe-' + crypto.randomBytes(6).toString('hex') + '.mp3');
  fs.writeFileSync(f, buf);
  try {
    const j = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'json', f], { encoding: 'utf8' }));
    return +j.format.duration;
  } finally { try { fs.unlinkSync(f); } catch {} }
}
function secretDump(headers, body, env = { EPIDEMIC_API_KEY: KEY }) {
  const parts = [];
  if (headers) {
    for (const [k, v] of (headers.entries ? headers.entries() : Object.entries(headers))) parts.push(k, String(v));
  }
  if (body != null) parts.push(Buffer.isBuffer(body) ? body.toString('utf8') : String(body));
  const blob = parts.join('\n');
  return { blob, leaked: blob.includes(KEY) || /Bearer\s+(?!\[redacted\])\S/i.test(blob) };
}

function memStorage() {
  const files = new Map();
  const calls = { exists: [], getFile: [], putFile: [], putJSON: [] };
  return {
    files, calls,
    async exists(key) { calls.exists.push(key); return files.has(key); },
    async getFile(key, dest) {
      calls.getFile.push({ key, dest });
      if (!files.has(key)) throw new Error('missing ' + key);
      fs.writeFileSync(dest, files.get(key));
      return dest;
    },
    async putFile(key, file) { calls.putFile.push(key); files.set(key, fs.readFileSync(file)); },
    async putJSON(key, obj) { calls.putJSON.push(key); files.set(key, Buffer.from(JSON.stringify(obj))); },
    async getJSON(key) { return files.has(key) ? JSON.parse(files.get(key).toString()) : null },
  };
}

function testEnv(dir) {
  return {
    EPIDEMIC_API_KEY: KEY,
    EPIDEMIC_CACHE_DIR: path.join(dir, 'cache'),
    EPIDEMIC_DOWNLOAD_LEDGER: path.join(dir, 'ledger.json'),
    EPIDEMIC_CATALOG: path.join(dir, 'catalog.json'),
  };
}

async function serve(app) {
  const srv = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  return { srv, B: `http://127.0.0.1:${srv.address().port}` };
}

function mount(opts) {
  const app = express();
  MP.attach(app, opts);
  return app;
}

test('previewWindow uses drop_s, else highlight start, else 0, and stays in range', () => {
  assert.deepEqual(MP.previewWindow({ id: 'a', drop_s: 11.32, duration_s: 129 }), { start: 11.32, seconds: 12 });
  assert.deepEqual(MP.previewWindow({ id: 'a', highlights: [{ from: 14000, duration: 18 }], duration_s: 40 }), { start: 14, seconds: 12 });
  assert.deepEqual(MP.previewWindow({ id: 'a', duration_s: 40 }), { start: 0, seconds: 12 });
  assert.equal(MP.previewWindow({ id: 'none' }), null);
  // near the end: slide the window back so the excerpt stays 12s
  const end = MP.previewWindow({ id: 'a', drop_s: 55, duration_s: 60 });
  assert.equal(end.seconds, 12);
  assert.ok(Math.abs(end.start - 48) < 0.001);
  const short = MP.previewWindow({ id: 'a', drop_s: 1, duration_s: 8 });
  assert.equal(short.start, 0);
  assert.equal(short.seconds, 8);
});

test('preview proxy: Mixkit local file returns a 10–15s audio excerpt; no key leak', async () => {
  const dir = tmpDir();
  const env = testEnv(dir);
  const storage = memStorage();
  const fetches = [];
  const fetchImpl = (url, o) => { fetches.push({ url, headers: o && o.headers }); throw new Error('unexpected fetch ' + url); };
  const { srv, B } = await serve(mount({ env, storage, fetchImpl }));
  try {
    const r = await fetch(B + '/api/music/preview/' + MIX);
    const buf = Buffer.from(await r.arrayBuffer());
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-type') || '', /audio\/mpeg/);
    const leak = secretDump(r.headers, buf, env);
    assert.equal(leak.leaked, false);
    const dur = ffprobeDur(buf);
    assert.ok(dur >= 10 && dur <= 15.5, 'duration ' + dur);
    const start = +r.headers.get('x-preview-start');
    assert.equal(start, MUSIC.TRACKS[MIX].drop_s);
    assert.equal(fetches.length, 0);
    assert.equal(storage.calls.putFile.length, 0);
    assert.equal(fs.existsSync(env.EPIDEMIC_DOWNLOAD_LEDGER), false);
  } finally { srv.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('preview proxy: cached Epidemic track is cut from cache; ledger and cache untouched; no key leak; no API call', async () => {
  const dir = tmpDir();
  const env = testEnv(dir);
  fs.mkdirSync(env.EPIDEMIC_CACHE_DIR, { recursive: true });
  const src = path.join(ROOT, 'data/epidemic/cache', PIN + '.mp3');
  assert.ok(fs.existsSync(src), 'fixture cache missing');
  fs.copyFileSync(src, path.join(env.EPIDEMIC_CACHE_DIR, PIN + '.mp3'));
  fs.writeFileSync(env.EPIDEMIC_CATALOG, JSON.stringify({ tracks: [ES.trackById(PIN)] }));
  fs.writeFileSync(env.EPIDEMIC_DOWNLOAD_LEDGER, JSON.stringify({ count: 3, items: ['already'] }, null, 2));
  const ledgerBefore = fs.readFileSync(env.EPIDEMIC_DOWNLOAD_LEDGER, 'utf8');
  const cacheBefore = snapshotDir(env.EPIDEMIC_CACHE_DIR);
  const realCacheBefore = snapshotDir(path.join(ROOT, 'data/epidemic/cache'));
  const storage = memStorage();
  const fetches = [];
  const fetchImpl = (url, o) => { fetches.push({ url: String(url), headers: o && o.headers }); throw new Error('unexpected fetch'); };
  const { srv, B } = await serve(mount({ env, storage, fetchImpl }));
  try {
    const r = await fetch(B + '/api/music/preview/' + PIN);
    const buf = Buffer.from(await r.arrayBuffer());
    assert.equal(r.status, 200, (buf.slice(0, 200).toString()));
    assert.match(r.headers.get('content-type') || '', /audio\/mpeg/);
    assert.equal(secretDump(r.headers, buf, env).leaked, false);
    const dur = ffprobeDur(buf);
    assert.ok(dur >= 10 && dur <= 15.5, 'duration ' + dur);
    assert.equal(+r.headers.get('x-preview-start'), 11.32);
    assert.equal(fetches.length, 0);
    assert.deepEqual(storage.calls.getFile, []);
    assert.deepEqual(storage.calls.putFile, []);
    assert.deepEqual(storage.calls.putJSON, []);
    assert.equal(fs.readFileSync(env.EPIDEMIC_DOWNLOAD_LEDGER, 'utf8'), ledgerBefore);
    assert.deepEqual(snapshotDir(env.EPIDEMIC_CACHE_DIR), cacheBefore);
    assert.deepEqual(snapshotDir(path.join(ROOT, 'data/epidemic/cache')), realCacheBefore);
    assert.equal(C.readLedger(env).count, 3);
  } finally { srv.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('preview proxy: uncached Epidemic track does not stream, download, write ledger or cache', async () => {
  const dir = tmpDir();
  const env = testEnv(dir);
  fs.mkdirSync(env.EPIDEMIC_CACHE_DIR, { recursive: true });
  fs.writeFileSync(env.EPIDEMIC_CATALOG, JSON.stringify({ tracks: [ES.trackById(UNCACHED)] }));
  const storage = memStorage();
  const fetches = [];
  const fetchImpl = (url, o) => { fetches.push({ url: String(url), headers: o && o.headers }); throw new Error('unexpected fetch'); };
  const realCacheBefore = snapshotDir(path.join(ROOT, 'data/epidemic/cache'));
  const { srv, B } = await serve(mount({ env, storage, fetchImpl }));
  try {
    const r = await fetch(B + '/api/music/preview/' + UNCACHED);
    const text = await r.text();
    assert.equal(r.status, 404);
    assert.equal(secretDump(r.headers, text, env).leaked, false);
    assert.doesNotMatch(text, /EPIDEMIC_API_KEY|Bearer /);
    assert.equal(fetches.length, 0);
    assert.deepEqual(storage.calls.getFile, []);
    assert.deepEqual(storage.calls.putFile, []);
    assert.equal(fs.existsSync(env.EPIDEMIC_DOWNLOAD_LEDGER), false);
    assert.deepEqual(snapshotDir(env.EPIDEMIC_CACHE_DIR), {});
    assert.deepEqual(snapshotDir(path.join(ROOT, 'data/epidemic/cache')), realCacheBefore);
  } finally { srv.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('preview proxy: preview_url is fetched without the API key; ledger and cache stay clean', async () => {
  const dir = tmpDir();
  const env = testEnv(dir);
  fs.mkdirSync(env.EPIDEMIC_CACHE_DIR, { recursive: true });
  // tiny upstream "CDN" — no auth, serves a local music file
  const src = MUSIC.fileFor(MIX);
  const up = await new Promise(res => {
    const s = http.createServer((q, r) => {
      if (q.url === '/clip.m4a') { r.setHeader('Content-Type', 'audio/mp4'); fs.createReadStream(src).pipe(r); }
      else { r.statusCode = 404; r.end(); }
    }).listen(0, '127.0.0.1', () => res(s));
  });
  const previewUrl = `http://127.0.0.1:${up.address().port}/clip.m4a`;
  const id = 'preview-url-track-1';
  fs.writeFileSync(env.EPIDEMIC_CATALOG, JSON.stringify({ tracks: [{ id, title: 'Preview', drop_s: 2, duration_s: 60, preview_url: previewUrl }] }));
  const storage = memStorage();
  const fetches = [];
  const fetchImpl = async (url, o = {}) => {
    fetches.push({ url: String(url), headers: { ...(o.headers || {}) } });
    return globalThis.fetch(url, o);
  };
  const { srv, B } = await serve(mount({ env, storage, fetchImpl }));
  try {
    const r = await fetch(B + '/api/music/preview/' + id);
    const buf = Buffer.from(await r.arrayBuffer());
    assert.equal(r.status, 200, buf.slice(0, 300).toString());
    assert.match(r.headers.get('content-type') || '', /audio\/mpeg/);
    assert.equal(secretDump(r.headers, buf, env).leaked, false);
    const dur = ffprobeDur(buf);
    assert.ok(dur >= 10 && dur <= 15.5, 'duration ' + dur);
    assert.equal(+r.headers.get('x-preview-start'), 2);
    assert.equal(fetches.length, 1);
    assert.equal(fetches[0].url, previewUrl);
    const hdr = JSON.stringify(fetches[0].headers);
    assert.equal(hdr.includes(KEY), false);
    assert.doesNotMatch(hdr, /Authorization/i);
    assert.equal(fs.existsSync(env.EPIDEMIC_DOWNLOAD_LEDGER), false);
    assert.deepEqual(snapshotDir(env.EPIDEMIC_CACHE_DIR), {});
    assert.deepEqual(storage.calls.putFile, []);
  } finally { srv.close(); up.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('preview proxy: No music and unknown ids are 404; stream URLs are refused', async () => {
  const dir = tmpDir();
  const env = testEnv(dir);
  const storage = memStorage();
  const fetches = [];
  const fetchImpl = (url, o) => { fetches.push(String(url)); return globalThis.fetch(url, o); };
  fs.writeFileSync(path.join(dir, 'catalog.json'), JSON.stringify({ tracks: [{ id: 'bad-stream', preview_url: 'https://api.epidemicsound.com/v0/tracks/x/stream', duration_s: 30 }] }));
  const { srv, B } = await serve(mount({ env, storage, fetchImpl }));
  try {
    const none = await fetch(B + '/api/music/preview/none');
    assert.equal(none.status, 404);
    assert.equal(secretDump(none.headers, await none.text(), env).leaked, false);
    const miss = await fetch(B + '/api/music/preview/not-a-real-track');
    assert.equal(miss.status, 404);
    const bad = await fetch(B + '/api/music/preview/bad-stream');
    const text = await bad.text();
    assert.ok(bad.status >= 400);
    assert.equal(secretDump(bad.headers, text, env).leaked, false);
    assert.equal(fetches.some(u => /\/stream/.test(u)), false);
    assert.equal(fs.existsSync(env.EPIDEMIC_DOWNLOAD_LEDGER), false);
  } finally { srv.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('studio and twin pickers include a gesture-safe music preview button', () => {
  const index = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
  const twinH = fs.readFileSync(path.join(ROOT, 'public/twin.html'), 'utf8');
  const twinJ = fs.readFileSync(path.join(ROOT, 'public/twin.js'), 'utf8');
  for (const [name, src] of [['index.html', index], ['twin.html+js', twinH + twinJ]]) {
    assert.match(src, /id="musicPreview"/, name);
    assert.match(src, /id="musicPreviewAudio"/, name);
    assert.match(src, /playsinline/, name);
    assert.match(src, /\/api\/music\/preview\//, name);
    assert.match(src, /\.play\(\)/, name);
    assert.match(src, /p\.catch/, name);
    assert.match(src, /b\.hidden=!id\|\|id==='none'/, name);
  }
});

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
    out[f] = { size: st.size, mtimeMs: st.mtimeMs, isDir: st.isDirectory() };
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
function hash(buf) { return '"' + crypto.createHash('sha1').update(buf).digest('hex') + '"'; }

function memStorage() {
  const files = new Map();
  const etags = new Map();
  const calls = { exists: [], getFile: [], putFile: [], putJSON: [], getJSONEtag: [], putJSONIfMatch: [] };
  return {
    files, calls, etags,
    async exists(key) { calls.exists.push(key); return files.has(key); },
    async getFile(key, dest) {
      calls.getFile.push({ key, dest });
      if (!files.has(key)) throw new Error('missing ' + key);
      fs.writeFileSync(dest, files.get(key));
      return dest;
    },
    async putFile(key, file) { calls.putFile.push(key); files.set(key, fs.readFileSync(file)); },
    async putJSON(key, obj) { calls.putJSON.push(key); const b = Buffer.from(JSON.stringify(obj, null, 2)); files.set(key, b); etags.set(key, hash(b)); },
    async getJSON(key) { return files.has(key) ? JSON.parse(files.get(key).toString()) : null; },
    async getJSONEtag(key) {
      calls.getJSONEtag.push(key);
      if (!files.has(key)) return { data: null, etag: null };
      return { data: JSON.parse(files.get(key).toString()), etag: etags.get(key) || hash(files.get(key)) };
    },
    async putJSONIfMatch(key, obj, etag) {
      calls.putJSONIfMatch.push({ key, etag });
      const cur = files.has(key) ? (etags.get(key) || hash(files.get(key))) : null;
      if ((etag || null) !== cur) { const e = new Error('precondition failed'); e.code = 'precondition_failed'; throw e; }
      const b = Buffer.from(JSON.stringify(obj, null, 2));
      files.set(key, b);
      const n = hash(b);
      etags.set(key, n);
      return n;
    },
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

async function serveCdn(file) {
  const s = await new Promise(res => {
    const srv = http.createServer((q, r) => {
      if (q.url === '/clip.m4a') { r.setHeader('Content-Type', 'audio/mp4'); fs.createReadStream(file).pipe(r); }
      else { r.statusCode = 404; r.end(); }
    }).listen(0, '127.0.0.1', () => res(srv));
  });
  return { srv: s, url: `http://127.0.0.1:${s.address().port}/clip.m4a` };
}

function streamFetch({ cdnUrl, calls, status = 200, body, fail }) {
  return async (url, o = {}) => {
    const rec = { url: String(url), headers: { ...(o.headers || {}) } };
    calls.push(rec);
    const u = String(url);
    if (/\/v0\/tracks\/[^/]+\/download\b/.test(u)) throw new Error('download must not be called');
    if (/\/v0\/tracks\/[^/]+\/stream\b/.test(u) || /\/v0\/tracks\/[^/]+\/hls\b/.test(u)) {
      if (fail) throw fail;
      const payload = body !== undefined ? body : { url: cdnUrl };
      return {
        ok: status >= 200 && status < 300,
        status,
        text: async () => typeof payload === 'string' ? payload : JSON.stringify(payload),
      };
    }
    return globalThis.fetch(url, o);
  };
}

function seedCap(storage, n, cap = MP.PREVIEW_CREDIT_CAP) {
  const items = [];
  for (let i = 0; i < n; i++) items.push({ id: 'pv_seed_' + i, track_id: 'seed-' + i, at: '2026-01-01T00:00:00.000Z', result: 'ok', credit: true });
  const led = { count: n, cap, items };
  const b = Buffer.from(JSON.stringify(led, null, 2));
  storage.files.set(MP.PREVIEW_LEDGER_KEY, b);
  storage.etags.set(MP.PREVIEW_LEDGER_KEY, hash(b));
  return led;
}

test('previewWindow uses drop_s, else highlight start, else 0, and stays in range', () => {
  assert.deepEqual(MP.previewWindow({ id: 'a', drop_s: 11.32, duration_s: 129 }), { start: 11.32, seconds: 12 });
  assert.deepEqual(MP.previewWindow({ id: 'a', highlights: [{ from: 14000, duration: 18 }], duration_s: 40 }), { start: 14, seconds: 12 });
  assert.deepEqual(MP.previewWindow({ id: 'a', duration_s: 40 }), { start: 0, seconds: 12 });
  assert.equal(MP.previewWindow({ id: 'none' }), null);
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
    assert.equal(secretDump(r.headers, buf, env).leaked, false);
    const dur = ffprobeDur(buf);
    assert.ok(dur >= 10 && dur <= 15.5, 'duration ' + dur);
    assert.equal(+r.headers.get('x-preview-start'), MUSIC.TRACKS[MIX].drop_s);
    assert.equal(fetches.length, 0);
    assert.equal(storage.calls.putFile.length, 0);
    assert.equal(fs.existsSync(env.EPIDEMIC_DOWNLOAD_LEDGER), false);
    assert.equal(storage.files.has(MP.PREVIEW_LEDGER_KEY), false);
  } finally { srv.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('preview proxy: cached Epidemic track is cut from cache; both ledgers and cache untouched; no key leak; no API call', async () => {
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
    assert.equal(r.headers.get('x-preview-source'), 'epidemic-cache');
    assert.equal(fetches.length, 0);
    assert.deepEqual(storage.calls.getFile, []);
    assert.deepEqual(storage.calls.putFile, []);
    assert.equal(storage.files.has(MP.PREVIEW_LEDGER_KEY), false);
    assert.equal(fs.readFileSync(env.EPIDEMIC_DOWNLOAD_LEDGER, 'utf8'), ledgerBefore);
    assert.deepEqual(snapshotDir(env.EPIDEMIC_CACHE_DIR), cacheBefore);
    assert.deepEqual(snapshotDir(path.join(ROOT, 'data/epidemic/cache')), realCacheBefore);
    assert.equal(C.readLedger(env).count, 3);
  } finally { srv.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('preview proxy: at the cap, uncached Epidemic tracks do not stream, download, or write the download ledger', async () => {
  const dir = tmpDir();
  const env = testEnv(dir);
  fs.mkdirSync(env.EPIDEMIC_CACHE_DIR, { recursive: true });
  fs.writeFileSync(env.EPIDEMIC_CATALOG, JSON.stringify({ tracks: [ES.trackById(UNCACHED)] }));
  const storage = memStorage();
  seedCap(storage, MP.PREVIEW_CREDIT_CAP);
  const fetches = [];
  const fetchImpl = (url, o) => { fetches.push({ url: String(url), headers: o && o.headers }); throw new Error('unexpected fetch'); };
  const realCacheBefore = snapshotDir(path.join(ROOT, 'data/epidemic/cache'));
  const { srv, B } = await serve(mount({ env, storage, fetchImpl }));
  try {
    const r = await fetch(B + '/api/music/preview/' + UNCACHED);
    const text = await r.text();
    assert.equal(r.status, 429);
    assert.equal(secretDump(r.headers, text, env).leaked, false);
    assert.doesNotMatch(text, /EPIDEMIC_API_KEY|Bearer /);
    assert.equal(fetches.length, 0);
    assert.equal((await MP.loadLedger(storage)).led.count, MP.PREVIEW_CREDIT_CAP);
    assert.deepEqual(storage.calls.putFile, []);
    assert.equal(fs.existsSync(env.EPIDEMIC_DOWNLOAD_LEDGER), false);
    assert.ok(!fs.existsSync(path.join(env.EPIDEMIC_CACHE_DIR, UNCACHED + '.mp3')));
    assert.deepEqual(snapshotDir(path.join(ROOT, 'data/epidemic/cache')), realCacheBefore);
  } finally { srv.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('preview proxy: preview_url is fetched without the API key or a stream credit; ledgers stay clean', async () => {
  const dir = tmpDir();
  const env = testEnv(dir);
  fs.mkdirSync(env.EPIDEMIC_CACHE_DIR, { recursive: true });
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
    assert.equal(storage.files.has(MP.PREVIEW_LEDGER_KEY), false);
    assert.deepEqual(storage.calls.putFile, []);
  } finally { srv.close(); up.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('preview proxy: No music and unknown ids are 404; stream URLs used as preview_url are refused', async () => {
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

test('stream credit: successful /stream is reserved first, excerpt is cached, replay costs zero, no key leak, download ledger untouched', async () => {
  const dir = tmpDir();
  const env = testEnv(dir);
  fs.mkdirSync(env.EPIDEMIC_CACHE_DIR, { recursive: true });
  fs.writeFileSync(env.EPIDEMIC_CATALOG, JSON.stringify({ tracks: [{ id: UNCACHED, title: 'After Hours', drop_s: 19.46, duration_s: 120 }] }));
  const cdn = await serveCdn(MUSIC.fileFor(MIX));
  const storage = memStorage();
  const calls = [];
  const fetchImpl = streamFetch({ cdnUrl: cdn.url, calls });
  const { srv, B } = await serve(mount({ env, storage, fetchImpl }));
  const downloadBefore = fs.existsSync(env.EPIDEMIC_DOWNLOAD_LEDGER) ? fs.readFileSync(env.EPIDEMIC_DOWNLOAD_LEDGER, 'utf8') : null;
  try {
    const r1 = await fetch(B + '/api/music/preview/' + UNCACHED);
    const buf1 = Buffer.from(await r1.arrayBuffer());
    assert.equal(r1.status, 200, buf1.slice(0, 300).toString());
    assert.match(r1.headers.get('content-type') || '', /audio\/mpeg/);
    assert.equal(r1.headers.get('x-preview-source'), 'epidemic-stream');
    assert.equal(r1.headers.get('x-preview-credits'), '1');
    assert.equal(secretDump(r1.headers, buf1, env).leaked, false);
    const dur = ffprobeDur(buf1);
    assert.ok(dur >= 10 && dur <= 15.5, 'duration ' + dur);
    assert.equal(+r1.headers.get('x-preview-start'), 19.46);
    const streamCalls = calls.filter(c => /\/stream\b/.test(c.url));
    assert.equal(streamCalls.length, 1);
    assert.equal(calls.some(c => /\/download\b/.test(c.url)), false);
    assert.ok(streamCalls[0].headers.Authorization === 'Bearer ' + KEY);
    assert.equal(storage.calls.putFile.includes(MP.previewCacheKey(UNCACHED)), true);
    assert.ok(!storage.files.has(ES.r2Key(UNCACHED)), 'must not write the full-track R2 cache');
    const { led } = await MP.loadLedger(storage);
    assert.equal(led.count, 1);
    assert.equal(led.cap, 60);
    assert.equal(led.items[0].track_id, UNCACHED);
    assert.equal(led.items[0].result, 'ok');
    assert.equal(led.items[0].credit, true);
    assert.ok(led.items[0].at);

    const r2 = await fetch(B + '/api/music/preview/' + UNCACHED);
    const buf2 = Buffer.from(await r2.arrayBuffer());
    assert.equal(r2.status, 200);
    assert.match(r2.headers.get('x-preview-source') || '', /epidemic-preview-(cache|r2)/);
    assert.equal(r2.headers.get('x-preview-credits'), '1');
    assert.equal(secretDump(r2.headers, buf2, env).leaked, false);
    assert.ok(ffprobeDur(buf2) >= 10 && ffprobeDur(buf2) <= 15.5);
    assert.equal(calls.filter(c => /\/stream\b/.test(c.url)).length, 1, 'replay must not stream again');
    assert.equal((await MP.loadLedger(storage)).led.count, 1);
    assert.equal(fs.existsSync(env.EPIDEMIC_DOWNLOAD_LEDGER), false);
    assert.equal(downloadBefore, null);
    assert.equal(C.readLedger(env).count, 0);
  } finally { srv.close(); cdn.srv.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('stream credit: ledger persists in storage and never exceeds the cap, including concurrent reservations', async () => {
  const dir = tmpDir();
  const env = testEnv(dir);
  fs.mkdirSync(env.EPIDEMIC_CACHE_DIR, { recursive: true });
  const a = '11111111-1111-1111-1111-111111111111';
  const b = '22222222-2222-2222-2222-222222222222';
  fs.writeFileSync(env.EPIDEMIC_CATALOG, JSON.stringify({ tracks: [
    { id: a, title: 'A', drop_s: 2, duration_s: 60 },
    { id: b, title: 'B', drop_s: 2, duration_s: 60 },
  ] }));
  const cdn = await serveCdn(MUSIC.fileFor(MIX));
  const storage = memStorage();
  seedCap(storage, MP.PREVIEW_CREDIT_CAP - 1);
  const calls = [];
  const fetchImpl = streamFetch({ cdnUrl: cdn.url, calls });
  const { srv, B } = await serve(mount({ env, storage, fetchImpl, cap: MP.PREVIEW_CREDIT_CAP }));
  try {
    const [ra, rb] = await Promise.all([
      fetch(B + '/api/music/preview/' + a),
      fetch(B + '/api/music/preview/' + b),
    ]);
    const statuses = [ra.status, rb.status].sort();
    assert.deepEqual(statuses, [200, 429]);
    await ra.arrayBuffer(); await rb.arrayBuffer();
    assert.equal((await MP.loadLedger(storage)).led.count, 60);
    assert.equal(calls.filter(c => /\/stream\b/.test(c.url)).length, 1);
    // persistence: a fresh storage wrapper loaded from the same bytes still sees 60
    const again = memStorage();
    for (const [k, v] of storage.files) again.files.set(k, Buffer.from(v));
    for (const [k, v] of storage.etags) again.etags.set(k, v);
    const led = (await MP.loadLedger(again)).led;
    assert.equal(led.count, 60);
    assert.equal(led.items.filter(i => i.credit).length, 60);
    assert.equal(secretDump(ra.headers, Buffer.alloc(0), env).leaked, false);
    assert.equal(secretDump(rb.headers, Buffer.alloc(0), env).leaked, false);
  } finally { srv.close(); cdn.srv.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('stream credit: same-track in-flight lock uses one reservation; HTTP 4xx is released; unknown errors are kept', async () => {
  const dir = tmpDir();
  const env = testEnv(dir);
  fs.mkdirSync(env.EPIDEMIC_CACHE_DIR, { recursive: true });
  fs.writeFileSync(env.EPIDEMIC_CATALOG, JSON.stringify({ tracks: [{ id: UNCACHED, title: 'After Hours', drop_s: 2, duration_s: 60 }] }));
  const cdn = await serveCdn(MUSIC.fileFor(MIX));
  const storage = memStorage();
  const calls = [];
  const fetchImpl = streamFetch({ cdnUrl: cdn.url, calls });
  try {
    const [x, y] = await Promise.all([
      MP.previewBytes(UNCACHED, { env, storage, fetchImpl }),
      MP.previewBytes(UNCACHED, { env, storage, fetchImpl }),
    ]);
    assert.ok(x.buf && y.buf);
    assert.equal((await MP.loadLedger(storage)).led.count, 1);
    assert.equal(calls.filter(c => /\/stream\b/.test(c.url)).length, 1);
  } finally { cdn.srv.close(); }

  const dir2 = tmpDir();
  const env2 = testEnv(dir2);
  fs.mkdirSync(env2.EPIDEMIC_CACHE_DIR, { recursive: true });
  fs.writeFileSync(env2.EPIDEMIC_CATALOG, JSON.stringify({ tracks: [{ id: UNCACHED, title: 'After Hours', drop_s: 2, duration_s: 60 }] }));
  const st404 = memStorage();
  const c404 = [];
  const out404 = await MP.previewBytes(UNCACHED, { env: env2, storage: st404, fetchImpl: streamFetch({ cdnUrl: 'http://127.0.0.1/nope', calls: c404, status: 404, body: { error: 'missing' } }) });
  assert.equal(out404.error, 'unavailable');
  assert.equal((await MP.loadLedger(st404)).led.count, 0);
  assert.equal((await MP.loadLedger(st404)).led.items[0].result, 'failed_uncharged');
  assert.equal((await MP.loadLedger(st404)).led.items[0].credit, false);

  const stNet = memStorage();
  const cNet = [];
  const fail = new Error('socket hang up');
  fail.name = 'TypeError';
  const outNet = await MP.previewBytes(UNCACHED, { env: env2, storage: stNet, fetchImpl: streamFetch({ cdnUrl: 'http://127.0.0.1/nope', calls: cNet, fail }) });
  assert.equal(outNet.error, 'unavailable');
  assert.equal((await MP.loadLedger(stNet)).led.count, 1);
  assert.equal((await MP.loadLedger(stNet)).led.items[0].result, 'failed_charged');
  assert.equal(fs.existsSync(env2.EPIDEMIC_DOWNLOAD_LEDGER), false);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(dir2, { recursive: true, force: true });
});

test('client config: uncached Epidemic tracks hide the play button at the cap; cached and Mixkit stay playable', async () => {
  const dir = tmpDir();
  const env = testEnv(dir);
  fs.mkdirSync(env.EPIDEMIC_CACHE_DIR, { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'data/epidemic/cache', PIN + '.mp3'), path.join(env.EPIDEMIC_CACHE_DIR, PIN + '.mp3'));
  const storage = memStorage();
  seedCap(storage, MP.PREVIEW_CREDIT_CAP);
  const prev = process.env.EPIDEMIC_CACHE_DIR;
  const prevCat = process.env.EPIDEMIC_CATALOG;
  process.env.EPIDEMIC_CACHE_DIR = env.EPIDEMIC_CACHE_DIR;
  process.env.EPIDEMIC_CATALOG = env.EPIDEMIC_CATALOG;
  fs.writeFileSync(env.EPIDEMIC_CATALOG, JSON.stringify({ tracks: [
    { id: PIN, title: 'Before Chill', drop_s: 11.32, duration_s: 129 },
    { id: UNCACHED, title: 'After Hours', drop_s: 19.46, duration_s: 120 },
  ] }));
  try {
    const rows = await MP.annotateTracks([
      { id: 'none', name: 'No music' },
      { id: MIX, name: 'Confident Glow' },
      { id: PIN, name: 'Before Chill' },
      { id: UNCACHED, name: 'After Hours' },
    ], { env, storage });
    assert.equal(rows[0].preview, false);
    assert.equal(rows[0].preview_cached, false);
    assert.equal(rows[1].preview, true);
    assert.equal(rows[1].preview_cached, true);
    assert.equal(rows[2].preview, true);
    assert.equal(rows[2].preview_cached, true);
    assert.equal(rows[3].preview, false);
    assert.equal(rows[3].preview_cached, false);
    assert.equal(rows.every(t => !('preview_url' in t) && !('file' in t) && !('link' in t)), true);
    const dump = JSON.stringify(rows);
    assert.equal(dump.includes(KEY), false);
  } finally {
    if (prev === undefined) delete process.env.EPIDEMIC_CACHE_DIR; else process.env.EPIDEMIC_CACHE_DIR = prev;
    if (prevCat === undefined) delete process.env.EPIDEMIC_CATALOG; else process.env.EPIDEMIC_CATALOG = prevCat;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('studio and twin pickers include a gesture-safe music preview button that hides at the cap', () => {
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
    assert.match(src, /t&&t\.preview===false/, name);
  }
});

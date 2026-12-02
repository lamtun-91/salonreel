'use strict';
// Studio music-preview excerpts (10–15s). Mixkit and already-cached Epidemic audio
// are served at zero credit cost. Uncached Epidemic tracks may use GET
// /v0/tracks/{id}/stream, which counts as a Free-plan Preview credit (100 lifetime).
// This path hard-caps those calls at 60, reserves a durable R2 ledger slot before
// the call, and caches the excerpt so replays cost nothing. It never calls /download,
// never writes the download ledger, and never puts the API key in responses or logs.
const fs = require('fs'), path = require('path'), os = require('os'), crypto = require('crypto');
const { execFile } = require('child_process');
const MUSIC = require('./music');
const ES = require('./epidemic_music');
const C = require('./epidemic_client');
const { PreconditionFailed } = require('./storage');

const PREVIEW_SECONDS = 12;
const PREVIEW_CREDIT_CAP = 60;
const PREVIEW_LEDGER_KEY = 'projects/library/music/epidemic/preview_ledger.json';
const SAFE_ID = /^[\w.-]+$/;
const FORBIDDEN_MEDIA = /\/v0\/tracks\/[^/]+\/(stream|hls|download)\b/i;
const inflight = new Map();

function previewCacheKey(id) { return 'projects/library/music/epidemic/preview/' + id + '.mp3'; }
function localPreviewFile(id, env = process.env) {
  const dest = path.join(ES.cacheDir(env), 'preview', String(id) + '.mp3');
  return (fs.existsSync(dest) && fs.statSync(dest).size > 200) ? dest : null;
}
function saveLocalPreview(id, src, env = process.env) {
  const dest = path.join(ES.cacheDir(env), 'preview', String(id) + '.mp3');
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
  return dest;
}

function safeId(id) { return typeof id === 'string' && SAFE_ID.test(id) ? id : null; }

function previewWindow(track, { seconds = PREVIEW_SECONDS } = {}) {
  if (!track || track.id === 'none') return null;
  const want = Math.min(15, Math.max(10, +seconds || PREVIEW_SECONDS));
  const dur = +track.duration_s || +track.length || 0;
  let start = 0;
  if (track.drop_s != null && Number.isFinite(+track.drop_s)) start = +track.drop_s;
  else if (track.drop_s_highlight != null && Number.isFinite(+track.drop_s_highlight)) start = +track.drop_s_highlight;
  else {
    const h = ES.pickHighlight(track.highlights);
    if (h && h.from != null && Number.isFinite(+h.from)) start = +h.from / 1000;
    else if (h && h.start_s != null && Number.isFinite(+h.start_s)) start = +h.start_s;
  }
  if (start < 0 || !Number.isFinite(start)) start = 0;
  let len = want;
  if (dur > 0) {
    if (dur <= want) { start = 0; len = dur; }
    else if (start + want > dur) start = dur - want;
  }
  return { start: Math.round(start * 1000) / 1000, seconds: Math.round(len * 1000) / 1000 };
}

function lookup(id, env = process.env) {
  if (!safeId(id) || id === 'none') return null;
  if (MUSIC.TRACKS[id] || MUSIC.LEGACY[id]) {
    const tid = MUSIC.resolve(id);
    const track = MUSIC.TRACKS[tid];
    return track ? { kind: 'mixkit', id: tid, track } : null;
  }
  const track = ES.trackById(id, env);
  return track ? { kind: 'epidemic', id, track } : null;
}

function localEpidemicFile(id, env = process.env) {
  const dest = path.join(ES.cacheDir(env), String(id) + '.mp3');
  return (fs.existsSync(dest) && fs.statSync(dest).size > 1000) ? dest : null;
}

function cutExcerpt(src, start, seconds, dest) {
  const args = ['-hide_banner', '-loglevel', 'error', '-y',
    '-ss', Number(start).toFixed(3), '-t', Number(seconds).toFixed(3),
    '-i', src, '-vn', '-acodec', 'libmp3lame', '-q:a', '5', dest];
  return new Promise((res, rej) => {
    execFile('ffmpeg', args, { maxBuffer: 1 << 20 }, e => {
      if (e || !fs.existsSync(dest) || fs.statSync(dest).size < 200) return rej(new Error('preview cut failed'));
      res(dest);
    });
  });
}

function tmpName(ext) {
  return path.join(os.tmpdir(), 'sr-preview-' + crypto.randomBytes(8).toString('hex') + ext);
}

function assertNotApiMedia(url) {
  if (FORBIDDEN_MEDIA.test(String(url || ''))) throw new Error('preview refused Epidemic stream/download URL as media');
}

async function fetchToFile(url, dest, { fetchImpl = globalThis.fetch } = {}) {
  assertNotApiMedia(url);
  const r = await fetchImpl(url, { headers: { accept: 'audio/*,application/vnd.apple.mpegurl,*/*' }, redirect: 'follow' });
  if (!r.ok) throw new Error('preview source unavailable');
  const buf = Buffer.from(await r.arrayBuffer());
  fs.writeFileSync(dest, buf);
  return dest;
}

function emptyLedger(cap = PREVIEW_CREDIT_CAP) {
  return { count: 0, cap, items: [] };
}
function creditCount(led) {
  return (led.items || []).filter(i => i && i.credit).length;
}
function normalizeLedger(data, cap = PREVIEW_CREDIT_CAP) {
  const led = data && typeof data === 'object' ? { items: Array.isArray(data.items) ? data.items.slice() : [], cap: cap } : emptyLedger(cap);
  led.cap = cap;
  led.count = creditCount(led);
  return led;
}

async function loadLedger(storage, cap = PREVIEW_CREDIT_CAP) {
  if (!storage) return { led: emptyLedger(cap), etag: null };
  if (typeof storage.getJSONEtag === 'function') {
    const { data, etag } = await storage.getJSONEtag(PREVIEW_LEDGER_KEY);
    return { led: normalizeLedger(data, cap), etag: etag || null };
  }
  if (typeof storage.exists === 'function' && await storage.exists(PREVIEW_LEDGER_KEY).catch(() => false)) {
    const data = await storage.getJSON(PREVIEW_LEDGER_KEY);
    return { led: normalizeLedger(data, cap), etag: null };
  }
  return { led: emptyLedger(cap), etag: null };
}

async function saveLedger(storage, led, etag) {
  if (!storage) throw new Error('preview ledger storage missing');
  const body = normalizeLedger(led);
  if (typeof storage.putJSONIfMatch === 'function') return storage.putJSONIfMatch(PREVIEW_LEDGER_KEY, body, etag);
  if (typeof storage.putJSON === 'function') return storage.putJSON(PREVIEW_LEDGER_KEY, body);
  throw new Error('preview ledger storage missing');
}

async function mutateLedger(storage, fn, { cap = PREVIEW_CREDIT_CAP, attempts = 8 } = {}) {
  let last;
  for (let i = 0; i < attempts; i++) {
    const { led, etag } = await loadLedger(storage, cap);
    const out = fn(led);
    if (out && out.skipWrite) return out;
    try {
      await saveLedger(storage, led, etag);
      return out || { led };
    } catch (e) {
      last = e;
      if (!(e instanceof PreconditionFailed) && e.code !== 'precondition_failed') throw e;
    }
  }
  throw last || new PreconditionFailed();
}

async function remainingCredits({ storage, cap = PREVIEW_CREDIT_CAP } = {}) {
  try {
    const { led } = await loadLedger(storage, cap);
    return Math.max(0, cap - (led.count || 0));
  } catch {
    return 0;
  }
}

// Reserve a credit slot before calling /stream. count is incremented on write.
async function reserveCredit(trackId, { storage, cap = PREVIEW_CREDIT_CAP } = {}) {
  const item = { id: 'pv_' + crypto.randomBytes(8).toString('hex'), track_id: trackId, at: new Date().toISOString(), result: 'reserved', credit: true };
  try {
    const out = await mutateLedger(storage, led => {
      if (creditCount(led) >= cap) return { skipWrite: true, ok: false, reason: 'cap', led, item: null };
      led.items.push(item);
      return { ok: true, led, item };
    }, { cap });
    return out;
  } catch {
    return { ok: false, reason: 'busy', item: null };
  }
}

async function finalizeCredit(itemId, { storage, result, credit, cap = PREVIEW_CREDIT_CAP } = {}) {
  if (!itemId) return null;
  try {
    const out = await mutateLedger(storage, led => {
      const item = (led.items || []).find(i => i && i.id === itemId);
      if (!item) return { skipWrite: true, led };
      item.result = result;
      item.credit = !!credit;
      item.finished_at = new Date().toISOString();
      return { led, item };
    }, { cap });
    return out && out.led;
  } catch {
    return null;
  }
}

function streamCallCharged(err, body) {
  if (body && !err) return true;
  const status = err && (err.status || err.statusCode);
  if (status >= 200 && status < 300) return true;
  if (status >= 400) return false; // Epidemic: failed preview calls are not charged
  return true; // timeout / network / unknown — count conservatively
}

async function cacheExcerpt(id, file, { env, storage } = {}) {
  try { saveLocalPreview(id, file, env); } catch {}
  if (storage && typeof storage.putFile === 'function') {
    try { await storage.putFile(previewCacheKey(id), file, 'audio/mpeg'); } catch {}
  }
}

async function isPreviewCached(id, { env = process.env, storage } = {}) {
  if (!id || id === 'none') return false;
  if (MUSIC.TRACKS[id] || MUSIC.LEGACY[id]) return !!MUSIC.fileFor(MUSIC.resolve(id));
  if (localEpidemicFile(id, env) || localPreviewFile(id, env)) return true;
  if (storage) {
    if (await storage.exists(ES.r2Key(id)).catch(() => false)) return true;
    if (await storage.exists(previewCacheKey(id)).catch(() => false)) return true;
  }
  return false;
}

function publicTrack(t, flags) {
  if (!t) return t;
  const { file, preview_url, previewUrl, link, ...rest } = t;
  return { ...rest, ...flags };
}

async function annotateTracks(tracks, { env = process.env, storage, cap = PREVIEW_CREDIT_CAP } = {}) {
  const credits = C.hasKey(env) ? await remainingCredits({ storage, cap }) : 0;
  const list = Array.isArray(tracks) ? tracks : [];
  const flags = await Promise.all(list.map(async t => {
    if (!t || !t.id || t.id === 'none') return { preview: false, preview_cached: false };
    const cached = await isPreviewCached(t.id, { env, storage });
    const mixkit = !!(MUSIC.TRACKS[t.id] || MUSIC.LEGACY[t.id]);
    const available = mixkit || cached || credits > 0;
    return { preview: available, preview_cached: cached };
  }));
  return list.map((t, i) => publicTrack(t, flags[i]));
}

async function resolveCached(found, { env, storage }) {
  const win = previewWindow(found.track);
  if (!win) return { error: 'none' };
  if (found.kind === 'mixkit') {
    const file = MUSIC.fileFor(found.id);
    if (!file) return { error: 'not_found', window: win };
    return { file, window: win, kind: 'mixkit', cleanup: [], alreadyCut: false };
  }
  const cleanup = [];
  const local = localEpidemicFile(found.id, env);
  if (local) return { file: local, window: win, kind: 'epidemic-cache', cleanup, alreadyCut: false };
  if (storage && await storage.exists(ES.r2Key(found.id)).catch(() => false)) {
    const tmp = tmpName('.mp3');
    await storage.getFile(ES.r2Key(found.id), tmp);
    cleanup.push(tmp);
    if (fs.existsSync(tmp) && fs.statSync(tmp).size > 1000) return { file: tmp, window: win, kind: 'epidemic-r2', cleanup, alreadyCut: false };
  }
  const localPrev = localPreviewFile(found.id, env);
  if (localPrev) return { file: localPrev, window: win, kind: 'epidemic-preview-cache', cleanup, alreadyCut: true };
  if (storage && await storage.exists(previewCacheKey(found.id)).catch(() => false)) {
    const tmp = tmpName('.mp3');
    await storage.getFile(previewCacheKey(found.id), tmp);
    cleanup.push(tmp);
    if (fs.existsSync(tmp) && fs.statSync(tmp).size > 200) return { file: tmp, window: win, kind: 'epidemic-preview-r2', cleanup, alreadyCut: true };
  }
  return { miss: true, window: win, cleanup };
}

async function resolveSource(id, opts = {}) {
  const { env = process.env, storage, fetchImpl, track, cap = PREVIEW_CREDIT_CAP, allowStream = true } = opts;
  const found = track ? { kind: track.source || (MUSIC.TRACKS[id] || MUSIC.LEGACY[id] ? 'mixkit' : 'epidemic'), id, track } : lookup(id, env);
  if (!found) return { error: id === 'none' ? 'none' : 'not_found' };

  const cached = await resolveCached(found, { env, storage });
  if (!cached.miss) return cached;

  const win = cached.window;
  const cleanup = cached.cleanup || [];
  const previewUrl = found.track.preview_url || found.track.previewUrl;
  if (previewUrl) {
    assertNotApiMedia(previewUrl);
    const tmp = tmpName('.bin');
    await fetchToFile(previewUrl, tmp, { fetchImpl });
    cleanup.push(tmp);
    return { file: tmp, window: win, kind: 'epidemic-preview-url', cleanup, alreadyCut: false };
  }

  if (!allowStream || found.kind !== 'epidemic') return { error: 'unavailable', window: win, kind: 'epidemic' };
  if (!C.hasKey(env)) return { error: 'unavailable', window: win, kind: 'epidemic' };

  const reserved = await reserveCredit(found.id, { storage, cap });
  if (!reserved.ok) return { error: reserved.reason === 'cap' ? 'cap' : 'unavailable', window: win, kind: 'epidemic', credits: reserved.led && reserved.led.count };

  let charged = true;
  let streamBody = null;
  try {
    streamBody = await C.stream(found.id, { env, fetchImpl });
    charged = streamCallCharged(null, streamBody);
  } catch (e) {
    charged = streamCallCharged(e, null);
    await finalizeCredit(reserved.item && reserved.item.id, { storage, cap, result: charged ? 'failed_charged' : 'failed_uncharged', credit: charged });
    const msg = C.redact(e && e.message ? e.message : 'stream failed', env);
    console.error('music preview stream', msg);
    return { error: 'unavailable', window: win, kind: 'epidemic', charged };
  }

  const url = streamBody && (streamBody.url || streamBody.previewUrl || streamBody.preview_url);
  if (!url || typeof url !== 'string') {
    await finalizeCredit(reserved.item && reserved.item.id, { storage, cap, result: 'failed_charged', credit: true });
    return { error: 'unavailable', window: win, kind: 'epidemic', charged: true };
  }

  try {
    assertNotApiMedia(url);
    const dest = tmpName('.mp3');
    cleanup.push(dest);
    try {
      await cutExcerpt(url, win.start, win.seconds, dest);
    } catch {
      const raw = tmpName('.bin');
      cleanup.push(raw);
      await fetchToFile(url, raw, { fetchImpl });
      await cutExcerpt(raw, win.start, win.seconds, dest);
    }
    await cacheExcerpt(found.id, dest, { env, storage });
    await finalizeCredit(reserved.item && reserved.item.id, { storage, cap, result: 'ok', credit: true });
    return { file: dest, window: win, kind: 'epidemic-stream', cleanup, alreadyCut: true, charged: true };
  } catch (e) {
    await finalizeCredit(reserved.item && reserved.item.id, { storage, cap, result: 'failed_charged', credit: true });
    const msg = C.redact(e && e.message ? e.message : 'preview materialize failed', env);
    console.error('music preview stream', msg);
    return { error: 'unavailable', window: win, kind: 'epidemic', charged: true };
  }
}

async function previewBytesUnlocked(id, opts = {}) {
  const sid = safeId(id);
  if (!sid) return { error: 'not_found' };
  if (sid === 'none') return { error: 'none' };
  const cleanup = [];
  try {
    const src = await resolveSource(sid, opts);
    (src.cleanup || []).forEach(f => cleanup.push(f));
    if (src.error || !src.file) {
      const { led } = await loadLedger(opts.storage, opts.cap).catch(() => ({ led: emptyLedger(opts.cap) }));
      return { error: src.error || 'unavailable', credits: led.count, kind: src.kind };
    }
    let dest = src.file;
    if (!src.alreadyCut) {
      dest = tmpName('.mp3');
      cleanup.push(dest);
      await cutExcerpt(src.file, src.window.start, src.window.seconds, dest);
    }
    const buf = fs.readFileSync(dest);
    const { led } = await loadLedger(opts.storage, opts.cap).catch(() => ({ led: emptyLedger(opts.cap) }));
    return { buf, contentType: 'audio/mpeg', window: src.window, kind: src.kind, bytes: buf.length, credits: led.count };
  } finally {
    for (const f of cleanup) {
      try {
        if (f && f.startsWith(path.join(os.tmpdir(), 'sr-preview-'))) fs.unlinkSync(f);
      } catch {}
    }
  }
}

async function previewBytes(id, opts = {}) {
  const sid = safeId(id) || String(id || '');
  const prev = inflight.get(sid);
  if (prev) return prev;
  const p = previewBytesUnlocked(sid, opts).finally(() => { if (inflight.get(sid) === p) inflight.delete(sid); });
  inflight.set(sid, p);
  return p;
}

function noSecretPayload(obj, env = process.env) {
  const k = String(env.EPIDEMIC_API_KEY || '').trim();
  const dump = JSON.stringify(obj);
  if (k && dump.includes(k)) throw new Error('refusing to send a leaked secret');
  return obj;
}

function attach(app, { wrap, storage, env = process.env, fetchImpl, cap = PREVIEW_CREDIT_CAP } = {}) {
  const h = wrap || (fn => (q, s) => fn(q, s).catch(() => s.status(500).json({ error: 'Preview unavailable' })));
  app.get('/api/music/preview/:id', h(async (q, s) => {
    try {
      const out = await previewBytes(q.params.id, { env, storage, fetchImpl, cap });
      const credits = out.credits != null ? out.credits : (await remainingCredits({ storage, cap }).then(r => cap - r).catch(() => undefined));
      if (credits != null) s.set('X-Preview-Credits', String(credits));
      if (out.kind) s.set('X-Preview-Source', String(out.kind));
      if (out.error === 'none') return s.status(404).json(noSecretPayload({ error: 'No music selected' }, env));
      if (out.error === 'cap' || !out.buf) return s.status(out.error === 'cap' ? 429 : 404).json(noSecretPayload({ error: 'Preview unavailable' }, env));
      s.set('Content-Type', out.contentType || 'audio/mpeg');
      s.set('Cache-Control', 'private, max-age=120');
      s.set('X-Preview-Seconds', String(out.window.seconds));
      s.set('X-Preview-Start', String(out.window.start));
      return s.send(out.buf);
    } catch (e) {
      const msg = C.redact(e && e.message ? e.message : 'preview failed', env);
      console.error('music preview', msg);
      return s.status(500).json({ error: 'Preview unavailable' });
    }
  }));
}

module.exports = {
  PREVIEW_SECONDS, PREVIEW_CREDIT_CAP, PREVIEW_LEDGER_KEY,
  previewWindow, lookup, resolveSource, previewBytes, attach, annotateTracks,
  isPreviewCached, previewCacheKey, remainingCredits, loadLedger, reserveCredit,
  finalizeCredit, streamCallCharged, creditCount, SAFE_ID
};

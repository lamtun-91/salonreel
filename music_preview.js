'use strict';
// Studio music-preview excerpts (10–15s). Epidemic audio is served from an existing
// local or R2 cache, or from a track's preview_url when already present. This path
// never calls GET /v0/tracks/{id}/stream or /hls (those count as Preview credits on
// the Free plan: 100 lifetime streams), never calls the download endpoint, never
// writes the download ledger, and never writes the local or R2 music cache.
// Official track metadata has no preview_url field; Adapt's previewUrl is unrelated.
const fs = require('fs'), path = require('path'), os = require('os'), crypto = require('crypto');
const { execFile } = require('child_process');
const MUSIC = require('./music');
const ES = require('./epidemic_music');
const C = require('./epidemic_client');

const PREVIEW_SECONDS = 12;
const SAFE_ID = /^[\w.-]+$/;
const FORBIDDEN_API = /\/v0\/tracks\/[^/]+\/(stream|hls|download)\b/i;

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

function assertNotApiUrl(url) {
  if (FORBIDDEN_API.test(String(url || ''))) throw new Error('preview refused Epidemic stream/download URL');
}

async function fetchToFile(url, dest, { fetchImpl = globalThis.fetch, env = process.env } = {}) {
  assertNotApiUrl(url);
  const r = await fetchImpl(url, { headers: { accept: 'audio/*,*/*' }, redirect: 'follow' });
  if (!r.ok) throw new Error('preview source unavailable');
  const buf = Buffer.from(await r.arrayBuffer());
  fs.writeFileSync(dest, buf);
  return dest;
}

// Resolve a readable audio file for the excerpt. Never writes the Epidemic cache or ledger.
async function resolveSource(id, { env = process.env, storage, fetchImpl, track } = {}) {
  const found = track ? { kind: track.source || (MUSIC.TRACKS[id] || MUSIC.LEGACY[id] ? 'mixkit' : 'epidemic'), id, track } : lookup(id, env);
  if (!found) return { error: id === 'none' ? 'none' : 'not_found' };
  const win = previewWindow(found.track);
  if (!win) return { error: 'none' };

  if (found.kind === 'mixkit') {
    const file = MUSIC.fileFor(found.id);
    if (!file) return { error: 'not_found' };
    return { file, window: win, kind: 'mixkit', cleanup: [] };
  }

  const cleanup = [];
  const local = localEpidemicFile(found.id, env);
  if (local) return { file: local, window: win, kind: 'epidemic-cache', cleanup };

  const key = ES.r2Key(found.id);
  if (storage && await storage.exists(key).catch(() => false)) {
    const tmp = tmpName('.mp3');
    await storage.getFile(key, tmp);
    cleanup.push(tmp);
    if (fs.existsSync(tmp) && fs.statSync(tmp).size > 1000) return { file: tmp, window: win, kind: 'epidemic-r2', cleanup };
  }

  const previewUrl = found.track.preview_url || found.track.previewUrl;
  if (previewUrl) {
    assertNotApiUrl(previewUrl);
    const tmp = tmpName('.bin');
    await fetchToFile(previewUrl, tmp, { fetchImpl, env });
    cleanup.push(tmp);
    return { file: tmp, window: win, kind: 'epidemic-preview-url', cleanup };
  }

  return { error: 'unavailable', window: win, kind: 'epidemic' };
}

async function previewBytes(id, opts = {}) {
  const sid = safeId(id);
  if (!sid) return { error: 'not_found' };
  if (sid === 'none') return { error: 'none' };
  const cleanup = [];
  try {
    const src = await resolveSource(sid, opts);
    (src.cleanup || []).forEach(f => cleanup.push(f));
    if (src.error || !src.file) return { error: src.error || 'unavailable' };
    const dest = tmpName('.mp3');
    cleanup.push(dest);
    await cutExcerpt(src.file, src.window.start, src.window.seconds, dest);
    const buf = fs.readFileSync(dest);
    return { buf, contentType: 'audio/mpeg', window: src.window, kind: src.kind, bytes: buf.length };
  } finally {
    for (const f of cleanup) try { fs.unlinkSync(f); } catch {}
  }
}

function noSecretPayload(obj, env = process.env) {
  const k = String(env.EPIDEMIC_API_KEY || '').trim();
  const dump = JSON.stringify(obj);
  if (k && dump.includes(k)) throw new Error('refusing to send a leaked secret');
  return obj;
}

function attach(app, { wrap, storage, env = process.env, fetchImpl } = {}) {
  const h = wrap || (fn => (q, s) => fn(q, s).catch(() => s.status(500).json({ error: 'Preview unavailable' })));
  app.get('/api/music/preview/:id', h(async (q, s) => {
    try {
      const out = await previewBytes(q.params.id, { env, storage, fetchImpl });
      if (out.error === 'none') return s.status(404).json(noSecretPayload({ error: 'No music selected' }, env));
      if (!out.buf) return s.status(404).json(noSecretPayload({ error: 'Preview unavailable' }, env));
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

module.exports = { PREVIEW_SECONDS, previewWindow, lookup, resolveSource, previewBytes, attach, SAFE_ID };

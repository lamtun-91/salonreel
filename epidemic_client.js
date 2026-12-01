'use strict';
// Epidemic Sound Partner API client (prototype). Auth is API Key as a Bearer token.
// New integrations do not need the deprecated user-token / Partner Token flow.
// Free tier is for prototyping only: never log or commit the key.
const fs = require('fs'), path = require('path'), { URLSearchParams } = require('url');

const BASE = 'https://api.epidemicsound.com';
const DEFAULT_TIMEOUT_MS = 20000;
const DOWNLOAD_TARGET = 15;
const DOWNLOAD_HARD_MAX = 19; // stop before ~20 of the free-tier ~25/month
const DEFAULT_LEDGER = path.join(__dirname, 'data', 'epidemic', 'download_ledger.json');

function key(env = process.env) { return String(env.EPIDEMIC_API_KEY || '').trim(); }
function hasKey(env = process.env) { return !!key(env); }
function redact(s, env = process.env) {
  s = String(s ?? '');
  const k = key(env);
  if (k) s = s.split(k).join('[redacted]');
  return s.replace(/Bearer\s+\S+/gi, 'Bearer [redacted]');
}

class EpidemicError extends Error {
  constructor(message, extra = {}) { super(message); this.name = 'EpidemicError'; Object.assign(this, extra); }
}

function qs(params = {}) {
  const u = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v == null || v === '') continue;
    if (Array.isArray(v)) v.forEach(x => { if (x != null && x !== '') u.append(k, String(x)); });
    else u.set(k, String(v));
  }
  return u.toString();
}

function ledgerPath(env = process.env) { return env.EPIDEMIC_DOWNLOAD_LEDGER || DEFAULT_LEDGER; }
function readLedger(env = process.env) {
  const f = ledgerPath(env);
  try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return { count: 0, target: DOWNLOAD_TARGET, hard_max: DOWNLOAD_HARD_MAX, items: [] }; }
}
function writeLedger(led, env = process.env) {
  const f = ledgerPath(env);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify(led, null, 2));
  return led;
}
function downloadCount(env = process.env) { return readLedger(env).count || 0; }
function canDownload(n = 1, env = process.env) { return downloadCount(env) + n <= DOWNLOAD_HARD_MAX; }

async function request(method, pth, { query, timeoutMs = DEFAULT_TIMEOUT_MS, fetchImpl = globalThis.fetch, env = process.env, headers = {} } = {}) {
  const k = key(env);
  if (!k) throw new EpidemicError('EPIDEMIC_API_KEY is not set', { code: 'no_key', status: 401 });
  const url = BASE + pth + (query && Object.keys(query).length ? (pth.includes('?') ? '&' : '?') + qs(query) : '');
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), timeoutMs);
  let r;
  try {
    r = await fetchImpl(url, { method, headers: { accept: 'application/json', Authorization: 'Bearer ' + k, ...headers }, signal: ac.signal });
  } catch (e) {
    clearTimeout(t);
    const err = new EpidemicError('Epidemic request failed: ' + redact(e.message, env), { code: e.name === 'AbortError' ? 'timeout' : 'network' });
    throw err;
  }
  clearTimeout(t);
  const text = await r.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = { raw: text.slice(0, 400) }; }
  if (!r.ok) {
    const msg = body?.error?.message || body?.message || body?.error || r.statusText || 'request failed';
    throw new EpidemicError(`Epidemic ${method} ${pth} -> ${r.status}: ${redact(typeof msg === 'string' ? msg : JSON.stringify(msg), env)}`, {
      status: r.status, code: 'http_' + r.status, body: body && { error: body.error, message: body.message, code: body.code || body?.error?.code }
    });
  }
  return body;
}

function search(params = {}, o = {}) {
  const query = {};
  for (const k of ['term', 'bpmMin', 'bpmMax', 'mood', 'genre', 'vocalType', 'sort', 'order', 'limit', 'offset', 'filterBehaviour']) {
    if (params[k] != null) query[k] = params[k];
  }
  return request('GET', '/v0/tracks/search', { ...o, query });
}
function moods(params = {}, o = {}) { return request('GET', '/v0/moods', { ...o, query: params }); }
function beats(trackId, o = {}) { return request('GET', `/v0/tracks/${encodeURIComponent(trackId)}/beats`, o); }
function highlights(trackId, durations = [18, 25], o = {}) {
  const duration = Array.isArray(durations) ? durations : [durations];
  return request('GET', `/v0/tracks/${encodeURIComponent(trackId)}/highlights`, { ...o, query: { duration } });
}
function stream(trackId, o = {}) { return request('GET', `/v0/tracks/${encodeURIComponent(trackId)}/stream`, o); }
async function downloadLink(trackId, { format = 'mp3', quality = 'normal', ...o } = {}) {
  return request('GET', `/v0/tracks/${encodeURIComponent(trackId)}/download`, { ...o, query: { format, quality } });
}

// Counts against the free-tier download quota. Hard-stops at DOWNLOAD_HARD_MAX.
async function downloadToFile(trackId, dest, o = {}) {
  const env = o.env || process.env;
  if (!canDownload(1, env)) throw new EpidemicError(`Epidemic download cap reached (${DOWNLOAD_HARD_MAX} hard max for this prototype)`, { code: 'download_cap', status: 429 });
  const link = await downloadLink(trackId, o);
  const url = link?.url;
  if (!url) throw new EpidemicError('Epidemic download response had no url', { code: 'bad_response' });
  const fetchImpl = o.fetchImpl || globalThis.fetch;
  const r = await fetchImpl(url, { signal: AbortSignal.timeout(o.timeoutMs || 60000) });
  if (!r.ok) throw new EpidemicError(`Epidemic CDN download -> ${r.status}`, { status: r.status, code: 'cdn_' + r.status });
  const buf = Buffer.from(await r.arrayBuffer());
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, buf);
  const led = readLedger(env);
  led.count = (led.count || 0) + 1;
  led.items = led.items || [];
  led.items.push({ id: trackId, dest, bytes: buf.length, at: new Date().toISOString() });
  led.target = DOWNLOAD_TARGET; led.hard_max = DOWNLOAD_HARD_MAX;
  writeLedger(led, env);
  return { dest, bytes: buf.length, expires: link.expires || null, count: led.count };
}

module.exports = {
  BASE, DOWNLOAD_TARGET, DOWNLOAD_HARD_MAX, EpidemicError, key, hasKey, redact, qs, request,
  search, moods, beats, highlights, stream, downloadLink, downloadToFile,
  readLedger, writeLedger, downloadCount, canDownload, ledgerPath
};

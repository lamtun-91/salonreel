// SalonReel backend: upload -> keyframes -> vision LLM -> copy LLM -> ffmpeg render -> Instagram Reels publish
require('dotenv').config();
const express = require('express'), multer = require('multer');
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const { execFile } = require('child_process');

const PORT = +process.env.PORT || 3000;
const D = (...p) => path.join(__dirname, 'data', ...p);
['uploads', 'frames', 'renders', 'music', 'tmp'].forEach(d => fs.mkdirSync(D(d), { recursive: true }));
const JOBS = D('scheduled.json');
const FONT = process.env.FONT_FILE || '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf';

const run = (cmd, args) => new Promise((res, rej) =>
  execFile(cmd, args, { maxBuffer: 1 << 26 }, (e, out, err) => e ? rej(new Error(`${cmd} failed: ${(err || e.message).slice(-800)}`)) : res(out)));
const id = () => crypto.randomBytes(6).toString('hex');

// ---------- config ----------
function cfg() {
  const provider = (process.env.LLM_PROVIDER || 'grok').toLowerCase();
  const llmKey = provider === 'claude' ? process.env.ANTHROPIC_API_KEY : process.env.XAI_API_KEY;
  return {
    provider, llmLive: !!llmKey,
    igLive: !!(process.env.IG_ACCESS_TOKEN && process.env.IG_USER_ID && process.env.PUBLIC_BASE_URL),
    xaiModel: process.env.XAI_MODEL || 'grok-4.7',
    qcModel: process.env.QC_MODEL || 'grok-4.5',
    claudeModel: process.env.ANTHROPIC_MODEL || 'claude-sonnet-4-5',
  };
}

// ---------- music: licensed library in ./music (Mixkit Stock Music Free License, see music/manifest.json) ----------
const MUSIC = require('./music');
const TRACKS = MUSIC.TRACKS;
async function ensureMusic() {
  const missing = Object.keys(TRACKS).filter(k => k !== 'none' && !MUSIC.fileFor(k));
  if (missing.length) console.error('music files missing:', missing.join(', '));
}
async function ensureSample() {
  const f = D('uploads', 'sample.mp4'), A = n => path.join(__dirname, 'assets', n);
  if (fs.existsSync(f)) return;
  const z = "scale=1440:2560,zoompan=z='min(zoom+0.0012,1.12)':d=150:s=720x1280:fps=30,setsar=1";
  await run('ffmpeg', ['-y', '-loop', '1', '-t', '5', '-i', A('sample_front.jpg'), '-loop', '1', '-t', '5', '-i', A('sample_back.jpg'),
    '-filter_complex', `[0:v]${z}[a];[1:v]${z}[b];[a][b]xfade=transition=fade:duration=1:offset=4,format=yuv420p[v]`, '-map', '[v]', '-c:v', 'libx264', '-t', '9', f]);
}
async function probe(f) {
  const j = JSON.parse(await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type', '-of', 'json', f]));
  return { duration: +j.format.duration || 8, hasAudio: j.streams.some(s => s.codec_type === 'audio') };
}
const videoPath = vid => { if (!/^[\w.-]+$/.test(vid)) throw new Error('bad id'); const f = D('uploads', vid); if (!fs.existsSync(f)) throw new Error('video not found'); return f; };

// ---------- LLM ----------
// Every AI call has a timeout (a hung connection used to stall a job for minutes) and one retry on network errors.
async function llm(opts) {
  try { return await llmOnce(opts); }
  catch (e) { if (opts.retry === false || !/fetch failed|ETIMEDOUT|ECONNRESET|socket|aborted|timeout/i.test(String(e.message) + String(e.cause?.code || ''))) throw e;
    console.error('AI call failed, retrying once:', e.message); return llmOnce(opts); }
}
async function llmOnce({ system, text, images = [], timeoutMs, detail = 'high', effort, model }) {
  const t0 = Date.now();
  const signal = AbortSignal.timeout(timeoutMs || +process.env.LLM_TIMEOUT_MS || 150000);
  const c = cfg();
  const xaiModel = model || c.xaiModel;
  if (c.provider === 'claude') {
    const content = [...images.map(b64 => ({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: b64 } })), { type: 'text', text }];
    const r = await fetch('https://api.anthropic.com/v1/messages', { method: 'POST',
      headers: { 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({ model: c.claudeModel, max_tokens: 1500, system, messages: [{ role: 'user', content }] }), signal });
    const j = await r.json(); if (!r.ok) throw new Error('Claude: ' + JSON.stringify(j.error || j));
    return j.content.map(x => x.text || '').join('');
  }
  const content = [...images.map(b64 => ({ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + b64, detail } })), { type: 'text', text }];
  const r = await fetch('https://api.x.ai/v1/chat/completions', { method: 'POST',
    headers: { Authorization: 'Bearer ' + process.env.XAI_API_KEY, 'content-type': 'application/json' },
    body: JSON.stringify({ model: xaiModel, ...(effort ? { reasoning_effort: effort } : {}), messages: [{ role: 'system', content: system }, { role: 'user', content }] }), signal });
  const j = await r.json();
  if (!r.ok && effort && /reasoning/i.test(JSON.stringify(j))) return llmOnce({ system, text, images, timeoutMs, detail, model }); // model without effort control
  if (!r.ok) throw new Error('AI: ' + JSON.stringify(j.error || j));
  const ms = Date.now() - t0, usd = j.usage?.cost_in_usd_ticks != null ? (j.usage.cost_in_usd_ticks / 1e10).toFixed(4) : null;
  console.log('llm', xaiModel, ms + 'ms', usd != null ? '$' + usd : '', (images.length || 0) + 'img');
  return j.choices[0].message.content;
}
const parseJSON = s => JSON.parse(s.slice(s.indexOf('{'), s.lastIndexOf('}') + 1));

const P = require('./pipeline');

// ---------- Instagram ----------
const GRAPH = 'https://graph.facebook.com/' + (process.env.IG_GRAPH_VERSION || 'v21.0');
async function igPublish(renderFile, caption) {
  const tok = process.env.IG_ACCESS_TOKEN, uid = process.env.IG_USER_ID;
  const video_url = process.env.PUBLIC_BASE_URL.replace(/\/$/, '') + '/renders/' + renderFile;
  const post = async (p, params) => { const r = await fetch(`${GRAPH}/${p}`, { method: 'POST', body: new URLSearchParams({ ...params, access_token: tok }) }); const j = await r.json(); if (!r.ok || j.error) throw new Error('Instagram: ' + JSON.stringify(j.error || j)); return j; };
  const c = await post(`${uid}/media`, { media_type: 'REELS', video_url, caption, share_to_feed: 'true' });
  for (let i = 0; i < 60; i++) { // poll up to ~5 min
    await new Promise(r => setTimeout(r, 5000));
    const s = await (await fetch(`${GRAPH}/${c.id}?fields=status_code,status&access_token=${tok}`)).json();
    if (s.status_code === 'FINISHED') break;
    if (s.status_code === 'ERROR' || s.status_code === 'EXPIRED') throw new Error('Instagram processing: ' + (s.status || s.status_code));
    if (i === 59) throw new Error('Instagram processing timed out');
  }
  const p = await post(`${uid}/media_publish`, { creation_id: c.id });
  return { mediaId: p.id, containerId: c.id };
}
// simple persisted scheduler (Graph API has no native Reels scheduling; server must be running at the time)
const loadJobs = () => { try { return JSON.parse(fs.readFileSync(JOBS)); } catch { return []; } };
const saveJobs = j => fs.writeFileSync(JOBS, JSON.stringify(j, null, 2));
async function tick() {
  const jobs = loadJobs(); let changed = false;
  for (const j of jobs) if (j.status === 'scheduled' && Date.parse(j.when) <= Date.now()) {
    j.status = 'publishing'; saveJobs(jobs); changed = true;
    try { Object.assign(j, cfg().igLive ? await igPublish(j.render, j.caption) : { mock: true }, { status: 'published', at: new Date().toISOString() }); }
    catch (e) { j.status = 'failed'; j.error = e.message; }
  }
  if (changed) saveJobs(jobs);
}
if (process.env.ENABLE_IG_PUBLISH === '1') setInterval(() => tick().catch(console.error), 30000);

// ---------- routes ----------
const app = express(); app.use(express.json({ limit: '1mb' }));
app.use(require('./routes_avatar').staticGuard()); // AI Twin page hidden unless ENABLE_AI_TWIN=1
app.use(require('./routes_avatar').homeGuard()); // strip visible Twin links from / when the flag is off
app.use(express.static(path.join(__dirname, 'public')));
app.use('/renders', express.static(D('renders')));
app.use('/uploads', express.static(D('uploads')));
const upload = multer({ storage: multer.diskStorage({ destination: D('uploads'), filename: (q, f, cb) => cb(null, id() + (path.extname(f.originalname).toLowerCase().replace(/[^.\w]/g, '') || '.mp4')) }),
  limits: { fileSize: 500 << 20 }, fileFilter: (q, f, cb) => cb(null, /^video\//.test(f.mimetype)) });
const wrap = fn => (q, s) => fn(q, s).catch(e => { console.error(e); s.status(500).json({ error: e.message }); });

app.get('/api/config', (q, s) => { const c = cfg(); s.json({ provider: c.provider, llmLive: c.llmLive, igLive: c.igLive, tracks: Object.entries(TRACKS).map(([k, v]) => ({ id: k, label: v.label })) }); });
app.post('/api/upload', upload.single('video'), wrap(async (q, s) => {
  if (!q.file) return s.status(400).json({ error: 'no video' });
  s.json({ videoId: q.file.filename, url: '/uploads/' + q.file.filename, ...(await probe(q.file.path)) });
}));
app.post('/api/sample', wrap(async (q, s) => { await ensureSample(); s.json({ videoId: 'sample.mp4', url: '/uploads/sample.mp4', ...(await probe(D('uploads', 'sample.mp4'))) }); }));

app.post('/api/analyze', wrap(async (q, s) => {
  const f = videoPath(q.body.videoId), { duration: full } = await probe(f), duration = Math.min(full, 90), fid = id();
  const n = Math.max(6, Math.min(12, Math.round(duration / 1.5)));
  const stamps = Array.from({ length: n }, (_, i) => (i + 0.5) * duration / n);
  if (!cfg().llmLive) return s.json({ mode: 'demo', frames: n, duration, look: P.mockLook(duration) });
  const images = [];
  for (const [i, t] of stamps.entries()) {
    const out = D('frames', `${fid}_${i}.jpg`);
    await run('ffmpeg', ['-y', '-ss', t.toFixed(2), '-i', f, '-frames:v', '1', '-vf', 'scale=640:-2', '-q:v', '5', out]);
    if (fs.existsSync(out)) { images.push(fs.readFileSync(out).toString('base64')); fs.unlinkSync(out); }
  }
  const txt = await llm({ system: P.visionSystem, images, text: P.visionPrompt(stamps, duration) });
  s.json({ mode: 'live', provider: cfg().provider, frames: images.length, duration, look: P.cleanLook(parseJSON(txt), duration) });
}));

app.post('/api/generate', wrap(async (q, s) => {
  const { look, tone = 'luxe', profile = {} } = q.body, t = String(tone).toLowerCase();
  const duration = Math.min(+q.body.duration || 15, 90);
  if (!look || look.has_haircut === false) return s.json({ mode: cfg().llmLive ? 'live' : 'demo', error: 'no_haircut' });
  if (!cfg().llmLive) return s.json({ mode: 'demo', ...P.cleanCopy(P.mockCopy(look, t, profile, duration), duration) });
  const txt = await llm({ system: P.copySystem, text: P.copyPrompt({ look, tone: t, profile, duration }) });
  const c = P.cleanCopy(parseJSON(txt), duration);
  if (!c.error && !c.script.length) throw new Error('AI returned no usable timed script lines; try Regenerate');
  s.json({ mode: 'live', ...c });
}));

app.post('/api/render', wrap(async (q, s) => {
  const { videoId, salon = '', track = MUSIC.DEFAULT, tone = 'luxe' } = q.body;
  const f = videoPath(videoId), { duration: full, hasAudio } = await probe(f), duration = Math.min(full, 90);
  let lines = Array.isArray(q.body.lines) ? q.body.lines : [];
  lines = lines.every(l => typeof l === 'string') ? P.autoTime(lines.filter(x => x.trim()), duration) : P.cleanSegments(lines, duration, 'text');
  const rid = id(), ass = D('tmp', rid + '.ass'), out = D('renders', rid + '.mp4');
  fs.writeFileSync(ass, P.buildAss({ lines, salon, duration, tone: String(tone).toLowerCase() }));
  const vf = `scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,setsar=1,fps=30,subtitles=${ass}:fontsdir=/usr/share/fonts/truetype/dejavu`;
  const music = track === 'none' ? null : MUSIC.fileFor(track);
  const args = ['-y', '-i', f]; let map;
  if (music) { args.push('-stream_loop', '-1', '-i', music);
    map = hasAudio ? ['-filter_complex', '[0:a]volume=0.35[a0];[1:a]volume=0.8[a1];[a0][a1]amix=inputs=2:duration=first[a]', '-map', '0:v', '-map', '[a]'] : ['-map', '0:v', '-map', '1:a'];
  } else if (hasAudio) map = ['-map', '0:v', '-map', '0:a'];
  else { args.push('-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo'); map = ['-map', '0:v', '-map', '1:a']; }
  args.push('-vf', vf, ...map, '-t', String(duration), '-c:v', 'libx264', '-preset', 'veryfast', '-profile:v', 'high', '-pix_fmt', 'yuv420p', '-crf', '21', '-c:a', 'aac', '-b:a', '128k', '-ar', '44100', '-movflags', '+faststart', '-shortest', out);
  await run('ffmpeg', args); fs.unlinkSync(ass);
  s.json({ renderId: rid + '.mp4', url: '/renders/' + rid + '.mp4', duration, lines });
}));

// MVP: Instagram publishing disabled (set ENABLE_IG_PUBLISH=1 to re-enable; code kept dormant)
if (process.env.ENABLE_IG_PUBLISH === '1') app.post('/api/publish', wrap(async (q, s) => {
  const { renderId, caption = '', when } = q.body;
  if (!/^[\w]+\.mp4$/.test(renderId || '') || !fs.existsSync(D('renders', renderId))) return s.status(400).json({ error: 'render first' });
  if (caption.length > 2200) return s.status(400).json({ error: 'caption over 2200 chars' });
  const live = cfg().igLive;
  if (when && Date.parse(when) > Date.now() + 60000) {
    const jobs = loadJobs(), job = { id: id(), render: renderId, caption, when: new Date(when).toISOString(), status: 'scheduled', live };
    jobs.push(job); saveJobs(jobs); return s.json({ mode: live ? 'live' : 'demo', scheduled: job });
  }
  if (!live) return s.json({ mode: 'demo', published: false, message: 'Demo mode: Instagram credentials not set, nothing was posted.' });
  s.json({ mode: 'live', published: true, ...(await igPublish(renderId, caption)) });
}));
app.get('/api/scheduled', (q, s) => s.json(loadJobs()));

require('./routes_studio')({ app, llm, parseJSON, run, probe, cfg, TRACKS, D, id, wrap, express });
if (process.env.ENABLE_AI_TWIN === '1') require('./routes_avatar')({ app, llm, parseJSON, run, probe, cfg, TRACKS, D, id, wrap, express }); // "Your AI Twin" (M1 stub)
else require('./routes_avatar').mountDisabled(app); // config enabled:false; all other /api/twin/* 403 before any vendor call
Promise.all([ensureMusic(), ensureSample()]).then(() => app.listen(PORT, async () => {
  console.log('Storage:', require('./storage').R2 ? 'R2 ' + await require('./storage').ensureCors([process.env.PUBLIC_BASE_URL, 'http://localhost:' + PORT].filter(Boolean)) : 'local disk');
  const c = cfg(); console.log(`SalonReel on :${PORT} | LLM ${c.provider} ${c.llmLive ? 'LIVE' : 'DEMO'} | Instagram ${c.igLive ? 'LIVE' : 'DEMO'}`);
})).catch(e => { console.error(e); process.exit(1); });

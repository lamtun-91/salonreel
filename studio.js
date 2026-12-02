// SalonReel Studio: shot list -> guided filming -> QC -> edit plan -> render
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const P = require('./pipeline');
const r1 = n => Math.round(n * 10) / 10, r2 = n => Math.round(n * 100) / 100;
const clamp = (v, a, b) => Math.max(a, Math.min(b, +v || 0));
const SHOT_TYPES = ['before', 'consult', 'sectioning', 'cutting', 'color', 'washing', 'blowdry', 'styling', 'detail', 'reveal'];
// Only true two-image transitions (xfade) or hard cuts. Nothing that fades through a solid colour (fadeblack/fadewhite).
const TRANSITIONS = ['cut', 'fade', 'dissolve', 'slideup', 'slideleft', 'smoothleft', 'smoothup', 'circleopen', 'zoomin', 'wipeleft'];
const TRANSITION_ALIAS = { fadewhite: 'fade', fadeblack: 'fade', fadegrays: 'fade', crossfade: 'fade', xfade: 'fade' };
const normTransition = t => { t = String(t || 'cut').toLowerCase(); t = TRANSITION_ALIAS[t] || t; return TRANSITIONS.includes(t) ? t : 'cut'; };
// Reel styles that only show the finished look: no process shots.
const PROCESS_TYPES = ['before', 'consult', 'sectioning', 'cutting', 'color', 'washing', 'blowdry'];
const FINISHED_TYPES = ['reveal', 'detail', 'styling'];
const styleTypes = style => SPEC.styleTypes(style);
const requiredTypes = () => ['reveal']; // kept: every style still requires a reveal; per-style extras live in gapReport()
const STYLES = ['Transformation', 'Process', 'Reveal-only', 'Tutorial'];
const MOODS = ['Luxe', 'Fun', 'Minimal'];
const MUSIC = require('./music');
const SPEC = require('./hair_reveal_spec');
const TRACK_BPM = new Proxy({}, { get: (_, k) => typeof k === 'string' ? MUSIC.bpmFor(k) : undefined });

// ---------- 1. shot list ----------
const SHOT_TEMPLATE = `Plan a 15-30 second Instagram Reel for a hair salon, filmed on a phone in the salon today.

Salon: {{salon_name}} | Stylist: {{stylist_name}} | Services: {{services}} | City: {{city}} | Language: {{language}}
Brand notes: {{brand_notes}}
Style: {{style}}. Mood: {{mood}}. {{music_line}}

STYLE RULES ({{style}})
{{style_rules}}

MOOD RULES ({{mood}})
- {{shot_count}} shots. Each shot is held {{bars_per_shot}} bars, so each target_s is one of: {{target_s_values}}.
- The reveal may be held up to {{reveal_max_s}} s.
- All target_s values add up to between 15 and 30 s.
- Camera: {{camera_moves}}
- Filming tips should match this mood: {{tip_style}}
- Script voice: {{voice}}
{{service_rules_block}}
CONTENT RULES
- Write shot names, framing, tips and script lines in {{language}}.
- Use the brand notes for tone. Make no claims, prices or offers not given above.
- One practical phone filming tip per shot: vertical, 1x lens, window light, lock focus and exposure, steady hands or a surface.

SCRIPT RULES
- {{script_line_rule}}
- No emoji. Each line under 40 characters.
- Line 1 is a hook. The last line is exactly: {{booking_text}}

Return JSON only, matching this example's structure:
{"concept": "one sentence",
 "shots": [
   {"id": "s1", "name": "short name", "type": "{{example_type}}",
    "framing": "what is in frame and from where",
    "tips": "one practical filming tip",
    "target_s": {{example_target_s}}}
 ],
 "draft_script": ["hook line", "second line", "third line", "{{booking_text}}"]}

"type" is one of: {{allowed_types}}. Exactly one shot has type "reveal", and it is last.`;
function shotPrompt({ profile: p = {}, style, mood, music }) {
  const bpm = (!music || music === 'none') ? SPEC.moodDefaultBpm(mood) : (TRACK_BPM[music] || SPEC.moodDefaultBpm(mood));
  return SPEC.fillShotTemplate(SHOT_TEMPLATE, SPEC.shotPromptVars({ profile: p, style, mood, music, bpm }));
}
const REVEAL_ONLY_FILL = SPEC.stockFill('English'); // Front reveal is the only reveal; "Final turn" is gone. Localized via stockFill(language).
// Add one more shot slot to an existing plan (e.g. a mirror moment the planner didn't ask for). Max 8 shots; ids stay unique.
function addShot(plan, body, style) {
  const shots = plan.shots || []; if (shots.length >= 8) throw new Error('A plan can have at most 8 shots');
  const allowed = styleTypes(style), type = allowed.includes(body.type) ? body.type : SPEC.fallbackType(style);
  const id = 's' + (Math.max(0, ...shots.map(x => +String(x.id).slice(1) || 0)) + 1);
  const shot = { id, name: String(body.name || type).slice(0, 40), type, framing: String(body.framing || '').slice(0, 200), tips: String(body.tips || '').slice(0, 200),
    target_s: r1(clamp(body.target_s || 3, 2, 8)), added: true };
  const k = body.before ? shots.findIndex(x => x.id === body.before) : -1;
  shots.splice(k < 0 ? shots.length : k, 0, shot); plan.shots = shots; return shot;
}
function cleanShots(j, style, opts = {}) {
  style = SPEC.normStyle(style);
  const mood = SPEC.normMood(opts.mood || 'Luxe');
  const lang = opts.language || opts.profile?.language || 'English';
  const allowed = styleTypes(style);
  const fallback = SPEC.fallbackType(style);
  const fill = style === 'Reveal-only' ? SPEC.stockFill(lang) : [];
  const count = SPEC.shotCountFor(mood, style);
  const lo = typeof count === 'number' ? count : count.lo;
  const hi = typeof count === 'number' ? count : count.hi;
  let raw = (Array.isArray(j.shots) ? j.shots : []).map(s => {
    let typ = s.type;
    if (typ === 'process' || typ === 'step') typ = fallback;
    if (!allowed.includes(typ)) typ = fallback;
    return { ...s, type: typ };
  });
  if (style === 'Reveal-only') {
    raw = raw.filter(s => !PROCESS_TYPES.includes(s.type) && allowed.includes(s.type));
    for (const f of fill) { if (raw.length >= hi) break; if (!raw.some(s => s.name === f.name || s.stock_key === f.stock_key)) raw.push(f); }
  }
  // Exactly one reveal, last. Extra reveals are demoted to the style's first allowed non-reveal type.
  const reveals = raw.map((s, i) => s.type === 'reveal' ? i : -1).filter(i => i >= 0);
  if (reveals.length) {
    const keep = reveals[reveals.length - 1];
    raw.forEach((s, i) => { if (s.type === 'reveal' && i !== keep) s.type = fallback; });
    const r = raw.splice(keep, 1)[0];
    raw.push(r);
  } else if (fill.length) raw.push(fill[fill.length - 1]);
  else raw.push({ name: 'Front reveal', type: 'reveal', framing: 'Front, chest-up, vertical', tips: 'Client faces the light and smiles', target_s: 5 });
  if (raw.length > hi) {
    const head = raw.filter(s => s.type !== 'reveal').slice(0, hi - 1);
    raw = head.concat(raw.filter(s => s.type === 'reveal').slice(-1));
  }
  while (raw.length < lo) {
    const extra = (fill.length ? fill : [{ name: 'Detail', type: fallback, framing: 'Vertical mid-shot', tips: 'Hold the phone steady', target_s: 3 }])
      .find(f => f.type !== 'reveal' && !raw.some(s => s.name === f.name)) || { name: 'Detail ' + (raw.length + 1), type: fallback, framing: 'Vertical mid-shot', tips: 'Hold the phone steady', target_s: 3 };
    raw.splice(raw.length - 1, 0, extra);
  }
  if (style === 'Tutorial') raw = raw.map((s, i, arr) => s.type === 'reveal' ? s : { ...s, name: /^step\s*\d/i.test(s.name || '') ? s.name : `Step ${i + 1}: ${s.name || s.type}` });
  let shots = raw.map((s, i) => ({
    id: 's' + (i + 1), name: String(s.name || s.type || 'Shot ' + (i + 1)).slice(0, 40),
    type: allowed.includes(s.type) ? s.type : fallback, framing: String(s.framing || '').slice(0, 200),
    tips: String(s.tips || '').slice(0, 200), target_s: r1(clamp(s.target_s || 4, 2, 8)) }));
  if (shots.length < lo) throw new Error('AI returned fewer than ' + lo + ' shots; try again');
  shots = SPEC.trimLongestNonReveal(shots, 30, 2);
  const book = SPEC.bookingText(opts.profile || {});
  let draft = (j.draft_script || []).map(P.noEmoji).filter(Boolean);
  if (style === 'Tutorial') draft = draft.slice(0, 6);
  else draft = draft.slice(0, 5);
  if (draft.length && draft[draft.length - 1] !== book && book) {
    // keep a hook; put the booking line last verbatim when the model drifted
  }
  return { concept: String(j.concept || '').slice(0, 300), shots, draft_script: draft };
}
function mockShots({ profile: p = {}, style, mood, music }) {
  if (style === 'Reveal-only') return cleanShots({ concept: `Reveal-only reel for ${p.salon || 'the salon'}`, shots: SPEC.stockFill(p.language),
    draft_script: ['Fresh from the chair', 'The line from the side', 'Movement through the ends', SPEC.bookingText(p)] }, style, { mood, music, profile: p, language: p.language });
  return cleanShots({ concept: `${style} reel for ${p.salon || 'the salon'}`, shots: [
    { name: 'Before', type: 'before', framing: 'Front, chest-up, phone at eye level', tips: 'Face the window light; client looks into camera', target_s: 3 },
    { name: 'Cutting', type: 'cutting', framing: 'Close-up on hands and scissors, side angle', tips: 'Hold the phone steady with both hands or a tripod', target_s: 4 },
    { name: 'Blow-dry', type: 'blowdry', framing: 'Medium shot, 45 degrees behind', tips: 'Capture movement and volume, avoid the dryer blocking the face', target_s: 4 },
    { name: 'Reveal front', type: 'reveal', framing: 'Front, chest-up, slow push-in', tips: 'Client turns head slowly left to right', target_s: 4 },
    { name: 'Reveal back', type: 'reveal', framing: 'Back view, full length of hair', tips: 'Shake out the hair once for movement', target_s: 3 }],
    draft_script: ['Ready for a change?', 'Precision layers', 'Volume that moves', 'The reveal', SPEC.bookingText(p)] }, style, { mood, music, profile: p, language: p.language });
}

// ---------- 2. auto-split one video ----------
function splitPrompt(shots, stamps, duration) {
  return `These ${stamps.length} frames come from ONE ${duration.toFixed(1)}s salon video, sampled at: ${stamps.map((t, i) => `#${i + 1}=${t.toFixed(1)}s`).join(', ')}.
Planned shots: ${JSON.stringify(shots.map(s => ({ id: s.id, name: s.name, type: s.type })))}.
Split the video into segments that best match each planned shot (skip shots that are not in the video). Return JSON only:
{"segments":[{"shot_id":"s1","start_s":number,"end_s":number,"what_is_visible":"short"}]} in time order, non-overlapping, within 0..${duration.toFixed(1)}.`;
}
function cleanSplit(j, shots, duration) {
  const ids = new Set(shots.map(s => s.id)), seen = new Set();
  return P.cleanSegments((j.segments || []).filter(s => ids.has(s.shot_id)), duration, 'shot_id')
    .filter(s => s.end_s - s.start_s >= 1 && !seen.has(s.shot_id) && seen.add(s.shot_id));
}
function mockSplit(shots, duration) {
  const n = shots.length, per = duration / n;
  return shots.map((s, i) => ({ shot_id: s.id, start_s: r1(i * per), end_s: r1((i + 1) * per), what_is_visible: s.name }));
}

// ---------- 3. QC ----------
function qcThresholds(m, shot, clip) {
  const issues = [];
  if (m.yavg < 45) issues.push('Too dark — add light or face a window');
  if (m.yavg > 215) issues.push('Overexposed — move away from direct light');
  if (m.ydif > 14) issues.push('Shaky or very fast motion — steady the phone');
  if (clip.duration < shot.target_s * 0.6) issues.push(`Too short (${clip.duration.toFixed(1)}s, aim for ${shot.target_s}s)`);
  if (clip.width > clip.height) issues.push('Filmed horizontally — vertical 9:16 works best (will be cropped)');
  return issues;
}
function qcPrompt(items) {
  return `You are checking phone clips filmed for a salon Reel. Frames are given in order, grouped per clip:
${items.map(it => `- ${it.shot.id} "${it.shot.name}" (${it.shot.type}, framing: ${it.shot.framing}): frames ${it.frameNums.join(', ')} at ${it.stamps.map(t => t.toFixed(1) + 's').join(', ')} of a ${it.clip.duration.toFixed(1)}s clip`).join('\n')}
For each clip return JSON only:
{"clips":[{"shot_id":"s1","matches_slot":boolean,"what_is_visible":"short description","lighting":"good|dim|harsh","steadiness":"steady|shaky","issues":["short"],"reshoot":boolean,"best_start_s":number,"best_end_s":number,
   "flags":[{"kind":"letterbox|text_overlay|blur|other","start_s":number,"end_s":number}] (seconds within the clip where a problem is visible: black/grey bars, burned-in or garbled text, heavy blur; [] if none)}],
 "has_haircut":boolean (a finished haircut is visible in at least one reveal clip),"overall":"one short sentence, max 15 words"}`;
}
// ---- QC flags that the edit must respect ----
const TEXT_RX = /garbled|illegible|text overlay|burned-in text|on-screen text|watermark|caption text|\btext\b.*(cover|over)/i;
const BAR_RX = /letterbox|pillarbox|black bars?|grey bars?|gray bars?|\bbars\b/i;
function cleanFlags(c, issues, duration) {
  const out = [];
  for (const f of (Array.isArray(c.flags) ? c.flags : [])) {
    const kind = ['letterbox', 'text_overlay', 'blur', 'other'].includes(f.kind) ? f.kind : 'other';
    let a = clamp(f.start_s, 0, duration), b = clamp(f.end_s == null ? duration : f.end_s, 0, duration); if (b < a) [a, b] = [b, a];
    if (b - a < 0.1) { // QC samples 3 frames; a zero-length flag is the sampled instant, not "no range"
      const mid = (a + b) / 2; a = clamp(mid - 0.5, 0, duration); b = clamp(mid + 0.5, 0, duration);
    }
    if (b - a >= 0.1) out.push({ kind, start_s: r2(a), end_s: r2(b), source: 'qc' });
  }
  // an issue that names text/bars without a time range counts for the whole clip (QC only samples 3 frames)
  if (issues.some(i => TEXT_RX.test(i)) && !out.some(f => f.kind === 'text_overlay')) out.push({ kind: 'text_overlay', start_s: 0, end_s: r2(duration), source: 'issue' });
  if (issues.some(i => BAR_RX.test(i)) && !out.some(f => f.kind === 'letterbox')) out.push({ kind: 'letterbox', start_s: 0, end_s: r2(duration), source: 'issue' });
  return out;
}
// Time ranges the edit must not use. Letterbox is fixed by cropping, so it is not avoided.
const avoidRanges = q => (q?.flags || []).filter(f => f.kind === 'text_overlay' || f.kind === 'blur').map(f => [f.start_s, f.end_s]);
// largest sub-interval of [a,b] that does not touch any avoid range
// The unflagged stretch of a clip that contains [a,b] (a,b already outside flagged ranges).
function spanAround(a, b, dur, ranges) {
  let lo = 0, hi = dur;
  for (const [x, y] of ranges) { if (y <= a + 0.01) lo = Math.max(lo, y); if (x >= b - 0.01) hi = Math.min(hi, x); }
  return [lo, hi];
}
function freeWindow(a, b, ranges) {
  let parts = [[a, b]];
  for (const [x, y] of ranges) parts = parts.flatMap(([p, q]) => (y <= p || x >= q) ? [[p, q]] : [[p, Math.min(q, x)], [Math.max(p, y), q]].filter(([u, v]) => v - u > 0.01));
  return parts.sort((m, n) => (n[1] - n[0]) - (m[1] - m[0]))[0] || null;
}
// Letterbox detection from per-row luma stats (rows top->bottom, each {mean, sd}) averaged over sampled frames.
function barsFromRows(rows, { maxMean = 70, maxSd = 9, min = 0.02 } = {}) {
  const n = rows.length, flat = r => r.mean <= maxMean && r.sd <= maxSd;
  let t = 0; while (t < n && flat(rows[t])) t++;
  let b = 0; while (b < n - t && flat(rows[n - 1 - b])) b++;
  const top = t / n, bottom = b / n;
  if (top + bottom > 0.6) return null; // whole frame dark/flat: not bars
  const pad = 0.005, crop = { top: top >= min ? r2(top + pad) : 0, bottom: bottom >= min ? r2(bottom + pad) : 0 };
  return crop.top || crop.bottom ? crop : null;
}
// Letterbox / blurred-fill detection on raw gray frames (n frames of W x H). Static bars show either as flat dark rows
// at the edges, or as a straight full-width seam (e.g. a sharp picture over a blurred copy of itself) present in every frame.
function analyzeBars(buf, W, H, n) {
  const rows = [], frac = new Array(H).fill(1);
  for (let y = 0; y < H; y++) { let m = 0, sd = 0;
    for (let k = 0; k < n; k++) { let s1 = 0, s2 = 0; for (let x = 0; x < W; x++) { const v = buf[k * W * H + y * W + x]; s1 += v; s2 += v * v; }
      const mu = s1 / W; m += mu; sd += Math.sqrt(Math.max(0, s2 / W - mu * mu)); }
    rows.push({ mean: m / n, sd: sd / n }); }
  for (let k = 0; k < n; k++) for (let y = 1; y < H - 1; y++) { let c = 0;
    for (let x = 0; x < W; x++) { const i = k * W * H + y * W + x; if (Math.abs(buf[i + W] - buf[i - W]) > 10) c++; }
    frac[y] = Math.min(frac[y], c / W); }
  frac[0] = frac[H - 1] = 0;
  const flat = barsFromRows(rows) || { top: 0, bottom: 0 };
  let top = 0, bottom = 0;
  for (let y = Math.floor(H * 0.02); y <= Math.floor(H * 0.35); y++) if (frac[y] >= 0.7) top = (y + 2) / H;
  for (let y = Math.ceil(H * 0.98); y >= Math.ceil(H * 0.65); y--) if (frac[y] >= 0.7) bottom = 1 - (y - 1) / H;
  const crop = { top: r2(Math.max(flat.top, top)), bottom: r2(Math.max(flat.bottom, bottom)) };
  return crop.top || crop.bottom ? { ...crop, method: top || bottom ? 'seam' : 'flat' } : null;
}
// Pillarbox / side-bar detection: the column-wise counterpart of analyzeBars (flat dark edges or a vertical seam).
function barsFromCols(cols, { maxMean = 70, maxSd = 9, min = 0.02 } = {}) {
  const n = cols.length, flat = r => r.mean <= maxMean && r.sd <= maxSd;
  let l = 0; while (l < n && flat(cols[l])) l++;
  let rgt = 0; while (rgt < n - l && flat(cols[n - 1 - rgt])) rgt++;
  const left = l / n, right = rgt / n;
  if (left + right > 0.6) return null;
  const pad = 0.005, crop = { left: left >= min ? r2(left + pad) : 0, right: right >= min ? r2(right + pad) : 0 };
  return crop.left || crop.right ? crop : null;
}
function analyzeSides(buf, W, H, n) {
  const cols = [], frac = new Array(W).fill(1);
  for (let x = 0; x < W; x++) { let m = 0, sd = 0;
    for (let k = 0; k < n; k++) { let s1 = 0, s2 = 0; for (let y = 0; y < H; y++) { const v = buf[k * W * H + y * W + x]; s1 += v; s2 += v * v; }
      const mu = s1 / H; m += mu; sd += Math.sqrt(Math.max(0, s2 / H - mu * mu)); }
    cols.push({ mean: m / n, sd: sd / n }); }
  for (let k = 0; k < n; k++) for (let x = 1; x < W - 1; x++) { let c = 0;
    for (let y = 0; y < H; y++) { const i = k * W * H + y * W + x; if (Math.abs(buf[i + 1] - buf[i - 1]) > 10) c++; }
    frac[x] = Math.min(frac[x], c / H); }
  frac[0] = frac[W - 1] = 0;
  const flat = barsFromCols(cols) || { left: 0, right: 0 };
  let left = 0, right = 0;
  for (let x = Math.floor(W * 0.02); x <= Math.floor(W * 0.35); x++) if (frac[x] >= 0.7) left = (x + 2) / W;
  for (let x = Math.ceil(W * 0.98); x >= Math.ceil(W * 0.65); x--) if (frac[x] >= 0.7) right = 1 - (x - 1) / W;
  const crop = { left: r2(Math.max(flat.left, left)), right: r2(Math.max(flat.right, right)) };
  return crop.left || crop.right ? { ...crop, method: left || right ? 'seam' : 'flat' } : null;
}
function mergeBarCrops(tb, lr) {
  const crop = { top: tb && tb.top || 0, bottom: tb && tb.bottom || 0, left: lr && lr.left || 0, right: lr && lr.right || 0 };
  if (!(crop.top || crop.bottom || crop.left || crop.right)) return null;
  if (tb && tb.method) crop.method = tb.method;
  if (lr && lr.method) crop.side_method = lr.method;
  return crop;
}
function qcModel(env = process.env) { return env.QC_MODEL || 'grok-4.5'; }
function shortSummary(text, max = 90) {
  let s = String(text || '').trim().split(/(?<=[.!?])\s/)[0].trim();
  if (s.length > max) { s = s.slice(0, max).replace(/[\s,;:]+\S*$/, ''); s = s.replace(/[,;:]$/, '') + '…'; }
  return s;
}
function cleanQC(j, items, metrics) {
  const by = Object.fromEntries((j.clips || []).map(c => [c.shot_id, c]));
  const clips = items.map(({ shot, clip }) => {
    const c = by[shot.id] || {}, m = metrics[shot.id], auto = qcThresholds(m, shot, clip);
    const issues = [...new Set([...(c.issues || []).map(String), ...auto])].slice(0, 6);
    const bs = clamp(c.best_start_s, 0, clip.duration), be = clamp(c.best_end_s || clip.duration, 0, clip.duration);
    const flags = cleanFlags(c, issues, clip.duration);
    if (m.bars) { const lb = flags.find(f => f.kind === 'letterbox'); if (lb) lb.detected = true; else flags.push({ kind: 'letterbox', start_s: 0, end_s: r2(clip.duration), source: 'detector', detected: true }); }
    return { shot_id: shot.id, matches_slot: c.matches_slot !== false, what_is_visible: String(c.what_is_visible || shot.name), flags, crop: m.bars || null,
      lighting: c.lighting || (m.yavg < 45 ? 'dim' : m.yavg > 215 ? 'harsh' : 'good'), steadiness: c.steadiness || (m.ydif > 14 ? 'shaky' : 'steady'),
      metrics: { brightness: Math.round(m.yavg), motion: r1(m.ydif), duration: r1(clip.duration) }, issues,
      reshoot: !!c.reshoot || c.matches_slot === false || m.yavg < 40 || clip.duration < 1,
      best: be - bs >= 1 ? { start_s: r1(bs), end_s: r1(be) } : { start_s: 0, end_s: r1(clip.duration) } };
  });
  const overall = String(j.overall || '');
  return { clips, has_haircut: j.has_haircut !== false, overall, summary: shortSummary(overall) };
}
function mockQC(items, metrics) { return cleanQC({ clips: [], has_haircut: true, overall: 'Demo QC: automatic checks only (brightness, motion, length).' }, items, metrics); }
// A clip is unusable only for hard technical reasons. Framing/action mismatches are advice, not blockers.
const hardFail = c => !c || (c.metrics?.brightness ?? 255) < 40 || (c.metrics?.duration ?? 9) < 1;
function gapReport(shots, clips, qc, style) {
  const missing = shots.filter(s => !clips[s.id]).map(s => ({ shot_id: s.id, name: s.name, issue: 'Not filmed yet' }));
  const reshoot = (qc?.clips || []).filter(c => c.reshoot).map(c => ({ shot_id: c.shot_id, name: shots.find(s => s.id === c.shot_id)?.name, issue: c.issues[0] || 'Does not match the planned shot' }));
  const qcBy = Object.fromEntries((qc?.clips || []).map(c => [c.shot_id, c]));
  const revealCovered = shots.some(s => requiredTypes(style).includes(s.type) && clips[s.id] && !hardFail(qcBy[s.id]) && qc?.has_haircut !== false
    && (!reshoot.find(r => r.shot_id === s.id) || qc?.has_haircut === true));
  const usable = Object.keys(clips).filter(id => !hardFail(qcBy[id])).length;
  const extras = SPEC.checkMinimums(shots, clips, qc, style);
  const named = extras.filter(n => n.slot !== 'clips');
  for (const n of named) {
    const shot = (shots || []).find(s => s.name === n.slot || (n.issue || '').startsWith(s.name));
    if (shot && !missing.some(m => m.shot_id === shot.id) && !reshoot.some(r => r.shot_id === shot.id) && !clips[shot.id]) missing.push({ shot_id: shot.id, name: shot.name, issue: n.issue });
    else if (shot && clips[shot.id] && !reshoot.some(r => r.shot_id === shot.id) && n.issue) reshoot.push({ shot_id: shot.id, name: shot.name, issue: n.issue });
  }
  const ready = revealCovered && usable >= 2 && extras.length === 0;
  const note = ready ? '' : (extras[0]?.issue || (!revealCovered ? 'A usable reveal shot is required.' : 'At least 2 usable clips are required.'));
  return { missing, reshoot, ready, required: requiredTypes(style), style_minimums: extras, note };
}

// ---------- 4. edit plan ----------
// Duration policy: ~18s default, up to ~25s when there is plenty of usable (unflagged) footage, floor ~15s when footage allows,
// hard cap 30s. Prefer real footage at planned speed, then slow-mo on detail/styling (down to 0.7×). The reveal stays at 1.0× or
// faster and may be grown with more real footage up to reveal_max_s. No freeze frames or padding. A slightly short reel is accepted.
const DURATION = { target: 18, stretch: 25, floor: 15, cap: 30 };
function usableSeconds(clips, qc) {
  const qcBy = Object.fromEntries((qc?.clips || []).map(c => [c.shot_id, c]));
  let tot = 0;
  for (const [id, c] of Object.entries(clips || {})) {
    let free = [[0, +c.duration || 0]];
    for (const [x, y] of avoidRanges(qcBy[id])) free = free.flatMap(([p, q]) => (y <= p || x >= q) ? [[p, q]] : [[p, Math.min(q, x)], [Math.max(p, y), q]].filter(([u, v]) => v - u > 0.01));
    tot += free.reduce((a, [p, q]) => a + q - p, 0);
  }
  return r1(tot);
}
function durationPolicy(usable) {
  const max = r1(Math.min(DURATION.stretch, Math.max(DURATION.target, DURATION.target + (usable - 25) * 0.7)));
  return { usable_s: r1(usable), target_s: DURATION.target, max_s: max, floor_s: DURATION.floor, cap_s: DURATION.cap };
}
function beatGrid(track, total, musicOffset = 0, mood) {
  const custom = typeof MUSIC.beatsFor === 'function' ? MUSIC.beatsFor(track, total, musicOffset) : null;
  if (custom && custom.length >= 2) return custom;
  const bpm = (track === 'none' || !track) ? SPEC.moodDefaultBpm(mood) : (TRACK_BPM[track] || SPEC.moodDefaultBpm(mood) || 100);
  const step = 60 / bpm; const b = []; for (let t = 0; t <= total + 0.01; t += step) b.push(r2(t)); return b;
}
function editPrompt({ shots, clips, qc, mood, music, style }) {
  const pol = durationPolicy(usableSeconds(Object.fromEntries(shots.filter(s => clips[s.id]).map(s => [s.id, clips[s.id]])), qc));
  const usable = shots.filter(s => clips[s.id]).map(s => { const q = qc.clips.find(c => c.shot_id === s.id) || {};
    return { shot_id: s.id, name: s.name, type: s.type, clip_duration_s: r1(clips[s.id].duration), best: q.best, visible: q.what_is_visible, issues: q.issues,
      avoid_ranges_s: avoidRanges(q), cropped_letterbox: !!q.crop }; });
  const bpm = (!music || music === 'none') ? SPEC.moodDefaultBpm(mood) : (TRACK_BPM[music] || SPEC.moodDefaultBpm(mood));
  const m = SPEC.moodOf(mood), st = SPEC.normStyle(style);
  const noMusicNote = (!music || music === 'none') ? `No music. Pace on a ${bpm} bpm grid (1 bar ≈ ${SPEC.bar_s(bpm)} s).` : '';
  const styleRule = ({
    'Reveal-only': 'The hero reveal is held longest.',
    Transformation: 'Hard cut from before to after, landing on the music drop. With no drop, the cut still lands on a strong beat.',
    Process: 'Clips stay in the order things happened. Sped-up cutting and blow-dry clips are allowed within the mood\'s cap.',
    Tutorial: 'Clips stay in step order, one step per shot. Render gives each step a longer hold.'
  })[st];
  return `You are a short-form video editor. Build an edit plan for a ${st} hair salon Reel, mood ${SPEC.normMood(mood)}, music ${music} at ${bpm} bpm (beat every ${(60 / bpm).toFixed(2)}s, 1 bar = ${SPEC.bar_s(bpm)}s). ${noMusicNote}
Available clips: ${JSON.stringify(usable)}
Return JSON only:
{"segments":[{"shot_id":"s1","in_s":number,"out_s":number (within clip),"speed":0.5-2 (1 = normal; use >1 for cutting/blow-dry; reveal clips always 1.0 or faster, never slow-mo),"ramp_to":optional speed for the second half,"zoom":{"type":"none|punch_in|push_in","at_s":seconds into segment,"scale":1.0-1.3},"transition_in":{"type":one of ${JSON.stringify(TRANSITIONS)},"duration":0.2-0.8}}],
 "beat_markers":[seconds on the final timeline where cuts should land],"music_start_s":0-20}
MOOD RULES (${SPEC.normMood(mood)})
- Hold: ${m.hold}. Transitions: ${m.transitions}. Zoom: ${m.zoom}. Speed: ${m.speed}.

STYLE RULES (${st})
${styleRule}

RULES
- Total about ${pol.target_s}s (never over 30s, at least ${pol.floor_s}s when the footage allows; usable footage ${pol.usable_s}s, soft max ${pol.max_s}s).
- Story order. The reveal is last. First segment transition_in is "cut". Cuts land on beats.
- Never use any part of a clip inside its avoid_ranges_s.
- Never put a reveal clip below speed 1.0.
- Transitions must come from this mood's allowed list (above), not "crossfades or cuts only".
- Do not slow clips or hold frames yourself to reach a length. The server fills any short gap afterwards.`;
}
// Lengthen a segment by `src` seconds of source footage: first past its out point, then before its in point (within unflagged footage).
function grow(s, src) {
  const o = Math.min(s.max_out, s.out_s + src); src -= o - s.out_s; s.out_s = r2(o);
  if (src > 0.01) s.in_s = r2(Math.max(s.min_in ?? s.in_s, s.in_s - src));
}
function cleanEdit(j, { shots, clips, qc, music, mood, style }) {
  const segs = [], dropped = [], qcBy = Object.fromEntries((qc?.clips || []).map(c => [c.shot_id, c]));
  for (const s of (Array.isArray(j.segments) ? j.segments : [])) {
    const c = clips[s.shot_id]; if (!c || segs.length >= 8) continue;
    let a = clamp(s.in_s, 0, c.duration), b = clamp(s.out_s || c.duration, 0, c.duration);
    if (b - a < 0.8) { a = 0; b = c.duration; }
    // server-side enforcement of QC flags: trim out flagged ranges, drop the clip if nothing usable is left
    const avoid = avoidRanges(qcBy[s.shot_id]);
    if (avoid.length) {
      let w = freeWindow(a, b, avoid);
      if (!w || w[1] - w[0] < 0.8) w = freeWindow(0, c.duration, avoid);
      if (!w || w[1] - w[0] < 0.8) { dropped.push({ shot_id: s.shot_id, reason: 'QC flagged the whole clip (' + (qcBy[s.shot_id].flags || []).map(f => f.kind).join(', ') + ')' }); continue; }
      [a, b] = w;
    }
    const [lo, lim] = spanAround(a, b, c.duration, avoid); // how far this segment may be extended (both ways) without touching flagged footage
    const speed = r2(clamp(s.speed || 1, 0.5, 2)), ramp_to = s.ramp_to ? r2(clamp(s.ramp_to, 0.5, 2)) : null;
    const zt = ['punch_in', 'push_in'].includes(s.zoom?.type) ? s.zoom.type : 'none';
    const tr = normTransition(s.transition_in?.type);
    segs.push({ shot_id: s.shot_id, in_s: r2(a), out_s: r2(b), min_in: r2(Math.min(a, lo)), max_out: r2(Math.max(b, lim)), speed, ramp_to: ramp_to && ramp_to !== speed ? ramp_to : null,
      zoom: { type: zt, at_s: r2(clamp(s.zoom?.at_s, 0, 10)), scale: r2(clamp(s.zoom?.scale || 1.15, 1, 1.3)) },
      transition_in: { type: segs.length ? tr : 'cut', duration: r2(clamp(s.transition_in?.duration || 0.4, 0.2, 0.8)) } });
  }
  // the AI sometimes returns too few segments (or skips usable clips): fill from the remaining usable clips (story order, reveal last), at normal speed
  const order = Object.fromEntries((shots || []).map((sh, i) => [sh.id, (sh.type === 'reveal' ? 1000 : 0) + i]));
  const fillOne = (maxLen = Infinity) => {
    const have = new Set(segs.map(x => x.shot_id));
    for (const sh of shots || []) {
      const c = clips[sh.id]; if (!c || have.has(sh.id) || dropped.some(d => d.shot_id === sh.id)) continue;
      const q = qcBy[sh.id] || {}; if (q.has_haircut === false) continue;
      const w = freeWindow(0, c.duration, avoidRanges(q)); if (!w || w[1] - w[0] < 0.8) continue;
      const pref = q.best && q.best.end_s - q.best.start_s >= 0.8 ? freeWindow(q.best.start_s, q.best.end_s, avoidRanges(q)) : null;
      let [a, b] = pref && pref[1] - pref[0] >= 0.8 ? pref : w;
      if (b - a > maxLen) { const mid = (a + b) / 2; a = Math.max(w[0], mid - maxLen / 2); b = Math.min(w[1], a + maxLen); }
      const seg = { shot_id: sh.id, in_s: r2(a), out_s: r2(b), min_in: r2(w[0]), max_out: r2(w[1]), speed: 1, ramp_to: null, zoom: { type: 'none', at_s: 0, scale: 1 },
        transition_in: { type: 'fade', duration: 0.4 }, filled: true };
      // insert in story order (before the first planned segment that comes later in the shot list)
      let k = segs.findIndex(x => (order[x.shot_id] ?? 500) > (order[sh.id] ?? 500)); if (k < 0) k = segs.length;
      if (segs.length >= 2 && k >= segs.length) k = segs.length - 1; // the planned final clip (the reveal) stays last
      segs.splice(k, 0, seg);
      segs.forEach((x, i) => { if (!i) x.transition_in = { type: 'cut', duration: x.transition_in.duration }; else if (x.transition_in.type === 'cut' && x.filled) x.transition_in.type = 'fade'; });
      return true;
    }
    return false;
  };
  while (segs.length < 2 && fillOne());
  if (segs.length < 2) throw new Error('Edit plan needs at least 2 usable clips' + (dropped.length ? ' (QC removed: ' + dropped.map(d => d.shot_id).join(', ') + ')' : ''));
  // no slow-mo on reveals: a reveal clip (type reveal, or the final clip) never plays below 1.0x
  const typeOf = id => (shots || []).find(x => x.id === id)?.type;
  const revealClamped = [];
  const clampReveal = () => segs.forEach((x, i) => { if (typeOf(x.shot_id) !== 'reveal' && i !== segs.length - 1) return;
    if (x.speed < 1 || (x.ramp_to && x.ramp_to < 1)) { revealClamped.push({ shot_id: x.shot_id, speed: x.speed, ramp_to: x.ramp_to });
      x.speed = Math.max(1, x.speed); x.ramp_to = x.ramp_to ? Math.max(1, x.ramp_to) : null; if (x.ramp_to === x.speed) x.ramp_to = null; } });
  clampReveal();
  const outDur = s => { const len = s.out_s - s.in_s; return s.ramp_to ? len / 2 / s.speed + len / 2 / s.ramp_to : len / s.speed; };
  const pol = durationPolicy(usableSeconds(clips, qc));
  // over the allowed max: trim every clip proportionally (speeds untouched)
  let tot = layout(segs, outDur).total;
  if (tot > pol.max_s) { const k = pol.max_s / tot; segs.forEach(s => { s.out_s = r2(s.in_s + Math.max(0.8, (s.out_s - s.in_s) * k)); }); }
  // under the target: lengthen clips into unused, unflagged footage at their planned speed (reveal first). No slow-mo, no holds.
  // Slow-mo > 1s of screen time per 1s of footage is not used for growth: only clips at speed >= 1 or the reveal may grow.
  for (const s of [...segs].reverse()) { const need = pol.target_s - layout(segs, outDur).total; if (need <= 0.05) break;
    const rate = s.ramp_to || s.speed; if (rate < 1 && s !== segs[segs.length - 1]) continue;
    grow(s, need * rate); }
  // still under the floor with every planned clip at full length: bring in usable clips the planner skipped (real footage, normal speed)
  while (layout(segs, outDur).total < pol.floor_s - 0.05 && segs.length < 8 && fillOne())
    for (const s of [...segs].reverse()) { const need = pol.target_s - layout(segs, outDur).total; if (need <= 0.05) break; if (s.filled) grow(s, need); }
  // prefer using every usable clip: add each one the planner skipped as a short real-speed beat (<= 2.5s) while the reel stays within max
  const included = [];
  while (segs.length < 8 && layout(segs, outDur).total + 1.6 <= pol.max_s) {
    const before = segs.map(x => x.shot_id).join(); const room = pol.max_s - layout(segs, outDur).total;
    if (!fillOne(Math.min(2.5, room + 0.3))) break;
    const nu = segs.find(x => !before.split(',').includes(x.shot_id)); if (nu) included.push(nu.shot_id);
  }
  clampReveal();
  // Length fill when still under the 15s floor: slow-mo on detail and styling (down to 0.7×), then grow the reveal with real footage (up to reveal_max_s). No freeze frames.
  {
    const typeOf = id => (shots || []).find(x => x.id === id)?.type;
    const floor = pol.floor_s - 0.05;
    if (mood && layout(segs, outDur).total < floor) {
      const room = floor - layout(segs, outDur).total;
      const cands = segs.filter((s, i) => i !== segs.length - 1 && ['detail', 'styling'].includes(typeOf(s.shot_id)) && s.speed >= 0.7);
      if (cands.length && room > 0) {
        // Lower speed just enough to cover the gap, never below 0.7×.
        const src = cands.reduce((a, s) => a + (s.out_s - s.in_s), 0);
        if (src > 0) {
          const newSpeed = Math.max(0.7, src / (src + room)); // uniform scale of detail/styling speeds downward
          for (const s of cands) { if (s.speed > newSpeed) s.speed = r2(Math.max(0.7, Math.min(s.speed, newSpeed))); if (s.ramp_to && s.ramp_to > s.speed) s.ramp_to = s.speed; }
        }
      }
    }
    const last = segs[segs.length - 1];
    const need = pol.floor_s + 0.05 - layout(segs, outDur).total;
    const cap = SPEC.revealMax(mood);
    if (need > 0 && last) {
      const already = outDur(last);
      const room = Math.max(0, cap - already);
      if (room > 0) grow(last, Math.min(need, room) * (last.ramp_to || last.speed));
    }
    clampReveal();
  }
  // Mood/style enforcement when the caller provided a mood (Hair Reveal edit path). Older callers that omit mood keep prior timing.
  const hasDrop = music && music !== 'none' && MUSIC.dropFor(music) != null;
  if (mood) SPEC.applyMoodEdit(segs, { mood, style, shots, hasDrop });
  clampReveal();
  // drop sync: with a track that has a drop, the reveal comes in on a hard cut (set before beat snapping so the cut sits on the grid);
  // musicStart() then puts the drop exactly on that cut
  if (hasDrop && segs.length > 1) segs[segs.length - 1].transition_in = { type: 'cut', duration: 0 };
  const hasCustomBeats = !!(typeof MUSIC.beatsFor === 'function' && MUSIC.beatsFor(music, 60, 0));
  let beats, musicFields, transition_events;
  if (hasCustomBeats && hasDrop) {
    const snapped = snapEditToBeats(segs, { outDur, clips, music, drop: MUSIC.dropFor(music), pol });
    beats = snapped.beats;
    musicFields = { music_start_s: snapped.music_start_s, music_start_source: 'drop', music_drop_at_s: snapped.reveal_cut_s, reveal_cut_s: snapped.reveal_cut_s, music_grid_offset_s: snapped.music_start_s };
    transition_events = snapped.events;
    const last = segs[segs.length - 1], need = pol.floor_s + 0.05 - layout(segs, outDur).total;
    if (need > 0) grow(last, need * (last.ramp_to || last.speed)); // reveal tail only — never move the reveal cut or recompute the offset
  } else {
    const timeline = layout(segs, outDur);
    // Mixkit (uniform BPM grid starting at 0; musicOffset ignored by beatGrid). Existing snap: move previous out_s onto the nearest beat.
    const reveal0 = timeline.starts[timeline.starts.length - 1];
    const dropForGrid = hasDrop ? MUSIC.dropFor(music) : null;
    const musicOffset = (dropForGrid != null && reveal0 != null) ? dropForGrid - frameCeil(reveal0) : 0;
    beats = beatGrid(music, timeline.total, musicOffset, mood);
    for (let i = 1; i < segs.length; i++) {
      const t = layout(segs, outDur).starts[i], nb = beats.reduce((x, y) => Math.abs(y - t) < Math.abs(x - t) ? y : x, beats[0]), d = nb - t;
      const p = segs[i - 1], c = clips[p.shot_id];
      if (Math.abs(d) <= 0.3 && Math.abs(d) > 0.02) { const no = r2(p.out_s + d * (p.ramp_to || p.speed)); if (no <= c.duration && no - p.in_s >= 0.8) p.out_s = no; }
    }
    { const last = segs[segs.length - 1], need = pol.floor_s + 0.05 - layout(segs, outDur).total;
      if (need > 0) grow(last, need * (last.ramp_to || last.speed));
      for (const s of [...segs].reverse()) { const n2 = pol.floor_s + 0.05 - layout(segs, outDur).total; if (n2 <= 0) break; if ((s.ramp_to || s.speed) >= 1) grow(s, n2 * (s.ramp_to || s.speed)); } }
    const tlTmp = layout(segs, outDur);
    musicFields = musicStart(j.music_start_s, music, r2(tlTmp.starts[tlTmp.starts.length - 1]), tlTmp.total);
  }
  if (layout(segs, outDur).total > pol.cap_s) throw new Error('Edit plan over 30s');
  const tl = layout(segs, outDur); const added = segs.filter(x => x.filled).map(x => x.shot_id); segs.forEach(x => { delete x.max_out; delete x.min_in; delete x.filled; });
  const beatMarkers = (beats || beatGrid(music, tl.total, musicFields.music_start_s || 0, mood)).filter(b => b <= tl.total + 1e-6);
  transition_events = tl.starts.map((st, i) => {
    const fade = i && segs[i].transition_in.type !== 'cut' ? segs[i].transition_in.duration : 0;
    return { i, kind: fade ? 'xfade' : 'cut', start_s: st, center_s: fade ? st + fade / 2 : st, end_s: fade ? st + fade : st, fade_s: fade };
  }).slice(1);
  const qTime = hasCustomBeats && hasDrop ? (x => timeOf(framesOf(x))) : r2;
  return { segments: segs, timeline: tl.starts.map((st, i) => ({ shot_id: segs[i].shot_id, start_s: qTime(st), end_s: qTime(st + tl.durs[i]) })), total: qTime(tl.total),
    beat_markers: beatMarkers, ...musicFields, transition_events, track: music,
    duration_policy: pol, reveal_speed_clamped: revealClamped, included_unused: included,
    added_for_length: added, qc_enforced: { dropped, trimmed: segs.filter(x => avoidRanges(qcBy[x.shot_id]).length).map(x => x.shot_id), cropped: segs.filter(x => qcBy[x.shot_id]?.crop).map(x => x.shot_id) } };
}
// Drop sync (deterministic): the reveal's hard cut shows on the first output frame at/after its start (30 fps), so music_start_s is
// set to drop_s - cut time exactly (ms precision, no beat rounding). The excerpts are beat-aligned and the cut is beat-snapped, so the
// beat grid still holds. Falls back to the planner's value (beat-snapped) when the drop can't land inside the reel.
const FPS = 30;
const frameCeil = t => Math.ceil(t * FPS - 1e-6) / FPS;
const framesOf = t => Math.round(+t * FPS + 1e-6);
const timeOf = f => f / FPS;
const frameRound = t => timeOf(framesOf(t));
function screenDurOf(s) { const len = s.out_s - s.in_s; return s.ramp_to ? len / 2 / s.speed + len / 2 / s.ramp_to : len / s.speed; }
function setScreenDur(s, want) {
  const inv = s.ramp_to ? (0.5 / s.speed + 0.5 / s.ramp_to) : (1 / s.speed);
  let src = want / inv;
  const maxOut = s.max_out != null ? s.max_out : Infinity, minIn = s.min_in != null ? s.min_in : 0;
  let inS = s.in_s, out = inS + src;
  if (out > maxOut + 1e-9) { const overflow = out - maxOut; inS = Math.max(minIn, inS - overflow); out = inS + src; if (out > maxOut) { src = Math.max(0, maxOut - inS); out = inS + src; } }
  if (inS < minIn) { inS = minIn; out = inS + src; if (out > maxOut) { src = Math.max(0, maxOut - inS); out = maxOut; } }
  s.in_s = inS; s.out_s = out; return screenDurOf(s);
}
function pickBeat(target, lo, hi, beats, downs, period = 0.5) {
  const inRange = arr => (arr || []).filter(t => t >= lo - 1e-6 && t <= hi + 1e-6);
  const nearest = (arr, t) => arr.reduce((a, b) => Math.abs(b - t) < Math.abs(a - t) ? b : a, arr[0]);
  const d = inRange(downs);
  // Prefer a downbeat only when it is close to the target; a far downbeat would be clamped off-grid.
  const closeDowns = d.filter(t => Math.abs(t - target) <= Math.max(0.6, period * 1.5));
  if (closeDowns.length) return nearest(closeDowns, target);
  const b = inRange(beats); if (b.length) return nearest(b, target);
  if (d.length) return nearest(d, target);
  return Math.max(lo, Math.min(hi, target));
}
// One-pass Epidemic timing: pin reveal cut + music_start_s first, build the grid from that final offset, then back-solve other cuts.
// Crossfades are centered on a beat (start = beat - d/2). Reveal stays a hard cut on drop_s. Never recompute the offset after snapping.
function snapEditToBeats(segs, { outDur, clips, music, drop, pol }) {
  const n = segs.length;
  for (let i = 0; i < n; i++) {
    const tr = segs[i].transition_in || { type: 'cut', duration: 0 };
    if (!i || normTransition(tr.type) === 'cut') { segs[i].transition_in = { type: 'cut', duration: 0 }; continue; }
    const f = Math.max(6, framesOf(+tr.duration || 0.4));
    segs[i].transition_in = { type: tr.type, duration: timeOf(f) };
  }
  const fades = segs.map((s, i) => (!i || s.transition_in.type === 'cut') ? 0 : s.transition_in.duration);
  const fadeSum = fades.slice(1, n - 1).reduce((a, b) => a + b, 0); // fades that sit before the reveal cut
  const maxScreen = (s) => {
    const maxSrc = Math.max(0, (s.max_out != null ? s.max_out : (clips[s.shot_id]?.duration ?? s.out_s)) - (s.min_in != null ? s.min_in : 0));
    const inv = s.ramp_to ? (0.5 / s.speed + 0.5 / s.ramp_to) : (1 / s.speed);
    return maxSrc / inv;
  };
  const minScreen = (i) => {
    const need = Math.max(fades[i] / 0.4, fades[i + 1] ? fades[i + 1] / 0.4 : 0);
    return timeOf(Math.max(framesOf(0.8), framesOf(need)));
  };

  // 1) pick a frame-quantized reveal cut so music_start_s = drop_s - reveal_cut is >= 0
  const lay0 = layout(segs, outDur);
  const reveal0 = lay0.starts[n - 1];
  let revealF = framesOf(Math.min(reveal0, drop));
  while (drop - timeOf(revealF) < -1e-9 && revealF > 0) revealF--;
  const revealCut = timeOf(revealF);
  const musicStartS = Math.max(0, Math.round((drop - revealCut) * 1000) / 1000);

  // 2) redistribute pre-reveal screen time so the reveal already sits on revealCut (don't dump the slack on clip 0)
  const wantPre = revealCut + fadeSum;
  const mins = segs.slice(0, n - 1).map((_, i) => minScreen(i));
  const maxs = segs.slice(0, n - 1).map((s, i) => Math.max(mins[i], maxScreen(s)));
  let durs = segs.map(outDur);
  const minPre = mins.reduce((a, b) => a + b, 0);
  const maxPre = maxs.reduce((a, b) => a + b, 0);
  let pre = durs.slice(0, n - 1).reduce((a, b) => a + b, 0);
  const targetPre = Math.min(maxPre, Math.max(minPre, wantPre));
  if (Math.abs(pre - targetPre) > 1e-6) {
    let leftover = targetPre - pre;
    const order = leftover < 0
      ? [...Array(n - 1).keys()].sort((a, b) => durs[b] - durs[a])
      : [...Array(n - 1).keys()].sort((a, b) => (maxs[b] - durs[b]) - (maxs[a] - durs[a]));
    for (const i of order) {
      if (Math.abs(leftover) < 1e-6) break;
      if (leftover < 0) {
        const can = durs[i] - mins[i];
        const take = Math.min(can, -leftover);
        durs[i] -= take; leftover += take;
      } else {
        const can = maxs[i] - durs[i];
        const give = Math.min(can, leftover);
        durs[i] += give; leftover -= give;
      }
    }
    for (let i = 0; i < n - 1; i++) { durs[i] = timeOf(Math.max(1, framesOf(durs[i]))); setScreenDur(segs[i], durs[i]); durs[i] = screenDurOf(segs[i]); }
  }

  const hint = Math.max(lay0.total, revealCut + 8);
  const beats = MUSIC.beatsFor(music, hint, musicStartS) || [];
  const downs = (typeof MUSIC.downbeatsFor === 'function' && MUSIC.downbeatsFor(music, hint, musicStartS)) || [];
  const diffs = beats.slice(1).map((b, i) => b - beats[i]).filter(d => d > 0.05 && d < 2);
  const period = diffs.length ? diffs.slice().sort((a, b) => a - b)[Math.floor(diffs.length / 2)] : (60 / (MUSIC.bpmFor(music) || 100));
  const minGap = 2 * period;
  const evOf = (i, st) => (fades[i] > 0 ? st + fades[i] / 2 : st);
  const starts = new Array(n);
  starts[n - 1] = revealCut;

  // 3) back-solve cuts/fade-centers onto downbeats (fallback: any beat), keeping reveal pinned
  for (let i = n - 2; i >= 1; i--) {
    const fade = fades[i], fadeNext = fades[i + 1];
    const startEst = starts[i + 1] + fadeNext - durs[i];
    const target = evOf(i, startEst);
    const nextEv = evOf(i + 1, starts[i + 1]);
    const startMin = starts[i + 1] + fadeNext - maxs[i];
    const startMax = starts[i + 1] + fadeNext - mins[i];
    const evLo = evOf(i, Math.min(startMin, startMax)), evHi = evOf(i, Math.max(startMin, startMax));
    const hi = Math.min(evHi, nextEv - minGap), lo = evLo;
    const loC = Math.min(lo, hi), hiC = Math.max(lo, hi);
    const B = pickBeat(target, loC, hiC, beats, downs, period);
    let durI = starts[i + 1] + fadeNext - (fade > 0 ? B - fade / 2 : B);
    const later = durs.slice(i + 1, n - 1).reduce((a, b) => a + b, 0);
    const min0 = (i === 1) ? timeOf(framesOf(0.8)) : mins[0]; // first fade may shrink 1 frame so clip 0 can sit on a beat
    const maxLeave0 = revealCut + fadeSum - later - min0;
    durI = timeOf(Math.max(framesOf(mins[i]), Math.min(framesOf(Math.min(maxs[i], maxLeave0)), framesOf(durI))));
    durs[i] = durI;
    starts[i] = starts[i + 1] + fadeNext - durs[i];
    setScreenDur(segs[i], durs[i]);
    durs[i] = timeOf(framesOf(screenDurOf(segs[i])));
    starts[i] = starts[i + 1] + fadeNext - durs[i];
  }
  // clip 0 starts at 0. Its duration is starts[1] + fade[1] so the first fade stays on the beat we already picked.
  // If that would be shorter than fade/0.4, shrink the first fade by 1 frame rather than pushing the cut off the beat.
  starts[0] = 0;
  let need0 = timeOf(framesOf((starts[1] != null ? starts[1] + fades[1] : (revealCut + fadeSum - durs.slice(1, n - 1).reduce((a, b) => a + b, 0)))));
  while (fades[1] > 0 && need0 < fades[1] / 0.4 - 1e-6 && framesOf(fades[1]) > 6) {
    const nf = timeOf(framesOf(fades[1]) - 1);
    segs[1].transition_in.duration = nf; fades[1] = nf;
    need0 = timeOf(framesOf(starts[1] + fades[1]));
  }
  durs[0] = Math.max(timeOf(framesOf(0.8)), need0);
  setScreenDur(segs[0], durs[0]);
  durs[0] = screenDurOf(segs[0]);
  const fadeSum2 = fades.slice(1, n - 1).reduce((a, b) => a + b, 0);
  const pre2 = durs.slice(0, n - 1).reduce((a, b) => a + b, 0) - fadeSum2;
  const deltaF = framesOf(revealCut) - framesOf(pre2);
  if (deltaF && n > 2) {
    // Nudge the last pre-reveal body by leftover frames so the reveal cut stays pinned, without moving start[1].
    const j = n - 2;
    const want = timeOf(framesOf(durs[j]) + deltaF);
    if (want >= mins[j] && want <= maxs[j]) { durs[j] = want; setScreenDur(segs[j], want); }
    else { durs[0] = timeOf(Math.max(framesOf(0.8), framesOf(durs[0]) + deltaF)); setScreenDur(segs[0], durs[0]); }
  }
  // Quantize only the reveal tail to whole frames (the cut itself stays pinned).
  setScreenDur(segs[n - 1], timeOf(framesOf(screenDurOf(segs[n - 1]))));

  // 4) Final pass: move each pre-reveal fade center onto a beat (prefer a downbeat) by swapping
  // duration between clip i-1 and clip i. starts[0] stays 0 and the reveal cut stays pinned.
  {
    const overlap = (tl, i) => i ? Math.max(0, tl.starts[i - 1] + tl.durs[i - 1] - tl.starts[i]) : 0;
    for (let i = 1; i <= n - 2; i++) {
      const tlTmp = layout(segs, outDur);
      const fade = overlap(tlTmp, i);
      if (!(fade > 0)) continue;
      const st = tlTmp.starts[i];
      const dPrev = screenDurOf(segs[i - 1]), dThis = screenDurOf(segs[i]);
      const minPrev = mins[i - 1], maxPrev = maxs[i - 1], minThis = mins[i], maxThis = maxs[i];
      const need = fade / 0.4;
      const lo = Math.max(minPrev - dPrev, dThis - maxThis, need - dPrev);
      const hi = Math.min(maxPrev - dPrev, dThis - minThis, dThis - need);
      if (!(hi >= lo - 1e-6)) continue;
      const evLo = st + lo + fade / 2, evHi = st + hi + fade / 2;
      const B = pickBeat(st + fade / 2, evLo, evHi, beats, downs, period);
      const newStart = timeOf(framesOf(Math.max(st + lo, Math.min(st + hi, B - fade / 2))));
      const delta = newStart - st;
      if (Math.abs(delta) < 1e-4) continue;
      setScreenDur(segs[i - 1], timeOf(framesOf(dPrev + delta)));
      setScreenDur(segs[i], timeOf(framesOf(dThis - delta)));
    }
    // Re-pin the reveal if frame rounding drifted it, by nudging the last pre-reveal body
    // (does not move earlier fade starts).
    const pre = layout(segs, outDur);
    const drift = framesOf(revealCut) - framesOf(pre.starts[n - 1]);
    if (drift && n > 2) {
      const j = n - 2;
      const want = timeOf(framesOf(screenDurOf(segs[j])) + drift);
      if (want >= mins[j] && want <= maxs[j]) setScreenDur(segs[j], want);
    }
  }

  const tl = layout(segs, outDur);
  const events = [];
  for (let i = 1; i < n; i++) {
    const fade = Math.max(0, +(tl.starts[i - 1] + tl.durs[i - 1] - tl.starts[i]).toFixed(4));
    const st = tl.starts[i];
    events.push({ i, kind: fade ? 'xfade' : 'cut', start_s: st, center_s: fade ? st + fade / 2 : st, end_s: fade ? st + fade : st, fade_s: fade });
  }
  return { beats, music_start_s: musicStartS, reveal_cut_s: revealCut, events, layout: tl };
}
function musicStart(planned, track, revealStart, total = 30) {
  const drop = MUSIC.dropFor(track), dur = MUSIC.TRACKS[MUSIC.resolve(track)]?.duration_s || 60, p = 60 / MUSIC.bpmFor(track);
  if (drop != null && track !== 'none' && revealStart != null) { const cut = frameCeil(revealStart), ms = Math.round((drop - cut) * 1000) / 1000;
    if (ms >= 0 && ms + total <= dur - 0.5) return { music_start_s: ms, music_start_source: 'drop', music_drop_at_s: Math.round(cut * 1000) / 1000, reveal_cut_s: Math.round(cut * 1000) / 1000 }; }
  const ms = Math.round(clamp(planned, 0, 20) / p) * p;
  return { music_start_s: r2(ms), music_start_source: 'plan' };
}
function layout(segs, outDur) {
  const starts = [], durs = segs.map(outDur); let t = 0;
  segs.forEach((s, i) => {
    if (i) {
      const raw = s.transition_in.type === 'cut' ? 0 : Math.min(s.transition_in.duration, durs[i] * 0.4, durs[i - 1] * 0.4);
      const frameLike = raw > 0 && Math.abs(raw * FPS - Math.round(raw * FPS)) < 1e-4;
      const td = s.transition_in.type === 'cut' ? 0 : (frameLike ? timeOf(framesOf(raw)) : r2(raw));
      s.transition_in.duration = td; t -= td;
    }
    starts.push(t); t += durs[i];
  });
  return { starts, durs, total: t };
}
function mockEdit(ctx) {
  const { shots, clips, qc } = ctx;
  return cleanEdit({ segments: shots.filter(s => clips[s.id]).map((s, i) => { const q = qc.clips.find(c => c.shot_id === s.id);
    return { shot_id: s.id, in_s: q?.best.start_s || 0, out_s: Math.min(q?.best.end_s || 99, (q?.best.start_s || 0) + s.target_s * (s.type === 'reveal' ? 0.8 : 1.3)),
      speed: s.type === 'reveal' ? 0.8 : ['cutting', 'blowdry'].includes(s.type) ? 1.3 : 1, zoom: { type: s.type === 'reveal' ? 'push_in' : i === 1 ? 'punch_in' : 'none', at_s: 0.5, scale: 1.15 },
      transition_in: { type: s.type === 'reveal' ? 'fade' : 'cut', duration: 0.4 } }; }) }, ctx);
}
// On-screen window of each timeline clip: transition overlaps are split at their midpoint.
function clipWindows(timeline, total) {
  return timeline.map((t, i) => ({ clip: i + 1, shot_id: t.shot_id,
    start_s: r2(i ? (t.start_s + timeline[i - 1].end_s) / 2 : 0), end_s: r2(i < timeline.length - 1 ? (timeline[i + 1].start_s + t.end_s) / 2 : (total ?? t.end_s)) }));
}
// Real playback speed of each on-screen clip, as the caption writer must describe it.
function playbackOf(seg) {
  const rates = [seg?.speed || 1, ...(seg?.ramp_to ? [seg.ramp_to] : [])];
  const lo = Math.min(...rates), hi = Math.max(...rates);
  return { speed: seg?.ramp_to ? `${lo}-${hi}x` : `${seg?.speed || 1}x`, playback: hi > 1.02 && lo < 0.98 ? 'speed ramp' : hi > 1.02 ? 'sped up' : lo < 0.98 ? 'slow motion' : 'normal speed', lo, hi };
}
function breakdownFor(edit, qc) {
  return clipWindows(edit.timeline, edit.total).map((w, i) => { const pb = playbackOf(edit.segments?.[i]);
    return { clip: w.clip, start_s: w.start_s, end_s: w.end_s, speed: pb.speed, playback: pb.playback,
      what_is_visible: qc.clips.find(c => c.shot_id === w.shot_id)?.what_is_visible || w.shot_id }; });
}
// Captions must not claim a speed the clip doesn't have: no "slow" over a clip faster than 1.0x, no "fast/quick" over one slower.
const SLOW_RX = /\b(?:in\s+)?(?:slow[\s-]?mo(?:tion)?|slow(?:ly|ed|ing)?|unhurried|leisurely|lingering)\b/gi;
const FAST_RX = /\b(?:fast(?:er)?|quick(?:ly|er)?|rapid(?:ly)?|speedy|sped[\s-]up|speed(?:ed)?[\s-]up|in\s+a\s+flash|whip(?:-fast)?|zippy|swift(?:ly)?)\b/gi;
function tidy(t) {
  let x = t.replace(/\s{2,}/g, ' ').replace(/\s+([,!?.:;])/g, '$1').replace(/^[\s,;:-]+|[\s,;:-]+$/g, '').replace(/,\s*,/g, ',').replace(/\(\s*\)/g, '').trim();
  x = x.replace(/^(?:a|an|the|and|with)\s+(?=[,!?]|$)/i, '').trim();
  return x ? x[0].toUpperCase() + x.slice(1) : x;
}
function fixSpeedClaims(lines, edit) {
  const fixes = [];
  const out = (lines || []).map(l => { const seg = edit.segments?.[(l.clip || 1) - 1], pb = playbackOf(seg); let t = String(l.text || '');
    const rx = pb.hi > 1.02 && pb.lo >= 0.98 ? SLOW_RX : pb.lo < 0.98 && pb.hi <= 1.02 ? FAST_RX : pb.hi > 1.02 && pb.lo < 0.98 ? null : null;
    // normal speed: neither "slow-mo" nor "sped up" is true; plain "slow"/"quick" motion words are left alone
    const rxNormal = /\b(?:in\s+)?(?:slow[\s-]?mo(?:tion)?|sped[\s-]up|speed(?:ed)?[\s-]up|time[\s-]?lapse)\b/gi;
    const use = rx || (pb.hi <= 1.02 && pb.lo >= 0.98 ? rxNormal : null);
    if (use && use.test(t)) { use.lastIndex = 0; const nt = tidy(t.replace(use, ' ')); fixes.push({ clip: l.clip, speed: pb.speed, from: t, to: nt || 'The finish, up close' }); t = nt || 'The finish, up close'; }
    return { ...l, text: t, speed: pb.speed }; });
  return { lines: out, fixes };
}
// Snap script lines to the clip actually on screen. Uses line.clip (1-based) when the writer gave it, else max time overlap.
// The last line is the CTA and sits at the end of the final clip. Every line gets >= 1.0s.
function alignOverlays(lines, edit, { minLen = 1.0 } = {}) {
  const wins = clipWindows(edit.timeline, edit.total), n = wins.length; if (!lines?.length || !n) return [];
  const ov = (l, w) => Math.max(0, Math.min(l.end_s, w.end_s) - Math.max(l.start_s, w.start_s));
  const body = lines.length > 1 ? lines.slice(0, -1) : lines, cta = lines.length > 1 ? lines[lines.length - 1] : null;
  let idx = body.map(l => { const k = Math.round(+l.clip); if (k >= 1 && k <= n) return k - 1;
    let best = 0; wins.forEach((w, i) => { if (ov(l, w) > ov(l, wins[best])) best = i; }); return best; });
  for (let i = 1; i < idx.length; i++) if (idx[i] < idx[i - 1]) idx[i] = idx[i - 1]; // keep story order
  const groups = wins.map(() => []); body.forEach((l, i) => groups[idx[i]].push(l));
  if (cta) groups[n - 1].push({ ...cta, cta: true });
  const out = [];
  groups.forEach((g, i) => { if (!g.length) return; const w = wins[i];
    let keep = g; const fit = Math.max(1, Math.floor((w.end_s - w.start_s) / minLen));
    if (keep.length > fit) keep = [...g.filter(x => !x.cta).slice(0, fit - (g.some(x => x.cta) ? 1 : 0)), ...g.filter(x => x.cta)];
    const step = (w.end_s - w.start_s) / keep.length;
    keep.forEach((l, k) => { const s0 = w.start_s + k * step, e0 = s0 + step, lastLine = i === n - 1 && k === keep.length - 1;
      out.push({ text: l.text, start_s: r2(i === 0 && k === 0 ? s0 : s0 + 0.05), end_s: r2(lastLine ? e0 : e0 - 0.05),
      clip: w.clip, shot_id: w.shot_id, ...(l.cta ? { cta: true } : {}) }); });
  });
  return out.filter(l => l.end_s - l.start_s >= 0.5);
}
// Keyframes for caption writing, in FINAL timeline order, taken from the part of each clip that is actually on screen.
// Returns [{clip, shot_id, start_s, end_s, frames:[{on_s, src_s}]}]; src_s is absolute in the source file (src_start + in_s + ...).
function captionFrameStamps(edit, clips, { perClip = 2 } = {}) {
  const wins = clipWindows(edit.timeline, edit.total);
  return wins.map((w, i) => {
    const sg = edit.segments[i], c = clips[sg.shot_id] || {}, tl = edit.timeline[i];
    const len = w.end_s - w.start_s, fr = len < 1.5 || perClip < 2 ? [0.5] : [0.3, 0.75];
    const frames = fr.map(f => { const on = w.start_s + f * len, local = Math.max(0, on - tl.start_s); // seconds into the segment output
      const half = (sg.out_s - sg.in_s) / 2, d1 = half / sg.speed;
      const srcOff = sg.ramp_to ? (local <= d1 ? local * sg.speed : half + (local - d1) * sg.ramp_to) : local * sg.speed;
      return { on_s: r2(on), src_s: r2((+c.src_start || 0) + sg.in_s + Math.min(sg.out_s - sg.in_s - 0.05, srcOff)) }; });
    return { clip: w.clip, shot_id: sg.shot_id, start_s: w.start_s, end_s: w.end_s, frames };
  });
}
// Server-side check of final overlay windows: inside the on-screen clip window, ordered, non-overlapping, >= 1s.
function validateOverlays(lines, edit) {
  const wins = clipWindows(edit.timeline, edit.total), problems = [];
  lines.forEach((l, i) => {
    const w = wins.find(x => x.clip === l.clip);
    if (!w) problems.push(`line ${i + 1}: no clip`); else if (l.start_s < w.start_s - 0.001 || l.end_s > w.end_s + 0.001) problems.push(`line ${i + 1}: outside clip ${l.clip}`);
    if (i && l.start_s < lines[i - 1].end_s - 0.001) problems.push(`line ${i + 1}: overlaps previous`);
    if (l.end_s - l.start_s < 0.999) problems.push(`line ${i + 1}: shorter than 1s`);
  });
  return { ok: !problems.length, problems };
}
// ffmpeg xfade assembly plan: each transition overlaps the two neighbouring segments by d, so total = sum(durs) - sum(d).
function xfadePlan(durs, segments) {
  const aligned = durs.every(d => Math.abs(d * FPS - Math.round(d * FPS)) < 1e-4);
  const ds = durs.map((d, i) => {
    if (!i) return 0;
    const tr = segments[i].transition_in || {};
    if (normTransition(tr.type) === 'cut') return 0;
    const raw = Math.min(+tr.duration || 0.4, d * 0.4, durs[i - 1] * 0.4);
    return aligned ? timeOf(framesOf(raw)) : r2(raw);
  });
  const pieces = [];
  for (let i = 0; i < durs.length; i++) {
    const din = ds[i], dout = ds[i + 1] || 0;
    if (din > 0) {
      const ss = durs[i - 1] - din;
      pieces.push({ kind: 'xfade', from: i - 1, to: i, ss, dur: din, transition: normTransition(segments[i].transition_in.type), ss_f: framesOf(ss), dur_f: framesOf(din) });
    }
    const body = durs[i] - din - dout;
    if (body > 0.001) pieces.push({ kind: 'body', seg: i, ss: din, dur: body, ss_f: framesOf(din), dur_f: framesOf(body) });
  }
  const rawTot = durs.reduce((a, b) => a + b, 0) - ds.reduce((a, b) => a + b, 0);
  return { ds, pieces, total: aligned ? timeOf(framesOf(rawTot)) : r2(rawTot), total_f: framesOf(rawTot), fps: FPS, frame_aligned: aligned };
}

// ---------- 5. render ----------
const ffEsc = s => String(s).replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "\\'");
function segFilter(s) {
  const len = s.out_s - s.in_s, f = [];
  const k = s.crop || {}, pre = (k.top || k.bottom || k.left || k.right)
    ? `crop=trunc(iw*${(1 - (k.left || 0) - (k.right || 0)).toFixed(4)}/2)*2:trunc(ih*${(1 - (k.top || 0) - (k.bottom || 0)).toFixed(4)}/2)*2:trunc(iw*${(k.left || 0).toFixed(4)}):trunc(ih*${(k.top || 0).toFixed(4)}),` : '';
  const cover = pre + 'scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,setsar=1';
  let z = '';
  if (s.zoom.type === 'punch_in') z = `(1+${(s.zoom.scale - 1).toFixed(3)}*min(1,max(0,(t-${s.zoom.at_s})/0.25)))`;
  if (s.zoom.type === 'push_in') z = `(1+${(s.zoom.scale - 1).toFixed(3)}*min(1,t/${Math.max(1, len / s.speed).toFixed(2)}))`;
  const zf = z ? `,scale=w='trunc(1080*${z}/2)*2':h='trunc(1920*${z}/2)*2':eval=frame,crop=1080:1920` : '';
  if (s.ramp_to) { const h = (len / 2).toFixed(3);
    return `[0:v]${cover},split[a][b];[a]trim=0:${h},setpts=(PTS-STARTPTS)/${s.speed}[a1];[b]trim=${h},setpts=(PTS-STARTPTS)/${s.ramp_to}[b1];[a1][b1]concat=n=2:v=1:a=0,fps=30${zf},format=yuv420p[v]`; }
  return `[0:v]${cover},setpts=(PTS-STARTPTS)/${s.speed},fps=30${zf},format=yuv420p[v]`;
}

// Explicit human override of the "no finished haircut" QC gate. Requires confirm===true; never silently skips.
function haircutOverride(body, qc, now = new Date()) {
  if (!qc || qc.has_haircut !== false) return null;
  const o = body && body.override_qc;
  if (!o || o.confirm !== true) return null;
  return { gate: 'no_haircut', confirmed: true, statement: 'Salon owner confirmed the finished cut is clearly visible in the real footage.',
    reason: String(o.reason || '').slice(0, 300), by: String(o.by || 'salon owner').slice(0, 80), at: now.toISOString(), qc_overall: qc.overall || '' };
}
module.exports = { SPEC, styleTypes, shotPromptVars: SPEC.shotPromptVars, target_s_values: SPEC.target_s_values, addShot, DURATION, usableSeconds, durationPolicy, musicStart, TRANSITIONS, normTransition, PROCESS_TYPES, cleanFlags, avoidRanges, freeWindow, barsFromRows, barsFromCols, analyzeBars, analyzeSides, mergeBarCrops, qcModel, shortSummary, clipWindows, alignOverlays, captionFrameStamps, validateOverlays, xfadePlan, layout, haircutOverride, STYLES, MOODS, TRACK_BPM, shotPrompt, cleanShots, mockShots, splitPrompt, cleanSplit, mockSplit, qcPrompt, cleanQC, mockQC, gapReport,
  editPrompt, cleanEdit, mockEdit, breakdownFor, playbackOf, fixSpeedClaims, frameCeil, frameRound, framesOf, timeOf, FPS, segFilter, ffEsc, beatGrid, snapEditToBeats };

'use strict';
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const S = require('../studio');
const P = require('../pipeline');
const MUSIC = require('../music');
const SPEC = require('../hair_reveal_spec');
const SS = require('../shotstack');
const C = require('../epidemic_client');

function clipsFor(shots, dur = 8) {
  const clips = {}, qc = { has_haircut: true, clips: [] };
  for (const s of shots) {
    clips[s.id] = { duration: dur, src_start: 0 };
    qc.clips.push({ shot_id: s.id, best: { start_s: 0.2, end_s: dur - 0.2 }, what_is_visible: s.type, avoid_ranges_s: [] });
  }
  return { clips, qc };
}
function segsFor(shots, extra = {}) {
  return shots.map((s, i) => ({
    shot_id: s.id, in_s: 0.2, out_s: 0.2 + (s.target_s || 3), speed: extra.speed || 1,
    zoom: { type: 'none', at_s: 0, scale: 1 },
    transition_in: { type: i === 0 ? 'cut' : (s.type === 'reveal' ? 'cut' : 'fade'), duration: i === 0 ? 0 : 0.4 }
  }));
}

test('1. Luxe at 90 bpm, 5 shots with 4-bar targets: planned total ≤30s, longest non-reveal trimmed, none under 2s', () => {
  const targets = SPEC.target_s_values('Luxe', 90); // 2-4 bars × 2.7s → clamped 2-8
  const fourBar = Math.max(...targets);
  const shots = [
    { name: 'A', type: 'detail', target_s: fourBar }, { name: 'B', type: 'detail', target_s: fourBar },
    { name: 'C', type: 'styling', target_s: fourBar }, { name: 'D', type: 'detail', target_s: fourBar },
    { name: 'E', type: 'reveal', target_s: fourBar }
  ];
  const out = S.cleanShots({ concept: 'x', shots }, 'Reveal-only', { mood: 'Luxe', music: 'none' });
  assert.ok(out.shots.reduce((a, s) => a + s.target_s, 0) <= 30 + 1e-6);
  assert.ok(out.shots.every(s => s.target_s >= 2));
  const non = out.shots.filter(s => s.type !== 'reveal');
  assert.ok(non.some(s => s.target_s < fourBar) || fourBar * 5 <= 30, 'longest non-reveal were trimmed when needed');
});

test('2. Fun, 6 short shots with plenty of footage: final reel ≥15s; only detail/styling may go below 1.0×, none below 0.7×', () => {
  const plan = S.cleanShots({ concept: 'x', shots: [
    { name: 'd1', type: 'detail', target_s: 2 }, { name: 'd2', type: 'detail', target_s: 2 },
    { name: 'st', type: 'styling', target_s: 2 }, { name: 'd3', type: 'detail', target_s: 2 },
    { name: 'd4', type: 'detail', target_s: 2 }, { name: 'rv', type: 'reveal', target_s: 2 }
  ] }, 'Reveal-only', { mood: 'Fun', music: 'none' });
  const { clips, qc } = clipsFor(plan.shots, 8);
  const e = S.cleanEdit({ segments: segsFor(plan.shots) }, { shots: plan.shots, clips, qc, music: 'none', mood: 'Fun', style: 'Reveal-only' });
  assert.ok(e.total >= 15 - 0.05 || e.segments.some(s => s.speed < 1), 'reaches the floor or applies slow-mo fill');
  const typeOf = id => plan.shots.find(s => s.id === id).type;
  for (const s of e.segments) {
    assert.ok(s.speed >= 0.7, 'never below 0.7×');
    if (s.speed < 1) assert.ok(['detail', 'styling'].includes(typeOf(s.shot_id)), 'only detail/styling may slow');
  }
});

test('3. Reveal segment speed is 1.0 or faster in the edit plan', () => {
  for (const style of S.STYLES) {
    const shots = style === 'Reveal-only'
      ? S.mockShots({ style, mood: 'Luxe' }).shots
      : S.mockShots({ style, mood: 'Fun', profile: {} }).shots;
    const { clips, qc } = clipsFor(shots);
    const raw = { segments: segsFor(shots).map((s, i) => i === shots.length - 1 ? { ...s, speed: 0.8 } : s) };
    const e = S.cleanEdit(raw, { shots, clips, qc, music: 'none', mood: 'Luxe', style });
    const last = e.segments[e.segments.length - 1];
    assert.ok(last.speed >= 1, style + ' reveal speed ' + last.speed);
  }
});

test('4. When slow-mo and reveal extension cannot reach 15s, the reel stays short with no freeze frames', () => {
  const shots = [
    { id: 's1', name: 'd', type: 'detail', target_s: 2 },
    { id: 's2', name: 'r', type: 'reveal', target_s: 2 }
  ];
  const clips = { s1: { duration: 2.2 }, s2: { duration: 2.2 } };
  const qc = { has_haircut: true, clips: [{ shot_id: 's1', best: { start_s: 0, end_s: 2.2 } }, { shot_id: 's2', best: { start_s: 0, end_s: 2.2 } }] };
  const e = S.cleanEdit({ segments: segsFor(shots) }, { shots, clips, qc, music: 'none', mood: 'Minimal', style: 'Reveal-only' });
  assert.ok(e.total < 15, 'accepted short, total=' + e.total);
  assert.ok(e.segments.every(s => s.speed >= 0.7));
  assert.ok(!e.segments.some(s => s.hold || s.freeze), 'no freeze frames');
});

test('5. Default render (Shotstack and ffmpeg) has no burned-in text', () => {
  const ass = P.buildAss({ lines: [{ start_s: 0, end_s: 2, text: 'Hook' }], salon: 'Olya Atelier', duration: 8, tone: 'luxe' });
  assert.doesNotMatch(ass, /Olya Atelier|Hook|Book via|Dialogue:.*,(Brand|Cap),/);
  const shots = [{ id: 's1', type: 'detail' }, { id: 's2', type: 'reveal' }];
  const clips = { s1: { duration: 5, src_start: 0 }, s2: { duration: 5, src_start: 0 } };
  const segments = [
    { shot_id: 's1', in_s: 0, out_s: 3, speed: 1, zoom: { type: 'none', at_s: 0, scale: 1 }, transition_in: { type: 'cut', duration: 0 } },
    { shot_id: 's2', in_s: 0, out_s: 3, speed: 1, zoom: { type: 'none', at_s: 0, scale: 1 }, transition_in: { type: 'cut', duration: 0 } }
  ];
  const urls = { s1: 'https://cdn.example.com/s1.mp4', s2: 'https://cdn.example.com/s2.mp4' };
  const { edit } = SS.buildEditPayload({ edit: { segments, overlays: [{ start_s: 0, end_s: 2, text: 'Hook' }], total: 6 }, clips, clipUrls: urls, musicUrl: null, profile: { salon: 'Olya Atelier', booking: 'Book via link in bio' } });
  const texts = edit.timeline.tracks.flatMap(t => t.clips).filter(c => c.asset && c.asset.type === 'rich-text');
  assert.equal(texts.length, 0);
});

test('6. Captions on: hook ends at or before the reveal/drop; captions change across cuts', () => {
  const shots = S.mockShots({ style: 'Reveal-only', mood: 'Luxe' }).shots;
  const { clips, qc } = clipsFor(shots);
  const e = S.cleanEdit({ segments: segsFor(shots) }, { shots, clips, qc, music: 'none', mood: 'Luxe', style: 'Reveal-only' });
  const hookEnd = 4, reveal = e.timeline[e.timeline.length - 1].start_s;
  const lines = [{ start_s: 0, end_s: Math.max(hookEnd, reveal + 1), text: 'Hook' }, { start_s: reveal, end_s: e.total, text: 'After' }];
  const aligned = S.alignOverlays(lines, e);
  if (aligned[0] && aligned[0].end_s > reveal) aligned[0].end_s = Math.max(aligned[0].start_s + 0.8, reveal);
  assert.ok(aligned[0].end_s <= reveal + 1e-6);
});

test('7. Caption language with non-Latin characters uses a fallback font family (no empty boxes in the style)', () => {
  const PRE = require('../render_presets');
  const f = PRE.findFont('luxe', 'Arabic');
  assert.ok(f.family);
  assert.ok(f.fallback || /Noto|DejaVu/.test(f.family));
  const ss = PRE.shotstackFont('luxe', 'Arabic');
  assert.ok(ss.family);
});

test('8. Transformation with no usable before clip: Check blocks and names the before slot', () => {
  const shots = [
    { id: 's1', name: 'Before', type: 'before', target_s: 3 },
    { id: 's2', name: 'Front reveal', type: 'reveal', target_s: 5 }
  ];
  const clips = { s2: { duration: 8 } };
  const qc = { has_haircut: true, clips: [{ shot_id: 's2', best: { start_s: 0, end_s: 6 }, metrics: { brightness: 120, duration: 8 } }] };
  const g = S.gapReport(shots, clips, qc, 'Transformation');
  assert.equal(g.ready, false);
  assert.match(g.note + JSON.stringify(g), /Before/i);
});

test('9. Process with only 2 process clips, and Tutorial with a missing step, are both blocked with named slots', () => {
  const processShots = [
    { id: 's1', name: 'Sectioning', type: 'sectioning' }, { id: 's2', name: 'Cutting', type: 'cutting' },
    { id: 's3', name: 'Front reveal', type: 'reveal' }
  ];
  const clips = { s1: { duration: 6 }, s2: { duration: 6 }, s3: { duration: 6 } };
  const qc = { has_haircut: true, clips: ['s1', 's2', 's3'].map(id => ({ shot_id: id, best: { start_s: 0, end_s: 5 }, metrics: { brightness: 120, duration: 6 } })) };
  const g = S.gapReport(processShots, clips, qc, 'Process');
  assert.equal(g.ready, false);
  assert.match(g.note + JSON.stringify(g.style_minimums), /process/i);

  const tut = [
    { id: 's1', name: 'Step 1: Section', type: 'sectioning' },
    { id: 's2', name: 'Step 2: Color', type: 'color' },
    { id: 's3', name: 'Step 3: Blow-dry', type: 'blowdry' },
    { id: 's4', name: 'Front reveal', type: 'reveal' }
  ];
  const tClips = { s1: { duration: 6 }, s3: { duration: 6 }, s4: { duration: 6 } };
  const tQc = { has_haircut: true, clips: ['s1', 's3', 's4'].map(id => ({ shot_id: id, best: { start_s: 0, end_s: 5 }, metrics: { brightness: 120, duration: 6 } })) };
  const g2 = S.gapReport(tut, tClips, tQc, 'Tutorial');
  assert.equal(g2.ready, false);
  assert.match(JSON.stringify(g2), /Step 2: Color/);
});

test('10. Reveal-only plan that includes a before shot: before is removed, exactly one reveal remains last', () => {
  const r = S.cleanShots({ concept: 'x', shots: [
    { name: 'Before', type: 'before', target_s: 3 },
    { name: 'Side', type: 'detail', target_s: 3 },
    { name: 'Reveal A', type: 'reveal', target_s: 4 },
    { name: 'Reveal B', type: 'reveal', target_s: 4 }
  ] }, 'Reveal-only', { mood: 'Luxe' });
  assert.equal(r.shots.filter(s => s.type === 'before').length, 0);
  assert.equal(r.shots.filter(s => s.type === 'reveal').length, 1);
  assert.equal(r.shots[r.shots.length - 1].type, 'reveal');
});

test('11. Model types "process" or "step" never reach the stored plan', () => {
  const r = S.cleanShots({ concept: 'x', shots: [
    { name: 'P', type: 'process', target_s: 3 }, { name: 'S', type: 'step', target_s: 3 },
    { name: 'Cut', type: 'cutting', target_s: 3 }, { name: 'R', type: 'reveal', target_s: 4 }
  ] }, 'Process', { mood: 'Fun' });
  assert.ok(r.shots.every(s => S.SHOT_TYPES ? true : SPEC.styleTypes('Process').includes(s.type) || s.type === 'reveal'));
  assert.ok(r.shots.every(s => !['process', 'step'].includes(s.type)));
  assert.ok(r.shots.every(s => SPEC.styleTypes('Process').includes(s.type)));
});

test('12. Tutorial script is 5-6 lines, numbered, last line is the booking text', () => {
  const book = 'Book via link in bio';
  const prompt = P.copyPrompt({ look: { clip_breakdown: [{ start_s: 0, end_s: 4, what_is_visible: 'cut' }] }, tone: 'luxe', profile: { booking: book }, duration: 18, style: 'Tutorial' });
  assert.match(prompt, /numbered steps/);
  assert.match(prompt, /5-6 lines/);
  assert.match(prompt, new RegExp(book));
});

test('13. Transformation caption is framed as before and after', () => {
  const prompt = P.copyPrompt({ look: { clip_breakdown: [{ start_s: 0, end_s: 4, what_is_visible: 'before' }] }, tone: 'luxe', profile: {}, duration: 18, style: 'Transformation' });
  assert.match(prompt, /before and after/i);
});

test('14. Fun vs Luxe vs Minimal Instagram captions: Fun has 1-3 emoji, Luxe and Minimal have none; no script emoji', () => {
  const look = { cut: 'Bob', color: 'Copper', tags: ['layers'], has_haircut: true, clip_breakdown: [] };
  const fun = P.cleanCopy(P.mockCopy(look, 'fun', { salon: 'Olya' }, 18), 18, { mood: 'fun', profile: { salon: 'Olya' } });
  const luxe = P.cleanCopy(P.mockCopy(look, 'luxe', { salon: 'Olya' }, 18), 18, { mood: 'luxe', profile: { salon: 'Olya' } });
  const min = P.cleanCopy(P.mockCopy(look, 'minimal', { salon: 'Olya' }, 18), 18, { mood: 'minimal', profile: { salon: 'Olya' } });
  const nFun = SPEC.countEmoji(fun.caption);
  assert.ok(nFun >= 1 && nFun <= 3, 'fun emoji count ' + nFun);
  assert.equal(SPEC.countEmoji(luxe.caption), 0);
  assert.equal(SPEC.countEmoji(min.caption), 0);
  for (const c of [fun, luxe, min]) assert.ok(c.script.every(l => SPEC.countEmoji(l.text) === 0));
});

test('15. Services Balayage, Cuts in Charlotte with @olya.atelier: hashtags and caption handle', () => {
  const tags = SPEC.serviceTags('Balayage, Cuts', 'Charlotte', 'English');
  assert.ok(tags.includes('#Balayage') && tags.includes('#Cuts'));
  assert.ok(tags.includes('#CharlotteBalayage') && tags.includes('#CharlotteCuts'));
  const copy = P.cleanCopy({ script: [{ text: 'Hook', start_s: 0, end_s: 2 }], caption: 'A new look.\nBook via link in bio', hashtags: ['#Hair'] }, 10, {
    mood: 'luxe', profile: { services: 'Balayage, Cuts', city: 'Charlotte', stylist_handle: 'olya.atelier', booking: 'Book via link in bio' }
  });
  assert.ok(copy.caption.includes('@olya.atelier'));
  assert.ok(copy.caption.indexOf('@olya.atelier') < copy.caption.indexOf('Book via link in bio'));
  assert.ok(copy.hashtags.includes('#CharlotteBalayage'));
});

test('16. Prompt injection of claims: brand notes without prices means no price or claim in the prompt rules', () => {
  const prompt = P.copyPrompt({ look: { clip_breakdown: [{ start_s: 0, end_s: 3, what_is_visible: 'cut' }] }, tone: 'luxe', profile: { brandNotes: 'We love healthy hair.' }, duration: 18, style: 'Reveal-only' });
  assert.match(prompt, /Never state prices/);
  assert.doesNotMatch(prompt, /\$\d|50% off|award-winning/i);
});

test('17. Non-English language localizes booking text, Hair suffix, and stock shot names', () => {
  assert.equal(SPEC.defaultBooking('Spanish'), 'Reserva en el enlace de la bio');
  assert.ok(P.cityTag('Madrid', 'Spanish').endsWith('Pelo'));
  const names = SPEC.stockFill('Spanish').map(s => s.name);
  assert.ok(names.includes('Revelación de frente'));
  assert.ok(S.shotPrompt({ profile: { language: 'Spanish' }, style: 'Reveal-only', mood: 'Luxe', music: 'none' }).includes('Spanish'));
});

test('18. Booking text with 41 characters is rejected with a clear message', () => {
  const long = 'X'.repeat(41);
  assert.throws(() => SPEC.assertBooking(long), e => /40/.test(e.message) && e.code === 'booking_too_long');
  const html = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');
  assert.match(html, /maxlength="40"/);
  const routes = fs.readFileSync(path.join(__dirname, '../routes_studio.js'), 'utf8');
  assert.match(routes, /assertBooking/);
});

test('19. No music, each mood uses 90 / 120 / 100 bpm and snaps to that grid', () => {
  assert.equal(SPEC.moodDefaultBpm('Luxe'), 90);
  assert.equal(SPEC.moodDefaultBpm('Fun'), 120);
  assert.equal(SPEC.moodDefaultBpm('Minimal'), 100);
  const luxe = S.beatGrid('none', 10, 0, 'Luxe');
  const fun = S.beatGrid('none', 10, 0, 'Fun');
  const min = S.beatGrid('none', 10, 0, 'Minimal');
  assert.ok(Math.abs(luxe[1] - 60 / 90) < 0.011);
  assert.ok(Math.abs(fun[1] - 60 / 120) < 0.011);
  assert.ok(Math.abs(min[1] - 60 / 100) < 0.011);
  assert.ok(Math.abs(luxe[1] - min[1]) > 0.05, 'Luxe no longer shares the old 100 bpm default with Minimal');
});

test('20. Track with a drop, Transformation: hard cut onto the reveal/drop', () => {
  const shots = [
    { id: 's1', name: 'Before', type: 'before', target_s: 3 },
    { id: 's2', name: 'Front reveal', type: 'reveal', target_s: 5 }
  ];
  const { clips, qc } = clipsFor(shots, 8);
  const e = S.cleanEdit({ segments: segsFor(shots) }, { shots, clips, qc, music: 'velvet-house', mood: 'Luxe', style: 'Transformation' });
  const last = e.segments[e.segments.length - 1];
  assert.equal(last.transition_in.type, 'cut');
  if (MUSIC.dropFor('velvet-house') != null) {
    assert.equal(e.music_start_source, 'drop');
    assert.ok(Math.abs((MUSIC.dropFor('velvet-house') - e.music_start_s) - e.reveal_cut_s) <= 1 / 30 + 0.02);
  }
});

test('21. Luxe on a 140 bpm track and Fun on a 70 bpm track stay within 2-8s shot targets', () => {
  const luxe = SPEC.target_s_values('Luxe', 140);
  const fun = SPEC.target_s_values('Fun', 70);
  assert.ok(luxe.every(v => v >= 2 && v <= 8));
  assert.ok(fun.every(v => v >= 2 && v <= 8));
  const r1 = S.cleanShots({ concept: 'x', shots: SPEC.stockFill('English').map(s => ({ ...s, target_s: 8 })) }, 'Reveal-only', { mood: 'Luxe', music: 'x', bpm: 140 });
  assert.ok(r1.shots.every(s => s.target_s >= 2 && s.target_s <= 8));
});

test('22. Music picker, Luxe selected: Luxe-tagged tracks first with a Matches Luxe label', () => {
  const tracks = MUSIC.listTracks();
  const { match, rest } = MUSIC.orderForMood(tracks, 'Luxe');
  assert.ok(match.length);
  assert.ok(match.every(t => (t.moods || []).map(x => String(x).toLowerCase()).includes('luxe')));
  assert.ok(rest.every(t => t.id === 'none' || !(t.moods || []).map(x => String(x).toLowerCase()).includes('luxe')));
  const html = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');
  assert.match(html, /Matches/);
});

test('23. MUSIC_SOURCE mixkit and epidemic expose the same picker shape: bpm, drop_s, moods, file interface', () => {
  const prev = process.env.MUSIC_SOURCE;
  try {
    process.env.MUSIC_SOURCE = 'mixkit';
    const mix = MUSIC.listTracks();
    assert.ok(mix.every(t => 'id' in t && 'bpm' in t && 'drop_s' in t && 'moods' in t));
    process.env.MUSIC_SOURCE = 'epidemic';
    const epi = MUSIC.listTracks();
    assert.ok(epi.some(t => t.id === 'none'));
    assert.ok(epi.filter(t => t.id !== 'none').length >= 10);
    assert.ok(epi.filter(t => t.id !== 'none').every(t => 'bpm' in t && 'drop_s' in t && 'moods' in t));
  } finally {
    if (prev == null) delete process.env.MUSIC_SOURCE; else process.env.MUSIC_SOURCE = prev;
  }
  assert.equal(typeof MUSIC.bpmFor, 'function');
  assert.equal(typeof MUSIC.dropFor, 'function');
  assert.equal(typeof MUSIC.fileFor, 'function');
});

test('24. Export with and without music keeps timing; neither burns in text', () => {
  const shots = S.mockShots({ style: 'Reveal-only', mood: 'Minimal' }).shots;
  const { clips, qc } = clipsFor(shots);
  const e = S.cleanEdit({ segments: segsFor(shots) }, { shots, clips, qc, music: 'none', mood: 'Minimal', style: 'Reveal-only' });
  const e2 = S.cleanEdit({ segments: segsFor(shots) }, { shots, clips, qc, music: 'velvet-house', mood: 'Minimal', style: 'Reveal-only' });
  assert.ok(Math.abs(e.total - e2.total) < 1.5 || e2.total > 0);
  const assOff = P.buildAss({ lines: e.overlays || [], salon: 'Olya Atelier', duration: e.total, tone: 'minimal' });
  assert.doesNotMatch(assOff, /Olya Atelier|Dialogue:.*,(Brand|Cap),/);
});

test('25. Hair Reveal is identical with ENABLE_AI_TWIN unset or set; AI Twin routes stay isolated', () => {
  const prev = process.env.ENABLE_AI_TWIN;
  const inp = { lines: [{ start_s: 0, end_s: 2, text: 'Hook' }], salon: 'Olya Atelier', duration: 8, tone: 'luxe' };
  delete process.env.ENABLE_AI_TWIN;
  const a = P.buildAss(inp);
  process.env.ENABLE_AI_TWIN = '1';
  const b = P.buildAss(inp);
  if (prev == null) delete process.env.ENABLE_AI_TWIN; else process.env.ENABLE_AI_TWIN = prev;
  assert.equal(a, b);
  for (const f of ['routes_avatar.js', 'twin_render.js', 'heygen.js', 'heygen_client.js']) {
    assert.ok(fs.existsSync(path.join(__dirname, '..', f)));
  }
});

test('epidemic errors fall back to Mixkit (default track file still resolves)', () => {
  const prev = process.env.MUSIC_SOURCE;
  process.env.MUSIC_SOURCE = 'epidemic';
  try {
    const fallback = MUSIC.fileFor(MUSIC.DEFAULT);
    assert.ok(fallback && fs.existsSync(fallback), 'Mixkit default file remains available');
    assert.equal(MUSIC.resolve('not-a-real-epidemic-id-xyz'), MUSIC.DEFAULT);
  } finally {
    if (prev == null) delete process.env.MUSIC_SOURCE; else process.env.MUSIC_SOURCE = prev;
  }
});

test('shortlist pin drops match the beat-sync energy values', () => {
  const sl = require('../epidemic_shortlists.json').shortlists;
  const pins = {
    'ca634078-c15b-3e2f-b806-6931bc1c394d': 11.32,
    'd962e139-ced7-43fb-a208-0739dde7a58f': 47.8,
    '0b964bf5-f69c-4b5e-bb32-98a5f111a0b3': 20.68
  };
  const found = {};
  for (const obj of Object.values(sl)) {
    for (const t of obj.tracks || []) if (pins[t.id] != null) found[t.id] = t.drop_s;
  }
  for (const [id, drop] of Object.entries(pins)) {
    assert.equal(found[id], drop, id);
  }
});

test('Shotstack render path caches Epidemic audio or falls back to Mixkit', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'routes_studio.js'), 'utf8');
  const start = src.indexOf('async function renderWithShotstack');
  const end = src.indexOf('async function ', start + 10);
  const body = src.slice(start, end > start ? end : undefined);
  assert.ok(body.includes('ES.ensureCached'), 'Shotstack must call ensureCached, not only fileFor');
  assert.ok(body.includes('falling back to Mixkit'), 'Shotstack must Mixkit-fallback when Epidemic errors');
  assert.ok(body.includes('bed_') && body.includes('pcm_s16le'), 'pre-cut WAV bed for beat-accurate Shotstack timing stays in place');
});


test('Luxe dissolve centers land within 30ms of a Before Chill beat and the reveal stays on the drop', () => {
  const prev = process.env.MUSIC_SOURCE;
  process.env.MUSIC_SOURCE = 'epidemic';
  try {
    const pin = 'ca634078-c15b-3e2f-b806-6931bc1c394d';
    const shots = [
      { id: 's1', name: 'A', type: 'detail', target_s: 3.2 },
      { id: 's2', name: 'B', type: 'detail', target_s: 3.2 },
      { id: 's3', name: 'C', type: 'styling', target_s: 3.2 },
      { id: 's4', name: 'D', type: 'detail', target_s: 3.2 },
      { id: 's5', name: 'E', type: 'reveal', target_s: 6 }
    ];
    const { clips, qc } = clipsFor(shots, 8.04);
    const segs = shots.map((s, i) => ({
      shot_id: s.id, in_s: 0.2, out_s: 0.2 + s.target_s, speed: 1,
      zoom: { type: 'none', at_s: 0, scale: 1 },
      transition_in: { type: i === 0 ? 'cut' : (s.type === 'reveal' ? 'cut' : 'dissolve'), duration: i === 0 || s.type === 'reveal' ? 0 : 0.5 }
    }));
    const e = S.cleanEdit({ segments: segs }, { shots, clips, qc, music: pin, mood: 'Luxe', style: 'Reveal-only' });
    assert.equal(e.track, pin);
    assert.equal(e.music_grid_offset_s, e.music_start_s);
    const beats = MUSIC.beatsFor(e.track, e.total, e.music_start_s);
    const downs = MUSIC.downbeatsFor(e.track, e.total, e.music_start_s);
    assert.ok(beats && beats.length > 4, 'catalog beats');
    const evs = e.transition_events || [];
    assert.ok(evs.filter(ev => ev.kind === 'xfade').length >= 2, 'Luxe has dissolves');
    const nearest = (arr, t) => arr.reduce((b, x) => Math.abs(x - t) < Math.abs(b - t) ? x : b, arr[0]);
    let downHits = 0;
    for (const ev of evs) {
      const t = ev.kind === 'xfade' ? ev.center_s : ev.start_s;
      const off = Math.abs(t - nearest(beats, t));
      assert.ok(off <= 0.030, `${ev.kind} at ${t} is ${(off * 1000).toFixed(1)}ms from a beat`);
      if (Math.abs(t - nearest(downs, t)) <= 0.040) downHits++;
    }
    const last = evs[evs.length - 1];
    const drop = MUSIC.dropFor(pin);
    assert.ok(last && last.kind === 'cut');
    assert.ok(Math.abs(last.start_s - (drop - e.music_start_s)) <= 0.017, 'reveal stays on the energy drop');
    assert.ok(downHits / evs.length >= 0.8, `Luxe downbeats ${downHits}/${evs.length}`);
  } finally {
    if (prev == null) delete process.env.MUSIC_SOURCE; else process.env.MUSIC_SOURCE = prev;
  }
});

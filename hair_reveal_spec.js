'use strict';
// Hair Reveal style/mood tables, check minimums, length-fill helpers, and localization.
// Shared by studio.js, pipeline.js, and routes. Does not touch AI Twin.

const BOOKING_MAX = 40;
const DEFAULT_BOOKING_EN = 'Book via link in bio';

const STYLE_TYPES = {
  'Reveal-only': ['detail', 'styling', 'reveal'],
  Transformation: ['before', 'detail', 'styling', 'reveal'],
  Process: ['sectioning', 'cutting', 'color', 'washing', 'blowdry', 'styling', 'reveal'],
  Tutorial: ['sectioning', 'cutting', 'color', 'blowdry', 'styling', 'reveal']
};
const PROCESS_CHECK_TYPES = ['sectioning', 'cutting', 'color', 'washing', 'blowdry'];
const FINISHED_TYPES = ['detail', 'styling', 'reveal'];

const STYLE_RULES = {
  'Reveal-only': 'The hair is already finished; plan only finished-look shots. No before, consultation, sectioning, cutting, coloring, washing or blow-dry shots. Order: detail and styling, then angles, then one hero reveal last. The hero reveal is front-facing and shows the client\'s reaction.',
  Transformation: 's1 is a before shot of the client\'s starting hair. Then finished-look shots. Hero reveal last, front-facing, showing the client\'s reaction.',
  Process: 'At least 3 process shots in the order they happen. Then one hero reveal last, front-facing.',
  Tutorial: '3-5 step shots, one technique each, in order, named “Step N: …”. Hero reveal last.'
};
const SCRIPT_LINE_RULE = {
  'Reveal-only': '4-5 on-screen lines.',
  Transformation: '4-5 on-screen lines.',
  Process: '4-5 on-screen lines.',
  Tutorial: '5-6 on-screen lines: a hook, numbered steps (“1. …”), and the booking line.'
};

const MOODS = {
  Luxe: { shot_count: [4, 5], bars_per_shot: [2, 4], reveal_max_s: 8, default_bpm: 90, camera_moves: 'Slow, steady: slow push-in, gentle orbit, smooth pan', tip_style: 'Slow, steady, soft window light', voice: 'Elegant and understated',
    hold: '2-4 bars per shot', transitions: 'Dissolves of 0.5-0.8 s', zoom: 'Slow push-ins up to 1.1×', speed: 'Normal speed',
    fade: { type: 'dissolve', min: 0.5, max: 0.8, default: 0.6 }, zoom_cap: 1.1, speed_cap: 1, allow_zoom: true, allow_slowmo_fill: true },
  Fun: { shot_count: [5, 6], bars_per_shot: [1, 2], reveal_max_s: 6, default_bpm: 120, camera_moves: 'Dynamic: hair flip, spin, quick push-in', tip_style: 'Movement and energy, client in motion', voice: 'Playful',
    hold: '1-2 bars per shot', transitions: 'Mostly hard cuts. Occasional 0.2-0.3 s slide or zoom transitions.', zoom: 'Punch-ins on the beat', speed: 'Process clips up to 1.5×',
    fade: { type: 'cut', min: 0.2, max: 0.3, default: 0.27, occasional: ['slideup', 'slideleft', 'zoomin'] }, zoom_cap: 1.3, speed_cap: 1.5, allow_zoom: true, allow_slowmo_fill: true },
  Minimal: { shot_count: [4, 4], bars_per_shot: [2, 2], reveal_max_s: 6, default_bpm: 100, camera_moves: 'Locked-off, static framing', tip_style: 'Phone on a surface, nothing moves but the hair', voice: 'Terse',
    hold: '2 bars per shot', transitions: 'Hard cuts only', zoom: 'No zooms', speed: 'Normal speed',
    fade: { type: 'cut', min: 0, max: 0, default: 0 }, zoom_cap: 1, speed_cap: 1, allow_zoom: false, allow_slowmo_fill: true }
};

const LANGUAGES = ['English', 'Spanish', 'French', 'Vietnamese', 'Portuguese', 'German', 'Italian'];

const BOOKING_I18N = {
  English: DEFAULT_BOOKING_EN,
  Spanish: 'Reserva en el enlace de la bio',
  French: 'Réserve via le lien en bio',
  Vietnamese: 'Đặt lịch qua liên kết trong bio',
  Portuguese: 'Agende pelo link da bio',
  German: 'Buche über den Link in der Bio',
  Italian: 'Prenota dal link in bio'
};
const HAIR_SUFFIX = { English: 'Hair', Spanish: 'Pelo', French: 'Cheveux', Vietnamese: 'Toc', Portuguese: 'Cabelo', German: 'Haar', Italian: 'Capelli' };

const STOCK_EN = {
  'Side profile': { type: 'detail', framing: 'Side profile, head and shoulders, vertical', tips: 'Walk a slow half-circle to show the shape and line', target_s: 4 },
  'Back and length': { type: 'detail', framing: 'Back view, full length of hair, vertical', tips: 'Stylist runs fingers through once to show movement', target_s: 4 },
  'Movement and texture': { type: 'styling', framing: 'Hair in motion, vertical, mid-shot', tips: 'Ask the client to turn or shake the hair once', target_s: 4 },
  'Front reveal': { type: 'reveal', framing: 'Front, chest-up, vertical, slow push-in', tips: 'Client faces the window light and turns her head slowly', target_s: 5 }
};
const STOCK_NAMES_I18N = {
  English: { 'Side profile': 'Side profile', 'Back and length': 'Back and length', 'Movement and texture': 'Movement and texture', 'Front reveal': 'Front reveal' },
  Spanish: { 'Side profile': 'Perfil de lado', 'Back and length': 'Espalda y largo', 'Movement and texture': 'Movimiento y textura', 'Front reveal': 'Revelación de frente' },
  French: { 'Side profile': 'Profil', 'Back and length': 'Dos et longueur', 'Movement and texture': 'Mouvement et texture', 'Front reveal': 'Révélation de face' },
  Vietnamese: { 'Side profile': 'Góc nghiêng', 'Back and length': 'Phần lưng và độ dài', 'Movement and texture': 'Chuyển động và kết cấu', 'Front reveal': 'Khoảnh khắc lộ diện' },
  Portuguese: { 'Side profile': 'Perfil', 'Back and length': 'Costas e comprimento', 'Movement and texture': 'Movimento e textura', 'Front reveal': 'Revelação de frente' },
  German: { 'Side profile': 'Seitenprofil', 'Back and length': 'Rücken und Länge', 'Movement and texture': 'Bewegung und Textur', 'Front reveal': 'Enthüllung von vorn' },
  Italian: { 'Side profile': 'Profilo laterale', 'Back and length': 'Schiena e lunghezza', 'Movement and texture': 'Movimento e texture', 'Front reveal': 'Reveal frontale' }
};

function normStyle(s) { return STYLE_TYPES[s] ? s : 'Transformation'; }
function normMood(m) { return MOODS[m] ? m : 'Luxe'; }
function normLang(l) {
  const s = String(l || 'English').trim();
  const hit = LANGUAGES.find(x => x.toLowerCase() === s.toLowerCase());
  return hit || s || 'English';
}
function styleTypes(style) { return STYLE_TYPES[normStyle(style)].slice(); }
function fallbackType(style) { return styleTypes(style).find(t => t !== 'reveal') || 'detail'; }
function moodOf(mood) { return MOODS[normMood(mood)]; }
function moodDefaultBpm(mood) { return moodOf(mood).default_bpm; }
function revealMax(mood) { return moodOf(mood).reveal_max_s; }

function bar_s(bpm) { return Math.round((240 / Math.max(1, +bpm || 100)) * 10) / 10; }
function target_s_values(mood, bpm) {
  const bars = moodOf(mood).bars_per_shot, b = bar_s(bpm);
  const vals = [];
  for (let n = bars[0]; n <= bars[1]; n++) {
    const s = Math.max(2, Math.min(8, Math.round(n * b)));
    if (!vals.includes(s)) vals.push(s);
  }
  return vals.length ? vals : [2];
}
function example_target_s(vals) { return vals[Math.floor((vals.length - 1) / 2)] || 4; }
function defaultBooking(language) { return BOOKING_I18N[normLang(language)] || BOOKING_I18N.English; }
function bookingText(profile = {}) {
  const raw = String(profile.booking || '').trim();
  return raw || defaultBooking(profile.language);
}
function assertBooking(text) {
  const s = String(text == null ? '' : text);
  if (s.length > BOOKING_MAX) {
    const err = new Error(`Booking text must be ${BOOKING_MAX} characters or fewer (got ${s.length}).`);
    err.code = 'booking_too_long';
    throw err;
  }
  return s;
}
function hairSuffix(language) { return HAIR_SUFFIX[normLang(language)] || HAIR_SUFFIX.English; }

function stockFill(language) {
  const lang = normLang(language);
  const names = STOCK_NAMES_I18N[lang] || STOCK_NAMES_I18N.English;
  return ['Side profile', 'Back and length', 'Movement and texture', 'Front reveal'].map(en => {
    const base = STOCK_EN[en];
    return { name: names[en] || en, type: base.type, framing: base.framing, tips: base.tips, target_s: base.target_s, stock_key: en };
  });
}

// Translate stock names / default booking when the language is not in the table. Uses the LLM when given; otherwise English.
async function localizeViaLlm(language, llm) {
  const lang = normLang(language);
  if (STOCK_NAMES_I18N[lang] && BOOKING_I18N[lang]) {
    return { language: lang, stock: STOCK_NAMES_I18N[lang], booking: BOOKING_I18N[lang], source: 'table' };
  }
  if (typeof llm !== 'function') {
    return { language: lang, stock: STOCK_NAMES_I18N.English, booking: BOOKING_I18N.English, source: 'english_fallback' };
  }
  const keys = Object.keys(STOCK_EN);
  const raw = await llm({
    system: 'You translate short salon-video labels. Reply with JSON only.',
    text: `Translate these English strings into ${lang}. Keep each booking line under 40 characters. Return JSON: {"booking":"...","stock":{${keys.map(k => JSON.stringify(k) + ':"..."').join(',')}}}`
  });
  const j = typeof raw === 'string' ? JSON.parse(raw) : raw;
  const stock = { ...STOCK_NAMES_I18N.English, ...(j.stock || {}) };
  const booking = String(j.booking || defaultBooking('English')).slice(0, BOOKING_MAX);
  return { language: lang, stock, booking, source: 'llm' };
}


// Map listed brand services to suggested shots. Unknown or empty services add no extra prompt rule.
const SERVICE_ALIASES = {
  color: 'color', coloring: 'color', colour: 'color', colouring: 'color',
  balayage: 'balayage',
  highlights: 'highlights', highlight: 'highlights',
  cut: 'cut', haircut: 'cut', cuts: 'cut', haircuts: 'cut',
  blowout: 'blowout', 'blow-out': 'blowout', blowdry: 'blowout', 'blow-dry': 'blowout', 'blow dry': 'blowout',
  styling: 'styling', style: 'styling',
  extensions: 'extensions', extension: 'extensions'
};
const SERVICE_REVEAL_HOW = {
  color: 'Show the finished color in window light so the color reads.',
  balayage: 'Show the painted dimension in window light so the color reads.',
  highlights: 'Show the highlight dimension in window light so the color reads.',
  cut: 'Show the finished cut line and shape clearly, with natural movement.',
  blowout: 'Show the finished, moved-through shape.',
  styling: 'Show the finished style in motion.',
  extensions: 'Show the blended length in motion.'
};
const SERVICE_SHOTS = {
  color: [
    { type: 'color', name: 'Color application', framing: 'Hands applying color or laying foils, close enough to see the placement' },
    { type: 'color', name: 'Processing or rinse', framing: 'Color processing at the bowl or a rinse, mid-shot' },
    { type: 'detail', name: 'Color in the light', framing: 'Close detail of the finished color in soft window light so the tone and dimension read' },
    { type: 'reveal', name: 'Color reveal', framing: 'Front-facing reveal in window light so the finished color reads clearly' }
  ],
  balayage: [
    { type: 'color', name: 'Balayage painting', framing: 'Hand-painting or foil work on a section, close-up of the placement' },
    { type: 'detail', name: 'Balayage melt', framing: 'Close detail of the melt and dimension in window light so the color reads' },
    { type: 'reveal', name: 'Balayage reveal', framing: 'Front-facing reveal in window light so the painted dimension reads' }
  ],
  highlights: [
    { type: 'color', name: 'Highlight foils', framing: 'Foils or highlight placement, close enough to see the pattern' },
    { type: 'detail', name: 'Highlight dimension', framing: 'Close detail of the highlight dimension in window light so the color reads' },
    { type: 'reveal', name: 'Highlight reveal', framing: 'Front-facing reveal in window light so the highlights read clearly' }
  ],
  cut: [
    { type: 'sectioning', name: 'Sectioning', framing: 'Clean sections being combed and clipped, over-the-shoulder or overhead' },
    { type: 'cutting', name: 'Scissor detail', framing: 'Tight close-up of scissors cutting a section, hands and hair in frame' },
    { type: 'styling', name: 'Movement shake-out', framing: 'The finished cut shaken or flipped once so the line and movement show' },
    { type: 'reveal', name: 'Cut reveal', framing: 'Front-facing reveal that shows the finished cut line and shape' }
  ],
  blowout: [
    { type: 'blowdry', name: 'Blowout', framing: 'Dryer and brush shaping the hair, mid-shot from the side' },
    { type: 'styling', name: 'Finished blowout', framing: 'The set shape moving as the client turns, mid-shot' },
    { type: 'reveal', name: 'Blowout reveal', framing: 'Front-facing reveal of the finished, moved-through shape' }
  ],
  styling: [
    { type: 'styling', name: 'Styling pass', framing: 'Hands finishing the shape, mid-shot, hair in motion' },
    { type: 'detail', name: 'Finished texture', framing: 'Close detail of the finished texture and shape' },
    { type: 'reveal', name: 'Style reveal', framing: 'Front-facing reveal of the finished style in motion' }
  ],
  extensions: [
    { type: 'styling', name: 'Extension placement', framing: 'Close-up of extensions being placed or blended into the natural hair' },
    { type: 'detail', name: 'Blend and length', framing: 'The join and added length in a close side view' },
    { type: 'reveal', name: 'Extensions reveal', framing: 'Front-facing reveal of the blended length in motion' }
  ]
};

function parseServices(services) {
  return String(services || '').split(/\s*(?:,|\/|&|\band\b)\s*/i).map(s => s.trim()).filter(Boolean);
}
function normalizeServiceKey(name) {
  const k = String(name || '').toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!k) return null;
  if (SERVICE_ALIASES[k]) return SERVICE_ALIASES[k];
  for (const w of k.split(' ')) if (SERVICE_ALIASES[w]) return SERVICE_ALIASES[w];
  return null;
}
function knownServices(services) {
  const out = [], seen = new Set();
  for (const raw of parseServices(services)) {
    const key = normalizeServiceKey(raw);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push({ raw, key });
  }
  return out;
}
function suggestedShotsFor(key, style) {
  const allowed = new Set(styleTypes(style));
  return (SERVICE_SHOTS[key] || []).filter(s => allowed.has(s.type));
}
function formatServiceShots(entries, style) {
  return entries.map(({ raw, key }) => {
    const shots = suggestedShotsFor(key, style);
    const body = shots.length
      ? shots.map(s => `${s.name} (${s.type}): ${s.framing}`).join('; ')
      : 'shape one allowed shot around this service';
    return `- ${raw}: ${body}`;
  }).join('\n');
}
function revealHowFor(entries) {
  return entries.map(e => SERVICE_REVEAL_HOW[e.key]).filter(Boolean).join(' ');
}
function serviceRulesBlock({ services, style, allowed_types }) {
  const entries = knownServices(services);
  if (!entries.length) return { known: false, service_shots: '', service_rules_block: '', services_listed: '' };
  const service_shots = formatServiceShots(entries, style);
  const listed = entries.map(e => e.raw).join(', ');
  const block = [
    'SERVICE RULES',
    `- Build the non-reveal shots around the listed services: ${listed}.`,
    `- Include at least one shot for each of those services, up to the mood's shot count. Do not exceed the shot count. If there are more services than non-reveal slots, cover the first-listed services first.`,
    `- Show the listed services off in the hero reveal. ${revealHowFor(entries)}`,
    `- Use only allowed types (${allowed_types}). If the style is Reveal-only, keep every non-reveal shot as a finished-look type and let the service shape the framing; do not add process shots.`,
    '- Suggested shots for this style:',
    service_shots
  ].join('\n');
  return { known: true, service_shots, service_rules_block: '\n' + block + '\n', services_listed: listed, entries };
}

function musicLine({ track, bpm, mood }) {
  if (!track || track === 'none') {
    const d = moodDefaultBpm(mood);
    return `No music. Pace on a ${d} bpm grid (1 bar ≈ ${bar_s(d)} s).`;
  }
  return `Music: ${track}, ${bpm} bpm (1 bar ≈ ${bar_s(bpm)} s).`;
}

function shotPromptVars({ profile: p = {}, style, mood, music, bpm }) {
  style = normStyle(style); mood = normMood(mood);
  const m = moodOf(mood);
  const trackBpm = (!music || music === 'none') ? m.default_bpm : (+bpm || m.default_bpm);
  const targets = target_s_values(mood, trackBpm);
  const types = styleTypes(style);
  const booking = bookingText(p);
  const allowed_types = types.map(t => JSON.stringify(t)).join(', ');
  const svc = serviceRulesBlock({ services: p.services, style, allowed_types });
  return {
    salon_name: p.salon || '-', stylist_name: p.stylist || '-', services: p.services || '-', city: p.city || '-',
    language: p.language || 'English', brand_notes: p.brandNotes || '-', style, mood,
    music_line: musicLine({ track: music, bpm: trackBpm, mood }),
    style_rules: STYLE_RULES[style], script_line_rule: SCRIPT_LINE_RULE[style],
    shot_count: m.shot_count[0] === m.shot_count[1] ? String(m.shot_count[0]) : `${m.shot_count[0]}-${m.shot_count[1]}`,
    bars_per_shot: m.bars_per_shot[0] === m.bars_per_shot[1] ? String(m.bars_per_shot[0]) : `${m.bars_per_shot[0]}-${m.bars_per_shot[1]}`,
    target_s_values: targets.join(', '), reveal_max_s: m.reveal_max_s,
    camera_moves: m.camera_moves, tip_style: m.tip_style, voice: m.voice,
    example_type: types.find(t => t !== 'reveal'), example_target_s: example_target_s(targets),
    allowed_types, booking_text: booking,
    bar_s: bar_s(trackBpm), bpm: trackBpm, mood_default_bpm: m.default_bpm,
    service_shots: svc.service_shots, service_rules_block: svc.service_rules_block, services_listed: svc.services_listed
  };
}

function fillShotTemplate(tpl, vars) {
  return tpl.replace(/\{\{(\w+)\}\}/g, (m, k) => (k in vars ? String(vars[k]) : m));
}

function trimLongestNonReveal(shots, cap = 30, minS = 2) {
  const out = shots.map(s => ({ ...s }));
  let tot = out.reduce((a, s) => a + s.target_s, 0);
  while (tot > cap + 1e-6) {
    const idx = out.reduce((best, s, i) => {
      if (s.type === 'reveal') return best;
      if (s.target_s <= minS) return best;
      if (best < 0 || s.target_s > out[best].target_s) return i;
      return best;
    }, -1);
    if (idx < 0) break;
    const cut = Math.min(out[idx].target_s - minS, Math.round((tot - cap) * 10) / 10 || 0.1);
    if (cut <= 0) break;
    out[idx].target_s = Math.round((out[idx].target_s - cut) * 10) / 10;
    tot = out.reduce((a, s) => a + s.target_s, 0);
  }
  return out;
}

function shotCountFor(mood, style) {
  const [lo, hi] = moodOf(mood).shot_count;
  // Tutorial with Minimal's 4 shots: exactly 3 steps plus the reveal.
  if (style === 'Tutorial' && lo === hi) return hi;
  return { lo, hi };
}

function applyMoodEdit(segs, { mood, style, shots, hasDrop }) {
  const m = moodOf(mood);
  const typeOf = id => (shots || []).find(x => x.id === id)?.type;
  const funOccasional = new Set(m.fade.occasional || []);
  segs.forEach((s, i) => {
    if (!i) { s.transition_in = { type: 'cut', duration: s.transition_in?.duration || 0 }; return; }
    let typ = s.transition_in?.type || 'cut';
    let dur = +s.transition_in?.duration || m.fade.default;
    if (mood === 'Minimal') { typ = 'cut'; dur = 0; }
    else if (mood === 'Luxe') {
      typ = typ === 'cut' ? 'dissolve' : (typ === 'fade' ? 'dissolve' : typ);
      if (!['dissolve', 'fade'].includes(typ)) typ = 'dissolve';
      dur = Math.max(m.fade.min, Math.min(m.fade.max, dur || m.fade.default));
    } else if (mood === 'Fun') {
      if (funOccasional.has(typ)) dur = Math.max(m.fade.min, Math.min(m.fade.max, dur || m.fade.default));
      else { typ = 'cut'; dur = 0; }
    }
    s.transition_in = { type: typ, duration: dur };
    if (!m.allow_zoom) s.zoom = { type: 'none', at_s: 0, scale: 1 };
    else if (s.zoom && s.zoom.scale > m.zoom_cap) s.zoom = { ...s.zoom, scale: m.zoom_cap };
    if (mood === 'Luxe' && s.zoom && s.zoom.type === 'punch_in') s.zoom.type = 'push_in';
    const isReveal = typeOf(s.shot_id) === 'reveal' || i === segs.length - 1;
    const isProcess = PROCESS_CHECK_TYPES.includes(typeOf(s.shot_id));
    const cap = (mood === 'Fun' && isProcess && !isReveal) ? m.speed_cap : 1;
    if (s.speed > cap) s.speed = cap;
    if (s.ramp_to && s.ramp_to > cap) s.ramp_to = cap;
    if (isReveal) { s.speed = Math.max(1, s.speed); if (s.ramp_to) s.ramp_to = Math.max(1, s.ramp_to); }
  });
  // Transformation: with a drop, the reveal is a hard cut. With no drop, wipe the reveal (never Minimal).
  if (style === 'Transformation' && segs.length > 1) {
    const last = segs[segs.length - 1];
    if (hasDrop) last.transition_in = { type: 'cut', duration: 0 };
    else if (mood !== 'Minimal') last.transition_in = { type: 'wipeleft', duration: 0.5 };
  }
  return segs;
}

function checkMinimums(shots, clips, qc, style) {
  style = normStyle(style);
  const qcBy = Object.fromEntries((qc?.clips || []).map(c => [c.shot_id, c]));
  const hardFail = c => !c || (c.metrics?.brightness ?? 255) < 40 || (c.metrics?.duration ?? 9) < 1;
  const usable = id => clips[id] && !hardFail(qcBy[id]);
  const typeOf = s => s.type;
  const notes = [];
  const revealShot = (shots || []).find(s => s.type === 'reveal');
  if (!revealShot || !usable(revealShot.id) || qc?.has_haircut === false) {
    notes.push({ slot: revealShot?.name || 'Reveal', issue: revealShot ? `${revealShot.name} needs a reshoot` : 'A usable reveal shot is required.' });
  }
  const usableIds = Object.keys(clips || {}).filter(usable);
  if (usableIds.length < 2) notes.push({ slot: 'clips', issue: 'At least 2 usable clips are required.' });
  if (style === 'Transformation') {
    const before = (shots || []).find(s => s.type === 'before');
    if (!before || !usable(before.id)) notes.push({ slot: before?.name || 'Before shot', issue: 'Before shot is missing' });
  }
  if (style === 'Process') {
    const n = (shots || []).filter(s => PROCESS_CHECK_TYPES.includes(typeOf(s)) && usable(s.id)).length;
    if (n < 3) notes.push({ slot: 'process', issue: 'At least 3 usable process clips (sectioning, cutting, color, washing, blowdry) and the reveal are required.' });
  }
  if (style === 'Tutorial') {
    const steps = (shots || []).filter(s => s.type !== 'reveal');
    for (const s of steps) {
      if (!usable(s.id)) notes.push({ slot: s.name, issue: `${s.name} needs a reshoot` });
    }
  }
  return notes;
}

function serviceTags(services, city, language) {
  const parts = String(services || '').split(/[,/&]+/).map(s => s.trim()).filter(Boolean);
  const tags = [];
  const cityClean = String(city || '').trim().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^\p{L}\p{N}]/gu, '');
  for (const p of parts) {
    const slug = p.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^\p{L}\p{N}]/gu, '');
    if (slug) tags.push('#' + slug);
    if (cityClean && slug) tags.push('#' + cityClean + slug);
  }
  return [...new Set(tags)];
}

function countEmoji(s) {
  const EMOJI = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{1F1E6}-\u{1F1FF}\uFE0F\u200D\u20E3]/gu;
  return (String(s || '').match(EMOJI) || []).length;
}
function capEmoji(s, max) {
  const EMOJI = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{1F1E6}-\u{1F1FF}\uFE0F\u200D\u20E3]/gu;
  let n = 0;
  return String(s || '').replace(EMOJI, ch => (++n <= max ? ch : ''));
}

function normalizeHandle(h) {
  h = String(h || '').trim();
  if (!h) return '';
  return h.startsWith('@') ? h : '@' + h.replace(/^@+/, '');
}

module.exports = {
  BOOKING_MAX, DEFAULT_BOOKING_EN, STYLE_TYPES, PROCESS_CHECK_TYPES, FINISHED_TYPES, STYLE_RULES, SCRIPT_LINE_RULE, MOODS, LANGUAGES,
  BOOKING_I18N, HAIR_SUFFIX, STOCK_EN, STOCK_NAMES_I18N,
  normStyle, normMood, normLang, styleTypes, fallbackType, moodOf, moodDefaultBpm, revealMax,
  bar_s, target_s_values, example_target_s, defaultBooking, bookingText, assertBooking, hairSuffix,
  stockFill, localizeViaLlm, musicLine, shotPromptVars, fillShotTemplate, trimLongestNonReveal, shotCountFor,
  SERVICE_ALIASES, SERVICE_SHOTS, parseServices, normalizeServiceKey, knownServices, suggestedShotsFor, serviceRulesBlock,
  applyMoodEdit, checkMinimums, serviceTags, countEmoji, capEmoji, normalizeHandle
};

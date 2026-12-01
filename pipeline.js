// SalonReel AI pipeline helpers: prompts, mocks, validation, captions
const fs = require('fs'), path = require('path');
const SCRIPT_PROMPT_FILE = path.join(__dirname, 'prompts', 'script_prompt.txt');
const SPEC = require('./hair_reveal_spec');
const PRE = require('./render_presets');
const scriptPrompt = () => fs.readFileSync(SCRIPT_PROMPT_FILE, 'utf8').trim();
const MIN_CONF = 0.4;
const EMOJI = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{1F1E6}-\u{1F1FF}\uFE0F\u200D\u20E3]/gu;
const noEmoji = s => String(s || '').replace(EMOJI, '').replace(/\s{2,}/g, ' ').trim();
const r1 = n => Math.round(n * 10) / 10;

// ---- vision ----
const visionSystem = 'You are an expert hairstylist and colorist analysing salon result videos. Reply with JSON only.';
function visionPrompt(stamps, duration) {
  return `These are ${stamps.length} keyframes from a ${duration.toFixed(1)}s salon video, in order. Frame timestamps (seconds): ${stamps.map((t, i) => `#${i + 1}=${t.toFixed(1)}s`).join(', ')}.
Return JSON:
{"has_haircut":boolean (true only if a finished haircut/hairstyle is clearly visible),
 "confidence":0-1,
 "cut":string,"color":string,"length":"Short|Chin|Shoulder|Mid|Long","technique":string,
 "tags":[4-6 short technique tags],"standout":[2-4 standout details],
 "clip_breakdown":[{"start_s":number,"end_s":number,"what_is_visible":string}] covering 0 to ${duration.toFixed(1)} in order, segments based on the frame timestamps (merge frames that show the same thing)}
If no haircut is visible set has_haircut false and leave cut/color/etc empty.`;
}
function cleanLook(look, duration) {
  const l = { ...look };
  l.has_haircut = l.has_haircut !== false && !!l.cut;
  l.confidence = Math.max(0, Math.min(1, +l.confidence || 0));
  if (l.confidence < MIN_CONF) l.has_haircut = false;
  ['tags', 'standout'].forEach(k => l[k] = Array.isArray(l[k]) ? l[k].map(String).slice(0, 8) : []);
  l.clip_breakdown = cleanSegments(l.clip_breakdown, duration, 'what_is_visible');
  return l;
}

// ---- copy ----
const copySystem = 'You write Instagram Reels copy for hair salons. Reply with JSON only.';
function cityTag(c, language) {
  c = String(c || '').trim(); if (!c) return 'none provided';
  const suffix = SPEC.hairSuffix(language);
  return c.startsWith('#') ? c : '#' + c.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^\p{L}\p{N}]/gu, '') + suffix;
}
function copyPrompt({ look, tone, profile, duration, style }) {
  const p = profile || {}, d = duration.toFixed(1), none = v => String(v || '').trim() || 'none provided';
  const vars = {
    salon_name: none(p.salon), tone: String(tone || 'luxe').toLowerCase(), brand_notes: none(p.brandNotes),
    stylist_name: none(p.stylist), stylist_handle: SPEC.normalizeHandle(p.stylist_handle || p.handle),
    services: none(p.services), style: style || p.style || 'Transformation',
    booking_cta: SPEC.bookingText(p),
    city_tag: cityTag(p.city, p.language), language: String(p.language || '').trim() || 'English',
    clip_breakdown: JSON.stringify((look.clip_breakdown || []).map(({ clip, start_s, end_s, what_is_visible, speed, playback }) => ({ ...(clip ? { clip } : {}), start_s, end_s, ...(speed ? { speed, playback } : {}), what_is_visible }))),
  };
  const filled = scriptPrompt().replace(/\{(\w+)\}/g, (m, k) => k in vars ? vars[k] : m);
  return `${filled}

ADDITIONAL RULES
- Clip duration: ${d}s. Every script line's start_s and end_s must be within 0..${d}, in order, non-overlapping, each at least 1.0s long.
- Script lines: no emoji. Instagram caption emoji: Fun may use up to 3; Luxe and Minimal use none.
- If the clip breakdown shows no finished haircut, return exactly {"error":"no_haircut"}.${(look.clip_breakdown || []).some(c => c.clip) ? `
- The clip breakdown is the final edit, one entry per clip in on-screen order. Give every script line a "clip" number (the clip it appears over) and describe only what that clip shows; the server times each line to its clip. Use clips in order; the CTA line goes on the last clip.` : ''}
- Each clip's "speed"/"playback" is how it really plays in the edit. Never claim a speed it doesn't have: no "slow"/"slow-mo" over a sped-up clip (above 1x), no "fast"/"quick" over a slow-motion clip (below 1x), and no "slow-mo" over a normal-speed clip.
- Make each line specific and punchy: name a visible detail (the cut, the color, the line, the texture, the movement). No generic filler such as "Posed in the salon", "Looking good", "The final look". No trailing period.`;
}
function cleanSegments(segs, duration, key) {
  if (!Array.isArray(segs)) return [];
  const out = []; let prev = 0;
  segs.map(s => ({ ...s, start_s: +s.start_s, end_s: +s.end_s })).filter(s => isFinite(s.start_s) && isFinite(s.end_s))
    .sort((a, b) => a.start_s - b.start_s).forEach(s => {
      const st = r1(Math.max(prev, Math.min(duration, s.start_s))), en = r1(Math.min(duration, s.end_s));
      if (en - st >= 0.5 && String(s[key] || '').trim()) { out.push({ ...s, start_s: st, end_s: en, [key]: String(s[key]).trim() }); prev = en; }
    });
  return out;
}
function cleanCopy(c, duration, opts = {}) {
  if (c && c.error) return { error: String(c.error) };
  const mood = String(opts.mood || opts.tone || 'luxe').toLowerCase();
  const profile = opts.profile || {};
  const script = cleanSegments((c.script || []).map(l => typeof l === 'string' ? { text: l } : l).map(l => ({ ...l, text: noEmoji(l.text) })), duration, 'text');
  const extra = SPEC.serviceTags(profile.services, profile.city, profile.language);
  let hashtags = [...new Set((Array.isArray(c.hashtags) ? c.hashtags : String(c.hashtags || '').split(/\s+/))
    .map(h => '#' + String(h).replace(/^#+/, '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^\p{L}\p{N}_]/gu, '')).filter(h => h.length > 1).concat(extra))];
  if (hashtags.length > 15) hashtags = hashtags.slice(0, 15);
  let caption = String(c.caption || '').slice(0, 2000);
  if (mood === 'fun') caption = SPEC.capEmoji(caption, 3);
  else caption = noEmoji(caption);
  const handle = SPEC.normalizeHandle(profile.stylist_handle || profile.handle);
  const book = SPEC.bookingText(profile);
  if (handle && caption && !caption.includes(handle)) {
    if (book && caption.includes(book)) caption = caption.replace(book, handle + '\n' + book);
    else caption = caption.trim() + '\n' + handle + (book ? '\n' + book : '');
  }
  return { script, caption, hashtags };
}
function autoTime(texts, duration) {
  const n = texts.length || 1, per = duration / n;
  return texts.map((t, i) => ({ start_s: r1(i * per), end_s: r1(Math.min(duration, (i + 1) * per)), text: t }));
}

// ---- mocks ----
const LOOKS = [
  { cut: 'Textured Shag', color: 'Copper Balayage', length: 'Shoulder', technique: 'Razor layering + hand-painted balayage', tags: ['Curtain bangs', 'Razor layering', 'Hand-painted balayage', 'Gloss toner'], standout: ['Soft face-framing movement', 'Warm copper dimension'] },
  { cut: 'Long Butterfly Layers', color: 'Honey Blonde Highlights', length: 'Long', technique: 'Face-framing layers + foilyage', tags: ['Face-framing layers', 'Foilyage', 'Blowout', 'Root smudge'], standout: ['Bouncy volume', 'Seamless root melt'] },
];
function mockLook(duration) {
  const l = LOOKS[Math.random() * LOOKS.length | 0], d = duration, a = r1(d / 3), b = r1(2 * d / 3);
  return { ...l, has_haircut: true, confidence: 0.9, clip_breakdown: [
    { start_s: 0, end_s: a, what_is_visible: 'Front view, face-framing pieces' },
    { start_s: a, end_s: b, what_is_visible: 'Turn to the side showing layers and color' },
    { start_s: b, end_s: r1(d), what_is_visible: 'Back view, full length and finish' }] };
}
function mockCopy(look, tone, p, duration) {
  if (!look || look.has_haircut === false) return { error: 'no_haircut' };
  const salon = p.salon || 'our salon', { cut, color } = look, t = look.tags?.length ? look.tags : ['precision cutting'];
  const by = p.stylist ? ` by ${p.stylist}` : '', book = p.booking || 'Book via link in bio', city = p.city ? ` in ${p.city}` : '';
  const T = {
    luxe: { s: [`A ${cut.toLowerCase()}${by}`, `${color}, hand-finished`, `Crafted with ${t[0].toLowerCase()}`, book],
      caption: `Quiet luxury, in motion. This ${cut.toLowerCase()} with ${color.toLowerCase()}${by} was shaped with ${t[0].toLowerCase()}. ${p.brandNotes ? p.brandNotes + ' ' : ''}\n\n${salon}${city}. ${book}.` },
    fun: { s: ['POV: your hair just got a glow-up', `${cut} energy`, `${color}, obsessed`, book],
      caption: `Okay but LOOK at this ${cut.toLowerCase()} ✨ ${color} + ${t[0].toLowerCase()}${by}. Who's next?\n\n${salon}${city} — ${book}` },
    minimal: { s: [cut, color, t.slice(0, 2).join(' · '), salon], caption: `${cut}. ${color}.${by ? '\nStylist: ' + p.stylist + '.' : ''}\n${t.join(' / ')}.\n\n${salon}${city}. ${book}.` },
  }[tone] || {};
  return { script: autoTime(T.s, duration), caption: T.caption, hashtags: [salon, cut, color, p.city || 'SalonLife', 'HairTransformation', 'HairReels'] };
}

// ---- ASS captions with explicit timings ----
// Screen zones (1080x1920), kept inside the Instagram Reels safe area (top ~14% and bottom ~35% are covered by app UI,
// right ~120px by the action buttons). Captions sit in the lower band when captionsOn is true. The salon name and booking
// line are never burned in.
const BRAND_ZONE = { topY: 285, size: 46 };            // kept for layout math; not rendered
const CAPTION_ZONE = { bottomY: 1230, size: 66, marginL: 90, marginR: 160 }; // caption box bottom edge at y=1230
const assEsc = s => noEmoji(s).replace(/[{}\\]/g, '').replace(/\n/g, ' ');
const ts = s => { const h = s / 3600 | 0, m = (s % 3600) / 60 | 0, sec = (s % 60).toFixed(2).padStart(5, '0'); return `${h}:${String(m).padStart(2, '0')}:${sec}`; };
function buildAss({ lines, salon, duration, tone, captionsOn = false, language, burnBrand = false, classic = false } = {}) {
  const ZB = BRAND_ZONE, ZC = CAPTION_ZONE;
  let capStyle, brandStyle;
  if (classic) {
    const font = tone === 'luxe' ? 'DejaVu Serif' : 'DejaVu Sans';
    capStyle = `Style: Cap,${font},${ZC.size},&H00FFFFFF,&H00FFFFFF,&H50000000,&H50000000,1,${tone === 'luxe' ? 1 : 0},0,0,100,100,0,0,3,14,0,2,${ZC.marginL},${ZC.marginR},${1920 - ZC.bottomY},1`;
    brandStyle = `Style: Brand,DejaVu Sans,${ZB.size},&H00FFFFFF,&H00FFFFFF,&H00000000,&H78000000,1,0,0,0,100,100,4,0,1,3,3,8,90,90,${ZB.topY},1`;
  } else {
    const pre = PRE.preset(tone);
    const found = PRE.findFont(tone, language);
    const font = found.family;
    const primary = PRE.assColor(pre.color);
    const back = pre.background ? PRE.assColor(pre.background, '00') : '&H50000000';
    const outline = pre.background ? PRE.assColor(pre.background, '00') : '&H50000000';
    const borderStyle = pre.background ? 3 : 1;
    const outlineW = pre.background ? 10 : (pre.shadow ? 3 : 2);
    const shadow = pre.shadow ? 3 : 0;
    const italic = pre.italic ? 1 : 0;
    capStyle = `Style: Cap,${font},${ZC.size},${primary},${primary},${outline},${back},1,${italic},0,0,100,100,0,0,${borderStyle},${outlineW},${shadow},2,${ZC.marginL},${ZC.marginR},${1920 - ZC.bottomY},1`;
    brandStyle = `Style: Brand,DejaVu Sans,${ZB.size},&H00FFFFFF,&H00FFFFFF,&H00000000,&H78000000,1,0,0,0,100,100,4,0,1,3,3,8,90,90,${ZB.topY},1`;
  }
  let out = `[Script Info]\nScriptType: v4.00+\nPlayResX: 1080\nPlayResY: 1920\nWrapStyle: 0\n\n[V4+ Styles]\nFormat: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
${capStyle}
${brandStyle}\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n`;
  // Hair Reveal never burns in the salon name or booking line. Twin may pass burnBrand to keep its existing wrapper.
  if (burnBrand && salon) out += `Dialogue: 0,${ts(0)},${ts(duration)},Brand,,0,0,0,,${assEsc(salon)}\n`;
  if (captionsOn) {
    const pre = classic ? { animation: 'fade' } : PRE.preset(tone);
    const fade = pre.animation === 'fade' ? '{\\fad(400,400)}' : (pre.animation === 'pop' ? '{\\fad(80,80)}' : (classic ? '{\\fad(250,250)}' : ''));
    const fadeTag = classic ? '{\\fad(250,250)}' : fade;
    for (const l of lines || []) {
      const text = assEsc(l.text);
      if (!text) continue;
      out += `Dialogue: 1,${ts(l.start_s)},${ts(l.end_s)},Cap,,0,0,0,,${fadeTag}${text}\n`;
    }
  }
  return out;
}
// Vision context for caption writing: keyframes from the final edit, in on-screen order.
function visionCaptionAddendum(frameMap) {
  let n = 0;
  const lines = frameMap.map(c => `- clip ${c.clip} (on screen ${c.start_s.toFixed(1)}-${c.end_s.toFixed(1)}s): image${c.frames.length > 1 ? 's' : ''} ${c.frames.map(() => '#' + (++n)).join(', ')}`);
  return `

FINAL EDIT KEYFRAMES
The attached images are keyframes from the FINAL edit, in on-screen order, taken from the part of each clip that is actually used:
${lines.join('\n')}
- Write each script line for the clip it appears over, based on what those images show (the cut, the color, the shape, the movement, the expression). Use the "clip" field; the line's start_s/end_s must fall inside that clip's on-screen window.
- Be specific and punchy, like a stylist talking: "Soft balayage, lit from within" beats "Posed in the salon." Never just describe the camera or the pose.
- If the images and the clip breakdown disagree, trust the images.`;
}
module.exports = { visionCaptionAddendum, BRAND_ZONE, CAPTION_ZONE, visionSystem, visionPrompt, cleanLook, copySystem, copyPrompt, cleanCopy, cleanSegments, autoTime, mockLook, mockCopy, buildAss, noEmoji, cityTag };

'use strict';
// One shared Hair Reveal render preset per mood, used by ffmpeg (buildAss + vf) and Shotstack.
// Captions are opt-in; salon name and booking text are never burned in.
const fs = require('fs'), path = require('path');

const IVORY = '#FFFFF0';
const CORAL = '#FF6F61';
const WHITE = '#FFFFFF';

// Shotstack built-in fallbacks when a custom font is not hosted.
const SHOTSTACK_FONT_FALLBACK = {
  'Playfair Display': 'Times New Roman',
  'Poppins': 'Montserrat',
  'Inter': 'Clear Sans',
  'Noto Sans': 'Clear Sans'
};

const PRESETS = {
  luxe: {
    font: 'Playfair Display', font_weight: '600', italic: true,
    color: IVORY, background: null, shadow: true,
    animation: 'fade', anim_ms: 400,
    grade: { ffmpeg: 'eq=contrast=1.06:saturation=1.08:gamma=1.02:gamma_r=1.04:gamma_g=1.02:brightness=0.02', shotstack: 'muted', label: 'Warm and soft, gentle contrast' },
    ffmpeg_font: ['PlayfairDisplay-SemiBold.ttf', 'PlayfairDisplay-Regular.ttf', 'DejaVuSerif.ttf', 'DejaVu Serif']
  },
  fun: {
    font: 'Poppins', font_weight: '700', italic: false,
    color: WHITE, background: CORAL, shadow: false,
    animation: 'pop', anim_ms: 160,
    grade: { ffmpeg: 'eq=contrast=1.16:saturation=1.25:gamma=1.0:brightness=0.03', shotstack: 'boost', label: 'Bright and punchy, more saturation and contrast' },
    ffmpeg_font: ['Poppins-Bold.ttf', 'DejaVuSans-Bold.ttf', 'DejaVu Sans']
  },
  minimal: {
    font: 'Inter', font_weight: '500', italic: false,
    color: WHITE, background: null, shadow: false,
    animation: 'cut', anim_ms: 0,
    grade: { ffmpeg: 'eq=contrast=1.04:saturation=1.0:gamma=1.05:brightness=0.04', shotstack: 'lighten', label: 'Clean and neutral, slightly lifted shadows' },
    ffmpeg_font: ['Inter-Regular.ttf', 'DejaVuSans.ttf', 'DejaVu Sans']
  }
};

const FONT_DIRS = [
  path.join(__dirname, 'assets', 'fonts'),
  '/usr/share/fonts/truetype/dejavu',
  '/usr/share/fonts/truetype',
  '/usr/share/fonts'
];

function preset(mood) {
  const k = String(mood || 'luxe').toLowerCase();
  return PRESETS[k] || PRESETS.luxe;
}

function findFont(mood, language) {
  const p = preset(mood);
  const script = scriptOf(language);
  const names = script !== 'latin' ? ['NotoSans-Regular.ttf', 'NotoSansCJKsc-Regular.otf', 'DejaVuSans.ttf', 'DejaVu Sans'] : p.ffmpeg_font;
  for (const name of names) {
    if (name.includes('/') && fs.existsSync(name)) return { file: name, family: path.basename(name, path.extname(name)), fallback: false };
    for (const dir of FONT_DIRS) {
      const f = path.join(dir, name);
      if (fs.existsSync(f)) return { file: f, family: familyName(name, p.font), fontsdir: dir, fallback: !name.toLowerCase().includes(p.font.split(' ')[0].toLowerCase()) };
      // DejaVu family names
      if (!name.includes('.')) continue;
    }
  }
  return { file: null, family: script !== 'latin' ? 'DejaVu Sans' : (p.ffmpeg_font.slice(-1)[0] || 'DejaVu Sans'), fontsdir: '/usr/share/fonts/truetype/dejavu', fallback: true };
}

function familyName(file, preferred) {
  const b = path.basename(file, path.extname(file)).replace(/-(Regular|Bold|SemiBold|Medium)$/i, '');
  if (/playfair/i.test(b)) return 'Playfair Display';
  if (/poppins/i.test(b)) return 'Poppins';
  if (/inter/i.test(b)) return 'Inter';
  if (/DejaVuSerif/i.test(b)) return 'DejaVu Serif';
  if (/DejaVuSans/i.test(b)) return 'DejaVu Sans';
  if (/Noto/i.test(b)) return 'Noto Sans';
  return preferred;
}

function scriptOf(language) {
  const l = String(language || 'English').toLowerCase();
  if (/chinese|japanese|korean|zh|ja|ko|arabic|hebrew|thai|hindi|ru/.test(l)) return 'other';
  // Vietnamese is Latin (with diacritics); DejaVu covers it.
  return 'latin';
}

function shotstackFont(mood, language, { fontUrl } = {}) {
  const p = preset(mood);
  const script = scriptOf(language);
  const preferred = script !== 'latin' ? 'Noto Sans' : p.font;
  if (fontUrl) return { family: preferred, src: fontUrl, fallback: SHOTSTACK_FONT_FALLBACK[preferred] || 'Clear Sans' };
  return { family: SHOTSTACK_FONT_FALLBACK[preferred] || preferred, fallback: 'Clear Sans' };
}

function assColor(hex, alphaHex = '00') {
  const h = String(hex || WHITE).replace('#', '');
  const rr = h.slice(0, 2), gg = h.slice(2, 4), bb = h.slice(4, 6);
  return `&H${alphaHex}${bb}${gg}${rr}`.toUpperCase();
}

function gradeFilter(mood) { return preset(mood).grade; }

module.exports = {
  IVORY, CORAL, WHITE, PRESETS, SHOTSTACK_FONT_FALLBACK,
  preset, findFont, shotstackFont, assColor, gradeFilter, scriptOf
};

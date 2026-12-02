'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const crypto = require('crypto');
const S = require('../studio');
const SPEC = require('../hair_reveal_spec');

const hash = s => crypto.createHash('sha256').update(s).digest('hex');
const base = { salon: 'Olya Atelier', stylist: 'Olya', city: 'New York', booking: 'Book via link in bio', language: 'English', brandNotes: 'Warm, confident finished looks.' };

// Frozen hashes of the pre-change shot prompt (empty or unknown services). Updating these means the
// no-service prompt drifted; only change them if a prompt edit is required for that case.
const PROMPT_CHECKSUMS = {
  empty_reveal_luxe: '2411227500ef9eabf4304af3d6bcf41321198b91f67d5143b22cb6ea5ed5fdd7',
  missing_reveal_luxe: '2411227500ef9eabf4304af3d6bcf41321198b91f67d5143b22cb6ea5ed5fdd7',
  keratin_reveal_luxe: '848695311058bb7fe51f3b048035ee78d21d15d1783e295f7bae84f1b7c57d8c',
  empty_process_fun: 'f806ed7fbd8e4beeb5f8fd9cf5769f1182cc9d86bac01caea185dfdeaef9ddec'
};

test('parseServices splits on comma, slash, ampersand, and "and"', () => {
  assert.deepEqual(SPEC.parseServices('Coloring and cut'), ['Coloring', 'cut']);
  assert.deepEqual(SPEC.parseServices('Balayage, highlights / cut & styling'), ['Balayage', 'highlights', 'cut', 'styling']);
  assert.deepEqual(SPEC.parseServices('  color AND  haircut '), ['color', 'haircut']);
  assert.deepEqual(SPEC.parseServices(''), []);
  assert.deepEqual(SPEC.parseServices(null), []);
});

test('normalizeServiceKey maps aliases and first matching word; unknown is null', () => {
  assert.equal(SPEC.normalizeServiceKey('Coloring'), 'color');
  assert.equal(SPEC.normalizeServiceKey('colouring'), 'color');
  assert.equal(SPEC.normalizeServiceKey('haircut'), 'cut');
  assert.equal(SPEC.normalizeServiceKey('blow-dry'), 'blowout');
  assert.equal(SPEC.normalizeServiceKey('Keratin treatment'), null);
  assert.equal(SPEC.normalizeServiceKey(''), null);
});

test('known services feed {{service_shots}} and a SERVICE RULES block', () => {
  const vars = SPEC.shotPromptVars({ profile: { ...base, services: 'Coloring and cut' }, style: 'Reveal-only', mood: 'Luxe', music: 'none' });
  assert.match(vars.service_shots, /Coloring:/);
  assert.match(vars.service_shots, /cut:/);
  assert.match(vars.service_rules_block, /SERVICE RULES/);
  assert.match(vars.service_rules_block, /window light so the color reads/i);
  assert.match(vars.service_rules_block, /cut line and shape/i);
  const prompt = S.shotPrompt({ profile: { ...base, services: 'Coloring and cut' }, style: 'Reveal-only', mood: 'Luxe', music: 'none' });
  assert.match(prompt, /SERVICE RULES/);
  assert.ok(prompt.includes(vars.service_shots));
  assert.match(prompt, /at least one shot for each/);
});

test('Reveal-only suggestions stay inside allowed_types; Process keeps color and scissor shots', () => {
  const allowed = new Set(SPEC.styleTypes('Reveal-only'));
  for (const s of SPEC.suggestedShotsFor('color', 'Reveal-only').concat(SPEC.suggestedShotsFor('cut', 'Reveal-only'))) {
    assert.ok(allowed.has(s.type), s.type + ' is not allowed in Reveal-only');
  }
  const revealShots = SPEC.serviceRulesBlock({ services: 'Coloring and cut', style: 'Reveal-only', allowed_types: 'x' }).service_shots;
  assert.doesNotMatch(revealShots, /\(color\)|\(cutting\)|\(sectioning\)|\(blowdry\)/);
  assert.match(revealShots, /Color in the light \(detail\)/);
  assert.match(revealShots, /Movement shake-out \(styling\)/);

  const processShots = SPEC.serviceRulesBlock({ services: 'Coloring and cut', style: 'Process', allowed_types: 'x' }).service_shots;
  assert.match(processShots, /Color application \(color\)/);
  assert.match(processShots, /foils/i);
  assert.match(processShots, /Processing or rinse/);
  assert.match(processShots, /Sectioning \(sectioning\)/);
  assert.match(processShots, /Scissor detail \(cutting\)/);
});

test('balayage, highlights, blowout, styling, and extensions have lookups filtered by style', () => {
  for (const key of ['balayage', 'highlights', 'blowout', 'styling', 'extensions']) {
    assert.ok(SPEC.SERVICE_SHOTS[key].length >= 2, key);
    const ro = SPEC.suggestedShotsFor(key, 'Reveal-only');
    assert.ok(ro.length >= 1, key + ' needs a Reveal-only suggestion');
    assert.ok(ro.every(s => ['detail', 'styling', 'reveal'].includes(s.type)), key);
  }
  assert.match(SPEC.serviceRulesBlock({ services: 'balayage', style: 'Reveal-only', allowed_types: 'x' }).service_rules_block, /window light so the color reads/);
});

test('empty or unknown services leave the shot prompt identical to the pre-change checksum', () => {
  const cases = {
    empty_reveal_luxe: { profile: { ...base, services: '' }, style: 'Reveal-only', mood: 'Luxe', music: 'none' },
    missing_reveal_luxe: { profile: { ...base }, style: 'Reveal-only', mood: 'Luxe', music: 'none' },
    keratin_reveal_luxe: { profile: { ...base, services: 'Keratin treatment' }, style: 'Reveal-only', mood: 'Luxe', music: 'none' },
    empty_process_fun: { profile: { ...base, services: '' }, style: 'Process', mood: 'Fun', music: 'none' }
  };
  for (const [k, ctx] of Object.entries(cases)) {
    const prompt = S.shotPrompt(ctx);
    assert.equal(hash(prompt), PROMPT_CHECKSUMS[k], k);
    assert.doesNotMatch(prompt, /SERVICE RULES/);
    assert.equal(SPEC.shotPromptVars({ profile: ctx.profile, style: ctx.style, mood: ctx.mood, music: ctx.music }).service_rules_block, '');
  }
});

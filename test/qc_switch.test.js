'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('fs'), path = require('path');
const S = require('../studio');

const ROOT = path.join(__dirname, '..');

test('QC model defaults to grok-4.5 and rolls back with QC_MODEL', () => {
  const prev = process.env.QC_MODEL;
  try {
    delete process.env.QC_MODEL;
    assert.equal(S.qcModel(), 'grok-4.5');
    assert.equal(S.qcModel({}), 'grok-4.5');
    assert.equal(S.qcModel({ QC_MODEL: 'grok-4.7' }), 'grok-4.7');
  } finally {
    if (prev == null) delete process.env.QC_MODEL; else process.env.QC_MODEL = prev;
  }
});

test('QC llm call uses cfg().qcModel; captions stay on the default model at effort low, detail low', () => {
  const server = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  const routes = fs.readFileSync(path.join(ROOT, 'routes_studio.js'), 'utf8');
  assert.match(server, /qcModel:\s*process\.env\.QC_MODEL\s*\|\|\s*'grok-4\.5'/);
  assert.match(server, /xaiModel:\s*process\.env\.XAI_MODEL\s*\|\|\s*'grok-4\.7'/);
  // only the QC call passes model: cfg().qcModel
  const qc = routes.slice(routes.indexOf("app.post('/api/projects/:id/qc'"), routes.indexOf("app.post('/api/projects/:id/edit'"));
  assert.match(qc, /model:\s*cfg\(\)\.qcModel/);
  assert.match(qc, /p\.qc\.model\s*=/);
  const edit = routes.slice(routes.indexOf("app.post('/api/projects/:id/edit'"), routes.indexOf("app.post('/api/projects/:id/rerender'"));
  assert.equal((edit.match(/model:\s*cfg\(\)\.qcModel/g) || []).length, 0, 'edit/caption path must not use QC_MODEL');
  assert.match(edit, /detail:\s*'low',\s*effort:\s*'low'/);
  // caption vision call still does not pass a model override
  const cap = edit.slice(edit.indexOf('copyPrompt'), edit.indexOf('alignOverlays'));
  assert.doesNotMatch(cap, /model:\s*cfg\(\)/);
});

test('cleanFlags pads a zero-length flag to about ±0.5s, clamped to the clip', () => {
  const mid = S.cleanFlags({ flags: [{ kind: 'blur', start_s: 4, end_s: 4 }] }, [], 8);
  assert.equal(mid.length, 1);
  assert.equal(mid[0].kind, 'blur');
  assert.equal(mid[0].start_s, 3.5);
  assert.equal(mid[0].end_s, 4.5);
  const start = S.cleanFlags({ flags: [{ kind: 'text_overlay', start_s: 0, end_s: 0 }] }, [], 5);
  assert.deepEqual([start[0].start_s, start[0].end_s], [0, 0.5]);
  const end = S.cleanFlags({ flags: [{ kind: 'blur', start_s: 8, end_s: 8 }] }, [], 8);
  assert.deepEqual([end[0].start_s, end[0].end_s], [7.5, 8]);
  // ranges already long enough are left alone
  const kept = S.cleanFlags({ flags: [{ kind: 'blur', start_s: 1, end_s: 2 }] }, [], 5);
  assert.deepEqual([kept[0].start_s, kept[0].end_s], [1, 2]);
});

test('analyzeSides finds flat and seam pillarbox bars and ignores normal frames', () => {
  const W = 80, H = 160, mk = fn => { const b = Buffer.alloc(W * H * 2); for (let k = 0; k < 2; k++) for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) b[k * W * H + y * W + x] = fn(x, y, k); return b; };
  const noise = (x, y, k) => Math.round(110 + 60 * Math.sin(y / 4 + k) + x * 0.4);
  assert.equal(S.analyzeSides(mk(noise), W, H, 2), null);
  const flat = S.analyzeSides(mk((x, y, k) => x < 14 || x >= 66 ? 5 : noise(x, y, k)), W, H, 2);
  assert.ok(flat && flat.left >= 0.16 && flat.right >= 0.16, JSON.stringify(flat));
  const seam = S.analyzeSides(mk((x, y, k) => x < 16 ? 60 + (y % 3) : x >= 64 ? 40 + (y % 3) : 200), W, H, 2);
  assert.ok(seam && seam.left >= 0.16 && seam.right >= 0.15, JSON.stringify(seam));
  // top/bottom letterbox frames are not reported as side bars
  const letter = S.analyzeSides(mk((x, y, k) => y < 20 || y >= 140 ? 5 : noise(x, y, k)), W, H, 2);
  assert.equal(letter, null, JSON.stringify(letter));
});

test('pillarbox crop from the detector flows into cleanQC the same way letterbox does', () => {
  const shot = { id: 's1', name: 'Front', type: 'reveal', target_s: 6, framing: 'front' };
  const clip = { duration: 8, src_start: 0, src_end: 8, width: 720, height: 1280 };
  const items = [{ shot, clip, stamps: [1.2, 4, 6.8], frameNums: [1, 2, 3] }];
  const sides = { left: 0.22, right: 0.22, method: 'flat' };
  const merged = S.mergeBarCrops(null, sides);
  assert.ok(merged.left >= 0.2 && merged.right >= 0.2);
  const q = S.cleanQC({ clips: [{ shot_id: 's1', matches_slot: true, what_is_visible: 'front smile', lighting: 'good', steadiness: 'steady', issues: [], flags: [], reshoot: false, best_start_s: 0, best_end_s: 8 }], has_haircut: true, overall: 'ok' }, items, {
    s1: { yavg: 90, ydif: 5, bars: merged },
  });
  const c = q.clips[0];
  assert.equal(c.crop.left, merged.left);
  assert.equal(c.crop.right, merged.right);
  const lb = c.flags.find(f => f.kind === 'letterbox');
  assert.ok(lb, 'side bars must become a letterbox flag');
  assert.equal(lb.detected, true);
  assert.equal(lb.source, 'detector');
  assert.equal(lb.start_s, 0);
  assert.equal(lb.end_s, 8);
  // letterbox is cropped, not avoided
  assert.deepEqual(S.avoidRanges(c), []);
  assert.match(S.segFilter({ in_s: 0, out_s: 3, speed: 1, zoom: { type: 'none', at_s: 0, scale: 1 }, crop: c.crop }), /crop=/);
});

test('cleanQC still attaches a detected letterbox flag for top/bottom bars', () => {
  const shot = { id: 's1', name: 'A', type: 'detail', target_s: 6, framing: 'side' };
  const clip = { duration: 8, src_start: 0, src_end: 8, width: 720, height: 1280 };
  const items = [{ shot, clip, stamps: [1, 4, 7], frameNums: [1, 2, 3] }];
  const bars = S.mergeBarCrops({ top: 0.22, bottom: 0.22, method: 'seam' }, null);
  const q = S.cleanQC({ clips: [{ shot_id: 's1', issues: [], flags: [], best_start_s: 0, best_end_s: 8 }], has_haircut: true, overall: 'ok' }, items, {
    s1: { yavg: 80, ydif: 4, bars },
  });
  const c = q.clips[0];
  assert.equal(c.crop.top, 0.22);
  assert.equal(c.crop.left || 0, 0);
  assert.equal(c.flags.find(f => f.kind === 'letterbox').detected, true);
});

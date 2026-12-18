import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// parseVerdict lives in the side panel; pull just that function out and run it.
const src = readFileSync(new URL('../extension/sidepanel.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const body = /function parseVerdict[\s\S]*?\n}\n/.exec(src)[0];
const parseVerdict = new Function(body + 'return parseVerdict;')();

test('explain gate: pass only when the AI passes and lists nothing missing', () => {
  assert.equal(parseVerdict('{"pass":true,"missing":[],"feedback":"Good"}').pass, true);
  assert.equal(parseVerdict('{"pass":true,"missing":["why D is wrong"],"feedback":""}').pass, false);
  assert.equal(parseVerdict('sure! {"pass":"yes","missing":[]}').pass, false);
  assert.deepEqual(parseVerdict('{"pass":false,"missing":["why B fails", 3, ""]}').missing, ['why B fails']);
  assert.equal(parseVerdict('no json here'), null);
});

test('analysis prompt asks for concept, ELI5, every choice, and timing', () => {
  const p = /const ANALYZE_PROMPT = `([\s\S]*?)`;/.exec(src)[1];
  for (const k of ['ELI5', 'every other choice', 'TIMING', 'numbered steps', 'Refer to the passage at', 'THINKING', 'seconds']) assert.ok(p.includes(k), k);
  assert.ok(!/at most 2 short sentences/.test(p), 'old length cap is gone');
  assert.match(src, /const PACE_SEC = 95;/);
  assert.match(src, /slow = secs > PACE_SEC \* 1\.5/);
});

test('AI notes wait for the student reasoning and Enter', () => {
  assert.ok(!/analyze\(true\)/.test(src), 'no auto-draft on answer');
  assert.match(src, /if \(!reason\) \{/);
  assert.match(src, /e\.key === 'Enter' && !e\.shiftKey\) \{ e\.preventDefault\(\); analyze\(\)/);
});

test('auto-resizing text boxes puts the scroll position back', () => {
  const fn = /function fitLong\(\) \{[\s\S]*?\n\}\n/.exec(src)[0];
  assert.match(fn, /scrollTop > 0\)\.map/);
  assert.match(fn, /e\.scrollTop = y/);
});

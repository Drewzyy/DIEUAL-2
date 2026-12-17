import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// parseVerdict lives in the side panel; pull just that function out and run it.
const src = readFileSync(new URL('../extension/sidepanel.js', import.meta.url), 'utf8');
const body = /function parseVerdict[\s\S]*?\n}\n/.exec(src)[0];
const parseVerdict = new Function(body + 'return parseVerdict;')();

test('explain gate: pass only when the AI passes and lists nothing missing', () => {
  assert.equal(parseVerdict('{"pass":true,"missing":[],"feedback":"Good"}').pass, true);
  assert.equal(parseVerdict('{"pass":true,"missing":["why D is wrong"],"feedback":""}').pass, false);
  assert.equal(parseVerdict('sure! {"pass":"yes","missing":[]}').pass, false);
  assert.deepEqual(parseVerdict('{"pass":false,"missing":["why B fails", 3, ""]}').missing, ['why B fails']);
  assert.equal(parseVerdict('no json here'), null);
});

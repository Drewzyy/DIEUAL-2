import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../server/db.js';
import { seedCurriculum } from '../server/engine/curriculum.js';
import * as S from '../server/engine/services.js';
import { effectiveCat } from '../server/engine/planReopt.js';
import { inferCat } from '../server/engine/tutor-tools.js';
import { AAMC_QBANK_RE } from '../server/engine/qbankNames.js';

test('AAMC CARS question bank labels are recognized as QPack work', () => {
  for (const l of ['AAMC CARS Question Bank', 'CARS Question Bank', 'AAMC CARS QBank', 'CARS QBank: 2 passages', 'AAMC CARS QB', 'aamc cars q-bank']) {
    assert.equal(effectiveCat({ cat: 'cars', label: l }), 'qpack', l);
    assert.equal(inferCat(l), 'uworld', l);
  }
  for (const l of ['UWorld CARS QBank', 'Jack Westin CARS Question Bank', 'JW CARS QBank', 'AAMC FL review, UWorld QBank', 'CARS passages'])
    assert.equal(AAMC_QBANK_RE.test(l), false, l);
});

test('week error types: top 3 tags from misses in the last 7 local days, with takeaways', () => {
  const db = openDb(':memory:'); seedCurriculum(db);
  const now = new Date(2026, 11, 20, 12);
  assert.deepEqual(S.weekErrorTypes(db, now).tags, []);
  let n = 0;
  const log = (daysAgo, cats, { correct = false, takeaway, confidence = 3 } = {}) => {
    const r = S.recordAttempt(db, { source: 'aamc', external_id: `q${n++}`, correct, confidence, attempted_at: new Date(2026, 11, 20 - daysAgo, 10).toISOString(), error_categories: cats });
    if (takeaway) db.prepare('UPDATE missed_review SET takeaway=? WHERE id=?').run(takeaway, r.missed_id);
  };
  log(0, ['timing', 'content_gap'], { takeaway: 'Flag and move on' });
  log(1, ['timing', 'misreading']);
  log(6, ['timing', 'content_gap'], { takeaway: 'Flag and move on' });
  log(2, ['carelessness']);
  log(3, ['misreading']);
  log(4, ['content_gap']);
  log(7, ['carelessness', 'carelessness']);                  // too old
  log(1, ['guessing'], { correct: true, confidence: 1 });    // not a miss
  const w = S.weekErrorTypes(db, now);
  assert.equal(w.from, '2026-12-14');
  assert.deepEqual(w.tags.map(t => [t.category, t.count]), [['content_gap', 3], ['timing', 3], ['question_comprehension', 2]]);
  assert.deepEqual(w.tags[1].takeaways, ['Flag and move on']);
  assert.deepEqual(w.tags[2].takeaways, []);
});

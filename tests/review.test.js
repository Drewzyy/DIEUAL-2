import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../server/db.js';
import { seedCurriculum } from '../server/engine/curriculum.js';
import * as S from '../server/engine/services.js';
import { startReview, finishReview, reviewTarget, openTopics } from '../server/engine/review.js';
import { exportSnapshot, mergeSnapshot } from '../server/engine/sync.js';

const fresh = () => { const db = openDb(':memory:'); seedCurriculum(db); return db; };
const T0 = Date.parse('2026-12-03T15:00:00Z');
const at = s => new Date(T0 + s * 1000);
const att = (db, concept = 'enzyme-inhibition') => S.recordAttempt(db, { source: 'manual', concept_id: concept, correct: false, confidence: 3 }).attempt_id;
const review = (db, attempt, seconds, understood = 'yes', start = 0) => finishReview(db, startReview(db, attempt, { now: at(start) }).id, { understood, now: at(start + seconds) });

test('timing: seconds come from the start and finish timestamps; bad input and double finish are refused', () => {
  const db = fresh(), a = att(db);
  const r = startReview(db, a, { now: at(0) });
  assert.throws(() => finishReview(db, r.id, { understood: 'maybe' }), { status: 400 });
  const done = finishReview(db, r.id, { understood: 'partly', now: at(95.4) });
  assert.equal(done.seconds, 95);
  const row = db.prepare('SELECT * FROM question_review WHERE id=?').get(r.id);
  assert.equal(row.seconds, 95); assert.equal(row.understood, 'partly'); assert.equal(row.started_at, at(0).toISOString()); assert.ok(row.uid && row.updated_at && row.created_at);
  assert.throws(() => finishReview(db, r.id, { understood: 'yes' }), { status: 409 });
  assert.throws(() => finishReview(db, 999, { understood: 'yes' }), { status: 404 });
  assert.throws(() => startReview(db, 999), { status: 404 });
});

test('target: default 180 s until 10 finished reviews, then the median', () => {
  const db = fresh(), a = att(db);
  assert.deepEqual(reviewTarget(db), { seconds: 180, source: 'default' });
  for (let i = 1; i <= 9; i++) review(db, a, i * 10);
  startReview(db, a); // unfinished: never counted
  assert.deepEqual(reviewTarget(db), { seconds: 180, source: 'default' });
  review(db, a, 100);
  assert.deepEqual(reviewTarget(db), { seconds: 55, source: 'yours', n: 10 }); // 10..100: (50+60)/2
  review(db, a, 1000);
  assert.deepEqual(reviewTarget(db), { seconds: 60, source: 'yours', n: 11 });
});

test('open topics: the latest finished review per topic decides, across different questions', () => {
  const db = fresh(), a = att(db), b = att(db), p = att(db, 'operant-conditioning');
  assert.deepEqual(openTopics(db), []);
  review(db, a, 10, 'no', 0); review(db, b, 10, 'partly', 100); review(db, p, 10, 'yes', 200);
  let open = openTopics(db);
  assert.equal(open.length, 1); assert.equal(open[0].count, 2); assert.equal(open[0].understood, 'partly');
  assert.equal(open[0].topic_id, db.prepare("SELECT topic_id FROM concept WHERE id='enzyme-inhibition'").get().topic_id);
  review(db, a, 10, 'yes', 300);
  startReview(db, b, { now: at(400) }); // unfinished does not reopen
  assert.deepEqual(openTopics(db), []);
  review(db, b, 10, 'no', 500);
  open = openTopics(db);
  assert.equal(open.length, 1); assert.equal(open[0].count, 1, 'counts only since the last yes');
});

test('sync: a review started on one device and finished later arrives finished on the other', () => {
  const A = fresh(), B = fresh(), a = att(A);
  const r = startReview(A, a, { now: at(0) });
  mergeSnapshot(B, exportSnapshot(A));
  assert.equal(B.prepare('SELECT ended_at FROM question_review').get().ended_at, null);
  finishReview(A, r.id, { understood: 'no', now: at(30) });
  mergeSnapshot(B, exportSnapshot(A));
  const rows = B.prepare('SELECT * FROM question_review').all();
  assert.equal(rows.length, 1); assert.equal(rows[0].seconds, 30); assert.equal(rows[0].understood, 'no');
  assert.equal(openTopics(B).length, 1);
});

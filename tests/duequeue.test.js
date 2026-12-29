// Fix queue, exam-date cap and imported-row behaviour. All records are invented.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../server/db.js';
import { seedCurriculum } from '../server/engine/curriculum.js';
import * as S from '../server/engine/services.js';
import { bulkAttempts } from '../server/engine/bulkAttempts.js';
import { startReview, finishReview } from '../server/engine/review.js';
import { retestCandidates, buildCandidates } from '../server/engine/missions.js';
import { trackerReport } from '../server/engine/tracker.js';

const later = { now: new Date('2027-03-01T00:00:00Z') }; // these records are dated after the real clock
const fresh = () => { const db = openDb(':memory:'); seedCurriculum(db); return db; };
const miss = (db, id, at, extra = {}) => S.recordAttempt(db, { source: 'uworld', external_id: id, concept_id: 'enzyme-inhibition', correct: false, confidence: 3, attempted_at: at, ...extra }, later);
const diagnose = (db, id) => S.reviewMissed(db, id, { why_wrong: 'mixed up', corrected_understanding: 'fixed', categories: ['content_gap'] });
const review = (db, attempt, understood) => finishReview(db, startReview(db, attempt).id, { understood });
const dueIds = db => S.dueMisses(db).items.map(m => m.id);

test('fix queue keeps old misses, oldest first, until diagnosed or reviewed with yes', () => {
  const db = fresh();
  const newer = miss(db, 'n', '2026-12-10T10:00:00Z'), old = miss(db, 'o', '2026-10-01T10:00:00Z'), third = miss(db, 't', '2026-11-01T10:00:00Z');
  S.recordAttempt(db, { source: 'uworld', external_id: 'ok', correct: true, confidence: 4, attempted_at: '2026-11-02T10:00:00Z' });
  assert.deepEqual(dueIds(db), [old.missed_id, third.missed_id, newer.missed_id]);
  assert.equal(S.dueMisses(db).count, 3);
  review(db, old.attempt_id, 'no');
  assert.equal(S.dueMisses(db).count, 3, '"No" keeps it due');
  review(db, third.attempt_id, 'yes');
  diagnose(db, newer.missed_id);
  assert.deepEqual(dueIds(db), [old.missed_id]);
});

test('archiving never hides a due miss, and already archived ones stay due', () => {
  const db = fresh();
  const old = miss(db, 'o', '2026-10-01T10:00:00Z');
  assert.equal(S.archiveOldMissed(db, { now: new Date('2026-12-14T12:00:00Z') }).archived, 0);
  db.exec("UPDATE missed_review SET archived_at='2026-12-01T00:00:00Z'");
  assert.deepEqual(dueIds(db), [old.missed_id]);
});

const concept = (db, now) => S.conceptMastery(db, now).find(c => c.id === 'enzyme-inhibition');

test('concept reviews are capped at the day before the exam, following the current exam date', () => {
  const db = fresh();
  S.recordAttempt(db, { source: 'uworld', concept_id: 'enzyme-inhibition', correct: true, confidence: 4, attempted_at: '2027-02-05T12:00:00Z' }, later);
  const stored = concept(db, new Date('2027-02-06T12:00:00Z'));
  assert.ok(stored.due.slice(0, 10) > '2027-02-12' && !stored.due_capped, 'no exam date: untouched');
  S.updateProfile(db, { exam_date: '2027-02-12' });
  const c = concept(db, new Date('2027-02-06T12:00:00Z'));
  assert.equal(S.today(new Date(c.due)), '2027-02-11'); assert.equal(c.due_now, false);
  assert.equal(concept(db, new Date('2027-02-11T12:00:00')).due_now, true);
  assert.equal(concept(db, new Date('2027-02-12T12:00:00')).due_now, false, 'nothing on exam day');
  S.recordAttempt(db, { source: 'uworld', concept_id: 'enzyme-inhibition', correct: true, confidence: 4, attempted_at: new Date('2027-02-11T09:00:00').toISOString() }, later);
  assert.equal(concept(db, new Date('2027-02-11T18:00:00')).due_now, false, 'done once practiced on the last day');
  // stored due late on the last day itself: still shown that morning, not lost to exam day
  db.prepare("UPDATE concept_state SET due=?, last_review=? WHERE concept_id='enzyme-inhibition'")
    .run(new Date('2027-02-11T21:00:00').toISOString(), new Date('2027-02-08T21:00:00').toISOString());
  assert.equal(concept(db, new Date('2027-02-11T08:00:00')).due_now, true);
  S.updateProfile(db, { exam_date: '2027-06-01' });
  assert.equal(concept(db, new Date('2027-02-06T12:00:00Z')).due_capped, false, 'moving the exam removes the cap');
});

test('a re-test that would fall after the exam moves to the day before; none from exam day', () => {
  const db = fresh();
  miss(db, 'x', new Date('2027-02-09T12:00:00').toISOString());
  const at = d => retestCandidates(db, new Date(`${d}T18:00:00`)).map(r => r.concept_id);
  assert.deepEqual(at('2027-02-11'), [], 'no exam date: normal 7-day wait');
  S.updateProfile(db, { exam_date: '2027-02-12' });
  assert.deepEqual(at('2027-02-10'), []);
  assert.deepEqual(at('2027-02-11'), ['enzyme-inhibition']);
  assert.deepEqual(at('2027-02-12'), []);
  assert.deepEqual(at('2027-02-20'), []);
  S.recordAttempt(db, { source: 'uworld', concept_id: 'enzyme-inhibition', correct: true, confidence: 4, attempted_at: new Date('2027-02-11T09:00:00').toISOString() }, later);
  assert.deepEqual(at('2027-02-11'), []);
});

const imp = (db, test_id, taken_on, rows) => bulkAttempts(db, { source: 'uworld', test_id, taken_on, rows: rows.map(r => ({ topic: 'Digestive System', ...r })) });
const status = (db, id) => db.prepare('SELECT status FROM missed_review WHERE id=?').get(id).status;

test('an imported correct answer resolves an earlier diagnosed miss, like a native one', () => {
  const db = fresh(), c = { concept_id: 'digestive-system' };
  const diagnosed = miss(db, 'd', '2026-12-01T10:00:00Z', c), open = miss(db, 'p', '2026-12-01T10:00:00Z', c), later = miss(db, 'l', '2026-12-20T10:00:00Z', c);
  diagnose(db, diagnosed.missed_id); diagnose(db, later.missed_id);
  imp(db, 'same day', '2026-12-01', [{ qid: '1', correct: true }]);
  imp(db, 'guess', '2026-12-09', [{ qid: '2', correct: true, guessed: true }]);
  assert.equal(status(db, diagnosed.missed_id), 'reviewed');
  imp(db, 'proof', '2026-12-10', [{ qid: '3', correct: true }]);
  assert.equal(status(db, diagnosed.missed_id), 'resolved');
  assert.equal(status(db, open.missed_id), 'open');
  assert.equal(status(db, later.missed_id), 'reviewed', 'a backdated import cannot resolve a newer miss');
});

test('clean imported corrects stay out of review but count in stats; guessed ones are queued', () => {
  const db = fresh();
  const r = imp(db, 't', '2026-12-10', [{ qid: '1', correct: true }, { qid: '2', correct: true, guessed: true }, { qid: '3', correct: false }]);
  assert.equal(r.sent_to_review, 2);
  assert.deepEqual(S.dueMisses(db).items.map(m => m.kind).sort(), ['guessed', 'wrong']);
  assert.equal(trackerReport(db).totals.logged, 3);
  // a row queued by an older version is hidden from the lists
  db.exec("INSERT INTO missed_review(attempt_id) SELECT id FROM question_attempt WHERE id NOT IN (SELECT attempt_id FROM missed_review)");
  assert.equal(S.listMissed(db).length, 2);
});

test('an imported miss gets a re-test, after confident native ones', () => {
  const db = fresh();
  imp(db, 't', '2026-12-01', [{ qid: '1', correct: false }]);
  miss(db, 'c', '2026-12-03T10:00:00Z');
  const now = new Date('2026-12-14T12:00:00Z');
  const r = retestCandidates(db, now);
  assert.deepEqual(r.map(x => x.concept_id), ['enzyme-inhibition', 'digestive-system']);
  assert.match(r[1].reason, /imported set on 2026-12-01.*no confidence/);
  assert.ok(buildCandidates(db, now).candidates.some(t => t.kind === 'retest' && t.concept_id === 'digestive-system'));
});

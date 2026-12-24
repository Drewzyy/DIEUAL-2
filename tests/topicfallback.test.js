// Misses with a topic but no concept, and one-tap tagging. All records are invented.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../server/db.js';
import { seedCurriculum } from '../server/engine/curriculum.js';
import * as S from '../server/engine/services.js';
import { bulkAttempts } from '../server/engine/bulkAttempts.js';
import { retestCandidates, buildCandidates } from '../server/engine/missions.js';
import { suggestTags, tagMiss, MAX_SUGGESTIONS } from '../server/engine/missTags.js';

const fresh = () => { const db = openDb(':memory:'); seedCurriculum(db); return db; };
const log = (db, extra) => S.recordAttempt(db, { source: 'uworld', correct: false, confidence: 3, attempted_at: '2026-12-01T10:00:00Z', ...extra });
const diagnose = (db, id) => S.reviewMissed(db, id, { why_wrong: 'mixed up', corrected_understanding: 'fixed', categories: ['content_gap'] });
const status = (db, id) => db.prepare('SELECT status FROM missed_review WHERE id=?').get(id).status;
const NOW = new Date('2026-12-14T12:00:00Z');

test('topic-only misses are re-tested per topic, and any attempt in that topic clears the re-test', () => {
  const db = fresh();
  log(db, { topic_id: '1A' }); log(db, { topic_id: '5A', attempted_at: '2026-12-02T10:00:00Z' });
  const r = retestCandidates(db, NOW);
  assert.deepEqual(r.map(x => [x.concept_id, x.topic_id]), [[null, '1A'], [null, '5A']]);
  assert.match(r[0].success_criteria, /this topic/);
  assert.equal(buildCandidates(db, NOW).candidates.filter(c => c.kind === 'retest').length, 2);
  log(db, { concept_id: 'enzyme-inhibition', correct: true, attempted_at: '2026-12-08T10:00:00Z' }); // topic 1A
  assert.deepEqual(retestCandidates(db, NOW).map(x => x.topic_id), ['5A']);
});

test('a diagnosed topic miss is proven by a later confident correct answer in the topic, logged or imported', () => {
  const db = fresh();
  const a = log(db, { topic_id: '1A' }), b = log(db, { topic_id: '5A' });
  diagnose(db, a.missed_id); diagnose(db, b.missed_id);
  log(db, { topic_id: '1A', correct: true, confidence: 2, attempted_at: '2026-12-03T10:00:00Z' });
  assert.equal(status(db, a.missed_id), 'reviewed', 'an unsure answer proves nothing');
  log(db, { concept_id: 'enzyme-inhibition', correct: true, attempted_at: '2026-12-04T10:00:00Z' });
  assert.equal(status(db, a.missed_id), 'resolved');
  assert.equal(status(db, b.missed_id), 'reviewed', 'another topic is untouched');
  bulkAttempts(db, { source: 'uworld', test_id: 'invented-set', taken_on: '2026-12-10', rows: [{ qid: '1', correct: true, topic: 'Acid base chemistry' }] });
  assert.equal(status(db, b.missed_id), 'resolved');
});

test('a topic-only correct answer never proves a concept miss', () => {
  const db = fresh();
  const m = log(db, { concept_id: 'enzyme-inhibition' });
  diagnose(db, m.missed_id);
  log(db, { topic_id: '1A', correct: true, attempted_at: '2026-12-08T10:00:00Z' });
  assert.equal(status(db, m.missed_id), 'reviewed');
});

test('topic mastery covers topics with concept-less misses only and feeds the mission', () => {
  const db = fresh();
  for (const d of ['01', '02', '03']) log(db, { topic_id: '1A', attempted_at: `2026-12-${d}T10:00:00Z` });
  log(db, { concept_id: 'acid-base-equilibria-and-ph' }); // tagged miss: no topic row
  const rows = S.topicMastery(db, NOW);
  assert.deepEqual(rows.map(r => [r.id, r.k, r.n]), [['1A', 0, 3]]);
  assert.equal(rows[0].accuracy_smoothed, 0.2);
  assert.ok(rows[0].due_now);
  assert.ok(!S.conceptMastery(db, NOW).some(c => c.id === '1A'));
  const tasks = buildCandidates(db, NOW).candidates.filter(c => c.topic_id === '1A');
  assert.deepEqual(tasks.map(t => t.kind), ['retest'], 'the re-test replaces the plain retrieval check');
});

test('suggestions come from the stored topic or label; a tag saves once and counts the attempt for the concept', () => {
  const db = fresh();
  const m = log(db, { topic_id: '1A' });
  const item = S.dueMisses(db).items[0];
  const s = suggestTags(db, item);
  assert.ok(s.length && s.length <= MAX_SUGGESTIONS);
  assert.ok(s.every(x => db.prepare('SELECT topic_id FROM concept WHERE id=?').get(x.concept_id).topic_id === '1A'));
  assert.equal(suggestTags(db, { topic_label: 'Acid base chemistry' })[0].concept_id, 'acid-base-equilibria-and-ph');
  assert.ok(suggestTags(db, { section: 'CARS' }).every(x => x.topic_id));
  assert.throws(() => tagMiss(db, m.missed_id, { concept_id: 'nope' }), /unknown concept/);
  assert.throws(() => tagMiss(db, m.missed_id, {}), /required/);
  tagMiss(db, m.missed_id, { concept_id: 'enzyme-inhibition' });
  assert.equal(S.conceptMastery(db, NOW).find(c => c.id === 'enzyme-inhibition').n, 1);
  assert.ok(db.prepare("SELECT 1 FROM concept_state WHERE concept_id='enzyme-inhibition'").get());
  assert.throws(() => tagMiss(db, m.missed_id, { concept_id: 'enzyme-inhibition' }), /already has a concept/);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../server/db.js';
import { seedCurriculum } from '../server/engine/curriculum.js';
import { bulkAttempts } from '../server/engine/bulkAttempts.js';
import { dueMisses, reviewMissed } from '../server/engine/services.js';
import { exportSnapshot, mergeSnapshot } from '../server/engine/sync.js';
import { createApp } from '../server/app.js';

const fresh = () => { const db = openDb(':memory:'); seedCurriculum(db); return db; };
const rows = () => [
  { qid: '1001', subject: 'Biology', system: 'Digestive System', topic: 'Digestive System', correct: true, seconds: 62, pct_others: 71 },
  { qid: '1002', subject: 'Physics', topic: 'Fluid Dynamics', correct: false, seconds: 95, pct_others: 40 },
  { qid: '1003', subject: 'Psychology', topic: 'Some topic I made up', correct: false },
  { qid: '1004', correct: null },
  { qid: '', correct: true },
  { qid: '1001', correct: true },
];
const body = () => ({ source: 'uworld', test_id: 'uworld.com/test/results/777 | Test Results', rows: rows() });

test('bulk import records metadata only, maps topics, sends misses to review', () => {
  const db = fresh();
  const r = bulkAttempts(db, body());
  assert.equal(r.received, 6); assert.equal(r.added, 3); assert.equal(r.duplicates, 0);
  assert.equal(r.misses_sent_to_review, 2); assert.equal(r.skipped.length, 3);
  assert.deepEqual(r.unmapped_labels, ['Some topic I made up']);
  assert.equal(r.concept_mapped, 2);                                     // digestive-system, fluid-dynamics-and-continuity
  const q = db.prepare("SELECT * FROM question_record WHERE external_id LIKE '%/1002'").get();
  assert.equal(q.source, 'uworld'); assert.equal(q.concept_id, 'fluid-dynamics-and-continuity'); assert.equal(q.topic_label, 'Fluid Dynamics'); assert.equal(q.pct_others, 40); assert.equal(q.stem_note, null);
  assert.equal(db.prepare('SELECT seconds, correct FROM question_attempt WHERE question_id=?').get(q.id).seconds, 95);
  assert.equal(db.prepare('SELECT count(*) n FROM missed_review').get().n, 2); // the clean correct stays out
  assert.equal(db.prepare("SELECT section FROM question_record WHERE external_id LIKE '%/1003'").get().section, 'PS'); // from "Psychology"
  assert.ok(db.prepare("SELECT 1 FROM concept_state WHERE concept_id='digestive-system'").get());
});

test('importing the same page again, or on another device, never duplicates', () => {
  const a = fresh(), b = fresh();
  bulkAttempts(a, body());
  const again = bulkAttempts(a, body());
  assert.equal(again.added, 0); assert.equal(again.duplicates, 3);
  assert.equal(a.prepare('SELECT count(*) n FROM question_attempt').get().n, 3);
  assert.equal(a.prepare('SELECT count(*) n FROM missed_review').get().n, 2);
  bulkAttempts(b, body());                                                // other device imports the same page
  mergeSnapshot(b, exportSnapshot(a));
  assert.equal(b.prepare('SELECT count(*) n FROM question_attempt').get().n, 3);
  assert.equal(b.prepare('SELECT count(*) n FROM question_record').get().n, 3);
  assert.equal(b.prepare("SELECT pct_others FROM question_record WHERE external_id LIKE '%/1002'").get().pct_others, 40);
  // a different test with the same question ids is a different set of attempts
  assert.equal(bulkAttempts(a, { ...body(), test_id: 'uworld.com/test/results/778 | Test Results' }).added, 3);
});

test('redoing a set is a new attempt: a different result the same day, or the same result on a later day', t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2027, 0, 5, 10, 0) });
  const db = fresh();
  const set = correct => ({ source: 'aamc', test_id: 'example.invalid/qpack/invented | Invented Set', rows: [{ qid: '7', correct }] });
  const attempts = () => db.prepare('SELECT count(*) n FROM question_attempt').get().n;
  assert.equal(bulkAttempts(db, set(false)).added, 1);
  assert.equal(bulkAttempts(db, set(false)).duplicates, 1, 'double-click');
  t.mock.timers.setTime(new Date(2027, 0, 5, 23, 0).getTime());
  assert.equal(bulkAttempts(db, set(false)).duplicates, 1, 'same day');
  assert.equal(bulkAttempts(db, set(true)).added, 1, 'same day, different result');
  assert.equal(bulkAttempts(db, set(true)).duplicates, 1);
  t.mock.timers.setTime(new Date(2027, 0, 6, 9, 0).getTime());
  assert.equal(bulkAttempts(db, set(true)).added, 1, 'next day, same result');
  assert.equal(attempts(), 3);
  assert.equal(db.prepare('SELECT count(*) n FROM question_record').get().n, 1, 'still one question');
});

test('a row saved by an earlier version (old uid scheme) is still recognised the same day', () => {
  const db = fresh();
  const set = { source: 'aamc', test_id: 'invented', taken_on: '2027-01-05', rows: [{ qid: '7', correct: true }] };
  bulkAttempts(db, set);
  db.exec("UPDATE question_attempt SET uid='legacyuid'");
  assert.equal(bulkAttempts(db, set).duplicates, 1);
  assert.equal(bulkAttempts(db, { ...set, taken_on: '2027-01-06' }).added, 1);
});

test('bulk validation', () => {
  const db = fresh();
  assert.throws(() => bulkAttempts(db, { source: 'nope', test_id: 't', rows: [{}] }), /unknown source/);
  assert.throws(() => bulkAttempts(db, { source: 'aamc', rows: [{ qid: '1', correct: true }] }), /test_id/);
  assert.throws(() => bulkAttempts(db, { source: 'aamc', test_id: 't', rows: [] }), /no rows/);
  assert.throws(() => bulkAttempts(db, { source: 'aamc', test_id: 't', rows: Array.from({ length: 601 }, (_, i) => ({ qid: i, correct: true })) }), /too many rows/);
  assert.equal(bulkAttempts(db, { source: 'aamc', test_id: 't', rows: [{ qid: '5', correct: true, seconds: -3, pct_others: 250 }] }).added, 1);
  assert.equal(db.prepare('SELECT seconds FROM question_attempt').get().seconds, null);
  assert.equal(db.prepare('SELECT pct_others FROM question_record').get().pct_others, null);
});

test('POST /api/attempts/bulk over HTTP needs the token and is idempotent', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bulkapp-'));
  const app = createApp({ dataDir: dir, vaultDir: dir, claude: { run: async () => { throw new Error('no'); }, status: async () => ({}) } });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${app.server.address().port}/api/attempts/bulk`;
  try {
    const post = (tok, b) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...(tok ? { 'x-ascend-token': tok } : {}) }, body: JSON.stringify(b) });
    assert.equal((await post(null, body())).status, 401);
    assert.equal((await post(app.token, { source: 'uworld' })).status, 400);
    const r1 = await (await post(app.token, body())).json(), r2 = await (await post(app.token, body())).json();
    assert.deepEqual([r1.added, r2.added, r2.duplicates], [3, 0, 3]);
  } finally { app.stopSync(); app.server.close(); }
});

test('a flagged right answer enters the fix queue, resolves no earlier miss, and keeps its flag through sync', () => {
  const a = fresh(), b = fresh();
  const r = bulkAttempts(a, { source: 'uworld', test_id: 'example.invalid/invented/flags', rows: [
    { qid: '1', correct: true, flagged: true }, { qid: '2', correct: true }, { qid: '3', correct: false, flagged: true }] });
  assert.deepEqual([r.sent_to_review, r.misses_sent_to_review, r.flagged_to_review], [2, 1, 1]);
  const item = dueMisses(a).items.find(m => m.external_id.endsWith('/1'));
  assert.equal(item.kind, 'guessed');
  assert.equal(item.guessed, null, 'a flag is not recorded as a guess');
  // reviewing it needs the same work as a guess: a lone note leaves it open
  assert.equal(reviewMissed(a, item.id, { takeaway: 'invented' }).status, 'open');
  mergeSnapshot(b, exportSnapshot(a));
  assert.equal(dueMisses(b).items.length, 2);
  // a snapshot from a version without the column does not wipe the flag
  const old = exportSnapshot(b);
  for (const m of old.missed) { delete m.flagged; m.updated_at = '2099-01-01T00:00:00.000Z'; }
  mergeSnapshot(a, old);
  assert.equal(a.prepare('SELECT count(*) n FROM missed_review WHERE flagged=1').get().n, 2);
});

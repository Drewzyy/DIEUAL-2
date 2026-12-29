import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../server/db.js';
import { seedCurriculum } from '../server/engine/curriculum.js';
import { readWorkbook, serialToDate, unzip } from '../server/engine/xlsx.js';
import { parseTracker, importTracker } from '../server/engine/trackerImport.js';
import { mapTopic, normalizeLabel, TOPIC_RULES } from '../server/engine/topicMap.js';
import * as S from '../server/engine/services.js';
import { writeSyncFile, importSyncFiles } from '../server/engine/sync.js';

const XLSX = fs.readFileSync(new URL('./fixtures/q-tracker.xlsx', import.meta.url));
const fresh = () => { const db = openDb(':memory:'); seedCurriculum(db); return db; };

test('xlsx reader: sheet lookup by name, sparse cells, rich text and entities, dates', () => {
  const wb = readWorkbook(XLSX);
  assert.deepEqual(wb.sheetNames, ['Read Me', 'Question Review', 'Exam Strats']);
  const rows = wb.sheet('Question Review');
  assert.equal(rows[0][6], 'TOPIC / CHAPTER');
  assert.equal(rows[1][9], 'mixed up series & parallel');
  assert.equal(rows[5][9], 'rich text & more');      // rich-text runs joined
  assert.equal(rows[1][3], 'CP'); assert.equal(rows[2][3], undefined); // blank cell stays blank, columns not shifted
  assert.equal(rows[2][4], 2);
  assert.equal(serialToDate(rows[1][1]), '2026-10-01');
  assert.throws(() => unzip(Buffer.from('not a zip at all, definitely not')), /not a zip/);
});

test('parser: carries date/source forward, detects UWorld Q# restart as a new block, reads h:m as m:s, skips blank results', () => {
  const p = parseTracker(XLSX);
  assert.equal(p.rows.length, 6);
  assert.deepEqual(p.skipped, ['row 8: no result (Y/G/N)']);
  assert.equal(p.rows[1].date, '2026-10-01'); assert.equal(p.rows[1].source, 'BP DIAG');
  assert.equal(p.rows[0].seconds, 102); assert.equal(p.rows[2].seconds, 50);
  const uw = p.rows.filter(r => r.source === 'UWORLD');
  assert.deepEqual(uw.map(r => [r.block, r.q]), [[1, 1], [1, 2], [2, 1]]);
  assert.equal(new Set(p.rows.map(r => r.key)).size, 6);
  assert.ok(p.strategies.some(l => l.includes('tone words & stance')));
});

test('import: no invented confidence, guesses and tagged-correct rows go to review, diagnosis filled, no XP', () => {
  const db = fresh(), vault = fs.mkdtempSync(path.join(os.tmpdir(), 'trk-'));
  const r = importTracker(db, XLSX, { vaultDir: vault });
  assert.deepEqual(r.by_result, { Y: 2, G: 1, N: 3 });
  assert.equal(r.added, 6);
  assert.equal(r.misses, 5); // 3 N + 1 G + 1 Y tagged "Time"
  assert.equal(r.review_added, db.prepare('SELECT count(*) n FROM missed_review').get().n, 'the report count is the stored one');
  const conf = db.prepare('SELECT confidence, count(*) n FROM question_attempt GROUP BY confidence').all().map(x => ({ ...x }));
  assert.deepEqual(conf, [{ confidence: null, n: 5 }, { confidence: 1, n: 1 }]);
  const em = S.listMissed(db).find(m => m.why_wrong === 'forgot 1/R sum');
  assert.equal(em.status, 'reviewed'); assert.deepEqual(em.categories, ['content_gap']);
  assert.equal(em.corrected_understanding, 'parallel adds conductance'); assert.equal(em.takeaway, 'redo circuits');
  assert.equal(S.streakInfo(db).xp, 0);
  // conservative mapping: broad label → category only; clear label → concept; label always kept
  const q = db.prepare("SELECT topic_id, concept_id, topic_label FROM question_record WHERE topic_label='Electricity and Magnetism'").get();
  assert.deepEqual({ ...q }, { topic_id: '4C', concept_id: null, topic_label: 'Electricity and Magnetism' });
  assert.equal(db.prepare("SELECT concept_id FROM question_record WHERE topic_label='Enzyme Kinetics'").get().concept_id, 'michaelis-menten-kinetics');
  assert.equal(db.prepare("SELECT count(*) n FROM question_record WHERE concept_id='endocrine-hormones-and-mechanisms'").get().n, 2); // case variants merge
  assert.ok(fs.readFileSync(path.join(vault, 'Question Strategies/My Exam Strategies.md'), 'utf8').includes('Read the question stem first.'));
});

test('re-import is idempotent and never overwrites a diagnosis edited in the app', () => {
  const db = fresh(), vault = fs.mkdtempSync(path.join(os.tmpdir(), 'trk-'));
  importTracker(db, XLSX, { vaultDir: vault });
  const m = S.listMissed(db).find(x => x.why_wrong === 'forgot 1/R sum');
  S.reviewMissed(db, m.id, { why_wrong: 'my own edited reason', corrected_understanding: 'x', categories: ['misreading'] });
  const r2 = importTracker(db, XLSX, { vaultDir: vault });
  assert.equal(r2.added, 0); assert.equal(r2.already_present, 6); assert.equal(r2.strategies_note, 'already exists (left unchanged)');
  assert.equal(db.prepare('SELECT count(*) n FROM question_attempt').get().n, 6);
  const after = S.listMissed(db).find(x => x.id === m.id);
  assert.equal(after.why_wrong, 'my own edited reason'); assert.deepEqual(after.categories, ['question_comprehension']); // an older type name reads as one of the seven
});

test('importing the same sheet on two devices does not duplicate through sync (deterministic uids)', () => {
  const vault = fs.mkdtempSync(path.join(os.tmpdir(), 'trksync-')), a = fresh(), b = fresh();
  importTracker(a, XLSX); importTracker(b, XLSX);
  writeSyncFile(a, vault); writeSyncFile(b, vault);
  importSyncFiles(a, vault, { force: true }); importSyncFiles(b, vault, { force: true });
  for (const db of [a, b]) {
    assert.equal(db.prepare('SELECT count(*) n FROM question_attempt').get().n, 6);
    assert.equal(db.prepare('SELECT count(*) n FROM missed_review').get().n, 6);
  }
  const c = fresh(); importSyncFiles(c, vault, { force: true }); // device that never imported the sheet
  assert.equal(c.prepare("SELECT count(*) n FROM question_record WHERE topic_label='Electricity and Magnetism'").get().n, 1);
});

test('topic map: every rule points at a real topic/concept; typos normalized', () => {
  const db = fresh();
  for (const [re, topic, concept] of TOPIC_RULES) {
    if (topic) assert.ok(db.prepare('SELECT 1 FROM topic WHERE id=?').get(topic), `${re} → ${topic}`);
    if (concept) assert.ok(db.prepare('SELECT 1 FROM concept WHERE id=?').get(concept), `${re} → ${concept}`);
  }
  assert.equal(normalizeLabel('Conciousness and Sleep'), 'consciousness and sleep');
  assert.equal(mapTopic('Carb Acid and thei Derivative', db).concept_id, 'carboxylic-acids-and-derivatives');
  assert.equal(mapTopic('Thermodynamics', db).topic_id, null); // ambiguous chem vs physics: no guess
});

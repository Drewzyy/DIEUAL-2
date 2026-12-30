// Audit 9: how to do question tasks from January 2027, and day-first dates in the tracker import. All records are invented.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../server/db.js';
import { seedCurriculum } from '../server/engine/curriculum.js';
import * as S from '../server/engine/services.js';
import { buildCandidates, generateMission } from '../server/engine/missions.js';
import { blockHow } from '../server/engine/planReopt.js';
import { taskUids } from '../server/engine/taskIds.js';
import { parseTracker, importTracker } from '../server/engine/trackerImport.js';

const dev = () => { const db = openDb(':memory:'); seedCurriculum(db); return db; };
const at = d => new Date(`${d}T12:00:00`);
const HOW = ', timed random mixed blocks';

function banks(hours = 8) {
  const db = dev();
  S.updateProfile(db, { exam_date: '2027-03-20', daily_hours: hours, rest_days: [] });
  S.saveResource(db, { provider: 'UWorld', name: 'QBank', kind: 'qbank', total_items: 1000 });
  S.saveResource(db, { provider: 'Jack Westin', name: 'CARS', kind: 'qbank', total_items: 300, expires_on: '2027-03-01' });
  S.saveResource(db, { provider: 'Kaplan', name: 'QBank', kind: 'qbank', total_items: 300, expires_on: '2027-03-01' });
  return db;
}
const titles = (db, d) => buildCandidates(db, at(d)).candidates.filter(c => c.kind === 'resource' || c.kind === 'diagnostic').map(c => c.title);

test('question tasks say how to do them from 1 January 2027, and not before', () => {
  const db = banks();
  const dec = titles(db, '2026-12-31');
  assert.ok(dec.length >= 2);
  for (const t of dec) assert.doesNotMatch(t, /timed|mixed/);
  const jan = titles(db, '2027-01-01');
  assert.ok(jan.some(t => /^UWorld: \d+ questions, timed random mixed blocks$/.test(t)), jan.join(' | '));
  assert.ok(jan.some(t => /^Kaplan: \d+ questions, timed random mixed blocks$/.test(t)));
  assert.ok(jan.some(t => /^Jack Westin: \d+ questions, timed$/.test(t)), 'CARS is timed, not mixed subjects');
  assert.ok(jan.includes('Build your baseline: log practice questions' + HOW));
});

test('a UWorld task shrunk to the time left keeps the instruction', () => {
  const db = dev(); // baseline takes 60 of the 120 minutes, so UWorld only partly fits
  S.updateProfile(db, { exam_date: '2027-03-20', daily_hours: 2, rest_days: [] });
  S.saveResource(db, { provider: 'UWorld', name: 'QBank', kind: 'qbank', total_items: 3000 });
  const uw = generateMission(db, at('2027-02-17')).tasks.find(t => t.resource === 'UWorld');
  assert.equal(uw.title, `UWorld: ${uw.question_count} questions${HOW}`);
  assert.ok(uw.question_count < 80, 'shrunk');
});

test('the instruction does not change a task id', () => {
  for (const [title, how] of [['UWorld: 40 questions', HOW], ['Jack Westin: 5 questions', blockHow('2027-01-01', 'Jack Westin CARS')]])
    assert.deepEqual(taskUids('2027-01-05', [{ kind: 'resource', title: title + how }]), taskUids('2027-01-05', [{ kind: 'resource', title }]));
});

const sheet = dates => Buffer.from(['Date,Source,Q #,Correct', ...dates.map((d, i) => `${d},UW,${i + 1},Y`)].join('\n'));
const read = dates => parseTracker(sheet(dates));

test('a day-first date among December rows is corrected', () => {
  const p = read(['12/3/2026', '4/12/2026', '', '12/5/2026']);
  assert.deepEqual(p.rows.map(r => r.date), ['2026-12-03', '2026-12-04', '2026-12-04', '2026-12-05']);
  assert.match(p.dateWarnings[0], /Corrected 1 date\(s\).*row 3: "4\/12\/2026" read day-first as 2026-12-04/);
});

test('at the end of the sheet two neighbours are enough, one only flags', () => {
  assert.equal(read(['12/10/2026', '12/11/2026', '12/9/2026', '10/12/2026']).rows[3].date, '2026-12-10');
  for (const dates of [['12/11/2026', '4/12/2026'], ['12/4/2026', '4/12/2026']]) {
    const p = read(dates);
    assert.equal(p.rows[1].date, '2026-04-12');
    assert.match(p.dateWarnings.join(' '), /Check \d date\(s\).*"4\/12\/2026" kept as 2026-04-12/);
  }
});

test('a sheet with a date that can only be month/day is flagged, never corrected', () => {
  for (const dates of [['1/3/2026', '5/1/2026', '1/7/2026', '1/15/2026'], ['12/15/2026', '12/3/2026', '4/12/2026', '12/5/2026']]) {
    const p = read(dates), i = dates.findIndex(d => d === '5/1/2026' || d === '4/12/2026');
    assert.equal(p.rows[i].date, i === 1 ? '2026-05-01' : '2026-04-12');
    assert.equal(p.rows[i].written, null);
    assert.match(p.dateWarnings.join(' '), new RegExp(`Check 1 date\\(s\\).*"${dates[i]}" kept as`));
    assert.doesNotMatch(p.dateWarnings.join(' '), /Corrected/);
  }
});

test('ordinary dates in order are left alone and not singled out', () => {
  for (const dates of [['4/10/2026', '4/12/2026', '4/13/2026'], ['10/5/2026', '12/4/2026', '12/7/2026'], ['12/1/2026', '12/2/2026', '12/3/2026']]) {
    const p = read(dates);
    assert.equal(p.rows.at(-1).date.slice(5, 7), dates.at(-1).split('/')[0].padStart(2, '0'));
    assert.doesNotMatch(p.dateWarnings.join(' '), /Corrected|Check \d/);
  }
});

test('importing again moves an attempt stored under the month/day reading, without a duplicate', () => {
  const db = dev(), dates = () => db.prepare('SELECT attempted_at d FROM question_attempt ORDER BY id').all().map(r => r.d.slice(0, 10));
  const sheetRows = sheet(['12/3/2026', '4/12/2026', '12/5/2026']);
  importTracker(db, sheetRows);
  const labels = () => db.prepare('SELECT external_id e FROM question_record ORDER BY id').all().map(r => r.e);
  const inserted = labels();
  assert.equal(inserted[1], 'UW 2026-12-04 B1 Q2 (written 4/12/2026)');
  db.prepare("UPDATE question_attempt SET attempted_at='2026-04-12T12:00:00.000Z' WHERE id=2").run(); // as an earlier version stored it
  db.prepare("UPDATE question_record SET external_id='UW 2026-04-12 B1 Q2' WHERE id=2").run();
  const rep = importTracker(db, sheetRows);
  assert.equal(rep.added, 0); assert.equal(rep.already_present, 3);
  assert.deepEqual(dates(), ['2026-12-03', '2026-12-04', '2026-12-05']);
  assert.deepEqual(labels(), inserted);
});

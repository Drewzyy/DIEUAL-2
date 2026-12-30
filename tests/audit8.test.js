// Audit 8: sidebar countdown days, the dashboard after the exam date, and UTC attempt times. All records are invented.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { openDb, migrate, MIGRATIONS } from '../server/db.js';
import { seedCurriculum } from '../server/engine/curriculum.js';
import * as S from '../server/engine/services.js';

const web = fs.readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
const dev = () => { const db = openDb(':memory:'); seedCurriculum(db); return db; };

test('the sidebar countdown counts whole calendar days, whatever the time of day', () => {
  const src = web.slice(web.indexOf('function renderCountdown'), web.indexOf("window.addEventListener('hashchange'"));
  for (const clock of ['00:05:00', '07:59:00', '08:01:00', '23:55:00']) {
    for (const [exam, days] of [['2027-03-01', 0], ['2027-03-02', 1], ['2027-03-31', 30]]) {
      const seen = [];
      const Clock = class extends Date { constructor(...a) { super(...(a.length ? a : [`2027-03-01T${clock}`])); } };
      vm.runInNewContext(`${src}; renderCountdown();`, {
        Date: Clock, PROFILE: { exam_date: exam }, localToday: () => '2027-03-01', fmtDate: d => d,
        $: () => ({ replaceChildren() {} }), h: (tag, attrs, ...kids) => { if (attrs?.class === 'big') seen.push(kids[0]); },
      });
      assert.deepEqual(seen, [days], `${exam} at ${clock}`);
    }
  }
});

test('with a past exam date and no mission the dashboard says the date has passed', () => {
  assert.match(web, /dash\.exam_passed \? 'Exam date has passed\. Update it in Settings\.'/);
});

const log = (db, id, attempted_at) => S.recordAttempt(db, { source: 'uworld', external_id: id, correct: false, attempted_at }, { now: new Date('2027-03-10T00:00:00Z') });
const stored = db => db.prepare('SELECT attempted_at FROM question_attempt ORDER BY id').all().map(r => r.attempted_at);

test('attempt times are stored as UTC and date-only values are kept', () => {
  const db = dev();
  log(db, 'a', '2027-03-01T23:00:00-05:00');
  log(db, 'b', '2027-03-02T09:30:00+0530');
  log(db, 'c', '2027-03-02');
  log(db, 'd', '2027-03-02 10:00:00');
  assert.deepEqual(stored(db), ['2027-03-02T04:00:00.000Z', '2027-03-02T04:00:00.000Z', '2027-03-02', '2027-03-02T10:00:00.000Z']);
});

test('the missed list days filter is right for a time sent with an offset', () => {
  const db = dev();
  log(db, 'a', '2027-03-01T23:00:00-05:00'); // 04:00 UTC on 2 March, inside the last day
  assert.equal(S.listMissed(db, { days: 1, now: new Date('2027-03-03T01:00:00Z') }).length, 1);
});

test('the migration rewrites stored attempt times as UTC', () => {
  const db = openDb(':memory:');
  seedCurriculum(db);
  const rows = ['2027-03-01T23:00:00-05:00', '2027-03-02T09:30:00+0530', '2027-03-02 10:00:00', '2027-03-02T10:00:00', '2027-03-02', '2027-03-02T10:00:00.000Z'];
  const q = Number(db.prepare("INSERT INTO question_record(source) VALUES ('uworld')").run().lastInsertRowid);
  for (const at of rows) db.prepare('INSERT INTO question_attempt(question_id,attempted_at,correct) VALUES (?,?,0)').run(q, at);
  db.exec('ALTER TABLE missed_review DROP COLUMN flagged'); // added after 25: undo it so the replay can add it again
  db.exec('DELETE FROM schema_version WHERE version > 25');
  assert.equal(migrate(db), MIGRATIONS.length);
  assert.deepEqual(stored(db), ['2027-03-02T04:00:00.000Z', '2027-03-02T04:00:00.000Z', '2027-03-02T10:00:00.000Z',
    new Date('2027-03-02T10:00:00').toISOString(), '2027-03-02', '2027-03-02T10:00:00.000Z']);
});

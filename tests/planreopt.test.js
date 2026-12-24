import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../server/db.js';
import { seedCurriculum } from '../server/engine/curriculum.js';
import * as S from '../server/engine/services.js';
import { planToday } from '../server/engine/plan.js';
import { reoptimizePlan, getPlanSettings, setPlanSettings, DEFAULT_HOURS } from '../server/engine/planReopt.js';

const NOW = new Date('2026-12-08T17:00:00Z');
const add = (d, n) => new Date(Date.parse(d + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);

// Plan days Dec 1 .. Feb 12 (exam day), 40 overdue rollover tasks from Dec 1-7 plus a few future ones.
function build() {
  const db = openDb(':memory:'); seedCurriculum(db);
  S.updateProfile(db, { exam_date: '2027-02-12' });
  const insD = db.prepare('INSERT INTO plan_day(date,dow,type,phase,note) VALUES (?,?,?,?,?)');
  for (let d = '2026-12-01'; d <= '2027-02-12'; d = add(d, 1)) insD.run(d, 'x', d === '2027-02-12' ? 'EXAM DAY' : 'STUDY', d === '2027-02-12' ? 'exam' : 'p', '');
  const insI = db.prepare('INSERT INTO plan_item(uid,date,idx,label,cat) VALUES (?,?,?,?,?)');
  let n = 0;
  for (let i = 0; i < 40; i++) {
    const date = add('2026-12-01', i % 7);
    if (i % 2) insI.run('u' + n, date, n, `AAMC QPack ${i}`, 'cars'); else insI.run('u' + n, date, n, `Anki: deck ${i}`, 'anki');
    n++;
  }
  insI.run('uw1', '2026-12-20', 0, 'UWorld: 40 Qs timed', 'uworld');
  insI.run('rd1', '2026-12-21', 0, 'Chapter video: Gen Chem', 'read');
  insI.run('fl1', '2027-02-05', 0, 'AAMC FL 1', 'fl');
  insI.run('ex', '2027-02-12', 0, 'Exam', 'fl');
  return db;
}
const snapshot = db => JSON.stringify(db.prepare('SELECT * FROM plan_item ORDER BY id').all()) + JSON.stringify(db.prepare('SELECT * FROM plan_day ORDER BY date').all()) + JSON.stringify(db.prepare('SELECT * FROM plan_setting').all());

test('hours settings: defaults, per-weekday edit, validation', () => {
  const db = build();
  assert.deepEqual(getPlanSettings(db).hours, DEFAULT_HOURS);
  const s = setPlanSettings(db, { hours: { sat: 8, mon: 2 } });
  assert.equal(s.hours[6], 8); assert.equal(s.hours[1], 2); assert.equal(s.hours[2], 4); // untouched days keep their value
  assert.throws(() => setPlanSettings(db, { hours: [1, 2, 3] }), /7 entries/);
  assert.throws(() => setPlanSettings(db, { hours: [1, 2, 3, 4, 5, 6, 40] }), /0-16/);
});

test('40 overdue rollover tasks are re-packed inside the daily hours budget; nothing is deleted', () => {
  const db = build();
  const before = db.prepare('SELECT count(*) n FROM plan_item').get().n;
  const r = reoptimizePlan(db, { now: NOW });
  assert.equal(db.prepare('SELECT count(*) n FROM plan_item').get().n, before);
  assert.equal(r.today, '2026-12-08');
  assert.ok(r.moved + r.dropped + r.kept >= 40);
  assert.equal(r.before.overdue_items, 40); assert.equal(r.after.overdue_items, 0);
  // no active/rescheduled day exceeds its budget
  const hours = S.getProfile(db) && getPlanSettings(db).hours;
  for (const d of r.days) assert.ok(d.planned_minutes <= d.budget_minutes || d.date === '2027-02-05' /* an 8h full-length is bigger than the day by itself */, `${d.date} ${d.planned_minutes} > ${d.budget_minutes}`);
  const open = db.prepare("SELECT date, count(*) n FROM plan_item WHERE done_at IS NULL AND status != 'dropped' AND date >= '2026-12-08' GROUP BY date").all();
  assert.ok(open.length > 5 && hours.length === 7);
  assert.equal(db.prepare("SELECT count(*) n FROM plan_item WHERE date < '2026-12-08' AND done_at IS NULL AND status='active'").get().n, 0);
  // moved items remember origin
  const mv = db.prepare("SELECT * FROM plan_item WHERE status='rescheduled'").all();
  assert.ok(mv.length > 0 && mv.every(i => i.orig_date && i.date !== i.orig_date));
  // second run is stable
  const r2 = reoptimizePlan(db, { now: NOW });
  assert.equal(r2.moved, 0); assert.equal(r2.dropped, 0);
});

test('December holds only QPack/Anki, UWorld goes to January, exam day untouched, AAMC expiry note without invented dates', () => {
  const db = build();
  const r = reoptimizePlan(db, { now: NOW });
  const dec = db.prepare("SELECT cat, label FROM plan_item WHERE date BETWEEN '2026-12-08' AND '2026-12-31' AND status != 'dropped'").all();
  assert.ok(dec.length > 0);
  for (const i of dec) assert.ok(i.cat === 'anki' || /qpack/i.test(i.label), `${i.cat} ${i.label} in December`);
  const uw = db.prepare("SELECT * FROM plan_item WHERE uid='uw1'").get();
  assert.equal(uw.status, 'rescheduled'); assert.ok(uw.date >= '2027-01-01' && uw.date <= '2027-01-31');
  const rd = db.prepare("SELECT * FROM plan_item WHERE uid='rd1'").get();
  assert.equal(rd.status, 'rescheduled'); assert.ok(rd.date >= '2027-02-01' && rd.date <= '2027-02-11'); // reading is not allowed before the Feb review window
  assert.equal(db.prepare("SELECT status, date FROM plan_item WHERE uid='ex'").get().date, '2027-02-12');
  assert.equal(r.notes[0].code, 'aamc_expiry_unknown'); assert.equal(r.notes[0].date, null);
  // a recorded AAMC expiry is quoted and constrains QPacks
  db.prepare("INSERT INTO resource(provider,name,kind,expires_on) VALUES ('AAMC','QPacks','qbank','2026-12-20')").run();
  const r3 = reoptimizePlan(db, { now: NOW, dryRun: true });
  assert.equal(r3.notes[0].date, '2026-12-20');
});

test('dry run reports the plan but writes nothing; too little time drops the lowest priority, history kept', () => {
  const db = build();
  const snap = snapshot(db);
  const dry = reoptimizePlan(db, { now: NOW, dryRun: true });
  assert.equal(dry.dry_run, true); assert.ok(dry.moved > 0);
  assert.equal(snapshot(db), snap);
  setPlanSettings(db, { hours: [1, 0, 0, 0, 0, 0, 1] });
  const tight = reoptimizePlan(db, { now: NOW });
  assert.ok(tight.dropped > 0);
  assert.equal(db.prepare("SELECT count(*) n FROM plan_item WHERE status='dropped'").get().n, tight.dropped);
  assert.equal(planToday(db, '/nonexistent', NOW).dropped_count, tight.dropped); // dropped items leave the checklist but stay stored
  for (const d of tight.days) assert.ok(d.planned_minutes <= Math.max(d.budget_minutes, 60) || tight.full_length_dates.includes(d.date)); // a full-length is longer than any budget
});

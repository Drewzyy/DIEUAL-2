import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../server/db.js';
import { seedCurriculum } from '../server/engine/curriculum.js';
import * as S from '../server/engine/services.js';
import { buildReport } from '../server/engine/reports.js';

const fresh = () => { const db = openDb(':memory:'); seedCurriculum(db); return db; };
const NOW = new Date('2026-12-03T15:00:00Z'); // week = Nov 27 - Dec 3, previous week = Nov 20 - Nov 26
const at = (day, h = 12) => `${day}T${String(h).padStart(2, '0')}:00:00Z`;
const att = (db, day, concept, correct, extra = {}) => S.recordAttempt(db, { source: 'manual', concept_id: concept, correct, confidence: extra.confidence ?? 3, seconds: extra.seconds, attempted_at: at(day, extra.h), error_categories: extra.cats });

test('empty database: every section says what is missing and nothing is invented', () => {
  const r = buildReport(fresh(), { now: NOW });
  assert.equal(r.enough_data, false); assert.ok(r.summary_note);
  assert.equal(r.questions.n, 0); assert.equal(r.questions.accuracy, null); assert.equal(r.questions.delta, null); assert.match(r.questions.note, /Only 0 questions/);
  assert.equal(r.time.any, false); assert.equal(r.plan.pct, null); assert.match(r.plan.note, /No plan imported/);
  assert.equal(r.anki.retention, null); assert.match(r.anki.note, /No Anki/);
  assert.deepEqual(r.concepts.improving, []); assert.match(r.concepts.note, /Not enough/);
  assert.match(r.full_lengths.note, /No full-length/);
  assert.equal(r.questions.weekly.length, 8);
  assert.throws(() => buildReport(fresh(), { period: 'year' }), /week or month/);
  assert.throws(() => buildReport(fresh(), { end: 'nope' }), /YYYY/);
});

test('questions: accuracy by section and week, trend vs previous period, and the minimum-sample rule', () => {
  const db = fresh();
  // previous week: 10 on BB (enzyme-inhibition), 4 correct. This week: 10 on BB, 7 correct; 5 on PS (operant-conditioning), 5 correct
  for (let i = 0; i < 10; i++) att(db, '2026-11-22', 'enzyme-inhibition', i < 4, { seconds: 60 });
  for (let i = 0; i < 10; i++) att(db, '2026-12-01', 'enzyme-inhibition', i < 7, { seconds: 90 });
  for (let i = 0; i < 5; i++) att(db, '2026-12-02', 'operant-conditioning', true, { seconds: 30 });
  const r = buildReport(db, { now: NOW }), q = r.questions;
  assert.equal(q.n, 15); assert.equal(q.k, 12); assert.ok(Math.abs(q.accuracy - 0.8) < 1e-9);
  assert.equal(q.prev.n, 10); assert.ok(Math.abs(q.delta - (0.8 - 0.4)) < 1e-9);
  const bb = q.by_section.find(s => s.section === 'BB'), ps = q.by_section.find(s => s.section === 'PS');
  assert.equal(bb.n, 10); assert.ok(Math.abs(bb.delta - 0.3) < 1e-9); assert.equal(bb.avg_seconds, 90);
  assert.equal(ps.n, 5); assert.equal(ps.delta, null, 'PS has no previous attempts, so no delta');
  const last = q.weekly.at(-1), before = q.weekly.at(-2);
  assert.equal(last.n, 15); assert.equal(before.n, 10); assert.equal(last.by_section.PS.n, 5);
  assert.equal(r.time.question_minutes, Math.round((10 * 90 + 5 * 30) / 60));
  // month covers both weeks, previous 30 days empty
  const m = buildReport(db, { period: 'month', now: NOW });
  assert.equal(m.questions.n, 25); assert.equal(m.questions.delta, null); assert.match(m.questions.note, /previous period/);
  // an earlier window via `end`
  assert.equal(buildReport(db, { end: '2026-11-26', now: NOW }).questions.n, 10);
});

test('time studied: focus sessions, no summing of overlapping measures', () => {
  const db = fresh();
  S.saveSession(db, { started_at: at('2026-12-02', 9), ended_at: at('2026-12-02', 9).replace('09:00', '09:45'), completed: true });
  S.saveSession(db, { started_at: at('2026-11-25', 9), ended_at: at('2026-11-25', 9).replace('09:00', '09:30'), completed: true });
  S.saveSession(db, { started_at: at('2026-12-02', 14) }); // never ended: not counted
  const t = buildReport(db, { now: NOW }).time;
  assert.equal(t.focus_minutes, 45); assert.equal(t.prev_focus_minutes, 30); assert.equal(t.focus_sessions, 1); assert.equal(t.any, true);
  assert.equal(t.total_minutes, undefined);
});

test('plan completion counts only scheduled, non-life items in the period', () => {
  const db = fresh();
  db.exec(`INSERT INTO plan_day(date,dow,type,phase) VALUES ('2026-12-01','Tue','study','P1'),('2026-12-02','Wed','study','P1'),('2026-11-25','Wed','study','P1')`);
  const ins = db.prepare('INSERT INTO plan_item(uid,date,idx,label,cat,done_at) VALUES (?,?,?,?,?,?)');
  ins.run('a', '2026-12-01', 0, 'one', 'anki', '2026-12-01T10:00:00Z'); ins.run('b', '2026-12-01', 1, 'two', 'uworld', null);
  ins.run('c', '2026-12-02', 0, 'three', 'cars', '2026-12-02T10:00:00Z'); ins.run('d', '2026-12-02', 1, 'lunch', 'life', null);
  ins.run('e', '2026-11-25', 0, 'prev', 'cars', '2026-11-25T10:00:00Z');
  const p = buildReport(db, { now: NOW }).plan;
  assert.equal(p.total, 3); assert.equal(p.done, 2); assert.ok(Math.abs(p.pct - 2 / 3) < 1e-9); assert.equal(p.prev.total, 1); assert.equal(p.note, null);
});

test('Anki retention: review answers only, with a minimum sample', () => {
  const db = fresh();
  const ins = db.prepare('INSERT INTO flashcard_review(anki_review_id,anki_card_id,reviewed_at,ease,review_type,time_ms) VALUES (?,?,?,?,?,?)');
  let id = 1;
  for (let i = 0; i < 30; i++) ins.run(id++, 1, at('2026-12-01'), i < 27 ? 3 : 1, 1, 8000); // 27/30 = 90%
  for (let i = 0; i < 25; i++) ins.run(id++, 1, at('2026-11-24'), i < 20 ? 3 : 1, 1, 8000); // 80%
  ins.run(id++, 1, at('2026-12-01'), 1, 0, 8000); // learning step: excluded from retention
  const a = buildReport(db, { now: NOW }).anki;
  assert.equal(a.n, 30); assert.ok(Math.abs(a.retention - 0.9) < 1e-9); assert.ok(Math.abs(a.delta - 0.1) < 1e-9); assert.equal(a.reviews_all_types, 31);
  assert.equal(a.weekly.at(-1).n, 30); assert.equal(a.note, null);
  const db2 = fresh(); ins.run; db2.prepare('INSERT INTO flashcard_review(anki_review_id,anki_card_id,reviewed_at,ease,review_type) VALUES (1,1,?,3,1)').run(at('2026-12-01'));
  assert.match(buildReport(db2, { now: NOW }).anki.note, /Only 1 review/);
});

test('error categories shift between periods; undiagnosed misses are called out, not guessed', () => {
  const db = fresh();
  att(db, '2026-11-22', 'enzyme-inhibition', false, { cats: ['content_gap'] }); att(db, '2026-11-23', 'enzyme-inhibition', false, { cats: ['content_gap'] });
  att(db, '2026-12-01', 'enzyme-inhibition', false, { cats: ['timing'] }); att(db, '2026-12-02', 'enzyme-inhibition', false, { cats: ['timing', 'content_gap'] });
  att(db, '2026-12-02', 'enzyme-inhibition', false); // undiagnosed
  const e = buildReport(db, { now: NOW }).errors;
  const t = e.categories.find(c => c.category === 'timing'), g = e.categories.find(c => c.category === 'content_gap');
  assert.deepEqual([t.n, t.prev_n, t.delta], [2, 0, 2]); assert.deepEqual([g.n, g.prev_n, g.delta], [1, 2, -1]);
  assert.equal(e.categories[0].category, 'timing'); assert.equal(e.undiagnosed_in_period, 1);
  const none = buildReport(fresh(), { now: NOW }).errors; assert.equal(none.categories.length, 0);
});

test('concepts are classified improving / stagnating / declining from attempts, with concept_state recall alongside', () => {
  const db = fresh();
  // earlier history (before Nov 27), then this week
  const hist = (day, c, pattern) => pattern.forEach(ok => att(db, day, c, ok));
  hist('2026-11-10', 'enzyme-inhibition', [false, false, false, true]); hist('2026-12-01', 'enzyme-inhibition', [true, true, true, true]);     // 25% -> 100% improving
  hist('2026-11-10', 'operant-conditioning', [true, true, true, true]); hist('2026-12-01', 'operant-conditioning', [false, false, true, false]); // 100% -> 25% declining
  hist('2026-11-10', 'mendelian-inheritance', [true, false, true, false]); hist('2026-12-01', 'mendelian-inheritance', [true, false, false, true]); // 50% -> 50% stagnating, stuck_low
  hist('2026-12-01', 'dna-replication', [true, true]); // no earlier attempts: not classified
  const c = buildReport(db, { now: NOW }).concepts;
  assert.deepEqual(c.improving.map(x => x.concept_id), ['enzyme-inhibition']);
  assert.deepEqual(c.declining.map(x => x.concept_id), ['operant-conditioning']);
  assert.deepEqual(c.stagnating.map(x => x.concept_id), ['mendelian-inheritance']);
  assert.equal(c.stagnating[0].stuck_low, true); assert.equal(c.classified, 3); assert.equal(c.insufficient, 1);
  assert.ok(c.improving[0].recall > 0 && c.improving[0].recall <= 1, 'recall comes from concept_state');
  assert.equal(c.note, null);
});

test('full-length scores: in-period list and change vs the previous exam', () => {
  const db = fresh();
  S.saveExam(db, { taken_on: '2026-11-01', provider: 'AAMC', name: 'FL1', total: 500 });
  S.saveExam(db, { taken_on: '2026-12-02', provider: 'AAMC', name: 'FL2', total: 507, cp: 126, cars: 125, bb: 128, ps: 128 });
  const f = buildReport(db, { now: NOW }).full_lengths;
  assert.equal(f.in_period.length, 1); assert.deepEqual(f.latest_delta, { total: 7, from: '2026-11-01', from_total: 500 }); assert.equal(f.note, null);
  const old = buildReport(db, { end: '2026-11-20', now: NOW }).full_lengths;
  assert.equal(old.in_period.length, 0); assert.match(old.note, /No full-length in this period/);
});

test('performance view: accuracy by topic with sample flag, and full-length totals over time', () => {
  const db = fresh();
  for (let i = 0; i < 6; i++) att(db, '2026-12-01', 'enzyme-inhibition', i < 3);
  att(db, '2026-12-02', 'operant-conditioning', true);
  const q = buildReport(db, { now: NOW }).questions;
  const enz = q.by_topic.find(t => t.n === 6), op = q.by_topic.find(t => t.n === 1);
  assert.ok(enz && op, 'both topics listed'); assert.equal(enz.section, 'BB'); assert.equal(enz.k, 3); assert.equal(enz.enough, true); assert.equal(op.enough, false);
  assert.equal(q.by_topic[0], enz, 'sorted by volume');
  db.prepare("INSERT INTO exam (taken_on, provider, name, total) VALUES ('2026-11-01','AAMC','FL1',500),('2026-11-20','AAMC','FL2',506),('2026-11-25','AAMC','FL3',NULL)").run();
  const fl = buildReport(db, { now: NOW }).full_lengths;
  assert.deepEqual(fl.series.map(e => e.total), [500, 506], 'only scored exams, oldest first');
});

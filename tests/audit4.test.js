import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDb, migrate, MIGRATIONS, setMeta, getMeta } from '../server/db.js';
import { seedCurriculum } from '../server/engine/curriculum.js';
import * as S from '../server/engine/services.js';
import * as PX from '../server/engine/practiceExam.js';
import { listGenerated } from '../server/engine/generator.js';
import { writeSyncFile, importSyncFiles, syncStatus, deviceInfo, parseSyncFile, SYNC_DIR } from '../server/engine/sync.js';

const tmp = p => fs.mkdtempSync(path.join(os.tmpdir(), p));
const dev = () => { const db = openDb(':memory:'); seedCurriculum(db); return db; };
const n = (db, sql, ...a) => db.prepare(sql).get(...a).n;
const sync = (db, v) => { importSyncFiles(db, v, { force: true }); writeSyncFile(db, v); };
const log = (db, ext) => S.recordAttempt(db, { source: 'uworld', external_id: ext, concept_id: 'titration', correct: true, confidence: 4 });
const has = (db, ext) => n(db, 'SELECT count(*) n FROM question_record WHERE external_id=?', ext);
const fileOf = (db, v) => path.join(v, SYNC_DIR, `${deviceInfo(db).id}.md`);

test('a copied data folder takes a new id, both sides converge and nothing is overwritten', () => {
  const v = tmp('v-'), dir = tmp('data-');
  let a = openDb(path.join(dir, 'a.sqlite')); seedCurriculum(a);
  const c = dev();
  log(a, 'shared'); sync(a, v); a.close();
  fs.copyFileSync(path.join(dir, 'a.sqlite'), path.join(dir, 'b.sqlite'));
  a = openDb(path.join(dir, 'a.sqlite'));
  const b = openDb(path.join(dir, 'b.sqlite')), original = deviceInfo(a).id;
  assert.equal(deviceInfo(b).id, original);

  log(b, 'b1'); sync(b, v);
  log(a, 'a1'); sync(a, v);
  assert.equal(has(a, 'b1'), 1, 'the copy was read, not ignored');
  assert.notEqual(deviceInfo(a).id, original);
  assert.match(syncStatus(a, v).warning, /copied data folder/);
  assert.equal(syncStatus(a, v).others.length, 1);
  assert.ok(fs.existsSync(fileOf(b, v)) && fs.existsSync(fileOf(a, v)));

  // later writes from the copy, under the old id, keep arriving
  log(b, 'b2'); sync(b, v); sync(a, v); sync(c, v);
  for (const db of [a, b, c]) for (const q of ['shared', 'a1', 'b1', 'b2']) assert.equal(has(db, q), 1, q);
  assert.equal(deviceInfo(b).id, original, 'only one of the two moves');
  for (const db of [a, b, c]) assert.equal(S.streakInfo(db).xp, S.streakInfo(c).xp);
  a.close(); b.close();
});

test('writing before ever importing still does not overwrite a file another folder put under our id', () => {
  const v = tmp('v-'), a = dev(), b = dev();
  setMeta(b, 'device_id', deviceInfo(a).id);
  log(b, 'b1'); writeSyncFile(b, v);
  const theirs = fileOf(b, v), before = fs.readFileSync(theirs, 'utf8');
  writeSyncFile(a, v);
  assert.equal(fs.readFileSync(theirs, 'utf8'), before);
  assert.notEqual(deviceInfo(a).id, deviceInfo(b).id);
});

test('an older copy of our own file, or one from an older version, does not change our id', () => {
  const v = tmp('v-'), a = dev();
  writeSyncFile(a, v);
  const file = fileOf(a, v), older = fs.readFileSync(file, 'utf8'), id = deviceInfo(a).id;
  log(a, 'a1'); writeSyncFile(a, v);
  for (const text of [older, older.replace(/^nonce: .*\n/m, '')]) {
    fs.writeFileSync(file, text); sync(a, v);
    assert.equal(deviceInfo(a).id, id);
    assert.equal(syncStatus(a, v).warning, null);
  }
});

test('a restored older file does not take XP away, and an empty ledger changes nothing', () => {
  const v = tmp('v-'), a = dev(), c = dev();
  log(a, 'a1'); writeSyncFile(a, v); importSyncFiles(c, v);
  const file = fileOf(a, v), stale = fs.readFileSync(file, 'utf8');
  log(a, 'a2'); writeSyncFile(a, v); importSyncFiles(c, v, { force: true });
  const xp = S.streakInfo(c).xp;
  assert.equal(xp, S.streakInfo(a).xp);
  fs.writeFileSync(file, stale); importSyncFiles(c, v, { force: true });
  assert.equal(S.streakInfo(c).xp, xp);
  // a newer file whose ledger is empty or missing
  const snap = parseSyncFile(stale);
  for (const [at, ledger] of [['2099-01-01T00:00:00.000Z', []], ['2099-01-02T00:00:00.000Z', undefined]]) {
    fs.writeFileSync(file, stale.replace(/```json\n[\s\S]*?\n```/, () => '```json\n' + JSON.stringify({ ...snap, exported_at: at, xp: ledger }) + '\n```'));
    importSyncFiles(c, v, { force: true });
    assert.equal(S.streakInfo(c).xp, xp);
  }
});

test('exported_at keeps increasing when the clock was set back', () => {
  const v = tmp('v-'), a = dev();
  setMeta(a, 'sync_last_export', '2099-01-01T00:00:00.000Z');
  writeSyncFile(a, v);
  assert.equal(parseSyncFile(fs.readFileSync(fileOf(a, v), 'utf8')).exported_at, '2099-01-01T00:00:00.001Z');
});

const addGen = (db, stem) => {
  const id = Number(db.prepare(`INSERT INTO generated_question(concept_id,mode,difficulty,stem,choices,status) VALUES ('titration','discrete',2,?,'{"A":"w","B":"x","C":"y","D":"z"}','verified')`).run(stem).lastInsertRowid);
  db.prepare("INSERT INTO generated_answer_key(question_id,answer,explanation,distractor_notes) VALUES (?,'A','because','{}')").run(id);
  return id;
};
const answerSet = (db, choice) => {
  const set = PX.buildSet(db, { concept_ids: ['titration'], count: 1 });
  PX.saveItem(db, set.id, 0, { choice, confidence: 4 });
  PX.finishSet(db, set.id);
};

test('generated question #1 from two devices stays two questions', () => {
  const v = tmp('v-'), d = dev(), e = dev();
  assert.equal(addGen(d, 'invented stem from D'), 1);
  assert.equal(addGen(e, 'invented stem from E'), 1);
  answerSet(d, 'B'); answerSet(e, 'A');
  sync(d, v); sync(e, v); sync(d, v);
  for (const db of [d, e]) {
    assert.deepEqual(listGenerated(db).map(g => [g.stem, g.attempts]).sort(), [['invented stem from D', 1], ['invented stem from E', 1]]);
    const rows = db.prepare(`SELECT g.stem, a.correct FROM question_record q JOIN question_attempt a ON a.question_id=q.id JOIN generated_question g ON g.uid=q.external_id ORDER BY g.stem`).all();
    assert.deepEqual(rows.map(r => [r.stem, r.correct]), [['invented stem from D', 0], ['invented stem from E', 1]]);
  }
});

test('one synced generated question answered on both devices stays one record', () => {
  const v = tmp('v-'), a = dev(), b = dev();
  addGen(a, 'invented shared stem'); sync(a, v); sync(b, v);
  answerSet(a, 'A'); answerSet(b, 'B');
  sync(a, v); sync(b, v); sync(a, v);
  for (const db of [a, b]) {
    assert.equal(n(db, "SELECT count(*) n FROM question_record WHERE source='generated'"), 1);
    assert.equal(listGenerated(db)[0].attempts, 2);
  }
});

test('a numbered generated record from an older version is never matched by its number', () => {
  const v = tmp('v-'), a = dev(), b = dev();
  S.recordAttempt(a, { source: 'generated', external_id: '1', concept_id: 'titration', correct: true });
  S.recordAttempt(b, { source: 'generated', external_id: '1', concept_id: 'titration', correct: false });
  sync(a, v);
  assert.ok(importSyncFiles(b, v, { force: true }).every(r => !r.error));
  assert.equal(n(b, "SELECT count(*) n FROM question_record WHERE source='generated'"), 2);
  assert.equal(n(b, 'SELECT count(*) n FROM question_attempt'), 2);
});

test('migration 25 re-keys only the numbered records it can attribute', async () => {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON; CREATE TABLE schema_version (version INTEGER NOT NULL)');
  for (let v = 0; v < 24; v++) { db.exec(MIGRATIONS[v]); db.prepare('INSERT INTO schema_version VALUES (?)').run(v + 1); }
  seedCurriculum(db);
  for (const stem of ['one', 'two', 'three']) addGen(db, stem);
  db.exec(`UPDATE generated_question SET created_at='2026-11-01 00:00:00'`);
  const uid = id => db.prepare('SELECT uid FROM generated_question WHERE id=?').get(id).uid;
  const rec = (ext, concept, key, at = '2026-11-02T00:00:00.000Z') => {
    const q = Number(db.prepare("INSERT INTO question_record(source,external_id,concept_id,updated_at) VALUES ('generated',?,?,'2026-11-02T00:00:00.000Z')").run(ext, concept).lastInsertRowid);
    return { q, a: Number(db.prepare('INSERT INTO question_attempt(question_id,attempted_at,correct,correct_answer) VALUES (?,?,1,?)').run(q, at, key).lastInsertRowid) };
  };
  const own = rec('1', 'titration', 'A');
  const otherConcept = rec('2', 'enzyme-inhibition', 'A'); // another device's #2
  const otherKey = rec('3', 'titration', 'C'); // another device's #3
  // recorded here by a practice set: the link wins over the number
  const linked = rec('9', 'titration', 'A');
  const set = Number(db.prepare("INSERT INTO exam_set(title,status,timed,question_total,created_at) VALUES ('s','finished',0,1,'2026-11-02')").run().lastInsertRowid);
  db.prepare('INSERT INTO exam_set_item(set_id,idx,generated_id,concept_id,attempt_id) VALUES (?,0,2,?,?)').run(set, 'titration', linked.a);
  const taken = rec('2000', 'titration', 'A'); // also links to question two: must not break the unique key
  db.prepare('INSERT INTO exam_set_item(set_id,idx,generated_id,concept_id,attempt_id) VALUES (?,1,2,?,?)').run(set, 'titration', taken.a);
  const stamped = db.prepare('SELECT updated_at FROM question_record WHERE id=?').get(own.q).updated_at;
  await new Promise(r => setTimeout(r, 5));
  migrate(db);
  assert.equal(db.prepare('SELECT external_id FROM question_record WHERE id=?').get(taken.q).external_id, '2000');
  const row = r => db.prepare('SELECT external_id, updated_at FROM question_record WHERE id=?').get(r.q);
  assert.equal(row(own).external_id, uid(1));
  assert.equal(row(linked).external_id, uid(2));
  assert.equal(row(otherConcept).external_id, '2');
  assert.equal(row(otherKey).external_id, '3');
  assert.equal(row(own).updated_at, stamped, 'not a newer edit');
  await new Promise(r => setTimeout(r, 5));
  db.prepare("UPDATE question_record SET stem_note='x' WHERE id=?").run(own.q);
  assert.notEqual(row(own).updated_at, stamped, 'the touch trigger is back');
});

test('two devices both named MacBook stay two devices: a name never makes a file ours', () => {
  const v = tmp('v-'), mine = dev(), other = dev();
  for (const db of [mine, other]) setMeta(db, 'device_name', 'MacBook');
  setMeta(mine, 'device_host', 'MacBook'); // left by an older build
  const id = deviceInfo(other).id;
  mine.prepare('INSERT INTO sync_device(device,name) VALUES (?,?)').run(id, 'MacBook');
  mine.prepare("INSERT INTO xp_event(occurred_at,kind,points,ref) VALUES ('2026-11-01','k',4,?)").run(`old-attempt:7@${id}`);
  deviceInfo(mine);
  assert.ok(!getMeta(mine, 'device_ids').includes(id));
  assert.equal(n(mine, 'SELECT count(*) n FROM sync_device WHERE device=?', id), 1);
  assert.equal(n(mine, 'SELECT count(*) n FROM xp_event'), 1);
  log(other, 'o1'); writeSyncFile(other, v); sync(mine, v);
  assert.equal(has(mine, 'o1'), 1);
  assert.deepEqual(syncStatus(mine, v).others.map(o => o.device), [id]);
});

test('a file carrying a nonce we wrote is ours even when its id is not on record', () => {
  const v = tmp('v-'), a = dev();
  log(a, 'a1'); writeSyncFile(a, v);
  const old = deviceInfo(a).id;
  setMeta(a, 'device_id', 'eeeeeeeeeeee'); setMeta(a, 'device_ids', '[]');
  a.prepare('INSERT INTO sync_device(device,name) VALUES (?,?)').run(old, 'x');
  assert.deepEqual(importSyncFiles(a, v, { force: true }), []);
  assert.ok(getMeta(a, 'device_ids').includes(old));
  assert.deepEqual(syncStatus(a, v).others, []);
});

test('after our id changes, a file left under the old id is labelled until something writes it again', () => {
  const v = tmp('v-'), a = dev();
  writeSyncFile(a, v);
  const old = deviceInfo(a).id, file = fileOf(a, v);
  setMeta(a, 'sync_nonces', '[]'); // a restored backup no longer knows what it wrote
  sync(a, v);
  const now = deviceInfo(a).id;
  assert.notEqual(now, old);
  assert.deepEqual(syncStatus(a, v).others.map(o => [o.device, o.old_id]), [[old, true]]);
  const later = new Date(Date.now() + 60000).toISOString();
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/"exported_at":"[^"]+"/, `"exported_at":"${later}"`));
  importSyncFiles(a, v, { force: true });
  assert.deepEqual(syncStatus(a, v).others.map(o => [o.device, o.old_id]), [[old, undefined]]);
});

test('an unreadable entry is reported and the other files still import', () => {
  const v = tmp('v-'), a = dev(), b = dev();
  log(a, 'a1'); writeSyncFile(a, v);
  fs.mkdirSync(path.join(v, SYNC_DIR, '0bad.md'));
  const rep = importSyncFiles(b, v, { force: true });
  assert.ok(rep.some(r => r.file === '0bad.md' && r.error));
  assert.equal(has(b, 'a1'), 1);
  // the same under our own id: nothing is written over what cannot be read
  fs.mkdirSync(fileOf(b, v));
  assert.throws(() => writeSyncFile(b, v));
});

test('an id an earlier build wrongly recorded as ours is imported once that device writes a nonce', () => {
  const v = tmp('v-'), mine = dev(), other = dev();
  const id = deviceInfo(other).id;
  deviceInfo(mine);
  setMeta(mine, 'device_ids', JSON.stringify([...JSON.parse(getMeta(mine, 'device_ids')), id]));
  log(other, 'o1'); writeSyncFile(other, v);
  importSyncFiles(mine, v, { force: true });
  assert.equal(has(mine, 'o1'), 1);
  assert.deepEqual(syncStatus(mine, v).others.map(o => o.device), [id]);
});

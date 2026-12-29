import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../server/db.js';
import { seedCurriculum } from '../server/engine/curriculum.js';
import * as S from '../server/engine/services.js';
import { writeSyncFile, importSyncFiles, mergeSnapshot, deviceInfo, SYNC_DIR } from '../server/engine/sync.js';
import { indexVault } from '../server/engine/vault.js';
import { addPlanItem, removePlanItem, editPlanItem } from '../server/engine/plan.js';

const dev = () => { const db = openDb(':memory:'); seedCurriculum(db); return db; };
const vault = () => fs.mkdtempSync(path.join(os.tmpdir(), 'syncvault-'));
const roundTrip = (v, a, b) => { writeSyncFile(a, v); writeSyncFile(b, v); importSyncFiles(a, v, { force: true }); importSyncFiles(b, v, { force: true }); };

test('two devices converge on attempts, misses, exams, resources, profile', () => {
  const v = vault(), pc = dev(), laptop = dev();
  assert.notEqual(deviceInfo(pc).id, deviceInfo(laptop).id);
  S.updateProfile(pc, { exam_date: '2027-04-24', target_score: 518 });
  const miss = S.recordAttempt(pc, { source: 'uworld', external_id: '100', concept_id: 'enzyme-inhibition', correct: false, confidence: 3, attempted_at: '2026-11-20T10:00:00Z', error_categories: ['content_gap'] });
  S.saveResource(pc, { provider: 'UWorld', name: 'Qbank', total_items: 2900, completed_items: 100 });
  S.recordAttempt(laptop, { source: 'aamc', external_id: 'SB1-5', concept_id: 'titration', correct: true, confidence: 4, attempted_at: '2026-11-21T09:00:00Z' });
  S.saveExam(laptop, { taken_on: '2026-11-22', provider: 'AAMC', total: 508 });
  roundTrip(v, pc, laptop);
  for (const db of [pc, laptop]) {
    assert.equal(db.prepare('SELECT count(*) n FROM question_attempt').get().n, 2);
    assert.equal(db.prepare('SELECT count(*) n FROM exam').get().n, 1);
    assert.equal(db.prepare('SELECT count(*) n FROM resource').get().n, 1);
    assert.equal(S.getProfile(db).target_score, 518);
    assert.deepEqual(S.listMissed(db).find(x => x.kind === 'wrong').categories, ['content_gap']);
    assert.ok(db.prepare("SELECT 1 FROM concept_state WHERE concept_id='enzyme-inhibition'").get(), 'concept state rebuilt');
  }
  // idempotent: syncing again adds nothing
  roundTrip(v, pc, laptop);
  assert.equal(laptop.prepare('SELECT count(*) n FROM question_attempt').get().n, 2);
  // newest edit wins: diagnose on laptop, it reaches pc
  const lid = S.listMissed(laptop).find(x => x.kind === 'wrong').id;
  S.reviewMissed(laptop, lid, { why_wrong: 'forgot Km rule', corrected_understanding: 'competitive raises Km', categories: ['content_gap', 'misreading'] });
  roundTrip(v, pc, laptop);
  const m = S.listMissed(pc).find(x => x.id === miss.missed_id);
  assert.equal(m.status, 'reviewed'); assert.equal(m.why_wrong, 'forgot Km rule'); assert.deepEqual(m.categories.sort(), ['content_gap', 'question_comprehension']);
});

test('resource deletion propagates by tombstone and is not resurrected', () => {
  const v = vault(), a = dev(), b = dev();
  const id = S.saveResource(a, { provider: 'Blueprint', name: 'FLs', total_items: 5 });
  roundTrip(v, a, b);
  assert.equal(b.prepare('SELECT count(*) n FROM resource').get().n, 1);
  a.prepare('DELETE FROM resource WHERE id=?').run(id);
  roundTrip(v, a, b);
  for (const db of [a, b]) assert.equal(db.prepare('SELECT count(*) n FROM resource').get().n, 0);
});

test('same qbank question logged on two devices stays one question; XP never double counts', () => {
  const v = vault(), a = dev(), b = dev();
  S.recordAttempt(a, { source: 'uworld', external_id: '42', concept_id: 'titration', correct: true, confidence: 4 });
  S.recordAttempt(b, { source: 'uworld', external_id: '42', concept_id: 'titration', correct: false, confidence: 2 });
  roundTrip(v, a, b); roundTrip(v, a, b);
  for (const db of [a, b]) {
    assert.equal(db.prepare("SELECT count(*) n FROM question_record WHERE external_id='42'").get().n, 1);
    assert.equal(db.prepare('SELECT count(*) n FROM question_attempt').get().n, 2);
  }
  assert.equal(S.streakInfo(a).xp, S.streakInfo(b).xp);
});

test('sync files are excluded from the knowledge index and corrupt files are reported, not fatal', () => {
  const v = vault(), a = dev();
  writeSyncFile(a, v);
  fs.writeFileSync(path.join(v, SYNC_DIR, 'broken.md'), 'garbage');
  const rep = importSyncFiles(a, v, { force: true });
  assert.match(rep[0].error, /no data block/);
  assert.equal(indexVault(a, v).indexed, 0);
});

test('a newly installed device never overwrites an existing profile with defaults', () => {
  const v = vault(), pc = dev();
  S.updateProfile(pc, { exam_date: '2027-04-24', daily_hours: 6, theme: 'dark' });
  writeSyncFile(pc, v);
  const fresh = dev(); // installed later: its default profile row is newer by wall clock
  roundTrip(v, pc, fresh);
  for (const db of [pc, fresh]) { const p = S.getProfile(db); assert.equal(p.daily_hours, 6); assert.equal(p.theme, 'dark'); assert.equal(p.exam_date, '2027-04-24'); }
});

test('upgrading a populated v1 database: backup taken, uids filled and unique, profile kept, sync works', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { MIGRATIONS } = await import('../server/db.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'upgrade-')), file = path.join(dir, 'ascend.sqlite');
  const old = new DatabaseSync(file);
  old.exec('CREATE TABLE schema_version (version INTEGER NOT NULL)'); old.exec(MIGRATIONS[0]); old.exec('INSERT INTO schema_version VALUES (1)');
  old.exec(`UPDATE user_profile SET exam_date='2027-02-12', target_score=528, updated_at=datetime('now','+1 minute') WHERE id=1;
    INSERT INTO subject VALUES ('biochem','Biochemistry','BB'); INSERT INTO topic VALUES ('1A','biochem','BB',1,'Proteins');
    INSERT INTO concept(id,topic_id,subject_id,name) VALUES ('enzyme-inhibition','1A','biochem','Enzyme inhibition');
    INSERT INTO resource(provider,name,total_items) VALUES ('UWorld','Qbank',2900),('AAMC','Bundle',10);
    INSERT INTO question_record(source,external_id,concept_id) VALUES ('uworld','1','enzyme-inhibition');
    INSERT INTO question_attempt(question_id,correct,confidence,attempted_at) VALUES (1,0,3,'2026-11-01T10:00:00Z');
    INSERT INTO missed_review(attempt_id,why_wrong) VALUES (1,'x');`);
  old.close();
  const db = openDb(file); seedCurriculum(db);
  assert.ok(fs.readdirSync(path.join(dir, 'backups')).some(f => f.includes('pre-migration-v1')));
  const uids = db.prepare('SELECT uid FROM resource').all().map(r => r.uid);
  assert.equal(new Set(uids).size, 2); assert.ok(uids.every(u => /^[0-9a-f]{32}$/.test(u)));
  assert.ok(db.prepare('SELECT uid FROM question_attempt').get().uid);
  const p = S.getProfile(db); assert.equal(p.exam_date, '2027-02-12'); assert.equal(p.target_score, 528);
  const v = vault(), other = dev();
  roundTrip(v, db, other);
  assert.equal(other.prepare('SELECT count(*) n FROM resource').get().n, 2);
  assert.equal(S.getProfile(other).target_score, 528);
  assert.equal(S.listMissed(other)[0].why_wrong, 'x');
});

test('cloud-drive conflict copies (e.g. "abc123 (1).md") never double-count and own copies are ignored', () => {
  const v = vault(), pc = dev(), mac = dev();
  S.recordAttempt(pc, { source: 'uworld', external_id: '7', concept_id: 'titration', correct: false, confidence: 3 });
  writeSyncFile(pc, v); writeSyncFile(mac, v);
  const dir = path.join(v, SYNC_DIR), pcFile = deviceInfo(pc).id + '.md', macFile = deviceInfo(mac).id + '.md';
  fs.copyFileSync(path.join(dir, pcFile), path.join(dir, pcFile.replace('.md', ' (1).md')));   // Google Drive style
  fs.copyFileSync(path.join(dir, macFile), path.join(dir, macFile.replace('.md', '-conflict.md')));
  importSyncFiles(mac, v, { force: true }); importSyncFiles(pc, v, { force: true });
  assert.equal(mac.prepare('SELECT count(*) n FROM question_attempt').get().n, 1);
  assert.equal(pc.prepare('SELECT count(*) n FROM question_attempt').get().n, 1);
});

test('plan removals, moves and renames reach the other device; an older file cannot undo them', () => {
  const v = vault(), pc = dev(), laptop = dev();
  const day = n => new Date(Date.parse(S.today() + 'T00:00:00Z') + n * 864e5).toISOString().slice(0, 10);
  const ids = ['drop me', 'move me', 'rename me'].map(label => addPlanItem(pc, { date: day(1), label }).id);
  const uids = ids.map(id => pc.prepare('SELECT uid FROM plan_item WHERE id=?').get(id).uid);
  const on = (db, i) => db.prepare('SELECT date,label,status,orig_date,status_note,updated_at FROM plan_item WHERE uid=?').get(uids[i]);
  roundTrip(v, pc, laptop);
  assert.equal(on(laptop, 0).status, 'active');
  pc.prepare("UPDATE plan_item SET updated_at='2000-01-01T00:00:00.000Z'").run(); laptop.prepare("UPDATE plan_item SET updated_at='2000-01-01T00:00:00.000Z'").run();
  removePlanItem(pc, ids[0]);
  pc.prepare("INSERT INTO plan_day(date,dow,type,phase,note) VALUES (?,'','Study','other','')").run(day(5));
  pc.prepare("UPDATE plan_item SET date=?, status='rescheduled', orig_date=date, updated_at='2001-01-01T00:00:00.000Z' WHERE id=?").run(day(5), ids[1]);
  editPlanItem(pc, ids[2], { label: 'renamed' });
  roundTrip(v, pc, laptop);
  for (const i of [0, 1, 2]) assert.deepEqual(on(laptop, i), on(pc, i));
  assert.equal(on(laptop, 0).status, 'dropped'); assert.equal(on(laptop, 1).date, day(5)); assert.equal(on(laptop, 2).label, 'renamed');

  // an older version sends no status: its newer tick applies, the move stays
  const old = { device: 'old', plan_items: [{ uid: uids[1], date: day(1), idx: 1, label: 'move me', done_at: '2030-01-01T00:00:00.000Z', updated_at: '2030-01-01T00:00:00.000Z' }] };
  mergeSnapshot(laptop, old);
  assert.equal(on(laptop, 1).date, day(5)); assert.equal(on(laptop, 1).status, 'rescheduled');

  // a device that merged a removal before status was synced has the same time but still 'active': it converges now
  laptop.prepare("UPDATE plan_item SET status='active' WHERE uid=?").run(uids[0]);
  writeSyncFile(pc, v); importSyncFiles(laptop, v, { force: true });
  assert.equal(on(laptop, 0).status, 'dropped');
});

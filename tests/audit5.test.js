// Audit 5: delete + undo of a done item, duplicate sessions, old own sync files, tracker report counts. All records are invented.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../server/db.js';
import { seedCurriculum } from '../server/engine/curriculum.js';
import * as S from '../server/engine/services.js';
import { addPlanItem, removePlanItem, setItemDone } from '../server/engine/plan.js';
import { exportSnapshot, mergeSnapshot, importSyncFiles, syncStatus, deviceInfo, SYNC_DIR } from '../server/engine/sync.js';

const dev = () => { const db = openDb(':memory:'); seedCurriculum(db); return db; };
const xpRows = db => db.prepare('SELECT occurred_at,kind,points,ref FROM xp_event ORDER BY ref').all().map(r => ({ ...r }));

test('deleting a done plan item takes its XP back, and undo restores the same item and the same XP row', () => {
  const db = dev(), date = S.today();
  const it = addPlanItem(db, { date, label: 'Read' });
  setItemDone(db, it.id, true);
  db.prepare("UPDATE plan_item SET done_at='2026-11-02T12:00:00.000Z' WHERE id=?").run(it.id);
  db.prepare("UPDATE xp_event SET occurred_at='2026-11-02 12:00:00'").run();
  const now = new Date('2026-11-02T18:00:00'), before = S.streakInfo(db, now);
  removePlanItem(db, it.id);
  assert.deepEqual(xpRows(db), []);
  const back = addPlanItem(db, { date, label: 'Read', from: it.id });
  assert.equal(back.done_at, '2026-11-02T12:00:00.000Z');
  assert.deepEqual(xpRows(db), [{ occurred_at: '2026-11-02 12:00:00', kind: 'mission_task', points: 3, ref: `plan:${back.uid}` }]);
  assert.deepEqual(S.streakInfo(db, now), before);
});

test('a deleted done item stays without XP on the other device, even against its older file', () => {
  const a = dev(), b = dev(), date = S.today();
  const it = addPlanItem(a, { date, label: 'Read' });
  setItemDone(a, it.id, true);
  mergeSnapshot(b, exportSnapshot(a));
  const onB = b.prepare('SELECT id FROM plan_item WHERE uid=?').get(it.uid).id;
  setItemDone(b, onB, false); setItemDone(b, onB, true); // b has its own XP row for it
  const stale = exportSnapshot(b);
  a.prepare("UPDATE plan_item SET updated_at='2099-01-01T00:00:00.000Z' WHERE id=?").run(it.id);
  removePlanItem(a, it.id);
  mergeSnapshot(a, stale);
  assert.equal(S.streakInfo(a).xp, 0);
  mergeSnapshot(b, exportSnapshot(a));
  assert.equal(S.streakInfo(b).xp, 0);
});

test('the same focus block sent again updates the one session with the newer end', () => {
  const db = dev(), started_at = '2026-11-02T10:00:00.000Z', base = { started_at, kind: 'focus', task: 'Read' };
  const id = S.saveSession(db, { ...base, ended_at: '2026-11-02T10:10:00.000Z', completed: false });
  assert.equal(S.saveSession(db, { ...base, ended_at: '2026-11-02T10:30:00.000Z', completed: true }), id);
  assert.equal(S.saveSession(db, { ...base, ended_at: '2026-11-02T10:05:00.000Z', completed: false }), id, 'a late older copy');
  const rows = db.prepare('SELECT ended_at, completed FROM study_session').all().map(r => ({ ...r }));
  assert.deepEqual(rows, [{ ended_at: '2026-11-02T10:30:00.000Z', completed: 1 }]);
  assert.equal(db.prepare("SELECT count(*) n FROM xp_event WHERE kind='focus_session'").get().n, 1);
});

/** A file as versions up to 0.15.74 wrote it: no nonce, XP refs by local row number. */
function oldFile(vault, device, db) {
  const snap = { ...exportSnapshot(db), device, name: 'Previous-Name', xp: xpRows(db) };
  fs.mkdirSync(path.join(vault, SYNC_DIR), { recursive: true });
  fs.writeFileSync(path.join(vault, SYNC_DIR, `${device}.md`),
    `---\nmcat-ascend-sync: 1\ndevice: ${device}\nname: "Previous-Name"\nexported_at: ${snap.exported_at}\n---\n\`\`\`json\n${JSON.stringify(snap)}\n\`\`\`\n`);
}
const log = (db, ext) => S.recordAttempt(db, { source: 'uworld', external_id: ext, concept_id: 'titration', correct: true, confidence: 4 });

test('after an upgrade, our own old file under an earlier id does not count its XP twice', () => {
  const v = fs.mkdtempSync(path.join(os.tmpdir(), 'v-')), db = dev(), old = 'aaaaaaaaaaaa';
  log(db, 'q1'); log(db, 'q2');
  deviceInfo(db);
  oldFile(v, old, db);
  const xp = S.streakInfo(db).xp;
  log(db, 'q3'); // earned since the file was written
  importSyncFiles(db, v);
  assert.equal(S.streakInfo(db).xp, xp + 4);
  assert.deepEqual(syncStatus(db, v).others.map(o => [o.device, o.old_id]), [[old, true]]);
});

test('another device on an old version still counts, even with the same row numbers', () => {
  const v = fs.mkdtempSync(path.join(os.tmpdir(), 'v-')), mine = dev(), other = dev();
  log(mine, 'm1'); log(other, 'o1');
  other.prepare("UPDATE xp_event SET occurred_at='2026-11-01 08:00:00'").run();
  oldFile(v, 'bbbbbbbbbbbb', other);
  importSyncFiles(mine, v);
  assert.equal(S.streakInfo(mine).xp, 8);
  assert.equal(syncStatus(mine, v).others[0].old_id, undefined);
});

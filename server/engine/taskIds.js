// Daily-task identity, shared by the mission planner and sync. No engine imports: sync.js sits early in the import chain.
import crypto from 'node:crypto';

// A row the student has not touched keeps the epoch: it is rebuilt freely and never syncs.
export const UNTOUCHED = '1970-01-01T00:00:00.000Z';
const ONE_A_DAY = new Set(['anki', 'missed_review', 'fl_review', 'diagnostic', 'full_length']);
// the "how to do them" ending added from January (planReopt.blockHow) is not part of a task's identity
const HOW = /, timed( random mixed blocks)?$/;
/** Same generated task, same id: on a rebuild and on another device, even when its count differs. */
export function taskUids(date, tasks, taken = new Set()) {
  return tasks.map(t => {
    const what = ONE_A_DAY.has(t.kind) ? '' : t.concept_id || String(t.title).replace(HOW, '').replace(/\d+/g, '');
    let uid, n = 0;
    do uid = crypto.createHash('sha1').update(`${date}|${t.kind}|${what}|${n++}`).digest('hex').slice(0, 32); while (taken.has(uid));
    taken.add(uid);
    return uid;
  });
}
/** Rows written before tasks had ids. A tick made then counts as the student's. */
export function ensureTaskUids(db, date) {
  const rows = db.prepare('SELECT * FROM mission_task WHERE mission_date=? AND uid IS NULL ORDER BY id').all(date);
  if (!rows.length) return;
  const uids = taskUids(date, rows);
  const up = db.prepare('UPDATE mission_task SET uid=?, updated_at=? WHERE id=?');
  rows.forEach((r, i) => up.run(uids[i], r.done_at ? new Date(r.done_at.replace(' ', 'T') + 'Z').toISOString() : UNTOUCHED, r.id));
}

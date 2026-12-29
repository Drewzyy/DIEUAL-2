// One end-of-day reflection per local date, written by the student. Autosaved; past ones are listed back.
import { isDate, ValidationError, today } from './services.js';

export function getReflection(db, date = today()) {
  if (!isDate(date)) throw new ValidationError('date must be YYYY-MM-DD');
  const r = db.prepare('SELECT body, updated_at FROM reflection WHERE date=?').get(date);
  const history = db.prepare("SELECT date, body FROM reflection WHERE date<? AND trim(body)!='' ORDER BY date DESC LIMIT 7").all(date);
  return { date, body: r?.body || '', updated_at: r?.updated_at || null, history };
}
/** Remove a day's reflection and remember when, so sync deletes older copies and keeps anything written afterwards. */
export function deleteReflection(db, date, at) {
  db.prepare("INSERT INTO sync_tombstone VALUES (?,'reflection',?) ON CONFLICT(uid) DO UPDATE SET deleted_at=max(deleted_at, excluded.deleted_at)").run(`reflection:${date}`, at);
  return db.prepare('DELETE FROM reflection WHERE date=? AND updated_at<=?').run(date, at).changes;
}

export function saveReflection(db, { date = today(), body } = {}) {
  if (!isDate(date)) throw new ValidationError('date must be YYYY-MM-DD');
  if (date > today()) throw new ValidationError('cannot write a reflection for a future day');
  if (typeof body !== 'string') throw new ValidationError('body must be text');
  const now = new Date().toISOString();
  if (body.trim()) db.prepare('INSERT INTO reflection(date,body,updated_at) VALUES (?,?,?) ON CONFLICT(date) DO UPDATE SET body=excluded.body, updated_at=excluded.updated_at')
    .run(date, body.slice(0, 4000), now);
  else if (db.prepare('SELECT 1 FROM reflection WHERE date=?').get(date)) deleteReflection(db, date, now); // clearing is deleting
  return getReflection(db, date);
}

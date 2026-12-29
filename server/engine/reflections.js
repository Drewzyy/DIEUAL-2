// One end-of-day reflection per local date, written by the student. Autosaved; past ones are listed back.
import { isDate, ValidationError, today } from './services.js';

export function getReflection(db, date = today()) {
  if (!isDate(date)) throw new ValidationError('date must be YYYY-MM-DD');
  const r = db.prepare('SELECT body, updated_at FROM reflection WHERE date=?').get(date);
  const history = db.prepare("SELECT date, body FROM reflection WHERE date<? AND trim(body)!='' ORDER BY date DESC LIMIT 7").all(date);
  return { date, body: r?.body || '', updated_at: r?.updated_at || null, history };
}
export function saveReflection(db, { date = today(), body } = {}) {
  if (!isDate(date)) throw new ValidationError('date must be YYYY-MM-DD');
  if (date > today()) throw new ValidationError('cannot write a reflection for a future day');
  if (typeof body !== 'string') throw new ValidationError('body must be text');
  db.prepare('INSERT INTO reflection(date,body,updated_at) VALUES (?,?,?) ON CONFLICT(date) DO UPDATE SET body=excluded.body, updated_at=excluded.updated_at')
    .run(date, body.slice(0, 4000), new Date().toISOString());
  return getReflection(db, date);
}

// Timed review of a missed question, then "do I understand this now?". Every figure is computed from question_review rows.
import { tx } from '../db.js';

export const UNDERSTOOD = ['yes', 'partly', 'no'];
export const DEFAULT_REVIEW_SECONDS = 180;
export const MIN_REVIEWS_FOR_TARGET = 10;

const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };

export function startReview(db, attemptId, { now = new Date() } = {}) {
  if (!db.prepare('SELECT 1 FROM question_attempt WHERE id=?').get(+attemptId || 0)) fail(404, 'attempt not found');
  const started_at = now.toISOString();
  const id = Number(db.prepare('INSERT INTO question_review(attempt_id,started_at) VALUES (?,?)').run(+attemptId, started_at).lastInsertRowid);
  return { id, attempt_id: +attemptId, started_at };
}

export function finishReview(db, reviewId, { understood, now = new Date() } = {}) {
  if (!UNDERSTOOD.includes(understood)) fail(400, 'understood must be yes, partly or no');
  return tx(db, () => {
    const r = db.prepare('SELECT * FROM question_review WHERE id=?').get(+reviewId || 0);
    if (!r) fail(404, 'review not found');
    if (r.ended_at) fail(409, 'review already finished');
    const seconds = Math.max(0, Math.round((now - new Date(r.started_at)) / 1000));
    db.prepare('UPDATE question_review SET ended_at=?, seconds=?, understood=? WHERE id=?').run(now.toISOString(), seconds, understood, r.id);
    return { id: r.id, attempt_id: r.attempt_id, started_at: r.started_at, ended_at: now.toISOString(), seconds, understood };
  });
}

/** Median in whole seconds (mean of the middle two when even); null when there is nothing. */
export function median(values) {
  const s = [...values].sort((a, b) => a - b), mid = Math.floor(s.length / 2);
  return !s.length ? null : s.length % 2 ? s[mid] : Math.round((s[mid - 1] + s[mid]) / 2);
}

/** Target time per review: the default until there are enough finished reviews, then the user's own median. */
export function reviewTarget(db) {
  const s = db.prepare('SELECT seconds FROM question_review WHERE ended_at IS NOT NULL ORDER BY seconds').all().map(r => r.seconds);
  if (s.length < MIN_REVIEWS_FOR_TARGET) return { seconds: DEFAULT_REVIEW_SECONDS, source: 'default' };
  return { seconds: median(s), source: 'yours', n: s.length };
}

/** Topics whose latest finished review was "no" or "partly". count = such reviews since the topic's last "yes". */
export function openTopics(db) {
  const rows = db.prepare(`SELECT q.topic_id, t.name, t.section, r.understood, r.ended_at
    FROM question_review r JOIN question_attempt a ON a.id=r.attempt_id JOIN question_record q ON q.id=a.question_id
    JOIN topic t ON t.id=q.topic_id WHERE r.ended_at IS NOT NULL ORDER BY r.ended_at DESC, r.id DESC`).all();
  const topics = new Map();
  for (const r of rows) { // newest first
    let t = topics.get(r.topic_id);
    if (!t) topics.set(r.topic_id, t = { topic_id: r.topic_id, name: r.name, section: r.section, understood: r.understood, reviewed_at: r.ended_at, count: 0, closed: false });
    if (r.understood === 'yes') t.closed = true;
    else if (!t.closed) t.count++;
  }
  return [...topics.values()].filter(t => t.understood !== 'yes').map(({ closed, ...t }) => t);
}

// Bulk import of a qbank results/review page (sent by the Chrome extension's "Import this page").
// Stores metadata only: question id/number, the provider's own topic label, result, time, % of others correct. Never question text.
// Deterministic uids from source | test identifier | question id: importing the same page again (or on another device) never duplicates.
import crypto from 'node:crypto';
import { tx } from '../db.js';
import { SOURCES, ValidationError, rebuildConceptStates, tryResolve } from './services.js';
import { mapTopic } from './topicMap.js';

const sha = s => crypto.createHash('sha1').update(s).digest('hex').slice(0, 32);
const clip = (v, n) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
const MAX_ROWS = 600;

function sectionFromText(t) {
  t = String(t || '').toLowerCase();
  if (/\bcars\b|critical analysis/.test(t)) return 'CARS';
  if (/psych|sociol|behavio/.test(t)) return 'PS';
  if (/biochem|biolog|genetic|physiolog|cell/.test(t)) return 'BB';
  if (/chem|physic|\bc\/p\b/.test(t)) return 'CP';
  return null;
}

export function bulkAttempts(db, body) {
  if (!body || typeof body !== 'object') throw new ValidationError('send {source, test_id, rows:[...]}');
  if (!SOURCES.includes(body.source)) throw new ValidationError('unknown source');
  const testId = clip(body.test_id, 300);
  if (!testId) throw new ValidationError('test_id is required (the page title or address identifies the test)');
  if (!Array.isArray(body.rows) || !body.rows.length) throw new ValidationError('no rows to import');
  if (body.rows.length > MAX_ROWS) throw new ValidationError(`too many rows (${body.rows.length}); the limit is ${MAX_ROWS} per page`);
  const takenOn = /^\d{4}-\d{2}-\d{2}$/.test(body.taken_on || '') && !isNaN(new Date(body.taken_on)) ? `${body.taken_on}T12:00:00.000Z` : null;
  const testKey = sha('bulk-test|' + testId.toLowerCase()).slice(0, 12);
  const out = { received: body.rows.length, added: 0, duplicates: 0, skipped: [], sent_to_review: 0, misses_sent_to_review: 0, concept_mapped: 0, topic_mapped: 0, unmapped_labels: [], test_key: testKey };
  const seen = new Set(), unmapped = new Set();
  let conceptTouched = false;
  const rights = []; // confident-enough correct answers, which can resolve an earlier miss
  tx(db, () => {
    for (const [i, r] of body.rows.entries()) {
      const where = `row ${i + 1}`;
      const qid = clip(r?.qid ?? r?.number, 60);
      if (!qid) { out.skipped.push(`${where}: no question id or number`); continue; }
      const c = r.correct;
      if (!(c === true || c === false || c === 0 || c === 1)) { out.skipped.push(`${where} (${qid}): no correct/incorrect result`); continue; }
      if (seen.has(qid)) { out.skipped.push(`${where} (${qid}): repeated on the page`); continue; }
      seen.add(qid);
      const correct = c ? 1 : 0;
      const label = clip(r.topic, 120) || clip(r.system, 120) || clip(r.subject, 120) || null;
      const secs = Number.isFinite(+r.seconds) && +r.seconds > 0 && +r.seconds < 6 * 3600 ? Math.round(+r.seconds) : null;
      const pct = Number.isFinite(+r.pct_others) && r.pct_others !== '' && r.pct_others !== null && +r.pct_others >= 0 && +r.pct_others <= 100 ? Math.round(+r.pct_others) : null;
      const auid = sha(`bulk-a|${body.source}|${testKey}|${qid}`), quid = sha(`bulk-q|${body.source}|${testKey}|${qid}`);
      if (db.prepare('SELECT 1 FROM question_attempt WHERE uid=?').get(auid)) { out.duplicates++; continue; }

      let map = { topic_id: null, concept_id: null, matched: false };
      for (const l of [r.topic, r.system, r.subject]) { const t = clip(l, 120); if (!t) continue; const m = mapTopic(t, db); if (m.matched && (m.topic_id || m.concept_id)) { map = m; break; } }
      if (label && !map.matched) unmapped.add(label);
      const topicId = map.concept_id ? db.prepare('SELECT topic_id FROM concept WHERE id=?').get(map.concept_id).topic_id : map.topic_id;
      const section = (topicId && db.prepare('SELECT section FROM topic WHERE id=?').get(topicId)?.section) || sectionFromText([r.subject, r.system, r.topic].join(' '));
      const ext = `${testKey}/${qid}`;
      let q = db.prepare('SELECT id FROM question_record WHERE uid=? OR (source=? AND external_id=?)').get(quid, body.source, ext)?.id;
      if (!q) q = Number(db.prepare('INSERT INTO question_record(source,external_id,concept_id,topic_id,section,topic_label,pct_others,uid) VALUES (?,?,?,?,?,?,?,?)')
        .run(body.source, ext, map.concept_id, topicId, section, label, pct, quid).lastInsertRowid);
      const at = takenOn || new Date().toISOString();
      // only what the page actually says: no confidence or guess flag is ever made up
      const conf = [1, 2, 3, 4].includes(r.confidence) ? r.confidence : null;
      const guessed = r.guessed === true || r.guessed === 1 ? 1 : r.guessed === false || r.guessed === 0 ? 0 : null;
      const aid = Number(db.prepare('INSERT INTO question_attempt(question_id,attempted_at,correct,confidence,seconds,uid) VALUES (?,?,?,?,?,?)').run(q, at, correct, conf, secs, auid).lastInsertRowid);
      if (correct && guessed !== 1 && (map.concept_id || topicId)) rights.push({ concept: map.concept_id, topic: topicId, aid, at, conf });
      out.added++;
      if (map.concept_id) { out.concept_mapped++; conceptTouched = true; } else if (topicId) out.topic_mapped++;
      // clean correct answers stay out of review; misses and guesses go in
      if (!correct || guessed === 1 || conf === 1) {
        db.prepare('INSERT INTO missed_review(attempt_id,guessed) VALUES (?,?)').run(aid, guessed);
        out.sent_to_review++; if (!correct) out.misses_sent_to_review++;
      }
    }
    if (conceptTouched) rebuildConceptStates(db);
    for (const r of rights) tryResolve(db, r.concept, r.aid, r.at, r.conf, r.topic);
  });
  out.unmapped_labels = [...unmapped].slice(0, 20);
  return out;
}

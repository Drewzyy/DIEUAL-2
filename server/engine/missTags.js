// One-tap tagging of misses that have no concept: suggest a few concepts or topics, and save the pick.
import { tx } from '../db.js';
import { mapTopic } from './topicMap.js';
import { guessConcepts } from './vault.js';
import { ValidationError, rebuildConceptStates } from './services.js';

export const MAX_SUGGESTIONS = 5;

/** Short list for one miss: [{concept_id,label}] and/or [{topic_id,label}]. Only reads stored labels and notes. */
export function suggestTags(db, m) {
  const mapped = m.topic_label ? mapTopic(m.topic_label, db) : {};
  const topicId = m.topic_id || mapped.topic_id || null;
  const concept = db.prepare('SELECT id,name,topic_id FROM concept WHERE id=?');
  const topic = db.prepare('SELECT id,name FROM topic WHERE id=?');
  // guessConcepts ignores very short text, and a topic label alone is often short
  const guessed = guessConcepts(db, [m.topic_label, m.stem_note].filter(Boolean).join(' ').padEnd(20), MAX_SUGGESTIONS).map(g => g.id);
  const inTopic = topicId ? db.prepare('SELECT id FROM concept WHERE topic_id=? ORDER BY name').all(topicId).map(c => c.id) : [];
  const ids = [mapped.concept_id, ...guessed.filter(id => !topicId || inTopic.includes(id)), ...inTopic];
  const out = [...new Set(ids.filter(Boolean))].slice(0, MAX_SUGGESTIONS).map(id => ({ concept_id: id, label: concept.get(id).name }));
  if (topicId && !m.topic_id) out.push({ topic_id: topicId, label: `Topic only: ${topic.get(topicId).name}` });
  if (!out.length && !topicId && m.section) return db.prepare('SELECT id,name FROM topic WHERE section=? ORDER BY id').all(m.section).map(t => ({ topic_id: t.id, label: t.name }));
  return out;
}

/** Save a concept (preferred) or a topic on the question behind a miss. A question that already has a concept is left alone. */
export function tagMiss(db, missedId, body = {}) {
  const q = db.prepare(`SELECT q.id, q.concept_id FROM missed_review m JOIN question_attempt a ON a.id=m.attempt_id
    JOIN question_record q ON q.id=a.question_id WHERE m.id=?`).get(missedId);
  if (!q) throw new ValidationError('not found');
  if (q.concept_id) throw new ValidationError('this question already has a concept');
  const c = body.concept_id ? db.prepare('SELECT id,topic_id FROM concept WHERE id=?').get(String(body.concept_id)) : null;
  if (body.concept_id && !c) throw new ValidationError('unknown concept');
  const topicId = c ? c.topic_id : String(body.topic_id || '');
  const t = db.prepare('SELECT id,section FROM topic WHERE id=?').get(topicId);
  if (!t) throw new ValidationError(body.topic_id ? 'unknown topic' : 'concept_id or topic_id required');
  return tx(db, () => {
    db.prepare('UPDATE question_record SET concept_id=?, topic_id=?, section=coalesce(section,?) WHERE id=?').run(c?.id ?? null, t.id, t.section, q.id);
    if (c) rebuildConceptStates(db); // the question's earlier attempts now count toward this concept
    return { missed_id: +missedId, concept_id: c?.id ?? null, topic_id: t.id };
  });
}

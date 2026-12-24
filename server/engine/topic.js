// One topic's drill page: videos, missed questions to practice, matching Anki tags and lock-in progress. Every figure comes from stored rows.
// Anki data is only ever read here; scheduling is never touched.
import { slug } from './curriculum.js';
import { cleanUrl, openUrl } from './media.js';
import { ValidationError } from './services.js';
import { mapTopic } from './topicMap.js';

export const LOCK_WINDOW = 5;
export const LOCK_NEEDED = 4;

// Hand-picked links only (no Khan content is copied). These are course/unit pages found by web search; the app has NOT checked them,
// because khanacademy.org gave the same answer for real and invented paths when tested (see mediaSeed.js).
const KHAN_COURSE = { title: 'Khan Academy: MCAT course', url: 'https://www.khanacademy.org/test-prep/mcat' };
const KHAN_CELLS = { title: 'Khan Academy MCAT: Cells', url: 'https://en.khanacademy.org/test-prep/mcat/cells' };
const KHAN_PHYSICAL = { title: 'Khan Academy MCAT: Physical processes', url: 'https://www.khanacademy.org/test-prep/mcat/physical-processes' };
export const KHAN_LINKS = {
  '1A': [KHAN_COURSE],
  '2A': [KHAN_CELLS], '2B': [KHAN_CELLS], '2C': [KHAN_CELLS],
  '4A': [KHAN_PHYSICAL], '4B': [KHAN_PHYSICAL], '4C': [KHAN_PHYSICAL], '4D': [KHAN_PHYSICAL], '4E': [KHAN_PHYSICAL],
};

// attempts that belong to a topic: the question's topic, else its concept's topic
const IN_TOPIC = `FROM question_attempt a JOIN question_record q ON q.id=a.question_id LEFT JOIN concept c ON c.id=q.concept_id
  WHERE coalesce(q.topic_id, c.topic_id)=?`;

function getTopic(db, id) {
  const t = db.prepare('SELECT id,name,section FROM topic WHERE id=?').get(String(id));
  if (!t) throw Object.assign(new Error('topic not found'), { status: 404 });
  return t;
}

function videos(db, topicId) {
  const library = db.prepare(`SELECT m.url, m.title, m.origin, m.start_seconds, c.name concept_name FROM media_item m JOIN concept c ON c.id=m.concept_id
    WHERE c.topic_id=? AND m.kind='video' AND m.deleted_at IS NULL ORDER BY (m.origin='user') DESC, m.id`).all(topicId)
    .map(r => ({ source: 'library', title: r.title, url: openUrl(r), concept_name: r.concept_name, added_by_you: r.origin === 'user' }));
  const own = db.prepare('SELECT url,title FROM topic_link WHERE topic_id=?').all(topicId)
    .map(r => ({ source: 'topic_link', title: r.title, url: r.url, added_by_you: true }));
  const khan = (KHAN_LINKS[topicId] || []).map(l => ({ source: 'khan', ...l, added_by_you: false }));
  return [...own, ...library, ...khan];
}

/** Missed attempts: not yet reviewed first, oldest first within each group. A review counts once it is finished. */
function practice(db, topicId) {
  return db.prepare(`SELECT x.*, r.understood, r.understood IS NOT NULL reviewed FROM (
      SELECT a.id attempt_id, a.attempted_at, a.confidence, a.my_answer, a.correct_answer, q.source, q.external_id, q.stem_note, c.name concept_name ${IN_TOPIC} AND a.correct=0) x
    LEFT JOIN question_review r ON r.id=(SELECT id FROM question_review WHERE attempt_id=x.attempt_id AND ended_at IS NOT NULL ORDER BY ended_at DESC, id DESC LIMIT 1)
    ORDER BY reviewed, julianday(x.attempted_at), x.attempt_id`).all(topicId).map(r => ({ ...r, reviewed: !!r.reviewed }));
}

/** Stored flashcard tags with a whole "::" segment naming this topic: its id, one of its concepts, or a label the topic map knows. */
function ankiTags(db, topicId) {
  const concepts = new Set(db.prepare('SELECT id FROM concept WHERE topic_id=?').all(topicId).map(c => c.id));
  const matches = seg => {
    const label = seg.replace(/^#/, '').replace(/_/g, ' ');
    return label.toUpperCase() === topicId || concepts.has(slug(label)) || mapTopic(label).topic_id === topicId;
  };
  const counts = new Map(), verdict = new Map(); // tags repeat across thousands of cards: judge each distinct one once
  const hit = tag => { let v = verdict.get(tag); if (v === undefined) verdict.set(tag, v = tag.split('::').some(matches)); return v; };
  for (const { tags } of db.prepare('SELECT tags FROM flashcard WHERE tags IS NOT NULL').all()) {
    let list; try { list = JSON.parse(tags); } catch { continue; }
    if (!Array.isArray(list)) continue;
    for (const tag of new Set(list.map(String))) if (hit(tag)) counts.set(tag, (counts.get(tag) || 0) + 1);
  }
  if (!counts.size) return { built: false };
  return { built: true, tags: [...counts].map(([tag, cards]) => ({ tag, cards })).sort((a, b) => b.cards - a.cards || a.tag.localeCompare(b.tag)) };
}

/** Locked in = at least 4 right of the last 5 attempts in the topic AND the latest finished review said "yes". */
export function lockin(db, topicId) {
  const last = db.prepare(`SELECT a.correct ${IN_TOPIC} ORDER BY julianday(a.attempted_at) DESC, a.id DESC LIMIT ${LOCK_WINDOW}`).all(topicId);
  const review = db.prepare(`SELECT r.understood FROM question_review r JOIN question_attempt a ON a.id=r.attempt_id JOIN question_record q ON q.id=a.question_id
    LEFT JOIN concept c ON c.id=q.concept_id WHERE coalesce(q.topic_id, c.topic_id)=? AND r.ended_at IS NOT NULL ORDER BY r.ended_at DESC, r.id DESC LIMIT 1`).get(topicId);
  const last5_correct = last.filter(a => a.correct).length, last5_n = last.length, last_review_understood = review?.understood === 'yes';
  return { last5_correct, last5_n, last_review_understood, locked: last5_n === LOCK_WINDOW && last5_correct >= LOCK_NEEDED && last_review_understood };
}

export function topicPage(db, id) {
  const topic = getTopic(db, id);
  return { topic, videos: videos(db, topic.id), practice: practice(db, topic.id), anki: ankiTags(db, topic.id), lockin: lockin(db, topic.id) };
}

/** The user's own video link for a topic (one per topic; saving again replaces it). Never fetched by the app. */
export function setTopicLink(db, id, body = {}) {
  const topic = getTopic(db, id);
  const title = String(body.title || '').trim();
  if (!title || title.length > 200) throw new ValidationError('give it a title (up to 200 characters)');
  const url = cleanUrl(body.url);
  db.prepare(`INSERT INTO topic_link(topic_id,url,title) VALUES (?,?,?) ON CONFLICT(topic_id) DO UPDATE SET url=excluded.url, title=excluded.title,
    updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')`).run(topic.id, url, title);
  return { topic_id: topic.id, url, title };
}

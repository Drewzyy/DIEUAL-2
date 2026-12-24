import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../server/db.js';
import { seedCurriculum } from '../server/engine/curriculum.js';
import * as S from '../server/engine/services.js';
import { startReview, finishReview } from '../server/engine/review.js';
import { addMedia, deleteMedia } from '../server/engine/media.js';
import { topicPage, setTopicLink, lockin } from '../server/engine/topic.js';
import { parseRoute } from '../web/route.js';

const fresh = () => { const db = openDb(':memory:'); seedCurriculum(db); return db; };
const T0 = Date.parse('2026-12-03T15:00:00Z');
const at = s => new Date(T0 + s * 1000);
const att = (db, correct, s, concept = 'enzyme-inhibition') => S.recordAttempt(db, { source: 'manual', concept_id: concept, correct, confidence: 3, attempted_at: at(s).toISOString() }).attempt_id;
const review = (db, attempt, understood, s) => finishReview(db, startReview(db, attempt, { now: at(s) }).id, { understood, now: at(s + 5) });

test('lock-in: needs 5 attempts, 4 right, and the latest finished review "yes"', () => {
  const db = fresh();
  assert.deepEqual(lockin(db, '1A'), { last5_correct: 0, last5_n: 0, last_review_understood: false, locked: false });
  const miss = att(db, false, 0);
  review(db, miss, 'yes', 10);
  for (let i = 1; i <= 3; i++) att(db, true, i);
  assert.deepEqual(lockin(db, '1A'), { last5_correct: 3, last5_n: 4, last_review_understood: true, locked: false });
  att(db, true, 4);
  assert.deepEqual(lockin(db, '1A'), { last5_correct: 4, last5_n: 5, last_review_understood: true, locked: true });
  att(db, true, 100, 'operant-conditioning'); // another topic never counts
  review(db, miss, 'partly', 20);
  assert.equal(lockin(db, '1A').locked, false);
  assert.equal(lockin(db, '1A').last_review_understood, false);
  review(db, miss, 'yes', 30);
  startReview(db, miss, { now: at(40) }); // unfinished: ignored
  assert.equal(lockin(db, '1A').locked, true);
  att(db, false, 200); // window is now 4 right + 1 wrong
  assert.equal(lockin(db, '1A').locked, true);
  att(db, false, 201); // 3 of the last 5
  assert.deepEqual(lockin(db, '1A'), { last5_correct: 3, last5_n: 5, last_review_understood: true, locked: false });
});

test('practice: only misses in the topic, unreviewed first and oldest first', () => {
  const db = fresh();
  const newer = att(db, false, 300), oldest = att(db, false, 100), reviewed = att(db, false, 50), started = att(db, false, 200);
  att(db, true, 10); att(db, false, 5, 'operant-conditioning');
  review(db, reviewed, 'no', 400);
  startReview(db, started, { now: at(410) });
  const list = topicPage(db, '1A').practice;
  assert.deepEqual(list.map(p => p.attempt_id), [oldest, started, newer, reviewed]);
  assert.deepEqual(list.map(p => p.reviewed), [false, false, false, true]);
  assert.equal(list[3].understood, 'no');
});

test('videos: library videos for the topic concepts, the own link (replaceable) and static Khan links', () => {
  const db = fresh();
  addMedia(db, { kind: 'reading', title: 'Invented notes', url: 'https://example.com/r', concept_id: 'enzyme-inhibition' });
  const gone = addMedia(db, { kind: 'video', title: 'Invented removed', url: 'https://example.com/x', concept_id: 'enzyme-inhibition' });
  deleteMedia(db, gone.id);
  assert.deepEqual(topicPage(db, '1A').videos.map(v => v.source), ['khan']);
  assert.deepEqual(topicPage(db, '3A').videos, []);
  addMedia(db, { kind: 'video', title: 'Invented clip', url: 'https://example.com/v', concept_id: 'enzyme-inhibition' });
  setTopicLink(db, '1A', { title: 'First', url: 'http://example.com/a' });
  setTopicLink(db, '1A', { title: 'Second', url: 'https://example.com/b' });
  assert.deepEqual(topicPage(db, '1A').videos.map(v => v.title).slice(0, 2), ['Second', 'Invented clip']);
});

test('link validation and unknown topic', () => {
  const db = fresh();
  for (const url of ['', 'not a url', 'javascript:alert(1)', 'ftp://example.com/a', 'file:///etc/passwd', 'data:text/html,x'])
    assert.throws(() => setTopicLink(db, '1A', { title: 't', url }), S.ValidationError, url);
  assert.throws(() => setTopicLink(db, '1A', { title: '  ', url: 'https://example.com' }), S.ValidationError);
  assert.throws(() => setTopicLink(db, 'ZZ', { title: 't', url: 'https://example.com' }), { status: 404 });
  assert.throws(() => topicPage(db, 'ZZ'), { status: 404 });
  assert.equal(db.prepare('SELECT count(*) n FROM topic_link').get().n, 0);
});

test('anki: whole tag segments only; nothing matching means not built; cards are not changed', () => {
  const db = fresh();
  assert.deepEqual(topicPage(db, '1A').anki, { built: false });
  const ins = db.prepare("INSERT INTO flashcard(front,tags,due,interval) VALUES ('invented',?,7,3)");
  ins.run(JSON.stringify(['Deck::Enzyme_inhibition']));
  ins.run(JSON.stringify(['Deck::Enzyme_inhibition', 'AAMC::1A']));
  ins.run(JSON.stringify(['Deck::NotEnzyme_inhibitionX', '11A', 'other']));
  const before = db.prepare('SELECT * FROM flashcard ORDER BY id').all();
  assert.deepEqual(topicPage(db, '1A').anki, { built: true, tags: [{ tag: 'Deck::Enzyme_inhibition', cards: 2 }, { tag: 'AAMC::1A', cards: 1 }] });
  assert.deepEqual(db.prepare('SELECT * FROM flashcard ORDER BY id').all(), before);
});

test('routing: topic/<id> carries a parameter; other hashes are unchanged', () => {
  assert.deepEqual(parseRoute('#topic/1A'), { view: 'topic', param: '1A' });
  assert.deepEqual(parseRoute('topic/10A'), { view: 'topic', param: '10A' });
  assert.deepEqual(parseRoute('topic'), { view: 'topic', param: null });
  assert.deepEqual(parseRoute('#missed'), { view: 'missed', param: null });
  assert.deepEqual(parseRoute('schedule-all'), { view: 'schedule-all', param: null });
  assert.deepEqual(parseRoute('topic/a/b'), { view: 'topic/a/b', param: null });
  assert.deepEqual(parseRoute(''), { view: '', param: null });
});

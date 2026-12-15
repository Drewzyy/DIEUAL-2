import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { openDb, getMeta } from '../server/db.js';
import { seedCurriculum } from '../server/engine/curriculum.js';
import { AnkiClient, AnkiError, syncAnki, ankiSummary, classifyAnkiError } from '../server/engine/anki.js';
import { createApp } from '../server/app.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'anki-test-'));
const fresh = () => { const db = openDb(':memory:'); seedCurriculum(db); return db; };
const card = (id, extra = {}) => ({ cardId: id, note: id * 10, deckName: 'MCAT::Bio', modelName: 'Basic', tags: [], question: `Q${id}`, answer: `A${id}`, lapses: 0, reps: 1, interval: 5, due: 1, type: 2, queue: 2, ...extra });

/** AnkiConnect double with a mutable collection. `legacy: true` has no cardReviews/deckNames (older add-on). */
function fakeAnki({ legacy = false } = {}) {
  const st = { cards: [card(1), card(2)], revs: [[1000, 1, 0, 3, 5, 1, 2500, 8000, 1], [2000, 2, 0, 1, 1, 4, 2300, 9000, 1]], calls: [] };
  const fetchImpl = async (url, opts) => {
    const { action, params } = JSON.parse(opts.body); st.calls.push({ action, params });
    const out = r => ({ ok: true, status: 200, json: async () => ({ result: r, error: null }) });
    const unsupported = { ok: true, status: 200, json: async () => ({ result: null, error: 'unsupported action' }) };
    switch (action) {
      case 'version': return out(6);
      case 'findCards': return out(/rated:|edited:|added:/.test(params.query) ? st.changed || [] : params.query.includes('is:due') ? [1] : st.cards.map(c => c.cardId));
      case 'cardsInfo': return out(params.cards.map(id => st.cards.find(c => c.cardId === id) || {}));
      case 'getReviewsOfCards': return out(Object.fromEntries(params.cards.map(id => [id, st.revs.filter(r => r[1] === id).map(r => ({ id: r[0], ease: r[3], ivl: r[4], lastIvl: r[5], factor: r[6], time: r[7], type: r[8] }))])));
      case 'deckNames': return legacy ? unsupported : out(['MCAT::Bio']);
      case 'cardReviews': return legacy ? unsupported : out(st.revs.filter(r => r[0] > params.startID));
      default: return unsupported;
    }
  };
  return { st, client: new AnkiClient('http://x', fetchImpl) };
}
const names = st => st.calls.map(c => c.action);

test('first sync is full; the next one fetches only new reviews and only changed cards', async () => {
  const db = fresh(), { st, client } = fakeAnki();
  const s1 = await syncAnki(db, client);
  assert.equal(s1.mode, 'full'); assert.equal(s1.new_reviews, 2); assert.equal(s1.cards, 2);
  assert.ok(names(st).includes('getReviewsOfCards'));
  st.calls.length = 0;
  // a new review of card 2 happens; card 1 untouched
  st.revs.push([3000, 2, 0, 3, 6, 4, 2300, 7000, 1]); st.cards[1] = card(2, { reps: 2, interval: 6 }); st.changed = [2];
  const s2 = await syncAnki(db, client);
  assert.equal(s2.mode, 'incremental'); assert.equal(s2.new_reviews, 1); assert.equal(s2.changed_cards, 1);
  const info = st.calls.filter(c => c.action === 'cardsInfo');
  assert.equal(info.length, 1); assert.deepEqual(info[0].params.cards, [2], 'cardsInfo only for the changed card');
  assert.ok(!names(st).includes('getReviewsOfCards'), 'no per-card history re-read');
  const cr = st.calls.find(c => c.action === 'cardReviews'); assert.equal(cr.params.startID, 2000, 'startID is the newest review already stored');
  assert.equal(db.prepare('SELECT reps FROM flashcard WHERE anki_card_id=2').get().reps, 2);
  assert.equal(db.prepare('SELECT count(*) n FROM flashcard_review').get().n, 3);
  // nothing new: nothing written, still incremental
  st.calls.length = 0; st.changed = [];
  const s3 = await syncAnki(db, client);
  assert.equal(s3.mode, 'incremental'); assert.equal(s3.new_reviews, 0); assert.ok(!names(st).includes('cardsInfo'));
});

test('a review on a card whose note was not edited still refreshes that card (counters)', async () => {
  const db = fresh(), { st, client } = fakeAnki();
  await syncAnki(db, client); st.calls.length = 0;
  st.revs.push([5000, 1, 0, 1, 1, 5, 2100, 6000, 1]); st.cards[0] = card(1, { lapses: 1, reps: 2 }); st.changed = [];
  const s = await syncAnki(db, client);
  assert.equal(s.new_reviews, 1); assert.equal(db.prepare('SELECT lapses FROM flashcard WHERE anki_card_id=1').get().lapses, 1);
});

test('full resync re-reads everything on demand; legacy AnkiConnect falls back to rated:N cards', async () => {
  const db = fresh(), { st, client } = fakeAnki({ legacy: true });
  await syncAnki(db, client);
  st.calls.length = 0; st.revs.push([4000, 1, 0, 3, 8, 5, 2500, 5000, 1]); st.cards[0] = card(1, { reps: 2 }); st.changed = [1];
  const s = await syncAnki(db, client);
  assert.equal(s.mode, 'incremental'); assert.equal(s.via, 'rated'); assert.equal(s.new_reviews, 1);
  assert.deepEqual(st.calls.find(c => c.action === 'getReviewsOfCards').params.cards, [1]);
  assert.match(st.calls.find(c => c.action === 'findCards').params.query, /rated:\d+ OR edited:\d+ OR added:\d+/);
  st.calls.length = 0;
  const f = await syncAnki(db, client, { full: true });
  assert.equal(f.mode, 'full'); assert.equal(f.changed_cards, 2); assert.equal(f.new_reviews, 0);
  assert.deepEqual(st.calls.find(c => c.action === 'cardsInfo').params.cards.sort(), [1, 2]);
});

test('a long gap or a different query goes back to a full sync', async () => {
  const db = fresh(), { client } = fakeAnki();
  await syncAnki(db, client, { now: new Date('2026-01-01T00:00:00Z') });
  assert.equal((await syncAnki(db, client, { now: new Date('2026-01-02T00:00:00Z') })).mode, 'incremental');
  assert.equal((await syncAnki(db, client, { now: new Date('2026-12-01T00:00:00Z') })).mode, 'full');
  assert.equal((await syncAnki(db, client, { query: 'deck:MCAT', now: new Date('2026-12-01T01:00:00Z') })).mode, 'full');
});

test('the cursor is what AnkiConnect delivered, not rows that came from a file import', async () => {
  const db = fresh(), { st, client } = fakeAnki();
  await syncAnki(db, client);
  db.prepare('INSERT INTO flashcard_review(anki_review_id,anki_card_id,reviewed_at,ease) VALUES (99999999,1,?,3)').run(new Date().toISOString());
  st.calls.length = 0; await syncAnki(db, client);
  assert.equal(st.calls.find(c => c.action === 'cardReviews').params.startID, 2000);
});

const failing = (make) => new AnkiClient('http://127.0.0.1:8765', async () => { throw make(); });
test('diagnostics: connection refused, 403, API key, timeout are told apart, recorded, and shown with a hint', async () => {
  const refused = Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:8765'), { code: 'ECONNREFUSED' }) });
  let e = await failing(() => refused).call('version').catch(x => x);
  assert.ok(e instanceof AnkiError); assert.equal(e.kind, 'not_running'); assert.match(e.hint, /not running|not installed/); assert.match(e.hint, /2055492159/);

  const c403 = new AnkiClient('http://x', async () => ({ ok: false, status: 403, json: async () => ({}) }));
  e = await c403.call('version').catch(x => x);
  assert.equal(e.kind, 'blocked'); assert.match(e.hint, /webCorsOriginList/);

  const cKey = new AnkiClient('http://x', async () => ({ ok: true, status: 200, json: async () => ({ result: null, error: 'valid api key must be provided' }) }));
  assert.equal((await cKey.call('version').catch(x => x)).kind, 'api_key');

  const to = Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
  e = await failing(() => to).call('version').catch(x => x);
  assert.equal(e.kind, 'timeout'); assert.ok(e.hint.includes('defaults write net.ankiweb.dtop NSAppSleepDisabled -bool true'));
  assert.equal(classifyAnkiError(new Error('weird')).kind, 'other');

  const db = fresh();
  await assert.rejects(syncAnki(db, failing(() => refused)), x => x.kind === 'not_running');
  const sum = ankiSummary(db);
  assert.equal(sum.sync.error.kind, 'not_running'); assert.equal(sum.connected, false);
  // a later success clears it
  const { client } = fakeAnki(); await syncAnki(db, client);
  assert.equal(ankiSummary(db).sync.error, null); assert.equal(ankiSummary(db).connected, true);
});

test('AnkiClient passes a timeout signal', async () => {
  let sig; const c = new AnkiClient('http://x', async (u, o) => { sig = o.signal; return { ok: true, status: 200, json: async () => ({ result: 6, error: null }) }; }, { timeoutMs: 5 });
  await c.call('version'); assert.ok(sig instanceof AbortSignal);
});

test('HTTP: /api/anki/sync passes full, and errors carry kind + hint with a useful status', async () => {
  const { client, st } = fakeAnki();
  const app = createApp({ dataDir: tmp(), dbFile: ':memory:', vaultDir: tmp(), anki: client, claude: { run: async () => { throw new Error('x'); }, status: async () => ({}) } });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const post = (body) => fetch(base + '/api/anki/sync', { method: 'POST', headers: { 'x-ascend-token': app.token, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  try {
    assert.equal((await (await post({})).json()).mode, 'full');
    assert.equal((await (await post({})).json()).mode, 'incremental');
    assert.equal((await (await post({ full: true })).json()).mode, 'full');
    const bad = createApp({ dataDir: tmp(), dbFile: ':memory:', vaultDir: tmp(), anki: new AnkiClient('http://x', async () => ({ ok: false, status: 403, json: async () => ({}) })), claude: { run: async () => {}, status: async () => ({}) } });
    await new Promise(r => bad.server.listen(0, '127.0.0.1', r));
    const r = await fetch(`http://127.0.0.1:${bad.server.address().port}/api/anki/sync`, { method: 'POST', headers: { 'x-ascend-token': bad.token, 'content-type': 'application/json' }, body: '{}' });
    const j = await r.json(); assert.equal(r.status, 502); assert.equal(j.kind, 'blocked'); assert.ok(j.hint);
    bad.server.close();
  } finally { app.server.close(); }
});

test('ankiProgress groups cards by deck and hierarchical tag, and lists cards in play', async () => {
  const { ankiProgress } = await import('../server/engine/anki.js');
  const db = fresh(), { st, client } = fakeAnki();
  const now = Date.now();
  st.cards = [card(1, { tags: ['#AK_MCAT::Bio::Ch1_Enzymes', 'leech'] }), card(2, { tags: ['#AK_MCAT::Bio::Ch1_Enzymes'], type: 0, queue: 0, reps: 0 }),
    card(3, { tags: ['#AK_MCAT::Bio::Ch2_Metabolism'], type: 3, queue: 3, lapses: 5 })];
  st.revs = [[now - 86400000, 1, 0, 3, 5, 1, 2500, 8000, 1], [now - 2 * 86400000, 1, 0, 1, 1, 4, 2300, 9000, 1]];
  await syncAnki(db, client);
  const p = ankiProgress(db, new Date(now));
  const ch1 = p.tag_chapters.find(c => c.path === 'AK_MCAT::Bio::Ch1_Enzymes');
  assert.equal(ch1.total, 2); assert.equal(ch1.new, 1); assert.equal(ch1.started, 1); assert.equal(ch1.reviews_7d, 2); assert.equal(ch1.retention_30d, 0.5); assert.equal(ch1.name, 'Ch1 Enzymes');
  assert.ok(!p.tag_chapters.some(c => c.path === 'leech'));
  assert.equal(p.tag_chapters[0].path, 'AK_MCAT::Bio::Ch1_Enzymes', 'most active chapter first');
  assert.deepEqual(p.working_on.map(w => w.anki_card_id).sort(), [1, 3]); // reviewed this week, or relearning
  assert.equal(p.deck_chapters[0].total, 3);
});

test('addCard supports cloze and custom deck, rejects bad cloze, never edits notes', async () => {
  const { addCard } = await import('../server/engine/anki.js');
  const calls = []; let dup = false;
  const client = { call: async (a, p) => { calls.push([a, p]); return a === 'canAddNotes' ? [!dup] : a === 'addNote' ? 99 : null; } };
  const r = await addCard(client, { type: 'cloze', deck: 'MCAT::Bio', text: 'Km is the {{c1::substrate concentration}} at half Vmax', tags: 'enzymes kinetics' });
  assert.equal(r.added, true); assert.equal(r.deck, 'MCAT::Bio');
  const note = calls.find(c => c[0] === 'addNote')[1].note;
  assert.equal(note.modelName, 'Cloze'); assert.deepEqual(note.tags, ['mcat-ascend', 'enzymes', 'kinetics']);
  await assert.rejects(addCard(client, { type: 'cloze', text: 'no deletion here' }), /c1::/);
  dup = true; assert.equal((await addCard(client, { front: 'Q', back: 'A' })).added, false);
  assert.ok(!calls.some(c => /update|delete|set/i.test(c[0])));
});

test('Anki add-on live events: validated, metadata only, summarized', async () => {
  const { recordAnkiLive, ankiLive } = await import('../server/engine/anki.js');
  const db = fresh();
  assert.equal(ankiLive(db).connected, false);
  const now = new Date('2026-12-08T15:00:00Z');
  assert.throws(() => recordAnkiLive(db, { event: 'hack' }, now), /event/);
  assert.throws(() => recordAnkiLive(db, { event: 'answered', ease: 7 }, now), /ease/);
  recordAnkiLive(db, { event: 'shown', card_id: 5, note_id: 9, deck: 'MCAT::Bio', tags: ['Bio::Ch1', 'x'], front: 'secret text' }, now);
  recordAnkiLive(db, { event: 'answered', card_id: 5, deck: 'MCAT::Bio', ease: 1, time_ms: 30000 }, now);
  recordAnkiLive(db, { event: 'answered', card_id: 6, deck: 'MCAT::Bio', ease: 3, time_ms: 90000 }, now);
  const cols = db.prepare('PRAGMA table_info(anki_live)').all().map(c => c.name);
  assert.ok(!cols.some(c => /front|back|text/.test(c)));
  const l = ankiLive(db, new Date(now.getTime() + 60e3));
  assert.equal(l.studying_now.deck, 'MCAT::Bio');
  assert.deepEqual({ ...l.last_24h, decks: l.last_24h.decks.map(d => ({ ...d })) }, { answered: 2, again: 1, minutes: 2, decks: [{ deck: 'MCAT::Bio', n: 2, again: 1 }] });
  assert.equal(ankiLive(db, new Date(now.getTime() + 20 * 60e3)).studying_now, null);
  recordAnkiLive(db, { event: 'closed' }, now);
  assert.equal(ankiLive(db, now).studying_now, null);
});

test('manual and reschedule revlog entries (types 4, 5) do not count as study', () => {
  const db = fresh(), now = new Date().toISOString();
  const ins = db.prepare('INSERT INTO flashcard_review(anki_review_id,anki_card_id,reviewed_at,ease,review_type) VALUES (?,?,?,?,?)');
  ins.run(1, 1, now, 3, 1); ins.run(2, 1, now, 0, 4); ins.run(3, 1, now, 0, 5);
  assert.equal(ankiSummary(db).reviews_30d, 1);
});

test('Anki add-on snapshot: sanitized, staleness flag, sync_done pull, card state persisted', async () => {
  const { recordAnkiLive, ankiLive, ankiSnapshotForTutor } = await import('../server/engine/anki.js');
  const db = fresh(), now = new Date('2026-12-08T15:00:00Z');
  const decks = Array.from({ length: 450 }, (_, i) => ({ id: i, name: 'D' + i, new: i, learn: 1, review: -5, question: 'secret' }));
  assert.deepEqual(recordAnkiLive(db, { event: 'snapshot', state: 'review', current_deck: { id: 2, name: 'MCAT::Bio', front: 'x' }, decks, question: 'secret q',
    totals: { cards: 100, new: -3, learning: 'x', young: 5, mature: 7, suspended: 1, due_today: 9, extra: 1 }, today: { studied: 4, seconds: 60, again: 1 }, anki_version: '24.11' }, now), { ok: true });
  assert.equal(db.prepare('SELECT count(*) n FROM anki_live').get().n, 0);
  let l = ankiLive(db, new Date(now.getTime() + 60e3));
  assert.equal(l.connected, true); assert.equal(l.snapshot_fresh, true); assert.equal(l.snapshot.decks.length, 400);
  assert.equal(l.snapshot.decks[3].review, 0); assert.equal(l.snapshot.totals.new, 0); assert.equal(l.snapshot.totals.learning, 0);
  assert.ok(!('extra' in l.snapshot.totals)); assert.ok(!JSON.stringify(l.snapshot).includes('secret'));
  assert.deepEqual(l.snapshot.current_deck, { id: 2, name: 'MCAT::Bio' });
  assert.equal(ankiSnapshotForTutor(db, now).decks_by_due.length, 15);
  l = ankiLive(db, new Date(now.getTime() + 20 * 60e3));
  assert.equal(l.snapshot_fresh, false); assert.equal(l.snapshot_age_min, 20);
  assert.equal(ankiLive(fresh()).snapshot, null);
  assert.deepEqual(recordAnkiLive(db, { event: 'sync_done' }, now), { ok: true, pull: true });
  assert.equal(db.prepare('SELECT count(*) n FROM anki_live').get().n, 0);
  recordAnkiLive(db, { event: 'answered', card_id: 5, deck: 'D', ease: 3, queue: 2, ivl: 12, reps: 4, lapses: 1, due_days: -2 }, now);
  recordAnkiLive(db, { event: 'shown', card_id: 6, queue: 'bad', ivl: null, lapses: -4 }, now);
  const rows = db.prepare('SELECT queue,ivl,reps,lapses,due_days FROM anki_live ORDER BY id').all().map(r => ({ ...r }));
  assert.deepEqual(rows, [{ queue: 2, ivl: 12, reps: 4, lapses: 1, due_days: -2 }, { queue: null, ivl: null, reps: null, lapses: null, due_days: null }]);
});

test('HTTP: POST /api/anki/live sync_done kicks a pull without awaiting', async () => {
  const { client, st } = fakeAnki();
  const app = createApp({ dataDir: tmp(), dbFile: ':memory:', vaultDir: tmp(), anki: client, claude: { run: async () => { throw new Error('x'); }, status: async () => ({}) } });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  try {
    const r = await fetch(base + '/api/anki/live', { method: 'POST', headers: { 'x-ascend-token': app.token, 'content-type': 'application/json' }, body: JSON.stringify({ event: 'sync_done' }) });
    assert.deepEqual(await r.json(), { ok: true, pull: true });
    for (let i = 0; i < 50 && !names(st).includes('findCards'); i++) await new Promise(r => setTimeout(r, 20));
    assert.ok(names(st).includes('findCards'));
  } finally { app.server.close(); }
});

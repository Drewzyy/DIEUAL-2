// AnkiConnect client (https://git.foosoft.net/alex/anki-connect, protocol version 6).
// Reads cards and review logs (revlog) into local tables. Never changes Anki scheduling.
import { tx, getMeta, setMeta } from '../db.js';

export const MACOS_APP_NAP_HINT = 'On macOS, Anki can be put to sleep by App Nap while it is in the background. Run `defaults write net.ankiweb.dtop NSAppSleepDisabled -bool true` in Terminal, restart Anki, and try again.';

/** An AnkiConnect problem with a stable `kind` the UI can act on: not_running | blocked | api_key | timeout | ankiconnect | other. */
export class AnkiError extends Error {
  constructor(kind, message, hint = null, extra = {}) { super(message); this.name = 'AnkiError'; this.kind = kind; this.hint = hint; Object.assign(this, extra); }
}

/** Turn a fetch/HTTP/AnkiConnect failure into an AnkiError that says what to do. */
export function classifyAnkiError(e, url = 'http://127.0.0.1:8765') {
  if (e instanceof AnkiError) return e;
  const code = e?.cause?.code || e?.code;
  if (e?.name === 'TimeoutError' || e?.name === 'AbortError' || code === 'ETIMEDOUT' || code === 'UND_ERR_CONNECT_TIMEOUT')
    return new AnkiError('timeout', 'Anki did not answer in time.', 'Anki is open but not responding. ' + MACOS_APP_NAP_HINT + ' Otherwise close any dialog open in Anki (a sync or profile prompt blocks AnkiConnect).');
  if (['ECONNREFUSED', 'ENOTFOUND', 'EHOSTUNREACH', 'ECONNRESET', 'EAI_AGAIN'].includes(code) || /fetch failed|ECONNREFUSED/i.test(e?.message || ''))
    return new AnkiError('not_running', `Could not connect to Anki at ${url}.`, 'Anki is not running, or the AnkiConnect add-on is not installed. Open Anki desktop, install AnkiConnect (Tools → Add-ons → Get Add-ons, code 2055492159), restart Anki, and keep it open while syncing.');
  return new AnkiError('other', e?.message || String(e));
}

export class AnkiClient {
  constructor(url = 'http://127.0.0.1:8765', fetchImpl = globalThis.fetch, { timeoutMs = 30_000 } = {}) { this.url = url; this.fetch = fetchImpl; this.timeoutMs = timeoutMs; }
  async call(action, params = {}) {
    let res;
    try { res = await this.fetch(this.url, { method: 'POST', body: JSON.stringify({ action, version: 6, params }), signal: AbortSignal.timeout(this.timeoutMs) }); }
    catch (e) { throw classifyAnkiError(e, this.url); }
    if (res.status === 403) throw new AnkiError('blocked', 'AnkiConnect refused the request (HTTP 403).', 'AnkiConnect blocked this app. In Anki open Tools → Add-ons → AnkiConnect → Config and make sure "webBindAddress" is "127.0.0.1" and "webCorsOriginList" contains "http://localhost" (or "*"); then restart Anki. If you set an "apiKey" there, remove it (this app does not send one).');
    if (!res.ok) throw new AnkiError('other', `AnkiConnect HTTP ${res.status}`);
    const j = await res.json();
    if (j.error) {
      if (/api key/i.test(j.error)) throw new AnkiError('api_key', 'AnkiConnect requires an API key.', 'Remove the "apiKey" setting in Tools → Add-ons → AnkiConnect → Config, restart Anki, and sync again.');
      throw new AnkiError('ankiconnect', `AnkiConnect: ${j.error}`, null, { unsupported: /unsupported action/i.test(j.error) });
    }
    return j.result;
  }
  version() { return this.call('version'); }
}

const getJson = (db, key) => { try { return JSON.parse(getMeta(db, key) || 'null'); } catch { return null; } };
const FULL_AFTER_DAYS = 300; // `rated:`/`edited:` look back at most 365 days; beyond ~300 a full pass is cheaper and safer

const upsertCard = db => db.prepare(`INSERT INTO flashcard(anki_card_id,anki_note_id,deck,note_type,tags,front,back,lapses,reps,interval,due,card_type,queue,synced_at)
  VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,datetime('now')) ON CONFLICT(anki_card_id) DO UPDATE SET deck=excluded.deck,note_type=excluded.note_type,tags=excluded.tags,
  front=excluded.front,back=excluded.back,lapses=excluded.lapses,reps=excluded.reps,interval=excluded.interval,due=excluded.due,card_type=excluded.card_type,queue=excluded.queue,synced_at=excluded.synced_at`);
const insertReview = db => db.prepare('INSERT OR IGNORE INTO flashcard_review(anki_review_id,anki_card_id,reviewed_at,ease,ivl,last_ivl,factor,time_ms,review_type) VALUES (?,?,?,?,?,?,?,?,?)');

/**
 * Pull cards and review history. Idempotent by revlog id. Never changes Anki.
 *  - First run (or `full: true`): every card in `query` with its complete history.
 *  - After that: only reviews newer than the last one seen (AnkiConnect `cardReviews` with startID per deck, falling back to
 *    `rated:N` cards) and `cardsInfo` only for cards that were rated, edited or added since the last sync.
 * Incremental sync does not notice cards deleted or moved between decks in Anki; "Full resync" does.
 */
export async function syncAnki(db, client, { query = 'deck:*', batch = 500, full = false, now = new Date() } = {}) {
  const started = now.toISOString();
  const job = Number(db.prepare("INSERT INTO import_job(source,method,started_at,status) VALUES ('anki','ankiconnect',?, 'running')").run(started).lastInsertRowid);
  try {
    await client.version();
    const state = getJson(db, 'anki_sync_state');
    const sinceDays = state?.at ? Math.ceil((now - new Date(state.at)) / 86400000) + 1 : null;
    const incremental = !full && !!state && state.query === query && sinceDays != null && sinceDays <= FULL_AFTER_DAYS;
    const summary = incremental ? await incrementalSync(db, client, { query, batch, sinceDays, lastReviewId: state.last_review_id }) : await fullSync(db, client, { query, batch });
    const dueIds = await client.call('findCards', { query: `(${query}) is:due` });
    summary.due_today = dueIds.length;
    // Cursor = newest review id AnkiConnect delivered (not the DB maximum: a file import may hold newer rows AnkiConnect has not sent yet).
    const maxId = summary._max || 0; delete summary._max;
    setMeta(db, 'anki_sync_state', JSON.stringify({ at: started, last_review_id: Math.max(maxId, incremental ? state.last_review_id : 0), query, mode: summary.mode, last_full_at: summary.mode === 'full' ? started : state?.last_full_at || started }));
    setMeta(db, 'anki_due', JSON.stringify({ count: dueIds.length, at: new Date().toISOString() }));
    setMeta(db, 'anki_error', 'null');
    db.prepare("UPDATE import_job SET finished_at=datetime('now'), status='ok', imported=?, summary=? WHERE id=?").run(summary.new_reviews, JSON.stringify(summary), job);
    db.prepare("INSERT INTO integration(id,enabled,status,last_sync) VALUES('anki',1,'connected',datetime('now')) ON CONFLICT(id) DO UPDATE SET status='connected',last_sync=datetime('now'),last_error=NULL").run();
    return summary;
  } catch (raw) {
    const e = classifyAnkiError(raw, client.url);
    setMeta(db, 'anki_error', JSON.stringify({ kind: e.kind, message: e.message, hint: e.hint, at: new Date().toISOString() }));
    db.prepare("UPDATE import_job SET finished_at=datetime('now'), status='error', errors=? WHERE id=?").run(JSON.stringify([e.message]), job);
    db.prepare("INSERT INTO integration(id,status,last_error) VALUES('anki','error',?) ON CONFLICT(id) DO UPDATE SET status='error',last_error=excluded.last_error").run(e.message);
    throw e;
  }
}

async function fullSync(db, client, { query, batch }) {
  const ids = await client.call('findCards', { query });
  let cards = 0, newReviews = 0, max = 0;
  for (let i = 0; i < ids.length; i += batch) {
    const slice = ids.slice(i, i + batch);
    const info = await client.call('cardsInfo', { cards: slice });
    const revs = await client.call('getReviewsOfCards', { cards: slice });
    max = Math.max(max, maxReviewId(revs));
    tx(db, () => { cards += writeCards(db, info); newReviews += writeReviewsByCard(db, revs); });
  }
  return { mode: 'full', cards, new_reviews: newReviews, changed_cards: ids.length, _max: max };
}

async function incrementalSync(db, client, { query, batch, sinceDays, lastReviewId }) {
  const n = Math.max(1, sinceDays);
  const changed = new Set(await client.call('findCards', { query: `(${query}) (rated:${n} OR edited:${n} OR added:${n})` }));
  let reviews = [], viaCardReviews = true;
  try {
    // cardReviews rows: [reviewTime(id), cardID, usn, buttonPressed, newInterval, previousInterval, newFactor, reviewDuration, reviewType]
    const decks = await client.call('deckNames');
    for (const deck of decks) for (const r of await client.call('cardReviews', { deck, startID: lastReviewId })) reviews.push(r);
  } catch (e) {
    if (!e.unsupported) throw e;
    viaCardReviews = false; // older AnkiConnect: re-read the history of just the recently rated cards
  }
  if (viaCardReviews) for (const r of reviews) if (r[0] > lastReviewId) changed.add(r[1]); // a review always refreshes its card's counters
  const ids = [...changed];
  let cards = 0, newReviews = 0, max = viaCardReviews ? reviews.reduce((m, r) => Math.max(m, r[0]), 0) : 0;
  for (let i = 0; i < ids.length; i += batch) {
    const slice = ids.slice(i, i + batch);
    const info = await client.call('cardsInfo', { cards: slice });
    const revs = viaCardReviews ? null : await client.call('getReviewsOfCards', { cards: slice });
    if (revs) max = Math.max(max, maxReviewId(revs));
    tx(db, () => { cards += writeCards(db, info); if (revs) newReviews += writeReviewsByCard(db, revs); });
  }
  if (viaCardReviews) {
    const known = new Set(db.prepare('SELECT anki_card_id FROM flashcard').all().map(r => r.anki_card_id));
    const ins = insertReview(db);
    tx(db, () => { for (const [id, cid, , ease, ivl, lastIvl, factor, time, type] of reviews) if (known.has(cid)) newReviews += ins.run(id, cid, new Date(id).toISOString(), ease, ivl, lastIvl, factor, time, type).changes; });
  }
  return { mode: 'incremental', cards, new_reviews: newReviews, changed_cards: ids.length, via: viaCardReviews ? 'cardReviews' : 'rated', _max: max };
}

const maxReviewId = revs => Object.values(revs || {}).reduce((m, l) => l.reduce((a, r) => Math.max(a, r.id), m), 0);
function writeCards(db, info) {
  const up = upsertCard(db); let n = 0;
  for (const c of info) {
    if (!c || c.cardId == null) continue; // cardsInfo returns {} for ids deleted since findCards
    up.run(c.cardId, c.note, c.deckName, c.modelName, JSON.stringify(c.tags || []), stripHtml(c.question).slice(0, 500), stripHtml(c.answer).slice(0, 500),
      c.lapses ?? 0, c.reps ?? 0, c.interval ?? null, c.due ?? null, c.type ?? null, c.queue ?? null); n++;
  }
  return n;
}
function writeReviewsByCard(db, revs) {
  const ins = insertReview(db); let n = 0;
  for (const [cardId, list] of Object.entries(revs || {})) for (const r of list) n += ins.run(r.id, Number(cardId), new Date(r.id).toISOString(), r.ease, r.ivl, r.lastIvl, r.factor, r.time, r.type).changes;
  return n;
}

/** Add a note after duplicate check. Never overwrites or edits an existing note.
 *  type 'basic' (front/back) or 'cloze' (text with {{c1::...}}, optional extra). */
export async function addCard(client, { deck = 'MCAT Ascend', type = 'basic', front, back, text, extra = '', tags = [] }) {
  deck = String(deck || 'MCAT Ascend').trim();
  const cleanTags = (Array.isArray(tags) ? tags : String(tags).split(/[\s,]+/)).map(t => String(t).trim()).filter(Boolean).map(t => t.replace(/\s+/g, '_'));
  let note;
  if (type === 'cloze') {
    if (!text?.trim()) throw new Error('cloze text required');
    if (!/\{\{c\d+::[\s\S]+?\}\}/.test(text)) throw new Error('cloze text needs at least one {{c1::...}} deletion');
    if (text.length > 600 || extra.length > 600) throw new Error('card too long; keep it atomic');
    note = { deckName: deck, modelName: 'Cloze', fields: { Text: text, 'Back Extra': extra }, tags: ['mcat-ascend', ...cleanTags], options: { allowDuplicate: false, duplicateScope: 'deck' } };
  } else {
    if (!front?.trim() || !back?.trim()) throw new Error('front and back required');
    if (front.length > 400 || back.length > 600) throw new Error('card too long; keep it atomic');
    note = { deckName: deck, modelName: 'Basic', fields: { Front: front, Back: back }, tags: ['mcat-ascend', ...cleanTags], options: { allowDuplicate: false, duplicateScope: 'deck' } };
  }
  await client.call('createDeck', { deck });
  const [ok] = await client.call('canAddNotes', { notes: [note] });
  if (!ok) return { added: false, reason: 'duplicate or invalid note' };
  return { added: true, note_id: await client.call('addNote', { note }), deck, type: type === 'cloze' ? 'cloze' : 'basic' };
}

/** Live deck list from Anki, falling back to decks seen in synced cards. */
export async function ankiDecks(db, client) {
  try { const d = await client.call('deckNames'); if (Array.isArray(d)) return { live: true, decks: d.sort() }; } catch {}
  return { live: false, decks: db.prepare('SELECT DISTINCT deck FROM flashcard WHERE deck IS NOT NULL ORDER BY deck').all().map(r => r.deck) };
}

const STAGE = c => c.card_type === 0 ? 'new' : (c.card_type === 1 || c.card_type === 3 || c.queue === 1 || c.queue === 3) ? 'learning' : c.card_type === 2 ? (c.interval >= 21 ? 'mature' : 'young') : 'other';
const SKIP_TAG = /^(leech|marked|mcat-ascend)$/i;
/** Chapter keys for a card: its deck path, plus every hierarchical tag (AnKing/MileDown style "A::B::C"). */
export function chapterKeys(card) {
  const keys = [];
  if (card.deck) keys.push({ kind: 'deck', path: card.deck });
  let tags = []; try { tags = JSON.parse(card.tags || '[]'); } catch {}
  for (const t of tags) if (t.includes('::') && !SKIP_TAG.test(t)) keys.push({ kind: 'tag', path: t.replace(/^#/, '') });
  return keys;
}

/** What the user is working on: per-chapter progress (deck paths and hierarchical tags) and the cards in play now. All from synced records. */
export function ankiProgress(db, now = new Date(), { limit = 60 } = {}) {
  const since7 = new Date(now - 7 * 86400000).toISOString(), since30 = new Date(now - 30 * 86400000).toISOString();
  const cards = db.prepare('SELECT anki_card_id, deck, tags, front, lapses, reps, interval, card_type, queue FROM flashcard').all();
  const rev = new Map(db.prepare(`SELECT anki_card_id id, max(reviewed_at) last, sum(reviewed_at>=?) n7, sum(reviewed_at>=? AND review_type=1) r30, sum(reviewed_at>=? AND review_type=1 AND ease>1) p30
    FROM flashcard_review GROUP BY anki_card_id`).all(since7, since30, since30).map(r => [r.id, r]));
  const ch = new Map();
  for (const c of cards) {
    const r = rev.get(c.anki_card_id), st = STAGE(c);
    for (const k of chapterKeys(c)) {
      const id = k.kind + ':' + k.path;
      let g = ch.get(id); if (!g) ch.set(id, g = { kind: k.kind, path: k.path, name: k.path.split('::').pop().replace(/_/g, ' '), total: 0, new: 0, learning: 0, young: 0, mature: 0, other: 0, reviews_7d: 0, cards_7d: 0, r30: 0, p30: 0, lapses: 0, last_review: null });
      g.total++; g[st]++; g.lapses += c.lapses || 0;
      if (r) { g.reviews_7d += r.n7 || 0; if (r.n7) g.cards_7d++; g.r30 += r.r30 || 0; g.p30 += r.p30 || 0; if (!g.last_review || r.last > g.last_review) g.last_review = r.last; }
    }
  }
  const chapters = [...ch.values()].map(({ r30, p30, ...g }) => ({ ...g, started: g.total - g.new, pct_started: g.total ? (g.total - g.new) / g.total : 0, pct_mature: g.total ? g.mature / g.total : 0,
    retention_30d: r30 ? p30 / r30 : null, reviews_30d: r30, active: g.reviews_7d > 0 }));
  chapters.sort((a, b) => (b.reviews_7d - a.reviews_7d) || String(b.last_review || '').localeCompare(String(a.last_review || '')) || b.total - a.total);
  const tagChapters = chapters.filter(c => c.kind === 'tag'), deckChapters = chapters.filter(c => c.kind === 'deck');
  const working = cards.map(c => ({ c, r: rev.get(c.anki_card_id) })).filter(({ c, r }) => r?.n7 || c.queue === 1 || c.queue === 3)
    .map(({ c, r }) => ({ anki_card_id: c.anki_card_id, deck: c.deck, front: c.front, stage: STAGE(c), lapses: c.lapses, interval: c.interval, reviews_7d: r?.n7 || 0, last_review: r?.last || null,
      chapter: (chapterKeys(c).find(k => k.kind === 'tag') || chapterKeys(c)[0])?.path || null }))
    .sort((a, b) => String(b.last_review || '').localeCompare(String(a.last_review || ''))).slice(0, limit);
  return { as_of: getJson(db, 'anki_sync_state')?.at || null, total_cards: cards.length, working_on: working,
    working_count: cards.filter(c => rev.get(c.anki_card_id)?.n7 || c.queue === 1 || c.queue === 3).length,
    active_chapters: chapters.filter(c => c.active).length, deck_chapters: deckChapters.slice(0, limit), tag_chapters: tagChapters.slice(0, limit), tag_chapter_count: tagChapters.length };
}

export function ankiSummary(db, now = new Date()) {
  const cards = db.prepare(`SELECT count(*) total, sum(card_type=2 AND interval>=21) mature, sum(card_type=2 AND interval<21) young,
    sum(card_type IN (1,3)) learning, sum(card_type=0) new_cards, coalesce(sum(lapses),0) lapses FROM flashcard`).get();
  const since30 = new Date(now - 30 * 86400000).toISOString();
  // review_type 1 = review (not learning/relearn/cram). Retention = share of review answers not "Again".
  const rev = db.prepare(`SELECT count(*) n, sum(ease>1) passed, avg(time_ms) avg_ms FROM flashcard_review WHERE reviewed_at>=? AND review_type=1`).get(since30);
  const all = db.prepare(`SELECT count(*) n, avg(time_ms) avg_ms FROM flashcard_review WHERE reviewed_at>=? AND coalesce(review_type,0)<4`).get(since30);
  const daily = db.prepare(`SELECT date(reviewed_at) d, count(*) n FROM flashcard_review WHERE reviewed_at>=? AND coalesce(review_type,0)<4 GROUP BY d ORDER BY d`).all(since30);
  // slow / repeatedly-failed cards: median-based so one long pause doesn't dominate; times > 60s capped as idle
  const leeches = db.prepare(`SELECT f.anki_card_id, f.deck, f.front, f.lapses, f.reps FROM flashcard f WHERE f.lapses>=4 ORDER BY f.lapses DESC LIMIT 15`).all();
  const slow = db.prepare(`SELECT r.anki_card_id, f.front, f.deck, count(*) n, avg(min(r.time_ms,60000)) avg_ms FROM flashcard_review r JOIN flashcard f ON f.anki_card_id=r.anki_card_id
    WHERE r.reviewed_at>=? GROUP BY r.anki_card_id HAVING n>=3 ORDER BY avg_ms DESC LIMIT 10`).all(since30);
  const byDeck = db.prepare(`SELECT f.deck, count(*) n, sum(r.ease>1) passed FROM flashcard_review r JOIN flashcard f ON f.anki_card_id=r.anki_card_id
    WHERE r.reviewed_at>=? AND r.review_type=1 GROUP BY f.deck ORDER BY n DESC`).all(since30).map(d => ({ ...d, retention: d.n ? d.passed / d.n : null }));
  let due = null; try { due = JSON.parse(db.prepare("SELECT value FROM app_meta WHERE key='anki_due'").get()?.value || 'null'); } catch {}
  const textOnly = db.prepare("SELECT count(*) n FROM flashcard WHERE source='text'").get().n;
  return { ...cards, text_only_cards: textOnly, due_known: !!due, due_today: due?.count ?? 0, due_as_of: due?.at ?? null, reviews_30d: all.n,
    retention_30d: rev.n ? rev.passed / rev.n : null, avg_seconds: all.avg_ms ? all.avg_ms / 1000 : null, daily, leeches, slow, byDeck,
    connected: !!db.prepare("SELECT 1 FROM integration WHERE id='anki' AND status='connected'").get(),
    sync: { ...(getJson(db, 'anki_sync_state') || {}), error: getJson(db, 'anki_error') } };
}

export const stripHtml = s => String(s || '').replace(/<style[\s\S]*?<\/style>/gi, '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();

const LIVE_EVENTS = new Set(['shown', 'answered', 'closed', 'snapshot', 'sync_done']);
const SNAPSHOT_FRESH_MIN = 15;
const nn = v => (v != null && v !== '' && typeof v !== 'object' && Number.isInteger(+v) && +v >= 0 ? Math.min(+v, 1e9) : 0);
const sstr = (v, n) => (typeof v === 'string' ? v.slice(0, n) : '');
/** Whitelist-copy of an add-on snapshot: counts and names only, unknown keys (and any card text) dropped. */
export function sanitizeSnapshot(p) {
  p = p && typeof p === 'object' ? p : {};
  const deck = d => (d && typeof d === 'object' ? { id: nn(d.id), name: sstr(d.name, 300) } : null);
  const t = p.totals || {}, td = p.today || {};
  return {
    state: sstr(p.state, 40),
    current_deck: deck(p.current_deck),
    decks: (Array.isArray(p.decks) ? p.decks : []).slice(0, 400).map(d => ({ ...deck(d), new: nn(d?.new), learn: nn(d?.learn), review: nn(d?.review) })),
    totals: Object.fromEntries(['cards', 'new', 'learning', 'young', 'mature', 'suspended', 'due_today'].map(k => [k, nn(t[k])])),
    today: Object.fromEntries(['studied', 'seconds', 'again'].map(k => [k, nn(td[k])])),
    anki_version: sstr(p.anki_version, 40),
  };
}

/** Stores one event from the Anki add-on. Only ids, deck, tags, ease, time and card state; card text is never accepted. */
export function recordAnkiLive(db, ev, now = new Date()) {
  const event = String(ev.event || '');
  if (!LIVE_EVENTS.has(event)) { const e = new Error('event must be shown, answered, closed, snapshot or sync_done'); e.status = 400; throw e; }
  if (event === 'snapshot') { setMeta(db, 'anki_snapshot', JSON.stringify({ ...sanitizeSnapshot(ev), at: now.toISOString() })); return { ok: true }; }
  if (event === 'sync_done') return { ok: true, pull: true };
  const int = v => (Number.isInteger(+v) && v !== '' && v != null ? +v : null);
  const ease = int(ev.ease);
  if (event === 'answered' && !(ease >= 1 && ease <= 4)) { const e = new Error('ease must be 1-4'); e.status = 400; throw e; }
  const tags = Array.isArray(ev.tags) ? ev.tags.map(String).join(' ') : String(ev.tags || '');
  const st = k => { const v = int(ev[k]); return v != null && v >= 0 && v < 1e9 ? v : null; };
  const due = int(ev.due_days);
  db.prepare('INSERT INTO anki_live(at,event,card_id,note_id,deck,tags,ease,time_ms,queue,ivl,reps,lapses,due_days) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(now.toISOString(), event, int(ev.card_id), int(ev.note_id), ev.deck ? String(ev.deck).slice(0, 300) : null, tags.slice(0, 1000), event === 'answered' ? ease : null, int(ev.time_ms),
      int(ev.queue) != null && int(ev.queue) >= -3 && int(ev.queue) <= 4 ? int(ev.queue) : null, int(ev.ivl) != null && int(ev.ivl) > -1e9 && int(ev.ivl) < 1e9 ? int(ev.ivl) : null, st('reps'), st('lapses'),
      due != null && Math.abs(due) < 1e6 ? due : null);
  db.prepare('DELETE FROM anki_live WHERE id <= (SELECT max(id) FROM anki_live) - 2000').run();
  return { ok: true };
}

/** What the add-on last reported: the card on screen now (if the last event is under 10 minutes old), today's answers, and the latest collection snapshot. */
export function ankiLive(db, now = new Date()) {
  const last = db.prepare('SELECT * FROM anki_live ORDER BY id DESC LIMIT 1').get() || null;
  const fresh = !!last && last.event !== 'closed' && now - new Date(last.at) < 10 * 60e3;
  const since = new Date(now - 24 * 3600e3).toISOString();
  const s = db.prepare("SELECT count(*) n, sum(ease=1) again, sum(time_ms) ms FROM anki_live WHERE event='answered' AND at>=?").get(since);
  const decks = db.prepare("SELECT deck, count(*) n, sum(ease=1) again FROM anki_live WHERE event='answered' AND at>=? GROUP BY deck ORDER BY n DESC LIMIT 10").all(since);
  const snap = getJson(db, 'anki_snapshot');
  const age = snap?.at ? Math.max(0, (now - new Date(snap.at)) / 60e3) : null;
  return { connected: !!last || !!snap, last_event_at: last?.at || null,
    studying_now: fresh ? { deck: last.deck, card_id: last.card_id, tags: last.tags ? last.tags.split(' ') : [], event: last.event, queue: last.queue, ivl: last.ivl, reps: last.reps, lapses: last.lapses, due_days: last.due_days } : null,
    last_24h: { answered: s.n || 0, again: s.again || 0, minutes: Math.round((s.ms || 0) / 60000), decks },
    snapshot: snap || null, snapshot_age_min: age == null ? null : Math.round(age * 10) / 10, snapshot_fresh: age != null && age < SNAPSHOT_FRESH_MIN };
}

/** Compact Anki live state for the tutor: current deck, top 15 decks by due, totals, today. Null when no snapshot. */
export function ankiSnapshotForTutor(db, now = new Date()) {
  const l = ankiLive(db, now);
  if (!l.snapshot) return null;
  const { state, current_deck, decks, totals, today, anki_version } = l.snapshot;
  return { fresh: l.snapshot_fresh, age_min: l.snapshot_age_min, state, current_deck, anki_version, totals, today,
    decks_by_due: decks.map(d => ({ ...d, due: d.new + d.learn + d.review })).sort((a, b) => b.due - a.due).slice(0, 15) };
}

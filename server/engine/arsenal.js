// "Your arsenal": the user's own resources (from the Command Center), their strategies, links and personal notes.
// Stored: resource rows, strategy items, links, notes. NEVER stored: progress. Done/total, pace and counts are derived on read from
// plan items and logged question_attempts.
import crypto from 'node:crypto';
import { tx } from '../db.js';
import { today, daysBetween } from './services.js';
import { AAMC_QBANK_RE } from './qbankNames.js';

const sha = s => crypto.createHash('sha1').update(s).digest('hex').slice(0, 32);
const NOW = () => new Date().toISOString();
// uid from the section title WITHOUT its "(expires ...)" part, so changing an expiry date updates the row instead of duplicating it
export const resourceUid = (provider, name) => sha(`cc-resource|${provider}|${name}`);
export const strategyUid = (kind, k) => sha(`cc-strategy|${kind}|${k}`);
export const STRAT_KEYS = ['cars', 'cp', 'bb', 'ps', 'general'];
export const STRAT_LABEL = { cars: 'CARS', cp: 'C/P', bb: 'B/B', ps: 'P/S', general: 'General / Test day' };

// ---------- links ----------
const OFFICIAL = /(^|\.)(aamc\.org|uworld\.com|blueprintprep\.com|ankiweb\.net|jackwestin\.com|khanacademy\.org|reddit\.com)$/;
/**
 * Structural check only: the app never opens or fetches a link. 'unverified' = placeholder / malformed / unknown site;
 * 'unchecked' = looks like a real address on a well-known site, but nobody (and nothing) has confirmed it works.
 */
export function classifyLink(url) {
  let u;
  try { u = new URL(String(url)); } catch { return { state: 'unverified', reason: 'not a valid web address' }; }
  if (!['http:', 'https:'].includes(u.protocol)) return { state: 'unverified', reason: 'not a web link' };
  if (/[<>{}]|%3c|%7b|placeholder|example|your[-_]?(link|url|id)|xxx|todo|changeme/i.test(u.href)) return { state: 'unverified', reason: 'looks like a placeholder' };
  const host = u.hostname.replace(/^www\./, '').toLowerCase();
  if (!OFFICIAL.test(host)) return { state: 'unverified', reason: 'unfamiliar site; cannot be confirmed' };
  if (/(^|\.)reddit\.com$/.test(host)) {
    const m = /^\/r\/[^/]+\/comments\/([^/]+)/.exec(u.pathname);
    if (m) {
      // real post ids are 5-8 chars of base36 and (in practice) contain a digit; a word slug is a stand-in
      if (!/^[a-z0-9]{5,8}$/.test(m[1]) || !/\d/.test(m[1])) return { state: 'unverified', reason: 'Reddit post link without a real post id' };
    } else if (/\/comments\b/.test(u.pathname)) return { state: 'unverified', reason: 'Reddit post link without a real post id' };
  }
  return { state: 'unchecked', reason: 'Looks like a real address, but the app never opens or tests links, so it is not confirmed.' };
}

// ---------- import ----------
/** Store parsed DATA.resources/strats/links. Idempotent: deterministic uids; rows only change (and get a new updated_at) when the file changed. */
export function importArsenal(db, parsed) {
  const rep = { resources: 0, resources_changed: 0, strategy_items: 0, links: 0 };
  if (!parsed) return rep;
  tx(db, () => {
    const now = NOW();
    for (const [i, r] of (parsed.resources || []).entries()) {
      const uid = resourceUid(r.provider, r.name);
      const kind = /\bFL\b|sample test|full-length/i.test(r.name) ? 'exam' : /deck|captain|pankow|equations|anki/i.test(`${r.name} ${r.section}`) ? 'deck' : 'qbank';
      db.prepare('DELETE FROM sync_tombstone WHERE uid=?').run(uid);
      const cur = db.prepare('SELECT * FROM resource WHERE uid=?').get(uid);
      if (!cur) {
        db.prepare(`INSERT INTO resource(uid,provider,name,kind,expires_on,total_items,completed_items,priority,detail,phase,target,status,section,origin,ord,updated_at)
          VALUES (?,?,?,?,?,0,0,2,?,?,?,?,?,'command_center',?,?)`).run(uid, r.provider, r.name, kind, r.expires_on, r.detail, r.phase, r.target, r.status, r.section, r.section_idx * 1000 + i, now);
        rep.resources++;
      } else {
        const same = cur.provider === r.provider && cur.expires_on === r.expires_on && cur.detail === r.detail && cur.phase === r.phase && cur.target === r.target
          && cur.status === r.status && cur.section === r.section && cur.origin === 'command_center';
        if (!same) {
          db.prepare("UPDATE resource SET provider=?,expires_on=?,detail=?,phase=?,target=?,status=?,section=?,origin='command_center',ord=?,updated_at=? WHERE uid=?")
            .run(r.provider, r.expires_on, r.detail, r.phase, r.target, r.status, r.section, r.section_idx * 1000 + i, now, uid);
          rep.resources_changed++;
        }
      }
    }
    for (const kind of ['cars_timing', 'sci_timing', 'advice']) for (const [i, it] of (parsed.strategies?.[kind] || []).entries()) {
      const uid = strategyUid(kind, it.k), cur = db.prepare('SELECT v, idx FROM strategy_item WHERE uid=?').get(uid);
      if (!cur) { db.prepare('INSERT INTO strategy_item(uid,kind,idx,k,v,updated_at) VALUES (?,?,?,?,?,?)').run(uid, kind, i, it.k, it.v, now); rep.strategy_items++; }
      else if (cur.v !== it.v || cur.idx !== i) db.prepare('UPDATE strategy_item SET v=?, idx=?, updated_at=? WHERE uid=?').run(it.v, i, now, uid);
    }
    for (const [k, url] of Object.entries(parsed.links || {})) {
      const cur = db.prepare('SELECT url FROM resource_link WHERE key=?').get(k);
      if (!cur) { db.prepare('INSERT INTO resource_link(key,url,updated_at) VALUES (?,?,?)').run(k, url, now); rep.links++; }
      else if (cur.url !== url) { db.prepare('UPDATE resource_link SET url=?, updated_at=? WHERE key=?').run(url, now, k); }
    }
  });
  return rep;
}

// ---------- personal notes ----------
export function getStratNotes(db) {
  const out = Object.fromEntries(STRAT_KEYS.map(k => [k, { body: '', updated_at: null }]));
  for (const r of db.prepare('SELECT * FROM strat_note').all()) if (out[r.key]) out[r.key] = { body: r.body, updated_at: r.updated_at };
  return out;
}
export function saveStratNote(db, key, body) {
  if (!STRAT_KEYS.includes(key)) throw Object.assign(new Error('unknown notes section'), { status: 400 });
  if (typeof body !== 'string' || body.length > 30000) throw Object.assign(new Error('notes must be text under 30,000 characters'), { status: 400 });
  db.prepare('INSERT INTO strat_note(key,body,updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET body=excluded.body, updated_at=excluded.updated_at').run(key, body, NOW());
  return getStratNotes(db)[key];
}
/**
 * Notes pasted from the original page (localStorage "mcat_strat_notes": {cars, cp, bb, ps, general}). Fills empty sections only;
 * a section you already wrote in the app is kept and reported.
 */
export function importStratNotes(db, obj) {
  const rep = { imported: [], kept_existing: [], ignored: [] };
  if (!obj || typeof obj !== 'object') return rep;
  const cur = getStratNotes(db);
  for (const [k, v] of Object.entries(obj)) {
    if (!STRAT_KEYS.includes(k) || typeof v !== 'string') { rep.ignored.push(k); continue; }
    if (!v.trim()) continue;
    if (cur[k].body.trim() && cur[k].body !== v) { rep.kept_existing.push(k); continue; }
    if (cur[k].body === v) continue;
    saveStratNote(db, k, v.slice(0, 30000)); rep.imported.push(k);
  }
  return rep;
}
export const looksLikeStratNotes = o => o && typeof o === 'object' && !Array.isArray(o) && Object.keys(o).some(k => STRAT_KEYS.includes(k)) && Object.values(o).every(v => typeof v === 'string');

export function getStrategies(db) {
  const items = kind => db.prepare('SELECT k, v FROM strategy_item WHERE kind=? ORDER BY idx').all(kind).map(r => ({ ...r }));
  return { cars_timing: items('cars_timing'), sci_timing: items('sci_timing'), advice: items('advice').map(a => ({ topic: a.k, text: a.v })), notes: getStratNotes(db) };
}

// ---------- derived progress ----------
const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** "Nov 15–16", "Oct 8 – Jan 25", "Daily Oct 8 – Jan 25", "Oct 8 onward", "Dec 29" -> [startDate, endDate] among plan dates, or null. */
export function phaseRange(phase, planDates) {
  const m = /([A-Z][a-z]{2})[a-z]*\.?\s+(\d{1,2})(?:\s*[–—-]\s*(?:([A-Z][a-z]{2})[a-z]*\.?\s+)?(\d{1,2}))?/.exec(phase || '');
  if (!m || !planDates.length) return null;
  const MON = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
  const md = (mon, d) => { const i = MON.indexOf(mon.toLowerCase()); return i < 0 ? null : `-${String(i + 1).padStart(2, '0')}-${String(+d).padStart(2, '0')}`; };
  const s = md(m[1], m[2]); if (!s) return null;
  const start = planDates.find(d => d.endsWith(s)); if (!start) return null;
  let end = start;
  if (m[4]) { const e = md(m[3] || m[1], m[4]); end = e && planDates.find(d => d >= start && d.endsWith(e)); if (!end) return null; }
  else if (/onward|and on|ongoing/i.test(phase)) end = planDates.at(-1);
  return [start, end];
}

function matcherFor(name, kind) {
  const n = name.replace(/\(.*?\)/g, '').replace(/\s+/g, ' ').trim(), low = n.toLowerCase();
  const label = (re, src, extra = {}) => ({ re, src, ...extra });
  if (/uworld/.test(low)) return label(/uworld/i, 'uworld');
  if (/blueprint/.test(low)) return label(/blueprint/i, 'blueprint');
  if (/jack westin|\bjw\b/.test(low)) return label(/\bJW\b|jack\s*westin/i, 'jackwestin');
  if (/captain hook/.test(low)) return label(/captain\s*hook/i, null, { deck: 'captain' });
  if (/pankow/.test(low)) return label(/pankow/i, null, { deck: 'pankow' });
  if (/essential equations/.test(low)) return label(/essential\s*equations/i, null, { deck: 'equations' });
  if (/section bank/.test(low)) return label(/section\s*bank/i, 'aamc');
  if (/aamc.*cars|cars.*(qb|q-?bank|question bank)/.test(low)) return label(new RegExp(`AAMC\\s*CARS|${AAMC_QBANK_RE.source}`, 'i'), 'aamc');
  if (/sample (test|exam)/.test(low)) return label(/AAMC\s*sample|sample\s*(test|exam)/i, 'aamc', { exam: true });
  const re = new RegExp(n.split(/\s+/).map(esc).join('\\s*') + (/\w$/.test(n) ? '\\b' : ''), 'i');
  return label(re, /aamc/.test(low) ? 'aamc' : null, { exam: kind === 'exam' });
}

/** The user's arsenal with progress derived from stored records. */
export function getArsenal(db, now = new Date()) {
  const rows = db.prepare("SELECT * FROM resource WHERE origin='command_center' ORDER BY ord, id").all();
  const t = today(now);
  const planDates = db.prepare('SELECT date FROM plan_day ORDER BY date').all().map(r => r.date);
  const items = db.prepare("SELECT i.label, i.date, i.done_at, d.type FROM plan_item i JOIN plan_day d ON d.date=i.date WHERE i.cat IS NOT 'life' AND coalesce(i.status,'') != 'dropped' ORDER BY i.date, i.idx").all();
  const attempts = Object.fromEntries(db.prepare('SELECT q.source, count(*) n, sum(a.correct) k FROM question_attempt a JOIN question_record q ON q.id=a.question_id GROUP BY q.source').all().map(r => [r.source, r]));
  const exams = db.prepare("SELECT provider, name, total, taken_on FROM exam ORDER BY taken_on").all();
  const decks = db.prepare("SELECT deck, count(*) n, sum(reps) reps FROM flashcard GROUP BY deck").all();
  const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');

  const rs = rows.map(r => {
    const m = matcherFor(r.name, r.kind), range = phaseRange(r.phase, planDates);
    return { r, m, range, span: range ? daysBetween(range[0], range[1]) : Infinity };
  });
  const owned = new Map(rs.map(x => [x, []]));
  for (const it of items) {
    const cands = rs.filter(x => (!x.range || (it.date >= x.range[0] && it.date <= x.range[1])) && (x.m.re.test(it.label) || (x.m.exam && x.m.re.test(it.type))));
    if (!cands.length) continue;
    const best = Math.min(...cands.map(c => c.span));
    for (const c of cands) if (c.span === best) owned.get(c).push(it);
  }
  const qs = label => { const m = /(\d+)\s*Qs?\b/i.exec(label); return m ? +m[1] : 0; };
  const links = getLinks(db);
  const linkFor = r => {
    const low = r.name.toLowerCase();
    const key = /uworld/.test(low) ? 'uworld' : /blueprint/.test(low) ? 'blueprint' : /captain/.test(low) ? 'captain_hook' : /pankow/.test(low) ? 'pankow' : /jack westin|\bjw\b/.test(low) ? 'cars_pw'
      : /essential equations/.test(low) ? 'anki' : /aamc/.test(low) ? 'aamc' : null;
    return key ? links.find(l => l.key === key) || null : null;
  };

  const groups = [];
  for (const x of rs) {
    const { r, m } = x, its = owned.get(x);
    const total = its.length, done = its.filter(i => i.done_at).length;
    const daysLeft = r.expires_on ? Math.ceil(daysBetween(t, r.expires_on)) : null;
    const remaining = total - done, remainingQs = its.filter(i => !i.done_at).reduce((a, i) => a + qs(i.label), 0);
    const per = n => (daysLeft != null && daysLeft > 0 && n > 0) ? Math.ceil(n / daysLeft * 10) / 10 : null;
    const late = r.expires_on ? its.filter(i => !i.done_at && i.date > r.expires_on).length : 0;
    const overdue = its.filter(i => !i.done_at && i.date < t).length;
    const exam = m.exam ? exams.filter(e => norm(e.name).includes(norm(r.name.replace(/\(.*?\)/g, ''))) || (/sample/i.test(r.name) && /sample/i.test(e.name || ''))).at(-1) : null;
    const deck = m.deck ? decks.filter(d => norm(d.deck).includes(m.deck)) : [];
    const row = {
      id: r.id, uid: r.uid, name: r.name, detail: r.detail, phase: r.phase, target: r.target, status: r.status, kind: r.kind,
      plan: { total, done, qs_planned: its.reduce((a, i) => a + qs(i.label), 0), qs_done: its.filter(i => i.done_at).reduce((a, i) => a + qs(i.label), 0), overdue,
        tracked: total > 0, range: x.range },
      complete: total > 0 && done === total,
      pace: { remaining, remaining_qs: remainingQs, per_day: per(remaining), qs_per_day: per(remainingQs), scheduled_after_expiry: late },
      score: exam?.total ?? null, score_date: exam?.taken_on ?? null,
      cards: deck.length ? { count: deck.reduce((a, d) => a + d.n, 0), reviews: deck.reduce((a, d) => a + (d.reps || 0), 0) } : null,
      link: linkFor(r), source: m.src,
    };
    let g = groups.find(g => g.title === r.section);
    if (!g) {
      const level = daysLeft == null ? null : daysLeft < 0 ? 'expired' : daysLeft <= 30 ? 'critical' : daysLeft <= 60 ? 'soon' : null;
      g = { title: r.section, provider: r.provider, expires_on: r.expires_on, days_left: daysLeft, level, rows: [], logged: [] };
      groups.push(g);
    }
    g.rows.push(row);
  }
  for (const g of groups) {
    const srcs = [...new Set(g.rows.filter(r => r.kind === 'qbank').map(r => r.source).filter(Boolean))];
    g.logged = srcs.filter(s => attempts[s]).map(s => ({ source: s, n: attempts[s].n, correct: attempts[s].k || 0 }));
  }
  return { today: t, groups, links, has_data: rows.length > 0, any_expiring: groups.some(g => g.level === 'critical' || g.level === 'expired') };
}

export function getLinks(db) {
  return db.prepare('SELECT key, url FROM resource_link ORDER BY key').all().map(l => ({ key: l.key, url: l.url, ...classifyLink(l.url) }));
}

/** One short line for the tutor: what the student actually owns and how it is going (derived, never invented). */
export function resourceLine(db, now = new Date()) {
  const a = getArsenal(db, now);
  if (!a.has_data) return '';
  const parts = [];
  for (const g of a.groups) for (const r of g.rows) {
    const bits = [r.plan.tracked ? `${r.plan.done}/${r.plan.total} planned tasks done` : null, g.days_left != null && g.days_left >= 0 && g.days_left <= 60 ? `access ends in ${g.days_left}d` : g.days_left < 0 ? 'access expired' : null].filter(Boolean);
    parts.push(`${r.name}${bits.length ? ` (${bits.join(', ')})` : ''}`);
  }
  return parts.join('; ');
}

/** Name of the student's own resource to prefer for a section's practice, or null. */
export function preferredResource(db, section, now = new Date()) {
  const a = getArsenal(db, now);
  if (!a.has_data) return null;
  const rows = a.groups.filter(g => g.level !== 'expired').flatMap(g => g.rows);
  const find = re => rows.find(r => re.test(r.name) && r.kind !== 'exam')?.name || null;
  switch (section) {
    case 'CARS': return find(/jack westin|\bjw\b/i) || find(/cars/i);
    case 'CP': case 'BB': return find(/section bank/i) || find(/uworld/i);
    case 'PS': return find(/section bank/i) || find(/uworld/i);
    default: return find(/uworld/i);
  }
}

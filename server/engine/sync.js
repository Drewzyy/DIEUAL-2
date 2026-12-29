// Multi-device sync through the Obsidian vault.
// Each device writes ONE file it alone owns: <vault>/MCAT Ascend Sync/<device>.md (a full snapshot, JSON in a code block).
// Each device reads every other device's file and merges by global uid. Because no two devices ever write the
// same file, Obsidian Sync / OneDrive / Drive / Syncthing / git can't create edit conflicts.
// Merge rules: attempts, sessions, XP, generated questions are immutable (union). Profile, resources, missed reviews,
// timed question reviews, exams, plan items, daily reflections and daily tasks (ticks, moves, renames, removals, amounts done): newest updated_at wins. Attempt edits: newest edit wins. Resource, attempt and exam deletes travel as tombstones. Concept memory state is rebuilt from all attempts.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { tx, getMeta, setMeta } from '../db.js';
import { rebuildConceptStates, deleteAttempt, deleteExam } from './services.js';
import { reclassifyMisses } from './errorTypes.js';
import { UNTOUCHED, ensureTaskUids } from './taskIds.js';

export const SYNC_DIR = 'MCAT Ascend Sync';
const FORMAT = 1;
const iso = s => { if (!s) return '1970-01-01T00:00:00.000Z'; const d = new Date(s.includes('T') ? s : s.replace(' ', 'T') + 'Z'); return isNaN(d) ? '1970-01-01T00:00:00.000Z' : d.toISOString(); };

export function deviceInfo(db) {
  const host = os.hostname();
  let id = getMeta(db, 'device_id');
  // a data folder copied to another computer must not keep writing the same file
  if (!id || getMeta(db, 'device_host') !== host) {
    id = crypto.randomBytes(6).toString('hex');
    setMeta(db, 'device_id', id); setMeta(db, 'device_host', host);
  }
  return { id, name: getMeta(db, 'device_name') || host };
}

const TASK = ['mission_date', 'kind', 'title', 'objective', 'reason', 'resource', 'minutes', 'question_count', 'success_criteria', 'concept_id', 'priority', 'done', 'done_at', 'updated_at', 'removed', 'actual', 'counted'];
export function exportSnapshot(db) {
  const dev = deviceInfo(db);
  for (const r of db.prepare('SELECT DISTINCT mission_date d FROM mission_task WHERE uid IS NULL').all()) ensureTaskUids(db, r.d);
  const all = sql => db.prepare(sql).all();
  const missed = all(`SELECT m.*, a.uid attempt_uid FROM missed_review m JOIN question_attempt a ON a.id=m.attempt_id`);
  const cats = db.prepare('SELECT category FROM error_classification WHERE missed_id=?');
  const profile = db.prepare('SELECT * FROM user_profile WHERE id=1').get();
  return {
    format: FORMAT, device: dev.id, name: dev.name, exported_at: new Date().toISOString(),
    profile: { ...profile, updated_at: iso(profile.updated_at) },
    resources: all('SELECT uid,provider,name,kind,start_date,expires_on,total_items,completed_items,priority,subjects,created_at,updated_at,detail,phase,target,status,section,origin,ord FROM resource'),
    strategy_items: all('SELECT uid,kind,idx,k,v,updated_at FROM strategy_item'),
    resource_links: all('SELECT key,url,updated_at FROM resource_link'),
    strat_notes: all('SELECT key,body,updated_at FROM strat_note'),
    questions: all('SELECT uid,source,external_id,concept_id,topic_id,section,question_type,stem_note,topic_label,pct_others,created_at,updated_at FROM question_record'),
    attempts: all(`SELECT a.uid, q.uid question_uid, a.attempted_at, a.correct, a.confidence, a.seconds, a.my_answer, a.correct_answer,
      a.blind_review_answer, a.blind_review_correct, a.reasoning, a.updated_at, a.edited_at FROM question_attempt a JOIN question_record q ON q.id=a.question_id`),
    missed: missed.map(({ id, attempt_id, resolved_by_attempt, ...m }) => ({ ...m,
      resolved_by_uid: resolved_by_attempt ? db.prepare('SELECT uid FROM question_attempt WHERE id=?').get(resolved_by_attempt)?.uid : null,
      categories: cats.all(id).map(c => c.category) })),
    question_reviews: all(`SELECT r.uid, a.uid attempt_uid, r.started_at, r.ended_at, r.seconds, r.understood, r.created_at, r.updated_at
      FROM question_review r JOIN question_attempt a ON a.id=r.attempt_id`),
    exams: all('SELECT uid,taken_on,provider,name,total,cp,cars,bb,ps,minutes,confidence,notes,updated_at FROM exam'),
    sessions: all('SELECT uid,started_at,ended_at,kind,task,planned_minutes,interruptions,completed,updated_at FROM study_session'),
    xp: all("SELECT occurred_at,kind,points,ref FROM xp_event WHERE ref NOT LIKE '%@%'"),
    generated: all(`SELECT g.uid,g.concept_id,g.mode,g.difficulty,g.passage,g.stem,g.choices,g.status,g.verifier_notes,g.created_at,g.updated_at,
      k.answer,k.explanation,k.distractor_notes FROM generated_question g LEFT JOIN generated_answer_key k ON k.question_id=g.id`),
    tombstones: all('SELECT * FROM sync_tombstone'),
    reflections: all('SELECT date,body,updated_at FROM reflection'),
    plan_days: all('SELECT * FROM plan_day'),
    plan_items: all('SELECT uid,date,idx,label,cat,source_key,done_at,updated_at,status,orig_date,status_note,actual,counted FROM plan_item'),
    // only daily tasks the student changed: each device builds its own untouched ones
    mission_tasks: db.prepare(`SELECT uid,${TASK.join(',')} FROM mission_task WHERE updated_at>?`).all(UNTOUCHED),
    gcal_events: all('SELECT key,event_id,calendar_id,date,hash,deleted,updated_at FROM gcal_event'),
    gcal_locks: all('SELECT day,device,at FROM gcal_lock'),
    // which Discord messages were already posted (key + who/when), so only one device posts each. No webhook URL, ever.
    discord_sent: all('SELECT key,type,day,title,device,sent_at,updated_at FROM discord_sent'),
  };
}

/** Atomically write this device's snapshot into the vault. */
export function writeSyncFile(db, vaultDir) {
  const snap = exportSnapshot(db);
  const dir = path.join(vaultDir, SYNC_DIR);
  fs.mkdirSync(dir, { recursive: true });
  const body = `---\nmcat-ascend-sync: ${FORMAT}\ndevice: ${snap.device}\nname: ${JSON.stringify(snap.name)}\nexported_at: ${snap.exported_at}\n---\n` +
    `MCAT Ascend sync data for **${snap.name}**. Written automatically; do not edit. Deleting it removes nothing from other devices.\n\n` +
    '```json\n' + JSON.stringify(snap) + '\n```\n';
  const file = path.join(dir, `${snap.device}.md`), tmp = path.join(dir, `.${snap.device}.tmp`);
  fs.writeFileSync(tmp, body); fs.renameSync(tmp, file);
  setMeta(db, 'sync_last_export', snap.exported_at);
  return { file: path.relative(vaultDir, file), bytes: body.length };
}

export function parseSyncFile(text) {
  const m = /```json\n([\s\S]*?)\n```/.exec(text);
  if (!m) throw new Error('no data block');
  const snap = JSON.parse(m[1]);
  if (snap.format !== FORMAT || !snap.device) throw new Error('unsupported sync format');
  return snap;
}

/** Read every other device's file whose mtime changed and merge it. */
export function importSyncFiles(db, vaultDir, { force = false } = {}) {
  const dir = path.join(vaultDir, SYNC_DIR);
  const me = deviceInfo(db).id, report = [];
  if (!fs.existsSync(dir)) return report;
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith('.md') || f === `${me}.md`) continue;
    const abs = path.join(dir, f), mtime = fs.statSync(abs).mtimeMs;
    const known = db.prepare('SELECT file_mtime FROM sync_device WHERE device=?').get(f.slice(0, -3));
    if (!force && known?.file_mtime === mtime) continue;
    try {
      const snap = parseSyncFile(fs.readFileSync(abs, 'utf8'));
      if (snap.device === me) continue;
      const counts = mergeSnapshot(db, snap);
      db.prepare(`INSERT INTO sync_device(device,name,file_mtime,last_import,exported_at) VALUES (?,?,?,?,?) ON CONFLICT(device) DO UPDATE SET
        name=excluded.name,file_mtime=excluded.file_mtime,last_import=excluded.last_import,exported_at=excluded.exported_at`).run(snap.device, snap.name, mtime, new Date().toISOString(), snap.exported_at);
      report.push({ device: snap.device, name: snap.name, ...counts });
    } catch (e) { report.push({ file: f, error: e.message }); }
  }
  return report;
}

export function mergeSnapshot(db, s) {
  const c = { added: 0, updated: 0 };
  const newer = (remote, local) => iso(remote) > iso(local);
  tx(db, () => {
    const dead = new Set(db.prepare('SELECT uid FROM sync_tombstone').all().map(r => r.uid));
    for (const t of s.tombstones || []) {
      db.prepare('INSERT OR IGNORE INTO sync_tombstone VALUES (?,?,?)').run(t.uid, t.kind, t.deleted_at);
      if (t.kind === 'resource' && db.prepare('DELETE FROM resource WHERE uid=?').run(t.uid).changes) c.updated++;
      const gone = t.kind === 'attempt' ? db.prepare('SELECT id FROM question_attempt WHERE uid=?').get(t.uid) : t.kind === 'exam' ? db.prepare('SELECT id FROM exam WHERE uid=?').get(t.uid) : null;
      if (gone) { (t.kind === 'exam' ? deleteExam : deleteAttempt)(db, gone.id); c.updated++; }
      dead.add(t.uid);
    }
    // profile: newest wins, but an unset field never erases a set one
    const p = db.prepare('SELECT * FROM user_profile WHERE id=1').get();
    if (s.profile && newer(s.profile.updated_at, p.updated_at)) {
      const keys = ['name', 'exam_date', 'target_score', 'daily_hours', 'rest_days', 'timezone', 'theme', 'accent', 'coach_name', 'coach_image', 'onboarding'];
      const vals = keys.map(k => s.profile[k] ?? p[k]);
      db.prepare(`UPDATE user_profile SET ${keys.map(k => k + '=?').join(',')}, updated_at=? WHERE id=1`).run(...vals, iso(s.profile.updated_at));
      c.updated++;
    }
    for (const r of s.resources || []) {
      if (dead.has(r.uid)) continue;
      const l = db.prepare('SELECT updated_at FROM resource WHERE uid=?').get(r.uid);
      const v = [r.provider, r.name, r.kind, r.start_date, r.expires_on, r.total_items, r.completed_items, r.priority, r.subjects, r.detail ?? null, r.phase ?? null, r.target ?? null, r.status ?? null, r.section ?? null, r.origin ?? null, r.ord ?? null];
      if (!l) { db.prepare('INSERT INTO resource(provider,name,kind,start_date,expires_on,total_items,completed_items,priority,subjects,detail,phase,target,status,section,origin,ord,created_at,uid,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(...v, r.created_at, r.uid, r.updated_at); c.added++; }
      else if (newer(r.updated_at, l.updated_at)) { db.prepare('UPDATE resource SET provider=?,name=?,kind=?,start_date=?,expires_on=?,total_items=?,completed_items=?,priority=?,subjects=?,detail=?,phase=?,target=?,status=?,section=?,origin=?,ord=?,updated_at=? WHERE uid=?').run(...v, r.updated_at, r.uid); c.updated++; }
    }
    // arsenal extras: newest wins per row
    for (const x of s.strategy_items || []) {
      const l = db.prepare('SELECT updated_at FROM strategy_item WHERE uid=?').get(x.uid);
      if (!l) { db.prepare('INSERT INTO strategy_item(uid,kind,idx,k,v,updated_at) VALUES (?,?,?,?,?,?)').run(x.uid, x.kind, x.idx, x.k, x.v, x.updated_at); c.added++; }
      else if (newer(x.updated_at, l.updated_at)) { db.prepare('UPDATE strategy_item SET kind=?,idx=?,k=?,v=?,updated_at=? WHERE uid=?').run(x.kind, x.idx, x.k, x.v, x.updated_at, x.uid); c.updated++; }
    }
    for (const x of s.resource_links || []) {
      const l = db.prepare('SELECT updated_at FROM resource_link WHERE key=?').get(x.key);
      if (!l) { db.prepare('INSERT INTO resource_link(key,url,updated_at) VALUES (?,?,?)').run(x.key, x.url, x.updated_at); c.added++; }
      else if (newer(x.updated_at, l.updated_at)) { db.prepare('UPDATE resource_link SET url=?,updated_at=? WHERE key=?').run(x.url, x.updated_at, x.key); c.updated++; }
    }
    for (const x of s.strat_notes || []) {
      const l = db.prepare('SELECT updated_at FROM strat_note WHERE key=?').get(x.key);
      if (!l) { db.prepare('INSERT INTO strat_note(key,body,updated_at) VALUES (?,?,?)').run(x.key, x.body, x.updated_at); c.added++; }
      else if (newer(x.updated_at, l.updated_at)) { db.prepare('UPDATE strat_note SET body=?,updated_at=? WHERE key=?').run(x.body, x.updated_at, x.key); c.updated++; }
    }
    // questions: same (source, external_id) logged on two devices is one question
    const qid = new Map();
    for (const q of s.questions || []) {
      let l = db.prepare('SELECT id FROM question_record WHERE uid=?').get(q.uid);
      if (!l && q.external_id) l = db.prepare('SELECT id FROM question_record WHERE source=? AND external_id=?').get(q.source, q.external_id);
      if (!l) {
        const okConcept = !q.concept_id || db.prepare('SELECT 1 FROM concept WHERE id=?').get(q.concept_id);
        l = { id: Number(db.prepare('INSERT INTO question_record(source,external_id,concept_id,topic_id,section,question_type,stem_note,topic_label,pct_others,created_at,uid,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
          .run(q.source, q.external_id, okConcept ? q.concept_id : null, q.topic_id, q.section, q.question_type, q.stem_note, q.topic_label ?? null, q.pct_others ?? null, q.created_at, q.uid, q.updated_at).lastInsertRowid) };
        c.added++;
      }
      qid.set(q.uid, l.id);
    }
    const aid = uid => db.prepare('SELECT id FROM question_attempt WHERE uid=?').get(uid)?.id;
    for (const a of s.attempts || []) {
      if (dead.has(a.uid)) continue;
      const have = db.prepare('SELECT id, edited_at FROM question_attempt WHERE uid=?').get(a.uid);
      if (have) {
        // attempts only change when the student edits one: the newest edit wins
        if (a.edited_at && newer(a.edited_at, have.edited_at)) {
          db.prepare('UPDATE question_attempt SET correct=?, confidence=?, seconds=?, my_answer=?, correct_answer=?, reasoning=?, updated_at=?, edited_at=?, idem_key=NULL WHERE id=?')
            .run(a.correct, a.confidence, a.seconds, a.my_answer, a.correct_answer, a.reasoning, a.updated_at, a.edited_at, have.id);
          c.updated++;
        }
        continue;
      }
      if (!qid.has(a.question_uid)) continue;
      db.prepare(`INSERT INTO question_attempt(question_id,attempted_at,correct,confidence,seconds,my_answer,correct_answer,blind_review_answer,blind_review_correct,reasoning,uid,updated_at,edited_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(qid.get(a.question_uid), a.attempted_at, a.correct, a.confidence, a.seconds, a.my_answer, a.correct_answer, a.blind_review_answer, a.blind_review_correct, a.reasoning, a.uid, a.updated_at, a.edited_at ?? null);
      c.added++;
    }
    for (const r of s.question_reviews || []) {
      const attempt = aid(r.attempt_uid); if (!attempt) continue;
      const l = db.prepare('SELECT updated_at, ended_at FROM question_review WHERE uid=?').get(r.uid);
      const v = [r.started_at, r.ended_at, r.seconds, r.understood];
      if (!l) { db.prepare('INSERT INTO question_review(attempt_id,started_at,ended_at,seconds,understood,created_at,uid,updated_at) VALUES (?,?,?,?,?,?,?,?)').run(attempt, ...v, r.created_at, r.uid, r.updated_at); c.added++; }
      else if (newer(r.updated_at, l.updated_at) || (iso(r.updated_at) === iso(l.updated_at) && r.ended_at && !l.ended_at)) { db.prepare('UPDATE question_review SET started_at=?,ended_at=?,seconds=?,understood=?,updated_at=? WHERE uid=?').run(...v, r.updated_at, r.uid); c.updated++; }
    }
    const F = ['status', 'testing_what', 'asking_what', 'why_wrong', 'path_to_correct', 'corrected_understanding', 'takeaway', 'reviewed_at', 'resolved_at', 'mindset', 'guessed', 'strategy_note', 'time_note', 'category_source'];
    for (const m of s.missed || []) {
      const attempt = aid(m.attempt_uid); if (!attempt) continue;
      const l = db.prepare('SELECT id, updated_at FROM missed_review WHERE uid=? OR attempt_id=?').get(m.uid, attempt);
      const resolvedBy = m.resolved_by_uid ? aid(m.resolved_by_uid) ?? null : null;
      let id;
      if (!l) { id = Number(db.prepare(`INSERT INTO missed_review(attempt_id,${F.join(',')},resolved_by_attempt,uid,updated_at) VALUES (?,${F.map(() => '?').join(',')},?,?,?)`).run(attempt, ...F.map(k => m[k] ?? null), resolvedBy, m.uid, m.updated_at).lastInsertRowid); c.added++; }
      else if (newer(m.updated_at, l.updated_at)) { id = l.id; db.prepare(`UPDATE missed_review SET ${F.map(k => k + '=?').join(',')},resolved_by_attempt=?,updated_at=? WHERE id=?`).run(...F.map(k => m[k] ?? null), resolvedBy, m.updated_at, id); c.updated++; }
      if (id) { db.prepare('DELETE FROM error_classification WHERE missed_id=?').run(id); for (const cat of m.categories || []) db.prepare('INSERT OR IGNORE INTO error_classification VALUES (?,?)').run(id, cat); }
    }
    const EX = ['taken_on', 'provider', 'name', 'total', 'cp', 'cars', 'bb', 'ps', 'minutes', 'confidence', 'notes'];
    for (const e of s.exams || []) {
      if (dead.has(e.uid)) continue;
      const l = db.prepare('SELECT updated_at FROM exam WHERE uid=?').get(e.uid);
      if (!l) { db.prepare(`INSERT INTO exam(${EX.join(',')},uid,updated_at) VALUES (${EX.map(() => '?').join(',')},?,?)`).run(...EX.map(k => e[k] ?? null), e.uid, e.updated_at); c.added++; }
      else if (newer(e.updated_at, l.updated_at)) { db.prepare(`UPDATE exam SET ${EX.map(k => k + '=?').join(',')},updated_at=? WHERE uid=?`).run(...EX.map(k => e[k] ?? null), e.updated_at, e.uid); c.updated++; }
    }
    for (const x of s.reflections || []) {
      const l = db.prepare('SELECT updated_at FROM reflection WHERE date=?').get(x.date);
      if (!l) { db.prepare('INSERT INTO reflection(date,body,updated_at) VALUES (?,?,?)').run(x.date, x.body, x.updated_at); c.added++; }
      else if (newer(x.updated_at, l.updated_at)) { db.prepare('UPDATE reflection SET body=?, updated_at=? WHERE date=?').run(x.body, x.updated_at, x.date); c.updated++; }
    }
    for (const x of s.sessions || []) if (!db.prepare('SELECT 1 FROM study_session WHERE uid=?').get(x.uid)) {
      db.prepare('INSERT INTO study_session(started_at,ended_at,kind,task,planned_minutes,interruptions,completed,uid,updated_at) VALUES (?,?,?,?,?,?,?,?,?)')
        .run(x.started_at, x.ended_at, x.kind, x.task, x.planned_minutes, x.interruptions, x.completed, x.uid, x.updated_at); c.added++;
    }
    for (const x of s.xp || []) c.added += db.prepare('INSERT OR IGNORE INTO xp_event(occurred_at,kind,points,ref) VALUES (?,?,?,?)').run(x.occurred_at, x.kind, x.points, `${x.ref}@${s.device}`).changes;
    for (const g of s.generated || []) if (!db.prepare('SELECT 1 FROM generated_question WHERE uid=?').get(g.uid) && db.prepare('SELECT 1 FROM concept WHERE id=?').get(g.concept_id)) {
      const id = Number(db.prepare('INSERT INTO generated_question(concept_id,mode,difficulty,passage,stem,choices,status,verifier_notes,created_at,uid,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
        .run(g.concept_id, g.mode, g.difficulty, g.passage, g.stem, g.choices, g.status, g.verifier_notes, g.created_at, g.uid, g.updated_at).lastInsertRowid);
      if (g.answer) db.prepare('INSERT INTO generated_answer_key(question_id,answer,explanation,distractor_notes) VALUES (?,?,?,?)').run(id, g.answer, g.explanation, g.distractor_notes);
      c.added++;
    }
    for (const d of s.plan_days || []) c.added += db.prepare('INSERT OR IGNORE INTO plan_day(date,dow,type,phase,note) VALUES (?,?,?,?,?)').run(d.date, d.dow, d.type, d.phase, d.note).changes;
    for (const it of s.plan_items || []) {
      // A file from an older version has no status: only its ticks apply, so it can't undo a move or removal made here.
      const full = it.status != null;
      const l = db.prepare('SELECT updated_at, done_at, status FROM plan_item WHERE uid=?').get(it.uid);
      if (!l) {
        if (!db.prepare('SELECT 1 FROM plan_day WHERE date=?').get(it.date)) continue;
        db.prepare('INSERT INTO plan_item(uid,date,idx,label,cat,source_key,done_at,updated_at,status,orig_date,status_note,actual,counted) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
          .run(it.uid, it.date, it.idx, it.label, it.cat, it.source_key, it.done_at, it.updated_at, it.status ?? 'active', it.orig_date ?? null, it.status_note ?? null, it.actual ?? null, it.counted ?? 0);
        c.added++; continue;
      }
      // On equal times a tick, or a removal/move an older version merged without its status, still wins.
      const tie = iso(it.updated_at) === iso(l.updated_at) && ((it.done_at && !l.done_at) || (full && it.status !== 'active' && l.status === 'active'));
      if (!newer(it.updated_at, l.updated_at) && !tie) continue;
      if (full) db.prepare('UPDATE plan_item SET date=?, idx=?, label=?, cat=?, status=?, orig_date=?, status_note=?, done_at=?, updated_at=? WHERE uid=?')
        .run(it.date, it.idx, it.label, it.cat, it.status, it.orig_date ?? null, it.status_note ?? null, it.done_at, it.updated_at, it.uid);
      else db.prepare('UPDATE plan_item SET done_at=?, updated_at=? WHERE uid=?').run(it.done_at, it.updated_at, it.uid);
      if (full && it.actual !== undefined) db.prepare('UPDATE plan_item SET actual=?, counted=? WHERE uid=?').run(it.actual, it.counted ?? 0, it.uid);
      c.updated++;
    }
    // daily tasks: newest change wins. The question-bank count an amount added travels with the resource, so it is not added again here.
    for (const t of s.mission_tasks || []) {
      db.prepare('INSERT OR IGNORE INTO daily_mission(date) VALUES (?)').run(t.mission_date);
      ensureTaskUids(db, t.mission_date);
      const l = db.prepare('SELECT updated_at FROM mission_task WHERE uid=?').get(t.uid);
      const v = TASK.map(k => t[k] ?? null);
      if (!l) { db.prepare(`INSERT INTO mission_task(${TASK.join(',')},uid) VALUES (${TASK.map(() => '?').join(',')},?)`).run(...v, t.uid); c.added++; }
      else if (newer(t.updated_at, l.updated_at)) { db.prepare(`UPDATE mission_task SET ${TASK.map(k => k + '=?').join(',')} WHERE uid=?`).run(...v, t.uid); c.updated++; }
    }
    // Google Calendar mapping: newest row wins per key (a delete is a row with deleted=1); locks: newest per day
    for (const g of s.gcal_events || []) {
      const l = db.prepare('SELECT updated_at FROM gcal_event WHERE key=?').get(g.key);
      if (!l) { db.prepare('INSERT INTO gcal_event(key,event_id,calendar_id,date,hash,deleted,updated_at) VALUES (?,?,?,?,?,?,?)').run(g.key, g.event_id, g.calendar_id, g.date, g.hash, g.deleted ? 1 : 0, g.updated_at); c.added++; }
      else if (newer(g.updated_at, l.updated_at)) { db.prepare('UPDATE gcal_event SET event_id=?,calendar_id=?,date=?,hash=?,deleted=?,updated_at=? WHERE key=?').run(g.event_id, g.calendar_id, g.date, g.hash, g.deleted ? 1 : 0, g.updated_at, g.key); c.updated++; }
    }
    for (const k of s.gcal_locks || []) db.prepare('INSERT INTO gcal_lock(day,device,at) VALUES (?,?,?) ON CONFLICT(day) DO UPDATE SET device=excluded.device, at=excluded.at WHERE excluded.at > gcal_lock.at').run(k.day, k.device, k.at);
    // Discord delivery record: keep the EARLIEST post for a key (if two devices raced, both agree afterwards on who counts)
    for (const d of s.discord_sent || []) c.added += db.prepare(`INSERT INTO discord_sent(key,type,day,title,device,sent_at,updated_at) VALUES (?,?,?,?,?,?,?)
      ON CONFLICT(key) DO UPDATE SET type=excluded.type,day=excluded.day,title=excluded.title,device=excluded.device,sent_at=excluded.sent_at,updated_at=excluded.updated_at WHERE excluded.sent_at < discord_sent.sent_at`)
      .run(d.key, d.type, d.day, d.title ?? null, d.device, d.sent_at, d.updated_at ?? d.sent_at).changes;
    if (c.added || c.updated) { rebuildConceptStates(db); reclassifyMisses(db); } // a file from an older app carries no types
  });
  return c;
}

/** Background loop: write own file when data changed, pick up others' files when they change. */
export function startSyncLoop(app, { intervalMs = 20000 } = {}) {
  let dirty = true, timer;
  const run = () => {
    const vault = app.getVaultDir();
    if (!vault || !fs.existsSync(vault) || getMeta(app.db, 'sync_enabled') === '0') return;
    try {
      const rep = importSyncFiles(app.db, vault);
      if (rep.some(r => r.added || r.updated)) dirty = true;
      if (dirty) { writeSyncFile(app.db, vault); dirty = false; }
      const bad = rep.find(r => r.error);
      setMeta(app.db, 'sync_last_error', bad ? `${bad.file}: ${bad.error}` : '');
    } catch (e) { setMeta(app.db, 'sync_last_error', e.message); }
  };
  run();
  timer = setInterval(run, intervalMs); timer.unref?.();
  return { markDirty() { dirty = true; clearTimeout(this.t); this.t = setTimeout(run, 3000); this.t.unref?.(); }, runNow() { dirty = true; run(); }, stop() { clearInterval(timer); } };
}

export function syncStatus(db, vaultDir) {
  const me = deviceInfo(db);
  return { enabled: getMeta(db, 'sync_enabled') !== '0', device: me, folder: vaultDir ? path.join(vaultDir, SYNC_DIR) : null,
    last_export: getMeta(db, 'sync_last_export') || null, last_error: getMeta(db, 'sync_last_error') || null,
    others: db.prepare('SELECT device, name, last_import, exported_at FROM sync_device ORDER BY exported_at DESC').all() };
}

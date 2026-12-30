// SQLite access layer: connection, ordered migrations, transactions, backups.
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const MIGRATIONS = [
  // 1: core schema
  `
  CREATE TABLE user_profile (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    name TEXT,
    exam_date TEXT,
    target_score INTEGER CHECK (target_score BETWEEN 472 AND 528),
    daily_hours REAL DEFAULT 4,
    rest_days TEXT DEFAULT '[]',
    timezone TEXT DEFAULT 'UTC',
    theme TEXT DEFAULT 'system',
    accent TEXT DEFAULT '#5e8bff',
    coach_name TEXT DEFAULT 'Coach',
    coach_image TEXT,
    onboarding TEXT DEFAULT '{}',
    created_at TEXT DEFAULT (datetime('now')),
    updated_at TEXT DEFAULT (datetime('now'))
  );
  INSERT INTO user_profile (id) VALUES (1);

  CREATE TABLE subject (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, section TEXT NOT NULL
  );
  CREATE TABLE topic (
    id TEXT PRIMARY KEY,               -- e.g. 1A
    subject_id TEXT REFERENCES subject(id),
    section TEXT NOT NULL,             -- CP, CARS, BB, PS
    foundational_concept INTEGER,
    name TEXT NOT NULL
  );
  CREATE TABLE concept (
    id TEXT PRIMARY KEY,               -- stable slug
    topic_id TEXT NOT NULL REFERENCES topic(id),
    subject_id TEXT REFERENCES subject(id),
    name TEXT NOT NULL,
    vault_path TEXT,
    verification TEXT DEFAULT 'outline-only'  -- outline-only | drafted | verified
  );
  CREATE INDEX idx_concept_topic ON concept(topic_id);
  CREATE TABLE knowledge_dependency (
    concept_id TEXT REFERENCES concept(id),
    depends_on TEXT REFERENCES concept(id),
    PRIMARY KEY (concept_id, depends_on)
  );

  -- FSRS-style memory state per concept, derived from real retrieval events
  CREATE TABLE concept_state (
    concept_id TEXT PRIMARY KEY REFERENCES concept(id),
    stability REAL, difficulty REAL,
    last_review TEXT, due TEXT,
    reps INTEGER DEFAULT 0, lapses INTEGER DEFAULT 0
  );

  CREATE TABLE resource (
    id INTEGER PRIMARY KEY,
    provider TEXT NOT NULL,
    name TEXT NOT NULL,
    kind TEXT DEFAULT 'qbank',
    start_date TEXT, expires_on TEXT,
    total_items INTEGER DEFAULT 0,
    completed_items INTEGER DEFAULT 0,
    priority INTEGER DEFAULT 2,
    subjects TEXT DEFAULT '[]',
    created_at TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE question_record (
    id INTEGER PRIMARY KEY,
    source TEXT NOT NULL,              -- uworld, aamc, blueprint, jw, khan, generated, manual
    external_id TEXT,                  -- provider's question id (metadata only)
    concept_id TEXT REFERENCES concept(id),
    topic_id TEXT REFERENCES topic(id),
    section TEXT,
    question_type TEXT,
    stem_note TEXT,                    -- user's own paraphrase/notes, never copied proprietary text
    created_at TEXT DEFAULT (datetime('now')),
    UNIQUE (source, external_id)
  );

  CREATE TABLE question_attempt (
    id INTEGER PRIMARY KEY,
    question_id INTEGER NOT NULL REFERENCES question_record(id),
    attempted_at TEXT DEFAULT (datetime('now')),
    correct INTEGER NOT NULL CHECK (correct IN (0,1)),
    confidence INTEGER CHECK (confidence BETWEEN 1 AND 4),
    seconds INTEGER,
    my_answer TEXT, correct_answer TEXT,
    blind_review_answer TEXT,
    blind_review_correct INTEGER,
    reasoning TEXT
  );
  CREATE INDEX idx_attempt_q ON question_attempt(question_id, attempted_at);

  CREATE TABLE missed_review (
    id INTEGER PRIMARY KEY,
    attempt_id INTEGER UNIQUE REFERENCES question_attempt(id),
    status TEXT DEFAULT 'open',        -- open | reviewed | resolved
    testing_what TEXT, asking_what TEXT,
    why_wrong TEXT, path_to_correct TEXT, corrected_understanding TEXT,
    takeaway TEXT,
    reviewed_at TEXT, resolved_at TEXT, resolved_by_attempt INTEGER
  );
  CREATE TABLE error_classification (
    missed_id INTEGER REFERENCES missed_review(id) ON DELETE CASCADE,
    category TEXT NOT NULL,
    PRIMARY KEY (missed_id, category)
  );

  CREATE TABLE flashcard (
    id INTEGER PRIMARY KEY,
    anki_card_id INTEGER UNIQUE,
    anki_note_id INTEGER,
    deck TEXT, note_type TEXT, tags TEXT,
    concept_id TEXT REFERENCES concept(id),
    front TEXT, back TEXT,
    lapses INTEGER DEFAULT 0, reps INTEGER DEFAULT 0,
    interval INTEGER, due INTEGER, card_type INTEGER, queue INTEGER,
    synced_at TEXT
  );
  CREATE TABLE flashcard_review (
    anki_review_id INTEGER PRIMARY KEY,  -- Anki revlog id (ms epoch), stable
    anki_card_id INTEGER NOT NULL,
    reviewed_at TEXT NOT NULL,
    ease INTEGER, ivl INTEGER, last_ivl INTEGER,
    factor INTEGER, time_ms INTEGER, review_type INTEGER
  );
  CREATE INDEX idx_frev_card ON flashcard_review(anki_card_id);

  CREATE TABLE exam (
    id INTEGER PRIMARY KEY,
    taken_on TEXT NOT NULL, provider TEXT NOT NULL, name TEXT,
    total INTEGER CHECK (total BETWEEN 472 AND 528),
    cp INTEGER, cars INTEGER, bb INTEGER, ps INTEGER,
    minutes INTEGER, confidence INTEGER, notes TEXT
  );

  CREATE TABLE study_session (
    id INTEGER PRIMARY KEY,
    started_at TEXT NOT NULL, ended_at TEXT,
    kind TEXT DEFAULT 'focus', task TEXT,
    planned_minutes INTEGER, interruptions INTEGER DEFAULT 0,
    completed INTEGER DEFAULT 0
  );

  CREATE TABLE daily_mission (
    date TEXT PRIMARY KEY, generated_at TEXT, summary TEXT
  );
  CREATE TABLE mission_task (
    id INTEGER PRIMARY KEY,
    mission_date TEXT REFERENCES daily_mission(date) ON DELETE CASCADE,
    kind TEXT, title TEXT, objective TEXT, reason TEXT,
    resource TEXT, minutes INTEGER, question_count INTEGER,
    success_criteria TEXT, concept_id TEXT, priority INTEGER,
    done INTEGER DEFAULT 0, done_at TEXT
  );

  CREATE TABLE generated_question (
    id INTEGER PRIMARY KEY,
    concept_id TEXT REFERENCES concept(id),
    mode TEXT, difficulty INTEGER,
    passage TEXT, stem TEXT NOT NULL, choices TEXT NOT NULL,
    status TEXT DEFAULT 'pending',     -- pending | verified | rejected
    verifier_notes TEXT,
    created_at TEXT DEFAULT (datetime('now'))
  );
  -- answer key stored separately from the student-facing item
  CREATE TABLE generated_answer_key (
    question_id INTEGER PRIMARY KEY REFERENCES generated_question(id) ON DELETE CASCADE,
    answer TEXT NOT NULL, explanation TEXT NOT NULL, distractor_notes TEXT
  );

  CREATE TABLE tutor_message (
    id INTEGER PRIMARY KEY,
    conversation TEXT NOT NULL, role TEXT NOT NULL, content TEXT NOT NULL,
    model TEXT, context TEXT, citations TEXT,
    input_tokens INTEGER, output_tokens INTEGER, latency_first_ms INTEGER,
    created_at TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE vault_note (
    path TEXT PRIMARY KEY, id TEXT, title TEXT, subject TEXT, topic TEXT,
    knowledge_type TEXT, verification TEXT, aamc TEXT, links TEXT,
    hash TEXT, mtime REAL, indexed_at TEXT
  );
  CREATE VIRTUAL TABLE vault_fts USING fts5(path UNINDEXED, title, body, tokenize='porter unicode61');

  CREATE TABLE integration (
    id TEXT PRIMARY KEY, enabled INTEGER DEFAULT 0, config TEXT DEFAULT '{}',
    status TEXT, last_sync TEXT, last_error TEXT
  );
  CREATE TABLE import_job (
    id INTEGER PRIMARY KEY, source TEXT, method TEXT,
    started_at TEXT, finished_at TEXT, status TEXT,
    imported INTEGER DEFAULT 0, duplicates INTEGER DEFAULT 0, errors TEXT DEFAULT '[]',
    summary TEXT
  );
  CREATE TABLE xp_event (
    id INTEGER PRIMARY KEY, occurred_at TEXT DEFAULT (datetime('now')),
    kind TEXT, points INTEGER, ref TEXT UNIQUE
  );
  CREATE TABLE app_meta (key TEXT PRIMARY KEY, value TEXT);
  `,
  // 2: multi-device sync. Global uids, change timestamps, tombstones.
  `
  -- a never-edited profile must lose to any edited one during merge
  UPDATE user_profile SET updated_at = '1970-01-01T00:00:00.000Z' WHERE updated_at = created_at;
  ALTER TABLE resource ADD COLUMN uid TEXT;
  ALTER TABLE resource ADD COLUMN updated_at TEXT;
  UPDATE resource SET uid = lower(hex(randomblob(16))), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now');
  CREATE UNIQUE INDEX idx_resource_uid ON resource(uid);
  CREATE TRIGGER trg_resource_uid AFTER INSERT ON resource WHEN NEW.uid IS NULL OR NEW.updated_at IS NULL BEGIN
    UPDATE resource SET uid = coalesce(NEW.uid, lower(hex(randomblob(16)))), updated_at = coalesce(NEW.updated_at, strftime('%Y-%m-%dT%H:%M:%fZ','now')) WHERE rowid = NEW.rowid;
  END;
  ALTER TABLE question_record ADD COLUMN uid TEXT;
  ALTER TABLE question_record ADD COLUMN updated_at TEXT;
  UPDATE question_record SET uid = lower(hex(randomblob(16))), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now');
  CREATE UNIQUE INDEX idx_question_record_uid ON question_record(uid);
  CREATE TRIGGER trg_question_record_uid AFTER INSERT ON question_record WHEN NEW.uid IS NULL OR NEW.updated_at IS NULL BEGIN
    UPDATE question_record SET uid = coalesce(NEW.uid, lower(hex(randomblob(16)))), updated_at = coalesce(NEW.updated_at, strftime('%Y-%m-%dT%H:%M:%fZ','now')) WHERE rowid = NEW.rowid;
  END;
  ALTER TABLE question_attempt ADD COLUMN uid TEXT;
  ALTER TABLE question_attempt ADD COLUMN updated_at TEXT;
  UPDATE question_attempt SET uid = lower(hex(randomblob(16))), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now');
  CREATE UNIQUE INDEX idx_question_attempt_uid ON question_attempt(uid);
  CREATE TRIGGER trg_question_attempt_uid AFTER INSERT ON question_attempt WHEN NEW.uid IS NULL OR NEW.updated_at IS NULL BEGIN
    UPDATE question_attempt SET uid = coalesce(NEW.uid, lower(hex(randomblob(16)))), updated_at = coalesce(NEW.updated_at, strftime('%Y-%m-%dT%H:%M:%fZ','now')) WHERE rowid = NEW.rowid;
  END;
  ALTER TABLE missed_review ADD COLUMN uid TEXT;
  ALTER TABLE missed_review ADD COLUMN updated_at TEXT;
  UPDATE missed_review SET uid = lower(hex(randomblob(16))), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now');
  CREATE UNIQUE INDEX idx_missed_review_uid ON missed_review(uid);
  CREATE TRIGGER trg_missed_review_uid AFTER INSERT ON missed_review WHEN NEW.uid IS NULL OR NEW.updated_at IS NULL BEGIN
    UPDATE missed_review SET uid = coalesce(NEW.uid, lower(hex(randomblob(16)))), updated_at = coalesce(NEW.updated_at, strftime('%Y-%m-%dT%H:%M:%fZ','now')) WHERE rowid = NEW.rowid;
  END;
  ALTER TABLE exam ADD COLUMN uid TEXT;
  ALTER TABLE exam ADD COLUMN updated_at TEXT;
  UPDATE exam SET uid = lower(hex(randomblob(16))), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now');
  CREATE UNIQUE INDEX idx_exam_uid ON exam(uid);
  CREATE TRIGGER trg_exam_uid AFTER INSERT ON exam WHEN NEW.uid IS NULL OR NEW.updated_at IS NULL BEGIN
    UPDATE exam SET uid = coalesce(NEW.uid, lower(hex(randomblob(16)))), updated_at = coalesce(NEW.updated_at, strftime('%Y-%m-%dT%H:%M:%fZ','now')) WHERE rowid = NEW.rowid;
  END;
  ALTER TABLE study_session ADD COLUMN uid TEXT;
  ALTER TABLE study_session ADD COLUMN updated_at TEXT;
  UPDATE study_session SET uid = lower(hex(randomblob(16))), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now');
  CREATE UNIQUE INDEX idx_study_session_uid ON study_session(uid);
  CREATE TRIGGER trg_study_session_uid AFTER INSERT ON study_session WHEN NEW.uid IS NULL OR NEW.updated_at IS NULL BEGIN
    UPDATE study_session SET uid = coalesce(NEW.uid, lower(hex(randomblob(16)))), updated_at = coalesce(NEW.updated_at, strftime('%Y-%m-%dT%H:%M:%fZ','now')) WHERE rowid = NEW.rowid;
  END;
  ALTER TABLE generated_question ADD COLUMN uid TEXT;
  ALTER TABLE generated_question ADD COLUMN updated_at TEXT;
  UPDATE generated_question SET uid = lower(hex(randomblob(16))), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now');
  CREATE UNIQUE INDEX idx_generated_question_uid ON generated_question(uid);
  CREATE TRIGGER trg_generated_question_uid AFTER INSERT ON generated_question WHEN NEW.uid IS NULL OR NEW.updated_at IS NULL BEGIN
    UPDATE generated_question SET uid = coalesce(NEW.uid, lower(hex(randomblob(16)))), updated_at = coalesce(NEW.updated_at, strftime('%Y-%m-%dT%H:%M:%fZ','now')) WHERE rowid = NEW.rowid;
  END;
  CREATE TRIGGER trg_resource_touch AFTER UPDATE ON resource WHEN NEW.updated_at IS OLD.updated_at BEGIN
    UPDATE resource SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE rowid = NEW.rowid;
  END;
  CREATE TRIGGER trg_missed_review_touch AFTER UPDATE ON missed_review WHEN NEW.updated_at IS OLD.updated_at BEGIN
    UPDATE missed_review SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE rowid = NEW.rowid;
  END;
  CREATE TRIGGER trg_exam_touch AFTER UPDATE ON exam WHEN NEW.updated_at IS OLD.updated_at BEGIN
    UPDATE exam SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE rowid = NEW.rowid;
  END;
  CREATE TRIGGER trg_user_profile_touch AFTER UPDATE ON user_profile WHEN NEW.updated_at IS OLD.updated_at BEGIN
    UPDATE user_profile SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE rowid = NEW.rowid;
  END;
  CREATE TABLE sync_tombstone (uid TEXT PRIMARY KEY, kind TEXT NOT NULL, deleted_at TEXT NOT NULL);
  CREATE TRIGGER trg_resource_tomb AFTER DELETE ON resource BEGIN
    INSERT OR REPLACE INTO sync_tombstone VALUES (OLD.uid, 'resource', strftime('%Y-%m-%dT%H:%M:%fZ','now'));
  END;
  CREATE TABLE sync_device (device TEXT PRIMARY KEY, name TEXT, file_mtime REAL, last_import TEXT, exported_at TEXT);
  `,
  // 3: imported study plan (daily checklist). uid = hash(date, position, label) so every device derives the same ids.
  `
  CREATE TABLE plan_day (date TEXT PRIMARY KEY, dow TEXT, type TEXT, phase TEXT, note TEXT);
  CREATE TABLE plan_item (
    id INTEGER PRIMARY KEY, uid TEXT UNIQUE NOT NULL, date TEXT NOT NULL REFERENCES plan_day(date) ON DELETE CASCADE,
    idx INTEGER NOT NULL, label TEXT NOT NULL, cat TEXT, source_key TEXT,
    done_at TEXT, updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  );
  CREATE INDEX idx_plan_item_date ON plan_item(date, idx);
  `,
  // 4: keep the user's own topic label from imported trackers (e.g. "Electricity and Magnetism").
  `
  ALTER TABLE question_record ADD COLUMN topic_label TEXT;
  CREATE INDEX idx_question_topic_label ON question_record(topic_label);
  `,
  // 5: where a flashcard row came from. NULL = Anki itself (AnkiConnect or an .apkg: real Anki ids, dedup on anki_card_id);
  // 'text' = Anki plain-text export / CSV (front and back only, no Anki ids, no review history).
  `
  ALTER TABLE flashcard ADD COLUMN source TEXT;
  CREATE INDEX idx_flashcard_source ON flashcard(source);
  `,
  // 6: "Your arsenal" (resources, strategies, links imported from the Command Center) + bulk results-page import.
  // Imported resource rows live in `resource` (origin='command_center', deterministic uid from section+name). Progress is never stored:
  // it is derived from plan items and logged attempts at read time.
  `
  ALTER TABLE resource ADD COLUMN detail TEXT;
  ALTER TABLE resource ADD COLUMN phase TEXT;
  ALTER TABLE resource ADD COLUMN target TEXT;
  ALTER TABLE resource ADD COLUMN status TEXT;
  ALTER TABLE resource ADD COLUMN section TEXT;
  ALTER TABLE resource ADD COLUMN origin TEXT;
  ALTER TABLE resource ADD COLUMN ord INTEGER;
  CREATE TABLE strategy_item (
    uid TEXT PRIMARY KEY, kind TEXT NOT NULL, idx INTEGER NOT NULL, k TEXT NOT NULL, v TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  );
  CREATE TABLE resource_link (
    key TEXT PRIMARY KEY, url TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  );
  CREATE TABLE strat_note (
    key TEXT PRIMARY KEY, body TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  );
  ALTER TABLE question_record ADD COLUMN pct_others INTEGER;
  `,
  // 7: Google Calendar planning (v0.10.0). gcal_event maps a stable app key (plan:<uid>, task:..., fl:<date>, exam:<date>) to the event id
  // created on the dedicated "MCAT Ascend" calendar; deleted=1 rows are kept so a delete travels to the other device. gcal_lock is a
  // per-day "someone is writing right now" marker, synced through the vault so two devices rarely collide. Neither holds calendar content.
  `
  CREATE TABLE gcal_event (
    key TEXT PRIMARY KEY, event_id TEXT, calendar_id TEXT NOT NULL, date TEXT NOT NULL, hash TEXT, deleted INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  );
  CREATE INDEX idx_gcal_event_date ON gcal_event(date);
  CREATE TABLE gcal_lock (day TEXT PRIMARY KEY, device TEXT NOT NULL, at TEXT NOT NULL);
  `,
  // 8: practice exam sets (v0.11.0). Built only from verified generated questions. Items hold the student's in-progress state
  // (choice, confidence, flag, struck choices, passage highlights as [start,end) character offsets, seconds); highlights live only here.
  // attempt_id / missed_id link to the attempts written through recordAttempt at finish. Not part of multi-device sync (a set belongs to the device it was taken on;
  // the attempts it produces sync normally).
  `
  CREATE TABLE exam_set (
    id INTEGER PRIMARY KEY, title TEXT NOT NULL, section TEXT, concept_ids TEXT NOT NULL DEFAULT '[]',
    timed INTEGER NOT NULL DEFAULT 1, time_limit_sec INTEGER, question_total INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'in_progress', created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    finished_at TEXT, score_correct INTEGER, elapsed_sec INTEGER
  );
  CREATE TABLE exam_set_item (
    id INTEGER PRIMARY KEY, set_id INTEGER NOT NULL REFERENCES exam_set(id) ON DELETE CASCADE, idx INTEGER NOT NULL,
    generated_id INTEGER NOT NULL REFERENCES generated_question(id), concept_id TEXT NOT NULL, section TEXT,
    choice TEXT, confidence INTEGER CHECK (confidence BETWEEN 1 AND 4), flagged INTEGER NOT NULL DEFAULT 0,
    struck TEXT NOT NULL DEFAULT '[]', highlights TEXT NOT NULL DEFAULT '[]', seconds INTEGER NOT NULL DEFAULT 0,
    answered_at TEXT, attempt_id INTEGER, missed_id INTEGER, UNIQUE (set_id, idx)
  );
  `,
  // 9 (v0.12.0): video/audio/reading library, notification schedule + events, teaching-method experiments.
  `
  CREATE TABLE media_item (
    id INTEGER PRIMARY KEY,
    uid TEXT NOT NULL UNIQUE,                       -- sha1 of the URL for seeds, random for user rows
    kind TEXT NOT NULL CHECK (kind IN ('video','audio','reading')),
    url TEXT NOT NULL,
    title TEXT NOT NULL,
    concept_id TEXT REFERENCES concept(id),
    start_seconds INTEGER,                          -- only ever typed by the user
    origin TEXT NOT NULL CHECK (origin IN ('seed','user')),
    verified_at TEXT,                               -- seeds: when the link was fetched and confirmed while building the app
    verified_how TEXT,
    check_status TEXT,                              -- result of the last "Check link" the user ran: reachable | unconfirmed | error
    checked_at TEXT,
    check_note TEXT,
    question TEXT,                                  -- audio: short retrieval question written by the tutor (about the concept, not the audio)
    question_model TEXT,
    question_at TEXT,
    created_at TEXT DEFAULT (datetime('now')),
    updated_at TEXT DEFAULT (datetime('now')),
    deleted_at TEXT
  );
  CREATE INDEX idx_media_concept ON media_item(concept_id);

  CREATE TABLE notification_event (
    id INTEGER PRIMARY KEY,
    type TEXT NOT NULL,                             -- morning | study | evening | anki | expiry
    day TEXT NOT NULL,                              -- local date the notification belongs to
    key TEXT NOT NULL DEFAULT '',                   -- extra uniqueness inside a day (expiry: the provider)
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    scheduled_for TEXT NOT NULL,                    -- local "YYYY-MM-DDTHH:MM"
    status TEXT NOT NULL DEFAULT 'delivered' CHECK (status IN ('delivered','acted','dismissed','snoozed','skipped')),
    delivered_at TEXT,                              -- UTC ISO
    delivered_via TEXT,                             -- shell | web
    responded_at TEXT,
    snoozed_until TEXT,                             -- UTC ISO
    UNIQUE (type, day, key)
  );
  CREATE INDEX idx_notif_day ON notification_event(day, type);

  CREATE TABLE method_use (
    id INTEGER PRIMARY KEY,
    concept_id TEXT NOT NULL REFERENCES concept(id),
    method TEXT NOT NULL CHECK (method IN ('analogy','worked_example','diagram','mnemonic')),
    taught_at TEXT NOT NULL DEFAULT (datetime('now')),
    conversation TEXT
  );
  CREATE INDEX idx_method_concept ON method_use(concept_id, taught_at);
  `,
  // 10 (v0.13.0): Discord webhook delivery record. One row per message actually posted, keyed by a deterministic key
  // (<day>|<type>|<detail>), and synced between devices so a second device sees "already sent" and stays quiet. It holds NO webhook URL
  // (that lives in a local secrets file) and no message text beyond the title.
  `
  CREATE TABLE discord_sent (
    key TEXT PRIMARY KEY,
    type TEXT NOT NULL, day TEXT NOT NULL, title TEXT,
    device TEXT NOT NULL, sent_at TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  );
  CREATE INDEX idx_discord_sent_day ON discord_sent(day);
  `,
  // 11: end-of-day weak-topic drill. One row per AI-written drill question answered (the questions are original, never qbank text).
  // Kept apart from question_attempt so drill practice never inflates or distorts the real-question accuracy that picks weak concepts.
  // Device-local (not part of multi-device sync).
  `
  CREATE TABLE drill_attempt (
    id INTEGER PRIMARY KEY,
    session_id TEXT NOT NULL,
    concept_id TEXT NOT NULL REFERENCES concept(id),
    level INTEGER NOT NULL CHECK (level BETWEEN 1 AND 5),
    correct INTEGER NOT NULL CHECK (correct IN (0,1)),
    chosen TEXT, answer TEXT,
    mastered INTEGER NOT NULL DEFAULT 0,   -- 1 on the attempt that completed mastery (2 in a row at level 5)
    stem TEXT, explanation TEXT,
    attempted_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  );
  CREATE INDEX idx_drill_concept ON drill_attempt(concept_id, attempted_at);
  CREATE INDEX idx_drill_session ON drill_attempt(session_id);
  `,
  // plan re-optimizer: per-item status (active | rescheduled | dropped; never deleted), where it came from, and plan-level settings
  // (hours per weekday, phase rules, last re-optimize summary) as JSON key/values. Device-local (not part of multi-device sync).
  `
  ALTER TABLE plan_item ADD COLUMN status TEXT NOT NULL DEFAULT 'active';
  ALTER TABLE plan_item ADD COLUMN orig_date TEXT;
  ALTER TABLE plan_item ADD COLUMN status_note TEXT;
  CREATE TABLE plan_setting (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')));
  `,
  // 13: live events from the Anki add-on (card shown / answered). Metadata only, no card text.
  `
  CREATE TABLE anki_live (id INTEGER PRIMARY KEY, at TEXT NOT NULL, event TEXT NOT NULL, card_id INTEGER, note_id INTEGER, deck TEXT, tags TEXT, ease INTEGER, time_ms INTEGER);
  CREATE INDEX anki_live_at ON anki_live(at);
  `,
  // 14: question review. Archive old misses (3-day review window), plus the user's mindset and guess flag.
  `
  ALTER TABLE missed_review ADD COLUMN archived_at TEXT;
  ALTER TABLE missed_review ADD COLUMN mindset TEXT;
  ALTER TABLE missed_review ADD COLUMN guessed INTEGER;
  `,
  // 15: current card state from the Anki add-on (queue, interval, reps, lapses, days until due)
  `
  ALTER TABLE anki_live ADD COLUMN queue INTEGER;
  ALTER TABLE anki_live ADD COLUMN ivl INTEGER;
  ALTER TABLE anki_live ADD COLUMN reps INTEGER;
  ALTER TABLE anki_live ADD COLUMN lapses INTEGER;
  ALTER TABLE anki_live ADD COLUMN due_days INTEGER;
  `,
  // 16: review correct answers too: strategy and time-efficiency notes toward the 528 model
  `
  ALTER TABLE missed_review ADD COLUMN strategy_note TEXT;
  ALTER TABLE missed_review ADD COLUMN time_note TEXT;
  `,
  // 17: where in the passage the answer was given, per attempt (feeds answer-location pattern recognition)
  `
  ALTER TABLE question_attempt ADD COLUMN answer_loc TEXT;
  ALTER TABLE question_attempt ADD COLUMN where_note TEXT;
  `,
  // 18: timed review of a missed question and "do I understand it?". Rows change (start, then finish), so they sync newest-wins.
  `
  CREATE TABLE question_review (
    id INTEGER PRIMARY KEY,
    attempt_id INTEGER REFERENCES question_attempt(id),
    started_at TEXT, ended_at TEXT, seconds INTEGER,
    understood TEXT CHECK (understood IN ('yes','partly','no')),
    created_at TEXT DEFAULT (datetime('now')),
    uid TEXT, updated_at TEXT
  );
  CREATE INDEX idx_question_review_attempt ON question_review(attempt_id);
  CREATE UNIQUE INDEX idx_question_review_uid ON question_review(uid);
  CREATE TRIGGER trg_question_review_uid AFTER INSERT ON question_review WHEN NEW.uid IS NULL OR NEW.updated_at IS NULL BEGIN
    UPDATE question_review SET uid = coalesce(NEW.uid, lower(hex(randomblob(16)))), updated_at = coalesce(NEW.updated_at, strftime('%Y-%m-%dT%H:%M:%fZ','now')) WHERE rowid = NEW.rowid;
  END;
  CREATE TRIGGER trg_question_review_touch AFTER UPDATE ON question_review WHEN NEW.updated_at IS OLD.updated_at BEGIN
    UPDATE question_review SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE rowid = NEW.rowid;
  END;
  `,
  // 19: the user's own video link for a topic (topic drill page). Device-local, like the Video Library (not part of multi-device sync).
  `
  CREATE TABLE topic_link (
    topic_id TEXT PRIMARY KEY REFERENCES topic(id),
    url TEXT NOT NULL, title TEXT NOT NULL,
    created_at TEXT DEFAULT (datetime('now')),
    updated_at TEXT DEFAULT (datetime('now'))
  );
  `,
  // 20: Today's tasks can be edited, removed and given the amount actually done. mission_task.uid is the same on every device for the
  // same generated task; updated_at stays at the epoch until the student touches the row (only touched rows sync and survive a rebuild).
  // removed rows are kept so a deletion is not regenerated. counted = how much of `actual` was added to a question bank's done count.
  `
  ALTER TABLE mission_task ADD COLUMN uid TEXT;
  ALTER TABLE mission_task ADD COLUMN updated_at TEXT;
  ALTER TABLE mission_task ADD COLUMN removed INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE mission_task ADD COLUMN actual INTEGER;
  ALTER TABLE mission_task ADD COLUMN counted INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE plan_item ADD COLUMN actual INTEGER;
  ALTER TABLE plan_item ADD COLUMN counted INTEGER NOT NULL DEFAULT 0;
  `,
  // 21: who set a miss's error type. 'auto' was read from the student's own note and follows it; 'user' was picked and is never changed.
  // NULL with a stored type predates this column and counts as picked.
  `
  ALTER TABLE missed_review ADD COLUMN category_source TEXT;
  `,
  // 22: daily reflections (one per local date, synced newest-wins).
  `
  CREATE TABLE reflection (date TEXT PRIMARY KEY, body TEXT NOT NULL, updated_at TEXT NOT NULL);
  `,
  // 23: attempts can be edited and deleted, exams deleted. Deletes leave tombstones so sync cannot bring the row back.
  // idem_key + the unique index stop the same attempt being posted twice. Exact repeats already stored (same question, day, result,
  // answer, confidence and reasoning, with nothing written on the later copy) are removed, keeping the earliest.
  `
  ALTER TABLE question_attempt ADD COLUMN idem_key TEXT;
  ALTER TABLE question_attempt ADD COLUMN edited_at TEXT;
  CREATE TRIGGER trg_exam_tomb AFTER DELETE ON exam WHEN OLD.uid IS NOT NULL BEGIN
    INSERT OR REPLACE INTO sync_tombstone VALUES (OLD.uid, 'exam', strftime('%Y-%m-%dT%H:%M:%fZ','now'));
  END;
  CREATE TRIGGER trg_attempt_tomb AFTER DELETE ON question_attempt WHEN OLD.uid IS NOT NULL BEGIN
    INSERT OR REPLACE INTO sync_tombstone VALUES (OLD.uid, 'attempt', strftime('%Y-%m-%dT%H:%M:%fZ','now'));
  END;
  CREATE TEMP TABLE dup_attempt AS SELECT a.id FROM question_attempt a JOIN question_record q ON q.id = a.question_id
    WHERE q.external_id IS NOT NULL AND a.blind_review_answer IS NULL
      AND EXISTS (SELECT 1 FROM question_attempt k WHERE k.question_id = a.question_id AND k.id < a.id AND k.correct = a.correct
        AND coalesce(k.my_answer,'') = coalesce(a.my_answer,'') AND coalesce(k.confidence,0) = coalesce(a.confidence,0)
        AND coalesce(k.reasoning,'') = coalesce(a.reasoning,'') AND substr(k.attempted_at,1,10) = substr(a.attempted_at,1,10))
      AND NOT EXISTS (SELECT 1 FROM question_review r WHERE r.attempt_id = a.id)
      AND NOT EXISTS (SELECT 1 FROM missed_review m WHERE m.resolved_by_attempt = a.id)
      AND NOT EXISTS (SELECT 1 FROM missed_review m WHERE m.attempt_id = a.id AND (m.status != 'open' OR m.category_source = 'user'
        OR coalesce(m.testing_what, m.asking_what, m.why_wrong, m.path_to_correct, m.corrected_understanding, m.takeaway, m.mindset, m.strategy_note, m.time_note) IS NOT NULL));
  INSERT INTO app_meta(key, value) SELECT 'rebuild_concepts', '1' FROM dup_attempt LIMIT 1 ON CONFLICT(key) DO UPDATE SET value='1';
  DELETE FROM xp_event WHERE ref IN (SELECT 'attempt:' || id FROM dup_attempt)
    OR ref IN (SELECT 'review:' || m.id FROM missed_review m JOIN dup_attempt d ON d.id = m.attempt_id);
  DELETE FROM missed_review WHERE attempt_id IN (SELECT id FROM dup_attempt);
  UPDATE exam_set_item SET attempt_id = NULL, missed_id = NULL WHERE attempt_id IN (SELECT id FROM dup_attempt);
  DELETE FROM question_attempt WHERE id IN (SELECT id FROM dup_attempt);
  DROP TABLE dup_attempt;
  CREATE UNIQUE INDEX idx_attempt_idem ON question_attempt(question_id, idem_key) WHERE idem_key IS NOT NULL;
  `,
  // 24: sessions, generated questions and question records merge newest-wins, so a local change must move updated_at (the column exists
  // since 2). The index finds a resubmitted form by the key the page made for it.
  `
  CREATE TRIGGER trg_study_session_touch AFTER UPDATE ON study_session WHEN NEW.updated_at IS OLD.updated_at BEGIN
    UPDATE study_session SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE rowid = NEW.rowid;
  END;
  CREATE TRIGGER trg_generated_question_touch AFTER UPDATE ON generated_question WHEN NEW.updated_at IS OLD.updated_at BEGIN
    UPDATE generated_question SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE rowid = NEW.rowid;
  END;
  CREATE TRIGGER trg_question_record_touch AFTER UPDATE ON question_record WHEN NEW.updated_at IS OLD.updated_at BEGIN
    UPDATE question_record SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE rowid = NEW.rowid;
  END;
  CREATE INDEX idx_attempt_idem_key ON question_attempt(idem_key) WHERE idem_key IS NOT NULL;
  `,
  // 25: a generated question's record is keyed by the question's uid, not its row number (each device numbers its own, so sync merged
  // different questions). A numbered record is re-keyed only when it is clear which question it was: a practice set here links them, or
  // the question with that number has the same concept, every answer's key matches, and it existed when answered. Others keep the number
  // and count for no question. The touch trigger is lifted so this is not mistaken for a newer edit.
  `
  DROP TRIGGER trg_question_record_touch;
  UPDATE OR IGNORE question_record SET external_id = coalesce(
    (SELECT CASE WHEN count(DISTINCT i.generated_id) = 1 THEN max(g.uid) END FROM question_attempt a
      JOIN exam_set_item i ON i.attempt_id = a.id JOIN generated_question g ON g.id = i.generated_id WHERE a.question_id = question_record.id),
    external_id)
    WHERE source = 'generated' AND external_id NOT GLOB '*[^0-9]*';
  UPDATE OR IGNORE question_record SET external_id = coalesce(
    (SELECT g.uid FROM generated_question g JOIN generated_answer_key k ON k.question_id = g.id
      WHERE CAST(g.id AS TEXT) = question_record.external_id AND g.concept_id IS question_record.concept_id
        AND EXISTS (SELECT 1 FROM question_attempt a WHERE a.question_id = question_record.id)
        AND NOT EXISTS (SELECT 1 FROM question_attempt a WHERE a.question_id = question_record.id
          AND (a.correct_answer IS NOT k.answer OR julianday(a.attempted_at) < julianday(g.created_at)))
        AND NOT EXISTS (SELECT 1 FROM question_attempt a JOIN exam_set_item i ON i.attempt_id = a.id WHERE a.question_id = question_record.id)),
    external_id)
    WHERE source = 'generated' AND external_id NOT GLOB '*[^0-9]*';
  CREATE TRIGGER trg_question_record_touch AFTER UPDATE ON question_record WHEN NEW.updated_at IS OLD.updated_at BEGIN
    UPDATE question_record SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE rowid = NEW.rowid;
  END;
  `,
  // 26: attempt times were stored as sent (with an offset, or without a zone), which breaks string comparisons. Rewrite them as UTC.
  // A time with no zone was read as local time; SQLite's 'YYYY-MM-DD HH:MM:SS' form is already UTC. Date-only values stay.
  `
  UPDATE question_attempt SET attempted_at = strftime('%Y-%m-%dT%H:%M:%fZ', attempted_at)
    WHERE (attempted_at GLOB '????-??-??T*[+-]??:??' OR attempted_at GLOB '????-??-?? ??:??*') AND julianday(attempted_at) IS NOT NULL;
  UPDATE question_attempt SET attempted_at = strftime('%Y-%m-%dT%H:%M:%fZ', substr(attempted_at, 1, length(attempted_at) - 2) || ':' || substr(attempted_at, -2))
    WHERE attempted_at GLOB '????-??-??T*[+-][0-9][0-9][0-9][0-9]' AND julianday(substr(attempted_at, 1, length(attempted_at) - 2) || ':' || substr(attempted_at, -2)) IS NOT NULL;
  UPDATE question_attempt SET attempted_at = strftime('%Y-%m-%dT%H:%M:%fZ', attempted_at, 'utc')
    WHERE attempted_at GLOB '????-??-??T??:??*' AND attempted_at NOT GLOB '*Z' AND attempted_at NOT GLOB '*T*[+-]*' AND julianday(attempted_at) IS NOT NULL;
  `,
  // 27: the qbank's flag mark on an imported question (flagged right answers still go to review)
  `
  ALTER TABLE missed_review ADD COLUMN flagged INTEGER;
  `,
];

export function openDb(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const existed = file !== ':memory:' && fs.existsSync(file);
  const db = new DatabaseSync(file);
  db.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 3000;');
  if (existed) {
    db.exec('CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)');
    const v = db.prepare('SELECT max(version) v FROM schema_version').get()?.v ?? 0;
    if (v < MIGRATIONS.length) backup(db, path.join(path.dirname(file), 'backups'), `pre-migration-v${v}`); // never migrate without a copy
  }
  migrate(db);
  return db;
}

export function migrate(db) {
  db.exec('CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)');
  const row = db.prepare('SELECT max(version) v FROM schema_version').get();
  let v = row?.v ?? 0;
  for (; v < MIGRATIONS.length; v++) {
    tx(db, () => {
      db.exec(MIGRATIONS[v]);
      db.prepare('INSERT INTO schema_version (version) VALUES (?)').run(v + 1);
    });
  }
  return v;
}

export function tx(db, fn) {
  if (db.isTransaction) { // nested: a savepoint, so a caller that already holds a transaction (e.g. finishing a practice set) can reuse tx-using services
    db.exec('SAVEPOINT nested');
    try { const r = fn(); db.exec('RELEASE nested'); return r; }
    catch (e) { db.exec('ROLLBACK TO nested; RELEASE nested'); throw e; }
  }
  db.exec('BEGIN IMMEDIATE');
  try { const r = fn(); db.exec('COMMIT'); return r; }
  catch (e) { db.exec('ROLLBACK'); throw e; }
}

export function backup(db, dir, label = 'auto') {
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const out = path.join(dir, `ascend-${label}-${stamp}.sqlite`);
  db.prepare('VACUUM INTO ?').run(out);
  pruneBackups(dir);
  return out;
}

/** Keep the 20 newest backups by time (not by name, which groups by label). The newest pre-migration copy is always one of them. */
export function pruneBackups(dir, keep = 20) {
  const when = f => { // the stamp in the name survives copying the folder; mtime covers other files
    const m = /(\d{4}-\d\d-\d\d)T(\d\d)-(\d\d)-(\d\d)-(\d{3})Z\.sqlite$/.exec(f);
    return m ? Date.parse(`${m[1]}T${m[2]}:${m[3]}:${m[4]}.${m[5]}Z`) : fs.statSync(path.join(dir, f)).mtimeMs;
  };
  const files = fs.readdirSync(dir).filter(f => f.endsWith('.sqlite')).map(f => [f, when(f)]).sort((a, b) => b[1] - a[1]).map(x => x[0]);
  const safe = files.find(f => f.startsWith('ascend-pre-migration-'));
  const kept = new Set(safe ? [safe] : []);
  for (const f of files) if (kept.size < keep) kept.add(f);
  for (const f of files) if (!kept.has(f)) fs.unlinkSync(path.join(dir, f));
}

export function getMeta(db, key) {
  return db.prepare('SELECT value FROM app_meta WHERE key=?').get(key)?.value;
}
export function setMeta(db, key, value) {
  db.prepare('INSERT INTO app_meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, String(value));
}
export function ensureToken(db) {
  let t = getMeta(db, 'api_token');
  if (!t) { t = crypto.randomBytes(24).toString('hex'); setMeta(db, 'api_token', t); }
  return t;
}

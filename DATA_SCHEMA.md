# Data schema
Authoritative definition: `MIGRATIONS` in server/db.js. Summary:

| Table | Purpose |
|---|---|
| user_profile | single row: exam date, target, hours, rest days, theme, coach, onboarding state |
| subject, topic, concept, knowledge_dependency | AAMC taxonomy; concept.verification = outline-only/drafted/verified |
| concept_state | FSRS stability/difficulty/due per concept |
| resource | paid resources with expiry and progress |
| question_record | metadata only, UNIQUE(source, external_id) |
| question_attempt | result, confidence 1–4, seconds, answers, reasoning, blind review |
| missed_review + error_classification | diagnosis workflow, status open/reviewed/resolved; 7 error types (engine/errorTypes.js), `category_source` auto (read from the student's note) or user (picked, never changed) |
| flashcard, flashcard_review | Anki cards and revlog (PK = Anki revlog id, so sync is idempotent) |
| exam | full-lengths, sections 118–132 must sum to total |
| study_session | focus timer sessions |
| daily_mission, mission_task | generated plan with reasons |
| reflection | one end-of-day note per local date, autosaved and synced |
| sync_tombstone | deleted resources, attempts and exams, so sync and re-imports do not restore them |
| generated_question / generated_answer_key | key stored separately from student-facing item |
| tutor_message | conversation log with model, tokens, first-token latency |
| vault_note, vault_fts | vault index |
| integration, import_job | integration status, transparent import reports |
| xp_event | XP, UNIQUE ref prevents double awards |
| app_meta | api token, misc |
| discord_sent | which Discord messages were already posted (key, type, day, title, device, time); synced between devices; never holds the webhook URL |

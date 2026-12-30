# Progress

## Session 1 (2026-12-01)
Repo was empty. No HTML dashboard reference was provided, so the design was built from scratch (Apple-style, light/dark).

### Working and tested
- SQLite engine with migrations, backups (daily auto + manual), JSON export
- Profile, exam countdown, rest days, theme (system/light/dark), accent, coach name and image upload
- Resource tracker with questions/day to finish before expiry, expiry warnings
- AAMC curriculum: all content categories 1A–10A + CARS + SIRS, 146 starter concepts
- Question logging (metadata only), confidence, timing, error categories
- Missed-question workflow: diagnosis questionnaire, blind review, recurrence patterns, proof-based resolution
- FSRS concept retention, mastery estimates, calibration, timing analytics
- Daily mission planner with reasons, time budget, rest days, completion tracking
- Full-length logging with validation, trajectory, rolling average
- XP, levels, streaks with dedup and daily caps; Pomodoro timer recorded as sessions
- Obsidian vault scaffold: 22 folders, 12 templates, 6 concept notes (status drafted, not independently verified), incremental FTS index, search, note viewer
- Tutor: retrieval + learner context + model routing + streaming UI on every screen (Ctrl+/); honest offline mode without a key
- Info icons on every major metric, searchable Help Center, guided tour (skip/back/persist)
- Anki: AnkiConnect sync of cards + revlog, retention, leeches, slow cards, by-deck retention, add card with duplicate check

### Implemented but NOT verified live
- Anki sync against real Anki desktop (protocol double only)
- Tutor and question generator through the real Claude CLI: runner verified with a live call; generator/tutor UI flows use stubs

### Not built
(Kept honest as of v0.14.0.)
- **Discord bot and slash commands** (e.g. `/mission`). Discord here is a one-way webhook only; a bot would need a hosted process and a token, which the app deliberately does not have.
- **Code signing and notarization**: the Windows installer triggers SmartScreen and the Mac app needs right-click → Open.
- Intel Mac build (the DMG is Apple Silicon only).
- Anki add-on (the app reads Anki through AnkiConnect; it never writes to Anki's scheduling).
- Curated YouTube / Khan Academy links (none could be confirmed from the build environment, so none ship; the Video Library accepts your own).
- Cross-device sync of Video Library entries, notification history, practice-exam sets (their attempts do sync), Discord delivery log and Discord settings (all per device; only the "already posted" record is synced).
- Clickable/actionable native notifications (the shell shows them; snooze and dismiss exist only for the in-page banners).
- Desktop auto-install of updates (the desktop app shows Update available and opens the download page; only the standalone exe swaps itself).
- Bidirectional Obsidian sync with conflict handling (the vault sync is one file per device, merged by newest edit; it does not merge note text).
- A full-length (4-section, 7.5 h) exam simulator with section breaks, and AI-written reviews of a finished practice set.
- Mobile app; hosted/cloud mode.

### Next steps, in order
1. User installs Claude Code, runs `claude` once to sign in, then tries the tutor and generator.
2. Have the content-reviewer agent verify the 6 drafted notes; then write notes for every concept (research queue per category).
3. Chrome MV3 extension: side panel + manual capture posting to /api/attempts (token pasted in options).
4. Practice exam mode from verified generated questions (timed, flagging, review).
5. Tauri 2 shell with Node sidecar and keychain storage.
6. Done by v0.12.0: weekly report, learning-method experiments, video library (see the v0.12.0 section for what is and is not verified).

## Session 1b: Windows release
- Single-file executable via Node SEA (`scripts/build-sea.mjs`); web UI + starter vault embedded as assets.
- Packaged app is portable: data in `MCAT Ascend Data/` beside the exe (v0.1.1), opens the browser.
- Vault location settable in-app (Obsidian → Vault location); starter notes added without overwriting.
- `.github/workflows/release.yml`: on push, builds on windows-latest, smoke-tests the exe, publishes release `v<package.json version>`. Bump the version in package.json to cut a new release.
- Verified: Linux build runs, serves UI, seeds vault, links vault by path. Windows verified by CI smoke test. Not code-signed (SmartScreen warns).

## Session 1c: multi-device sync (v0.2.0)
- Migration 2: global uids + updated_at on user records, resource tombstones, sync_device table. Pre-migration DB backup taken automatically.
- `server/engine/sync.js`: each device writes `<vault>/MCAT Ascend Sync/<device>.md` (single writer, so no sync conflicts) and merges others every 20 s and 3 s after any change. Newest edit wins; never-edited profile never overwrites; concept memory rebuilt after merge.
- UI: Obsidian screen → Sync across devices (device name, Sync now, auto-sync toggle, other devices seen).
- Not synced: API key, Anki data (per device), mission checkmarks.
- Tests: 21 unit/integration, 20 e2e, all passing.

### Next: import the user's Command Center HTML
Their dashboard file holds the real plan (exam 2027-02-12, target 528, ~849 scheduled tasks Oct 8 → Feb 11) and their coach images. Plan: server-side importer (string-aware literal extraction, no eval), year inference, synced plan items with done_at, coach images stored in the vault (not the public repo), MOODS ported, then visual restyle to their palette with locally bundled OFL fonts. Checkbox progress lives in their browser localStorage, not the file.

## Session 1d: Command Center import + restyle (v0.3.0)
- `server/engine/planImport.js`: safe extraction of `const DATA/SQUIRTLE_IMGS/MOODS` literals (string-aware bracket matcher, JS-literal parser, never eval). Year inference from "Oct 8"-style dates, bounded by the exam date in the page title.
- Migration 3: `plan_day`, `plan_item` (uid = sha1(date|idx|label), so devices importing the same file converge). Plan + checkmarks included in vault sync.
- `server/engine/plan.js`: daily checklist, rollovers (read/anki/uworld/review, excluding Anki due reviews, mirroring the original), phase and category progress, coach mood from real completion. Progress import from the original page's localStorage (`checks` keys like `Oct_8__3`); unsupported fields are reported, not dropped silently.
- Coach images + moods are written to `<vault>/MCAT Ascend Sync/coach/`. They never enter the public repo; tests use a synthetic fixture (`tests/fixtures/command-center.html`).
- UI: Daily Checklist (plan + rollovers + coach tank) above adaptive tasks; Daily Schedule page; dashboard plan/phase/resource progress; Settings → Import your plan.
- Restyle to the Command Center "water" palette with Baloo 2 + Inter bundled locally (OFL, web/fonts). Light mode is a separate daylight palette.
- Verified against the user's real file in a scratch instance: 128 days, 849 items, phases match the original (Phase 1 = 438), 6 coach images.
- Not imported yet from the original's localStorage: scores, weak topics, FL reviews, cross-exam misses (reported to the user on import).

## v0.3.1 fixes (found in review)
- Importing the plan on a second device could erase checkmarks everywhere (new items stamped "now" outranked older real checks). New items now get epoch timestamps; existing state always carried forward. Test added.
- "Today" used the UTC date, so US evenings jumped to tomorrow. Now local date throughout (engine runs on the user's machine). Separate TZ test file.
- Streak counts checklist days.

### Next exact steps
1. Import FL scores from the original page's localStorage (`store.scores[fl.key]`): find its shape in the original renderer, map to `exam`.
2. Import weak topics / FL reviews / cross-exam misses similarly.
3. Live-verify Anki sync and the tutor once the user has Anki + an API key.

## v0.4.0: Chrome extension, auto-sync/update on open
- `extension/` (MV3 side panel): add Anki cards from selected text, log questions (site auto-detected: UWorld, AAMC, Blueprint, Jack Westin, Khan, Kaplan, Princeton), ask the tutor with optional page context. Talks only to the local app with the install key; app accepts only `chrome-extension://` origins via CORS and refuses other web origins.
- After a card is added, the app re-syncs Anki so stats update in both places.
- On every launch: vault sync (existing), Anki pull (then every 10 min), GitHub update check → download, size + sha256 verified, MZ check, swap with `.old.exe` rollback; banner asks to restart.
- Release now includes `MCAT-Ascend-Chrome-Extension.zip`.
- Tests: 34 unit, 21 app e2e, 6 extension e2e (real Chromium with the unpacked extension; Anki is a protocol double).
- Research agents (Sonnet) writing vault notes per subject + learning science. WebFetch can't use the session proxy; agents use curl. New environment "mcunt" allows the research hosts.

## v0.4.1: extension redesign + research notes
- Side panel redesigned to the app's water theme (bundled Baloo 2/Inter): tabs (Card / Log / Tutor), selection preview, today's checklist meter, tap buttons for result/confidence/answer letters, streaming tutor with vault citations, clearer connection states. Verified at 380px in dark and light, no overflow; 6 extension e2e steps pass.
- Research agents wrote ~130 drafted concept notes across all subjects plus 10 learning-science notes; each has an agent report in vault/Research listing unverified claims. Molecular/cell bio agent was rate-limited and resumed. AAMC pages block automated fetch (bot challenge), NCBI Bookshelf shows reCAPTCHA; most citations are OpenStax/Wikipedia/PubMed abstracts.
- Next: independent review pass (content-reviewer agent) on the unverified-claims lists before any note is marked verified.

## Independent content review (Opus reviewers, 2026-12-02)
- Every concept note reviewed (reviewed/reviewer_notes in frontmatter). 50 errors fixed in place across subjects; per-note old→new in vault/Research/Review Report - *.md.
- 61 notes verified, 99 drafted. "Verified" = every claim checked against an opened source OR judged unambiguous standard textbook content by the reviewer (chemistry's 8 verified notes rest mostly on the latter). Drafted notes list exactly what remains unconfirmed.
- Blockers to full verification: AAMC pages and NCBI Bookshelf block automated fetching.
- v0.4.2: full-length scores import from the Command Center localStorage (`store.scores`).
- Next: weak topics / FL reviews import; learning-science notes review; turn the learning-science design rules into tutor/mission behavior.

## v0.5.0: question tracker import
- Dependency-free xlsx reader (`server/engine/xlsx.js`): zip central directory, sheet lookup via workbook rels, sparse cells by ref, rich text, entities, date1904, zip-bomb caps.
- `trackerImport.js`: imports the user's MCAT Q Tracker "Question Review" sheet. Deterministic uids (source|date|block|Q#; UWorld Q# restarts detected as new blocks) so re-import and multi-device sync never duplicate. Y/N confidence left null; G = guessed (conf 1); Y rows tagged with a miss category go to review. Diagnosis fields fill only empty app fields. No XP for history. Exam Strats sheet → vault "Question Strategies/My Exam Strategies.md" (personal).
- Migration 4: `question_record.topic_label` (user's own label; synced). `topicMap.js` maps labels conservatively (124 concept / 148 category / 12 left ambiguous on the real file).
- Reconciled on the real file in a scratch DB: 284 graded, 158 correct, 9 guesses, E&M 16/10, every miss-category count equal to the sheet. Real file not committed; synthetic fixture generated by scripts/make-tracker-fixture.py.
- Dashboard: "Weakest topics" by the user's labels (matches the sheet's lowest-accuracy table); error types labeled "last 60 days".
- Tests: 41 unit, 22 e2e.

## v0.5.1: page-aware extension
- `extension/reader.js` reads the active tab (all frames, so qbank iframes work) while the panel is open: kind (question / passage question / article / page), stem, passage, A–E choices, chosen + correct (radio/aria/class/"Correct answer:" text), question ID, "x of y", explanation shown, selection. Re-reads every 2.5 s so single-page-app question changes are followed.
- Panel adapts: "On this page" card, concept suggestions (`POST /api/concept/guess`: exact name, stem-matched name words, vault FTS), quick actions (Teach me this / Why was I wrong? / Break down the choices / Suggest Anki cards), Log tab pre-filled (never overwrites fields the user touched; resets on a new question).
- Tutor gets the page (structured question or up to 12k chars) when "Include this page as context" is on (default on, can be turned off; verified off sends nothing).
- Manifest now requests access to all sites (needed to read pages without a click each time). Nothing read is stored; question text is never saved.
- Tests: 42 unit, 22 app e2e, 9 extension e2e (real Chromium, qbank-like iframe page, stub AI endpoint to inspect sent context).

## v0.5.2: extension fields fill themselves
- Reader also extracts explanation text, the page's "Time spent" (several formats), and an active flag/mark (bookmarks ignored).
- Panel fills: result, both answer letters, question ID, concept, seconds (page timer, else panel timer from question shown → answer picked), confidence = Unsure when flagged on the page, tags (concept, site, "missed"), and an Anki card drafted after answering (`POST /api/cards/suggest`: AI when "Include this page" is on and a key is set, otherwise a plain card from stem + correct choice + first explanation sentence). Highlighted text takes priority for the card front. Auto-filled fields are visibly marked; typing in one stops auto-fill for it. "Why I chose it" is never auto-filled.
- Tests: 43 unit, 22 app e2e, 9 extension e2e.

## v0.6.0: one update updates everything
- The exe bundles the Chrome extension (manifest version forced to the app version at build). On first launch after an update it rewrites `MCAT Ascend Data/extension` (in-place fallback if Windows holds the folder). The extension compares its version with the app's and calls chrome.runtime.reload() once; if still stale (loaded from another folder) it shows where to load it from.
- Each update offers new bundled vault notes to the linked vault: only notes never offered before, never overwriting, so deleted notes stay deleted (`app_meta.offered_notes`).
- Settings → Browser extension shows the folder (+ Open folder) and the key; Updates shows what the last update changed.
- Verified with the built binary: extension written (16 files, version 0.6.0), stale file replaced, new note added, deleted note not restored, DB backed up. Tests: 44 unit, 22 app e2e, 10 extension e2e (chrome.runtime.reload itself not exercised in headless).

## v0.6.1/0.6.2: macOS build and self-update
- `scripts/build-sea.mjs` builds `dist/MCAT-Ascend-macos` on macOS (codesign --remove-signature before postject, ad-hoc `codesign --sign -` after). Windows/Linux unchanged.
- Release workflow: `windows` and `macos` (macos-14) jobs upload artifacts; one `release` job attaches MCAT-Ascend.exe, the extension zip, MCAT-Ascend-macos (raw, for the updater) and MCAT-Ascend-macOS.zip (first install, via `ditto`).
- Updater picks the asset per platform (win32 `.exe`; darwin exactly `MCAT-Ascend-macos`), validates magic bytes (MZ / Mach-O cffaedfe or cafebabe), chmod 755 on macOS, keeps `.old`. `runUpdate` allowed on darwin. Platform is injectable, tests run on Linux.
- `portableHome` falls back to ~/Documents/MCAT Ascend on macOS App Translocation paths or read-only folders.
- Not verified on real macOS here: the macOS build, codesign, Gatekeeper flow and the macOS self-update were only checked by reading docs and via CI.
- 0.6.2: CI fix. Streak days now computed in JS (not SQLite 'localtime', which ignores a runtime TZ on Windows; the timezone test failed there after 19:00 ET). Mac-only chmod assertion skipped on Windows.
- 0.6.3: tried macos-latest after macos-14 job was cancelled with 'configuration macos-14-arm64-us-default is not supported'.

## v0.7.0: native desktop app (Tauri 2 shell)
- `desktop/`: Tauri 2 project (tauri 2.13, dialog 2.9, opener 2.7). Icon redrawn from the triangle logo as `desktop/icon.svg` → 1024px PNG (Playwright) → `cargo tauri icon` (ico/icns/png). `desktop/stage-sidecar.mjs` renames `dist/MCAT-Ascend[.exe|-macos]` to `src-tauri/binaries/mcat-ascend-engine-<triple>`.
- `main.rs`: port pick, sidecar spawn (no console window on Windows), readiness wait, window "MCAT Ascend" 1280x820 (min 900x600), native error dialog on failure, external links to system browser, engine killed on exit. Data-folder rules in DECISIONS.md #12.
- Engine: `ASCEND_SHELL=tauri` makes updates check-only (`available` + release URL; Settings and a top banner show Download); `/api/restart` refused in that mode; `ASCEND_PARENT_PID` watchdog. Standalone behavior unchanged.
- Release workflow: `desktop-windows` (NSIS → MCAT-Ascend-Setup.exe) and `desktop-macos` (DMG → MCAT-Ascend.dmg) reuse the SEA artifacts, smoke-start the desktop binary, and feed the existing `release` job; release body recommends installers.
- Verified locally (Linux): `cargo build` of src-tauri; ran the debug shell under Xvfb with the real SEA engine: engine spawned, served on 4317, the WebKitGTK window rendered the full dashboard (token, CSP, fonts OK), engine stopped when the shell was killed. New tests: desktop update mode, updater asset choice.
- NOT verified here: Windows WebView2 / NSIS installer, macOS WKWebView / DMG / Gatekeeper, the system-browser handoff for external links, the error dialog, `CREATE_NO_WINDOW` behavior. These are only exercised by CI builds and smoke starts (which check the engine, not the window).
- Not built: code signing/notarization, single-instance handling (built in v0.11.0), desktop auto-install of updates.

## Session 2: AI through your Claude login (v0.7.1)
- No API keys anywhere. `server/engine/claude.js` runs the local `claude -p` CLI (tools off, no MCP, empty cwd, prompt on stdin, Haiku default, Sonnet only for the deep tier / verifier). Tutor streaming, question generator, card suggestion all go through it; callers take an injectable `runClaude`.
- Settings → AI (Claude login): status (installed / version / signed in), setup steps, Check again. `GET /api/ai`, `POST /api/ai/check`. Key UI and `PUT /api/ai` removed.
- Offline (not installed / not signed in): tutor lists matching vault notes with a clear message; card suggestion falls back to the plain card.
- Tests: new `tests/claude.test.js` (args never contain user text, tools disabled, haiku/sonnet routing, recorded stream-json fixture `tests/fixtures/claude-stream.jsonl`, not installed, not signed in, timeout/abort, status cache). e2e scripts stub the runner.
- Verified live here: real CLI call streamed text via the runner, and a prompt asking for `ls` executed nothing (tools disabled). Sandbox auth is provided by the host, so the "user signs in with `claude`" flow itself was not exercised.
- Observed once: a real CLI call kept running after streaming finished (did not exit before a 120 s shell limit); the runner's timeout (180 s) kills such processes.

## v0.8.0: drop-anywhere import, lighter Anki sync and extension, Windows Claude CLI
- **Drop anywhere** (`web/app.js`): dragging files over the window shows a full-screen "Drop to import" overlay (depth counter, silence-timer failsafe, text drags ignored, `preventDefault` so the browser never navigates to the file); multiple files at once; one result card per file (reusing the plan/tracker report shapes, new ones for Anki) and the current screen refreshes. Settings → "Import data" explains it and has a Choose files button. Tauri window now built with `disable_drag_drop_handler()` so the webview gets HTML5 drops.
- **`POST /api/import/auto`** sniffs content (`server/engine/importAuto.js`): Command Center HTML, Q Tracker xlsx with "Question Review", Anki `.apkg`/`.colpkg`/bare collection (`ankiFile.js`), Anki plain text / tab or `#separator` front-back files (`ankiText.js`), else 415 naming what was detected. JSON-base64 and raw octet-stream bodies; 512 MB cap.
- **Anki file importer**: read-only, temp file in a private dir (always deleted), legacy (`col.decks/models` JSON) and current (`decks`/`notetypes` tables) schemas, zstd `collection.anki21b` when `zlib.zstdDecompressSync` exists (this Node 22.23 has it), otherwise the "Support older Anki versions" message. Upserts into `flashcard`/`flashcard_review` on Anki ids (dedups with AnkiConnect; never lowers counters). Text imports use migration 5 (`flashcard.source`).
- **Anki sync** (`anki.js`): first sync full, then only new reviews (`cardReviews` + `startID` per deck, `rated:N` fallback) and `cardsInfo` for rated/edited/added cards; "Full resync" button; failures classified (not running / blocked 403 / API key / timeout + macOS App Nap command) and shown on the Anki screen. See DECISIONS 15-17.
- **Extension**: re-read every 4 s, paused while the panel or tab is hidden, cheap `probePage` signature (URL, text length, checked count, selection) before the full parse, text capped to 30k before the regexes, no DOM clone unless needed, overlapping scans coalesced.
- **Windows Claude CLI**: `resolveClaude` (override, `~/.local/bin/claude.exe`, PATH exe, npm `.cmd` shim via shell with constant args only). Platform injected in tests.
- **Versions**: all components at 0.8.0; `tests/versions.test.js` fails if package.json, extension manifest, desktop package.json, Cargo.toml, Cargo.lock and tauri.conf.json differ.
- Tests: 89 unit (new: anki, importauto, versions, 5 Windows CLI), 26 app e2e (drop overlay, 4-file drop, refusal, Anki diagnostic), 11 extension e2e (idle ticks only probe; hidden panel does no work).
- NOT verified here: the Tauri/WebView2/WKWebView drop (only the code path and Chromium), the Windows `.cmd` shim against real cmd.exe (argument shape unit-tested with injected spawn and platform; `--system-prompt-file` verified against the real CLI on Linux), a real Anki-exported anki21b package (fixture is generated by script from the documented schema), AnkiConnect `cardReviews` against a real Anki (protocol double only), macOS App Nap hint.

## v0.9.0: Your arsenal, Strategies, Obsidian resource notes, one-click results-page import
- **Parse + store** (`planImport.js`, migration 6, `engine/arsenal.js`): `DATA.resources` (provider and `expires_on` parsed from the section title "(expires Mon D, YYYY)"), `DATA.strats` (cars/sci timing grids, advice) and `DATA.links`. Resource rows go into the existing `resource` table (new columns detail/phase/target/status/section/origin/ord; `origin='command_center'`). uid = sha1(provider|name), where provider is the section title without its expiry, so re-import, a changed expiry date and a second device never duplicate. Re-import only touches (and re-stamps) rows whose file values changed. Older files without these sections still import (`report.arsenal = null`).
- **Sync** (`sync.js`): snapshot carries the new resource columns, `strategy_items`, `resource_links`, `strat_notes`, `question_record.pct_others`; merge is newest-`updated_at`-wins per row. Re-import never deletes rows (a line removed from the old page stays until deleted by hand).
- **Progress is derived, never stored** (`getArsenal`): plan items (non-"life") are matched to each resource by name rules (UWorld, Blueprint, `JW`/Jack Westin, Captain Hook, Pankow, Essential Equations, Section Banks, `AAMC CARS`, exam rows by plan-day type "AAMC FL 3"…), restricted to the row's own date range ("Oct 8 – Jan 25") with the narrowest range winning, plus logged `question_attempt`s by source (shown per provider group), logged exam score, and matching Anki decks. A resource nothing matches says "No plan items match" (no invented number). Pace = remaining tasks (and planned Qs) / days to expiry; also counts tasks scheduled after expiry and overdue tasks. Expiry level: expired, critical (<= 30 days, red banner), soon (<= 60).
- **Links**: `classifyLink` is structural only (the app never fetches). `unverified` = malformed, non-web, placeholder text, unfamiliar host, or a Reddit post URL without a real post id (5-8 base36 chars incl. a digit); shown as a tag, not a clickable link. Everything else is `unchecked` ("not checked"): clickable but never called confirmed.
- **UI**: Dashboard "Your arsenal" card group (per provider: expiry countdown, status, derived progress bar, pace, link); new nav item **Strategies** (timing grids, advice, five editable note boxes cars/cp/bb/ps/general stored in `strat_note`, synced). `importProgress` also accepts `{strat_notes}`, a JSON string of it, or the bare `mcat_strat_notes` object (keys cars/cp/bb/ps/general, string values): fills empty sections only, keeps and reports sections you already wrote. The Settings paste box shows both console snippets.
- **Obsidian** (`engine/arsenalVault.js`): `Resources/<name>.md` per resource, `Resources/My Arsenal.md`, `Question Strategies/Timing and Advice.md` (includes your notes). Generated text sits between `<!-- ascend:begin -->` / `<!-- ascend:end -->`; regeneration replaces only that block, appends one to a file that has none, creates missing files, and skips unchanged ones. Regenerated (1.5 s debounce) after any non-GET API call, so after imports, plan checkmarks, logged attempts and note edits; also `POST /api/arsenal/notes`. Indexed like any note, so the tutor finds them.
- **Tutor/missions**: learner context gains "Your resources (recommend practice from these first): …"; mission tasks name the student's own resource (section-based: CARS → Jack Westin, CP/BB/PS → AAMC Section Banks, else UWorld, unless expired); a priority-1 task appears when a resource group expires within 30 days with unfinished planned tasks.
- **Import this page** (`extension/tablereader.js`, panel tab "Import", `POST /api/attempts/bulk`, `engine/bulkAttempts.js`): on click it reads `<table>` and ARIA grid/row structures in all frames once, finds the header row by words (Question/ID/Subject/System/Topic/Result/Correct/Time/% others), maps columns by header text, parses ✓/✗/aria-label/class results, mm:ss / "45 sec" times and "% others correct". Only recognised columns and short cells are read (an id cell over 30 chars is dropped, topic cells over 100): question text is never collected or sent; omitted rows have no result and are skipped. Preview (rows, columns, correct/incorrect counts, editable source + test id) before importing, summary after. Server: deterministic uids from source|test|question id (test id = host + path + non-paging query + page title), so re-import and multi-device sync never duplicate; labels go through `topicMap.js`; misses go to Missed Questions; no XP for history; limit 600 rows. It never clicks, navigates or fetches other pages.
- **Versions**: all components 0.9.0.
- **Verified**: 102 unit tests (new: `arsenal.test.js`, `bulk.test.js`; fixture extended with synthetic resources/strats/links), 28 app e2e (arsenal card, unverified link not clickable, 10-day banner, Strategies note save, vault notes written), 13 extension e2e (synthetic UWorld-like table: preview, 5 rows imported, no question text anywhere in the DB, same page again adds 0, page without a table imports nothing). Parsed the user's real Command Center file read-only in a scratch DB: 17 resources, 16 strategy items, 7 links, AAMC expiry 2026-12-31 (critical on 2026-12-02), Captain Hook and Pankow links flagged unverified. Nothing from that file was committed.
- **NOT verified**: that any link actually works (never fetched); the table reader against real UWorld / AAMC / Blueprint markup (only a synthetic table; their real column names and result icons may need a header or icon rule added); Tauri webview rendering of the new screens; derived progress against the user's real checkmarks (their progress paste was not available).

## Session: Google Calendar planning (v0.10.0)
### Built and tested (stubbed Claude + simulated calendar)
- `calendarPlan.js` pure planner/diff; `gcal.js` courier + orchestrator + scheduler; migration 7; vault-sync of the mapping; `/api/gcal` routes; Settings → Google Calendar card (off by default, window, breaks, status, Run now, Remove MCAT Ascend events with confirm).
- tests/gcal.test.js (21 tests): busy avoidance, breaks, rest days, FL/exam day, ✓ updates, rollover movement, deterministic keys, diff, never targets other calendars, exact CLI args per phase, tool-denied kill, create/no-op/update/delete/remove-all flows, two-device and lock behaviour.
### Not verified
- A real `claude -p` run against the real Google Calendar connector (none available in the build sandbox; no writes were made to any real calendar). First real run is the user's: enable the card and read the status line.
### Next
- Confirm the connector tool names with `claude -p` on a machine signed in with claude.ai; adjust `TOOL_PREFIX` in gcal.js if they differ.

## v0.11.0: practice exams, weekly/monthly reports, Socratic tutor, folder picker, single instance
### Built
- **Practice exams** (`engine/practiceExam.js`, migration 8 `exam_set` + `exam_set_item`, nav "Practice Exams", `/api/exam-sets*`). A set is built only from `generated_question.status='verified'` rows that have an answer key: choose section, concepts, count, timed (MCAT pace scaled: 95 min/59 science, 90 min/53 CARS, per-question seconds summed over the section mix) or untimed. Unseen questions are preferred. Exam screen: one question at a time, passage on the left (select text to highlight, click a highlight to remove it; highlights are character offsets stored only on that set item), per-choice cross-out, flag for review, question navigator grid, countdown (or count-up) timer, confidence 1-4 per answer, autosave on every action (resume works). The key, explanation and distractor notes never leave the server until finish. Finish: score, time per question vs pace, flagged list; every answered question goes through `recordAttempt` (source `generated`), so misses and guessed-correct land in Missed Questions; unanswered questions count as wrong in the score but are not logged as attempts. No verified questions: empty state explains Question Lab → Generate and the Claude login requirement; nothing is faked. `tx()` now nests via SAVEPOINT.
- **Reports** (`engine/reports.js`, `GET /api/report?period=week|month&end=`, nav "Reports", dashboard link "Weekly report"). Last 7/30 local days vs the equal period before: questions and accuracy overall, by section, and by week (last 8); focus/question/Anki minutes (not summed: they overlap); plan completion (non-"life" items on days up to the period end); Anki retention from review answers (not Again) with a weekly series; error-category shifts (undiagnosed misses are counted separately and not guessed); concepts improving/stagnating/declining (accuracy this period vs everything before, at least 2 attempts each side, 15-point band, with concept_state recall and due flag shown); full-length scores in the period and change vs the previous exam. Minimum samples (10 questions, 5 per section, 20 Anki reviews, 2 per concept side) gate every comparison; below them the card says what is missing.
- **Tutor teaching** (`engine/tutor.js`): "teach me" / "why was I wrong" (and the Missed/mission/extension buttons) start a Socratic ladder computed server-side from the conversation: ask the student to attempt first, at most 2 hints, then a final turn with the answer, the reason, and exactly one retrieval question ("just tell me" jumps to final; after the final turn it is ordinary chat again; a new teach request restarts). Practice/exam mode with no confidence yet asks for 1-4 before revealing anything. Teaching turns use a small constant protocol, 1-2 vault notes, and never the deep tier unless asked (Haiku). Question Lab now requires a confidence rating before a choice is revealed. UI shows the stage and a "Just show me the answer" button.
- **Re-test of confident misses** (`missions.js` `retestCandidates`): a miss with confidence >= 3 becomes a `retest` task (3 questions, 10 min, reason cites the date and confidence) once 7 days old, unless the concept was attempted again 5+ days after the miss; up to 3, oldest first, within 45 days; it replaces a plain retrieval task on the same concept and yields to a "Rebuild" task. Calendar planner maps it to the review category.
- **Desktop**: native "Choose folder…" (`pick_folder` command, tauri-plugin-dialog) shown only when the Tauri bridge exists; capability `folder-picker` grants exactly `allow-pick-folder` to the main window for `http://127.0.0.1:*` and `http://localhost:*`; engine CSP adds `ipc:` only when `ASCEND_SHELL=tauri`. Single instance (`tauri-plugin-single-instance`, registered first): a second launch focuses the existing window and exits.
- **Bug found and fixed**: Question Lab's practice choices were never clickable (an array passed to DOM `append`, which stringifies it).
- All components 0.11.0.
### Verified here
- Unit tests (practice, reports, tutor teaching, re-test, desktop wiring) and app e2e steps for the exam flow (empty state, timed set with passage, highlight, strike, flag, confidence, navigator, key not leaked before finish, scoring, miss in Missed Questions), the report screen, and the Question Lab confidence gate.
- `cargo check` passes. In the debug shell under Xvfb (WebKitGTK, with a session bus): from the engine page, `invoke('pick_folder')` is accepted (the dialog opens) while `plugin:dialog|message` is rejected by the ACL; a second launch exits in under 0.1 s with status 0 while the first keeps running.
### NOT verified
- Real Claude CLI behavior of the Socratic protocol (stub tests check the stage and prompt only; whether Haiku obeys "ask, don't answer" is untested). Per the research note, tutoring effectiveness is weakly evidenced; it is not claimed to work.
- The native folder dialog on Windows (WebView2) and macOS (WKWebView), and the single-instance focus on those OSes (the focus call itself was not observed; on Linux the plugin needs a D-Bus session bus, which exists on real desktops).
- Practice exams against real generated questions (fixtures only; generation needs a signed-in Claude CLI).
- Timer behavior in a backgrounded tab beyond the delta-based tick; the clock counts only while the exam screen is open.

## v0.12.0: Video Library, interactive labs, notifications, learning-method experiments
### Built
- **Video Library** (`engine/media.js`, `mediaSeed.js`, migration 9 `media_item`, nav "Video Library", `/api/media*`). Replaces the "Not built" screen. Kinds: video, audio, reading. **Seed set = 28 Wikipedia articles mapped to concepts, each fetched (HTTP 200) and confirmed against the MediaWiki API on 2026-12-03; stored with `verified_at` and `verified_how`.** **Khan Academy pages were NOT seeded and no YouTube links exist**: from the build sandbox www.khanacademy.org returns the same HTTP 200 "Client Challenge" page for every path (a real page and an invented one are indistinguishable) and YouTube is unreachable, so nothing could be confirmed. Users add their own (URL, title, concept, optional typed start time); those rows are labelled "added by you", start times are only what was typed (the `t=` parameter is appended for YouTube links only), and a row is called reachable only after the user presses "Check link" and a fetch from their machine returns a 2xx page that is not a bot-challenge page (a challenge page is recorded as "unconfirmed"). Private/loopback hosts and non-http(s) schemes are refused. Audio entries can get one short retrieval question from the Claude CLI, written from the concept (not from the audio), none when Claude is unavailable. Recommendations: concepts with >= 3 attempts and smoothed accuracy < 0.6 (or >= 2 and < 0.5) that have a library entry, user-added first, with the stored reason; shown on the dashboard, the library, and as a priority-3 `media` mission task. A deleted seed row stays deleted.
- **Labs** (`web/labs-math.js` shared math, `web/app.js` UI, nav "Labs", `tests/labs.test.js`, 18 tests): amino acid net charge vs pH (Henderson-Hasselbalch per group, pI by bisection, cross-checked against the textbook shortcut; pKa table from Wikipedia "Proteinogenic amino acid" with the source note shown in the lab), Michaelis-Menten with competitive / uncompetitive / pure noncompetitive / mixed inhibitors (v vs [S] and Lineweaver-Burk, apparent Vmax/Km, alpha and alpha'), DC circuit series/parallel with 1-3 resistors (Req, I, V, P per resistor, conservation checks). Each is labelled "Simplified teaching model" with its assumptions.
- **Notifications** (`engine/notifications.js`, migration 9 `notification_event`, `/api/notifications/*`, Settings card, `tauri-plugin-notification`). Five types (morning mission summary, study reminder, evening check-in, Anki due, resource expiry on 30/14/7/3/1/0 days) built from stored data; nothing is sent when there is nothing real to say. Per-type on/off, time and optional latest time; quiet hours (wrap past midnight; a reminder set inside them waits for the end); daily cap (default 4; over-cap ones are recorded as skipped, priority expiry > Anki > morning > study > evening); master switch; pause (1 h / until tomorrow / until resumed); snooze (same event returns, not charged to the cap twice); rest days silence all but expiry; reminders more than 3 h late are dropped. All times are the machine's local time. Delivery: the Rust shell polls `GET /api/notifications/due?via=shell` every 60 s with a per-launch `ASCEND_SHELL_TOKEN` (valid for that one route only) and shows native notifications; outside the shell the page polls and shows banners with Open / Snooze / Dismiss. Events are stored with their outcome; adaptation rule: ignored/dismissed 3 consecutive days -> +30 min, never past the user's latest time or the start of quiet hours, the user's own time is never overwritten, and it resets when they change the time. `tests/notifications.test.js` (18) and `tests/notifications-tz.test.js` (5, America/Los_Angeles incl. DST and UTC-vs-local day) cover scheduling, quiet hours, caps, pause, snooze, adaptation, local time; two Rust unit tests cover the shell's HTTP parsing.
- **Learning-method experiments** (`engine/methods.js`, migration 9 `method_use`, Analytics "What works for you"). The tutor's final teaching turn on a resolvable concept uses analogy / worked example / diagram description / mnemonic in rotation (unused-on-this-concept first, then least used overall) and records it after a real answer. Delayed retrieval = attempts on that concept >= 2 days after the teaching and before it was taught again; accuracy is averaged per concept. Numbers appear for a method after 5 concepts with such attempts; a comparison only when two methods qualify; gap under 10 points reads "no clear difference"; wording says it is a pattern in your records, not proof.
- All components 0.12.0.
### Verified here
- `npm test` (all unit/integration incl. the new files), `npm run e2e` (40 steps; new: video library add/own/bad link/audio question without Claude, dashboard recommendation with reason, three labs with numeric checks, notification settings persistence and an in-app banner for a real expiring resource with snooze), `cargo check` and `cargo test` for the shell.
- Final run: 208 unit/integration tests, 40 app e2e steps, 13 extension e2e steps, cargo check. A local Node SEA build run with `--jitless` (macOS mode) served `/labs-math.js` and the new APIs, and Check link returned "reachable" for a real Wikipedia page (it first failed with 403 because the jitless HTTP fallback sent no user agent; fixed, with a test).
- Quiet hours: a late-evening reminder inside quiet hours is dropped for the day, not carried to the next morning (tested).
- Wikipedia links: fetched and confirmed in this session. pKa values: copied from the Wikipedia page fetched in this session.
### NOT verified
- Any Khan Academy or YouTube link (unreachable or unverifiable here; none shipped).
- A native notification actually appearing on Windows / macOS / Linux desktops (the Rust code compiles and its parsing is unit-tested; no display session was available to see a toast). First real run is the user's: leave the desktop app open at a reminder time.
- The "Check link" button against live sites from the user's machine (tested with stub fetches only).
- The tutor obeying the per-method instruction (stub tests check the prompt and the record, not the model's behaviour). The method card needs weeks of the user's own data before it can say anything.
- pKa values against the user's course: textbooks differ by a few tenths; the lab says so.

## v0.13.0: Discord webhook notifications; final audit and user guide
### Built
- **Discord webhook** (`engine/discord.js`, migration 10 `discord_sent`, `/api/discord*`, Settings → Discord card). One-way embeds (accent #4fb3c9, `allowed_mentions: {parse: []}`, `@` defanged in user text, no content field) for the five existing reminder types plus a Sunday 19:00 weekly summary (from `buildReport`; silent for an empty week) and milestones (streak 7/14/30 announced only within 2 days of crossing, plan phase complete with a checkmark in the last 2 days, full-length logged in the last 3 days). Due-ness comes from `notifications.eligible()` and wording from `notifications.content()`, the same code the desktop / in-app route uses; each type can now go to this computer (new "On this computer" box), Discord (per type in the Discord card), or both. Quiet hours, pause and the daily cap are the Notifications settings; the cap is counted from the synced record so it is shared across devices.
- **Secret handling**: the URL is validated (`discord.com` / `discordapp.com` / `ptb.` / `canary.`, optional `/v10`) and stored only in `<data>/discord.secret.json` (mode 0600). It is not in the database, backups, `/api/export`, or the vault sync snapshot (tests grep every table and the snapshot for the token). The API returns a masked form only. Remove deletes the file and turns Discord off.
- **Delivery**: one engine timer ticks every 60 s. 429: a `retry_after` up to 30 s is waited out once; longer is deferred; a second 429 is not retried. Network errors/5xx back off 1, 2, 4, 8, 16, 30 min; 401/403/404 (deleted webhook) wait 6 h. A failure ends the tick, so a bad network never produces a burst. The last 30 attempts are shown in Settings with status and HTTP code.
- **One device posts**: key `<day>|<type>|<detail>` (milestones: `milestone|<what>|<id>`), written to the synced `discord_sent` table after a successful post; before posting the tick merges the other devices' sync files and checks the key. Sync keeps the earliest `sent_at` per key.
- Tests: `tests/discord.test.js` (15): URL validation, secret placement, payload shape, quiet hours/pause/switches, cap, 429 paths, backoff, two-device dedupe through real sync files, weekly, milestones, routing, merge rule. App e2e gained a Discord step with a stubbed fetch (41 steps).
### Audit (v0.13.0)
- grep for TODO/FIXME/stub/placeholder/coming soon/not built across `server/`, `web/`, `extension/`, `desktop/`: no TODO/FIXME; remaining hits are input placeholder attributes, the arsenal link classifier's "looks like a placeholder" rule, Anki's own "placeholder note" in `.apkg` files, and the one honest "Not built" row (Discord bot and slash commands).
- Dead-button crawl (Playwright, every nav screen plus Settings, a listener-tracking init script): no button or link without a handler. The "Ask tutor" button reported by the crawl uses `.onclick` and works. Extension: every `$('id')` button in `sidepanel.html` has a handler; the extension e2e exercises them.
- README rewritten as a plain user guide (install on Windows and Mac, first run, optional connections, Troubleshooting, a short developer section).
### Verified here
- See the final run recorded in the commit report: `npm test`, `npm run e2e`, `scripts/ext-e2e.mjs`, `cargo check`.
### NOT verified
- A real post to a real Discord webhook (the build environment has no webhook; all delivery is tested against a stubbed fetch and the documented 204/429 shapes). First real run is yours: paste a URL, press Send test message.
- Residual duplicate window: two computers that are both open and both pass the "already posted?" check before either one's sync file reaches the other can each post once. The synced record and the earliest-wins merge make it self-heal afterwards; cloud-folder sync lag (seconds to minutes) is the window. Keeping the webhook on one computer avoids it entirely.
- The desktop shell and the Mac/Windows installers in this session (only `cargo check` and the engine were run).

## v0.14.0: sign-in providers, full-app updates, simpler tabs, re-optimizer, drill, extension detection, Discord fixes
- AI: popup sign-in for Claude, ChatGPT, Gemini (CLI logins, no API keys). Fallback order Claude, ChatGPT, Gemini (`engine/providers.js`).
- Update button updates the whole app (`engine/updater.js`).
- Nav: renamed tabs (Log Questions, Question Review, Strats), rarer tools under "More tools". Motivation card (`engine/motivation.js`): streak, today, best day, all from stored attempts, bucketed by local day.
- Plan re-optimizer (migration 12, `engine/planReopt.js`): December is QPacks + Anki only, January is UWorld + Anki, February open. Pinned items never move. `tests/planreopt.test.js`.
- Weak-topic drill (migration 11, `engine/drill.js`).
- Extension: rewritten page reader with fixtures for UWorld/AAMC style pages, "Debug detection" output, tutor calls send `no_store`.
- Tutor never stores question/passage/explanation/choices text in `tutor_message` context.
- Discord delivery fixes.
- Checks: npm test 264 pass, e2e 43 pass, e2e:ext 17 pass.
- Not verified on real machines: provider logins and their CLI flags, update install, Discord delivery, Mac Claude fix, real UWorld/AAMC DOM, clipboard on real pages.

## Anki progress and card creation (after v0.14.0)
- Anki page now shows "Working on now" (cards reviewed in the last 7 days or in learning/relearning), chapters from hierarchical tags (AnKing/MileDown style A::B::Chapter) and per-deck progress: started, mature %, stage split, 30d retention, weekly activity. All from synced flashcard and flashcard_review rows. Routes: GET /api/anki/progress, GET /api/anki/decks.
- Add-a-card form: Basic or Cloze, deck picker (live deckNames, falls back to synced decks), tags. Duplicate-checked via canAddNotes; never edits existing notes.
- Unverified: real AnKing tag shapes on the user's collection; Cloze note type name must be "Cloze" (stock English Anki).
- Not built: a separate Anki add-on that pushes the card currently on screen in real time. Progress refreshes on each sync (every 10 min or Sync now).

## 0.15.0
- Anki add-on built (anki-addon/). Sends shown/answered/closed events with card metadata only (deck, tags, ease, time) to POST /api/anki/live. Never touches scheduling. Anki page shows "Studying now" and last 24h per deck.
- Migration 13: anki_live table.
- Chat provider preference: Settings, "Chat and tutor use first" (Claude, Codex, Gemini). Gemini runs through the gemini CLI with a Google login, no API key. Falls back to the normal chain on failure.
- Unverified: add-on inside real Anki, real Gemini login on Windows/Mac.

## 0.15.2 (code review cleanup)
- Arsenal notes: a note with damaged ascend markers is left alone and reported, instead of being rewritten around the stray marker.
- Tutor stores at most 500 chars of a typed question, so pasted qbank text is not kept.
- Anki revlog types 4 and 5 (manual, reschedule) no longer count as study in streaks, reports or the Anki page.
- Drill accepts answers like "Answer: C". Chat no longer falls back to a second provider after text has already streamed (no doubled replies).
- Sync keeps the last per-file error visible. Anki live events no longer trigger sync, calendar and arsenal writes.
- Non-object JSON bodies return 400. Blank blind-review choice is cleared, not saved as wrong. Integrations table says "Built", not "Working".
- Bad attempted_at dates on recorded attempts now return 400.
- Fixed after review: Pomodoro now updates only the timer text each second instead of re-rendering, and database constraint errors return 400 (errorStatus in server/app.js, tested).
- Deferred on purpose: tracker import id changes (would duplicate history on next import), requiring update digests (would block updates if GitHub sends none), sync semantics and helper refactors.
- 0.15.3: Claude sign-in and install from Settings with no terminal (claude auth login in background, free auth status check, Claude desktop app's bundled CLI detected).
- 0.15.4: Dashboard Resource bank shows items left, percent, expiry pace per resource sorted by urgency, logged-question counts by source, and inline +done updates (POST /api/resources/:id/progress).
- 0.15.5: Today's Session view. GET /api/session/today merges plan items, rollovers, mission tasks and Anki due into one ordered day (Anki, reading, UWorld/qpacks, review, CARS) with breaks, a spoken script per step, a timer, and Done that checks off the real plan/mission item and logs a focus session. Reflection box is not saved yet.
- 0.15.6: Plan re-optimizer no longer prints "null" when nothing moves or drops (replaceChildren/append now skip null like h()). e2e step added.
- 0.15.7: Daily Checklist merged into Today's Session (#missions redirects there). Each session step links to the tabs it needs; coming back resumes the same step and time.
- 0.15.8: One-click update button (⟳) next to the title. Spins while it checks and downloads; desktop installs silently and reopens the app, standalone restarts itself. Windows install now runs the NSIS installer with /S and relaunches the app exe.
- 0.15.9: Today's Session redesign (ring timer with settable minutes, focus-mode blur while running, Finished / Keep working / Move on choices when time is up, draggable list with check-off confetti, checklist moved to the bottom). Settings simplified: profile and theme up front, everything else in collapsible groups; integrations status table removed.
- 0.15.10 (2026-12-14): Log Questions and Missed review merged into one Question review tab. Queue shows the last 3 days; older items can be cleared (archived, still counted in stats). Each miss has quick mindset / guessed / my-logic fields, a rule-based 528 approach, Ask Claude, and fixes (review topic, make Anki card). Migration 14. Fixed a render race where a slow page could overwrite a newer one.
- 0.15.11 (2026-12-14): extension side panel sends mindset and guessed with each attempt (a guessed correct answer also enters review); grid cards align to top so short cards no longer stretch into empty space.
- 0.15.12: Checkboxes no longer take full width (global input rule); Today's list rows tightened: left-aligned titles, tabular minutes, hover states.
- 0.15.13: Tutor can read all app data and propose changes (plan, checklist, missed reviews, profile, Anki new cards, new vault notes) that run only after you press Apply; works in the extension too. Checking items off no longer jumps to the top of the page.
- 0.15.14: tutor answers after a lookup now display in full (server sends cleaned final text); page analysis runs without tools; e2e checks checklist toggles keep scroll.
- 0.15.15: tutor can see the whole plan (plan_range, anki_chapters) and rearrange it (move_plan_items, reorder_anki_chapters chapter-first, add_plan_item, edit_plan_item skip/rename). All need Apply. Plan reads clip at 12k chars.
- 0.15.16: Import accepts .jpg/.png. Claude (your sign-in, Haiku, Read tool only on that one file) transcribes it; flashcards import as Anki text, other text becomes a new note in vault Inbox/.
- 0.15.17: Anki add-on 0.2.0 sends deck counts, card states, today totals and a sync signal; app stores snapshot, pulls on sync, shows it in Studying now and gives it to the tutor.
- 0.15.18: Studying now lists every Anki deck, empty ones greyed.
- 0.15.19: Question review now includes correct answers with a 528 tune-up card (mindset, strategy, time notes). Kind filter: wrong/guessed/correct. Migration 16.
- 0.15.20: screenshot import no longer rejects Claude's Read when macOS temp path resolves through /private/var.
- 0.15.21: tutor set_schedule tool (say 'make this my schedule' with daily counts, one Apply builds daily checkboxes; replace drops, never deletes). Change cards show plain text, no raw JSON/null. New plan days inherit type/phase.
- 0.15.22: schedule items show up in their own tab (Anki, Question Review, Practice, Curriculum, Exams) as a tickable "Today's tasks here" card; tutor guesses the category from the label; proportional spacing pass in CSS.
- 0.15.23: Daily Schedule merged away (Today's Session holds the checklist); new Calendar tab: month grid, day types, tasks per day, tick from the day panel.
- 0.15.24: Today's list and Daily checklist merged into one list on Today's Session (plan items, carried-over items, adaptive tasks with reasons, Regenerate in header).
- 0.15.25: companion detects subject + chapter (keyword hints), Log tab first, auto-drafts AI notes + paraphrased question summary and auto-logs once graded, auto-makes an Anki card for misses; mindset/guessed fields removed; Draft works without a detected stem.
- 0.15.26: companion no longer auto-sends; drafts notes on grade, you review and hit Log. Fields stay filled after logging; double-log blocked; missed-question card made on Log. AI note boxes are taller and grow to fit.
- 0.15.27: Card tab drafts 3 cards from a miss; you edit, Send to Anki or Skip each. Import tab hidden from the companion.
- 0.15.28: extension drops AI drafts (notes, cards) that finish after you move to the next question, and clears your reasoning on a new question. ChatGPT/Gemini sign-in runs in the background and returns the browser link (no terminal). Tracker report + nav layout API (UI not built yet).
- 0.15.29: Question Review became Question Analytics: stats (most missed, lowest accuracy, cross-exam patterns) plus a per-question log of my answer, key, confidence and reasoning sections from the extension. Fix queue folded below.
- 0.15.30: answer-location pattern recognition. Extension records question type + where the passage gave the answer (AI-drafted, editable); /api/patterns/answers learns per section+type; tip in extension, 'Where the answer was' card in Question Analytics. Migration 17.
- 0.15.31: extension's missed-question card drafts now include 2 cloze cards alongside 3 basic ones; cloze sent to Anki's Cloze note type.
- 0.15.32: extension AI now sees your answer + choices: panel letter picks are sent, and context puts stem/choices/answers first with the passage trimmed to fit the 4000-char limit (long passages used to cut them off).
- v0.15.33: extension reader sees the chosen and correct answer on more qbank layouts: no longer grabs the whole answer list as choice A, reads check/x icons and green/red colouring on the full answer row, and treats a lone highlighted row as the pick. Fixture tests added.
- v0.15.34: Extension Log tab has an Explain it back gate. You explain your pick, the key and every other choice in your own words; the AI grades it against the page and lists what's missing; logging is blocked until approved (escape hatch after 3 tries, recorded as not approved). Adds a 'Next time I see X, I will Y' rule.
- v0.15.35: extension analysis gives concept + ELI5 + why each choice fails + numbered 528 steps; time over 1.5x the 95 s pace is flagged as an incident with a timing fix. Note fields hold up to 2500 chars.
- v0.15.36: extension drafts AI notes only after reasoning + Enter; removed hint text, centered tabs, merged Certain into Sure, styled selects; 528 field is a timed play-by-play using 'Refer to the passage at...'.
- 0.15.37: extension reads answer-choice buttons (letter, text, is-selected, correct/icon-check) and the stem on mcatofficialprep.org; hidden cards skipped. Test fixture added.
- 0.15.38: fix Windows CI (CRLF in extension-explain test) so releases build again.
- 0.15.39: side panel no longer jumps back up while scrolling (text box auto-resize restores scroll).
- 0.15.40: side panel keeps a draft per question; leaving the tab and coming back restores what you typed.
- 0.15.41: extension reads full passage (12k, other frames), figure/table text, highlights, struck choices, time/difficulty/confidence/category/skill labels; tutor context cap 12000; image sending Not built.
- 0.15.42: tutor receives figure images (fetched or screenshotted, never stored); choices merged from the frame with the most; fixed draft stash bug skipping concept guess on new questions.
- 0.15.43: explain-it-back grades core reasoning only (other choices optional), returns 1-3 easier stepping-stone questions on a miss, gets generous from attempt 3, and shows Log anyway after 2 tries.
- 0.15.44: Today's list is editable in place like Notion: click a plan item to rename, × to remove, '+ Add item' row at the bottom, drag to reorder. Server: add/edit/remove/reorder plan item routes (soft drop).
- 0.15.45: Plan Re-optimizer has a prompt box. Claude (keyless CLI login) proposes add/edit/move/remove ops, you preview, then apply. Ops re-validated on apply; done items and past dates are refused.
- 0.15.46: Tutor gets edit_plan, one Apply card for any mix of add/rename/move/remove plan items.
- 0.15.47 (2026-12-22): app tutor rewritten for plain language (surface 'app', follow-up styles, teach-me explains first), plan edits use deep model with full calendar + item ids, rescheduled items now visible to plan edits. Today is the default page with persistent timer + sidebar mini-timer, hold-to-drag / click menu / swipe-to-delete with Undo. Nav reorganized. Eye toggle hides scores. Edit_plan card lists each op and shows applied/skipped.
- 0.15.48: extension tutor can take screenshots (Screenshot this tab button, paste or drop an image). Images go to the tutor and analyze calls, memory only.
- 0.15.49: Today's focus card and timer follow the top unfinished item after reorder or finishing.
- 0.15.50: extension resets answer, result, confidence and concept on every new question (fingerprint by qid/stem/choices; stale concept guesses dropped); new Subject field auto-detected per question and logged as section; Cross-exam patterns gets a Full lengths view.
- 0.15.51: extension reads a page-level Correct/Incorrect verdict and infers your pick when only the right choice is marked, so right answers log as right.
- 0.15.52: extension detects the AAMC hub (mcatofficialprep.org); Log anyway appears when the AI check fails; logging needs a Result; session open-miss count skips confident correct answers; Mac open steps updated for macOS 15.
- 0.15.53: rebuild so the Mac installer ships (0.15.52's Mac upload failed); release is marked latest only once the Mac build succeeds.
- 0.15.54: Mac CI jobs moved from macos-26 to macos-15 runners; macos-26 jobs kept getting cancelled in the queue.
- 0.15.55: extension reads AAMC review containers graded "correct" as a right answer; stray "Your answer" text from other page views no longer overrides it.
- 0.15.56: release no longer offers the browser-based macOS zip (Mac gets the dmg only); extension reads the AAMC review box as graded even when it carries an is-hidden class, so stray "Your answer" text no longer wins.
- 0.15.57: updater points at Drewzyy/DIEUAL-2. Report adds questions by topic (greyed under 5) and full-length totals over time.
- 0.15.58: review timer on missed cards (3 min target, then your median after 10 reviews) and a Yes/Partly/No "do I understand it" check; No/Partly topics are tracked as open. Reviews sync between devices.
- 0.15.59: topic drill page (#topic/<id>): Video Library links, a few Khan Academy links, your own link, your misses in the topic, matching Anki tags (read-only), lock-in progress (4 of last 5 right plus last review "Yes"). Dashboard shows the open topic and Next topic.
- 0.15.60: report numbers checked against a seeded 3-week dataset; fixed undiagnosed count (wrong answers only), placeholder/duplicate topic labels, stopped focus blocks counted as finished, and past-window reports including later full-lengths. New Review time card per week.
- 0.15.61: fixed the flaky e2e session-list step (checkbox locator re-resolved to the next row after a check). 9 of 10 e2e runs passed after the fix.
- 0.15.62: misses stay in a due queue until diagnosed or reviewed Yes (no 3-day cutoff); app reviews and re-tests capped at the day before the exam; imported answers resolve misses, get re-tests, and correct imports stay out of review; three Review UI fixes (tune-up notes kept, topic link form kept, stuck box after already-finished); scripts/bump.sh.
- 0.15.63: One-tap concept tag on untagged due misses; topic-level re-test, resolve and mastery fallback
- 0.15.64: Full-lengths counted back from exam (AAMC last), review days after each FL, UWorld finish-by date with pace warning
- 0.15.65: UWorld pace warning shows start date and needed rate before the UWorld phase instead of a false behind
- 0.15.66: No UWorld task before the UWorld phase; AAMC redos import as new attempts
- 0.15.67: Extension e2e suite green again (stale asserts updated); clear message when confidence is not picked
- 0.15.68: AAMC CARS Question Bank counts as QPack; Today shows this week's top error types
- 0.15.69: Tutor can delete, clear, redo, optimize and log your schedule; extension update banner has an Open folder button
- 0.15.70: Tutor understands many more schedule requests and retries instead of refusing; schedule deletions and moves sync
- 0.15.71: Edit, delete and log amounts on Today's daily tasks directly; daily tasks sync
- 0.15.72: Missed questions typed from your own note into 7 error types; Needs your reason picker
- 0.15.73: Audit fixes: edit/delete exams and attempts, move to day, saved reflections, input validation
- 0.15.74: Error sorter reads first-person notes, time/strategy fields, slow-miss timing fallback, tracker label aliases; 390px layout fixes
- 0.15.75: Sync XP reconciles per device, stable device id, tracker text dates, CSV tracker detection, classify from student fields only, idem_key double-submit guard, newest-wins merges, reflection tombstones
- 0.15.76: Sync: copied folders get their own id, stale files can't wipe XP, generated questions keyed by uid
- 0.15.77: Exam timer survives reload, focus timer persists, keyboard chips, safer old-id seeding, highlight normalizing
- 0.15.78: undoing a plan item delete no longer double-awards XP, a second tab follows the timer, repeated focus blocks update, old own sync files are not double counted, clearer tracker report
- 0.15.79: audit fixes: deleted items earn no XP, backups pruned by age, exam score checks, undo once, profile date and time zone checks, image names, session completed flag, XP cap on undo (npm test 485, e2e 64, extension 18)
- 0.15.80: Deleted items refuse amounts, re-import clears undo marks, graph-reading notes type as passage comprehension, exam day and empty days get their own message, days to exam never negative, and a late-logged attempt no longer pulls a review date back. Tests, e2e and extension e2e pass.
- 0.15.81: audit fixes: sidebar countdown counts calendar days, dashboard says the exam date has passed, attempt times stored as UTC (migration 26 rewrites old rows). npm test 496/496, e2e 64/64, e2e:ext 18/18.
- 0.15.82: from January 2027 question tasks say timed random mixed blocks (CARS: timed); tracker import corrects or flags day-first dates; browser test for the exam-passed dashboard. npm test 503, e2e 65, e2e:ext 18 passed
- 0.15.83: tracker import only auto-corrects day-first dates when no date in the sheet is clearly month/day; moved attempts get the new question label
- 0.15.84: Import this page reads the qbank flag mark; flagged right answers go to Missed Questions (gap 17; eval 24/31 to 31/31; migration 27). npm test 506, e2e 65, e2e:ext 18 passed

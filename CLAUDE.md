# MCAT Ascend: agent guide

Local-first MCAT training system. Node 22.13+ only, zero npm dependencies (node:sqlite, node:http, node:test).

- Desktop app: `desktop/` (Tauri 2 shell, engine as sidecar; see DECISIONS.md 11-13, 21 and 24). Build: `node scripts/build-sea.mjs && node desktop/stage-sidecar.mjs && cd desktop/src-tauri && cargo tauri build`
- Run: `npm start` → http://127.0.0.1:4317 (data in `data/`, vault in `vault/` or `$ASCEND_VAULT`)
- Test: `npm test` (unit/integration), `npm run e2e` (Playwright vs real server, screenshots in `screenshots/`), `npm run e2e:ext` and `npm run e2e:figures` (browser extension)
- Read PROGRESS.md and DECISIONS.md first when resuming. Verify against the repo, not the docs.

Rules
- Every displayed metric must come from stored records. No hardcoded or fake progress.
- Unbuilt features say "Not built". Never present a stub as working.
- Never store copyrighted qbank text; question records hold metadata + the user's own notes.
- Never overwrite vault notes (`writeNewNote` uses `wx`). Never change Anki scheduling.
- Schema changes = append a new entry to `MIGRATIONS` in server/db.js. Never edit old migrations.
- Add a test for every engine change; run `npm test` and `npm run e2e` before committing.

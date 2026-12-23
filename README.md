# MCAT Ascend

A study app for the MCAT that lives on your own computer. It tracks your questions, mistakes, flashcards and full-length scores, plans each day, and tutors you with Claude. Your data stays on your computer (and in your own notes folder); nothing is sent anywhere unless you switch on one of the optional connections below.

What it does not do: it does not contain qbank questions (you log your own results and notes), it does not change your Anki scheduling, and it never writes numbers it has not recorded. Anything unfinished says "Not built" in the app. The full list is in `PROGRESS.md`.

## 1. Install

Download the latest release from the GitHub Releases page of this project.

**Windows**
1. Download `MCAT-Ascend-Setup.exe` and run it.
2. Windows SmartScreen will warn, because the installer is not code-signed. Choose **More info**, then **Run anyway**.
3. Open MCAT Ascend from the Start menu.

**Mac (Apple Silicon)**
1. Download `MCAT-Ascend.dmg`, open it, and drag MCAT Ascend to Applications.
2. The first time, double-click it once, click Done on the warning, then go to System Settings → Privacy & Security, scroll down and click **Open Anyway** next to MCAT Ascend (macOS 15 removed the right-click Open trick). After that it opens normally.

The app checks for updates when it starts and shows an **Update available** banner. Click **Download** and install the new version over the old one; your data is untouched.

Where your data is kept: Windows `%APPDATA%\MCAT Ascend`, Mac `~/Library/Application Support/MCAT Ascend`.

## 2. First run

1. The short tour appears once. You can skip it.
2. **Settings → Profile**: your name, exam date, target score, daily hours and rest days.
3. **Import your plan** (optional): drag your Command Center file, your question-tracker spreadsheet, or an Anki export onto the window, on any screen. The app works out what each file is from its contents. Dropping the same file twice imports nothing twice.

## 3. Optional connections

Each of these is off until you set it up, and the app works without all of them.

**Claude (the tutor, question generator, card suggestions, calendar)**
There are no API keys. The app uses the Claude Code program on your computer with your own Claude account.
1. Install Claude Code (claude.com/claude-code).
2. Open a terminal (Windows: PowerShell; Mac: Terminal), type `claude`, and sign in.
3. In the app: **Settings → AI (Claude login) → Check again**. It should say it is signed in.
Without Claude, the tutor still lists matching notes from your vault and says clearly that it is offline.

**Obsidian notes, and using more than one computer**
1. Put your Obsidian vault folder inside a cloud folder you already use, such as **Google Drive**, OneDrive, iCloud Drive or Dropbox, and install that cloud app on every computer.
2. In MCAT Ascend: **Obsidian → Vault location** (the desktop app has a **Choose folder** button), pick the vault folder.
3. Each computer saves its own small file into the vault's `MCAT Ascend Sync` folder and merges the others every few seconds. Obsidian Sync is not needed. On Google Drive and iCloud, mark the vault folder as available offline so the files are really on disk.
The Obsidian screen shows a green check when the vault looks like it is inside a cloud folder and a warning when it does not.

**Anki**
1. Install Anki desktop, then the AnkiConnect add-on (Tools → Add-ons → Get Add-ons, code `2055492159`), and restart Anki.
2. Keep Anki open. The app reads your cards and reviews every 10 minutes (first sync reads everything, later ones only what changed). **Anki → Sync now** runs it immediately.
No Anki desktop? Drag an `.apkg`, `.colpkg` or a text export onto the window instead.

**Chrome extension (log questions and make cards from the page you are on)**
1. In MCAT Ascend: **Settings → Browser extension**. It shows a folder path and a key.
2. In Chrome open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked**, and choose that folder.
3. Click the extension icon (or Alt+M) to open the side panel and paste the key from Settings.
The extension only reads a page while its panel is open, and never reads question text. The app keeps the folder current, so updates reach the extension automatically.

**Google Calendar**
Settings → Google Calendar. The app builds your schedule and asks Claude to put it on a separate calendar called "MCAT Ascend". It needs Claude signed in (above) and the Google Calendar connector enabled in your claude.ai account. It never edits your other calendars. **Remove MCAT Ascend events** undoes it.

**Notifications**
Settings → Notifications: a morning summary, study reminder, evening check-in, Anki due and resource-expiry warnings, with quiet hours, a daily limit, snooze and pause. The desktop app shows system notifications; a browser tab shows banners.

**Discord (notifications only)**
Sends the same reminders, plus a Sunday evening weekly summary and milestones (a 7, 14 or 30 day streak, a finished plan phase, a logged full-length score), to a Discord channel you choose.
1. In Discord: your server, then Channel settings → Integrations → Webhooks → New Webhook → **Copy Webhook URL**.
2. In MCAT Ascend: **Settings → Discord**, paste the URL, press **Save URL**, then **Send test message**.
3. Tick **Send to Discord** and choose which message types you want.
The URL is a secret, so it is stored only on that computer and shown masked; **Remove** deletes it. Messages respect your quiet hours and daily limit, and contain no @mentions. If two of your computers are running, only one posts each message. This is one-way: there is no Discord bot, so slash commands (for example `/mission`) are not built.

## 4. Troubleshooting

**Mac says the app "can't be opened" or "is damaged".** The app is not notarized. Go to System Settings → Privacy & Security, scroll down, and click **Open Anyway** next to MCAT Ascend.

**Mac (macOS 27): the app closes right away or the window stays blank.** Update to the newest MCAT Ascend; since 0.10.2 the engine runs without V8's JIT, which fixes the macOS 27 crash. Features still work; only the engine is a little slower. If you are on an old version, install the latest `.dmg` over it.

**Windows: SmartScreen blocks the installer.** More info, then Run anyway.

**Anki shows "not connected".** Anki desktop must be open, with AnkiConnect installed (code `2055492159`) and Anki restarted once. If the message says blocked (HTTP 403), open Tools → Add-ons → AnkiConnect → Config and make sure `webBindAddress` is `127.0.0.1` and `webCorsOriginList` contains `http://localhost` (or `*`), then restart Anki. If you set an `apiKey` there, remove it. On a Mac, Anki can pause when it is in the background (App Nap); the Anki screen shows the one command that turns that off.

**Claude says "not installed" or "not signed in".** Install Claude Code, run `claude` once in a terminal and sign in, then Settings → AI → **Check again**. On Windows, if you installed with npm and the app still cannot find it, restart the app after opening a new terminal once. Usage counts against your own Claude plan.

**"Your vault does not look like it is inside a cloud folder."** Other computers will not see your progress until the vault lives inside Google Drive, OneDrive, iCloud Drive or Dropbox. Move the whole vault folder there (close Obsidian first), then set the new location under Obsidian → Vault location. Starter notes are only added where no note with that name exists; your notes are never overwritten.

**A second computer does not show my data.** Both computers must point at the same cloud-synced vault, the cloud app must have finished syncing, and Obsidian → Sync across devices should list the other device. Press **Sync now**. Notification history, the video library, practice-exam sets and Anki data are kept per computer.

**Discord test message fails.** The URL must look like `https://discord.com/api/webhooks/<id>/<token>`. "Webhook is not valid" means it was deleted in Discord; make a new one. If Discord is rate-limiting, the app waits and tries again later instead of retrying in a loop; the **Delivery log** in Settings shows each attempt.

**Port 4317 is busy.** Another copy of MCAT Ascend is running (for example the standalone `.exe` while the desktop app is open). Close one of them.

## 5. For developers

    npm start      # http://127.0.0.1:4317 (Node 22.13+, no npm install needed)
    npm test       # unit and integration tests
    npm run e2e    # browser tests against the real server (Playwright)
    node --no-warnings scripts/ext-e2e.mjs   # extension tests

Environment: `ASCEND_VAULT=/path/to/vault`, `ASCEND_DATA`, `ASCEND_HOME`. Desktop shell: `desktop/` (Tauri 2). Read `PROGRESS.md` (what works, what is not built, what is verified), `DECISIONS.md` and `ARCHITECTURE.md` before changing anything.

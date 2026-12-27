# Deployment guide — Mode B (Firebase Spark)

Mode B adds Firebase login, Firestore cross-device sync and an opt-in streak leaderboard. The optional Cloudflare Worker powers the weather cache and the private R2 mistake / notes library; CalDAV and Google Calendar Worker sync remain deferred Mode C features.

Mode A is the fallback: leave all six Firebase variables empty.

---

## 0. Prerequisites

- Node.js 20+
- pnpm (`corepack enable` once) or npm
- A GitHub account
- A Firebase project on **Spark** for the app + GitHub Actions iCal sync
- A service account JSON for the GitHub Actions iCal runner and the optional Cloudflare Worker (weather + R2 library); Blaze is **only** needed if you choose the optional Firebase Functions path
- Firebase Storage is still **not** used.

---

## 1. Run Mode A locally first

```bash
corepack enable
pnpm install
cp .env.example .env.local
pnpm dev
```

Leave every `VITE_FIREBASE_*` value empty. Confirm:

- sidebar says **Local only**
- dashboard shows **本機模式**
- **設定 → 主題** switches 跟隨系統 / Octavarium / Train of Thought and light/dark
- system DSE countdowns appear (estimated 2027 dates in the demo)
- adding a task, creating an event and exporting `.ics` work

This proves the static app is healthy before Firebase is involved.

---

## 2. Create the Firebase project

1. Firebase Console → **Create project**.
2. Confirm the plan is **Spark**. Do not add a billing account.
3. Add a **Web app** (`</>`), copy the six `firebaseConfig` values.
4. **Build → Authentication → Sign-in method** → enable **Google** and **Email/Password**.
   Do not enable anonymous, phone or other providers. Email sign-in is available from Settings; Google remains in the header.
5. **Build → Firestore Database → Create database**.
   - Location: **asia-east2 (Hong Kong)**.
   - This cannot be changed later. If the project already has a Firestore database in another region, create a new Firebase project rather than trying to move it.
   - Start in production mode.
6. No Firebase Storage step is required. Weekly-winner images are compressed to a Firestore-safe data URL and written to `winnerCardSubmissions`; the public card only receives approved data. This keeps the project on Spark without a paid Storage bucket.

### Google Calendar API / OAuth

The same Google Cloud project must have:

1. **Google Calendar API** enabled.
2. An OAuth consent screen configured; add yourself as a test user while the app is in testing.
3. Authorized JavaScript origins:
   - `http://localhost:5173`
   - `https://your-name.github.io`
4. The `https://www.googleapis.com/auth/calendar.events` scope is requested only by the **連接 Google Calendar** button. Normal Google login does not ask for Calendar.

The access token is stored in `sessionStorage` for about 55 minutes. There is no refresh token, webhook or background sync; the user presses **重新授權** / **立即同步**.

### Authorized domains

Authentication → Settings → Authorized domains:

- `localhost`
- `your-name.github.io` (origin only, no repository path)

Without this, Google sign-in may open a popup that immediately closes.

---

## 3. Fill `.env.local`

```dotenv
VITE_FIREBASE_API_KEY=...
VITE_FIREBASE_AUTH_DOMAIN=your-project.firebaseapp.com
VITE_FIREBASE_PROJECT_ID=your-project
VITE_FIREBASE_STORAGE_BUCKET=your-project.firebasestorage.app
VITE_FIREBASE_MESSAGING_SENDER_ID=...
VITE_FIREBASE_APP_ID=1:...:web:...
```

Restart `pnpm dev`. The sidebar should switch to **Cloud idle**, and the header should show **Google 登入**.

- All six empty → Mode A.
- A partially filled config is treated as Mode A (not a broken half-Mode-B).
- Never put a service-account JSON or Google client secret in a `VITE_*` value.
- **Never commit `.env.local`.** It is already in `.gitignore`; keep it local. GitHub Pages receives the same values through repository Actions Variables (section 6).

---

## 4. Publish Firestore rules

Open [../firestore.rules](../firestore.rules) and paste it into **Firestore Database → Rules → Publish**.

> The settings document now includes `clockOffsetMs` and `selectedSubjectIds`, the leaderboard includes `weeklySeconds`/`weekKey`, and new `timerState`, `timerSessions`, `leaderboardWinner`, `winnerCardSubmissions`, `userCalendarEvents`, `calendarSyncConfig` and `userPreferences` paths are validated. `calendarSyncConfig` is owner-only without a field-shape check so the growing auto-sync status fields cannot reject a valid browser write. If you deployed an earlier build, **republish these rules** before changing settings, saving a timer, syncing a calendar or switching theme; otherwise Firestore rejects the write with `permission-denied`. No Storage rules are required.

## 5. Enable GitHub Actions iCal auto-sync (Spark path)

The Spark-compatible scheduler lives in [../scripts/ical-sync](../scripts/ical-sync) and runs from [../.github/workflows/ical-sync.yml](../.github/workflows/ical-sync.yml). It uses Node.js 20 + `firebase-admin` + `ical.js`, so no Blaze Functions or Cloud Scheduler are required.

1. Google Cloud Console → **IAM & Admin → Service Accounts**.
2. Create `ical-sync-runner`, grant **Cloud Datastore User** (`roles/datastore.user`) on the Firebase project.
3. Create a JSON key for that service account.
4. GitHub repo → **Settings → Secrets and variables → Actions → New repository secret**:
   - Name: `FIREBASE_SERVICE_ACCOUNT`
   - Value: the complete JSON key.
5. Push the workflow, then run it once:
   - GitHub UI → **Actions → iCal auto-sync → Run workflow**, or:
   ```bash
   gh workflow run ical-sync.yml
   gh run list --workflow=ical-sync.yml
   gh run watch
   ```

The workflow schedule is `0 * * * *` (hourly, UTC). GitHub Actions cron may be delayed; it is not a real-time scheduler.

Notes:

- Each run handles at most 25 enabled users, sequentially with a 350 ms gap and a 15 s timeout per fetch, to avoid iCloud rate limiting.
- 403/timeout/invalid-ICS failures are logged per uid and written into `calendarSyncConfig`; the run continues with the next user.
- The runner only writes `userCalendarEvents` and `calendarSyncConfig`; it never writes back to Apple.
- Only public `https` URLs are accepted; localhost/private ranges are rejected to avoid SSRF.
- Public repositories use free Actions minutes. Private repositories consume minutes; scheduled workflows can be disabled after 60 days without repository activity.
- `FIREBASE_SERVICE_ACCOUNT` is encrypted by GitHub Secrets. Never commit the JSON key.

### Optional Blaze path (Firebase Functions)

The earlier [../functions](../functions) implementation remains as an optional alternative. Do **not** run both the GitHub Action and the Firebase scheduler for the same users. It requires Blaze; deploy only if you choose that path. Add `"functions": { "source": "functions" }` to `firebase.json` first (it is deliberately not wired for the Spark path).

```bash
cd functions
npm install
cd ..
firebase use --add
firebase deploy --only functions
```

Manual smoke checks after publishing:

1. Sign in with Google.
2. Add a task; it should appear under `users/{uid}/tasks`.
3. Complete it; create a check-in from the dashboard. A `users/{uid}/checkins/{date}` document should be created.
4. Open the leaderboard and opt in; `leaderboard/{uid}` should exist with `visible: true`, `writes` ≥ 1 and a `windowStart` timestamp.
5. Opt out; `visible` should become false and the row should disappear for other signed-in users.
6. Press **手動更新**; the board should re-read immediately. Leave it open for 60 seconds to see the automatic poll (no realtime listener is opened).
7. Open the calendar, create an exam with a time and a repeat rule; confirm it appears in month/week and under `users/{uid}/events`.
8. Open **設定 → DSE 選科**, untick one subject; confirm the dashboard countdown changes. In Firestore, `meta/settings` should contain `selectedSubjectIds` and `clockOffsetMs`.
9. Calibrate the clock by ±1 second; confirm the countdown updates immediately and the setting survives a reload.
10. Open **計時**, start a short countdown, pause/resume and mark it complete. Confirm `users/{uid}/timerSessions/{id}` contains the subject, paper, mode, timestamps, duration and notes.
11. Switch to **正計時**, run a few seconds and mark complete; confirm a second private session and the weekly/monthly charts update.
12. Export the CSV and confirm the downloaded file opens with Chinese headers intact.
13. Reload the page while a timer is running; confirm it restores from `timerState/current` without losing elapsed time.
14. From two test accounts, make one the weekly top (visible leaderboard), upload a winner image and quote. Confirm the image stays pending; use an admin account's **管理後台** to approve it, then confirm it renders and the poster downloads.
15. Email sign-in: create an account in Settings, verify it appears under Authentication → Users and that `users/{uid}` is created.
16. Google Calendar: press **連接 Google Calendar**, accept the Calendar scope, then **立即同步**. Confirm Google events appear under `userCalendarEvents` and on FullCalendar.
17. Create/edit/delete a website event with **同步到 Google Calendar** checked. Confirm the Google Calendar changes and the Firestore mirror. Delete an imported Google event and confirm it is removed from Google.
18. Apple iCal auto-sync: paste a public iCloud `.ics` URL (or `webcal://`) and press **儲存並啟用自動同步**. Confirm `calendarSyncConfig/{uid}` has `icalAutoUrl`, `icalAutoEnabled: true`, `icalLastStatus: "pending"`. Run **Actions → iCal auto-sync → Run workflow**, then confirm `icalLastStatus: "ok"` and events in `userCalendarEvents`.
19. Modify the source calendar (add/edit/delete an event), rerun the GitHub Action, and confirm the same add/update/delete in Firestore. Nothing is written back to Apple.
20. Test a pasted `BEGIN:VCALENDAR…END:VCALENDAR` source with **只匯入一次**; confirm it still works without enabling auto-sync.
21. Theme: switch 跟隨系統 / Octavarium / Train of Thought, toggle light/dark and background texture. Confirm every page and the module-2 timer/winner surfaces change, then reload and check `userPreferences/{uid}`.
22. Calendar colours: change all five category colours in Settings, confirm full-width calendar bars, Dashboard horizon tags and the countdown card use them, then switch skin and confirm the colours do not reset.
23. Weather card: deploy the Worker cron, confirm `weather/current` contains `stale: false`, `districts` (18), `forecast`, `warnings`, `quoteText` and `quoteSource`, then reload the dashboard. Change the district selector and confirm temperature/rainfall change; expand **9 日預報** and confirm forecast rows render. Temporarily block HKO or force a failed run and confirm the previous card remains with `天氣資料更新中`.

## 5b. Enable HKO weather cache (Cloudflare Worker preferred)

The dashboard weather card reads only `weather/current`; the browser never calls
HKO. The primary scheduler is the Cloudflare Worker cron in
[../worker/src/weather.ts](../worker/src/weather.ts), every 5 minutes. It fetches
`rhrread` + `flw` + `fnd` + `warnsum`.

1. Reuse the same service-account JSON and `roles/datastore.user` as the iCal
   runner; add it to the Worker:
   ```bash
   cd worker
   npx wrangler secret put FIREBASE_SERVICE_ACCOUNT
   ```
2. Set `FIREBASE_PROJECT_ID = "dsefinalcount"` in `worker/wrangler.toml`.
3. Publish the updated `firestore.rules` (signed-in read of `weather/{docId}`;
   browser writes denied).
4. Deploy and tail:
   ```bash
   npx wrangler deploy
   npx wrangler tail
   ```
5. Confirm `weather/current` contains `stale: false`, `districts` (18),
   `forecast.days`, `warnings`, `quoteText`, `quoteSource` and `fetchedAt`.

The Worker cron is the primary scheduler. After confirming `npx wrangler tail`
shows `[weather] ok`, [../.github/workflows/weather-sync.yml](../.github/workflows/weather-sync.yml)
is kept manual-only (`workflow_dispatch`) to avoid double refreshes.

On Blaze, the Cloud Function path remains available:

```bash
firebase deploy --only functions:syncWeather --config firebase.functions.json
```

Do not run the Worker cron, GitHub Actions schedule and Cloud Function scheduler
together. Full data model, district mapping and failure behaviour:
[WEATHER.md](WEATHER.md).

## 5c. Enable the private R2 mistake / notes library

The library needs the same Worker plus an R2 bucket and one extra secret. Files
are stored under `users/{uid}/library/`; metadata is in Firestore under
`users/{uid}/library/{recordId}`.

1. Create the bucket:
   ```bash
   cd worker
   npx wrangler r2 bucket create dsefinalcount-library
   ```
   Change `bucket_name` in `worker/wrangler.toml` if you use another name.
2. Publish `firestore.rules` (owner read only; Worker writes).
3. Set the signing secret and deploy:
   ```bash
   npx wrangler secret put LIBRARY_URL_SECRET
   npx wrangler deploy
   ```
   `LIBRARY_URL_SECRET` is optional when `STATE_SECRET` is already set, but a
   dedicated secret is recommended. Preview/upload URLs expire after 1 hour.
4. Add `VITE_LIBRARY_WORKER_URL` as a GitHub Actions **Variable** (the public
   Worker origin, no trailing slash), rebuild and deploy the front-end.
5. Add the front-end origin to `APP_ORIGIN` in `worker/wrangler.toml`, so the
   browser CORS preflight for `PUT`/`DELETE` succeeds.
6. Keep the bucket private: do not enable `r2.dev` or a public custom domain.
   Add a Cloudflare **Billing → Budgets & alerts** budget alert as a second
   reminder.
7. In the app, open **錯題／筆記庫** and confirm: usage shows, an image uploads
   with a smaller WebP size, a PDF previews in the page, search/filter/sort
   work, a preview/download URL expires after one hour, and delete removes both
   the R2 object and the Firestore record.

The Worker refuses **new uploads** at 9 GiB (90% of the 10 GiB free tier) after
checking in the browser, at presign and again at `PUT`. Old files remain
previewable/downloadable/deletable. Full details and error codes:
[LIBRARY.md](LIBRARY.md).

### Indexes

Current queries use automatic single-field indexes:

- tasks: `updatedAt` (order)
- events: `start` (order)
- check-ins: `date >=`
- reflections: `date` (order)
- timerSessions: `startedAt` (order)
- leaderboard: `visible == true` (read every 60 seconds while the page is visible)

No composite index is required. If the console prompts for one, accept it and wait for the build.

### Optional: admin account

Only an admin can replace the official DSE timetable. Create the admin marker manually:

1. Sign in once.
2. Firebase Console → Authentication → Users → copy your UID.
3. Firestore → **Start collection** `admins` → document ID = your UID → field `active` (boolean) = `true`.
4. Reload the app. **設定 → Admin / HKEAA** appears.

Do not add a client-side route that creates `admins/{uid}`; the rules deny all admin-marker writes.

---

## 5. Seed / update the official timetable

The app ships with a local transcription of the 2025 HKEAA finalised written timetable. It is used immediately in Mode A and as a fallback in Mode B.

For an admin:

1. **設定 → Admin / HKEAA**.
2. **寫入 2025 HKEAA 基底** writes `systemExams/2025` with `timezone: 'Asia/Hong_Kong'` and the recurso reference URL.
3. **載入目前時間表** loads the active year into the JSON editor; edit the UTC+8 dates/times, then **上傳 JSON**. The app validates ISO dates, `HH:MM`, end-after-start, duplicate IDs/slots, subject categories and the 500-event cap before writing.
4. For another year, choose the target year and load/paste that year's JSON. The admin preview shows every date/time before upload.
5. Normal users can only hide system events; they cannot edit or delete them. Only an `admins/{uid}` account can write `systemExams`.

The app labels non-2025 years as estimates. Estimate logic shifts the 2025 month/day by the year difference; it does not model HKEAA's weekday decisions. Always check [HKEAA](https://www.hkeaa.edu.hk/en/hkdse/event_timetable/) and the [recurso countdown reference](https://recurso.com.hk/tools/countdown/) for the current time baseline.

---

## 6. Deploy GitHub Pages

1. Push to GitHub.
2. **Settings → Pages → Source: GitHub Actions**.
3. Add repository **Variables**:

| Variable | Value |
| --- | --- |
| `VITE_FIREBASE_API_KEY` | from Firebase |
| `VITE_FIREBASE_AUTH_DOMAIN` | `your-project.firebaseapp.com` |
| `VITE_FIREBASE_PROJECT_ID` | your project ID |
| `VITE_FIREBASE_STORAGE_BUCKET` | your bucket |
| `VITE_FIREBASE_MESSAGING_SENDER_ID` | from Firebase |
| `VITE_FIREBASE_APP_ID` | from Firebase |
| `VITE_LIBRARY_WORKER_URL` | public Worker origin, e.g. `https://king.you.workers.dev` (no trailing slash) |
| `VITE_BASE_PATH` | `/<repo>/` for a project site, `/` for a user site |

4. Run **Actions → Deploy to GitHub Pages**.
5. Open the Pages URL, sign in, and repeat the smoke checks.

If assets 404, `VITE_BASE_PATH` is wrong. If login fails, add the Pages origin to Firebase authorized domains.

---

## 7. Local → cloud import

After first sign-in:

1. The app merges local-only data into the current view.
2. A banner/card tells you if local-only records exist.
3. **設定 → 跨裝置同步 → 上傳本機資料** writes local tasks, events, reflections, settings and check-ins to Firestore.
4. Check-ins are imported only when a matching completed task exists. The rest are skipped and reported.
5. Re-importing is safe for tasks/events/reflections/settings because IDs are stable; check-ins are create-only and duplicate dates are ignored.

Mistake-photo images are never uploaded. Only an explicit weekly-winner-card image is compressed into a Firestore data URL and submitted for admin review. Export a JSON backup before clearing browser storage.

---

## 8. Quota model (Spark)

Free tier, per day (check current Firebase terms):

- 50,000 Firestore reads
- 20,000 writes
- 1 GiB stored
- No automatic billing on Spark

This project intentionally avoids:

- No Firebase Storage (winner images are compressed Firestore data URLs)
- No general-purpose backend; only the scheduled iCal reconciliation function
- realtime listeners of any kind (the leaderboard is polled every 60 seconds)
- background workers/cron except the 60-minute iCal scheduler
- public leaderboard reads beyond the visible opt-in documents

The **今日用量估算** panel is a local estimate, not an official bill. Reduce usage by:

- keeping the leaderboard closed when not needed
- not repeatedly reloading the app
- keeping the user group small
- using Mode A for users who do not need sync

If Spark hits its daily quota, it stops serving for the day; it does not charge you.

---

## 9. Mode A fallback test

1. Clear all six `VITE_FIREBASE_*` values in `.env.local`.
2. Restart `pnpm dev`.
3. Sidebar must say **Local only**.
4. No Google button; no Firestore network request; all local features work.
5. Re-fill the values and restart to return to Mode B.

---

## 10. Troubleshooting

### Mode B does not activate

All six values must be non-empty, and the dev server must be restarted after editing `.env.local`. Vite does not hot-reload environment values.

### Google popup closes

Add the exact origin to Firebase Authentication → Authorized domains.

### `Missing or insufficient permissions`

Publish the current [../firestore.rules](../firestore.rules). Check that the signed-in UID owns the document path.

### Check-in says completed date does not match

A check-in requires a task with `completedDate === date`. Toggle the task complete again after deploying this version, or re-import after normalizing completed dates. Older local tasks with only `completedAt` are normalized during import by the app.

### Leaderboard empty

- The default is opt-in off.
- Open the leaderboard and switch **顯示在排行榜** on.
- The board updates on a 60-second poll; press **手動更新** to check immediately.
- If the user changed display name or opt-in, wait for the profile sync to finish; then reload once.

### Leaderboard update says it is too frequent

The security rules meter public metric writes at 20 per rolling hour. Visibility-only changes (opting out) are exempt. Wait for the window, or keep using the local board; no data is lost.

### Upgrading from a build without the write budget

`leaderboard/{uid}` now requires `writes` and `windowStart`. If an older build already created board documents, delete those documents in Firestore Console; the app recreates them on the next check-in or profile sync.

### Admin section missing

Create `admins/{uid}` with `active: true` manually, then reload. Admin markers cannot be self-created by rules.

### GitHub Pages blank

Set `VITE_BASE_PATH=/<repo>/` and redeploy.

### Images fail

Close to the localStorage cap. Export a JSON backup and delete old images. Mistake photos are intentionally local-only; the weekly-winner image is a compressed Firestore data URL, not Storage.

### Weather card says 天氣資料更新中

- Check the Cloudflare Worker `npx wrangler tail` for `[weather] ok` or
  `[weather] failed`; the GitHub Actions fallback is **Actions → Weather cache
  sync → Run workflow** (manual fallback; the Worker cron is primary).
- Confirm `firestore.rules` is published; signed-in clients need read access to
  `weather/current`.
- If `lastError` is present but `fetchedAt` still exists, the backend retained
  the previous card intentionally; check the Worker log for the HKO HTTP error.
- If `condition` looks wrong, check `conditionCode`; HKO `rhrread` supplies an
  icon code, and the backend maps it to the official HKO icon caption.
- GitHub cron can be delayed; use the manual run when testing.

### Firestore location is wrong

Firestore locations are immutable. Create a new Firebase project in `asia-east2` and update the six env values; do not attempt an in-place migration.

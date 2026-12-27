# DSE Candidate — Personal Learning Dashboard

A quiet DSE study dashboard with two modes:

| Mode | What it needs | What works |
| --- | --- | --- |
| **A · Local-only** | Nothing | Calendar, countdowns, tasks, rollover, ICS, local image archive, streak/heatmap, analytics, reflection |
| **B · Firebase Spark** | Six `VITE_FIREBASE_*` values | Everything in A, plus Google login, cross-device Firestore sync, one-click local import, opt-in streak leaderboard, admin-managed official DSE timetable |

The visual system now offers **Octavarium** (sky / grass / silver, default) and **Train of Thought** (stone / mist / tunnel, recommended dark), plus a **follow-system** mode. Every page and component reads global CSS variables; light/dark and the background-texture toggle are stored in `userPreferences` for signed-in users.

![Dashboard](docs/screenshots/dashboard.png)

## What is included

- **FullCalendar** month / week / day / list views.
- **Two-way exam calendar** — click a date to create an exam/task, or click an existing event/task to edit it; changes appear on the calendar immediately. Exams support subject, date/time (HH:MM), notes and optional recurrence.
- **Google Calendar two-way sync** — connect with an explicit Calendar OAuth consent, pull Google events into `userCalendarEvents`, and push website create/edit/delete back to Google. Sync is **manual only**, with a 60-second cooldown, to avoid API quota surprises. The access token is kept in sessionStorage; reconnect after it expires.
- **Apple iCal auto-sync (Spark-friendly)** — manage one or more public iCloud/iCal URLs in Settings. A GitHub Actions hourly workflow fetches every active feed without browser CORS, parses VEVENTs, and reconciles `userCalendarEvents` (add/update/delete) per feed. It is one-way Apple → website only; removing a feed removes its mirrored events on the next sync. The input still accepts a pasted `BEGIN:VCALENDAR…` source for a one-off import.
- **HKO weather card** — a quiet Hong Kong Observatory card on the dashboard that separates **現在** from **預報**. A Cloudflare Worker cron fetches `rhrread` + `flw` + `fnd` + `warnsum` every 5 minutes, caches current readings, 18-district temperatures/rainfall, forecast, warnings and a quote in Firestore `weather/current`, and the browser only listens to that cache. A failed HKO request keeps the previous card and marks it `天氣資料更新中`. Cloud Functions and a manual GitHub Actions fallback use the same core. See [docs/WEATHER.md](docs/WEATHER.md).
- **iPad-style calendar + category colours** — full-width coloured event bars with automatic stacking, red Today badge, red exam/deadline edges, and user-owned DSE / Mock / 校內SBA / 溫書 / 自訂 colours. The palette is stored in `userPreferences` and is independent of the active skin.
- **Global theme skins** — follow-system / Octavarium / Train of Thought, with light/dark appearance and a background-texture toggle. Preferences live in `userPreferences` and sync across devices; guests use localStorage. Themes are CSS variables only, so all existing pages, popups and module-2 timer/winner surfaces inherit them.
- **Dashboard horizon tags** — the Next on the horizon list and countdown card show the same category colours; the card has a quick Octavarium/Train switch while preserving countdown, subject, check-in and progress logic.
- **High-precision countdown** — the dashboard shows the nearest selected exam as **X days HH:MM:SS**, refreshed every second against an explicitly Hong Kong (UTC+8) timestamp. A settings panel compares the device clock with time.is / HKEAA and stores a bounded ±5-minute correction.
- **DSE subject focus** — opt in to the subjects you actually sit (core subjects and individual electives); the hero countdown filters to those subjects only, with a horizontally scrollable switcher when several exams are close. Selection syncs to Firestore in Mode B and localStorage in Mode A.
- **Per-paper focus timer + study statistics** — a full-screen focus stage with subject/paper title, a huge HH:MM:SS clock, start/remaining/end progress bar and bottom controls; countdown mock exams with 15/5-minute colour warnings and an end-of-time bell, or use a stopwatch for study sessions. Official paper durations come from a built-in JSON library (custom durations supported). Active state is mirrored to Firestore with server timestamps and restored after refresh/backgrounding; Wake Lock and native fullscreen are used where supported. Completed sessions sync to a private `timerSessions` collection and feed weekly / monthly subject-share and trend charts plus CSV export.
- **Weekly encouragement card** — the opt-in weekly study-time leader can add a quote and image to a card shown above the weekly board; new week leaders leave previous cards in the history wall. Images start as **pending**, are only rendered after an admin approves them, and can be exported as a shareable PNG poster. Quotes are length-limited and filtered locally for sensitive words.
- **Google + Email login** — Google sign-in remains the default; Firebase Email/Password sign-in and account creation are available from Settings. Both providers use the same per-uid Firestore isolation.
- **Layered DSE countdowns** — first paper, every subject's next paper, Mock, school exam and SBA.
- **2025 HKEAA timetable base** — finalised written timetable transcribed from the [HKEAA circular](https://www.hkeaa.edu.hk/DocLibrary/Circulars/HKDSE/HKDSE_Finalised_Examination_Timetable_for_2025_Examination.pdf); users can hide system events but cannot edit or delete them. The default DSE year is the next exam year that has not passed (e.g. October 2026 defaults to 2027); later years shift the 2025 dates and are labelled **預估日期，一切以 HKEAA 正式公告為準**.
- **Tasks** — subject label, due date, completion, notes, and idempotent next-day rollover.
- **Days-Matter style custom countdowns** — any user event appears on the dashboard, countdown cards and calendar.
- **ICS** — RFC5545 import/export; VEVENT, VTODO, RRULE, VALARM; official DSE events are included in export.
- **Mistake / notes library (private R2)** — batch upload images and PDFs, with frontend WebP compression that keeps handwriting legible and original PDFs untouched. Metadata lives in Firestore (`users/{uid}/library`); bytes live in Cloudflare R2 under `users/{uid}/library/`, protected by Firebase-authenticated Worker calls and short-lived signed URLs. PDFs automatically get a small cached first-page cover (PDF.js, generated once at upload and stored in R2), with manual cover replacement and a PDF-badge fallback; covers count toward the same 9 GiB quota. Search by subject/type/text, sort by date, preview and download in-page, and see live R2 bucket usage. Mobile/iPad previews use a padded floating-sheet modal with pinch-to-zoom, cached signed URLs, safe-area-aware topbar/sidebar, and the cached cover while the PDF loads. PDFs preview through `@anaralabs/lector-engine` (tile-based PDFium WASM rendering, HTTP Range loading, fit-page, devicePixelRatio-sharp text, touch pinch/pan), with an iframe fallback; manual covers take priority over automatic covers. Custom subjects now sync through `users/{uid}/meta/subjects` so mobile and desktop use the same list; the library subject dropdown groups custom electives under 選修科. Old local-only gallery images remain in the backup data but the gallery page is replaced by this module.
- **Gold streak heatmap** — 365 days, personal only, no public study-detail ranking.
- **Analytics** — per-subject completion, 8-week trend, task-based exam readiness.
- **Daily reflection** — debounced autosave, synced in Mode B.
- **Opt-in leaderboard** — only display name, current streak and total days; default hidden; polled every 60 seconds while the page is visible, with a manual refresh button and no persistent realtime listener.
- **Admin timetable updates** — `admins/{uid}` accounts can replace `systemExams/{year}` with validated UTC+8 events (manual JSON editor + current-timetable preview); normal users can only read and locally hide entries.
- **Admin moderation page** — `admins/{uid}` (or the bootstrap owner email `jackyyouyou0704@gmail.com`) gets a 管理後台 page to preview pending weekly-winner images, approve/reject them, and delete a card. Pending images are never rendered on the public card.

## Quick start

```bash
# pnpm is the preferred package manager
corepack enable            # only needed once
pnpm install
cp .env.example .env.local # leave Firebase values empty for Mode A
pnpm dev
```

If pnpm is unavailable, `npm install && npm run dev` works too.

Open <http://localhost:5173>. Use **設定 → 載入示範資料** for a relative-date preview.

```bash
pnpm typecheck
pnpm build
pnpm preview
```

## Mode A / Mode B switch

The switch is purely environmental:

- **All six Firebase values empty** → Mode A. Firebase is not initialized, no Firestore request is made, the UI says `本機模式`, and all data stays in localStorage.
- **All six values filled** → Mode B. The app initializes Firebase, shows Google login, and hydrates Firestore after sign-in.
- A partially filled Firebase config is treated as Mode A rather than half-initialising a broken app.

```dotenv
VITE_FIREBASE_API_KEY=
VITE_FIREBASE_AUTH_DOMAIN=
VITE_FIREBASE_PROJECT_ID=
VITE_FIREBASE_STORAGE_BUCKET=
VITE_FIREBASE_MESSAGING_SENDER_ID=
VITE_FIREBASE_APP_ID=
```

Firestore location must be **asia-east2 (Hong Kong)**. Choose it when creating the database; a Firestore location cannot be changed later without recreating the database.

Never put a service-account JSON, Apple app password, OAuth client secret or any other secret in a `VITE_*` variable. The front-end never needs them; Worker secrets (including `FIREBASE_SERVICE_ACCOUNT` and `LIBRARY_URL_SECRET`) belong in `wrangler secret put`.

After updating from an earlier build, republish [firestore.rules](firestore.rules): settings now includes `clockOffsetMs` / `selectedSubjectIds`, `leaderboard` includes weekly fields, and new `timerState` / `timerSessions` / `leaderboardWinner` / `winnerCardSubmissions` / `userCalendarEvents` / `calendarSyncConfig` / `userPreferences` / `meta/subjects` / `library` rules are required. No Firebase Storage is needed.

### Google Calendar OAuth

Google login alone is not enough for Calendar. In Google Cloud Console, for the same project:

1. Enable **Google Calendar API**.
2. Configure the **OAuth consent screen** (External is fine for testing; add test users).
3. Add `http://localhost:5173` and `https://your-name.github.io` to **Authorized JavaScript origins**.
4. The app requests `https://www.googleapis.com/auth/calendar.events` only when you press **連接 Google Calendar**; normal Google login stays request-minimal.

The Calendar access token lives in `sessionStorage` for about 55 minutes. There is no refresh token or background sync: press **重新授權** when it expires, then **立即同步**.

### iCloud iCal auto-sync deployment

The Spark-friendly scheduler is a **GitHub Actions hourly workflow** in [.github/workflows/ical-sync.yml](.github/workflows/ical-sync.yml), using [scripts/ical-sync](scripts/ical-sync). No Blaze, Cloud Functions or Cloud Scheduler are required.

1. Create a service account with **Cloud Datastore User** (`roles/datastore.user`).
2. Add its JSON key as the GitHub Actions secret `FIREBASE_SERVICE_ACCOUNT`.
3. Push, then run **Actions → iCal auto-sync → Run workflow** (or `gh workflow run ical-sync.yml`).

The workflow runs hourly (`0 * * * *`), handles up to 25 enabled users sequentially, and logs per-user HTTP/parse failures without aborting the run. The optional [functions/](functions/) Blaze path remains available; do not run both schedulers.

### HKO weather cache deployment

The card uses **one global cache document**, not per-user API calls. The primary scheduler is the **Cloudflare Worker cron** in [worker/src/weather.ts](worker/src/weather.ts) every 5 minutes. It fetches `rhrread` (current + 18-district readings), `flw` (short forecast), `fnd` (9-day) and `warnsum` (warnings). The GitHub Actions weather workflow is manual-only fallback after the Worker cron is verified. The optional Blaze path is `syncWeather` in [functions/weather.js](functions/weather.js).

1. Publish the updated `firestore.rules` (signed-in read of `weather/{docId}`; writes denied).
2. Deploy the Worker with `FIREBASE_SERVICE_ACCOUNT` and `FIREBASE_PROJECT_ID` set.
3. Confirm `weather/current` has `stale: false`, `districts`, `forecast`, `warnings` and `quoteText`.

```bash
cd worker
npx wrangler secret put FIREBASE_SERVICE_ACCOUNT
npx wrangler deploy
```

Or add `CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID` repository secrets and run **Actions → Deploy weather Worker**. Once the Worker is verified, remove the schedule from `weather-sync.yml` (keep manual dispatch) to avoid double refreshes.

The browser never calls HKO. If the backend fails, the old document is kept and the card shows `天氣資料更新中`. Full details: [docs/WEATHER.md](docs/WEATHER.md).

### Private R2 mistake / notes library deployment

The library uses Firebase Auth for identity, Firestore for metadata, and Cloudflare R2 for file bytes. No Firebase Storage is involved.

1. Create the R2 bucket and update `worker/wrangler.toml` if you use another name:
   ```bash
   cd worker
   npx wrangler r2 bucket create dsefinalcount-library
   ```
2. Publish the updated `firestore.rules` — `users/{uid}/library/{recordId}` is read-only to its owner; all writes are Worker/Admin-SDK only.
3. Set Worker secrets and deploy:
   ```bash
   npx wrangler secret put LIBRARY_URL_SECRET
   npx wrangler secret put FIREBASE_SERVICE_ACCOUNT
   npx wrangler deploy
   ```
   `LIBRARY_URL_SECRET` signs the 1-hour preview/upload URLs. If it is omitted, the Worker falls back to `STATE_SECRET`.
4. Add the public Worker origin as the GitHub Pages variable `VITE_LIBRARY_WORKER_URL` (no trailing slash), rebuild the frontend, and add that origin to `APP_ORIGIN` in `wrangler.toml`.
5. Do **not** enable R2 public `r2.dev` access or a public custom domain for this bucket. All reads go through Worker-signed URLs.
6. In Cloudflare **Billing → Budgets & alerts**, add a budget alert as a second reminder. The application enforces its own 9 GiB upload stop threshold and does not rely on Cloudflare billing interception.

Usage details, API, error codes and the two-layer quota check are documented in [docs/LIBRARY.md](docs/LIBRARY.md).

### Authentication

Enable both providers in **Authentication → Sign-in method**:

- **Google** (existing)
- **Email/Password** (new)

The Settings identity card exposes Email sign-in/account creation and keeps the Google button. No other providers are required.

### Weekly winner card / no Storage

Weekly totals use the existing opt-in visibility setting: only users who have opted in to the leaderboard are counted. The weekly leader can edit their own card; only an admin can approve/reject an uploaded image.

To stay on the Spark free plan, **no Firebase Storage is used**. The image is compressed to a ≤700,000-character WebP data URL:

1. the pending image is written to the private `winnerCardSubmissions/{weekKey}__{uid}` document (owner + admin only);
2. the public `leaderboardWinner` card keeps `imageData` empty while `imageStatus` is pending/rejected;
3. an admin approval copies the data into the public card with `imageStatus: approved`.


## GitHub Pages deployment

The workflow at [.github/workflows/deploy.yml](.github/workflows/deploy.yml) runs typecheck + build and publishes `dist` with GitHub Pages.

1. Push the repository to GitHub (`.env.local` is ignored and must never be committed).
2. **Settings → Pages → Source: GitHub Actions**.
3. **Settings → Secrets and variables → Actions → Variables** — add all six `VITE_FIREBASE_*` values. Add `VITE_BASE_PATH=/<repo>/` for a project site (omit it, or use `/`, for a user site).
4. Run **Actions → Deploy to GitHub Pages** (or push to `main`).
5. Add `your-name.github.io` (origin only, no repository path) to **Firebase Console → Authentication → Settings → Authorized domains**.

The six `VITE_FIREBASE_*` values are Firebase web identifiers, not secrets; the authorization boundary is `firestore.rules`. Never add a service account or OAuth client secret to Actions Variables.

## One-click local import

On first sign-in, local tasks, events, reflections, timer sessions, settings and verifiable check-ins are **not** silently overwritten. The app merges local-only records into the view and offers **設定 → 跨裝置同步 → 上傳本機資料**.

- Tasks/events/reflections/settings use stable local IDs, so re-import is idempotent.
- A local check-in is imported only if the local data contains a completed task with a matching `completedDate`; otherwise it is counted as skipped.
- Historical local check-ins without a corresponding task are not back-filled, because check-ins must reference a completed task under the security rules.

## Firestore shape

```text
users/{uid}
  displayName, leaderboardOptIn, photoURL, email, createdAt, updatedAt

users/{uid}/tasks/{taskId}
  title, subjectId, dueDate, completed, completedAt, completedDate,
  notes, kind, createdAt, updatedAt, rolledFrom, rolloverCount, source

users/{uid}/events/{eventId}
  uid, title, start, end, allDay, type, subjectId, paper, description,
  rrule, source, externalId, etag, updatedAt, deleted

users/{uid}/checkins/{YYYY-MM-DD}
  date, completedTaskCount, taskId, createdAt, source   (create-only)

users/{uid}/meta/stats
  currentStreak, longestStreak, totalDays, lastCheckinDate, updatedAt

users/{uid}/meta/settings
  dseYear, dseStartDate, dseEndDate, studyStartDate,
  hiddenSystemExamIds, semesterMode, timezone,
  clockOffsetMs, selectedSubjectIds, updatedAt

users/{uid}/reflections/{YYYY-MM-DD}
  date, text, updatedAt

users/{uid}/timerSessions/{sessionId}
  date, subjectId, subjectName, paper, mode, startedAt, endedAt,
  durationSeconds, plannedSeconds, notes, completed, updatedAt

users/{uid}/timerState/current
  mode, subjectId, subjectName, paper, notes, plannedSeconds,
  referenceSeconds, startedAt(server), runningSince(server|null),
  accumulatedMs, status, updatedAt(server)   (active timer recovery)

users/{uid}/meta/subjects
  subjects: [{ id, name, category, custom: true }], updatedAt
  (shared custom-subject list; built-in subjects remain in code)

users/{uid}/library/{recordId}
  userId, subjectId, subjectName, uploadDate, title, tags[], notes,
  r2Key, fileType(image|pdf), fileName, contentType, sizeBytes,
  width?, height?, thumbnailKey?, thumbnailContentType?,
  thumbnailSizeBytes?, thumbnailUpdatedAt?, thumbnailSource?,
  createdAt, updatedAt   (owner read only; Worker writes)

leaderboard/{uid}
  uid, displayName, currentStreak, totalDays, weeklySeconds, weekKey,
  visible, writes, windowStart, updatedAt
  (writes/windowStart = one-hour rate budget)

leaderboardWinner/{weekKey}__{uid}
  weekKey, uid, displayName, durationSeconds, quote,
  imageData (approved only), imageStatus(none|pending|approved|rejected),
  settlementDate, archived, updatedAt

winnerCardSubmissions/{weekKey}__{uid}
  weekKey, uid, imageData (pending/rejected), updatedAt   (owner + admin only)

userCalendarEvents/{uid}__{eventId}
  uid, title, start, end, allDay, type, subjectId, paper,
  description, location, rrule, source(google|ics|local),
  externalId, etag, updatedAt, deleted   (per-user)

calendarSyncConfig/{uid}
  googleConnected, googleCalendarId, lastSyncAt, lastError,
  icalUrls[], icalProxyUrl,
  icalAutoUrl, icalAutoEnabled, icalLastSyncAt, icalLastStatus,
  icalLastError, icalLastEventCount, icalLastHttpStatus, updatedAt

userPreferences/{uid}
  themeMode(system|octavarium|train), theme(light|dark),
  texture, categoryColors{dse,mock,schoolSba,study,custom}, updatedAt

systemExams/{year}
  year, source, label, events[],
  timezone: 'Asia/Hong_Kong', referenceUrl, updatedAt   (admin write only)

admins/{uid}
  active: true                               (created manually in console)
```

## Leaderboard and anti-abuse

- Default **opt-in false**; only name + currentStreak + totalDays are public.
- The board is **polled every 60 seconds** only while the leaderboard page is visible, and pauses on `visibilitychange`; a **手動更新** button triggers an immediate one-shot read. There is no `onSnapshot` listener.
- The query is capped at 100 visible documents per poll.
- One check-in document per date; client update/delete of check-ins is denied.
- A check-in must reference a task owned by the same user with `completedDate == date`. Firestore rules use `get()` on that exact task.
- Public metric writes are rate-limited by rules: 20 metered writes per rolling hour (the leaderboard document carries `writes`/`windowStart`; every metered update must increment by exactly one, and an expired window can only reset to one). Visibility changes are exempt so opting out is always instant.
- Leaderboard writes are limited to the user's own document; other users' documents are unreadable if hidden and never writable.
- `admins/{uid}` existence is required to write `systemExams`; normal users can only read and locally hide entries.

This is a social nudge, not an exam-integrity system. A determined user can still mark their own task complete before checking in. See [docs/SECURITY.md](docs/SECURITY.md).

## Project layout

```text
tailwind.config.ts     Single source of truth for light/dark colour tokens
src/components/        Views, calendar, timer, editors, heatmap, leaderboard
src/contexts/          Local-first state + Mode B hydration
src/data/dse2025.ts    2025 HKEAA written timetable + year-shift logic
src/lib/
  cloud.ts             Firestore reads/writes, import, system/admin data
  cloudModeB.ts        Firestore-only check-in transaction + leaderboard sync
  firebase.ts          Optional Firebase init; all-six-empty => Mode A
  systemExams.ts       Official/estimated timetable -> calendar events
  timer.ts             Official paper durations + timer formatting
  bell.ts              Web Audio end-of-countdown bell
  ics.ts               RFC5545 import/export
  images.ts            Legacy local WebP gallery helpers (no daily limit)
  subjects.ts          Shared custom-subject merge/group helpers
  library.ts           R2 library client, PDF cover rendering, signed-URL API
  storage.ts           Schema normalization, backup/restore
  theme.ts             light/dark preference, no layout changes
  usage.ts             Rough front-end quota estimate
src/styles/            Tailwind theme variables + hand-authored layout CSS
firestore.rules        Paste directly into Firebase Console
firestore.indexes.json
functions/             Optional Blaze Functions iCal/weather sync + weather core
scripts/ical-sync/     Spark-compatible GitHub Actions iCal runner
scripts/weather-sync/  Manual GitHub Actions HKO weather fallback
docs/                  Deployment, security, architecture
worker/                Cloudflare Worker: HKO cron, CalDAV bridge + private R2 library
```

## Verification performed

```bash
pnpm typecheck
pnpm build
```

Build/typecheck verified on this branch; earlier browser smoke tests covered:

- Mode A with all Firebase variables empty (no crash, local mode label, no Firestore calls).
- Mode B startup with dummy config (login screen, no crash; real auth needs a real project).
- Theme switching and dark-mode toggle.
- System DSE event preview, hide-to-local.
- Task and event creation.
- Image compression before R2 upload, PDF first-page cover caching, and shared custom-subject sync.
- ICS import/export including RRULE, VTODO and VALARM.
- Responsive desktop/mobile layout.

Worker library routes were smoke-tested locally with Wrangler and a temporary R2 binding: CORS preflight for `PUT`, unauthenticated `401`, signed read-token ownership (`403` for another uid's key), full file streaming, `HEAD` metadata, and HTTP Range `206` all behaved as expected. The live R2 quota threshold and Firestore metadata write still require your Cloudflare/Firebase credentials.

PDF first-page extraction was exercised in headless Chrome against a real PDF (453×640 WebP, 35 KB), and the shared subject grouping helper was checked with physical/chemical electives. The optimized Worker file route was checked for full GET, HEAD, open/closed/suffix ranges, clamped ranges, 416 over-range and 404 missing objects, plus cross-origin Range fetches after adding the file-response CORS headers. The Lector PDFium engine was exercised against a real PDF through the Worker: cross-origin Range loading, first paint in 84–105ms on warmed local assets, fit-page, 512px tiled rendering, and two-finger pinch from 0.561× to 1.403× at 390×844 DPR2. The modal was checked with a 47px top safe area and 34px bottom safe area; the iPhone topbar moved its menu toggle below 47px and the modal kept 20px side margins with a 350px floating sheet. Live Firebase auth, Firestore metadata writes and Cloudflare secrets still need the real deployment.

Real Google login, Firestore writes and leaderboard updates require your Firebase project and cannot be fully exercised without your credentials.

## Important limitations

- **Google Calendar is manual two-way sync, not a webhook/background daemon.** Press **立即同步** (60-second cooldown); the OAuth access token lasts about 55 minutes and must be reauthorized. CalDAV remains deferred; the Cloudflare Worker is used for the weather cache and the private R2 library.
- **iCal import is one-way and subject to browser CORS.** A public `.ics` URL must allow browser fetches; the website never writes to Apple Calendar. Import/export snapshots are not continuous subscriptions.
- **The mistake / notes library needs Firebase Auth plus the Cloudflare Worker.** Files are private to `users/{uid}/library/` in R2; old localStorage gallery records are not auto-migrated and remain only in the backup JSON. The optional weekly-winner card image is compressed into a Firestore data URL (≤700k characters) and is not public until an admin approves it.
- **The DSE database is a study aid.** 2025 is the transcribed official base; later years are estimates and must be checked against HKEAA. The app does not claim official status for shifted dates.
- **Rules cannot compute a streak.** The client computes and writes its own public streak; rules constrain ownership, field shape, one check-in per day and a 20-per-hour public metric write budget, not mathematical correctness.
- **Admin access** is the `admins/{uid}` marker, or the bootstrap owner email `jackyyouyou0704@gmail.com` in the current rules; never create the marker from the public client.

## Docs

- [Deployment: Firebase Spark, GitHub Actions iCal sync, GitHub Pages](docs/DEPLOYMENT.md)
- [Weather cache: HKO now/forecast, 18 districts, Worker cron, fallback](docs/WEATHER.md)
- [Mistake / notes library: R2, signed URLs, 9 GiB upload stop](docs/LIBRARY.md)
- [Architecture: Mode A/B, sync flow, data model](docs/ARCHITECTURE.md)
- [Security: rules, privacy, anti-abuse, quota](docs/SECURITY.md)
- [Deferred Mode C: CalDAV / Google Calendar notes](docs/CALDAV.md)

## License

MIT. See [LICENSE](LICENSE).

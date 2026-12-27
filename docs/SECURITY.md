# Security, privacy and Spark quota

## 1. Boundary

| Component | Trust | Capabilities |
| --- | --- | --- |
| Static front-end | untrusted | Own profile, tasks, events, reflections, settings, check-ins, leaderboard doc |
| Firestore rules | enforcement | Ownership, field shape, one check-in per date, task-reference proof, admin-only system data |
| Firebase Auth | identity | Google OAuth + Email/Password |
| Service account | Worker only | Firestore Admin REST; never add it to the front-end |
| Cloudflare Worker | trusted server | Firebase ID token verification, R2 binding, library signed URLs, weather cache |

## 2. Rules summary

Source of truth: [../firestore.rules](../firestore.rules).

| Path | Read | Write |
| --- | --- | --- |
| `users/{uid}` | own | own, whitelisted profile fields |
| `users/{uid}/tasks/{id}` | own | own, validated shape; `updatedAt == request.time` |
| `users/{uid}/events/{id}` | own | own, validated shape; `updatedAt == request.time` |
| `users/{uid}/checkins/{date}` | own | **create only**; must reference own task with `completedDate == date` |
| `users/{uid}/meta/stats` | own | own, validated stats shape |
| `users/{uid}/meta/settings` | own | own, validated settings shape incl. `clockOffsetMs` and `selectedSubjectIds` |
| `users/{uid}/reflections/{date}` | own | own, ≤5,000 chars |
| `users/{uid}/timerSessions/{id}` | own | own, validated timer shape; delete allowed |
| `users/{uid}/timerState/current` | own | own, validated active-timer shape; delete allowed |
| `leaderboard/{uid}` | signed-in and (own or `visible == true`) | own only, validated shape, 20 metered writes/hour |
| `leaderboardWinner/{weekKey}__{uid}` | signed-in | owner writes own card with `imageStatus` pending/none/rejected; **admin only** approves/rejects and writes approved `imageData`; owner/admin delete |
| `winnerCardSubmissions/{weekKey}__{uid}` | owner + admin | owner writes pending/rejected data URL; admin can delete; never public |
| `userCalendarEvents/{uid}__{eventId}` | own | own, validated `eventShape()` with `uid == auth.uid` |
| `calendarSyncConfig/{uid}` | own | own, connection metadata + iCal URL/auto-sync status; access token never stored |
| `userPreferences/{uid}` | own | own, theme fields + five category colours only |
| `users/{uid}/meta/subjects` | own | own, `subjects` list ≤100 + server timestamp; shared desktop/mobile custom-subject source |
| `users/{uid}/library/{recordId}` | own | **deny** (Worker only; R2 main + thumbnail objects are deleted with metadata) |
| `systemExams/{year}` | public read | admin only, validated UTC+8 shape |
| `admins/{uid}` | own only | **deny** (manual console setup) |
| legacy Worker paths | deny | deny |
| everything else | deny | deny |

### Active timer and weekly winner

- `timerState/current` stores only the user's own start/pause timestamps and timer metadata; it is used to recover after refresh/backgrounding. The client computes elapsed time from server timestamps plus a small offset, not from `setInterval` accumulation.
- `timerSessions` remain create/read/update/delete for the owner only; weekly totals are copied to the visible `leaderboard` document, never from another user's private sessions.
- `leaderboardWinner` is readable by signed-in users. An owner may create/update only their own card and may never write `imageData` or `imageStatus: approved`; `winnerReviewShape()` restricts admin updates to `imageData` + `imageStatus` + `updatedAt`.
- `winnerCardSubmissions` stores the pending/rejected compressed image data and is readable only by its owner or an admin. The public card keeps `imageData` empty until approval.
- Weekly ranking uses the existing opt-in leaderboard visibility; a user who has not opted in is not counted.
- No Storage: the browser compresses the image to a ≤700k-character WebP data URL before writing it. Pending/rejected data is not rendered publicly; an admin approval copies it into the public card. No Storage rules or paid bucket are required.
- Quotes are limited to 80 characters and passed through a local sensitive-word filter. No AI image moderation is used.

### Calendar sync and theme preferences

- Google Calendar is called from the browser with a short-lived access token stored only in `sessionStorage`. No refresh token, client secret or token is written to Firestore.
- `userCalendarEvents` is queried with `where('uid', '==', auth.uid)` and rules allow only the owner to read/write. The document ID includes the uid to prevent collisions between users importing the same Google event.
- `calendarSyncConfig` holds only `googleConnected`, `lastSyncAt`, `lastError`, `icalUrls` and an optional `icalProxyUrl`; the token is never persisted.
- `userPreferences` holds only the theme mode, light/dark appearance, texture flag and five validated hex category colours. It is readable/writable by the owner only.
- iCal source text can be pasted directly and is never stored; URL imports are user-supplied. Browser imports use direct fetch; the GitHub Actions runner fetches server-side with no CORS dependency.
- The scheduled runner accepts only public `https` URLs, rejects localhost/private IPv4 ranges, follows at most four redirects (revalidating each), times out after 15 s, and caps responses at 5 MB. It processes at most 25 users sequentially with a 350 ms gap. HTTP 403/timeouts/parse errors are logged and stored as `icalLastError`; they never abort the run.
- The GitHub Actions runner authenticates with the `FIREBASE_SERVICE_ACCOUNT` repository secret (Cloud Datastore User). The service-account JSON is never committed. The optional Functions path requires Blaze; the GitHub Actions path works on Spark.

### Check-in proof

```text
checkin doc id = 2026-11-03
checkin.taskId = task-abc
rules:
  get(users/{uid}/tasks/task-abc).data.completed == true
  get(...).data.completedDate == "2026-11-03"
```

This prevents a check-in without a completed task. It does not prove the user genuinely studied; they control their own task data. That limitation is explicit because Mode B has no server-side worker.

### One-per-day lock

The check-in document ID is the date. `create` is allowed, `update` and `delete` are denied. A retry with the same date fails and the client returns the existing record.

### Leaderboard rate limit / abuse

- Only the owner can write their `leaderboard/{uid}` document.
- Allowed fields are exactly `uid`, `displayName`, `currentStreak`, `totalDays`, `visible`, `writes`, `windowStart`, `updatedAt`.
- **Rules-enforced write budget:** metered changes (display name, streak, total days) are limited to 20 per rolling one-hour window. Inside a window `writes` must equal the old value + 1; the only accepted reset is `writes == 1` with `windowStart == request.time` after the window has expired. A client cannot reset the counter early.
- A visibility-only change is exempt from the budget, so opting out for privacy is always immediate and never fails because of the rate limit.
- The app writes on check-in, profile change and once per local import, not on the poll. The 60-second leaderboard poll is read-only.
- Firestore rules cannot compute a streak, and they cannot enforce a global per-second quota shared by every collection; the budget above is per leaderboard document. The client computes the public numbers; the protection is ownership, shape, one check-in per day, the write budget and the small group model. Do not treat this leaderboard as examination-integrity data.

## 3. Privacy

- `leaderboardOptIn` defaults false.
- Only name, currentStreak and totalDays are copied to the public document.
- No email, photo, subjects, task text, reflections, images or study minutes.
- Hidden documents are readable by their owner only; other signed-in users cannot read them.
- The poll stops when the page is hidden or the leaderboard view unmounts; no realtime listener is kept open.
- Mistake-photo images never leave the device. Only an explicit weekly-winner-card image is compressed into a Firestore data URL, and only after owner submission + admin approval is it rendered publicly.

## 4. Admin model

- Admin markers can be created manually in Firestore Console: `admins/{auth.uid}` with `active: true`.
- Bootstrap allow-list: `jackyyouyou0704@gmail.com` is treated as an admin by both the client and `isAdmin()`. This avoids a console UID round-trip for the owner account. Additional admins should use the marker.
- Rules allow reading your own admin marker only; no client can create/update/delete an admin marker.
- `systemExams/{year}` write requires `isAdmin()` and the document shape (`timezone == 'Asia/Hong_Kong'`, non-empty `events`, bounded `referenceUrl`).
- The app shows the admin section after the marker or bootstrap email check.
- Admins can open **管理後台**, preview pending winner images in `winnerCardSubmissions`, approve/reject them, and delete a card/submission. Owners cannot write approved `imageData` themselves.
- Admin approval changes `imageData`/`imageStatus`/`updatedAt`; the panel is the only UI that exposes pending images.
- Never put a service-account credential in a `VITE_*` variable as an authorization mechanism.

## 5. Secrets

The core dashboard needs no service account, but the optional Cloudflare Worker does (for Firestore Admin REST and R2 library writes). File bytes never use Firebase Storage. Weekly-winner images use a bounded Firestore data URL plus a private pending submission; mistake / notes files live in private R2 and are only reachable through Worker-signed URLs.

Never commit:

- `.env.local` with real project values (ignored)
- service-account JSON
- Apple app-specific passwords
- Google OAuth client secrets
- Worker secrets (`FIREBASE_SERVICE_ACCOUNT`, `LIBRARY_URL_SECRET`, `STATE_SECRET`, `CALDAV_ENC_KEY`, …)

The Firebase web API key is a public identifier; Firestore rules are the authorization boundary.

## 6. Spark quota

Free daily limits (confirm in Firebase Console; they can change):

- 50k document reads
- 20k document writes
- 1 GiB stored

The dashboard and the GitHub Actions iCal sync run on Spark; the optional Firebase Functions scheduler requires Blaze. No Firebase Storage is used. The only realtime listener is the private library metadata collection (`users/{uid}/library`), opened while that page is mounted.

Rough behaviour:

- Sign-in hydrate: profile, up to 400 tasks, 400 events, 400 check-ins, 120 reflections, 500 timer sessions, stats, settings. This is the largest cost.
- Normal day: a few task writes, one check-in transaction (2 writes), one leaderboard sync (1 write), and one timer-session write per completed timer.
- Leaderboard poll: at most 100 public documents per 60 seconds, only while the page is visible; paused when hidden and stopped on unmount.
- Library page: one `onSnapshot` on the user's own metadata plus a 60-second R2 usage poll while the page is visible. R2 usage calls authenticate with a Firebase ID token.
- No periodic polling when the app is idle.

The **今日用量估算** panel is a front-end estimate, not an official bill. If the quota is reached, Spark stops for the day; it does not auto-charge.

## 7. Operational advice

- Keep the group small; the initial hydrate can approach 50k reads for 40–50 active users.
- Close the leaderboard page when not needed; its 60-second poll stops as soon as the tab is hidden.
- Do not add task/event/leaderboard realtime listeners.
- Use Mode A for users who do not need sync.
- Export a JSON backup before clearing storage. New mistake / notes files live privately in R2; legacy local gallery images remain only in the backup JSON, while an approved weekly-winner image exists as a compressed Firestore data URL.
- Review Firebase Console and Cloudflare usage weekly. The library stops new uploads at 9 GiB (90% of the 10 GiB R2 free tier) and preserves preview/download/delete; add a Cloudflare Billing budget alert as a second reminder.
- Do not make the R2 library bucket public (`r2.dev` or a public custom domain).

## 8. Incident response

1. **Rules issue**: fix and republish immediately; rules apply per request.
2. **Admin marker compromised**: delete `admins/{uid}` in console; system data becomes read-only to that account.
3. **Leaderboard abuse**: set the user's `visible` to false, delete their `leaderboard/{uid}` with console/admin access, or temporarily deny leaderboard reads in rules.
4. **Quota exhaustion**: wait for the daily reset, reduce users, or switch affected users to Mode A. Never upgrade to Blaze to solve a design problem.
5. **Credential leak**: Mode B has no service-account secret. If a Firebase web key is abused, restrict API key usage in Google Cloud Console; the key is not an auth secret but can be abused for quota.

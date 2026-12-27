> **Optional server side.** The Weather card and the private R2 mistake / notes library use this Worker. CalDAV/Google Calendar routes remain optional Mode C features; deploy them only if you need them.

# DSE Calendar Bridge

Cloudflare Worker that provides the small amount of server-side behaviour a static dashboard cannot safely do:

- verify Firebase ID tokens;
- validate and write check-ins / stats / leaderboard with a Firestore transaction;
- mint short-lived signed URLs, enforce the R2 free-tier threshold, and read/write the private mistake / notes library;
- fetch and cache the HKO weather snapshot;
- discover and sync iCloud/CalDAV calendars;
- connect to Google Calendar with OAuth and `syncToken`;
- receive Google push notifications and cron-poll CalDAV.

## Stack

- Hono
- `jose` for Firebase ID token verification and service-account JWT
- `ical.js` for RFC5545
- Firestore REST (no Firebase Admin SDK, small Worker bundle)
- AES-GCM for CalDAV/Google credentials
- Cloudflare R2 binding (`LIBRARY_BUCKET`) for the mistake / notes library

## Local

```bash
cp .dev.vars.example .dev.vars
# edit .dev.vars
npm install
npx wrangler dev
```

`GET /health` works without secrets. Most other routes need Firebase auth and a service account. The library routes also need the `LIBRARY_BUCKET` R2 binding and `LIBRARY_URL_SECRET` (or fallback `STATE_SECRET`).

## Deploy

```bash
npx wrangler login
npx wrangler r2 bucket create dsefinalcount-library
npx wrangler secret put FIREBASE_SERVICE_ACCOUNT
npx wrangler secret put CALDAV_ENC_KEY
npx wrangler secret put STATE_SECRET
npx wrangler secret put LIBRARY_URL_SECRET
# optional:
npx wrangler secret put GOOGLE_CLIENT_ID
npx wrangler secret put GOOGLE_CLIENT_SECRET
npx wrangler deploy
```

Edit the non-secret values in `wrangler.toml`:

- `APP_ORIGIN` — comma-separated exact front-end origins
- `FIREBASE_PROJECT_ID`
- `WEBHOOK_BASE_URL` — public Worker origin (Google push)
- `GOOGLE_REDIRECT_URI` — optional; derived from `WEBHOOK_BASE_URL`
- `ALLOWED_CALDAV_HOSTS` — optional comma-separated exact hostnames
- `R2_UPLOAD_THRESHOLD_BYTES` — optional lower upload-stop threshold; defaults to 9 GiB (90% of the 10 GiB free tier)

## API

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| GET | `/health` | none | Liveness |
| POST | `/api/checkin` | Firebase | Validate completed task + write one check-in |
| POST | `/api/leaderboard/visibility` | Firebase | Opt in/out and refresh public fields |
| GET | `/api/calendar/status` | Firebase | Sanitized connection status |
| POST | `/api/calendar/caldav/connect` | Firebase | Discover + encrypt CalDAV credentials |
| POST | `/api/calendar/sync` | Firebase | Manual sync |
| POST | `/api/calendar/event-delete` | Firebase | Delete remote event before local removal |
| POST | `/api/calendar/disconnect` | Firebase | Remove connection |
| POST | `/api/calendar/google/oauth-url` | Firebase | Signed Google OAuth URL |
| GET | `/api/calendar/google/callback` | signed state | OAuth callback |
| POST | `/webhooks/google` | channel token | Google push notification |
| GET | `/api/library/usage` | Firebase | R2 bucket usage, threshold and block state |
| POST | `/api/library/presign-upload` | Firebase | Recheck usage + mint a 1-hour upload URL |
| PUT | `/api/library/upload?token=...` | signed token | Write R2 object and Firestore metadata |
| POST | `/api/library/records/{recordId}/thumbnail/presign` | Firebase | Check owner + usage, mint a cover-upload URL |
| PUT | `/api/library/thumbnail/upload?token=...` | signed token | Write cached PDF cover and update metadata |
| POST | `/api/library/sign-read` | Firebase | Mint 1-hour preview/download URLs |
| GET | `/api/library/file?token=...` | signed token | Stream own R2 file (HTTP Range supported) |
| DELETE | `/api/library/records/{recordId}` | Firebase | Delete own R2 object + metadata |
| scheduled | cron `*/15 * * * *` | Cloudflare | Poll due connections |

## Security guardrails

- Direct client writes to `checkins` and `leaderboard` are denied by Firestore rules.
- Worker requests verify a Firebase ID token except health/OAuth callback/webhook.
- Check-ins use the deterministic ID `users/{uid}/checkins/{date}` and a transaction.
- CalDAV URLs must be HTTPS and not literal private hosts; use `ALLOWED_CALDAV_HOSTS` to lock down.
- Credentials are encrypted; status responses never include secrets.
- Library keys must start with the caller's `users/{uid}/library/`; signed URLs last 1 hour and are HMAC-signed, never permanent public links.
- File responses support single Range requests, return `Content-Encoding: identity`, and expose `Content-Range`/`Content-Length`/`Accept-Ranges` with CORS for the configured app origins. The PDF engine needs this for partial loading.
- Library uploads and PDF-cover uploads are refused at 9 GiB (90% of the 10 GiB free tier), checked by the browser, at presign, and again at PUT. Preview/download/delete remain available.
- PDF covers use separate owner-scoped keys (`{recordId}.thumb-auto` for PDF page 1 and `{recordId}.thumb-manual` for a user cover; legacy `.thumb` is still accepted). Manual covers have priority and auto jobs are refused once a manual cover exists. Deleting a record deletes all cover variants.
- No generic outbound proxy route.

See [../docs/LIBRARY.md](../docs/LIBRARY.md), [../docs/CALDAV.md](../docs/CALDAV.md) and [../docs/SECURITY.md](../docs/SECURITY.md).

# HKO weather cache

![Weather card](screenshots/weather-card.png)

## What it does

The dashboard weather card separates **now** from **forecast** and uses four
HKO open-data endpoints:

| API | Data | Card section |
| --- | --- | --- |
| `rhrread` | Current temperature, humidity, icon, district rainfall, station readings | 現在 / 18 區 |
| `flw` | Short local forecast (`forecastPeriod`, `forecastDesc`, `outlook`) | 預報 |
| `fnd` | 9-day forecast (min/max temperature, humidity, PSR, icon) | 9 日預報 |
| `warnsum` | Active weather warnings | 警告 chips |

The browser **never** calls HKO. It only listens to the Firestore document:

```text
weather/current
```

The Worker cron writes that document every 5 minutes. A failed HKO request
keeps the previous document; the browser shows `天氣資料更新中` instead of
blanking the card.

## Accuracy: now vs forecast

`rhrread` is an **observation**, not a forecast. The card therefore shows:

- `現在`: the latest official observation (icon caption + readings)
- `預報`: `flw` text for the local forecast period
- `9 日預報`: expandable `fnd` rows with min/max temperature and weather text
- `警告`: active `warnsum` names

This prevents a current shower icon from being mistaken for the rest of the
day's forecast.

### Official condition text

`rhrread` returns an `icon` code, not a free-text `weather` field. The backend
maps the icon code to the official HKO icon caption from:

<https://www.weather.gov.hk/textonly/v2/explain/wxicon_c.htm>

For example `62 → 微雨`, `64 → 大雨`, `65 → 雷暴`, `61 → 密雲`. If a future
response contains `weather`, the backend uses that text first.

## Regionality: 18 districts + nearest HKO station

`rhrread.temperature.data` contains about 28 HKO stations, while
`rhrread.rainfall.data` contains the 18 districts. The backend creates a
stable `districts` array:

```text
中西區  → 香港天文台
沙田區  → 沙田
大埔區  → 大埔
離島區  → 長洲
...
```

The card has a district selector. The selected district controls:

- the displayed temperature and station label
- the district rainfall line
- persistence in `localStorage` (`dse-weather-district:v1`)

Humidity is still the HKO 香港天文台 reading because `rhrread` supplies one
humidity series. The card labels the observation source rather than pretending
every district has its own humidity sensor.

HKO does **not** publish an official 18-district forecast API. The forecast
section is therefore explicitly the **本港地區** forecast, not a district
forecast. District temperature/rainfall are observations. For street-level
forecasts you would need a third-party hyperlocal model, clearly labelled as
non-HKO.

## Runtime paths

| Plan | Scheduler | Entry point | Interval |
| --- | --- | --- | --- |
| **Spark / preferred** | **Cloudflare Worker cron** | `worker/src/weather.ts` | **5 minutes** |
| Automatic Spark fallback | GitHub Actions | `scripts/weather-sync/sync.js` | **15 minutes** (best-effort) |
| Blaze (optional) | Cloud Functions v2 | `functions/weather.js` → `syncWeather` | 30 minutes |

The Worker path is the primary one. It has no Cloud Functions cold start and
fits the free Worker plan at 288 scheduled runs/day. While the Worker has not
been deployed yet, the GitHub Actions workflow is automatically scheduled every
15 minutes so the card does not go stale.

Do **not** run the Worker cron, GitHub Actions schedule and Cloud Function
scheduler together against the same cache. Once the Worker is verified, change
`.github/workflows/weather-sync.yml` back to `workflow_dispatch` only.

## Cached document

`weather/current` contains:

| Field | Meaning |
| --- | --- |
| `condition` | Official HKO icon caption or `weather` text |
| `conditionCode` | HKO icon code (50–93) |
| `category` | Quote group key |
| `temperature` | Current 香港天文台 temperature (fallback) |
| `temperatureUnit` | `C` |
| `temperaturePlace` | Current fallback station |
| `humidity` | 香港天文台 relative humidity |
| `humidityUnit` | `percent` |
| `humidityPlace` | Humidity station |
| `districts` | 18 entries: `{id,name,station,temperature,rainfall,...}` |
| `forecast` | `{period,description,outlook,generalSituation,updateTime,days[]}` |
| `warnings` | Active `warnsum` entries |
| `quoteText` / `quoteSource` | Random quote for the current category |
| `weatherUpdateTime` | HKO observation update time |
| `iconUpdateTime` | HKO icon update time |
| `fetchedAt` | Backend success timestamp |
| `lastAttemptAt` | Last attempt, success or failure |
| `lastError` | Last failure or partial-fetch message |
| `stale` | `true` when the latest attempt failed |
| `source` | `hko-rhrread` |

### Failure behavior

1. `rhrread` is mandatory; if it fails after three attempts the whole update is
   rejected and the old document is kept.
2. `flw` / `fnd` / `warnsum` are optional. A failed optional endpoint keeps the
   previous section where possible and records a partial error.
3. On a hard failure, only `lastAttemptAt`, `lastError`, `stale` are merged.
4. The browser keeps the old condition/readings/forecast/quote and shows
   `天氣資料更新中`.
5. A failed first run creates no `fetchedAt`; the card does not invent `0°C`.

## Quotes

The quote table is `functions/weatherQuotes.json`, grouped by weather category.
Every record is exactly:

```json
{ "text": "…", "source": "汪曾祺" }
```

The backend picks a random record in the current category and avoids repeating
the immediately previous quote when the category has more than one record.

## Shared data files

The Node backend and the Cloudflare Worker share:

- `functions/weatherQuotes.json`
- `functions/weatherIcons.json`
- `functions/weatherDistricts.json`

The Worker imports these JSON files at bundle time. Edit the file once; both
paths see the change.

## Deploy — Cloudflare Worker (preferred)

The Worker already contains the Firestore Admin REST helper and service-account
JWT exchange in `worker/src/firestore.ts`. Its `worker/wrangler.toml` name is
`king` to match the currently deployed Worker; change that name if you want a
different Worker.

### Option A: deploy from GitHub Actions

Add repository secrets:

- `CLOUDFLARE_API_TOKEN` — Workers Scripts: Edit
- `CLOUDFLARE_ACCOUNT_ID`
- `FIREBASE_SERVICE_ACCOUNT` — existing service-account JSON

Then run **Actions → Deploy weather Worker → Run workflow**. The workflow uploads
the Firebase secret and deploys the Worker + cron triggers.

### Option B: deploy locally

```bash
cd worker
npx wrangler login
npx wrangler secret put FIREBASE_SERVICE_ACCOUNT
npx wrangler deploy
```

Set in `worker/wrangler.toml`:

```toml
[vars]
FIREBASE_PROJECT_ID = "dsefinalcount"

[triggers]
crons = ["*/5 * * * *", "*/15 * * * *"]
```

The `*/5` cron refreshes weather. The `*/15` cron keeps the existing CalDAV
sync. `scheduled()` dispatches by `event.cron`, so the two jobs do not overlap.

Verify:

```bash
npx wrangler tail
```

Look for:

```text
[weather] ok { "condition": "...", "districts": 18, "forecastDays": 9, ... }
```

Then confirm `weather/current` in Firestore has `stale: false`, `forecast`,
`warnings`, `districts` and `quoteText`.

## Deploy — Cloud Function (optional Blaze)

```bash
firebase deploy --only functions:syncWeather --config firebase.functions.json
```

The function is `asia-east1`, `every 30 minutes`, `Asia/Hong_Kong`, 256 MiB,
60-second timeout. Do not enable it while the Worker cron is active.

## Deploy — GitHub Actions (automatic fallback)

`.github/workflows/weather-sync.yml` is scheduled every 15 minutes so automatic
updates work even before the Worker is deployed. It can also be run manually:

```text
Actions → Weather cache sync → Run workflow
```

The script uses the same `functions/weather-core.js` and
`FIREBASE_SERVICE_ACCOUNT` secret. After the Worker is verified, remove the
schedule from this workflow (keep `workflow_dispatch`) to avoid duplicate
refresh runs.

## Rules

`firestore.rules` allows signed-in reads and denies browser writes:

```text
match /weather/{docId} {
  allow read: if signedIn();
  allow write: if false;
}
```

Cloudflare Worker and Cloud Functions use a service account, so they bypass
rules. The service account needs `roles/datastore.user` (already used by the
iCal runner).

## Frontend

`src/components/WeatherCard.tsx` is standalone and can be embedded anywhere:

```tsx
<WeatherCard />
```

It listens to `weather/current` via Firestore `onSnapshot`; there is no HKO URL
or polling code in the browser bundle. The selector stores the chosen district
in `localStorage`, not Firestore, because it is a display preference.

## Limitations

- HKO `rhrread` updates on HKO's cadence, not every 5 minutes. Faster polling
  improves warning latency, not observation accuracy.
- HKO `flw`/`fnd` are **本港地區** forecasts, not official district forecasts.
- District temperature uses a representative station per district; it is not
  a sensor on every street.
- Weather prediction is inherently uncertain; the card shows the official
  forecast and observation time rather than promising certainty.

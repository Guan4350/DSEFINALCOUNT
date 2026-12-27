'use strict';

/**
 * GitHub Actions hourly iCloud/iCal -> Firestore reconciler.
 *
 * This is the Spark-compatible alternative to the optional Firebase Functions
 * scheduler. It uses a service account from the FIREBASE_SERVICE_ACCOUNT
 * GitHub secret; the JSON key is never written to the repository.
 */

const admin = require('firebase-admin');
const ICAL = require('ical.js');

const MAX_USERS_PER_RUN = 25;
const MAX_FEEDS_PER_USER = 20;
const FETCH_TIMEOUT_MS = 15_000;
const MAX_BYTES = 5 * 1024 * 1024;
const USER_GAP_MS = 350;
const FEED_GAP_MS = 250;
const DEFAULT_SUBJECTS = {
  chi: 'sub-chi',
  eng: 'sub-eng',
  math: 'sub-math',
  csd: 'sub-csd',
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const log = (...args) => console.log('[ical-sync]', ...args);
const warn = (...args) => console.warn('[ical-sync]', ...args);
const failLog = (...args) => console.error('[ical-sync]', ...args);

function hashKey(value) {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return Math.abs(hash >>> 0).toString(36);
}

function cleanRawIcal(input) {
  return String(input || '')
    .replace(/^\uFEFF/, '')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/g, ''))
    .filter((line) => line.trim().length > 0)
    .join('\n')
    .trim();
}

function safeAutoUrl(raw) {
  const value = String(raw || '').trim().replace(/^webcal:\/\//i, 'https://');
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error('invalid iCal URL');
  }
  if (url.protocol !== 'https:') throw new Error('only https iCal URLs are allowed');
  const host = url.hostname.toLowerCase();
  if (
    host === 'localhost'
    || host.endsWith('.local')
    || host === '0.0.0.0'
    || host === '::1'
    || /^127\./.test(host)
    || /^10\./.test(host)
    || /^192\.168\./.test(host)
    || /^169\.254\./.test(host)
    || /^172\.(1[6-9]|2\d|3[0-1])\./.test(host)
  ) {
    throw new Error('private/local iCal URLs are not allowed');
  }
  url.hash = '';
  return url.toString();
}

async function fetchIcal(url) {
  let current = url;
  let status = 0;
  for (let redirect = 0; redirect < 4; redirect += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    let response;
    try {
      response = await fetch(current, {
        redirect: 'manual',
        signal: controller.signal,
        headers: {
          Accept: 'text/calendar,text/plain,*/*',
          'User-Agent': 'DSEFinalCountCalendarSync/1.0 (+https://guan4350.github.io/DSEFINALCOUNT/)',
        },
      });
    } catch (error) {
      if (error && error.name === 'AbortError') throw new Error('iCal fetch timeout');
      throw new Error(`iCal fetch failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      clearTimeout(timer);
    }
    status = response.status;
    if ([301, 302, 303, 307, 308].includes(status)) {
      const location = response.headers.get('location');
      if (!location) throw new Error(`iCal redirect ${status} without location`);
      current = safeAutoUrl(new URL(location, current).toString());
      continue;
    }
    if (!response.ok) {
      const body = await response.text().catch(() => '');
      throw new Error(`iCal HTTP ${status}${body ? `: ${body.slice(0, 160)}` : ''}`);
    }
    const contentLength = Number(response.headers.get('content-length') || 0);
    if (contentLength > MAX_BYTES) throw new Error('iCal response too large');
    const text = await response.text();
    if (text.length > MAX_BYTES) throw new Error('iCal response too large');
    if (!/BEGIN:VCALENDAR/i.test(text)) throw new Error('response is not a valid iCalendar feed');
    return { text: cleanRawIcal(text), httpStatus: status };
  }
  throw new Error('too many iCal redirects');
}

function pad(value) {
  return String(value).padStart(2, '0');
}

function hkLocal(date) {
  const shifted = new Date(date.getTime() + 8 * 60 * 60 * 1000);
  return `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())}T${pad(shifted.getUTCHours())}:${pad(shifted.getUTCMinutes())}:${pad(shifted.getUTCSeconds())}`;
}

function dateOnly(time) {
  return `${time.year}-${pad(time.month)}-${pad(time.day)}`;
}

function deriveType(summary, categories) {
  const haystack = `${summary} ${categories}`.toUpperCase();
  if (haystack.includes('SBA')) return 'sba';
  if (haystack.includes('MOCK')) return 'mock';
  if (haystack.includes('DSE')) return 'dse';
  if (haystack.includes('EXAM') || haystack.includes('考試') || haystack.includes('期考')) return 'school';
  if (haystack.includes('STUDY') || haystack.includes('溫習') || haystack.includes('REVISION')) return 'study';
  return 'custom';
}

function mapSubject(summary) {
  const text = summary.toUpperCase();
  if (text.includes('中文') || text.includes('CHINESE')) return DEFAULT_SUBJECTS.chi;
  if (text.includes('英文') || text.includes('ENGLISH')) return DEFAULT_SUBJECTS.eng;
  if (text.includes('數學') || text.includes('MATH')) return DEFAULT_SUBJECTS.math;
  if (text.includes('公民') || text.includes('CSD')) return DEFAULT_SUBJECTS.csd;
  return '';
}

function parseFeed(text, uid, feedId) {
  const jcal = ICAL.parse(text);
  const root = new ICAL.Component(jcal);
  const calendars = root.name === 'vcalendar' ? [root] : root.getAllSubcomponents('vcalendar');
  const events = [];
  const warnings = [];
  for (const calendar of calendars.length ? calendars : [root]) {
    for (const component of calendar.getAllSubcomponents('vevent')) {
      try {
        const event = new ICAL.Event(component);
        if (String(component.getFirstPropertyValue('status') || '').toUpperCase() === 'CANCELLED') {
          continue;
        }
        if (!event.startDate) {
          warnings.push('VEVENT without DTSTART');
          continue;
        }
        const allDay = Boolean(event.startDate.isDate);
        const description = String(event.description || '').trim();
        const location = String(component.getFirstPropertyValue('location') || '').trim();
        // Empty SUMMARY is legal iCalendar and appears in some published
        // feeds. Without a fallback the website stores title:"" and
        // FullCalendar draws an unreadable empty bar.
        const rawSummary = String(event.summary || '').trim();
        const summary = rawSummary
          || description.split(/\r?\n/)[0].trim().slice(0, 120)
          || location.slice(0, 120)
          || '未命名 iCal 事件';
        if (!rawSummary) {
          warnings.push(`empty SUMMARY for ${event.uid || 'VEVENT'}; used fallback title`);
        }
        const categories = String(component.getFirstPropertyValue('categories') || '');
        const rruleValue = component.getFirstProperty('rrule')?.getFirstValue();
        const rrule = rruleValue ? String(rruleValue) : '';
        const start = allDay ? dateOnly(event.startDate) : hkLocal(event.startDate.toJSDate());
        const end = event.endDate
          ? allDay ? dateOnly(event.endDate) : hkLocal(event.endDate.toJSDate())
          : undefined;
        const externalId = event.uid || `${summary}-${start}`;
        const id = feedId
          ? `ical-${hashKey(`${feedId}:${externalId}`)}`
          : `ical-${hashKey(externalId)}`;
        events.push({
          id,
          feedId: feedId || '',
          uid,
          title: summary.slice(0, 180),
          start,
          end,
          allDay,
          type: deriveType(summary, categories),
          subjectId: mapSubject(summary),
          paper: '',
          description: description.slice(0, 4000),
          location: location.slice(0, 200),
          rrule: rrule.slice(0, 1000),
          source: 'ics',
          externalId,
          etag: '',
          deleted: false,
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        });
      } catch (error) {
        warnings.push(`skip malformed VEVENT: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
  return { events, warnings };
}

function comparable(event) {
  return [
    event.title,
    event.start,
    event.end || '',
    Boolean(event.allDay),
    event.type,
    event.description || '',
    event.location || '',
    event.rrule || '',
    event.externalId || '',
    event.feedId || '',
  ].join('\u0001');
}

async function existingIcsEvents(db, uid) {
  const snap = await db.collection('userCalendarEvents').where('uid', '==', uid).limit(1000).get();
  return snap.docs
    .map((doc) => ({ ref: doc.ref, data: doc.data() }))
    .filter((item) => item.data.source === 'ics');
}

async function commitBatch(db, ops) {
  for (let index = 0; index < ops.length; index += 400) {
    const batch = db.batch();
    for (const op of ops.slice(index, index + 400)) {
      if (op.type === 'set') batch.set(op.ref, op.data, { merge: false });
      else batch.delete(op.ref);
    }
    await batch.commit();
  }
}

function configuredFeedUrls(config, uid) {
  const candidates = Array.isArray(config.icalAutoUrls) && config.icalAutoUrls.length
    ? config.icalAutoUrls
    : config.icalAutoUrl
      ? [config.icalAutoUrl]
      : [];
  const urls = [];
  for (const candidate of candidates) {
    try {
      const url = safeAutoUrl(candidate);
      if (!urls.includes(url)) urls.push(url);
    } catch (error) {
      warn('skip invalid feed URL', {
        uid,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    if (urls.length >= MAX_FEEDS_PER_USER) break;
  }
  return urls;
}

function feedIdFor(url) {
  return `feed-${hashKey(url)}`;
}

async function syncUser(db, configDoc, runId) {
  const uid = configDoc.id;
  const started = Date.now();
  const config = configDoc.data();
  const urls = configuredFeedUrls(config, uid);
  if (urls.length === 0) {
    const existing = await existingIcsEvents(db, uid);
    const ops = existing
      .filter((item) => Boolean(item.data.feedId))
      .map((item) => ({ type: 'delete', ref: item.ref }));
    await commitBatch(db, ops);
    await configDoc.ref.update({
      icalAutoEnabled: false,
      icalAutoUrls: [],
      icalAutoUrl: '',
      icalFeedStatuses: [],
      icalLastSyncAt: new Date().toISOString(),
      icalLastStatus: 'ok',
      icalLastError: '',
      icalLastEventCount: 0,
      icalLastHttpStatus: 0,
      icalLastDurationMs: Date.now() - started,
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });
    log('cleaned', { runId, uid, removed: ops.length, durationMs: Date.now() - started });
    return;
  }
  const legacyUrl = (() => {
    try {
      return config.icalAutoUrl ? safeAutoUrl(config.icalAutoUrl) : '';
    } catch {
      return '';
    }
  })();
  const existing = await existingIcsEvents(db, uid);
  const existingByFeed = new Map();
  const legacyByExternal = new Map();
  for (const item of existing) {
    const data = item.data;
    if (data.feedId) existingByFeed.set(`${data.feedId}|${data.externalId || ''}`, item);
    else legacyByExternal.set(String(data.externalId || ''), item);
  }
  const ops = [];
  const feedStatuses = [];
  const activeFeedIds = new Set();
  let added = 0;
  let updated = 0;
  let skipped = 0;
  let removed = 0;
  let totalEvents = 0;
  let lastHttpStatus = 0;

  for (const url of urls) {
    const feedId = feedIdFor(url);
    activeFeedIds.add(feedId);
    try {
      const { text, httpStatus } = await fetchIcal(url);
      lastHttpStatus = httpStatus;
      const { events, warnings } = parseFeed(text, uid, feedId);
      const seen = new Set();
      for (const event of events) {
        seen.add(event.externalId);
        const previous = existingByFeed.get(`${feedId}|${event.externalId}`)
          || (url === legacyUrl ? legacyByExternal.get(event.externalId) : undefined);
        const payload = {
          ...event,
          feedId,
          subjectId: event.subjectId || previous?.data.subjectId || '',
          paper: previous?.data.paper || '',
        };
        const ref = previous
          ? previous.ref
          : db.collection('userCalendarEvents').doc(`${uid}__${event.id}`);
        if (!previous) {
          ops.push({ type: 'set', ref, data: payload });
          added += 1;
        } else if (comparable(previous.data) !== comparable(payload)) {
          ops.push({ type: 'set', ref, data: payload });
          updated += 1;
        } else {
          skipped += 1;
        }
      }

      for (const item of existing) {
        const data = item.data;
        const externalId = String(data.externalId || '');
        if (data.feedId === feedId && !seen.has(externalId)) {
          ops.push({ type: 'delete', ref: item.ref });
          removed += 1;
        }
        if (!data.feedId && url === legacyUrl && !seen.has(externalId)) {
          ops.push({ type: 'delete', ref: item.ref });
          removed += 1;
        }
      }

      totalEvents += events.length;
      feedStatuses.push({
        url,
        feedId,
        lastSyncAt: new Date().toISOString(),
        lastStatus: 'ok',
        lastError: warnings[0] ? warnings[0].slice(0, 500) : '',
        eventCount: events.length,
        httpStatus,
      });
      log('ok', {
        runId,
        uid,
        feedId,
        url,
        httpStatus,
        events: events.length,
        added,
        updated,
        removed,
        skipped,
        warnings: warnings.slice(0, 3),
        durationMs: Date.now() - started,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      feedStatuses.push({
        url,
        feedId,
        lastSyncAt: new Date().toISOString(),
        lastStatus: 'error',
        lastError: message.slice(0, 500),
        eventCount: 0,
        httpStatus: 0,
      });
      failLog('feed failed', { runId, uid, feedId, url, error: message });
    }
    await sleep(FEED_GAP_MS);
  }

  for (const item of existing) {
    const feedId = item.data.feedId;
    if (feedId && !activeFeedIds.has(feedId)) {
      ops.push({ type: 'delete', ref: item.ref });
      removed += 1;
    }
  }

  await commitBatch(db, ops);
  const failed = feedStatuses.filter((status) => status.lastStatus === 'error');
  const warnings = feedStatuses.find((status) => status.lastError && status.lastStatus === 'ok');
  await configDoc.ref.update({
    icalAutoUrls: urls,
    icalAutoUrl: urls[0] || '',
    icalFeedStatuses: feedStatuses,
    icalLastSyncAt: new Date().toISOString(),
    icalLastStatus: failed.length ? 'error' : 'ok',
    icalLastError: failed[0]?.lastError || warnings?.lastError || '',
    icalLastEventCount: totalEvents,
    icalLastHttpStatus: lastHttpStatus,
    icalLastDurationMs: Date.now() - started,
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  });
  log('done', {
    runId,
    uid,
    feeds: feedStatuses.length,
    failed: failed.length,
    events: totalEvents,
    added,
    updated,
    removed,
    skipped,
    durationMs: Date.now() - started,
  });
}

async function markError(db, configDoc, runId, error) {
  const uid = configDoc.id;
  const message = error instanceof Error ? error.message : String(error);
  failLog('failed', { runId, uid, error: message });
  await configDoc.ref.update({
    icalLastSyncAt: new Date().toISOString(),
    icalLastStatus: 'error',
    icalLastError: message.slice(0, 500),
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  }).catch((writeError) => {
    failLog('failed to write error status', { runId, uid, error: String(writeError) });
  });
}

async function main() {
  const rawCredentials = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!rawCredentials) {
    throw new Error('FIREBASE_SERVICE_ACCOUNT is not set; add the service-account JSON as a GitHub Actions secret.');
  }
  let credentials;
  try {
    credentials = JSON.parse(rawCredentials);
  } catch {
    throw new Error('FIREBASE_SERVICE_ACCOUNT is not valid JSON.');
  }
  admin.initializeApp({
    credential: admin.credential.cert(credentials),
    projectId: credentials.project_id,
  });
  const db = admin.firestore();
  const runId = `gh-${Date.now()}`;
  const started = Date.now();
  log('start', { runId, maxUsers: MAX_USERS_PER_RUN });
  const snapshot = await db
    .collection('calendarSyncConfig')
    .where('icalAutoEnabled', '==', true)
    .limit(100)
    .get();
  const configDocs = snapshot.docs
    .slice()
    .sort((a, b) => String(a.data().icalLastSyncAt || '').localeCompare(String(b.data().icalLastSyncAt || '')))
    .slice(0, MAX_USERS_PER_RUN);
  log('users', { runId, enabled: snapshot.size, selected: configDocs.length });
  if (snapshot.size > MAX_USERS_PER_RUN) {
    warn('user cap reached; oldest-synced users are selected first', {
      runId,
      cap: MAX_USERS_PER_RUN,
      enabled: snapshot.size,
    });
  }
  if (configDocs.length === 0) {
    log('no users enabled');
    return;
  }
  for (const configDoc of configDocs) {
    const config = configDoc.data();
    const hasFeeds = (Array.isArray(config.icalAutoUrls) && config.icalAutoUrls.length > 0)
      || Boolean(config.icalAutoUrl);
    if (!hasFeeds) {
      log('enabled without URL; cleaning up', { runId, uid: configDoc.id });
    }
    try {
      await syncUser(db, configDoc, runId);
    } catch (error) {
      await markError(db, configDoc, runId, error);
    }
    await sleep(USER_GAP_MS);
  }
  log('done', { runId, users: configDocs.length, durationMs: Date.now() - started });
}

if (require.main === module) {
  main().catch((error) => {
    failLog('fatal', { error: error instanceof Error ? error.message : String(error) });
    process.exitCode = 1;
  });
}

module.exports = { safeAutoUrl, parseFeed, hkLocal, hashKey, comparable };

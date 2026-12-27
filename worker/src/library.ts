import { Hono } from 'hono';
import { SignJWT, jwtVerify } from 'jose';
import type { Env, FirebaseUser, FirestoreDocument } from './types';
import { verifyFirebaseRequest } from './auth';
import { Firestore, fromFields, getNumber, getString } from './firestore';

/**
 * Mistake / notes library storage.
 *
 * Metadata lives in Firestore under users/{uid}/library/{recordId}. File bytes
 * live in R2 under users/{uid}/library/{recordId}.{ext}. The browser never gets
 * permanent R2 links: every read/upload uses a short-lived HMAC-signed URL
 * minted here after a Firebase-authenticated request.
 *
 * The R2 free tier is 10 GiB/month. We stop *new uploads* at 90% (9 GiB) and
 * keep preview/download/delete working. Both the browser and this Worker check
 * usage, and the upload route checks it again when the signed URL is used.
 */

const GIB = 1024 ** 3;
export const R2_FREE_LIMIT_BYTES = 10 * GIB;
export const R2_DEFAULT_THRESHOLD_BYTES = Math.floor(R2_FREE_LIMIT_BYTES * 0.9);
export const R2_WARN_BYTES = Math.floor(R2_FREE_LIMIT_BYTES * 0.8);

const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_PDF_BYTES = 30 * 1024 * 1024;
const MAX_THUMBNAIL_BYTES = 512 * 1024;
const MAX_LIST_PAGES = 40;
const SIGNED_URL_TTL_SECONDS = 60 * 60;
const SIGNED_URL_TTL = '1h';
const TOKEN_ISSUER = 'dse-calendar-bridge';
const TOKEN_AUDIENCE = 'dse-library';

type LibraryStatusCode = 400 | 401 | 403 | 404 | 409 | 413 | 415 | 416 | 429 | 500 | 502 | 503;
type LibraryFileType = 'image' | 'pdf';
type TokenPurpose = 'upload' | 'thumbnail' | 'read';
type ThumbnailSource = 'pdf-first-page' | 'manual';

export type LibraryErrorCode =
  | 'UNAUTHENTICATED'
  | 'PERMISSION_DENIED'
  | 'STORAGE_FULL'
  | 'FILE_TOO_LARGE'
  | 'UNSUPPORTED_FILE'
  | 'INVALID_REQUEST'
  | 'NOT_FOUND'
  | 'ALREADY_EXISTS'
  | 'URL_EXPIRED'
  | 'USAGE_UNAVAILABLE'
  | 'R2_ERROR'
  | 'METADATA_ERROR'
  | 'CONFIG_ERROR'
  | 'INTERNAL_ERROR';

export class LibraryError extends Error {
  constructor(
    public readonly code: LibraryErrorCode,
    message: string,
    public readonly status: LibraryStatusCode = 400,
  ) {
    super(message);
    this.name = 'LibraryError';
  }
}

interface Usage {
  usedBytes: number;
  limitBytes: number;
  thresholdBytes: number;
  warnBytes: number;
  percent: number;
  thresholdPercent: number;
  objectCount: number;
  complete: boolean;
  uploadsBlocked: boolean;
  blockedReason: 'storage_full' | 'usage_unavailable' | null;
  availableBytes: number;
  checkedAt: string;
}

interface NormalizedUploadMeta {
  subjectId: string;
  subjectName: string;
  uploadDate: string;
  title: string;
  tags: string[];
  notes: string;
  fileType: LibraryFileType;
  fileName: string;
  contentType: string;
  sizeBytes: number;
  width?: number;
  height?: number;
}

interface UploadTokenPayload {
  purpose: 'upload';
  uid: string;
  key: string;
  recordId: string;
  meta: NormalizedUploadMeta;
}

interface ReadTokenPayload {
  purpose: 'read';
  uid: string;
  key: string;
  recordId: string;
  fileName: string;
  contentType: string;
  disposition: 'inline' | 'attachment';
}

interface NormalizedThumbnailMeta {
  contentType: string;
  sizeBytes: number;
  source: ThumbnailSource;
}

interface ThumbnailTokenPayload {
  purpose: 'thumbnail';
  uid: string;
  key: string;
  recordId: string;
  contentType: string;
  source: ThumbnailSource;
}

const libraryRoutes = new Hono<{ Bindings: Env }>();

function fail(code: LibraryErrorCode, message: string, status: LibraryStatusCode = 400): never {
  throw new LibraryError(code, message, status);
}

function limitBytes(): number {
  return R2_FREE_LIMIT_BYTES;
}

function thresholdLabel(bytes: number): string {
  const gb = bytes / GIB;
  return `${Number.isInteger(gb) ? gb : gb.toFixed(2)} GB`;
}

function thresholdBytes(env: Env): number {
  const configured = Number(env.R2_UPLOAD_THRESHOLD_BYTES || 0);
  if (Number.isFinite(configured) && configured > 0) {
    // Never let a misconfiguration raise the cap above the free tier.
    return Math.min(limitBytes(), Math.floor(configured));
  }
  return R2_DEFAULT_THRESHOLD_BYTES;
}

function bucket(env: Env): R2Bucket {
  if (!env.LIBRARY_BUCKET) {
    fail('CONFIG_ERROR', 'R2 尚未設定：請在 Worker 加入 LIBRARY_BUCKET 綁定。', 503);
  }
  return env.LIBRARY_BUCKET;
}

async function readBucketUsage(env: Env): Promise<Usage> {
  const r2 = bucket(env);
  let usedBytes = 0;
  let objectCount = 0;
  let cursor: string | undefined;
  let complete = true;

  try {
    for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
      const result = await r2.list(cursor ? { limit: 1000, cursor } : { limit: 1000 });
      for (const object of result.objects) {
        usedBytes += object.size;
        objectCount += 1;
      }
      if (!result.truncated) {
        complete = true;
        cursor = undefined;
        break;
      }
      cursor = result.cursor;
      complete = false;
    }
  } catch {
    fail('R2_ERROR', 'R2 請求失敗：無法讀取 Bucket 用量，請稍後再試。', 502);
  }

  const limit = limitBytes();
  const threshold = thresholdBytes(env);
  const uploadsBlocked = !complete || usedBytes >= threshold;
  const percent = Math.min(100, Number(((usedBytes / limit) * 100).toFixed(2)));

  return {
    usedBytes,
    limitBytes: limit,
    thresholdBytes: threshold,
    warnBytes: Math.min(R2_WARN_BYTES, Math.floor(threshold * 0.9)),
    percent,
    thresholdPercent: Math.min(100, Math.round((threshold / limit) * 100)),
    objectCount,
    complete,
    uploadsBlocked,
    blockedReason: !complete ? 'usage_unavailable' : usedBytes >= threshold ? 'storage_full' : null,
    availableBytes: Math.max(0, threshold - usedBytes),
    checkedAt: new Date().toISOString(),
  };
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    fail('INVALID_REQUEST', '請求內容格式不正確。');
  }
  return value as Record<string, unknown>;
}

function text(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function validDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function safeFileName(value: unknown): string {
  const raw = typeof value === 'string' ? value.trim() : '';
  const cleaned = raw.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/\s+/g, ' ').slice(0, 180);
  return cleaned || '未命名檔案';
}

function sanitizeTags(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const tag = item.trim().replace(/\s+/g, ' ').slice(0, 24);
    if (!tag) continue;
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(tag);
    if (out.length >= 12) break;
  }
  return out;
}

function extFor(contentType: string): string {
  if (contentType === 'image/webp') return 'webp';
  if (contentType === 'image/png') return 'png';
  if (contentType === 'image/jpeg') return 'jpg';
  return 'pdf';
}

function normalizeUploadMeta(raw: Record<string, unknown>): NormalizedUploadMeta {
  const fileTypeRaw = text(raw.fileType, 10);
  if (fileTypeRaw !== 'image' && fileTypeRaw !== 'pdf') {
    fail('UNSUPPORTED_FILE', '只支援圖片（JPG / PNG / WebP）與 PDF。', 415);
  }
  const fileType: LibraryFileType = fileTypeRaw === 'pdf' ? 'pdf' : 'image';
  const contentType = text(raw.contentType, 80).toLowerCase();
  const allowedImage = ['image/jpeg', 'image/png', 'image/webp'];
  if (fileType === 'pdf' && contentType !== 'application/pdf') {
    fail('UNSUPPORTED_FILE', 'PDF 檔案的 Content-Type 必須是 application/pdf。', 415);
  }
  if (fileType === 'image' && !allowedImage.includes(contentType)) {
    fail('UNSUPPORTED_FILE', '圖片只支援 JPG / PNG / WebP（上傳前會自動壓縮成 WebP）。', 415);
  }

  const sizeBytes = Number(raw.sizeBytes);
  const maxBytes = fileType === 'pdf' ? MAX_PDF_BYTES : MAX_IMAGE_BYTES;
  if (!Number.isFinite(sizeBytes) || sizeBytes <= 0) {
    fail('INVALID_REQUEST', '缺少有效的檔案大小。');
  }
  if (sizeBytes > maxBytes) {
    fail(
      'FILE_TOO_LARGE',
      fileType === 'pdf' ? '檔案太大：PDF 上限為 30 MB。' : '檔案太大：圖片上限為 5 MB。',
      413,
    );
  }

  const uploadDate = text(raw.uploadDate, 10);
  if (!validDate(uploadDate)) fail('INVALID_REQUEST', '上傳日期格式必須是 YYYY-MM-DD。');

  const fileName = safeFileName(raw.fileName);
  const title = text(raw.title, 120) || fileName.replace(/\.[^.]+$/, '').slice(0, 120) || '未命名筆記';
  const width = Number(raw.width);
  const height = Number(raw.height);

  return {
    subjectId: text(raw.subjectId, 80),
    subjectName: text(raw.subjectName, 80),
    uploadDate,
    title,
    tags: sanitizeTags(raw.tags),
    notes: typeof raw.notes === 'string' ? raw.notes.slice(0, 2000) : '',
    fileType,
    fileName,
    contentType,
    sizeBytes: Math.round(sizeBytes),
    ...(Number.isFinite(width) && width > 0 && width <= 20000 ? { width: Math.round(width) } : {}),
    ...(Number.isFinite(height) && height > 0 && height <= 20000 ? { height: Math.round(height) } : {}),
  };
}

function normalizeThumbnailMeta(raw: Record<string, unknown>): NormalizedThumbnailMeta {
  const contentType = text(raw.contentType, 80).toLowerCase();
  if (!['image/webp', 'image/jpeg', 'image/png'].includes(contentType)) {
    fail('UNSUPPORTED_FILE', '封面只支援 JPG / PNG / WebP 圖片。', 415);
  }
  const sizeBytes = Number(raw.sizeBytes);
  if (!Number.isFinite(sizeBytes) || sizeBytes <= 0) {
    fail('INVALID_REQUEST', '缺少有效的封面大小。');
  }
  if (sizeBytes > MAX_THUMBNAIL_BYTES) {
    fail('FILE_TOO_LARGE', '封面圖太大：上限 512 KB。', 413);
  }
  return {
    contentType,
    sizeBytes: Math.round(sizeBytes),
    source: text(raw.source, 20) === 'manual' ? 'manual' : 'pdf-first-page',
  };
}

async function readBody<T>(c: { req: { json: () => Promise<unknown>; header: (name: string) => string | undefined } }): Promise<T> {
  const length = Number(c.req.header('content-length') || 0);
  if (length > 64_000) fail('INVALID_REQUEST', '請求內容過大。', 413);
  try {
    return (await c.req.json()) as T;
  } catch {
    fail('INVALID_REQUEST', '請求內容不是有效的 JSON。');
  }
}

async function requireUser(c: { req: { raw: Request }; env: Env }): Promise<FirebaseUser> {
  try {
    return await verifyFirebaseRequest(c.req.raw, c.env);
  } catch {
    fail('UNAUTHENTICATED', '請先用 Firebase 登入，再使用錯題／筆記庫。', 401);
  }
}

async function signingKey(env: Env): Promise<Uint8Array> {
  const secret = env.LIBRARY_URL_SECRET || env.STATE_SECRET;
  if (!secret) {
    fail('CONFIG_ERROR', 'Worker 尚未設定 LIBRARY_URL_SECRET（或 STATE_SECRET）。', 503);
  }
  return new TextEncoder().encode(secret);
}

async function signToken(env: Env, payload: Record<string, unknown>): Promise<string> {
  return new SignJWT(payload)
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setIssuedAt()
    .setExpirationTime(SIGNED_URL_TTL)
    .setIssuer(TOKEN_ISSUER)
    .setAudience(TOKEN_AUDIENCE)
    .sign(await signingKey(env));
}

async function verifyToken<T>(env: Env, token: string, purpose: TokenPurpose): Promise<T> {
  if (!token) fail('PERMISSION_DENIED', '缺少預簽 URL token。', 403);
  try {
    const verified = await jwtVerify(token, await signingKey(env), {
      issuer: TOKEN_ISSUER,
      audience: TOKEN_AUDIENCE,
      algorithms: ['HS256'],
    });
    if (verified.payload.purpose !== purpose) {
      fail('PERMISSION_DENIED', '預簽 URL 用途不符。', 403);
    }
    return verified.payload as unknown as T;
  } catch (error) {
    if (error instanceof LibraryError) throw error;
    fail('URL_EXPIRED', '預簽 URL 已過期或無效，請重新開啟預覽或下載。', 401);
  }
}

function ownsLibraryKey(uid: string, key: string): boolean {
  if (!uid || !key || key.length > 512) return false;
  if (!key.startsWith(`users/${uid}/library/`)) return false;
  if (key.includes('..') || key.includes('\\')) return false;
  return /^[A-Za-z0-9._-]+$/.test(key.slice(`users/${uid}/library/`.length));
}

function recordPath(uid: string, recordId: string): string {
  return `users/${uid}/library/${recordId}`;
}

function thumbnailKeyVariant(uid: string, recordId: string, source: ThumbnailSource): string {
  return `users/${uid}/library/${recordId}.thumb-${source === 'manual' ? 'manual' : 'auto'}`;
}

/**
 * Manual and automatic covers use separate R2 keys. A manual cover therefore
 * never shares bytes with an in-flight auto cover, and once a record has a
 * manual cover an auto job is refused outright.
 */
function thumbnailKeyForRecord(
  uid: string,
  recordId: string,
  data: Record<string, unknown>,
  source: ThumbnailSource,
): string | null {
  const existing = getString(data, 'thumbnailKey');
  const existingSource = getString(data, 'thumbnailSource');
  if (existingSource === 'manual' && source === 'pdf-first-page') return null;
  if (
    existing &&
    ownsLibraryKey(uid, existing) &&
    existing.startsWith(`users/${uid}/library/${recordId}.`) &&
    (existingSource === source || (source === 'pdf-first-page' && !existingSource))
  ) {
    return existing;
  }
  return thumbnailKeyVariant(uid, recordId, source);
}

function thumbnailKeysForDelete(
  uid: string,
  recordId: string,
  currentKey: string,
): string[] {
  const keys = new Set<string>();
  if (currentKey) keys.add(currentKey);
  keys.add(`users/${uid}/library/${recordId}.thumb`);
  keys.add(thumbnailKeyVariant(uid, recordId, 'pdf-first-page'));
  keys.add(thumbnailKeyVariant(uid, recordId, 'manual'));
  return Array.from(keys);
}

function validRecordId(recordId: string): boolean {
  return /^[A-Za-z0-9_-]{8,80}$/.test(recordId);
}

function contentTypeFor(record: LibraryRecordLike): string {
  if (record.fileType === 'pdf') return 'application/pdf';
  const fromRecord = typeof record.contentType === 'string' ? record.contentType : '';
  return ['image/webp', 'image/jpeg', 'image/png'].includes(fromRecord)
    ? fromRecord
    : 'application/octet-stream';
}

interface LibraryRecordLike {
  fileType?: string;
  contentType?: string;
}

function contentDisposition(disposition: 'inline' | 'attachment', fileName: string): string {
  const safeAscii = fileName.replace(/[^\w.\- ()[\]]/g, '_').slice(0, 180) || 'file';
  return `${disposition}; filename="${safeAscii}"; filename*=UTF-8''${encodeURIComponent(fileName)}`;
}

function matchesMagic(fileType: LibraryFileType, bytes: Uint8Array): boolean {
  if (fileType === 'pdf') {
    // Real-world PDFs sometimes have leading bytes before the %PDF header.
    const limit = Math.min(bytes.length - 4, 1024);
    for (let index = 0; index <= limit; index += 1) {
      if (bytes[index] === 0x25 && bytes[index + 1] === 0x50 && bytes[index + 2] === 0x44 && bytes[index + 3] === 0x46) {
        return true;
      }
    }
    return false;
  }
  if (bytes.length >= 12) {
    const webp =
      bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
      bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50;
    if (webp) return true;
  }
  if (bytes.length >= 3) {
    const jpeg = bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
    if (jpeg) return true;
  }
  return bytes.length >= 8 &&
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
    bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a;
}

function maxBytesFor(fileType: LibraryFileType): number {
  return fileType === 'pdf' ? MAX_PDF_BYTES : MAX_IMAGE_BYTES;
}

function parseRangeHeader(header: string): R2Range {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) fail('INVALID_REQUEST', 'Range 標頭格式不正確。', 416);
  const [, startRaw, endRaw] = match;
  if (!startRaw && !endRaw) fail('INVALID_REQUEST', 'Range 標頭格式不正確。', 416);
  if (!startRaw) {
    const suffix = Number(endRaw);
    if (!Number.isFinite(suffix) || suffix <= 0) fail('INVALID_REQUEST', 'Range 標頭格式不正確。', 416);
    return { suffix };
  }
  const offset = Number(startRaw);
  if (!Number.isFinite(offset) || offset < 0) fail('INVALID_REQUEST', 'Range 超出檔案大小。', 416);
  if (!endRaw) return { offset };
  const end = Number(endRaw);
  if (!Number.isFinite(end) || end < offset) fail('INVALID_REQUEST', 'Range 標頭格式不正確。', 416);
  return { offset, length: end - offset + 1 };
}

function applyFileCors(headers: Headers, env: Env, origin: string | undefined): void {
  if (!origin) return;
  const allowed = (env.APP_ORIGIN || '')
    .split(',')
    .map((value) => value.trim().replace(/\/$/, ''))
    .filter(Boolean);
  if (!allowed.includes(origin)) return;
  headers.set('Access-Control-Allow-Origin', origin);
  headers.set('Vary', 'Origin');
  headers.set(
    'Access-Control-Expose-Headers',
    'Content-Length, Content-Range, Content-Disposition, Accept-Ranges',
  );
}

function fileHeaders(
  contentType: string,
  disposition: 'inline' | 'attachment',
  fileName: string,
): Headers {
  const headers = new Headers();
  headers.set('Content-Type', contentType);
  headers.set('Content-Disposition', contentDisposition(disposition, fileName));
  headers.set('Cache-Control', 'private, no-store, max-age=0');
  headers.set('Accept-Ranges', 'bytes');
  headers.set('Content-Encoding', 'identity');
  headers.set('X-Content-Type-Options', 'nosniff');
  return headers;
}

libraryRoutes.get('/usage', async (c) => {
  await requireUser(c);
  return c.json({ ok: true, usage: await readBucketUsage(c.env) });
});

libraryRoutes.post('/presign-upload', async (c) => {
  const user = await requireUser(c);
  const raw = asRecord(await readBody<unknown>(c));
  const meta = normalizeUploadMeta(asRecord(raw.meta));
  const usage = await readBucketUsage(c.env);

  if (!usage.complete) {
    fail('USAGE_UNAVAILABLE', '未能完整讀取 R2 用量，為避免超出免費額度，已暫停新增上傳。', 503);
  }
  if (usage.usedBytes >= usage.thresholdBytes) {
    fail(
      'STORAGE_FULL',
      `儲存空間已達上限：R2 用量已達 ${thresholdLabel(usage.thresholdBytes)} 上傳閾值（免費額度 10 GB），新增上傳已停止；舊檔仍可預覽、下載與刪除。`,
      409,
    );
  }
  if (usage.usedBytes + meta.sizeBytes > usage.thresholdBytes) {
    fail(
      'STORAGE_FULL',
      `儲存空間不足：本次上傳會超過 ${thresholdLabel(usage.thresholdBytes)} 安全閾值，已拒絕。舊檔仍可預覽、下載與刪除。`,
      409,
    );
  }

  const recordId = crypto.randomUUID();
  const key = `users/${user.uid}/library/${recordId}.${extFor(meta.contentType)}`;
  const expiresAt = new Date(Date.now() + SIGNED_URL_TTL_SECONDS * 1000).toISOString();
  const token = await signToken(c.env, {
    purpose: 'upload',
    uid: user.uid,
    key,
    recordId,
    meta,
  });
  const url = `${new URL(c.req.url).origin}/api/library/upload?token=${encodeURIComponent(token)}`;

  return c.json({
    ok: true,
    upload: { url, key, recordId, method: 'PUT', expiresAt, maxBytes: maxBytesFor(meta.fileType) },
    usage,
  });
});

libraryRoutes.put('/upload', async (c) => {
  const token = c.req.query('token') || '';
  const payload = await verifyToken<UploadTokenPayload>(c.env, token, 'upload');
  const meta = normalizeUploadMeta(asRecord(payload.meta));
  if (!ownsLibraryKey(payload.uid, payload.key) || !validRecordId(payload.recordId)) {
    fail('PERMISSION_DENIED', '無權寫入此路徑。', 403);
  }

  const maxBytes = maxBytesFor(meta.fileType);
  const declaredLength = Number(c.req.header('content-length') || 0);
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    fail('FILE_TOO_LARGE', meta.fileType === 'pdf' ? '檔案太大：PDF 上限為 30 MB。' : '檔案太大：圖片上限為 5 MB。', 413);
  }

  const usage = await readBucketUsage(c.env);
  if (!usage.complete) {
    fail('USAGE_UNAVAILABLE', '未能完整讀取 R2 用量，為避免超出免費額度，已暫停新增上傳。', 503);
  }
  if (declaredLength > 0 && usage.usedBytes + declaredLength > usage.thresholdBytes) {
    fail(
      'STORAGE_FULL',
      `儲存空間不足：本次上傳會超過 ${thresholdLabel(usage.thresholdBytes)} 安全閾值，已拒絕。舊檔仍可預覽、下載與刪除。`,
      409,
    );
  }

  const fs = new Firestore(c.env);
  const path = recordPath(payload.uid, payload.recordId);
  let existing: FirestoreDocument | null;
  try {
    existing = await fs.get(path);
  } catch {
    fail('METADATA_ERROR', '無法讀取 Firestore 中繼資料，請稍後再試。', 500);
  }
  if (existing) fail('ALREADY_EXISTS', '此上傳連結已使用過，請重新選擇檔案上傳。', 409);

  let buffer: ArrayBuffer;
  try {
    buffer = await c.req.arrayBuffer();
  } catch {
    fail('INVALID_REQUEST', '無法讀取上傳內容。');
  }
  if (buffer.byteLength === 0) fail('INVALID_REQUEST', '上傳檔案是空的。');
  if (buffer.byteLength > maxBytes) {
    fail('FILE_TOO_LARGE', meta.fileType === 'pdf' ? '檔案太大：PDF 上限為 30 MB。' : '檔案太大：圖片上限為 5 MB。', 413);
  }
  if (usage.usedBytes + buffer.byteLength > usage.thresholdBytes) {
    fail(
      'STORAGE_FULL',
      `儲存空間不足：本次上傳會超過 ${thresholdLabel(usage.thresholdBytes)} 安全閾值，已拒絕。舊檔仍可預覽、下載與刪除。`,
      409,
    );
  }
  if (!matchesMagic(meta.fileType, new Uint8Array(buffer))) {
    fail('UNSUPPORTED_FILE', '檔案內容與宣稱的類型不符，已拒絕上傳。', 415);
  }

  try {
    await bucket(c.env).put(payload.key, buffer, {
      httpMetadata: {
        contentType: meta.contentType,
        cacheControl: 'private, no-store, max-age=0',
      },
      customMetadata: {
        uid: payload.uid,
        recordId: payload.recordId,
        fileType: meta.fileType,
      },
    });
  } catch {
    fail('R2_ERROR', 'R2 請求失敗：寫入檔案失敗，請稍後再試。', 502);
  }

  const now = new Date();
  const record: Record<string, unknown> = {
    userId: payload.uid,
    subjectId: meta.subjectId,
    subjectName: meta.subjectName,
    uploadDate: meta.uploadDate,
    title: meta.title,
    tags: meta.tags,
    notes: meta.notes,
    r2Key: payload.key,
    fileType: meta.fileType,
    fileName: meta.fileName,
    contentType: meta.contentType,
    sizeBytes: buffer.byteLength,
    createdAt: now,
    updatedAt: now,
  };
  if (meta.width) record.width = meta.width;
  if (meta.height) record.height = meta.height;

  try {
    await fs.patch(path, record);
  } catch {
    // Do not leave an R2 object that Firestore cannot list or the owner cannot
    // delete through the UI.
    await bucket(c.env).delete(payload.key).catch(() => undefined);
    fail('METADATA_ERROR', '檔案已寫入 R2，但 Firestore 中繼資料寫入失敗；已嘗試清除暫存檔案，請重試。', 500);
  }

  return c.json({
    ok: true,
    record: {
      id: payload.recordId,
      ...record,
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
    },
  });
});

libraryRoutes.post('/records/:recordId/thumbnail/presign', async (c) => {
  const user = await requireUser(c);
  const recordId = c.req.param('recordId');
  if (!validRecordId(recordId)) fail('INVALID_REQUEST', 'recordId 格式不正確。');

  const raw = asRecord(await readBody<unknown>(c));
  const meta = normalizeThumbnailMeta(asRecord(raw.meta));
  const fs = new Firestore(c.env);
  const path = recordPath(user.uid, recordId);

  let document: FirestoreDocument | null;
  try {
    document = await fs.get(path);
  } catch {
    fail('METADATA_ERROR', '無法讀取 Firestore 中繼資料，請稍後再試。', 500);
  }
  if (!document) fail('NOT_FOUND', '找不到這筆錯題紀錄。', 404);
  const data = fromFields(document.fields || {});
  if (getString(data, 'userId') !== user.uid) {
    fail('PERMISSION_DENIED', '權限不足：你只能設定自己的封面。', 403);
  }
  if (getString(data, 'fileType') !== 'pdf') {
    fail('INVALID_REQUEST', '只有 PDF 紀錄可以設定封面圖。');
  }

  const existingThumbKey = getString(data, 'thumbnailKey');
  const key = thumbnailKeyForRecord(user.uid, recordId, data, meta.source);
  if (!key) {
    fail('ALREADY_EXISTS', '此 PDF 已使用手動封面，自動封面不會覆蓋。', 409);
  }
  const oldThumbBytes =
    existingThumbKey && ownsLibraryKey(user.uid, existingThumbKey)
      ? getNumber(data, 'thumbnailSizeBytes', 0)
      : 0;
  const usage = await readBucketUsage(c.env);
  if (!usage.complete) {
    fail('USAGE_UNAVAILABLE', '未能完整讀取 R2 用量，為避免超出免費額度，已暫停封面寫入。', 503);
  }
  if (usage.usedBytes >= usage.thresholdBytes) {
    fail(
      'STORAGE_FULL',
      `儲存空間已達上限：R2 用量已達 ${thresholdLabel(usage.thresholdBytes)} 上傳閾值，封面圖已停止更新；舊檔仍可預覽、下載與刪除。`,
      409,
    );
  }
  if (usage.usedBytes - oldThumbBytes + meta.sizeBytes > usage.thresholdBytes) {
    fail(
      'STORAGE_FULL',
      `儲存空間不足：本次封面更新會超過 ${thresholdLabel(usage.thresholdBytes)} 安全閾值，已拒絕。`,
      409,
    );
  }

  const expiresAt = new Date(Date.now() + SIGNED_URL_TTL_SECONDS * 1000).toISOString();
  const token = await signToken(c.env, {
    purpose: 'thumbnail',
    uid: user.uid,
    key,
    recordId,
    contentType: meta.contentType,
    source: meta.source,
  });
  const url = `${new URL(c.req.url).origin}/api/library/thumbnail/upload?token=${encodeURIComponent(token)}`;
  return c.json({
    ok: true,
    upload: { url, key, recordId, method: 'PUT', expiresAt, maxBytes: MAX_THUMBNAIL_BYTES },
    usage,
  });
});

libraryRoutes.put('/thumbnail/upload', async (c) => {
  const token = c.req.query('token') || '';
  const payload = await verifyToken<ThumbnailTokenPayload>(c.env, token, 'thumbnail');
  const ownPrefix = `users/${payload.uid}/library/${payload.recordId}.`;
  if (
    !validRecordId(payload.recordId) ||
    !ownsLibraryKey(payload.uid, payload.key) ||
    !payload.key.startsWith(ownPrefix)
  ) {
    fail('PERMISSION_DENIED', '權限不足：封面路徑不屬於此使用者。', 403);
  }

  const maxBytes = MAX_THUMBNAIL_BYTES;
  const declaredLength = Number(c.req.header('content-length') || 0);
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    fail('FILE_TOO_LARGE', '封面圖太大：上限 512 KB。', 413);
  }

  const fs = new Firestore(c.env);
  const path = recordPath(payload.uid, payload.recordId);
  let document: FirestoreDocument | null;
  try {
    document = await fs.get(path);
  } catch {
    fail('METADATA_ERROR', '無法讀取 Firestore 中繼資料，請稍後再試。', 500);
  }
  if (!document) fail('NOT_FOUND', '找不到這筆錯題紀錄。', 404);
  const data = fromFields(document.fields || {});
  if (getString(data, 'userId') !== payload.uid) {
    fail('PERMISSION_DENIED', '權限不足：你只能設定自己的封面。', 403);
  }
  if (getString(data, 'fileType') !== 'pdf') {
    fail('INVALID_REQUEST', '只有 PDF 紀錄可以設定封面圖。');
  }

  const existingThumbKey = getString(data, 'thumbnailKey');
  const expectedKey = thumbnailKeyForRecord(
    payload.uid,
    payload.recordId,
    data,
    payload.source,
  );
  if (!expectedKey) {
    fail('ALREADY_EXISTS', '此 PDF 已使用手動封面，自動封面不會覆蓋。', 409);
  }
  if (payload.key !== expectedKey) {
    fail('INVALID_REQUEST', '封面設定已變更，請重新選擇封面圖。', 409);
  }
  const oldThumbBytes =
    existingThumbKey && ownsLibraryKey(payload.uid, existingThumbKey)
      ? getNumber(data, 'thumbnailSizeBytes', 0)
      : 0;

  const usage = await readBucketUsage(c.env);
  if (!usage.complete) {
    fail('USAGE_UNAVAILABLE', '未能完整讀取 R2 用量，為避免超出免費額度，已暫停封面寫入。', 503);
  }
  if (usage.usedBytes >= usage.thresholdBytes) {
    fail(
      'STORAGE_FULL',
      `儲存空間已達上限：R2 用量已達 ${thresholdLabel(usage.thresholdBytes)} 上傳閾值，封面圖已停止更新；舊檔仍可預覽、下載與刪除。`,
      409,
    );
  }
  if (declaredLength > 0 && usage.usedBytes - oldThumbBytes + declaredLength > usage.thresholdBytes) {
    fail(
      'STORAGE_FULL',
      `儲存空間不足：本次封面更新會超過 ${thresholdLabel(usage.thresholdBytes)} 安全閾值，已拒絕。`,
      409,
    );
  }

  let buffer: ArrayBuffer;
  try {
    buffer = await c.req.arrayBuffer();
  } catch {
    fail('INVALID_REQUEST', '無法讀取封面內容。');
  }
  if (buffer.byteLength === 0) fail('INVALID_REQUEST', '封面檔案是空的。');
  if (buffer.byteLength > maxBytes) {
    fail('FILE_TOO_LARGE', '封面圖太大：上限 512 KB。', 413);
  }
  if (!matchesMagic('image', new Uint8Array(buffer))) {
    fail('UNSUPPORTED_FILE', '封面內容不是 JPG / PNG / WebP 圖片。', 415);
  }
  if (usage.usedBytes - oldThumbBytes + buffer.byteLength > usage.thresholdBytes) {
    fail(
      'STORAGE_FULL',
      `儲存空間不足：本次封面更新會超過 ${thresholdLabel(usage.thresholdBytes)} 安全閾值，已拒絕。`,
      409,
    );
  }

  try {
    await bucket(c.env).put(payload.key, buffer, {
      httpMetadata: {
        contentType: payload.contentType,
        cacheControl: 'private, no-store, max-age=0',
      },
      customMetadata: {
        uid: payload.uid,
        recordId: payload.recordId,
        kind: 'thumbnail',
        source: payload.source,
      },
    });
  } catch {
    fail('R2_ERROR', 'R2 請求失敗：寫入封面失敗，請稍後再試。', 502);
  }

  const now = new Date();
  try {
    await fs.patch(
      path,
      {
        thumbnailKey: payload.key,
        thumbnailContentType: payload.contentType,
        thumbnailSizeBytes: buffer.byteLength,
        thumbnailUpdatedAt: now,
        thumbnailSource: payload.source,
      },
      {
        exists: true,
        // An in-flight auto cover must not win over a manual cover written
        // after this request read the document.
        ...(payload.source === 'pdf-first-page' && document.updateTime
          ? { updateTime: document.updateTime }
          : {}),
      },
    );
  } catch {
    const current = await fs.get(path).catch(() => null);
    if (!current) {
      await bucket(c.env).delete(payload.key).catch(() => undefined);
    } else {
      const currentKey = getString(fromFields(current.fields || {}), 'thumbnailKey');
      if (currentKey !== payload.key && payload.source === 'pdf-first-page') {
        await bucket(c.env).delete(payload.key).catch(() => undefined);
      }
    }
    fail('METADATA_ERROR', '封面已寫入 R2，但 Firestore 中繼資料更新失敗，請重試。', 500);
  }

  if (existingThumbKey && existingThumbKey !== payload.key) {
    await bucket(c.env).delete(existingThumbKey).catch(() => undefined);
  }

  return c.json({
    ok: true,
    thumbnail: {
      recordId: payload.recordId,
      thumbnailKey: payload.key,
      thumbnailContentType: payload.contentType,
      thumbnailSizeBytes: buffer.byteLength,
      thumbnailUpdatedAt: now.toISOString(),
      thumbnailSource: payload.source,
    },
  });
});

libraryRoutes.post('/sign-read', async (c) => {
  const user = await requireUser(c);
  const body = asRecord(await readBody<unknown>(c));
  const records = body.records;
  if (!Array.isArray(records) || records.length === 0) {
    fail('INVALID_REQUEST', '缺少要簽名的檔案清單。');
  }
  if (records.length > 100) fail('INVALID_REQUEST', '一次最多簽名 100 個檔案。');

  const expiresAt = new Date(Date.now() + SIGNED_URL_TTL_SECONDS * 1000).toISOString();
  const urls: { recordId: string; url: string; expiresAt: string }[] = [];
  for (const item of records) {
    const record = asRecord(item);
    const recordId = text(record.recordId, 80);
    const key = text(record.r2Key, 512);
    if (
      !validRecordId(recordId) ||
      !ownsLibraryKey(user.uid, key) ||
      !key.startsWith(`users/${user.uid}/library/${recordId}.`)
    ) {
      fail('PERMISSION_DENIED', '權限不足：你只能存取自己 userId 路徑下的檔案。', 403);
    }
    const fileType: LibraryFileType = text(record.fileType, 10) === 'pdf' ? 'pdf' : 'image';
    const fileName = safeFileName(record.fileName);
    const contentType = contentTypeFor({
      fileType,
      contentType: text(record.contentType, 80),
    });
    const disposition = record.download === true ? 'attachment' : 'inline';
    const token = await signToken(c.env, {
      purpose: 'read',
      uid: user.uid,
      key,
      recordId,
      fileName,
      contentType,
      disposition,
    });
    urls.push({
      recordId,
      url: `${new URL(c.req.url).origin}/api/library/file?token=${encodeURIComponent(token)}`,
      expiresAt,
    });
  }
  return c.json({ ok: true, urls });
});

libraryRoutes.on(['GET', 'HEAD'], '/file', async (c) => {
  const payload = await verifyToken<ReadTokenPayload>(c.env, c.req.query('token') || '', 'read');
  if (!ownsLibraryKey(payload.uid, payload.key)) {
    fail('PERMISSION_DENIED', '權限不足：你只能讀取自己 userId 路徑下的檔案。', 403);
  }
  const r2 = bucket(c.env);
  const baseType = payload.contentType || 'application/octet-stream';

  if (c.req.method === 'HEAD') {
    let head: R2Object | null;
    try {
      head = await r2.head(payload.key);
    } catch {
      fail('R2_ERROR', 'R2 請求失敗：無法讀取檔案資訊，請稍後再試。', 502);
    }
    if (!head) fail('NOT_FOUND', '找不到檔案，可能已被刪除。', 404);
    const headers = fileHeaders(
      payload.contentType || head.httpMetadata?.contentType || 'application/octet-stream',
      payload.disposition,
      payload.fileName,
    );
    applyFileCors(headers, c.env, c.req.header('origin'));
    headers.set('Content-Length', String(head.size));
    return new Response(null, { status: 200, headers });
  }

  const rangeHeader = c.req.header('range');
  if (rangeHeader) {
    const range = parseRangeHeader(rangeHeader);
    let object: R2ObjectBody | null;
    try {
      object = await r2.get(payload.key, { range });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const head = await r2.head(payload.key).catch(() => null);
      if (!head) fail('NOT_FOUND', '找不到檔案，可能已被刪除。', 404);
      if (/not satisfiable/i.test(message)) {
        fail('INVALID_REQUEST', 'Range 超出檔案大小。', 416);
      }
      fail('R2_ERROR', 'R2 請求失敗：無法讀取檔案內容，請稍後再試。', 502);
    }
    if (!object) fail('NOT_FOUND', '找不到檔案，可能已被刪除。', 404);

    const headers = fileHeaders(
      payload.contentType || object.httpMetadata?.contentType || baseType,
      payload.disposition,
      payload.fileName,
    );
    applyFileCors(headers, c.env, c.req.header('origin'));
    const actual = object.range;
    const actualOffset = actual && 'offset' in actual ? actual.offset : undefined;
    const actualLength = actual && 'length' in actual ? actual.length : undefined;
    if (typeof actualOffset !== 'number' || typeof actualLength !== 'number') {
      headers.set('Content-Length', String(object.size));
      return new Response(object.body, { status: 200, headers });
    }
    headers.set('Content-Range', `bytes ${actualOffset}-${actualOffset + actualLength - 1}/${object.size}`);
    headers.set('Content-Length', String(actualLength));
    return new Response(object.body, { status: 206, headers });
  }

  let object: R2ObjectBody | null;
  try {
    object = await r2.get(payload.key);
  } catch {
    fail('R2_ERROR', 'R2 請求失敗：無法讀取檔案內容，請稍後再試。', 502);
  }
  if (!object) fail('NOT_FOUND', '找不到檔案，可能已被刪除。', 404);
  const headers = fileHeaders(
    payload.contentType || object.httpMetadata?.contentType || baseType,
    payload.disposition,
    payload.fileName,
  );
  applyFileCors(headers, c.env, c.req.header('origin'));
  headers.set('Content-Length', String(object.size));
  return new Response(object.body, { status: 200, headers });
});

libraryRoutes.delete('/records/:recordId', async (c) => {
  const user = await requireUser(c);
  const recordId = c.req.param('recordId');
  if (!validRecordId(recordId)) fail('INVALID_REQUEST', 'recordId 格式不正確。');

  const fs = new Firestore(c.env);
  const path = recordPath(user.uid, recordId);
  let document: FirestoreDocument | null;
  try {
    document = await fs.get(path);
  } catch {
    fail('METADATA_ERROR', '無法讀取 Firestore 中繼資料，請稍後再試。', 500);
  }
  if (!document) fail('NOT_FOUND', '找不到這筆錯題紀錄。', 404);

  const data = fromFields(document.fields || {});
  if (getString(data, 'userId') !== user.uid) {
    fail('PERMISSION_DENIED', '權限不足：你只能刪除自己的錯題檔案。', 403);
  }
  const key = getString(data, 'r2Key');
  if (!ownsLibraryKey(user.uid, key) || !key.startsWith(`users/${user.uid}/library/${recordId}.`)) {
    fail('PERMISSION_DENIED', '權限不足：檔案路徑不屬於此使用者。', 403);
  }
  const thumbnailKey = getString(data, 'thumbnailKey');
  if (
    thumbnailKey &&
    (!ownsLibraryKey(user.uid, thumbnailKey) ||
      !thumbnailKey.startsWith(`users/${user.uid}/library/${recordId}.`))
  ) {
    fail('PERMISSION_DENIED', '權限不足：封面路徑不屬於此使用者。', 403);
  }
  const keysToDelete = Array.from(
    new Set([key, ...thumbnailKeysForDelete(user.uid, recordId, thumbnailKey)]),
  );

  try {
    await bucket(c.env).delete(keysToDelete);
  } catch {
    fail('R2_ERROR', 'R2 請求失敗：刪除檔案失敗，請稍後再試。', 502);
  }
  try {
    await fs.delete(path);
  } catch {
    fail('METADATA_ERROR', '檔案已刪除，但 Firestore 紀錄刪除失敗；請再按一次刪除以清理紀錄。', 500);
  }
  return c.json({ ok: true });
});

libraryRoutes.onError((error, c) => {
  if (error instanceof LibraryError) {
    return c.json({ error: { code: error.code, message: error.message } }, error.status);
  }
  return c.json(
    { error: { code: 'INTERNAL_ERROR', message: '錯題／筆記庫發生未預期的錯誤，請稍後再試。' } },
    500,
  );
});

export { libraryRoutes };

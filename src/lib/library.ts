import type { User } from 'firebase/auth';
import {
  collection,
  onSnapshot,
  Timestamp,
  type DocumentData,
} from 'firebase/firestore';
import { db } from './firebase';

/**
 * Client for the private Cloudflare R2 mistake / notes library.
 *
 * Firestore stores metadata under users/{uid}/library/{recordId}; R2 stores the
 * bytes. This file only ever talks to the Worker for usage checks, short-lived
 * signed URLs, uploads and deletes. No permanent R2 URL is ever generated.
 */

const rawWorkerUrl = import.meta.env.VITE_LIBRARY_WORKER_URL as string | undefined;

export const LIBRARY_WORKER_URL = (rawWorkerUrl || '').trim().replace(/\/+$/, '');
export const LIBRARY_WORKER_CONFIGURED = Boolean(LIBRARY_WORKER_URL);

export const R2_FREE_LIMIT_BYTES = 10 * 1024 ** 3;
export const R2_DEFAULT_THRESHOLD_BYTES = Math.floor(R2_FREE_LIMIT_BYTES * 0.9);
export const MAX_IMAGE_UPLOAD_BYTES = 5 * 1024 * 1024;
export const MAX_PDF_UPLOAD_BYTES = 30 * 1024 * 1024;
export const MAX_LIBRARY_UPLOAD_BYTES = MAX_PDF_UPLOAD_BYTES;
export const TARGET_IMAGE_BYTES = 2 * 1024 * 1024;

const MAX_IMAGE_LONG_EDGE = 2400;
const MIN_IMAGE_LONG_EDGE = 1400;
const MAX_SOURCE_IMAGE_BYTES = 80 * 1024 * 1024;

export type LibraryFileType = 'image' | 'pdf';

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
  | 'INTERNAL_ERROR'
  | 'WORKER_NOT_CONFIGURED'
  | 'WORKER_UNREACHABLE'
  | 'WORKER_ERROR'
  | 'FIRESTORE_ERROR'
  | 'COMPRESSION_ERROR';

export class LibraryError extends Error {
  constructor(
    public readonly code: LibraryErrorCode,
    message: string,
    public readonly status = 0,
  ) {
    super(message);
    this.name = 'LibraryError';
  }
}

export interface LibraryUsage {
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

export interface LibraryRecord {
  id: string;
  userId: string;
  subjectId: string;
  subjectName: string;
  uploadDate: string;
  title: string;
  tags: string[];
  notes: string;
  r2Key: string;
  fileType: LibraryFileType;
  fileName: string;
  contentType: string;
  sizeBytes: number;
  width?: number;
  height?: number;
  createdAt: string;
  updatedAt: string;
}

export interface LibraryUploadMetadata {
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

export interface UploadTicket {
  url: string;
  key: string;
  recordId: string;
  method: string;
  expiresAt: string;
  maxBytes: number;
}

export interface SignedReadUrl {
  recordId: string;
  url: string;
  expiresAt: string;
}

export interface PreparedLibraryFile {
  blob: Blob;
  fileName: string;
  fileType: LibraryFileType;
  contentType: string;
  sizeBytes: number;
  width?: number;
  height?: number;
  originalBytes: number;
  compressed: boolean;
}

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function asNumber(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function asTags(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string');
}

function isoFrom(value: unknown): string {
  if (value instanceof Timestamp) return value.toDate().toISOString();
  if (typeof value === 'string') return value;
  return '';
}

function recordFromData(id: string, data: DocumentData): LibraryRecord {
  return {
    id,
    userId: asString(data.userId),
    subjectId: asString(data.subjectId),
    subjectName: asString(data.subjectName),
    uploadDate: asString(data.uploadDate),
    title: asString(data.title, '未命名筆記'),
    tags: asTags(data.tags),
    notes: asString(data.notes),
    r2Key: asString(data.r2Key),
    fileType: data.fileType === 'pdf' ? 'pdf' : 'image',
    fileName: asString(data.fileName, 'file'),
    contentType: asString(data.contentType, 'application/octet-stream'),
    sizeBytes: asNumber(data.sizeBytes),
    width: asNumber(data.width) || undefined,
    height: asNumber(data.height) || undefined,
    createdAt: isoFrom(data.createdAt),
    updatedAt: isoFrom(data.updatedAt),
  };
}

function firestoreError(error: unknown): LibraryError {
  const code = (error as { code?: string } | null)?.code || '';
  if (code === 'permission-denied') {
    return new LibraryError(
      'PERMISSION_DENIED',
      '權限不足：你只能讀取自己 userId 路徑下的錯題紀錄。請確認已發布最新 Firestore rules。',
    );
  }
  if (code === 'unavailable' || code === 'deadline-exceeded') {
    return new LibraryError('FIRESTORE_ERROR', '無法連接 Firestore，請檢查網絡後再試。');
  }
  return new LibraryError('FIRESTORE_ERROR', '讀取錯題紀錄失敗，請稍後再試。');
}

/** Realtime metadata subscription; the component filters/sorts locally. */
export function subscribeLibraryRecords(
  uid: string,
  onChange: (records: LibraryRecord[]) => void,
  onError: (error: LibraryError) => void,
): () => void {
  if (!db) {
    onError(new LibraryError('FIRESTORE_ERROR', 'Firebase 尚未設定。'));
    return () => undefined;
  }
  return onSnapshot(
    collection(db, 'users', uid, 'library'),
    (snapshot) => {
      onChange(snapshot.docs.map((item) => recordFromData(item.id, item.data())));
    },
    (error) => onError(firestoreError(error)),
  );
}

async function authorizationHeader(user: User): Promise<Record<string, string>> {
  if (!user) {
    throw new LibraryError('UNAUTHENTICATED', '請先用 Firebase 登入，再使用錯題／筆記庫。', 401);
  }
  return { Authorization: `Bearer ${await user.getIdToken()}` };
}

async function errorFromResponse(response: Response): Promise<LibraryError> {
  try {
    const payload = (await response.json()) as { error?: unknown };
    const raw = payload?.error;
    if (raw && typeof raw === 'object') {
      const value = raw as { code?: unknown; message?: unknown };
      const code = typeof value.code === 'string' ? (value.code as LibraryErrorCode) : 'WORKER_ERROR';
      const message = typeof value.message === 'string' ? value.message : `Worker 請求失敗（${response.status}）。`;
      return new LibraryError(code, message, response.status);
    }
    if (typeof raw === 'string' && raw) return new LibraryError('WORKER_ERROR', raw, response.status);
  } catch {
    // Fall through to the generic HTTP error below.
  }
  return new LibraryError('WORKER_ERROR', `Worker 請求失敗（${response.status}）。`, response.status);
}

interface RequestOptions {
  method?: string;
  body?: unknown;
}

async function requestJson<T>(user: User, path: string, options: RequestOptions = {}): Promise<T> {
  if (!LIBRARY_WORKER_URL) {
    throw new LibraryError(
      'WORKER_NOT_CONFIGURED',
      '尚未設定 VITE_LIBRARY_WORKER_URL，錯題／筆記庫無法連接 Cloudflare Worker。',
    );
  }

  const auth = await authorizationHeader(user);
  const headers: Record<string, string> = { ...auth };
  let body: string | undefined;
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(options.body);
  }

  let response: Response;
  try {
    response = await fetch(`${LIBRARY_WORKER_URL}${path}`, {
      method: options.method || 'GET',
      headers,
      body,
    });
  } catch {
    throw new LibraryError('WORKER_UNREACHABLE', '無法連接 Cloudflare Worker；請檢查網絡、Worker 部署及 APP_ORIGIN CORS 設定。');
  }
  if (!response.ok) throw await errorFromResponse(response);
  return (await response.json()) as T;
}

export async function fetchLibraryUsage(user: User): Promise<LibraryUsage> {
  const payload = await requestJson<{ ok: boolean; usage: LibraryUsage }>(user, '/api/library/usage');
  return payload.usage;
}

export async function presignLibraryUpload(
  user: User,
  meta: LibraryUploadMetadata,
): Promise<{ upload: UploadTicket; usage: LibraryUsage }> {
  return requestJson<{ ok: boolean; upload: UploadTicket; usage: LibraryUsage }>(
    user,
    '/api/library/presign-upload',
    { method: 'POST', body: { meta } },
  );
}

/** PUT the prepared bytes to the short-lived, Worker-signed upload URL. */
export async function uploadPreparedLibraryFile(
  ticket: UploadTicket,
  prepared: PreparedLibraryFile,
): Promise<void> {
  if (!LIBRARY_WORKER_URL) {
    throw new LibraryError('WORKER_NOT_CONFIGURED', '尚未設定 VITE_LIBRARY_WORKER_URL。');
  }
  let response: Response;
  try {
    response = await fetch(ticket.url, {
      method: ticket.method || 'PUT',
      headers: { 'Content-Type': prepared.contentType },
      body: prepared.blob,
    });
  } catch {
    throw new LibraryError('WORKER_UNREACHABLE', '上傳時無法連接 Cloudflare Worker；請檢查網絡、Worker 部署及 APP_ORIGIN CORS 設定後重試。');
  }
  if (!response.ok) throw await errorFromResponse(response);
}

export async function signLibraryReadUrls(
  user: User,
  records: LibraryRecord[],
  download = false,
): Promise<SignedReadUrl[]> {
  if (records.length === 0) return [];
  const urls: SignedReadUrl[] = [];
  // The Worker caps one request at 100 records; chunk larger thumbnail sets.
  for (let offset = 0; offset < records.length; offset += 100) {
    const chunk = records.slice(offset, offset + 100);
    const payload = await requestJson<{ ok: boolean; urls: SignedReadUrl[] }>(
      user,
      '/api/library/sign-read',
      {
        method: 'POST',
        body: {
          records: chunk.map((record) => ({
            recordId: record.id,
            r2Key: record.r2Key,
            fileType: record.fileType,
            fileName: record.fileName,
            contentType: record.contentType,
            download,
          })),
        },
      },
    );
    urls.push(...payload.urls);
  }
  return urls;
}

export async function deleteLibraryRecord(user: User, recordId: string): Promise<void> {
  await requestJson<{ ok: boolean }>(
    user,
    `/api/library/records/${encodeURIComponent(recordId)}`,
    { method: 'DELETE' },
  );
}

function canvasToBlob(canvas: HTMLCanvasElement, type: string, quality: number): Promise<Blob | null> {
  return new Promise((resolve) => canvas.toBlob(resolve, type, quality));
}

async function loadBitmap(file: File): Promise<ImageBitmap> {
  try {
    return await createImageBitmap(file, { imageOrientation: 'from-image' });
  } catch {
    return createImageBitmap(file);
  }
}

/**
 * Compress an image before upload. Text clarity comes first: keep up to 2400px
 * on the long edge and start at WebP quality 0.92, only reducing quality/size
 * until the file is comfortably below the 2 MB target. PDFs are never touched.
 */
export async function prepareLibraryFile(file: File): Promise<PreparedLibraryFile> {
  const lowerName = file.name.toLowerCase();
  const isPdf = file.type === 'application/pdf' || lowerName.endsWith('.pdf');
  if (isPdf) {
    if (file.size > MAX_PDF_UPLOAD_BYTES) {
      throw new LibraryError('FILE_TOO_LARGE', '檔案太大：PDF 上限為 30 MB。', 413);
    }
    if (file.size === 0) throw new LibraryError('INVALID_REQUEST', 'PDF 是空的。');
    return {
      blob: file,
      fileName: file.name,
      fileType: 'pdf',
      contentType: 'application/pdf',
      sizeBytes: file.size,
      originalBytes: file.size,
      compressed: false,
    };
  }

  if (!file.type.startsWith('image/')) {
    throw new LibraryError('UNSUPPORTED_FILE', '只支援圖片（手寫錯題、筆記）與 PDF 檔案。', 415);
  }
  if (file.size > MAX_SOURCE_IMAGE_BYTES) {
    throw new LibraryError('FILE_TOO_LARGE', '圖片原檔太大（上限 80 MB），請先縮小後再上傳。', 413);
  }

  let bitmap: ImageBitmap;
  try {
    bitmap = await loadBitmap(file);
  } catch {
    throw new LibraryError('COMPRESSION_ERROR', '無法讀取這張圖片，請先轉成 JPG / PNG / WebP。');
  }

  try {
    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d');
    if (!context) throw new LibraryError('COMPRESSION_ERROR', '此瀏覽器不支援圖片壓縮。');

    // Pick the best format the browser can actually encode.
    const webpSupport = canvas.toDataURL('image/webp').startsWith('data:image/webp');
    const outputType = webpSupport ? 'image/webp' : 'image/jpeg';
    const extension = webpSupport ? 'webp' : 'jpg';

    let longEdge = MAX_IMAGE_LONG_EDGE;
    let quality = 0.92;
    let blob: Blob | null = null;
    let outWidth = bitmap.width;
    let outHeight = bitmap.height;

    for (let attempt = 0; attempt < 10; attempt += 1) {
      const scale = Math.min(1, longEdge / Math.max(bitmap.width, bitmap.height));
      outWidth = Math.max(1, Math.round(bitmap.width * scale));
      outHeight = Math.max(1, Math.round(bitmap.height * scale));
      canvas.width = outWidth;
      canvas.height = outHeight;
      context.fillStyle = '#ffffff';
      context.fillRect(0, 0, outWidth, outHeight);
      context.drawImage(bitmap, 0, 0, outWidth, outHeight);
      blob = await canvasToBlob(canvas, outputType, quality);
      if (!blob) throw new LibraryError('COMPRESSION_ERROR', '圖片壓縮失敗，請再試一次。');
      if (blob.size <= TARGET_IMAGE_BYTES) break;

      if (quality > 0.72) {
        quality -= 0.08;
      } else if (longEdge > MIN_IMAGE_LONG_EDGE) {
        longEdge = Math.max(MIN_IMAGE_LONG_EDGE, Math.round(longEdge * 0.85));
        quality = 0.84;
      } else {
        quality = Math.max(0.5, quality - 0.08);
      }
    }

    if (!blob) throw new LibraryError('COMPRESSION_ERROR', '圖片壓縮失敗，請再試一次。');
    if (blob.size > MAX_IMAGE_UPLOAD_BYTES) {
      throw new LibraryError('FILE_TOO_LARGE', '圖片太大：壓縮後仍超過 5 MB，請減少解像度或分開拍攝。', 413);
    }

    const baseName = file.name.replace(/\.[^.]+$/, '').trim().slice(0, 140) || 'image';
    return {
      blob,
      fileName: `${baseName}.${extension}`,
      fileType: 'image',
      contentType: blob.type || outputType,
      sizeBytes: blob.size,
      width: outWidth,
      height: outHeight,
      originalBytes: file.size,
      compressed: true,
    };
  } finally {
    bitmap.close();
  }
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const index = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const value = bytes / 1024 ** index;
  return `${value >= 100 || index === 0 ? Math.round(value) : value.toFixed(value >= 10 ? 1 : 2)} ${units[index]}`;
}

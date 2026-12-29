import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Subject } from '../types';
import { useApp } from '../contexts/AppContext';
import { formatDate, todayISO } from '../lib/date';
import { disposePdfWarmup, warmPdfEngine } from '../lib/pdfEngine';
import { ELECTIVE_PLACEHOLDER_ID, subjectGroups } from '../lib/subjects';
import {
  LIBRARY_WORKER_CONFIGURED,
  LibraryError,
  deleteLibraryRecord,
  fetchLibraryFileBlob,
  fetchLibraryUsage,
  formatBytes,
  prepareLibraryCover,
  prepareLibraryFile,
  presignLibraryUpload,
  renderPdfFirstPageCover,
  signLibraryReadTargets,
  signLibraryReadUrls,
  subscribeLibraryRecords,
  uploadLibraryCover,
  uploadPreparedLibraryFile,
  type LibraryReadTarget,
  type LibraryRecord,
  type LibraryThumbnailSource,
  type LibraryUsage,
  type PreparedLibraryFile,
} from '../lib/library';
import { Modal } from './Modal';
import { Icon } from './Icons';
import { PdfPreviewViewer } from './PdfPreviewViewer';
import { ZoomableImage } from './ZoomableImage';

function messageFor(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function withoutExtension(value: string): string {
  return value.replace(/\.[^.]+$/, '').trim();
}

function thumbnailVersion(record: LibraryRecord): string {
  return record.fileType === 'pdf'
    ? record.thumbnailUpdatedAt || record.thumbnailKey || ''
    : `${record.createdAt}:${record.r2Key}`;
}

function previewVersion(record: LibraryRecord): string {
  return `${record.r2Key}:${record.sizeBytes}`;
}

const TOUCH_PREVIEW_QUERY = '(max-width: 1024px), (hover: none) and (pointer: coarse)';

function parseTags(value: string): string[] {
  const seen = new Set<string>();
  const tags: string[] = [];
  for (const piece of value.split(/[,，#\n]/u)) {
    const tag = piece.trim().replace(/\s+/g, ' ').slice(0, 24);
    if (!tag) continue;
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    tags.push(tag);
    if (tags.length >= 12) break;
  }
  return tags;
}

function usageTone(usage: LibraryUsage | null): string {
  if (!usage) return '';
  if (usage.uploadsBlocked) return 'danger';
  return usage.usedBytes >= usage.warnBytes ? 'warn' : '';
}

interface PendingFile {
  file: File;
  prepared?: PreparedLibraryFile;
}

export function MistakeLibraryView() {
  const { user, cloudEnabled, data, showToast, signIn } = useApp();

  const [records, setRecords] = useState<LibraryRecord[]>([]);
  const [recordsLoading, setRecordsLoading] = useState(false);
  const [recordsError, setRecordsError] = useState('');

  const [usage, setUsage] = useState<LibraryUsage | null>(null);
  const [usageError, setUsageError] = useState('');
  const [usageLoading, setUsageLoading] = useState(false);

  const [uploadDate, setUploadDate] = useState(todayISO());
  const [subjectId, setSubjectId] = useState('');
  const [title, setTitle] = useState('');
  const [tagsInput, setTagsInput] = useState('');
  const [notes, setNotes] = useState('');
  const [pending, setPending] = useState<PendingFile[]>([]);
  const [uploading, setUploading] = useState(false);
  const [uploadProgress, setUploadProgress] = useState('');
  const [error, setError] = useState('');

  const [filterSubject, setFilterSubject] = useState('all');
  const [filterType, setFilterType] = useState<'all' | 'image' | 'pdf'>('all');
  const [search, setSearch] = useState('');
  const [sortOrder, setSortOrder] = useState<'desc' | 'asc'>('desc');
  const [touchLayout, setTouchLayout] = useState(
    () => typeof window !== 'undefined' && window.matchMedia(TOUCH_PREVIEW_QUERY).matches,
  );

  const [thumbNonce, setThumbNonce] = useState(0);
  const [thumbnailUrls, setThumbnailUrls] = useState<Record<string, string>>({});
  const [failedThumbnails, setFailedThumbnails] = useState<Record<string, string>>({});
  const thumbnailCache = useRef<Record<string, { url: string; expiresAt: number; version: string }>>({});
  const thumbnailJobsRef = useRef<Set<string>>(new Set());
  const thumbnailAttemptedRef = useRef<Set<string>>(new Set());

  const [previewRecord, setPreviewRecord] = useState<LibraryRecord | null>(null);
  const [previewUrl, setPreviewUrl] = useState('');
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewFrameLoaded, setPreviewFrameLoaded] = useState(false);
  const [pdfViewerFallback, setPdfViewerFallback] = useState(false);
  const [previewError, setPreviewError] = useState('');
  const previewUrlCache = useRef<Record<string, { url: string; expiresAt: number; version: string }>>({});
  const previewUrlPending = useRef<Record<string, Promise<string>>>({});
  const [deletingId, setDeletingId] = useState('');
  const [coverTarget, setCoverTarget] = useState<LibraryRecord | null>(null);
  const [coverUpdatingId, setCoverUpdatingId] = useState('');
  const fileInputRef = useRef<HTMLInputElement>(null);
  const coverInputRef = useRef<HTMLInputElement>(null);
  const previewRequestRef = useRef(0);

  const moduleReady = LIBRARY_WORKER_CONFIGURED && cloudEnabled && Boolean(user);

  const refreshUsage = useCallback(
    async (quiet = false) => {
      if (!user || !LIBRARY_WORKER_CONFIGURED) return;
      if (!quiet) setUsageLoading(true);
      try {
        const next = await fetchLibraryUsage(user);
        setUsage(next);
        setUsageError('');
      } catch (caught) {
        setUsageError(messageFor(caught));
      } finally {
        if (!quiet) setUsageLoading(false);
      }
    },
    [user],
  );

  useEffect(() => {
    if (!user) {
      setRecords([]);
      setRecordsError('');
      setRecordsLoading(false);
      return undefined;
    }
    setRecordsLoading(true);
    setRecordsError('');
    return subscribeLibraryRecords(
      user.uid,
      (list) => {
        setRecords(list);
        setRecordsLoading(false);
      },
      (caught) => {
        setRecordsError(caught.message);
        setRecordsLoading(false);
      },
    );
  }, [user]);

  useEffect(() => {
    const media = window.matchMedia(TOUCH_PREVIEW_QUERY);
    const update = () => setTouchLayout(media.matches);
    update();
    if (media.addEventListener) media.addEventListener('change', update);
    else media.addListener(update);
    return () => {
      if (media.removeEventListener) media.removeEventListener('change', update);
      else media.removeListener(update);
    };
  }, []);

  useEffect(() => {
    thumbnailCache.current = {};
    thumbnailJobsRef.current.clear();
    thumbnailAttemptedRef.current.clear();
    previewUrlCache.current = {};
    previewUrlPending.current = {};
    setThumbnailUrls({});
    setFailedThumbnails({});
    setPreviewRecord(null);
    setPreviewUrl('');
    setPreviewFrameLoaded(false);
    setPdfViewerFallback(false);
    setPreviewError('');
    setCoverTarget(null);
    setCoverUpdatingId('');
  }, [user?.uid]);

  useEffect(() => {
    if (!user || !LIBRARY_WORKER_CONFIGURED) return undefined;
    void refreshUsage();
    const tick = () => {
      if (document.visibilityState === 'visible') void refreshUsage(true);
    };
    const timer = window.setInterval(tick, 60_000);
    window.addEventListener('focus', tick);
    document.addEventListener('visibilitychange', tick);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', tick);
      document.removeEventListener('visibilitychange', tick);
    };
  }, [refreshUsage, user]);

  /**
   * Sign thumbnail URLs for images and for PDFs that already have a cached
   * first-page cover. URLs last one hour, so renew them at 45 minutes instead
   * of asking for a permanent public link.
   */
  useEffect(() => {
    if (!user || !LIBRARY_WORKER_CONFIGURED) return undefined;
    const entries: { record: LibraryRecord; target: LibraryReadTarget; version: string }[] = [];
    for (const record of records) {
      if (record.fileType === 'image') {
        entries.push({
          record,
          version: thumbnailVersion(record),
          target: {
            recordId: record.id,
            r2Key: record.r2Key,
            fileType: 'image',
            fileName: record.fileName,
            contentType: record.contentType,
          },
        });
      } else if (record.fileType === 'pdf' && record.thumbnailKey) {
        entries.push({
          record,
          version: thumbnailVersion(record),
          target: {
            recordId: record.id,
            r2Key: record.thumbnailKey,
            fileType: 'image',
            fileName: `${record.fileName} cover`,
            contentType: record.thumbnailContentType || 'image/webp',
          },
        });
      }
    }

    const validIds = new Set(records.map((record) => record.id));
    const pruned = { ...thumbnailCache.current };
    let removed = false;
    for (const id of Object.keys(pruned)) {
      if (!validIds.has(id)) {
        delete pruned[id];
        removed = true;
      }
    }
    if (removed) thumbnailCache.current = pruned;

    if (entries.length === 0) {
      setThumbnailUrls({});
      return undefined;
    }
    const now = Date.now();
    const needed = entries.filter(({ record, version }) => {
      const cached = thumbnailCache.current[record.id];
      return !cached || cached.version !== version || cached.expiresAt - now < 5 * 60 * 1000;
    });
    if (needed.length === 0) return undefined;

    let cancelled = false;
    let timer = 0;
    void (async () => {
      try {
        const urls = await signLibraryReadTargets(
          user,
          needed.map((entry) => entry.target),
          false,
        );
        if (cancelled) return;
        const next = { ...thumbnailCache.current };
        const versionById = new Map(needed.map((entry) => [entry.record.id, entry.version]));
        for (const item of urls) {
          next[item.recordId] = {
            url: item.url,
            expiresAt: Date.parse(item.expiresAt) || Date.now() + 55 * 60 * 1000,
            version: versionById.get(item.recordId) || '',
          };
        }
        thumbnailCache.current = next;
        const visible: Record<string, string> = {};
        for (const entry of entries) {
          const cached = next[entry.record.id];
          if (cached) visible[entry.record.id] = cached.url;
        }
        setThumbnailUrls(visible);
        timer = window.setTimeout(() => {
          if (!cancelled) setThumbNonce((value) => value + 1);
        }, 45 * 60 * 1000);
      } catch {
        // Thumbnails are best-effort; opening a record signs a fresh URL.
      }
    })();
    return () => {
      cancelled = true;
      if (timer) window.clearTimeout(timer);
    };
  }, [records, thumbNonce, user]);

  /**
   * Warm the signed URL cache for the most recent PDFs. This is one small
   * Worker request (no file bytes); a tap on mobile can then open the preview
   * without waiting for a separate signing round-trip.
   */
  useEffect(() => {
    if (!user || !LIBRARY_WORKER_CONFIGURED) return undefined;
    const candidates = records
      .filter((record) => record.fileType === 'pdf')
      .slice()
      .sort(
        (a, b) =>
          b.uploadDate.localeCompare(a.uploadDate) || b.createdAt.localeCompare(a.createdAt),
      )
      .slice(0, 12)
      .filter((record) => {
        const version = previewVersion(record);
        const cached = previewUrlCache.current[record.id];
        if (cached && cached.version === version && cached.expiresAt > Date.now() + 5 * 60 * 1000) {
          return false;
        }
        return !previewUrlPending.current[`${record.id}:${version}`];
      });
    if (candidates.length === 0) return undefined;

    let cancelled = false;
    void (async () => {
      try {
        const urls = await signLibraryReadUrls(user, candidates, false);
        if (cancelled) return;
        for (const item of urls) {
          const record = candidates.find((candidate) => candidate.id === item.recordId);
          if (!record) continue;
          previewUrlCache.current[record.id] = {
            url: item.url,
            expiresAt: Date.parse(item.expiresAt) || Date.now() + 55 * 60 * 1000,
            version: previewVersion(record),
          };
        }
      } catch {
        // Opening a card still signs on demand if this warm-up fails.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [records, user]);

  /** Warm PDFium while the user browses PDF cards; only when a PDF exists. */
  useEffect(() => {
    if (!user || !LIBRARY_WORKER_CONFIGURED) return undefined;
    if (!records.some((record) => record.fileType === 'pdf')) return undefined;
    const timer = window.setTimeout(() => {
      void warmPdfEngine();
    }, 500);
    return () => {
      window.clearTimeout(timer);
    };
  }, [records, user]);

  useEffect(
    () => () => {
      disposePdfWarmup();
    },
    [],
  );

  const subjectChoices = useMemo<Subject[]>(() => {
    const map = new Map<string, Subject>();
    for (const subject of data.subjects) map.set(subject.id, subject);
    for (const record of records) {
      if (!record.subjectId || map.has(record.subjectId)) continue;
      map.set(record.subjectId, {
        id: record.subjectId,
        name: record.subjectName || record.subjectId,
        category: 'ELECTIVE',
        custom: true,
      });
    }
    return Array.from(map.values());
  }, [data.subjects, records]);

  const uploadSubjectGroups = useMemo(() => subjectGroups(data.subjects), [data.subjects]);
  const filterSubjectGroups = useMemo(
    () =>
      subjectGroups(
        subjectChoices,
        records.some((record) => record.subjectId === ELECTIVE_PLACEHOLDER_ID),
      ),
    [records, subjectChoices],
  );

  const filtered = useMemo(() => {
    const query = search.trim().toLowerCase();
    return records
      .filter((record) => {
        if (filterSubject === '__none__') {
          if (record.subjectId) return false;
        } else if (filterSubject !== 'all' && record.subjectId !== filterSubject) {
          return false;
        }
        if (filterType !== 'all' && record.fileType !== filterType) return false;
        if (!query) return true;
        return (
          record.title.toLowerCase().includes(query) ||
          record.notes.toLowerCase().includes(query) ||
          record.tags.some((tag) => tag.toLowerCase().includes(query))
        );
      })
      .slice()
      .sort((a, b) => {
        const dateCompare =
          a.uploadDate.localeCompare(b.uploadDate) || a.createdAt.localeCompare(b.createdAt);
        return sortOrder === 'desc' ? -dateCompare : dateCompare;
      });
  }, [filterSubject, filterType, records, search, sortOrder]);

  const grouped = useMemo(() => {
    const groups = new Map<string, LibraryRecord[]>();
    for (const record of filtered) {
      const list = groups.get(record.uploadDate) || [];
      list.push(record);
      groups.set(record.uploadDate, list);
    }
    return Array.from(groups.entries());
  }, [filtered]);

  const storageFull = Boolean(usage && usage.usedBytes >= usage.thresholdBytes);
  const usageIncomplete = Boolean(usage && !usage.complete);
  const uploadBlocked =
    !usage || storageFull || usageIncomplete || Boolean(usageError) || Boolean(usage?.uploadsBlocked);
  const nearLimit = Boolean(usage && !storageFull && usage.usedBytes >= usage.warnBytes);
  const selectedSubjectName = useMemo(
    () => subjectChoices.find((subject) => subject.id === subjectId)?.name || '',
    [subjectChoices, subjectId],
  );

  /**
   * Extract page 1 once and cache it in R2. A failed parse deliberately does
   * nothing: the card keeps its PDF badge and can be manually given a cover.
   */
  const runThumbnailJob = useCallback(
    async (
      recordId: string,
      source: LibraryThumbnailSource,
      obtainPdf: () => Promise<Blob>,
    ): Promise<boolean> => {
      if (!user || thumbnailJobsRef.current.has(recordId)) return false;
      thumbnailJobsRef.current.add(recordId);
      thumbnailAttemptedRef.current.add(recordId);
      try {
        const pdf = await obtainPdf();
        const cover = await renderPdfFirstPageCover(pdf);
        await uploadLibraryCover(user, recordId, cover, source);
        setFailedThumbnails((current) => {
          if (!current[recordId]) return current;
          const next = { ...current };
          delete next[recordId];
          return next;
        });
        void refreshUsage(true);
        return true;
      } catch {
        return false;
      } finally {
        thumbnailJobsRef.current.delete(recordId);
      }
    },
    [refreshUsage, user],
  );

  /** Backfill covers for PDFs uploaded before the thumbnail cache existed. */
  useEffect(() => {
    if (!user || !LIBRARY_WORKER_CONFIGURED) return undefined;
    if (!usage || usageError || usage.uploadsBlocked || usage.usedBytes >= usage.thresholdBytes) {
      return undefined;
    }
    const missing = records.filter(
      (record) =>
        record.fileType === 'pdf' &&
        !record.thumbnailKey &&
        !thumbnailAttemptedRef.current.has(record.id) &&
        !thumbnailJobsRef.current.has(record.id),
    );
    if (missing.length === 0) return undefined;

    let cancelled = false;
    void (async () => {
      for (const record of missing) {
        if (cancelled) break;
        if (thumbnailJobsRef.current.has(record.id)) continue;
        await runThumbnailJob(record.id, 'pdf-first-page', () =>
          fetchLibraryFileBlob(user, record),
        );
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [records, runThumbnailJob, usage, usageError, user]);

  /** Never let a missing iframe load event trap the mobile loading overlay. */
  useEffect(() => {
    if (
      !previewRecord ||
      previewRecord.fileType !== 'pdf' ||
      !previewUrl ||
      previewFrameLoaded
    ) {
      return undefined;
    }
    const timer = window.setTimeout(() => setPreviewFrameLoaded(true), 4500);
    return () => window.clearTimeout(timer);
  }, [previewFrameLoaded, previewRecord, previewUrl]);

  /** Reuse a signed file URL for ~55 minutes instead of signing on every click. */
  const loadPreviewUrl = useCallback(
    async (record: LibraryRecord): Promise<string> => {
      if (!user) {
        throw new LibraryError('UNAUTHENTICATED', '請先用 Firebase 登入。');
      }
      const version = previewVersion(record);
      const cached = previewUrlCache.current[record.id];
      if (cached && cached.version === version && cached.expiresAt > Date.now() + 5 * 60 * 1000) {
        return cached.url;
      }
      const pendingKey = `${record.id}:${version}`;
      let pending = previewUrlPending.current[pendingKey];
      if (!pending) {
        pending = signLibraryReadUrls(user, [record], false).then((urls) => {
          const item = urls[0];
          if (!item) throw new LibraryError('R2_ERROR', '未能取得檔案預簽 URL。');
          previewUrlCache.current[record.id] = {
            url: item.url,
            expiresAt: Date.parse(item.expiresAt) || Date.now() + 55 * 60 * 1000,
            version,
          };
          return item.url;
        });
        previewUrlPending.current[pendingKey] = pending;
        void pending.catch(() => undefined);
      }
      try {
        return await pending;
      } finally {
        if (previewUrlPending.current[pendingKey] === pending) {
          delete previewUrlPending.current[pendingKey];
        }
      }
    },
    [user],
  );

  const prefetchPreviewUrl = useCallback(
    (record: LibraryRecord) => {
      if (!user || !LIBRARY_WORKER_CONFIGURED || record.fileType !== 'pdf') return;
      void loadPreviewUrl(record).catch(() => undefined);
    },
    [loadPreviewUrl, user],
  );

  const selectFiles = (files: FileList | File[] | null) => {
    if (!files) return;
    setPending(Array.from(files).map((file) => ({ file })));
    setError('');
  };

  const clearPending = () => {
    setPending([]);
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const runUpload = async () => {
    if (!user) return;
    if (!LIBRARY_WORKER_CONFIGURED) {
      setError('尚未設定 VITE_LIBRARY_WORKER_URL，無法上傳到 R2。');
      return;
    }
    if (pending.length === 0) {
      setError('請先選擇圖片或 PDF 檔案。');
      return;
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(uploadDate)) {
      setError('請選擇有效的上傳日期。');
      return;
    }
    setUploading(true);
    setError('');
    setUploadProgress('');
    try {
      // Re-read usage right before a batch. A failed check fails closed.
      const latest = await fetchLibraryUsage(user);
      setUsage(latest);
      setUsageError('');
      if (!latest.complete) {
        setError('未能完整讀取 R2 用量，為避免超出免費額度，已暫停新增上傳；舊檔仍可預覽、下載與刪除。');
        return;
      }
      if (latest.uploadsBlocked) {
        setError(`儲存空間已達上限（${formatBytes(latest.thresholdBytes)} 上傳閾值），已停止新增上傳；舊檔仍可預覽、下載與刪除。`);
        return;
      }

      const batchTags = parseTags(tagsInput);
      let usedBytes = latest.usedBytes;
      let succeeded = 0;
      const failures: string[] = [];
      let stopBatch = false;

      for (let index = 0; index < pending.length && !stopBatch; index += 1) {
        const file = pending[index].file;
        setUploadProgress(`準備 ${index + 1}/${pending.length}：${file.name}`);
        let prepared: PreparedLibraryFile;
        try {
          prepared = await prepareLibraryFile(file);
          setPending((current) =>
            current.map((item, itemIndex) =>
              itemIndex === index ? { ...item, prepared } : item,
            ),
          );
        } catch (caught) {
          failures.push(`${file.name}：${messageFor(caught)}`);
          continue;
        }

        if (usedBytes + prepared.sizeBytes > latest.thresholdBytes) {
          failures.push(`${file.name}：加入後會超過 ${formatBytes(latest.thresholdBytes)} 安全閾值，已停止後續上傳。`);
          break;
        }

        const base = withoutExtension(file.name);
        const rawTitle = title.trim();
        const recordTitle = (
          pending.length > 1
            ? rawTitle
              ? `${rawTitle} · ${base}`
              : base
            : rawTitle || base
        ).slice(0, 120) || '未命名筆記';

        setUploadProgress(`上傳 ${index + 1}/${pending.length}：${file.name}`);
        try {
          const ticket = await presignLibraryUpload(user, {
            subjectId,
            subjectName: selectedSubjectName,
            uploadDate,
            title: recordTitle,
            tags: batchTags,
            notes: notes.slice(0, 2000),
            fileType: prepared.fileType,
            fileName: prepared.fileName,
            contentType: prepared.contentType,
            sizeBytes: prepared.sizeBytes,
            width: prepared.width,
            height: prepared.height,
          });
          setUsage(ticket.usage);
          if (ticket.usage.uploadsBlocked) {
            failures.push(`${file.name}：Worker 回報儲存空間已達上限，已停止上傳。`);
            stopBatch = true;
            break;
          }
          await uploadPreparedLibraryFile(ticket.upload, prepared);
          if (prepared.fileType === 'pdf') {
            const pdfBlob = prepared.blob;
            void runThumbnailJob(ticket.upload.recordId, 'pdf-first-page', async () => pdfBlob);
          }
          usedBytes += prepared.sizeBytes;
          succeeded += 1;
        } catch (caught) {
          failures.push(`${file.name}：${messageFor(caught)}`);
          if (
            caught instanceof LibraryError &&
            ['STORAGE_FULL', 'USAGE_UNAVAILABLE', 'PERMISSION_DENIED', 'UNAUTHENTICATED'].includes(
              caught.code,
            )
          ) {
            stopBatch = true;
          }
        }
      }

      await refreshUsage(true);
      if (succeeded > 0) {
        showToast(`已將 ${succeeded} 個檔案上傳到 R2 私人儲存空間。`, 'success');
        setPending([]);
        if (fileInputRef.current) fileInputRef.current.value = '';
        if (failures.length === 0) {
          setTitle('');
          setTagsInput('');
          setNotes('');
        }
      }
      if (failures.length > 0) {
        setError(`部分檔案未能上傳：${failures.slice(0, 4).join('；')}${failures.length > 4 ? '…' : ''}`);
      }
    } catch (caught) {
      setError(messageFor(caught));
    } finally {
      setUploading(false);
      setUploadProgress('');
    }
  };

  const openPreview = async (record: LibraryRecord) => {
    if (!user) return;
    const request = previewRequestRef.current + 1;
    previewRequestRef.current = request;
    setPreviewRecord(record);
    setPreviewUrl('');
    setPreviewFrameLoaded(false);
    setPdfViewerFallback(false);
    setPreviewError('');
    setPreviewLoading(true);
    try {
      const cached = thumbnailCache.current[record.id];
      if (
        record.fileType === 'image' &&
        cached &&
        cached.version === thumbnailVersion(record) &&
        cached.expiresAt > Date.now() + 5 * 60 * 1000
      ) {
        if (previewRequestRef.current === request) setPreviewUrl(cached.url);
        return;
      }
      const cachedPreview = previewUrlCache.current[record.id];
      if (
        cachedPreview &&
        cachedPreview.version === previewVersion(record) &&
        cachedPreview.expiresAt > Date.now() + 5 * 60 * 1000
      ) {
        if (previewRequestRef.current === request) setPreviewUrl(cachedPreview.url);
        return;
      }
      const url = await loadPreviewUrl(record);
      if (previewRequestRef.current === request) setPreviewUrl(url);
    } catch (caught) {
      if (previewRequestRef.current === request) setPreviewError(messageFor(caught));
    } finally {
      if (previewRequestRef.current === request) setPreviewLoading(false);
    }
  };

  const closePreview = () => {
    previewRequestRef.current += 1;
    setPreviewRecord(null);
    setPreviewUrl('');
    setPreviewFrameLoaded(false);
    setPdfViewerFallback(false);
    setPreviewError('');
    setPreviewLoading(false);
  };

  const downloadRecord = async (record: LibraryRecord) => {
    if (!user) return;
    try {
      const urls = await signLibraryReadUrls(user, [record], true);
      const url = urls[0]?.url;
      if (!url) throw new LibraryError('R2_ERROR', '未能取得下載連結，請稍後再試。');
      const link = document.createElement('a');
      link.href = url;
      link.download = record.fileName;
      link.rel = 'noreferrer';
      document.body.appendChild(link);
      link.click();
      link.remove();
      showToast('已開始下載原檔。', 'success');
    } catch (caught) {
      setError(messageFor(caught));
    }
  };

  const removeRecord = async (record: LibraryRecord) => {
    if (!user) return;
    if (!window.confirm(`刪除「${record.title}」？會同時刪除 R2 原檔與 Firestore 紀錄，無法復原。`)) {
      return;
    }
    setDeletingId(record.id);
    setError('');
    try {
      await deleteLibraryRecord(user, record.id);
      if (previewRecord?.id === record.id) closePreview();
      setRecords((current) => current.filter((item) => item.id !== record.id));
      await refreshUsage(true);
      showToast('已刪除錯題檔案。', 'success');
    } catch (caught) {
      setError(messageFor(caught));
    } finally {
      setDeletingId('');
    }
  };

  const requestCoverChange = (record: LibraryRecord) => {
    if (!user) return;
    if (record.fileType !== 'pdf') return;
    if (coverUpdatingId === record.id) return;
    setCoverTarget(record);
    setError('');
    if (coverInputRef.current) {
      coverInputRef.current.value = '';
      coverInputRef.current.click();
    }
  };

  const updateCover = async (record: LibraryRecord, file: File) => {
    if (!user) return;
    setCoverUpdatingId(record.id);
    setError('');
    try {
      const cover = await prepareLibraryCover(file);
      await uploadLibraryCover(user, record.id, cover, 'manual');
      setFailedThumbnails((current) => {
        if (!current[record.id]) return current;
        const next = { ...current };
        delete next[record.id];
        return next;
      });
      void refreshUsage(true);
      showToast('PDF 封面已更新。', 'success');
    } catch (caught) {
      setError(messageFor(caught));
    } finally {
      setCoverUpdatingId('');
      setCoverTarget(null);
      if (coverInputRef.current) coverInputRef.current.value = '';
    }
  };

  const previewPosterUrl =
    previewRecord?.fileType === 'pdf' ? thumbnailUrls[previewRecord.id] || '' : '';

  return (
    <div className="stack library-page" style={{ gap: 16 }}>
      <div className="page-head">
        <div>
          <div className="eyebrow">Mistakes / notes library · R2 private storage</div>
          <h1 className="page-title">錯題／筆記庫</h1>
          <p className="page-subtitle">
            圖片先壓縮再上傳，PDF 保留原檔備份，並自動把第一頁快取成卡片封面；中繼資料存 Firestore，檔案存 Cloudflare R2。所有預覽與下載使用 1 小時預簽 URL，不建立永久公開連結。
          </p>
        </div>
        <div className="row">
          <span className="chip">{records.length} 筆</span>
          <span className={`chip${usage ? ` ${usageTone(usage)}` : ''}`}>
            {usage ? `${formatBytes(usage.usedBytes)} / ${formatBytes(usage.limitBytes)}` : '讀取 R2 用量…'}
          </span>
        </div>
      </div>

      {!cloudEnabled ? (
        <div className="notice exam">
          <Icon name="lock" size={15} />
          <span>
            此錯題／筆記庫需要 Firebase 登入、Firestore 與 Cloudflare Worker。目前是本機模式；舊本機相簿資料仍保留在備份資料中，不會被刪除。
          </span>
        </div>
      ) : null}

      {!LIBRARY_WORKER_CONFIGURED ? (
        <div className="notice exam">
          <Icon name="info" size={15} />
          <span>
            尚未設定 Worker。請在部署環境加入 <code>VITE_LIBRARY_WORKER_URL</code>（例如 <code>https://king.你的.subdomain.workers.dev</code>），再重新建置前端。
          </span>
        </div>
      ) : null}

      {cloudEnabled && !user ? (
        <div className="notice">
          <Icon name="user" size={15} />
          <span>請先用 Firebase 登入，才能使用私人的錯題／筆記庫。</span>
          <button type="button" className="btn btn-sm btn-primary" onClick={() => void signIn()}>
            Google 登入
          </button>
        </div>
      ) : null}

      {moduleReady ? (
        <>
          <section className="card">
            <div className="card-head">
              <div>
                <div className="eyebrow">R2 bucket usage</div>
                <div className="card-title" style={{ marginTop: 5 }}>
                  <Icon name="cloud" size={15} />
                  用量與上傳門檻
                </div>
              </div>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => void refreshUsage()}
                disabled={usageLoading}
              >
                <Icon name="sync" size={13} />
                {usageLoading ? '更新中…' : '立即更新'}
              </button>
            </div>
            <div className="card-body">
              <div className="quota-row" style={{ marginTop: 0 }}>
                <div className="quota-head">
                  <span>
                    R2 Bucket 已用空間
                    {usage ? ` · ${usage.objectCount} 個物件` : ''}
                  </span>
                  <strong>
                    {usage
                      ? `${formatBytes(usage.usedBytes)} / ${formatBytes(usage.limitBytes)}（${usage.percent.toFixed(1)}%）`
                      : '—'}
                  </strong>
                </div>
                <div className="quota-bar" style={{ height: 8 }}>
                  <div
                    className={`quota-fill ${usageTone(usage)}`}
                    style={{ width: `${usage ? Math.min(100, usage.percent) : 0}%` }}
                  />
                </div>
                <div className="between tiny muted">
                  <span>
                    上傳安全閾值：{usage ? formatBytes(usage.thresholdBytes) : '9 GB'}（免費額度 10 GB 的{' '}
                    {usage ? usage.thresholdPercent : 90}%）
                  </span>
                  <span>
                    {usage
                      ? `更新於 ${new Date(usage.checkedAt).toLocaleTimeString('zh-HK', {
                          hour: '2-digit',
                          minute: '2-digit',
                          second: '2-digit',
                        })} · 每 60 秒自動更新`
                      : '每 60 秒自動更新'}
                  </span>
                </div>
              </div>

              {usageError ? (
                <div className="notice exam" style={{ marginTop: 12 }}>
                  <Icon name="info" size={15} />
                  <span>
                    用量查詢失敗：{usageError} 為安全起見已暫停新增上傳；舊檔的預覽、下載與刪除仍可用。
                  </span>
                </div>
              ) : null}

              {usageIncomplete ? (
                <div className="notice exam" style={{ marginTop: 12 }}>
                  <Icon name="info" size={15} />
                  <span>R2 物件數量過多，未能完整列出用量；為避免超出免費額度，新增上傳已暫停。</span>
                </div>
              ) : null}

              {storageFull ? (
                <div className="notice exam" style={{ marginTop: 12 }}>
                  <Icon name="lock" size={15} />
                  <span>
                    <strong>已達儲存上限閾值。</strong> 新增上傳已停止；全部舊檔仍可預覽、下載與刪除。請刪除不需要的舊檔，或提升 R2 方案後再上傳。
                  </span>
                </div>
              ) : nearLimit ? (
                <div className="notice exam" style={{ marginTop: 12 }}>
                  <Icon name="info" size={15} />
                  <span>
                    <strong>用量已接近儲存上限。</strong> 目前約 {usage ? usage.percent.toFixed(1) : '80'}%，到達{' '}
                    {usage ? formatBytes(usage.thresholdBytes) : '9 GB'} 後只會封鎖新增上傳，不影響預覽、下載與刪除。
                  </span>
                </div>
              ) : null}

              <div className="notice" style={{ marginTop: 12 }}>
                <Icon name="info" size={15} />
                <span>
                  建議同時在 Cloudflare 控制台 <strong>Billing → Budgets &amp; alerts</strong> 設定預算告警，作為第二重提醒。程式本身以設定的安全閾值（預設 9 GB）雙層攔截，不依賴 Cloudflare 原生計費攔截。
                </span>
              </div>
            </div>
          </section>

          <section className="card">
            <div className="card-head">
              <div>
                <div className="eyebrow">New capture / batch upload</div>
                <div className="card-title" style={{ marginTop: 5 }}>
                  <Icon name="upload" size={15} />
                  加入錯題或筆記
                </div>
              </div>
              <span className="tiny muted">無每日張數限制 · 可批量選取 · 圖片自動壓縮</span>
            </div>
            <div className="card-body">
              <div className="gallery-toolbar">
                <label className="field">
                  <span className="label">上傳日期</span>
                  <input
                    className="input"
                    type="date"
                    value={uploadDate}
                    onChange={(event) => setUploadDate(event.target.value)}
                    disabled={uploading}
                  />
                </label>
                <label className="field">
                  <span className="label">科目</span>
                  <select
                    className="select"
                    value={subjectId}
                    onChange={(event) => setSubjectId(event.target.value)}
                    disabled={uploading}
                  >
                    <option value="">未分類</option>
                    {uploadSubjectGroups.core.map((subject) => (
                      <option key={subject.id} value={subject.id}>
                        {subject.name}
                      </option>
                    ))}
                    {uploadSubjectGroups.electives.length > 0 ? (
                      <optgroup label="選修科">
                        {uploadSubjectGroups.electives.map((subject) => (
                          <option key={subject.id} value={subject.id}>
                            {subject.name}
                          </option>
                        ))}
                      </optgroup>
                    ) : null}
                  </select>
                </label>
                <label className="field" style={{ flex: '1 1 220px' }}>
                  <span className="label">標題</span>
                  <input
                    className="input"
                    value={title}
                    onChange={(event) => setTitle(event.target.value)}
                    placeholder="例：數學錯題 — 圓形幾何 Q14"
                    maxLength={120}
                    disabled={uploading}
                  />
                </label>
                <label className="field" style={{ flex: '1 1 200px' }}>
                  <span className="label">自訂標籤（逗號分隔）</span>
                  <input
                    className="input"
                    value={tagsInput}
                    onChange={(event) => setTagsInput(event.target.value)}
                    placeholder="例：重做, 幾何, 弱項"
                    maxLength={300}
                    disabled={uploading}
                  />
                </label>
              </div>
              <label className="field" style={{ marginTop: 10 }}>
                <span className="label">備註</span>
                <textarea
                  className="textarea"
                  value={notes}
                  onChange={(event) => setNotes(event.target.value)}
                  placeholder="記錄錯誤原因、正確思路或下次要重看的重點。"
                  maxLength={2000}
                  rows={2}
                  disabled={uploading}
                />
              </label>

              <div
                className="upload-zone"
                style={{ marginTop: 12 }}
                onDragOver={(event) => event.preventDefault()}
                onDrop={(event) => {
                  event.preventDefault();
                  if (!uploading && !uploadBlocked) selectFiles(event.dataTransfer.files);
                }}
              >
                <div className="upload-copy">
                  <span className="upload-icon">
                    <Icon name="image" size={17} />
                  </span>
                  <div>
                    <div className="card-title">拖曳或批量選擇圖片／PDF</div>
                    <div className="help">
                      圖片：JPG / PNG / WebP，上傳前以 2400px 長邊、高品質 WebP 壓縮，優先保留文字清晰度；PDF：直接上傳原檔，上限 30 MB，完成後會自動擷取第一頁作封面（可手動更換）。
                    </div>
                  </div>
                </div>
                <div className="row">
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() => fileInputRef.current?.click()}
                    disabled={uploading || uploadBlocked}
                  >
                    <Icon name="upload" size={14} />
                    {uploading ? '處理中…' : '選擇檔案'}
                  </button>
                  {pending.length > 0 ? (
                    <button
                      type="button"
                      className="btn btn-ghost"
                      onClick={clearPending}
                      disabled={uploading}
                    >
                      清除清單
                    </button>
                  ) : null}
                </div>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/*,application/pdf"
                  multiple
                  hidden
                  onChange={(event) => selectFiles(event.target.files)}
                />
              </div>

              {pending.length > 0 ? (
                <div className="library-pending">
                  <div className="between">
                    <span className="tiny muted">
                      已選 {pending.length} 個檔案（批量上傳會共用科目、標題前綴、標籤與備註）
                    </span>
                    <span className="tiny muted">多檔時標題會自動附加檔名</span>
                  </div>
                  <div className="library-pending-list">
                    {pending.slice(0, 8).map((item, index) => (
                      <span className="chip" key={`${item.file.name}-${index}`}>
                        {item.file.name}
                        {item.prepared ? ` · ${formatBytes(item.prepared.sizeBytes)}` : ''}
                      </span>
                    ))}
                    {pending.length > 8 ? <span className="chip">+{pending.length - 8} 個</span> : null}
                  </div>
                </div>
              ) : null}

              <div className="library-upload-foot">
                <div className="tiny muted">
                  {uploading
                    ? uploadProgress || '上傳中…'
                    : uploadBlocked
                      ? '目前暫停新增上傳；預覽、下載與刪除不受影響。'
                      : '每個檔案上傳後會立即寫入 Firestore 中繼資料，並可搜尋。'}
                </div>
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => void runUpload()}
                  disabled={uploading || uploadBlocked || pending.length === 0}
                >
                  <Icon name="cloud" size={14} />
                  {uploading ? '上傳中…' : pending.length > 0 ? `上傳 ${pending.length} 個檔案` : '上傳檔案'}
                </button>
              </div>

              {!usage && !usageError ? (
                <div className="notice" style={{ marginTop: 12 }}>
                  <Icon name="info" size={15} />
                  <span>正在讀取 R2 用量；確認門檻前會先暫停上傳。</span>
                </div>
              ) : null}

              {error ? (
                <div className="notice exam" style={{ marginTop: 12 }}>
                  <Icon name="info" size={15} />
                  <span>{error}</span>
                </div>
              ) : null}

              <div className="notice" style={{ marginTop: 12 }}>
                <Icon name="lock" size={15} />
                <span>
                  權限：Firestore 只允許讀取自己的 <code>users/your-uid/library</code>；R2 物件只存於你的 userId 路徑，Worker 在上傳、簽名、讀取與刪除時都會核對路徑。上傳前後各檢查一次 R2 用量。
                </span>
              </div>
            </div>
          </section>

          <section className="card">
            <div className="card-head">
              <div>
                <div className="eyebrow">Archive</div>
                <div className="card-title" style={{ marginTop: 5 }}>
                  <Icon name="image" size={15} />
                  檢索與瀏覽
                </div>
              </div>
              <span className="tiny muted">{filtered.length} / {records.length} 筆</span>
            </div>
            <div className="card-body">
              <div className="gallery-toolbar">
                <label className="field" style={{ flex: '1 1 240px' }}>
                  <span className="label">搜尋標題／備註／標籤</span>
                  <input
                    className="input"
                    value={search}
                    onChange={(event) => setSearch(event.target.value)}
                    placeholder="例：圓形幾何、重做、計算錯誤"
                  />
                </label>
                <label className="field">
                  <span className="label">科目</span>
                  <select
                    className="select"
                    value={filterSubject}
                    onChange={(event) => setFilterSubject(event.target.value)}
                  >
                    <option value="all">所有科目</option>
                    <option value="__none__">未分類</option>
                    {filterSubjectGroups.core.map((subject) => (
                      <option key={subject.id} value={subject.id}>
                        {subject.name}
                      </option>
                    ))}
                    {filterSubjectGroups.electives.length > 0 ? (
                      <optgroup label="選修科">
                        {filterSubjectGroups.electives.map((subject) => (
                          <option key={subject.id} value={subject.id}>
                            {subject.name}
                          </option>
                        ))}
                      </optgroup>
                    ) : null}
                  </select>
                </label>
                <label className="field">
                  <span className="label">類型</span>
                  <select
                    className="select"
                    value={filterType}
                    onChange={(event) => setFilterType(event.target.value as 'all' | 'image' | 'pdf')}
                  >
                    <option value="all">全部</option>
                    <option value="image">圖片</option>
                    <option value="pdf">PDF</option>
                  </select>
                </label>
                <label className="field">
                  <span className="label">日期排序</span>
                  <select
                    className="select"
                    value={sortOrder}
                    onChange={(event) => setSortOrder(event.target.value as 'desc' | 'asc')}
                  >
                    <option value="desc">新 → 舊</option>
                    <option value="asc">舊 → 新</option>
                  </select>
                </label>
              </div>

              {recordsError ? (
                <div className="notice exam" style={{ marginTop: 12 }}>
                  <Icon name="info" size={15} />
                  <span>{recordsError}</span>
                </div>
              ) : null}

              {recordsLoading ? (
                <div className="empty" style={{ marginTop: 12 }}>
                  <div className="empty-title">正在讀取錯題紀錄…</div>
                </div>
              ) : grouped.length > 0 ? (
                <div style={{ marginTop: 14 }}>
                  {grouped.map(([groupDate, items]) => (
                    <div key={groupDate}>
                      <div className="gallery-date-head">
                        <span>
                          {formatDate(groupDate, {
                            year: 'numeric',
                            month: 'long',
                            day: 'numeric',
                            weekday: 'short',
                          })}
                        </span>
                        <span>{items.length} 筆</span>
                      </div>
                      <div className="library-grid">
                        {items.map((record) => {
                          const thumbUrl = thumbnailUrls[record.id];
                          const version = thumbnailVersion(record);
                          const failed = failedThumbnails[record.id] === version;
                          const hasThumbnail =
                            Boolean(thumbUrl) &&
                            !failed &&
                            (record.fileType === 'image' ||
                              (record.fileType === 'pdf' && Boolean(record.thumbnailKey)));
                          return (
                            <article className="library-card" key={record.id}>
                              <button
                                type="button"
                                className="library-thumb"
                                onClick={() => void openPreview(record)}
                                onPointerEnter={(event) => {
                                  if (event.pointerType === 'mouse') prefetchPreviewUrl(record);
                                }}
                                aria-label={`預覽 ${record.title}`}
                              >
                                {hasThumbnail && thumbUrl ? (
                                  <img
                                    className={record.fileType === 'image' ? 'library-thumb-image' : 'library-thumb-pdf'}
                                    src={thumbUrl}
                                    alt={record.title}
                                    loading="lazy"
                                    draggable={record.fileType === 'pdf' ? false : undefined}
                                    onError={() =>
                                      setFailedThumbnails((current) => ({
                                        ...current,
                                        [record.id]: version,
                                      }))
                                    }
                                  />
                                ) : (
                                  <span className={`library-file-badge ${record.fileType}`}>
                                    {record.fileType === 'pdf' ? 'PDF' : 'IMG'}
                                  </span>
                                )}
                                <span className="library-thumb-hint">
                                  <Icon name="external" size={12} />
                                  預覽
                                </span>
                              </button>
                              <div className="library-card-body">
                                <div className="library-card-title">{record.title}</div>
                                <div className="library-card-meta">
                                  <span>
                                    {record.subjectName ||
                                      subjectChoices.find((item) => item.id === record.subjectId)?.name ||
                                      '未分類'}
                                  </span>
                                  <span className="mono">{formatBytes(record.sizeBytes)}</span>
                                </div>
                                {record.tags.length > 0 ? (
                                  <div className="library-tags">
                                    {record.tags.map((tag) => (
                                      <span className="library-tag" key={tag}>
                                        #{tag}
                                      </span>
                                    ))}
                                  </div>
                                ) : null}
                                {record.notes ? (
                                  <div className="library-notes">{record.notes}</div>
                                ) : null}
                                <div className="library-card-actions">
                                  <button
                                    type="button"
                                    className="btn btn-xs"
                                    onClick={() => void openPreview(record)}
                                    onPointerEnter={(event) => {
                                      if (event.pointerType === 'mouse') prefetchPreviewUrl(record);
                                    }}
                                  >
                                    預覽
                                  </button>
                                  <button
                                    type="button"
                                    className="btn btn-xs"
                                    onClick={() => void downloadRecord(record)}
                                  >
                                    <Icon name="download" size={12} />
                                    下載
                                  </button>
                                  {record.fileType === 'pdf' ? (
                                    <button
                                      type="button"
                                      className="btn btn-xs"
                                      onClick={() => requestCoverChange(record)}
                                      disabled={coverUpdatingId === record.id}
                                    >
                                      <Icon name="edit" size={12} />
                                      {coverUpdatingId === record.id
                                        ? '更新中…'
                                        : record.thumbnailKey
                                          ? '換封面'
                                          : '設封面'}
                                    </button>
                                  ) : null}
                                  <button
                                    type="button"
                                    className="btn btn-xs btn-danger"
                                    onClick={() => void removeRecord(record)}
                                    disabled={deletingId === record.id}
                                  >
                                    <Icon name="trash" size={12} />
                                    {deletingId === record.id ? '刪除中…' : '刪除'}
                                  </button>
                                </div>
                              </div>
                            </article>
                          );
                        })}
                      </div>
                    </div>
                  ))}
                </div>
              ) : records.length === 0 ? (
                <div className="empty">
                  <div className="empty-icon">
                    <Icon name="image" />
                  </div>
                  <div className="empty-title">錯題庫仍是空白</div>
                  <div className="empty-copy">
                    上傳第一張手寫錯題或 PDF 試卷。之後可按科目、日期、標題、備註與標籤搜尋。
                  </div>
                </div>
              ) : (
                <div className="empty">
                  <div className="empty-icon">
                    <Icon name="image" />
                  </div>
                  <div className="empty-title">沒有符合條件的紀錄</div>
                  <div className="empty-copy">試下清除搜尋字詞、切換科目或檔案類型。</div>
                </div>
              )}
            </div>
          </section>
          <input
            ref={coverInputRef}
            type="file"
            accept="image/*"
            hidden
            onChange={(event) => {
              const file = event.target.files?.[0];
              if (file && coverTarget) void updateCover(coverTarget, file);
            }}
          />
        </>
      ) : null}

      {previewRecord ? (
        <Modal
          title={previewRecord.title}
          eyebrow={`${previewRecord.fileType === 'pdf' ? 'PDF' : '圖片'} · ${formatDate(previewRecord.uploadDate, {
            year: 'numeric',
            month: 'long',
            day: 'numeric',
          })}${previewRecord.subjectName ? ` · ${previewRecord.subjectName}` : ''}`}
          onClose={closePreview}
          wide
          className={`library-preview-modal${previewRecord.fileType === 'pdf' ? ' library-pdf-preview-modal' : ''}`}
          backdropClassName={`library-preview-backdrop${previewRecord.fileType === 'pdf' ? ' library-pdf-preview-backdrop' : ''}`}
          footer={
            <>
              <button
                type="button"
                className="btn btn-danger"
                onClick={() => void removeRecord(previewRecord)}
                disabled={deletingId === previewRecord.id}
              >
                {deletingId === previewRecord.id ? '刪除中…' : '刪除'}
              </button>
              <button
                type="button"
                className="btn"
                onClick={() => void downloadRecord(previewRecord)}
              >
                <Icon name="download" size={13} />
                下載原檔
              </button>
              {previewRecord.fileType === 'pdf' ? (
                <button
                  type="button"
                  className="btn"
                  onClick={() => requestCoverChange(previewRecord)}
                  disabled={coverUpdatingId === previewRecord.id}
                >
                  <Icon name="edit" size={13} />
                  {coverUpdatingId === previewRecord.id
                    ? '更新中…'
                    : previewRecord.thumbnailKey
                      ? '換封面'
                      : '設封面'}
                </button>
              ) : null}
              <button type="button" className="btn" onClick={closePreview}>
                關閉
              </button>
            </>
          }
        >
          {previewLoading ? (
            <div className="empty">
              <div className="empty-title">正在取得 1 小時預簽 URL…</div>
            </div>
          ) : previewError ? (
            <div className="notice exam">
              <Icon name="info" size={15} />
              <span>{previewError}</span>
            </div>
          ) : previewUrl ? (
            <div className="library-preview-stage">
              {previewRecord.fileType === 'pdf' ? (
                <>
                  {pdfViewerFallback ? (
                    <iframe
                      className="library-pdf"
                      src={`${previewUrl}#view=Fit`}
                      title={previewRecord.title}
                      onLoad={() => setPreviewFrameLoaded(true)}
                    />
                  ) : (
                    <PdfPreviewViewer
                      url={previewUrl}
                      fileSize={previewRecord.sizeBytes}
                      onReady={() => setPreviewFrameLoaded(true)}
                      onFallback={() => {
                        setPdfViewerFallback(true);
                        setPreviewFrameLoaded(false);
                      }}
                    />
                  )}
                  {!previewFrameLoaded ? (
                    <div className="library-preview-loading" aria-hidden="true">
                      {touchLayout && previewPosterUrl ? <img src={previewPosterUrl} alt="" /> : null}
                      <span className="library-preview-loading-label">正在載入 PDF…</span>
                    </div>
                  ) : null}
                </>
              ) : (
                <ZoomableImage
                  className="modal-preview"
                  src={previewUrl}
                  alt={previewRecord.title}
                  onError={() => setPreviewError('圖片載入失敗，請重新開啟預覽。')}
                />
              )}
            </div>
          ) : (
            <div className="empty">
              <div className="empty-title">未能載入預覽</div>
            </div>
          )}
          <div className="library-preview-meta">
            <div className="library-card-meta">
              <span>上傳日期：{previewRecord.uploadDate}</span>
              <span className="mono">{formatBytes(previewRecord.sizeBytes)}</span>
            </div>
            {previewRecord.tags.length > 0 ? (
              <div className="library-tags">
                {previewRecord.tags.map((tag) => (
                  <span className="library-tag" key={tag}>
                    #{tag}
                  </span>
                ))}
              </div>
            ) : null}
            {previewRecord.notes ? <p className="library-notes">{previewRecord.notes}</p> : null}
            <p className="tiny muted">
              預覽／下載連結有效期 1 小時；過期後重新開啟即可再次取得，不會產生永久公開連結。
            </p>
          </div>
        </Modal>
      ) : null}
    </div>
  );
}

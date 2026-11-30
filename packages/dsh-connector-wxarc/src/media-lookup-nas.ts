import { createHash } from 'node:crypto';
import {
  MAX_IMAGE_BYTES,
  imageDimensions,
  imageType,
  isLikelyThumbnailImage,
  readBoundedResponseBytes,
  writeCachedImageFile,
} from './images.js';
import {
  DEFAULT_NAS_ARCHIVE_URL,
  extractNasNextCursor,
  extractNasResponseArray,
  fetchNasJsonWithAuth,
  fetchNasWithAuth,
  isDirectNasChatId,
  listNasSessions,
  resolveNasAuthContext,
  resolveNasSessions,
  singleAsiaShanghaiDate,
} from './nas-search.js';
import type { NasAuthContext, NasSessionEntry } from './nas-search.js';
import { WxarcBridgeHttpError } from './transport.js';
import type {
  ReadWechatMediaDeps,
  ReadWechatMediaDownloadStatus,
  ReadWechatMediaItem,
  ReadWechatMediaOptions,
  ReadWechatMediaResult,
} from './media-lookup.js';

export const NAS_PHOTO_URL_RE = /^\/media\/[a-f0-9]{64}$/;
export const NAS_STICKER_URL_RE = /^\/emoji\/[1-9]\d*$/;

const DEFAULT_FETCH_TIMEOUT_MS = 10_000;
const DEFAULT_POLL_INTERVAL_MS = 2_000;
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 30_000;
const MAX_NAS_PRE_WINDOW_SKIP_PAGES = 30;
const MAX_NAS_WINDOW_PAGES = 15;
const NAS_FTS_FALLBACK_SKIP_THRESHOLD = 6;
const DEFAULT_SCAN_BUDGET_MS = 15_000;
const MAX_INDEX_ITEMS = 20;

export interface ParsedMediaCursor {
  v: 1;
  s: 'nas' | 'local';
  o: number;
  b?: string | null;
  ct?: number;
  ci?: number;
  fts?: boolean;
}

export interface NormalizedMediaQuery {
  source: 'auto' | 'nas' | 'local';
  nasMessageIds: number[];
  seqs: number[];
  eventIds: number[];
  session: string;
  sender: string;
  sinceMs: number | null;
  untilMs: number | null;
  cursor: ParsedMediaCursor | null;
  includeStickers: boolean;
  hdOnly: boolean;
  order: 'desc' | 'asc';
  maxImages: number;
  downloadOriginal: boolean;
}

interface NasRawMediaRow {
  id: number;
  session: string;
  sessionName?: string;
  sender: string;
  senderId?: string;
  ts: number;
  mediaKind: 'image' | 'sticker';
  mediaStatus?: 'available' | 'missing';
  mediaUrl?: string;
  variant?: string;
  originalAvailable?: boolean;
  canDownloadOriginal?: boolean;
}

interface NasDownloadJob {
  messageId: number;
  status: string;
  resultUrl?: string;
  error?: string;
}

interface NasDownloadsState {
  workerOnline?: boolean;
  jobs: Map<number, NasDownloadJob>;
}

export function baseLocalType(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return 0;
  return ((Math.trunc(raw) % 4294967296) + 4294967296) % 4294967296;
}

export function formatOccurredAt(tsSec: number): string {
  if (!Number.isFinite(tsSec) || tsSec <= 0) return '';
  const ms = tsSec < 10_000_000_000 ? Math.floor(tsSec * 1000) : Math.floor(tsSec);
  const shifted = new Date(ms + 8 * 60 * 60 * 1000);
  return `${shifted.toISOString().slice(0, 19)}+08:00`;
}

export function encodeMediaCursor(cursor: ParsedMediaCursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

export function decodeMediaCursor(raw: string | undefined): ParsedMediaCursor | null {
  if (!raw || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(Buffer.from(raw.trim(), 'base64url').toString('utf8')) as Partial<ParsedMediaCursor>;
    if (
      parsed &&
      parsed.v === 1 &&
      (parsed.s === 'nas' || parsed.s === 'local') &&
      typeof parsed.o === 'number' &&
      Number.isSafeInteger(parsed.o) &&
      parsed.o >= 0 &&
      (parsed.b === undefined || parsed.b === null || typeof parsed.b === 'string') &&
      (parsed.ct === undefined || (typeof parsed.ct === 'number' && Number.isSafeInteger(parsed.ct) && parsed.ct >= 0)) &&
      (parsed.ci === undefined || (typeof parsed.ci === 'number' && Number.isSafeInteger(parsed.ci) && parsed.ci >= 0)) &&
      (parsed.fts === undefined || typeof parsed.fts === 'boolean')
    ) {
      return {
        v: 1,
        s: parsed.s,
        o: parsed.o,
        ...(parsed.b !== undefined ? { b: parsed.b } : {}),
        ...(parsed.ct !== undefined ? { ct: parsed.ct } : {}),
        ...(parsed.ci !== undefined ? { ci: parsed.ci } : {}),
        ...(parsed.fts !== undefined ? { fts: parsed.fts } : {}),
      };
    }
  } catch {
    void 0;
  }
  throw new Error('无效的 media cursor 参数');
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new Error('已取消'));
  }
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error('已取消'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function parseNasMediaRow(
  raw: unknown,
  sessionNames: Map<string, string>,
): NasRawMediaRow | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const id = Number(rec.id);
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  const base = baseLocalType(rec.local_type ?? rec.localType);
  if (base !== 3 && base !== 47) return null;
  const mediaKind = base === 47 ? 'sticker' : 'image';
  const session = typeof rec.session === 'string' ? rec.session.trim() : '';
  const rawSessName =
    typeof rec.session_name === 'string' && rec.session_name.trim()
      ? rec.session_name.trim()
      : sessionNames.get(session) || undefined;
  const senderName = typeof rec.sender_name === 'string' ? rec.sender_name.trim() : '';
  const senderRaw = typeof rec.sender === 'string' ? rec.sender.trim() : '';
  const tsNum = Number(rec.ts ?? rec.timestamp ?? 0);
  const ts = Number.isFinite(tsNum) && tsNum > 0
    ? (tsNum >= 10_000_000_000 ? Math.floor(tsNum / 1000) : Math.floor(tsNum))
    : 0;
  const rich = rec.rich && typeof rec.rich === 'object' ? (rec.rich as Record<string, unknown>) : null;
  const mediaObj =
    (rich?.media && typeof rich.media === 'object' ? (rich.media as Record<string, unknown>) : null) ??
    (rec.media && typeof rec.media === 'object' ? (rec.media as Record<string, unknown>) : null);
  const rawStatus = mediaObj?.status ?? rec.media_status;
  const mediaStatus = rawStatus === 'available' || rawStatus === 'missing' ? rawStatus : undefined;
  const rawUrl = typeof mediaObj?.url === 'string' ? mediaObj.url.trim() : '';
  const variant = typeof mediaObj?.variant === 'string' ? mediaObj.variant.trim() : undefined;
  const originalAvailable =
    typeof rec.original_available === 'boolean' ? rec.original_available : undefined;
  const canDownloadOriginal =
    typeof rec.can_download_original === 'boolean' ? rec.can_download_original : undefined;
  return {
    id,
    session,
    ...(rawSessName ? { sessionName: rawSessName } : {}),
    sender: senderName || senderRaw,
    ...(senderRaw && senderName ? { senderId: senderRaw } : {}),
    ts,
    mediaKind,
    ...(mediaStatus ? { mediaStatus } : {}),
    ...(rawUrl ? { mediaUrl: rawUrl } : {}),
    ...(variant ? { variant } : {}),
    ...(originalAvailable !== undefined ? { originalAvailable } : {}),
    ...(canDownloadOriginal !== undefined ? { canDownloadOriginal } : {}),
  };
}

function parseDownloadJob(raw: unknown): NasDownloadJob | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const messageId = Number(rec.message_id ?? rec.messageId);
  if (!Number.isSafeInteger(messageId) || messageId <= 0) return null;
  const status = typeof rec.status === 'string' ? rec.status.trim().toLowerCase() : '';
  const result = rec.result && typeof rec.result === 'object' ? (rec.result as Record<string, unknown>) : null;
  const resultUrl = typeof result?.url === 'string' ? result.url.trim() : undefined;
  const error =
    typeof rec.error === 'string' && rec.error.trim()
      ? rec.error.trim()
      : typeof rec.message === 'string' && rec.message.trim()
        ? rec.message.trim()
        : undefined;
  return {
    messageId,
    status,
    ...(resultUrl ? { resultUrl } : {}),
    ...(error ? { error } : {}),
  };
}

async function fetchNasDownloadsState(
  auth: NasAuthContext,
  ids: number[],
  signal?: AbortSignal,
): Promise<NasDownloadsState> {
  const qs = ids.length > 0 ? `?ids=${ids.join(',')}` : '';
  const payload = await fetchNasJsonWithAuth(`${auth.baseUrl}/api/downloads${qs}`, { signal }, auth);
  const rec = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {};
  const jobs = new Map<number, NasDownloadJob>();
  const rawJobs = Array.isArray(rec.jobs) ? rec.jobs : [];
  for (const entry of rawJobs) {
    const job = parseDownloadJob(entry);
    if (job) jobs.set(job.messageId, job);
  }
  const workerOnline = typeof rec.worker_online === 'boolean' ? rec.worker_online : undefined;
  return { ...(workerOnline !== undefined ? { workerOnline } : {}), jobs };
}

async function fetchNasImageBytes(
  auth: NasAuthContext,
  mediaUrl: string,
  mediaKind: 'image' | 'sticker',
  fetchTimeoutMs: number,
  cacheDir: string | undefined,
  signal?: AbortSignal,
): Promise<{
  bytes: Buffer;
  mime: string;
  sha256: string;
  imagePath?: string;
  width?: number;
  height?: number;
  likelyThumb: boolean;
}> {
  const allowRe = mediaKind === 'sticker' ? NAS_STICKER_URL_RE : NAS_PHOTO_URL_RE;
  if (!allowRe.test(mediaUrl)) {
    throw new Error('NAS 未提供可核对的图片地址');
  }
  const response = await fetchNasWithAuth(
    `${auth.baseUrl}${mediaUrl}`,
    { timeoutMs: fetchTimeoutMs, signal },
    auth,
  );
  if (!response.ok) {
    await response.body?.cancel?.().catch(() => {});
    throw new WxarcBridgeHttpError(response.status, `读取 NAS 图片失败 (HTTP ${response.status})`);
  }
  const bytes = await readBoundedResponseBytes(response, MAX_IMAGE_BYTES);
  const mime = imageType(bytes);
  const dims = imageDimensions(bytes, mime);
  const cached = cacheDir ? writeCachedImageFile(cacheDir, bytes, mime) : null;
  const sha256 = cached ? cached.hash : createHash('sha256').update(bytes).digest('hex');
  return {
    bytes,
    mime,
    sha256,
    ...(cached ? { imagePath: cached.path } : {}),
    ...(dims ? { width: dims.width, height: dims.height } : {}),
    likelyThumb: mediaKind === 'image' && isLikelyThumbnailImage(bytes.length, dims),
  };
}

async function resolveDownloadOriginal(
  auth: NasAuthContext,
  row: NasRawMediaRow,
  preflight: NasDownloadsState,
  deps: ReadWechatMediaDeps,
  signal?: AbortSignal,
): Promise<{
  url?: string;
  downloadStatus: ReadWechatMediaDownloadStatus;
  downloadError?: string;
  upgradedOriginal: boolean;
  workerOnline?: boolean;
}> {
  if (row.mediaKind === 'image' && row.originalAvailable === true) {
    return { url: row.mediaUrl, downloadStatus: 'already_available', upgradedOriginal: true };
  }
  if (row.mediaKind !== 'image' || !row.canDownloadOriginal) {
    return { url: row.mediaUrl, downloadStatus: 'not_supported', upgradedOriginal: false };
  }
  const existing = preflight.jobs.get(row.id);
  if (existing?.status === 'completed' && existing.resultUrl && NAS_PHOTO_URL_RE.test(existing.resultUrl)) {
    return {
      url: existing.resultUrl,
      downloadStatus: 'downloaded',
      upgradedOriginal: true,
      workerOnline: preflight.workerOnline,
    };
  }
  if (preflight.workerOnline === false) {
    return {
      url: row.mediaUrl,
      downloadStatus: 'worker_offline',
      upgradedOriginal: false,
      workerOnline: false,
    };
  }
  const nowFn = deps.now ?? Date.now;
  const sleepFn = deps.sleep ?? defaultSleep;
  const pollMs = Math.max(10, deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
  const timeoutMs = Math.max(50, deps.downloadTimeoutMs ?? DEFAULT_DOWNLOAD_TIMEOUT_MS);
  let lastWorkerOnline: boolean | undefined = preflight.workerOnline;
  try {
    const postPayload = await fetchNasJsonWithAuth(
      `${auth.baseUrl}/api/downloads`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message_id: row.id }),
        signal,
      },
      auth,
    );
    const postRec = postPayload && typeof postPayload === 'object' ? (postPayload as Record<string, unknown>) : {};
    const postJob = parseDownloadJob(postRec.job ?? postPayload);
    if (postJob?.status === 'completed' && postJob.resultUrl && NAS_PHOTO_URL_RE.test(postJob.resultUrl)) {
      return {
        url: postJob.resultUrl,
        downloadStatus: 'downloaded',
        upgradedOriginal: true,
        workerOnline: lastWorkerOnline,
      };
    }
    if (postJob && (postJob.status === 'failed' || postJob.status === 'cancelled' || postJob.status === 'error')) {
      return {
        url: row.mediaUrl,
        downloadStatus: 'failed',
        downloadError: postJob.error || '原图下载失败',
        upgradedOriginal: false,
        workerOnline: lastWorkerOnline,
      };
    }
    const deadline = nowFn() + timeoutMs;
    while (nowFn() < deadline) {
      const waitMs = Math.min(pollMs, Math.max(10, deadline - nowFn()));
      await sleepFn(waitMs, signal);
      const polled = await fetchNasDownloadsState(auth, [row.id], signal);
      if (polled.workerOnline !== undefined) lastWorkerOnline = polled.workerOnline;
      const job = polled.jobs.get(row.id);
      if (job?.status === 'completed' && job.resultUrl && NAS_PHOTO_URL_RE.test(job.resultUrl)) {
        return {
          url: job.resultUrl,
          downloadStatus: 'downloaded',
          upgradedOriginal: true,
          workerOnline: lastWorkerOnline,
        };
      }
      if (job && (job.status === 'failed' || job.status === 'cancelled' || job.status === 'error')) {
        return {
          url: row.mediaUrl,
          downloadStatus: 'failed',
          downloadError: job.error || '原图下载失败',
          upgradedOriginal: false,
          workerOnline: lastWorkerOnline,
        };
      }
      if (polled.workerOnline === false) {
        return {
          url: row.mediaUrl,
          downloadStatus: 'worker_offline',
          upgradedOriginal: false,
          workerOnline: false,
        };
      }
    }
    return {
      url: row.mediaUrl,
      downloadStatus: 'timed_out',
      downloadError: '原图下载超时，已返回缩略图',
      upgradedOriginal: false,
      workerOnline: lastWorkerOnline,
    };
  } catch (err) {
    if (signal?.aborted) throw err;
    return {
      url: row.mediaUrl,
      downloadStatus: 'failed',
      downloadError: err instanceof Error ? err.message : String(err),
      upgradedOriginal: false,
      workerOnline: lastWorkerOnline,
    };
  }
}

async function buildNasItem(
  auth: NasAuthContext,
  row: NasRawMediaRow,
  targetUrl: string | undefined,
  opts: {
    fetchBytes: boolean;
    fetchTimeoutMs: number;
    cacheDir?: string;
    downloadStatus?: ReadWechatMediaDownloadStatus;
    downloadError?: string;
    upgradedOriginal?: boolean;
    signal?: AbortSignal;
  },
): Promise<ReadWechatMediaItem> {
  const originalAvailable = opts.upgradedOriginal ? true : row.originalAvailable;
  const baseItem: ReadWechatMediaItem = {
    source: 'nas',
    id: `nas:${row.id}`,
    nasMessageId: row.id,
    session: row.session,
    ...(row.sessionName ? { sessionName: row.sessionName } : {}),
    sender: row.sender,
    occurredAt: formatOccurredAt(row.ts),
    ts: row.ts,
    mediaKind: row.mediaKind,
    status: 'ok',
    ...(originalAvailable !== undefined ? { originalAvailable } : {}),
    ...(row.canDownloadOriginal !== undefined ? { canDownloadOriginal: row.canDownloadOriginal } : {}),
    ...(opts.downloadStatus ? { downloadStatus: opts.downloadStatus } : {}),
    ...(opts.downloadError ? { downloadError: opts.downloadError } : {}),
    ...(row.variant ? { variant: row.variant } : {}),
  };
  if (row.mediaStatus === 'missing' && !opts.upgradedOriginal) {
    return {
      ...baseItem,
      status: 'unavailable',
      reason: 'NAS 档案该图片资源缺失',
      ...(row.mediaKind === 'image' && originalAvailable === false ? { thumbnailOnly: true } : {}),
    };
  }
  if (!opts.fetchBytes) {
    return {
      ...baseItem,
      ...(row.mediaKind === 'image' && originalAvailable === false ? { thumbnailOnly: true } : {}),
      ...(!targetUrl ? { status: 'unavailable', reason: 'NAS 未提供图片地址' } : {}),
    };
  }
  if (!targetUrl) {
    return {
      ...baseItem,
      status: 'unavailable',
      reason: 'NAS 未提供可下载图片地址',
    };
  }
  try {
    const fetched = await fetchNasImageBytes(
      auth,
      targetUrl,
      row.mediaKind,
      opts.fetchTimeoutMs,
      opts.cacheDir,
      opts.signal,
    );
    const thumbnailOnly =
      row.mediaKind === 'image'
        ? opts.upgradedOriginal
          ? fetched.likelyThumb
          : originalAvailable === false || fetched.likelyThumb
        : false;
    return {
      ...baseItem,
      status: 'ok',
      thumbnailOnly,
      ...(fetched.width !== undefined ? { width: fetched.width } : {}),
      ...(fetched.height !== undefined ? { height: fetched.height } : {}),
      mime: fetched.mime,
      sha256: fetched.sha256,
      ...(fetched.imagePath ? { imagePath: fetched.imagePath } : {}),
      bytes: fetched.bytes,
    };
  } catch (err) {
    if (opts.signal?.aborted) throw err;
    return {
      ...baseItem,
      status: 'error',
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

interface ScannedNasRow {
  row: NasRawMediaRow;
  pageStartCursor: string | null;
  usedFts: boolean;
}

interface NasWindowScanResult {
  rows: ScannedNasRow[];
  streamDesc: boolean;
  initialBeforeCursor: string | null;
  hasMoreRemote: boolean;
  nextServerCursor: string | null;
  finalUsedFts: boolean;
}

async function scanNasWindow(
  auth: NasAuthContext,
  query: NormalizedMediaQuery,
  sessions: NasSessionEntry[],
  sessionNames: Map<string, string>,
  deps: ReadWechatMediaDeps,
  signal?: AbortSignal,
): Promise<NasWindowScanResult> {
  let targetSessions: string[] = [];
  if (query.session) {
    if (isDirectNasChatId(query.session)) {
      targetSessions = [query.session];
    } else {
      const matched = resolveNasSessions(sessions, query.session);
      if (matched.length === 0) {
        return {
          rows: [],
          streamDesc: false,
          initialBeforeCursor: null,
          hasMoreRemote: false,
          nextServerCursor: null,
          finalUsedFts: false,
        };
      }
      targetSessions = matched.slice(0, 3).map((s) => s.session);
    }
  } else {
    targetSessions = [''];
  }
  const singleDate = singleAsiaShanghaiDate(query.sinceMs, query.untilMs);
  const senderNeedle = query.sender.toLowerCase();
  const streamDesc = query.order === 'desc' && targetSessions.length === 1;
  const nasCursor = query.cursor?.s === 'nas' ? query.cursor : null;
  const initialBeforeCursor = streamDesc && nasCursor?.b !== undefined ? nasCursor.b : null;
  const cutoffTs = streamDesc ? nasCursor?.ct : undefined;
  const cutoffId = streamDesc ? nasCursor?.ci : undefined;
  const earlyStopTarget =
    streamDesc && query.sinceMs === null
      ? query.maxImages === 0
        ? MAX_INDEX_ITEMS + 1
        : Math.max(query.maxImages * 2, 4)
      : null;
  const nowFn = deps.now ?? Date.now;
  const scanDeadlineMs = nowFn() + Math.max(1000, deps.scanBudgetMs ?? DEFAULT_SCAN_BUDGET_MS);
  const seenIds = new Set<number>();
  const rows: ScannedNasRow[] = [];
  let skipPages = 0;
  let windowPages = 0;
  let hasMoreRemote = false;
  let nextServerCursor: string | null = null;
  let finalUsedFts = Boolean(streamDesc && nasCursor?.fts);

  for (const targetSession of targetSessions) {
    let beforeCursor: string | null = streamDesc ? initialBeforeCursor : null;
    let useFts = streamDesc && Boolean(nasCursor?.fts) && !query.includeStickers && !singleDate;
    let consecutiveSkipPages = 0;
    const seenCursors = new Set<string>();
    while (true) {
      if (beforeCursor !== null) {
        if (seenCursors.has(beforeCursor)) break;
        seenCursors.add(beforeCursor);
      }
      const pageStartCursor = beforeCursor;
      const pageUsedFts = useFts;
      finalUsedFts = pageUsedFts;
      const params = new URLSearchParams();
      params.set('limit', '100');
      if (targetSession) params.set('session', targetSession);
      if (singleDate) params.set('date', singleDate);
      if (pageUsedFts) params.set('q', '[图片]');
      if (pageStartCursor) params.set('before', pageStartCursor);
      const payload = await fetchNasJsonWithAuth(
        `${auth.baseUrl}/api/messages?${params.toString()}`,
        { signal },
        auth,
      );
      const rawList = extractNasResponseArray(payload);
      if (rawList.length === 0) break;
      let pageMinTsMs: number | null = null;
      let sawOlderThanSince = false;
      for (const raw of rawList) {
        const rec = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
        const tsNum = Number(rec?.ts ?? rec?.timestamp ?? 0);
        const tsMs =
          Number.isFinite(tsNum) && tsNum > 0
            ? (tsNum < 10_000_000_000 ? Math.floor(tsNum * 1000) : Math.floor(tsNum))
            : null;
        if (tsMs !== null && (pageMinTsMs === null || tsMs < pageMinTsMs)) {
          pageMinTsMs = tsMs;
        }
        if (query.sinceMs !== null && tsMs !== null && tsMs < query.sinceMs) {
          sawOlderThanSince = true;
          continue;
        }
        if (query.untilMs !== null && tsMs !== null && tsMs > query.untilMs) {
          continue;
        }
        const parsed = parseNasMediaRow(raw, sessionNames);
        if (!parsed) continue;
        if (!query.includeStickers && parsed.mediaKind !== 'image') continue;
        if (query.hdOnly && parsed.originalAvailable !== true) continue;
        if (senderNeedle) {
          const hay = `${parsed.sender} ${parsed.senderId || ''}`.toLowerCase();
          if (!hay.includes(senderNeedle)) continue;
        }
        if (cutoffTs !== undefined && cutoffId !== undefined) {
          if (parsed.ts > cutoffTs || (parsed.ts === cutoffTs && parsed.id >= cutoffId)) {
            continue;
          }
        }
        if (seenIds.has(parsed.id)) continue;
        seenIds.add(parsed.id);
        rows.push({ row: parsed, pageStartCursor, usedFts: pageUsedFts });
      }
      const isPreWindowSkipPage =
        query.untilMs !== null && pageMinTsMs !== null && pageMinTsMs > query.untilMs;
      if (isPreWindowSkipPage) {
        skipPages += 1;
        consecutiveSkipPages += 1;
        if (
          !useFts &&
          !query.includeStickers &&
          !singleDate &&
          query.untilMs !== null &&
          consecutiveSkipPages >= NAS_FTS_FALLBACK_SKIP_THRESHOLD
        ) {
          useFts = true;
        }
      } else {
        windowPages += 1;
        consecutiveSkipPages = 0;
      }
      const next = extractNasNextCursor(payload);
      const hasStrictNext = Boolean(next && next !== pageStartCursor && !seenCursors.has(next));
      if (!hasStrictNext || sawOlderThanSince) {
        if (streamDesc) {
          hasMoreRemote = false;
          nextServerCursor = null;
        }
        break;
      }
      if (streamDesc) {
        nextServerCursor = next;
      }
      if (earlyStopTarget !== null && rows.length >= earlyStopTarget) {
        hasMoreRemote = true;
        break;
      }
      if (
        skipPages >= MAX_NAS_PRE_WINDOW_SKIP_PAGES ||
        windowPages >= MAX_NAS_WINDOW_PAGES ||
        nowFn() >= scanDeadlineMs
      ) {
        if (streamDesc) {
          hasMoreRemote = true;
        }
        break;
      }
      beforeCursor = next;
    }
  }
  return {
    rows,
    streamDesc,
    initialBeforeCursor,
    hasMoreRemote,
    nextServerCursor,
    finalUsedFts,
  };
}

export async function lookupNasMedia(
  deps: ReadWechatMediaDeps,
  query: NormalizedMediaQuery,
  opts: ReadWechatMediaOptions = {},
): Promise<ReadWechatMediaResult> {
  const nasOptions = {
    ...(deps.nas ?? {}),
    baseUrl: deps.nas?.baseUrl ?? DEFAULT_NAS_ARCHIVE_URL,
  };
  const auth = resolveNasAuthContext(nasOptions);
  const fetchTimeoutMs = Math.max(1000, deps.fetchTimeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS);
  const cacheDir = deps.cacheDir ?? deps.images?.dir;
  const allowDownload = opts.allowDownloadOriginal !== false;
  const downgradeReadonly = query.downloadOriginal && !allowDownload;
  const activeDownload = query.downloadOriginal && allowDownload;

  let sessions: NasSessionEntry[] = [];
  const sessionNames = new Map<string, string>();
  try {
    sessions = await listNasSessions(nasOptions, opts.signal);
    for (const s of sessions) {
      if (s.session && s.name) sessionNames.set(s.session, s.name);
    }
  } catch (err) {
    if (opts.signal?.aborted) throw err;
  }

  let nasWorkerOnline: boolean | undefined;
  const readChatIds = new Set<string>();
  const seenHashes = new Set<string>();

  if (query.nasMessageIds.length > 0) {
    const fetchedRows: Array<{ id: number; row: NasRawMediaRow | null; reason?: string }> = [];
    for (const id of query.nasMessageIds) {
      try {
        const raw = await fetchNasJsonWithAuth(`${auth.baseUrl}/api/message/${id}`, { signal: opts.signal }, auth);
        const parsed = parseNasMediaRow(raw, sessionNames);
        if (!parsed) {
          fetchedRows.push({ id, row: null, reason: '该 NAS 消息不是图片或表情消息' });
        } else {
          if (parsed.session) readChatIds.add(parsed.session);
          fetchedRows.push({ id, row: parsed });
        }
      } catch (err) {
        if (opts.signal?.aborted) throw err;
        const reason =
          err instanceof WxarcBridgeHttpError && err.statusCode === 404
            ? 'NAS 档案未找到该消息'
            : err instanceof Error
              ? err.message
              : String(err);
        fetchedRows.push({ id, row: null, reason });
      }
    }

    const candidates = fetchedRows.filter((entry): entry is { id: number; row: NasRawMediaRow } => entry.row !== null);
    const needDownloadIds = activeDownload
      ? candidates
          .filter((c) => c.row.mediaKind === 'image' && c.row.originalAvailable !== true && c.row.canDownloadOriginal)
          .map((c) => c.id)
      : [];
    let preflight: NasDownloadsState = { jobs: new Map() };
    if (needDownloadIds.length > 0) {
      try {
        preflight = await fetchNasDownloadsState(auth, needDownloadIds, opts.signal);
        nasWorkerOnline = preflight.workerOnline;
      } catch (err) {
        if (opts.signal?.aborted) throw err;
      }
    } else if (!downgradeReadonly && candidates.some((c) => c.row.originalAvailable === false && c.row.canDownloadOriginal)) {
      try {
        const probe = await fetchNasDownloadsState(auth, [], opts.signal);
        nasWorkerOnline = probe.workerOnline;
      } catch (err) {
        if (opts.signal?.aborted) throw err;
      }
    }

    const items: ReadWechatMediaItem[] = [];
    let hdCount = 0;
    let thumbCount = 0;
    let returnedImageCount = 0;
    for (const entry of fetchedRows) {
      if (!entry.row) {
        items.push({
          source: 'nas',
          id: `nas:${entry.id}`,
          nasMessageId: entry.id,
          session: '',
          sender: '',
          occurredAt: '',
          ts: 0,
          mediaKind: 'image',
          status: 'unavailable',
          reason: entry.reason ?? 'NAS 图片不可用',
        });
        continue;
      }
      const row = entry.row;
      let targetUrl = row.mediaUrl;
      let downloadStatus: ReadWechatMediaDownloadStatus | undefined = downgradeReadonly
        ? 'readonly_in_group_turn'
        : undefined;
      let downloadError: string | undefined;
      let upgradedOriginal = false;
      if (activeDownload) {
        const dl = await resolveDownloadOriginal(auth, row, preflight, deps, opts.signal);
        targetUrl = dl.url;
        downloadStatus = dl.downloadStatus;
        downloadError = dl.downloadError;
        upgradedOriginal = dl.upgradedOriginal;
        if (dl.workerOnline !== undefined) nasWorkerOnline = dl.workerOnline;
        if (dl.workerOnline === false) preflight.workerOnline = false;
      }
      const fetchBytes = query.maxImages > 0 && returnedImageCount < query.maxImages;
      const item = await buildNasItem(auth, row, targetUrl, {
        fetchBytes,
        fetchTimeoutMs,
        cacheDir,
        downloadStatus,
        downloadError,
        upgradedOriginal,
        signal: opts.signal,
      });
      if (item.sha256 && seenHashes.has(item.sha256)) continue;
      if (item.sha256) seenHashes.add(item.sha256);
      if (item.originalAvailable === true || (item.status === 'ok' && item.thumbnailOnly === false)) {
        hdCount += 1;
      } else if (item.mediaKind === 'image') {
        thumbCount += 1;
      }
      if (item.status === 'ok' && item.bytes) returnedImageCount += 1;
      items.push(item);
    }
    return {
      ok: true,
      sourceUsed: items.length > 0 ? 'nas' : 'none',
      ...(nasWorkerOnline !== undefined ? { nasWorkerOnline } : {}),
      totalMatchedImages: candidates.length,
      hdCount,
      thumbCount,
      returnedImageCount,
      hasMore: false,
      readChatIds: Array.from(readChatIds),
      items,
    };
  }

  const scanned = await scanNasWindow(auth, query, sessions, sessionNames, deps, opts.signal);
  const sorted = [...scanned.rows].sort((a, b) => {
    const cmp = a.row.ts !== b.row.ts ? a.row.ts - b.row.ts : a.row.id - b.row.id;
    return query.order === 'asc' ? cmp : -cmp;
  });
  let hdCount = 0;
  let thumbCount = 0;
  for (const entry of sorted) {
    if (entry.row.session) readChatIds.add(entry.row.session);
    if (entry.row.originalAvailable === true) hdCount += 1;
    else if (entry.row.mediaKind === 'image') thumbCount += 1;
  }

  const offset = !scanned.streamDesc && query.cursor?.s === 'nas' ? query.cursor.o : 0;
  const items: ReadWechatMediaItem[] = [];
  let returnedImageCount = 0;
  let cursorIdx = offset;

  if (query.maxImages === 0) {
    const slice = sorted.slice(offset, offset + MAX_INDEX_ITEMS);
    cursorIdx = offset + slice.length;
    for (const entry of slice) {
      items.push(
        await buildNasItem(auth, entry.row, entry.row.mediaUrl, {
          fetchBytes: false,
          fetchTimeoutMs,
          cacheDir,
          downloadStatus: downgradeReadonly ? 'readonly_in_group_turn' : undefined,
          signal: opts.signal,
        }),
      );
    }
  } else {
    while (cursorIdx < sorted.length && returnedImageCount < query.maxImages) {
      const entry = sorted[cursorIdx]!;
      cursorIdx += 1;
      const item = await buildNasItem(auth, entry.row, entry.row.mediaUrl, {
        fetchBytes: true,
        fetchTimeoutMs,
        cacheDir,
        downloadStatus: downgradeReadonly ? 'readonly_in_group_turn' : undefined,
        signal: opts.signal,
      });
      if (item.sha256 && seenHashes.has(item.sha256)) continue;
      if (item.sha256) seenHashes.add(item.sha256);
      if (item.status === 'ok' && item.bytes) returnedImageCount += 1;
      items.push(item);
    }
  }

  if (!downgradeReadonly && thumbCount > 0 && sorted.some((e) => e.row.canDownloadOriginal)) {
    try {
      const probe = await fetchNasDownloadsState(auth, [], opts.signal);
      nasWorkerOnline = probe.workerOnline;
    } catch (err) {
      if (opts.signal?.aborted) throw err;
    }
  }

  let hasMore = false;
  let nextCursor: string | undefined;
  if (scanned.streamDesc) {
    const lastConsumed = cursorIdx > 0 ? sorted[cursorIdx - 1] : undefined;
    if (cursorIdx < sorted.length) {
      const nextEntry = sorted[cursorIdx]!;
      hasMore = true;
      nextCursor = encodeMediaCursor({
        v: 1,
        s: 'nas',
        o: 0,
        b: nextEntry.pageStartCursor,
        ...(lastConsumed ? { ct: lastConsumed.row.ts, ci: lastConsumed.row.id } : {}),
        ...(nextEntry.usedFts ? { fts: true } : {}),
      });
    } else if (
      scanned.hasMoreRemote &&
      scanned.nextServerCursor !== null &&
      scanned.nextServerCursor !== scanned.initialBeforeCursor
    ) {
      hasMore = true;
      nextCursor = encodeMediaCursor({
        v: 1,
        s: 'nas',
        o: 0,
        b: scanned.nextServerCursor,
        ...(lastConsumed ? { ct: lastConsumed.row.ts, ci: lastConsumed.row.id } : {}),
        ...(scanned.finalUsedFts ? { fts: true } : {}),
      });
    }
  } else if (cursorIdx < sorted.length) {
    hasMore = true;
    nextCursor = encodeMediaCursor({ v: 1, s: 'nas', o: cursorIdx });
  }

  return {
    ok: true,
    sourceUsed: sorted.length > 0 ? 'nas' : 'none',
    ...(nasWorkerOnline !== undefined ? { nasWorkerOnline } : {}),
    totalMatchedImages: sorted.length,
    hdCount,
    thumbCount,
    returnedImageCount,
    hasMore,
    ...(nextCursor ? { nextCursor } : {}),
    readChatIds: Array.from(readChatIds),
    items,
  };
}

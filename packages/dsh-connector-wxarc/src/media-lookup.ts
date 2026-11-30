import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { Store, WxarcEvent } from './core.js';
import type { ImageReader, LocalRefreshKind } from './images.js';
import {
  baseLocalType,
  decodeMediaCursor,
  encodeMediaCursor,
  formatOccurredAt,
  lookupNasMedia,
} from './media-lookup-nas.js';
import type { NormalizedMediaQuery } from './media-lookup-nas.js';
import { parseNasTimeBoundMs } from './nas-search.js';
import type { NasSearchOptions } from './nas-search.js';
import { openReadOnly } from './source.js';
import { listRoomTargets, resolveUniqueTarget } from './targets.js';

export const LOCAL_PHOTO_URL_RE = /^\/preview\/[1-9]\d*$/;
export const LOCAL_STICKER_URL_RE = /^\/emoji\/[a-f0-9]{32}$/;

const DEFAULT_MAX_IMAGES = 4;
const MAX_ALLOWED_IMAGES = 6;
const DEFAULT_WINDOW_SEC = 300;
const MAX_WINDOW_SEC = 7 * 86_400;
const DEFAULT_FETCH_TIMEOUT_MS = 10_000;
const MAX_LOCAL_SCAN_ROWS = 4000;
const MAX_INDEX_ITEMS = 20;

export type ReadWechatMediaDownloadStatus =
  | 'already_available'
  | 'downloaded'
  | 'worker_offline'
  | 'not_supported'
  | 'failed'
  | 'timed_out'
  | 'readonly_in_group_turn';

export interface ReadWechatMediaArgs {
  source?: 'auto' | 'nas' | 'local';
  nasMessageIds?: Array<number | string>;
  seqs?: number[];
  eventIds?: number[];
  session?: string;
  since?: string;
  until?: string;
  aroundTs?: number;
  windowSec?: number;
  sender?: string;
  cursor?: string;
  includeStickers?: boolean;
  hdOnly?: boolean;
  order?: 'desc' | 'asc';
  maxImages?: number;
  downloadOriginal?: boolean;
}

export interface ReadWechatMediaItem {
  source: 'nas' | 'local';
  id: string;
  seq?: number;
  eventId?: number;
  nasMessageId?: number;
  session: string;
  sessionName?: string;
  sender: string;
  occurredAt: string;
  ts: number;
  mediaKind: 'image' | 'sticker';
  status: 'ok' | 'unavailable' | 'not_in_live_index' | 'error';
  reason?: string;
  originalAvailable?: boolean;
  thumbnailOnly?: boolean;
  canDownloadOriginal?: boolean;
  downloadStatus?: ReadWechatMediaDownloadStatus;
  downloadError?: string;
  variant?: string;
  width?: number;
  height?: number;
  mime?: string;
  sha256?: string;
  imagePath?: string;
  bytes?: Buffer;
}

export interface ReadWechatMediaResult {
  ok: true;
  sourceUsed: 'nas' | 'local' | 'both' | 'none';
  nasWorkerOnline?: boolean;
  totalMatchedImages: number;
  hdCount: number;
  thumbCount: number;
  returnedImageCount: number;
  hasMore: boolean;
  nextCursor?: string;
  readChatIds: string[];
  items: ReadWechatMediaItem[];
}

export interface ReadWechatMediaDeps {
  store?: Pick<Store, 'db'>;
  images?: Pick<ImageReader, 'readOnDemand' | 'dir'>;
  wxarcHome?: string;
  cacheDir?: string;
  rules?: Array<{ kind?: string; sourceId?: string; title?: string }>;
  nas?: NasSearchOptions & { cookieHeader?: string };
  pollIntervalMs?: number;
  downloadTimeoutMs?: number;
  fetchTimeoutMs?: number;
  scanBudgetMs?: number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  now?: () => number;
}

export interface ReadWechatMediaOptions {
  signal?: AbortSignal;
  allowDownloadOriginal?: boolean;
}

interface StoredEventDbRow {
  seq: number;
  event_id: number;
  payload: string;
  received_at: string;
}

interface SearchMsgDbRow {
  id: number;
  session: string;
  sender: string;
  ts: number;
  local_type: number;
  text: string;
}

interface LocalCandidate {
  id: string;
  seq?: number;
  eventId: number;
  refreshKind: LocalRefreshKind;
  session: string;
  sessionName?: string;
  sender: string;
  senderId?: string;
  ts: number;
  localType: number;
  text: string;
  mediaKind: 'image' | 'sticker';
  cachedThumb?: boolean;
}

function parsePositiveIntList(
  values: Array<number | string> | undefined,
  fieldName: string,
): number[] {
  if (!values || values.length === 0) return [];
  const out: number[] = [];
  const seen = new Set<number>();
  for (const raw of values) {
    const num = typeof raw === 'number' ? raw : /^\d+$/.test(String(raw).trim()) ? Number(String(raw).trim()) : NaN;
    if (!Number.isSafeInteger(num) || num <= 0) {
      throw new Error(`${fieldName} 包含无效的正整数 ID`);
    }
    if (!seen.has(num)) {
      seen.add(num);
      out.push(num);
    }
  }
  return out;
}

function normalizeQuery(
  args: ReadWechatMediaArgs,
  opts: ReadWechatMediaOptions = {},
): NormalizedMediaQuery {
  const source = args.source ?? 'auto';
  if (source !== 'auto' && source !== 'nas' && source !== 'local') {
    throw new Error('source 必须为 auto、nas 或 local');
  }
  const nasMessageIds = parsePositiveIntList(args.nasMessageIds, 'nasMessageIds');
  const seqs = parsePositiveIntList(args.seqs, 'seqs');
  const eventIds = parsePositiveIntList(args.eventIds, 'eventIds');
  const order = args.order ?? 'desc';
  if (order !== 'desc' && order !== 'asc') {
    throw new Error('order 必须为 desc 或 asc');
  }
  const maxImages = args.maxImages === undefined ? DEFAULT_MAX_IMAGES : args.maxImages;
  if (!Number.isSafeInteger(maxImages) || maxImages < 0 || maxImages > MAX_ALLOWED_IMAGES) {
    throw new Error(`maxImages 必须为 0–${MAX_ALLOWED_IMAGES} 的整数`);
  }
  const downloadOriginal = Boolean(args.downloadOriginal);
  const allowDownload = opts.allowDownloadOriginal !== false;
  if (downloadOriginal && allowDownload) {
    if (nasMessageIds.length === 0) {
      throw new Error('downloadOriginal 仅支持明确指定 1–2 个 nasMessageIds，禁止用于窗口批量扫描');
    }
    if (nasMessageIds.length > 2) {
      throw new Error('downloadOriginal 单次最多支持 2 个 nasMessageIds');
    }
    if (source === 'local') {
      throw new Error('downloadOriginal 仅支持 NAS 档案图片');
    }
  }
  if (source === 'local' && nasMessageIds.length > 0) {
    throw new Error('source=local 不支持 nasMessageIds');
  }
  if (source === 'nas' && (seqs.length > 0 || eventIds.length > 0)) {
    throw new Error('source=nas 不支持 seqs 或 eventIds');
  }
  let centerMs: number | null = null;
  if (args.aroundTs !== undefined) {
    if (typeof args.aroundTs !== 'number' || !Number.isFinite(args.aroundTs) || args.aroundTs <= 0) {
      throw new Error('aroundTs 必须为有效时间戳');
    }
    centerMs = args.aroundTs < 10_000_000_000 ? Math.floor(args.aroundTs * 1000) : Math.floor(args.aroundTs);
  }
  const windowSec =
    args.windowSec !== undefined
      ? Math.max(1, Math.min(MAX_WINDOW_SEC, Math.floor(args.windowSec)))
      : DEFAULT_WINDOW_SEC;
  let sinceMs: number | null = null;
  if (args.since !== undefined && args.since.trim() !== '') {
    sinceMs = parseNasTimeBoundMs(args.since, false);
    if (sinceMs === null) throw new Error('since 时间格式无效');
  } else if (centerMs !== null) {
    sinceMs = centerMs - windowSec * 1000;
  }
  let untilMs: number | null = null;
  if (args.until !== undefined && args.until.trim() !== '') {
    untilMs = parseNasTimeBoundMs(args.until, true);
    if (untilMs === null) throw new Error('until 时间格式无效');
  } else if (centerMs !== null) {
    untilMs = centerMs + windowSec * 1000;
  }
  if (sinceMs !== null && untilMs !== null && sinceMs > untilMs) {
    throw new Error('since 时间晚于 until 时间');
  }
  const session = typeof args.session === 'string' ? args.session.trim() : '';
  const sender = typeof args.sender === 'string' ? args.sender.trim() : '';
  const cursor = decodeMediaCursor(args.cursor);
  const hasSelector =
    nasMessageIds.length > 0 ||
    seqs.length > 0 ||
    eventIds.length > 0 ||
    Boolean(session) ||
    Boolean(sender) ||
    sinceMs !== null ||
    untilMs !== null ||
    cursor !== null;
  if (!hasSelector) {
    throw new Error('wxarc_read_media 至少需要提供一个定位条件（nasMessageIds、seqs、eventIds、session、sender、since/until、aroundTs 或 cursor）');
  }
  return {
    source,
    nasMessageIds,
    seqs,
    eventIds,
    session,
    sender,
    sinceMs,
    untilMs,
    cursor,
    includeStickers: Boolean(args.includeStickers),
    hdOnly: Boolean(args.hdOnly),
    order,
    maxImages,
    downloadOriginal,
  };
}

function openSearchDbIfPresent(wxarcHome: string | undefined): DatabaseSync | null {
  if (!wxarcHome || !wxarcHome.trim()) return null;
  const dbPath = join(wxarcHome, 'search.db');
  if (!existsSync(dbPath)) return null;
  try {
    return openReadOnly(dbPath);
  } catch {
    return null;
  }
}

function normalizeSessionNeedle(raw: string): string {
  return raw.replace(/^wechat:/i, '').replace(/\s+/g, '').toLowerCase();
}

function resolveLocalSessions(
  deps: ReadWechatMediaDeps,
  searchDb: DatabaseSync | null,
  sessionInput: string,
): { allowedIds: Set<string> | null; nameById: Map<string, string> } {
  const nameById = new Map<string, string>();
  const targets = deps.store?.db
    ? listRoomTargets({ db: deps.store.db, rules: deps.rules }, 200)
    : [];
  for (const t of targets) {
    if (t.chatId && t.title) nameById.set(t.chatId, t.title);
  }
  if (searchDb) {
    try {
      const hasNames = Boolean(
        searchDb
          .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='names'")
          .get(),
      );
      if (hasNames) {
        const rows = searchDb
          .prepare('SELECT username, name FROM names')
          .all() as unknown as Array<{ username?: string; name?: string }>;
        for (const r of rows) {
          if (typeof r.username === 'string' && r.username.trim() && typeof r.name === 'string' && r.name.trim()) {
            if (!nameById.has(r.username.trim())) nameById.set(r.username.trim(), r.name.trim());
          }
        }
      }
    } catch {
      void 0;
    }
  }
  if (!sessionInput) return { allowedIds: null, nameById };
  const stripped = sessionInput.replace(/^wechat:/i, '').trim();
  const needle = normalizeSessionNeedle(stripped);
  const exact = new Set<string>();
  const partial = new Set<string>();
  if (deps.store?.db) {
    const resolved = resolveUniqueTarget({ db: deps.store.db, rules: deps.rules }, stripped);
    if (resolved.ok) {
      exact.add(resolved.target.chatId);
    } else if (resolved.status === 'ambiguous') {
      for (const c of resolved.candidates) partial.add(c.chatId);
    }
  }
  for (const t of targets) {
    if (normalizeSessionNeedle(t.chatId) === needle || normalizeSessionNeedle(t.title) === needle) {
      exact.add(t.chatId);
    } else if (
      normalizeSessionNeedle(t.chatId).includes(needle) ||
      normalizeSessionNeedle(t.title).includes(needle)
    ) {
      partial.add(t.chatId);
    }
  }
  if (searchDb) {
    try {
      const directRow = searchDb
        .prepare('SELECT DISTINCT session FROM msgs WHERE lower(session)=lower(?) LIMIT 5')
        .all(stripped) as unknown as Array<{ session?: string }>;
      for (const r of directRow) {
        if (typeof r.session === 'string' && r.session.trim()) exact.add(r.session.trim());
      }
      for (const [id, name] of nameById.entries()) {
        const normName = normalizeSessionNeedle(name);
        if (normName === needle) exact.add(id);
        else if (normName.includes(needle)) partial.add(id);
      }
    } catch {
      void 0;
    }
  }
  return { allowedIds: exact.size > 0 ? exact : partial, nameById };
}

function eventRowToCandidate(row: StoredEventDbRow): LocalCandidate | null {
  let ev: WxarcEvent;
  try {
    ev = JSON.parse(row.payload) as WxarcEvent;
  } catch {
    return null;
  }
  const base = baseLocalType(ev.local_type);
  if (base !== 3 && base !== 47) return null;
  const tsNum = typeof ev.ts === 'number' && Number.isFinite(ev.ts) ? ev.ts : 0;
  const ts = tsNum >= 10_000_000_000 ? Math.floor(tsNum / 1000) : Math.floor(tsNum);
  const session = typeof ev.session === 'string' ? ev.session.trim() : '';
  const sessionName = typeof ev.session_name === 'string' && ev.session_name.trim() ? ev.session_name.trim() : undefined;
  const sender = typeof ev.sender === 'string' ? ev.sender.trim() : '';
  const senderId = typeof ev.senderId === 'string' && ev.senderId.trim() ? ev.senderId.trim() : undefined;
  return {
    id: `seq:${row.seq}`,
    seq: row.seq,
    eventId: row.event_id,
    refreshKind: 'text',
    session,
    ...(sessionName ? { sessionName } : {}),
    sender: sender || senderId || '',
    ...(senderId ? { senderId } : {}),
    ts,
    localType: ev.local_type ?? base,
    text: typeof ev.text === 'string' ? ev.text : '',
    mediaKind: base === 47 ? 'sticker' : 'image',
    ...(ev.image?.thumbnailOnly !== undefined ? { cachedThumb: Boolean(ev.image.thumbnailOnly) } : {}),
  };
}

function searchRowToCandidate(
  row: SearchMsgDbRow,
  nameById: Map<string, string>,
): LocalCandidate | null {
  const base = baseLocalType(row.local_type);
  if (base !== 3 && base !== 47) return null;
  const tsNum = Number(row.ts) || 0;
  const ts = tsNum >= 10_000_000_000 ? Math.floor(tsNum / 1000) : Math.floor(tsNum);
  const session = typeof row.session === 'string' ? row.session.trim() : '';
  const senderRaw = typeof row.sender === 'string' ? row.sender.trim() : '';
  const senderName = nameById.get(senderRaw);
  const sessionName = nameById.get(session);
  return {
    id: `msg:${row.id}`,
    eventId: row.id,
    refreshKind: 'message',
    session,
    ...(sessionName ? { sessionName } : {}),
    sender: senderName || senderRaw,
    ...(senderName && senderRaw ? { senderId: senderRaw } : {}),
    ts,
    localType: row.local_type,
    text: typeof row.text === 'string' ? row.text : '',
    mediaKind: base === 47 ? 'sticker' : 'image',
  };
}

async function readLocalCandidate(
  deps: ReadWechatMediaDeps,
  candidate: LocalCandidate,
  fetchBytes: boolean,
  signal?: AbortSignal,
): Promise<ReadWechatMediaItem> {
  const baseItem: ReadWechatMediaItem = {
    source: 'local',
    id: candidate.id,
    ...(candidate.seq !== undefined ? { seq: candidate.seq } : {}),
    eventId: candidate.eventId,
    session: candidate.session,
    ...(candidate.sessionName ? { sessionName: candidate.sessionName } : {}),
    sender: candidate.sender,
    occurredAt: formatOccurredAt(candidate.ts),
    ts: candidate.ts,
    mediaKind: candidate.mediaKind,
    status: 'ok',
  };
  if (!fetchBytes) {
    return {
      ...baseItem,
      ...(candidate.mediaKind === 'image' && candidate.cachedThumb !== undefined
        ? { originalAvailable: !candidate.cachedThumb, thumbnailOnly: candidate.cachedThumb }
        : {}),
    };
  }
  if (!deps.images) {
    return {
      ...baseItem,
      status: 'unavailable',
      reason: '本地图片读取器未配置',
    };
  }
  const fetchTimeoutMs = Math.max(1000, deps.fetchTimeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS);
  const effectiveSignal = signal ?? new AbortController().signal;
  const read = await deps.images.readOnDemand(
    {
      id: candidate.eventId,
      kind: candidate.refreshKind,
      session: candidate.session,
      text: candidate.text,
      ts: candidate.ts,
      local_type: candidate.localType,
    },
    effectiveSignal,
    {
      refreshKind: candidate.refreshKind,
      thumbGraceSeconds: 0,
      fetchTimeoutMs,
    },
  );
  if (read.status === 'ok' && read.image && read.bytes) {
    const thumbnailOnly = Boolean(read.thumbnailOnly);
    return {
      ...baseItem,
      status: 'ok',
      ...(candidate.mediaKind === 'image' ? { originalAvailable: !thumbnailOnly } : {}),
      thumbnailOnly,
      ...(read.variant ? { variant: read.variant } : {}),
      ...(read.width !== undefined ? { width: read.width } : {}),
      ...(read.height !== undefined ? { height: read.height } : {}),
      mime: read.image.mediaType,
      sha256: read.image.hash,
      imagePath: read.image.path,
      bytes: read.bytes,
    };
  }
  if (read.status === 'error' && read.error?.includes('来源已改变')) {
    return {
      ...baseItem,
      status: 'not_in_live_index',
      reason: read.error,
    };
  }
  return {
    ...baseItem,
    status: read.status === 'unavailable' ? 'unavailable' : 'error',
    reason: read.error ?? '读取本地图片失败',
  };
}

function emptyMediaResult(): ReadWechatMediaResult {
  return {
    ok: true,
    sourceUsed: 'none',
    totalMatchedImages: 0,
    hdCount: 0,
    thumbCount: 0,
    returnedImageCount: 0,
    hasMore: false,
    readChatIds: [],
    items: [],
  };
}

async function lookupLocalMedia(
  deps: ReadWechatMediaDeps,
  query: NormalizedMediaQuery,
  opts: ReadWechatMediaOptions = {},
): Promise<ReadWechatMediaResult> {
  const db = deps.store?.db;
  const searchDb = openSearchDbIfPresent(deps.wxarcHome);
  try {
    const readChatIds = new Set<string>();
    const seenHashes = new Set<string>();

    if (query.seqs.length > 0 || query.eventIds.length > 0) {
      const { nameById } = resolveLocalSessions(deps, searchDb, '');
      const entries: Array<{ candidate?: LocalCandidate; missing?: ReadWechatMediaItem }> = [];
      for (const seq of query.seqs) {
        const row = db
          ? (db
              .prepare("SELECT seq, event_id, payload, received_at FROM events WHERE kind='text' AND seq=?")
              .get(seq) as StoredEventDbRow | undefined)
          : undefined;
        if (!row) {
          entries.push({
            missing: {
              source: 'local',
              id: `seq:${seq}`,
              seq,
              session: '',
              sender: '',
              occurredAt: '',
              ts: 0,
              mediaKind: 'image',
              status: 'not_in_live_index',
              reason: '本地事件库未找到该 seq',
            },
          });
          continue;
        }
        const cand = eventRowToCandidate(row);
        if (!cand) {
          entries.push({
            missing: {
              source: 'local',
              id: `seq:${seq}`,
              seq,
              eventId: row.event_id,
              session: '',
              sender: '',
              occurredAt: '',
              ts: 0,
              mediaKind: 'image',
              status: 'unavailable',
              reason: '该消息不是图片或表情消息',
            },
          });
          continue;
        }
        entries.push({ candidate: cand });
      }
      for (const eventId of query.eventIds) {
        const evRow = db
          ? (db
              .prepare("SELECT seq, event_id, payload, received_at FROM events WHERE kind='text' AND event_id=?")
              .get(eventId) as StoredEventDbRow | undefined)
          : undefined;
        if (evRow) {
          const cand = eventRowToCandidate(evRow);
          if (cand) {
            entries.push({ candidate: cand });
            continue;
          }
          entries.push({
            missing: {
              source: 'local',
              id: `event:${eventId}`,
              seq: evRow.seq,
              eventId,
              session: '',
              sender: '',
              occurredAt: '',
              ts: 0,
              mediaKind: 'image',
              status: 'unavailable',
              reason: '该消息不是图片或表情消息',
            },
          });
          continue;
        }
        const msgRow = searchDb
          ? (searchDb
              .prepare('SELECT id, session, sender, ts, local_type, text FROM msgs WHERE id=?')
              .get(eventId) as SearchMsgDbRow | undefined)
          : undefined;
        if (msgRow) {
          const cand = searchRowToCandidate(msgRow, nameById);
          if (cand) {
            entries.push({ candidate: cand });
            continue;
          }
          entries.push({
            missing: {
              source: 'local',
              id: `msg:${eventId}`,
              eventId,
              session: msgRow.session || '',
              sender: msgRow.sender || '',
              occurredAt: formatOccurredAt(msgRow.ts),
              ts: msgRow.ts,
              mediaKind: 'image',
              status: 'unavailable',
              reason: '该消息不是图片或表情消息',
            },
          });
          continue;
        }
        entries.push({
          missing: {
            source: 'local',
            id: `event:${eventId}`,
            eventId,
            session: '',
            sender: '',
            occurredAt: '',
            ts: 0,
            mediaKind: 'image',
            status: 'not_in_live_index',
            reason: '本地事件库与搜索索引中均未找到该消息',
          },
        });
      }

      const items: ReadWechatMediaItem[] = [];
      let matchedCount = 0;
      let hdCount = 0;
      let thumbCount = 0;
      let returnedImageCount = 0;
      for (const entry of entries) {
        if (entry.missing) {
          if (entry.missing.session) readChatIds.add(entry.missing.session);
          items.push(entry.missing);
          continue;
        }
        const cand = entry.candidate!;
        if (cand.session) readChatIds.add(cand.session);
        const fetchBytes = query.maxImages > 0 && returnedImageCount < query.maxImages;
        const item = await readLocalCandidate(deps, cand, fetchBytes, opts.signal);
        if (item.sha256 && seenHashes.has(item.sha256)) continue;
        if (item.sha256) seenHashes.add(item.sha256);
        if (query.hdOnly && (cand.cachedThumb === true || (item.status === 'ok' && item.thumbnailOnly))) {
          thumbCount += 1;
          continue;
        }
        matchedCount += 1;
        if (item.status === 'ok' && item.thumbnailOnly) thumbCount += 1;
        else if (cand.mediaKind === 'image') hdCount += 1;
        if (item.status === 'ok' && item.bytes) returnedImageCount += 1;
        items.push(item);
      }
      return {
        ok: true,
        sourceUsed: items.length > 0 ? 'local' : 'none',
        totalMatchedImages: matchedCount,
        hdCount,
        thumbCount,
        returnedImageCount,
        hasMore: false,
        readChatIds: Array.from(readChatIds),
        items,
      };
    }

    const { allowedIds, nameById } = resolveLocalSessions(deps, searchDb, query.session);
    if (allowedIds !== null && allowedIds.size === 0) {
      return emptyMediaResult();
    }
    const senderNeedle = query.sender.toLowerCase();
    const candidates: LocalCandidate[] = [];
    const dedupeKeys = new Set<string>();

    const matchesWindow = (cand: LocalCandidate): boolean => {
      if (!query.includeStickers && cand.mediaKind !== 'image') return false;
      if (query.hdOnly && cand.cachedThumb === true) return false;
      if (allowedIds !== null && !allowedIds.has(cand.session)) return false;
      if (senderNeedle) {
        const hay = `${cand.sender} ${cand.senderId || ''}`.toLowerCase();
        if (!hay.includes(senderNeedle)) return false;
      }
      const tsMs = cand.ts > 0 ? cand.ts * 1000 : null;
      if (query.sinceMs !== null && (tsMs === null || tsMs < query.sinceMs)) return false;
      if (query.untilMs !== null && (tsMs === null || tsMs > query.untilMs)) return false;
      return true;
    };

    if (db) {
      const rows = db
        .prepare("SELECT seq, event_id, payload, received_at FROM events WHERE kind='text' ORDER BY seq DESC LIMIT ?")
        .all(MAX_LOCAL_SCAN_ROWS) as unknown as StoredEventDbRow[];
      for (const row of rows) {
        const cand = eventRowToCandidate(row);
        if (!cand || !matchesWindow(cand)) continue;
        const key = `${cand.session}:${cand.ts}:${cand.mediaKind}:${cand.text}`;
        dedupeKeys.add(key);
        candidates.push(cand);
      }
    }

    if (searchDb) {
      try {
        const where: string[] = [
          query.includeStickers
            ? '((local_type & 4294967295) = 3 OR (local_type & 4294967295) = 47)'
            : '(local_type & 4294967295) = 3',
        ];
        const params: Array<string | number> = [];
        if (allowedIds !== null) {
          const ids = Array.from(allowedIds);
          where.push(`session IN (${ids.map(() => '?').join(',')})`);
          params.push(...ids);
        }
        if (query.sinceMs !== null) {
          where.push('ts >= ?');
          params.push(Math.floor(query.sinceMs / 1000));
        }
        if (query.untilMs !== null) {
          where.push('ts <= ?');
          params.push(Math.ceil(query.untilMs / 1000));
        }
        const sql = `SELECT id, session, sender, ts, local_type, text FROM msgs WHERE ${where.join(' AND ')} ORDER BY ts DESC, id DESC LIMIT ?`;
        const rows = searchDb
          .prepare(sql)
          .all(...params, MAX_LOCAL_SCAN_ROWS) as unknown as SearchMsgDbRow[];
        for (const row of rows) {
          const cand = searchRowToCandidate(row, nameById);
          if (!cand || !matchesWindow(cand)) continue;
          const key = `${cand.session}:${cand.ts}:${cand.mediaKind}:${cand.text}`;
          if (dedupeKeys.has(key)) continue;
          dedupeKeys.add(key);
          candidates.push(cand);
        }
      } catch {
        void 0;
      }
    }

    if (candidates.length === 0) {
      return emptyMediaResult();
    }

    candidates.sort((a, b) => {
      const cmp = a.ts !== b.ts ? a.ts - b.ts : a.eventId - b.eventId;
      return query.order === 'asc' ? cmp : -cmp;
    });
    for (const c of candidates) {
      if (c.session) readChatIds.add(c.session);
    }

    const offset = query.cursor?.s === 'local' ? query.cursor.o : 0;
    const items: ReadWechatMediaItem[] = [];
    let returnedImageCount = 0;
    let hdCount = 0;
    let thumbCount = 0;
    let rejectedThumbCount = 0;
    let cursorIdx = offset;

    if (query.maxImages === 0) {
      for (const c of candidates) {
        if (c.mediaKind !== 'image') continue;
        if (c.cachedThumb) thumbCount += 1;
        else hdCount += 1;
      }
      const slice = candidates.slice(offset, offset + MAX_INDEX_ITEMS);
      cursorIdx = offset + slice.length;
      for (const cand of slice) {
        items.push(await readLocalCandidate(deps, cand, false, opts.signal));
      }
    } else {
      const measured = new Set<number>();
      while (cursorIdx < candidates.length && returnedImageCount < query.maxImages) {
        const idx = cursorIdx;
        const cand = candidates[idx]!;
        cursorIdx += 1;
        const item = await readLocalCandidate(deps, cand, true, opts.signal);
        measured.add(idx);
        if (item.status === 'ok' && item.thumbnailOnly) thumbCount += 1;
        else if (cand.mediaKind === 'image') hdCount += 1;
        if (query.hdOnly && item.status === 'ok' && item.thumbnailOnly) {
          rejectedThumbCount += 1;
          continue;
        }
        if (item.sha256 && seenHashes.has(item.sha256)) continue;
        if (item.sha256) seenHashes.add(item.sha256);
        if (item.status === 'ok' && item.bytes) returnedImageCount += 1;
        items.push(item);
      }
      for (let i = 0; i < candidates.length; i += 1) {
        if (measured.has(i)) continue;
        const c = candidates[i]!;
        if (c.mediaKind !== 'image') continue;
        if (c.cachedThumb) thumbCount += 1;
        else hdCount += 1;
      }
    }

    const totalMatchedImages = query.hdOnly
      ? Math.max(0, candidates.length - rejectedThumbCount)
      : candidates.length;
    const hasMore = totalMatchedImages > 0 && cursorIdx < candidates.length;
    return {
      ok: true,
      sourceUsed: totalMatchedImages > 0 ? 'local' : 'none',
      totalMatchedImages,
      hdCount,
      thumbCount,
      returnedImageCount,
      hasMore,
      ...(hasMore ? { nextCursor: encodeMediaCursor({ v: 1, s: 'local', o: cursorIdx }) } : {}),
      readChatIds: Array.from(readChatIds),
      items,
    };
  } finally {
    searchDb?.close();
  }
}

function mergeMediaResults(
  localResult: ReadWechatMediaResult,
  nasResult: ReadWechatMediaResult,
  maxImages: number,
): ReadWechatMediaResult {
  const seenHashes = new Set<string>();
  const items: ReadWechatMediaItem[] = [];
  let returnedImageCount = 0;
  for (const item of [...localResult.items, ...nasResult.items]) {
    if (item.sha256 && seenHashes.has(item.sha256)) continue;
    if (item.sha256) seenHashes.add(item.sha256);
    if (item.status === 'ok' && item.bytes) {
      if (maxImages > 0 && returnedImageCount >= maxImages) continue;
      returnedImageCount += 1;
    }
    items.push(item);
  }
  const hasLocal = items.some((i) => i.source === 'local');
  const hasNas = items.some((i) => i.source === 'nas');
  const sourceUsed = hasLocal && hasNas ? 'both' : hasLocal ? 'local' : hasNas ? 'nas' : 'none';
  const readChatIds = Array.from(new Set([...localResult.readChatIds, ...nasResult.readChatIds]));
  return {
    ok: true,
    sourceUsed,
    ...(nasResult.nasWorkerOnline !== undefined ? { nasWorkerOnline: nasResult.nasWorkerOnline } : {}),
    totalMatchedImages: localResult.totalMatchedImages + nasResult.totalMatchedImages,
    hdCount: localResult.hdCount + nasResult.hdCount,
    thumbCount: localResult.thumbCount + nasResult.thumbCount,
    returnedImageCount,
    hasMore: localResult.hasMore || nasResult.hasMore,
    ...(nasResult.nextCursor ? { nextCursor: nasResult.nextCursor } : localResult.nextCursor ? { nextCursor: localResult.nextCursor } : {}),
    readChatIds,
    items,
  };
}

export async function readWechatMedia(
  deps: ReadWechatMediaDeps,
  args: ReadWechatMediaArgs,
  opts: ReadWechatMediaOptions = {},
): Promise<ReadWechatMediaResult> {
  const query = normalizeQuery(args, opts);
  const hasNasIds = query.nasMessageIds.length > 0;
  const hasLocalIds = query.seqs.length > 0 || query.eventIds.length > 0;
  const hasNasConfigured = Boolean(deps.nas?.baseUrl?.trim());
  const hasLocalConfigured = Boolean(deps.store || deps.wxarcHome);

  if (hasNasIds && hasLocalIds) {
    const localResult = await lookupLocalMedia(deps, query, opts);
    const nasResult = await lookupNasMedia(deps, query, opts);
    return mergeMediaResults(localResult, nasResult, query.maxImages);
  }
  if (hasNasIds) {
    return lookupNasMedia(deps, query, opts);
  }
  if (hasLocalIds) {
    return lookupLocalMedia(deps, query, opts);
  }
  if (query.source === 'local') {
    return hasLocalConfigured ? lookupLocalMedia(deps, query, opts) : emptyMediaResult();
  }
  if (query.source === 'nas') {
    return lookupNasMedia(deps, query, opts);
  }
  if (query.cursor?.s === 'nas') {
    return lookupNasMedia(deps, query, opts);
  }
  if (query.cursor?.s === 'local') {
    return hasLocalConfigured ? lookupLocalMedia(deps, query, opts) : emptyMediaResult();
  }
  if (hasLocalConfigured) {
    const localResult = await lookupLocalMedia(deps, query, opts);
    if (localResult.totalMatchedImages > 0) {
      return localResult;
    }
  }
  if (hasNasConfigured) {
    return lookupNasMedia(deps, query, opts);
  }
  return emptyMediaResult();
}

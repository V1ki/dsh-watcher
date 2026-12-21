import type { DatabaseSync } from 'node:sqlite';
import type {
  WechatMemoJobStatusQuery,
  WechatMemoJobStatusResult,
  WechatReceiptOrigin,
  WechatSendMemoRef,
} from '@local/dsh-hub/contracts';
import { normalizeWechatReceiptOrigin, parseStoredReceiptOrigin } from './transport.js';

const DEFAULT_RECENT_LIMIT = 20;
const MAX_RECENT_LIMIT = 200;

export interface ProactiveDeliveryRow {
  id: string;
  idempotency_key: string;
  session: string;
  parts_json: string;
  mode: string;
  status: string;
  detail: string;
  reason: string;
  clicked_at: number | null;
  created_at: number;
  updated_at: number;
  memo_ref_json?: string | null;
  require_owner_id?: string | null;
  owner_revision?: number | null;
  origin_meta?: string | null;
}

export interface ProactiveDeliveryStatusRow {
  id: string;
  session?: string | null;
  status: string;
  detail: string;
  origin_meta?: string | null;
}

export interface UpsertProactiveDeliveryParams {
  id: string;
  idempotencyKey: string;
  session: string;
  parts: string[];
  mode: string;
  status: string;
  detail: string;
  reason: string;
  clickedAt: number | null;
  nowMs: number;
  memoRefJson?: string | null;
  requireOwnerId?: string | null;
  ownerRevision?: number | null;
  originMetaJson?: string | null;
}

export type ProactiveReplayCheckResult =
  | {
      status: 'failed';
      detail: 'idempotency_key_target_mismatch';
    }
  | {
      status: 'sent';
      deliveryId: string;
      detail: string;
      idempotentReplay: true;
      receiptOrigin?: WechatReceiptOrigin;
    }
  | {
      status: 'uncertain';
      deliveryId: string;
      detail: string;
    };

export interface StagedDraftResult {
  status: 'staged';
  deliveryId: string;
  detail: string;
  idempotentReplay?: true;
  receiptOrigin?: WechatReceiptOrigin;
}

export interface RecentSessionMessageItem {
  seq: number;
  chatId: string;
  sender?: string;
  senderId?: string;
  isOwn: boolean;
  text: string;
  timestamp: number;
}

interface ProactiveLookupRow {
  id: string;
  idempotency_key: string;
  session: string;
  status: string;
  detail: string;
  updated_at: number;
  memo_ref_json: string | null;
}

interface EventTableRow {
  seq: number;
  payload: string;
}

export function ensureProactiveDeliveryTable(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS proactive_deliveries (
    id TEXT PRIMARY KEY,
    idempotency_key TEXT NOT NULL UNIQUE,
    session TEXT NOT NULL,
    parts_json TEXT NOT NULL,
    mode TEXT NOT NULL,
    status TEXT NOT NULL,
    detail TEXT NOT NULL DEFAULT '',
    reason TEXT NOT NULL DEFAULT '',
    clicked_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`);
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_proactive_deliveries_session_created ON proactive_deliveries (session, created_at DESC)',
  );
  const columns = db
    .prepare('PRAGMA table_info(proactive_deliveries)')
    .all() as unknown as Array<{ name: string }>;
  for (const column of ['own_id', 'persona_id', 'memo_ref_json', 'require_owner_id', 'origin_meta']) {
    if (!columns.some((item) => item.name === column)) {
      db.exec('ALTER TABLE proactive_deliveries ADD COLUMN ' + column + ' TEXT');
    }
  }
  if (!columns.some((item) => item.name === 'owner_revision')) {
    db.exec('ALTER TABLE proactive_deliveries ADD COLUMN owner_revision INTEGER');
  }
}

export function recoverInterruptedProactiveDeliveries(db: DatabaseSync, nowMs: number): void {
  db.prepare(
    `UPDATE proactive_deliveries
     SET status = 'uncertain',
         detail = 'Interrupted during active send before restart; never automatically replayed',
         updated_at = ?
     WHERE status = 'sending'`,
  ).run(nowMs);
}

export function getProactiveDeliveryByKey(
  db: DatabaseSync,
  idempotencyKey: string,
): ProactiveDeliveryRow | undefined {
  return db
    .prepare('SELECT * FROM proactive_deliveries WHERE idempotency_key = ?')
    .get(idempotencyKey) as ProactiveDeliveryRow | undefined;
}

export function getProactiveDeliveryStatusByKey(
  db: DatabaseSync,
  idempotencyKey: string,
): ProactiveDeliveryStatusRow | undefined {
  return db
    .prepare(
      'SELECT id, session, status, detail, origin_meta FROM proactive_deliveries WHERE idempotency_key = ?',
    )
    .get(idempotencyKey) as ProactiveDeliveryStatusRow | undefined;
}

export function upsertProactiveDelivery(
  db: DatabaseSync,
  params: UpsertProactiveDeliveryParams,
): void {
  db.prepare(
    `INSERT INTO proactive_deliveries (
       id, idempotency_key, session, parts_json, mode, status, detail, reason,
       clicked_at, created_at, updated_at, memo_ref_json, require_owner_id, owner_revision, origin_meta
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(idempotency_key) DO UPDATE SET
       parts_json = excluded.parts_json,
       mode = excluded.mode,
       status = excluded.status,
       detail = excluded.detail,
       reason = excluded.reason,
       updated_at = excluded.updated_at,
       memo_ref_json = COALESCE(excluded.memo_ref_json, proactive_deliveries.memo_ref_json),
       require_owner_id = COALESCE(excluded.require_owner_id, proactive_deliveries.require_owner_id),
       owner_revision = COALESCE(excluded.owner_revision, proactive_deliveries.owner_revision),
       origin_meta = CASE
         WHEN proactive_deliveries.status IN ('sent', 'uncertain', 'sending')
         THEN COALESCE(proactive_deliveries.origin_meta, excluded.origin_meta)
         ELSE excluded.origin_meta
       END`,
  ).run(
    params.id,
    params.idempotencyKey,
    params.session,
    JSON.stringify(params.parts),
    params.mode,
    params.status,
    params.detail,
    params.reason,
    params.clickedAt,
    params.nowMs,
    params.nowMs,
    params.memoRefJson ?? null,
    params.requireOwnerId ?? null,
    params.ownerRevision ?? null,
    params.originMetaJson ?? null,
  );
}

export function updateProactiveDeliveryStatus(
  db: DatabaseSync,
  id: string,
  status: string,
  detail: string,
  nowMs: number,
  ownId?: string,
): void {
  if (ownId !== undefined) {
    db.prepare(
      'UPDATE proactive_deliveries SET status = ?, detail = ?, updated_at = ?, own_id = ? WHERE id = ?',
    ).run(status, detail, nowMs, ownId, id);
    return;
  }
  db.prepare(
    'UPDATE proactive_deliveries SET status = ?, detail = ?, updated_at = ? WHERE id = ?',
  ).run(status, detail, nowMs, id);
}

export function normalizeProactiveMemoRef(raw: unknown): WechatSendMemoRef | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const record = raw as Record<string, unknown>;
  const memoId = typeof record.memoId === 'string' ? record.memoId.trim() : '';
  if (!memoId) {
    return null;
  }
  const planId =
    typeof record.planId === 'string' && record.planId.trim() ? record.planId.trim() : null;
  const occurrenceSeq =
    typeof record.occurrenceSeq === 'number' && Number.isFinite(record.occurrenceSeq)
      ? Math.trunc(record.occurrenceSeq)
      : null;
  const planRevision =
    typeof record.planRevision === 'number' && Number.isFinite(record.planRevision)
      ? Math.trunc(record.planRevision)
      : null;
  const expiresAt =
    typeof record.expiresAt === 'string' && record.expiresAt.trim()
      ? record.expiresAt.trim()
      : null;
  const ownerRevision =
    typeof record.ownerRevision === 'number' && Number.isFinite(record.ownerRevision)
      ? Math.trunc(record.ownerRevision)
      : null;
  return {
    memoId,
    ...(planId !== null ? { planId } : {}),
    ...(occurrenceSeq !== null ? { occurrenceSeq } : {}),
    ...(planRevision !== null ? { planRevision } : {}),
    ...(expiresAt !== null ? { expiresAt } : {}),
    ...(ownerRevision !== null ? { ownerRevision } : {}),
  };
}

export function parseStoredProactiveMemoRef(
  raw: string | null | undefined,
): WechatSendMemoRef | null {
  if (typeof raw !== 'string' || !raw.trim()) {
    return null;
  }
  try {
    return normalizeProactiveMemoRef(JSON.parse(raw));
  } catch {
    return null;
  }
}

export function resolveProactiveReceiptOrigin(
  existing: Pick<ProactiveDeliveryRow, 'status' | 'parts_json' | 'origin_meta'> | undefined,
  storedParts: readonly string[],
  incomingOrigin: unknown,
): {
  effectiveReceiptOrigin: WechatReceiptOrigin | null;
  originMetaJson: string | null;
} {
  const incomingReceiptOrigin = normalizeWechatReceiptOrigin(incomingOrigin);
  const existingReceiptOrigin = parseStoredReceiptOrigin(existing?.origin_meta);
  const existingFrozen =
    existing?.status === 'sent' ||
    existing?.status === 'uncertain' ||
    existing?.status === 'sending';
  const existingPartsUnchanged =
    typeof existing?.parts_json === 'string' &&
    existing.parts_json === JSON.stringify(storedParts);
  const fallbackExistingOrigin = existingReceiptOrigin
    ? existingPartsUnchanged
      ? existingReceiptOrigin
      : normalizeWechatReceiptOrigin({
          ...(existingReceiptOrigin.ownerId !== undefined
            ? { ownerId: existingReceiptOrigin.ownerId }
            : {}),
          ...(existingReceiptOrigin.ownerRevision !== undefined
            ? { ownerRevision: existingReceiptOrigin.ownerRevision }
            : {}),
          ...(existingReceiptOrigin.sessionId !== undefined
            ? { sessionId: existingReceiptOrigin.sessionId }
            : {}),
        })
    : null;
  const effectiveReceiptOrigin = existingFrozen
    ? (existingReceiptOrigin ?? incomingReceiptOrigin)
    : (incomingReceiptOrigin ?? fallbackExistingOrigin);
  const originMetaJson = effectiveReceiptOrigin ? JSON.stringify(effectiveReceiptOrigin) : null;
  return { effectiveReceiptOrigin, originMetaJson };
}

export function checkProactiveDeliveryReplay(
  row: ProactiveDeliveryStatusRow | undefined,
  session: string,
  fallbackOrigin?: WechatReceiptOrigin | null,
): ProactiveReplayCheckResult | null {
  if (!row) {
    return null;
  }
  const rowSession = typeof row.session === 'string' ? row.session.trim() : '';
  if (rowSession && session && rowSession !== session) {
    return {
      status: 'failed',
      detail: 'idempotency_key_target_mismatch',
    };
  }
  if (row.status === 'sent') {
    const origin = parseStoredReceiptOrigin(row.origin_meta) ?? fallbackOrigin ?? null;
    return {
      status: 'sent',
      deliveryId: row.id,
      detail: 'Idempotent replay: already sent',
      idempotentReplay: true,
      ...(origin ? { receiptOrigin: origin } : {}),
    };
  }
  if (row.status === 'uncertain' || row.status === 'sending') {
    return {
      status: 'uncertain',
      deliveryId: row.id,
      detail: row.detail || 'Previous delivery uncertain; never automatically replayed',
    };
  }
  return null;
}

export function checkStagedDraftReplay(
  row: Pick<ProactiveDeliveryRow, 'id' | 'status' | 'detail' | 'origin_meta'> | undefined,
  mode: 'send' | 'draft',
): StagedDraftResult | null {
  if (!row || row.status !== 'staged' || mode !== 'draft') {
    return null;
  }
  const origin = parseStoredReceiptOrigin(row.origin_meta);
  return {
    status: 'staged',
    deliveryId: row.id,
    detail: row.detail || 'Draft already staged',
    idempotentReplay: true,
    ...(origin ? { receiptOrigin: origin } : {}),
  };
}

export function stageProactiveDraft(
  db: DatabaseSync,
  params: Omit<UpsertProactiveDeliveryParams, 'status' | 'detail'>,
  summary: {
    textPartCount: number;
    hasImage: boolean;
    hasSticker: boolean;
    receiptOrigin: WechatReceiptOrigin | null;
  },
): StagedDraftResult {
  upsertProactiveDelivery(db, {
    ...params,
    status: 'staged',
    detail: 'Staged as proactive draft',
  });
  const extras = [
    ...(summary.hasImage ? ['1 image'] : []),
    ...(summary.hasSticker ? ['1 sticker'] : []),
  ];
  return {
    status: 'staged',
    deliveryId: params.id,
    detail:
      extras.length > 0
        ? `Staged ${summary.textPartCount} segment(s) and ${extras.join(' + ')} for ${params.session}`
        : `Staged ${summary.textPartCount} segment(s) for ${params.session}`,
    ...(summary.receiptOrigin ? { receiptOrigin: summary.receiptOrigin } : {}),
  };
}

export function queryProactiveMemoDeliveryStatus(
  db: DatabaseSync,
  input: WechatMemoJobStatusQuery,
  resolveSentAtMs: (updatedAt: number) => number,
): WechatMemoJobStatusResult {
  const keys: string[] = [];
  const addKey = (value: string | null | undefined): void => {
    if (typeof value !== 'string') return;
    const trimmed = value.trim();
    if (!trimmed) return;
    if (!keys.includes(trimmed)) keys.push(trimmed);
    if (trimmed.startsWith('memo:')) {
      const stripped = trimmed.slice('memo:'.length).trim();
      if (stripped && !keys.includes(stripped)) keys.push(stripped);
    }
  };
  addKey(input?.idempotencyKey);
  addKey(input?.sourceKey);
  let hit: ProactiveLookupRow | undefined;
  const byKey = db.prepare(
    'SELECT id, idempotency_key, session, status, detail, updated_at, memo_ref_json FROM proactive_deliveries WHERE idempotency_key = ?',
  );
  for (const key of keys) {
    const row = byKey.get(key) as ProactiveLookupRow | undefined;
    if (row) {
      hit = row;
      break;
    }
  }
  const cleanMemoId = typeof input?.memoId === 'string' ? input.memoId.trim() : '';
  if (!hit && cleanMemoId) {
    hit = db
      .prepare(
        `SELECT id, idempotency_key, session, status, detail, updated_at, memo_ref_json
         FROM proactive_deliveries
         WHERE json_extract(memo_ref_json, '$.memoId') = ?
         ORDER BY updated_at DESC
         LIMIT 1`,
      )
      .get(cleanMemoId) as ProactiveLookupRow | undefined;
  }
  if (!hit) {
    return { found: false };
  }
  let status: WechatMemoJobStatusResult['status'];
  if (hit.status === 'sent') {
    status = 'sent';
  } else if (hit.status === 'uncertain' || hit.status === 'sending') {
    status = 'uncertain';
  } else if (hit.status === 'staged') {
    status = 'draft';
  } else if (hit.status === 'skipped') {
    status = 'cancelled';
  } else if (hit.status === 'failed') {
    status = 'failed';
  } else {
    status = 'queued';
  }
  const storedMemoRef = parseStoredProactiveMemoRef(hit.memo_ref_json);
  const rawSession = typeof hit.session === 'string' ? hit.session.trim() : '';
  const roomKey = rawSession
    ? rawSession.startsWith('wechat:')
      ? rawSession
      : `wechat:${rawSession}`
    : null;
  const deliveryKey =
    typeof hit.idempotency_key === 'string' && hit.idempotency_key.trim()
      ? hit.idempotency_key.trim()
      : null;
  return {
    found: true,
    status,
    ...(status === 'sent'
      ? {
          sentAt: new Date(resolveSentAtMs(hit.updated_at)).toISOString(),
        }
      : {}),
    detail: hit.detail || hit.status,
    memoId: storedMemoRef?.memoId ?? null,
    planId: storedMemoRef?.planId ?? null,
    occurrenceSeq:
      typeof storedMemoRef?.occurrenceSeq === 'number' &&
      Number.isFinite(storedMemoRef.occurrenceSeq)
        ? Math.trunc(storedMemoRef.occurrenceSeq)
        : null,
    planRevision:
      typeof storedMemoRef?.planRevision === 'number' &&
      Number.isFinite(storedMemoRef.planRevision)
        ? Math.trunc(storedMemoRef.planRevision)
        : null,
    deliveryKey,
    roomKey,
  };
}

function normalizeTimestampMs(rawTs: unknown): number {
  const num = Number(rawTs);
  if (!Number.isFinite(num) || num <= 0) {
    return 0;
  }
  return num < 10_000_000_000 ? Math.floor(num * 1000) : Math.floor(num);
}

export interface NormalizedRecentSessionQuery {
  limit: number;
  sinceTsMs: number;
}

export function normalizeRecentSessionQuery(params: {
  limit?: number;
  sinceTs?: number;
}): NormalizedRecentSessionQuery {
  const limit = Math.max(
    1,
    Math.min(MAX_RECENT_LIMIT, Math.floor(Number(params.limit) || DEFAULT_RECENT_LIMIT)),
  );
  const rawSinceTs = params.sinceTs;
  const sinceTsMs =
    rawSinceTs !== undefined && Number.isFinite(Number(rawSinceTs))
      ? normalizeTimestampMs(rawSinceTs)
      : 0;
  return { limit, sinceTsMs };
}

export function readRecentSessionMessages(
  db: DatabaseSync,
  params: {
    chatId: string;
    limit: number;
    sinceTsMs: number;
    ownId: string;
    now: () => number;
    skipIfMissingTable?: boolean;
  },
): {
  messages: RecentSessionMessageItem[];
  lastMessageAt: number | null;
  secondsSinceLastMessage: number | null;
  ownSpokeSince: boolean;
} {
  const { limit, sinceTsMs } = params;
  const messages: RecentSessionMessageItem[] = [];
  let shouldQuery = true;
  if (params.skipIfMissingTable) {
    const row = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'events'")
      .get() as { name?: string } | undefined;
    shouldQuery = Boolean(row?.name);
  }
  if (shouldQuery) {
    const rows = db
      .prepare(
        `SELECT seq, payload
         FROM events
         WHERE kind = 'text' AND json_extract(payload, '$.session') = ?
         ORDER BY seq DESC
         LIMIT ?`,
      )
      .all(params.chatId, limit) as unknown as EventTableRow[];
    for (const row of rows) {
      try {
        const parsed = JSON.parse(row.payload) as Record<string, unknown>;
        const tsMs = normalizeTimestampMs(parsed.ts ?? parsed.timestamp);
        if (sinceTsMs > 0 && tsMs > 0 && tsMs < sinceTsMs) {
          continue;
        }
        const senderId =
          typeof parsed.senderId === 'string'
            ? parsed.senderId
            : typeof parsed.sender_id === 'string'
              ? parsed.sender_id
              : undefined;
        const sender = typeof parsed.sender === 'string' ? parsed.sender : undefined;
        const isOwn =
          parsed.isOwn === true ||
          parsed.is_own === true ||
          (Boolean(params.ownId) && (senderId === params.ownId || sender === params.ownId));
        const text = typeof parsed.text === 'string' ? parsed.text : '';
        messages.push({
          seq: row.seq,
          chatId: params.chatId,
          sender,
          senderId,
          isOwn,
          text,
          timestamp: tsMs,
        });
      } catch {
        void 0;
      }
    }
  }
  messages.reverse();
  let lastMessageAt: number | null = null;
  let ownSpokeSince = false;
  for (const msg of messages) {
    if (msg.timestamp > 0 && (lastMessageAt === null || msg.timestamp > lastMessageAt)) {
      lastMessageAt = msg.timestamp;
    }
    if (msg.isOwn && (sinceTsMs === 0 || msg.timestamp >= sinceTsMs)) {
      ownSpokeSince = true;
    }
  }
  const nowMs = params.now();
  const secondsSinceLastMessage =
    lastMessageAt !== null ? Math.max(0, Math.floor((nowMs - lastMessageAt) / 1000)) : null;
  return {
    messages,
    lastMessageAt,
    secondsSinceLastMessage,
    ownSpokeSince,
  };
}

import type { IncomingMessage, ServerResponse } from 'node:http';
import type {
  HubMemoCreateInput,
  HubMemoEngineLike,
  HubMemoPlanActionOptions,
  HubMemoPlanCreateInput,
  HubService,
  InboxItem,
  MemoDeliveryStatus,
  MemoIntent,
  MemoKind,
  MemoPlanRecord,
  MemoPlanRule,
  MemoPlanScheduleKind,
  MemoPlanStatus,
  MemoRecord,
  MemoStatus,
  MemoTemporaryOverride,
  MemoTimeMode,
  PersonaConfig,
  PersonaKind,
  PersonaWardrobe,
  StagedDraft,
  WatchStatus,
  WatcherDb,
} from './contracts.js';

const LOCAL_BASE_URL = 'http://127.0.0.1';
const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;
const LOOPBACK_IPS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const VALID_MEMO_KINDS = new Set<MemoKind>(['time_nudge', 'news_followup', 'long_watch']);
const VALID_MEMO_TIME_MODES = new Set<MemoTimeMode>(['exact', 'window']);
const VALID_PLAN_SCHEDULE_KINDS = new Set<MemoPlanScheduleKind>(['daily', 'weekly', 'interval']);
const VALID_PLAN_ACTIONS = new Set(['pause', 'resume', 'skip', 'cancel']);
const VALID_PERSONA_KINDS = new Set<PersonaKind>(['double', 'original', 'fiction']);
const FORBIDDEN_INTERNAL_MEMO_FIELDS = [
  'planId',
  'occurrenceSeq',
  'planRevision',
  'deliveryStatus',
  'wechatJobId',
  'attemptCount',
] as const;
const RESERVED_IDEMPOTENCY_PREFIXES = [
  'plan:',
  'memo-nudge:',
  'owner_memo:',
  'owner-memo:',
] as const;
const TOP_LEVEL_TIMESTAMP_FIELDS = [
  'windowStart',
  'windowEnd',
  'targetAt',
  'expiresAt',
  'nextCheckAt',
  'randomFireAt',
] as const;
const DAY_MS = 86_400_000;
const SKIP_DATE_PAST_DAYS = 1;
const SKIP_DATE_FUTURE_DAYS = 30;

export interface PeerLike {
  principal?: { kind?: string };
  signal?: { aborted?: boolean };
}

export type ConnectionAdmissionLike =
  | { peer?: PeerLike }
  | { rejection: number };

export interface ConnectionGate {
  requestRejection?: (req: IncomingMessage) => unknown | Promise<unknown>;
  admit?: (
    req: IncomingMessage,
  ) =>
    | ConnectionAdmissionLike
    | null
    | undefined
    | Promise<ConnectionAdmissionLike | null | undefined>;
}

export type MemoEngineLike = HubMemoEngineLike;

export interface WebServerRouteRegistration {
  kind: 'prefix' | 'exact';
  path: string;
  auth?: 'anonymous' | 'required' | 'deny';
  handler: (req: IncomingMessage, res: ServerResponse, peer?: PeerLike) => unknown;
}

export type WebServerPrefixRegister = (route: WebServerRouteRegistration) => (() => void) | void;

export type WebServerMethodRegister = (
  method: string,
  path: string,
  handler: (req: IncomingMessage, res: ServerResponse, params?: Record<string, string>) => unknown,
) => (() => void) | void;

export interface WebServerLike {
  register?: WebServerPrefixRegister | WebServerMethodRegister;
}

export interface HubHttpContext {
  webServer?: WebServerLike;
  connection?: ConnectionGate;
  memoEngine?: MemoEngineLike;
  get?: (name: string) => unknown;
}

export type WatcherHttpContext = HubHttpContext;

export type HubHttpTarget = HubService & {
  cancelWorkstream?: (id: string, reason?: string) => boolean | Promise<boolean>;
  pollSourceNow?: (sourceId: string) => Promise<{ polled: number; events: number }>;
  memoEngine?: MemoEngineLike;
};

export type WatcherHttpTarget = HubHttpTarget;

export interface HubHttpOptions {
  connection?: ConnectionGate;
  resolveConnection?: () => ConnectionGate | undefined;
  requireAuth?: boolean;
  memoEngine?: MemoEngineLike;
  resolveMemoEngine?: () => MemoEngineLike | undefined;
  pollSource?: (sourceId: string) => Promise<{ polled: number; events: number }>;
  maxBodyBytes?: number;
}

export type WatcherHttpOptions = HubHttpOptions;

export interface OwnerGateResult {
  ok: boolean;
  status: number;
  error?: string;
}

class HttpRouteError extends Error {
  readonly status: number;
  readonly body?: Record<string, unknown>;

  constructor(status: number, message: string, body?: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

interface MemoSqlRow {
  id: string;
  kind: MemoKind;
  room_key: string;
  target_session_id: string | null;
  target_chat_id: string | null;
  source: string;
  title: string;
  basis: string;
  window_start: string | null;
  window_end: string | null;
  random_fire_at: string | null;
  interval_hours: number | null;
  expires_at: string | null;
  keywords_json: string;
  known_facts_json: string;
  accept_criteria: string | null;
  official_domains_json: string;
  status: MemoStatus;
  last_checked_at: string | null;
  next_check_at: string | null;
  notify_wechat_chat_id: string | null;
  result_summary: string | null;
  metadata_json: string;
  plan_id: string | null;
  occurrence_seq: number | null;
  plan_revision: number | null;
  time_mode: MemoTimeMode | null;
  target_at: string | null;
  attempt_count: number | null;
  delivery_status: MemoDeliveryStatus | null;
  wechat_job_id: number | null;
  reason_code: string | null;
  created_at: string;
  updated_at: string;
}

interface MemoPlanSqlRow {
  id: string;
  room_key: string;
  target_session_id: string | null;
  target_chat_id: string | null;
  account_id: string | null;
  source: string;
  title: string;
  basis: string;
  intent: MemoIntent;
  schedule_kind: MemoPlanScheduleKind;
  time_mode: MemoTimeMode;
  timezone: string;
  rule_json: string;
  override_json: string | null;
  status: MemoPlanStatus;
  paused_until: string | null;
  occurrence_seq: number;
  next_due_at: string | null;
  last_triggered_at: string | null;
  last_completed_at: string | null;
  unanswered_streak: number;
  revision: number;
  notify_wechat_chat_id: string | null;
  metadata_json: string;
  created_at: string;
  updated_at: string;
}

interface RouteResponse {
  status?: number;
  body: unknown;
}

interface RouteDef {
  method: string;
  path: string;
  handle: (
    req: IncomingMessage,
    params: Record<string, string>,
    url: URL,
  ) => RouteResponse | Promise<RouteResponse>;
}

function parseHostname(hostHeader: string): string {
  const trimmed = hostHeader.trim().toLowerCase();
  if (trimmed.startsWith('[')) {
    const end = trimmed.indexOf(']');
    return end >= 0 ? trimmed.slice(0, end + 1) : trimmed;
  }
  const colon = trimmed.indexOf(':');
  return colon >= 0 ? trimmed.slice(0, colon) : trimmed;
}

export async function checkLocalOwnerRequest(
  req: IncomingMessage,
  connection?: ConnectionGate,
  peer?: PeerLike,
  requireAuth = false,
): Promise<OwnerGateResult> {
  const remote = req.socket?.remoteAddress ?? '';
  if (!LOOPBACK_IPS.has(remote)) {
    return { ok: false, status: 403, error: 'loopback_only' };
  }

  const hostHeader = typeof req.headers?.host === 'string' ? req.headers.host : '';
  if (hostHeader && !LOOPBACK_HOSTS.has(parseHostname(hostHeader))) {
    return { ok: false, status: 403, error: 'loopback_host_only' };
  }

  const origin = typeof req.headers?.origin === 'string' ? req.headers.origin : '';
  if (origin) {
    try {
      const parsed = new URL(origin);
      if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
        return { ok: false, status: 403, error: 'origin_not_loopback' };
      }
      if (hostHeader && parsed.host.toLowerCase() !== hostHeader.trim().toLowerCase()) {
        return { ok: false, status: 403, error: 'origin_mismatch' };
      }
    } catch {
      return { ok: false, status: 403, error: 'invalid_origin' };
    }
  }

  const fetchSite = req.headers?.['sec-fetch-site'];
  if (fetchSite && !['same-origin', 'same-site', 'none'].includes(String(fetchSite))) {
    return { ok: false, status: 403, error: 'cross_site_blocked' };
  }

  if (peer !== undefined) {
    if (!peer || typeof peer !== 'object') {
      return { ok: false, status: 401, error: 'unauthorized' };
    }
    if (peer.signal?.aborted === true) {
      return { ok: false, status: 401, error: 'peer_aborted' };
    }
    if (peer.principal?.kind !== 'owner') {
      return { ok: false, status: 403, error: 'owner_required' };
    }
    return { ok: true, status: 200 };
  }

  if (connection !== undefined) {
    const hasRequestRejection = typeof connection.requestRejection === 'function';
    const hasAdmit = typeof connection.admit === 'function';
    if (!hasRequestRejection && !hasAdmit) {
      return { ok: false, status: 401, error: 'connection_auth_unavailable' };
    }

    if (hasRequestRejection) {
      try {
        const rejected = await connection.requestRejection!(req);
        if (rejected) {
          const status =
            typeof rejected === 'number' && rejected >= 400 && rejected < 600 ? rejected : 403;
          return { ok: false, status, error: 'connection_rejected' };
        }
      } catch {
        return { ok: false, status: 401, error: 'connection_auth_failed' };
      }
    }

    if (hasAdmit) {
      try {
        const admission = await connection.admit!(req);
        if (!admission || typeof admission !== 'object') {
          return { ok: false, status: 401, error: 'connection_rejected' };
        }
        if ('rejection' in admission && typeof admission.rejection === 'number') {
          const status =
            admission.rejection >= 400 && admission.rejection < 600 ? admission.rejection : 401;
          return { ok: false, status, error: 'connection_rejected' };
        }
        const admittedPeer = 'peer' in admission ? admission.peer : undefined;
        if (admittedPeer?.signal?.aborted === true) {
          return { ok: false, status: 401, error: 'peer_aborted' };
        }
        if (admittedPeer?.principal?.kind !== 'owner') {
          return { ok: false, status: 403, error: 'owner_required' };
        }
      } catch {
        return { ok: false, status: 401, error: 'connection_auth_failed' };
      }
    }

    return { ok: true, status: 200 };
  }

  if (requireAuth) {
    return { ok: false, status: 401, error: 'connection_auth_unavailable' };
  }

  return { ok: true, status: 200 };
}

async function readJsonBody(
  req: IncomingMessage,
  maxBytes = DEFAULT_MAX_BODY_BYTES,
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer);
    total += buf.length;
    if (total > maxBytes) {
      throw new HttpRouteError(413, 'payload_too_large');
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new HttpRouteError(400, 'json_object_required');
    }
    return parsed as Record<string, unknown>;
  } catch (err) {
    if (err instanceof HttpRouteError) throw err;
    throw new HttpRouteError(400, 'invalid_json');
  }
}

function sendJson(res: ServerResponse, status: number, data: unknown): void {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(data));
}

function parseJsonArray(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.map((v) => String(v)) : [];
  } catch {
    return [];
  }
}

function parseJsonObject(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function toStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => String(item).trim()).filter(Boolean);
}

function optionalString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function optionalTimestampString(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') {
    throw new HttpRouteError(400, 'invalid_timestamp_type', {
      ok: false,
      error: 'invalid_timestamp_type',
    });
  }
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function validateExternalIdempotencyKey(raw: string | null): string | null {
  if (!raw) return null;
  const lower = raw.toLowerCase();
  for (const prefix of RESERVED_IDEMPOTENCY_PREFIXES) {
    if (lower.startsWith(prefix)) {
      throw new HttpRouteError(400, 'reserved_idempotency_key');
    }
  }
  return raw;
}

function optionalNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  return null;
}

function normalizeWechatChatId(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('wechat:')) return trimmed.slice('wechat:'.length).trim();
  if (trimmed.startsWith('wxarc:')) return trimmed.slice('wxarc:'.length).trim();
  return trimmed;
}

function assertNoInternalMemoFields(body: Record<string, unknown>): void {
  for (const field of FORBIDDEN_INTERNAL_MEMO_FIELDS) {
    const val = body[field];
    if (val !== undefined && val !== null && val !== '') {
      throw new HttpRouteError(400, 'forbidden_internal_memo_field');
    }
  }
}

function sanitizeMemoMetadata(raw: unknown, intent?: MemoIntent): Record<string, unknown> {
  const base =
    raw && typeof raw === 'object' && !Array.isArray(raw)
      ? { ...(raw as Record<string, unknown>) }
      : {};
  for (const field of FORBIDDEN_INTERNAL_MEMO_FIELDS) {
    delete base[field];
  }
  delete base.idempotencyKey;
  delete base.idempotency_key;
  if (intent) {
    base.intent = intent;
  }
  return base;
}

function resolveValidatedRoomAndTarget(body: Record<string, unknown>): {
  roomKey: string;
  targetSessionId: string | null;
  targetChatId: string | null;
} {
  const targetSessionId = optionalString(body.targetSessionId);
  const rawTargetChatId = optionalString(body.targetChatId);
  const rawRoomKey = optionalString(body.roomKey);
  if (rawRoomKey && rawTargetChatId) {
    if (normalizeWechatChatId(rawRoomKey) !== normalizeWechatChatId(rawTargetChatId)) {
      throw new HttpRouteError(400, 'room_target_chat_mismatch');
    }
  }
  const targetChatId = rawTargetChatId ? normalizeWechatChatId(rawTargetChatId) : null;
  const roomKey =
    rawRoomKey ?? (targetChatId ? `wechat:${targetChatId}` : (targetSessionId ?? 'default'));
  return { roomKey, targetSessionId, targetChatId };
}

function validateSkipDate(raw: unknown): string | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw !== 'string') {
    throw new HttpRouteError(400, 'invalid_skip_date');
  }
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (!match) {
    throw new HttpRouteError(400, 'invalid_skip_date');
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const dateUtcMs = Date.UTC(year, month - 1, day);
  const parsed = new Date(dateUtcMs);
  if (
    parsed.getUTCFullYear() !== year ||
    parsed.getUTCMonth() !== month - 1 ||
    parsed.getUTCDate() !== day
  ) {
    throw new HttpRouteError(400, 'invalid_skip_date');
  }
  const now = new Date();
  const todayUtcMs = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  const minMs = todayUtcMs - SKIP_DATE_PAST_DAYS * DAY_MS;
  const maxMs = todayUtcMs + SKIP_DATE_FUTURE_DAYS * DAY_MS;
  if (dateUtcMs < minMs || dateUtcMs > maxMs) {
    throw new HttpRouteError(400, 'skip_date_out_of_range');
  }
  return trimmed;
}

function resolveMemoIntent(kind: MemoKind, metadata: Record<string, unknown>): MemoIntent {
  const intent = metadata.intent;
  if (intent === 'explicit' || intent === 'ambient') return intent;
  return kind === 'news_followup' ? 'ambient' : 'explicit';
}

function resolveMemoTimeMode(value: unknown): MemoTimeMode {
  return value === 'exact' ? 'exact' : 'window';
}

function mapMemoRow(row: MemoSqlRow): MemoRecord {
  const metadata = parseJsonObject(row.metadata_json);
  return {
    id: row.id,
    kind: row.kind,
    intent: resolveMemoIntent(row.kind, metadata),
    roomKey: row.room_key,
    targetSessionId: row.target_session_id,
    targetChatId: row.target_chat_id,
    source: row.source,
    title: row.title,
    basis: row.basis,
    windowStart: row.window_start,
    windowEnd: row.window_end,
    randomFireAt: row.random_fire_at,
    intervalHours: row.interval_hours,
    expiresAt: row.expires_at,
    keywords: parseJsonArray(row.keywords_json),
    knownFacts: parseJsonArray(row.known_facts_json),
    acceptCriteria: row.accept_criteria,
    officialDomains: parseJsonArray(row.official_domains_json),
    status: row.status,
    lastCheckedAt: row.last_checked_at,
    nextCheckAt: row.next_check_at,
    notifyWechatChatId: row.notify_wechat_chat_id,
    resultSummary: row.result_summary,
    metadata,
    planId: row.plan_id ?? null,
    occurrenceSeq: row.occurrence_seq ?? null,
    planRevision: row.plan_revision ?? null,
    timeMode: resolveMemoTimeMode(row.time_mode),
    targetAt: row.target_at ?? null,
    attemptCount: Number(row.attempt_count ?? 0),
    deliveryStatus: row.delivery_status ?? null,
    wechatJobId: row.wechat_job_id ?? null,
    reasonCode: row.reason_code ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapMemoPlanRow(row: MemoPlanSqlRow): MemoPlanRecord {
  const rule = parseJsonObject(row.rule_json) as MemoPlanRule;
  const override = row.override_json
    ? (parseJsonObject(row.override_json) as unknown as MemoTemporaryOverride)
    : null;
  return {
    id: row.id,
    roomKey: row.room_key,
    targetSessionId: row.target_session_id,
    targetChatId: row.target_chat_id,
    accountId: row.account_id,
    source: row.source,
    title: row.title,
    basis: row.basis,
    intent: row.intent === 'ambient' ? 'ambient' : 'explicit',
    scheduleKind: row.schedule_kind,
    timeMode: resolveMemoTimeMode(row.time_mode),
    timezone: row.timezone || 'Asia/Shanghai',
    rule,
    override: override && Object.keys(override).length > 0 ? override : null,
    status: row.status,
    pausedUntil: row.paused_until,
    occurrenceSeq: Number(row.occurrence_seq ?? 0),
    nextDueAt: row.next_due_at,
    lastTriggeredAt: row.last_triggered_at,
    lastCompletedAt: row.last_completed_at,
    unansweredStreak: Number(row.unanswered_streak ?? 0),
    revision: Number(row.revision ?? 1),
    notifyWechatChatId: row.notify_wechat_chat_id,
    metadata: parseJsonObject(row.metadata_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function getMemoById(store: WatcherDb, id: string): MemoRecord | null {
  const row = store.db.prepare('SELECT * FROM memos WHERE id = ?').get(id) as MemoSqlRow | undefined;
  return row ? mapMemoRow(row) : null;
}

function listMemosFromDb(
  store: WatcherDb,
  filter: { status?: string; kind?: string; roomKey?: string; sessionId?: string; limit?: number },
): MemoRecord[] {
  const baseClauses: string[] = [];
  const baseParams: Array<string | number> = [];
  if (filter.kind) {
    baseClauses.push('kind = ?');
    baseParams.push(filter.kind);
  }
  if (filter.roomKey) {
    baseClauses.push('room_key = ?');
    baseParams.push(filter.roomKey);
  }
  if (filter.sessionId) {
    baseClauses.push('target_session_id = ?');
    baseParams.push(filter.sessionId);
  }

  if (filter.status === 'active') {
    const clauses = ['status = ?', ...baseClauses];
    const params: Array<string | number> = ['active', ...baseParams];
    const where = `WHERE ${clauses.join(' AND ')}`;
    if (filter.limit !== undefined) {
      const limit = Math.min(500, Math.max(1, filter.limit));
      const rows = store.db
        .prepare(`SELECT * FROM memos ${where} ORDER BY COALESCE(next_check_at, created_at) ASC, created_at DESC LIMIT ?`)
        .all(...params, limit) as unknown as MemoSqlRow[];
      return rows.map(mapMemoRow);
    }
    const rows = store.db
      .prepare(`SELECT * FROM memos ${where} ORDER BY COALESCE(next_check_at, created_at) ASC, created_at DESC`)
      .all(...params) as unknown as MemoSqlRow[];
    return rows.map(mapMemoRow);
  }

  if (filter.status) {
    const clauses = ['status = ?', ...baseClauses];
    const params: Array<string | number> = [filter.status, ...baseParams];
    const limit = Math.min(200, Math.max(1, filter.limit ?? 100));
    const where = `WHERE ${clauses.join(' AND ')}`;
    const rows = store.db
      .prepare(`SELECT * FROM memos ${where} ORDER BY updated_at DESC, created_at DESC LIMIT ?`)
      .all(...params, limit) as unknown as MemoSqlRow[];
    return rows.map(mapMemoRow);
  }

  const activeClauses = ["status = 'active'", ...baseClauses];
  const activeWhere = `WHERE ${activeClauses.join(' AND ')}`;
  const activeRows = store.db
    .prepare(`SELECT * FROM memos ${activeWhere} ORDER BY COALESCE(next_check_at, created_at) ASC, created_at DESC`)
    .all(...baseParams) as unknown as MemoSqlRow[];

  const historyClauses = ["status != 'active'", ...baseClauses];
  const historyWhere = `WHERE ${historyClauses.join(' AND ')}`;
  const historyLimit = Math.min(200, Math.max(1, filter.limit ?? 100));
  const historyRows = store.db
    .prepare(`SELECT * FROM memos ${historyWhere} ORDER BY updated_at DESC, created_at DESC LIMIT ?`)
    .all(...baseParams, historyLimit) as unknown as MemoSqlRow[];

  return [...activeRows, ...historyRows].map(mapMemoRow);
}

function listMemoPlansFromDb(
  store: WatcherDb,
  filter: { status?: string; roomKey?: string; sessionId?: string; limit?: number },
): MemoPlanRecord[] {
  const baseClauses: string[] = [];
  const baseParams: Array<string | number> = [];
  if (filter.roomKey) {
    baseClauses.push('room_key = ?');
    baseParams.push(filter.roomKey);
  }
  if (filter.sessionId) {
    baseClauses.push('target_session_id = ?');
    baseParams.push(filter.sessionId);
  }

  if (filter.status) {
    const clauses = ['status = ?', ...baseClauses];
    const params: Array<string | number> = [filter.status, ...baseParams];
    const where = `WHERE ${clauses.join(' AND ')}`;
    if ((filter.status === 'active' || filter.status === 'paused') && filter.limit === undefined) {
      const rows = store.db
        .prepare(`SELECT * FROM memo_plans ${where} ORDER BY COALESCE(next_due_at, created_at) ASC, created_at DESC`)
        .all(...params) as unknown as MemoPlanSqlRow[];
      return rows.map(mapMemoPlanRow);
    }
    const limit = Math.min(200, Math.max(1, filter.limit ?? 100));
    const rows = store.db
      .prepare(`SELECT * FROM memo_plans ${where} ORDER BY updated_at DESC, created_at DESC LIMIT ?`)
      .all(...params, limit) as unknown as MemoPlanSqlRow[];
    return rows.map(mapMemoPlanRow);
  }

  const liveClauses = ["status IN ('active', 'paused')", ...baseClauses];
  const liveRows = store.db
    .prepare(
      `SELECT * FROM memo_plans WHERE ${liveClauses.join(' AND ')} ORDER BY CASE status WHEN 'active' THEN 0 ELSE 1 END, COALESCE(next_due_at, created_at) ASC, created_at DESC`,
    )
    .all(...baseParams) as unknown as MemoPlanSqlRow[];

  const closedClauses = ["status NOT IN ('active', 'paused')", ...baseClauses];
  const historyLimit = Math.min(200, Math.max(1, filter.limit ?? 100));
  const closedRows = store.db
    .prepare(
      `SELECT * FROM memo_plans WHERE ${closedClauses.join(' AND ')} ORDER BY updated_at DESC, created_at DESC LIMIT ?`,
    )
    .all(...baseParams, historyLimit) as unknown as MemoPlanSqlRow[];

  return [...liveRows, ...closedRows].map(mapMemoPlanRow);
}

function buildMemoCreateInput(body: Record<string, unknown>): HubMemoCreateInput {
  assertNoInternalMemoFields(body);
  const kind = String(body.kind ?? 'time_nudge') as MemoKind;
  if (!VALID_MEMO_KINDS.has(kind)) {
    throw new HttpRouteError(400, 'invalid_memo_kind');
  }
  const basis = typeof body.basis === 'string' ? body.basis.trim() : '';
  if (!basis) {
    throw new HttpRouteError(400, 'memo_basis_required');
  }
  const rawTimeMode = optionalString(body.timeMode);
  if (rawTimeMode && !VALID_MEMO_TIME_MODES.has(rawTimeMode as MemoTimeMode)) {
    throw new HttpRouteError(400, 'invalid_time_mode');
  }
  const { roomKey, targetSessionId, targetChatId } = resolveValidatedRoomAndTarget(body);
  const title = typeof body.title === 'string' && body.title.trim() ? body.title.trim() : basis.slice(0, 60);
  const intervalHours = optionalNumber(body.intervalHours);
  const intent =
    body.intent === 'explicit' || body.intent === 'ambient' ? (body.intent as MemoIntent) : undefined;
  const metadata = sanitizeMemoMetadata(body.metadata, intent);

  const idempotencyKey = validateExternalIdempotencyKey(optionalString(body.idempotencyKey));

  return {
    idempotencyKey,
    kind,
    intent,
    timeMode: rawTimeMode ? (rawTimeMode as MemoTimeMode) : undefined,
    targetAt: optionalTimestampString(body.targetAt),
    roomKey,
    targetSessionId,
    targetChatId,
    source: optionalString(body.source) ?? 'ui',
    title,
    basis,
    windowStart: optionalTimestampString(body.windowStart),
    windowEnd: optionalTimestampString(body.windowEnd),
    randomFireAt: optionalTimestampString(body.randomFireAt),
    intervalHours,
    expiresAt: optionalTimestampString(body.expiresAt),
    keywords: toStringArray(body.keywords),
    knownFacts: toStringArray(body.knownFacts),
    acceptCriteria: optionalString(body.acceptCriteria),
    officialDomains: toStringArray(body.officialDomains),
    nextCheckAt: optionalTimestampString(body.nextCheckAt),
    notifyWechatChatId: optionalString(body.notifyWechatChatId),
    metadata,
  };
}

function buildMemoPlanCreateInput(body: Record<string, unknown>): HubMemoPlanCreateInput {
  assertNoInternalMemoFields(body);
  for (const field of TOP_LEVEL_TIMESTAMP_FIELDS) {
    optionalTimestampString(body[field]);
  }
  const kind = String(body.kind ?? 'time_nudge') as MemoKind;
  if (kind !== 'time_nudge') {
    throw new HttpRouteError(400, 'recurrence_requires_time_nudge');
  }
  const basis = typeof body.basis === 'string' ? body.basis.trim() : '';
  if (!basis) {
    throw new HttpRouteError(400, 'memo_basis_required');
  }
  const rawRecurrence = body.recurrence;
  if (!rawRecurrence || typeof rawRecurrence !== 'object' || Array.isArray(rawRecurrence)) {
    throw new HttpRouteError(400, 'invalid_recurrence');
  }
  const rec = rawRecurrence as Record<string, unknown>;
  const scheduleKind = (optionalString(rec.scheduleKind) ?? optionalString(rec.kind) ?? '') as MemoPlanScheduleKind;
  if (!VALID_PLAN_SCHEDULE_KINDS.has(scheduleKind)) {
    throw new HttpRouteError(400, 'invalid_recurrence_kind');
  }
  const rawTimeMode = optionalString(rec.timeMode) ?? optionalString(body.timeMode);
  if (rawTimeMode && !VALID_MEMO_TIME_MODES.has(rawTimeMode as MemoTimeMode)) {
    throw new HttpRouteError(400, 'invalid_time_mode');
  }
  const { roomKey, targetSessionId, targetChatId } = resolveValidatedRoomAndTarget(body);
  const title = typeof body.title === 'string' && body.title.trim() ? body.title.trim() : basis.slice(0, 60);
  const intent =
    body.intent === 'explicit' || body.intent === 'ambient' ? (body.intent as MemoIntent) : undefined;
  const metadata = sanitizeMemoMetadata(body.metadata, intent);

  const rule: MemoPlanRule =
    rec.rule && typeof rec.rule === 'object' && !Array.isArray(rec.rule)
      ? { ...(rec.rule as MemoPlanRule) }
      : {};
  const targetLocal = optionalString(rec.targetLocal ?? rec.time);
  if (targetLocal) {
    rule.targetLocal = targetLocal;
    rule.time = targetLocal;
  }
  const windowStartLocal = optionalString(rec.windowStartLocal ?? rec.windowStartTime);
  if (windowStartLocal) {
    rule.windowStartLocal = windowStartLocal;
    rule.windowStartTime = windowStartLocal;
  }
  const windowEndLocal = optionalString(rec.windowEndLocal ?? rec.windowEndTime);
  if (windowEndLocal) {
    rule.windowEndLocal = windowEndLocal;
    rule.windowEndTime = windowEndLocal;
  }
  if (Array.isArray(rec.weekdays)) {
    rule.weekdays = rec.weekdays.map((v) => Number(v)).filter((v) => Number.isFinite(v));
  }
  const intervalMinutes = optionalNumber(rec.everyMinutes ?? rec.intervalMinutes);
  if (intervalMinutes !== null) {
    rule.everyMinutes = intervalMinutes;
    rule.intervalMinutes = intervalMinutes;
  }
  const activeStartLocal = optionalString(rec.activeStartLocal ?? rec.activeStartTime);
  if (activeStartLocal) {
    rule.activeStartLocal = activeStartLocal;
    rule.activeStartTime = activeStartLocal;
  }
  const activeEndLocal = optionalString(rec.activeEndLocal ?? rec.activeEndTime);
  if (activeEndLocal) {
    rule.activeEndLocal = activeEndLocal;
    rule.activeEndTime = activeEndLocal;
  }
  const quietStartTime = optionalString(rec.quietStartTime);
  if (quietStartTime) rule.quietStartTime = quietStartTime;
  const quietEndTime = optionalString(rec.quietEndTime);
  if (quietEndTime) rule.quietEndTime = quietEndTime;
  if (typeof rec.skipIfDone === 'boolean') rule.skipIfDone = rec.skipIfDone;
  const graceMinutes = optionalNumber(rec.graceMinutes ?? body.graceMinutes);
  if (graceMinutes !== null) rule.graceMinutes = graceMinutes;
  const expireAfterMinutes = optionalNumber(rec.expireAfterMinutes);
  if (expireAfterMinutes !== null) rule.expireAfterMinutes = expireAfterMinutes;
  const maxUnansweredStreak = optionalNumber(rec.maxUnansweredStreak ?? rec.maxUnanswered);
  if (maxUnansweredStreak !== null) rule.maxUnansweredStreak = maxUnansweredStreak;
  const maxOccurrencesPerDay = optionalNumber(rec.maxOccurrencesPerDay);
  if (maxOccurrencesPerDay !== null) rule.maxOccurrencesPerDay = maxOccurrencesPerDay;
  const minIntervalMinutes = optionalNumber(rec.minIntervalMinutes);
  if (minIntervalMinutes !== null) rule.minIntervalMinutes = minIntervalMinutes;
  const maxIntervalMinutes = optionalNumber(rec.maxIntervalMinutes);
  if (maxIntervalMinutes !== null) rule.maxIntervalMinutes = maxIntervalMinutes;
  optionalTimestampString(rule.untilAt);
  const untilAt = optionalTimestampString(rec.untilAt);
  if (untilAt) rule.untilAt = untilAt;
  if (rec.maxOccurrences !== undefined && rec.maxOccurrences !== null) {
    const maxOccurrences = Number(rec.maxOccurrences);
    if (!Number.isInteger(maxOccurrences) || maxOccurrences < 1) {
      throw new HttpRouteError(400, 'invalid_max_occurrences');
    }
    rule.maxOccurrences = maxOccurrences;
  }
  const idempotencyKey = validateExternalIdempotencyKey(optionalString(body.idempotencyKey));

  return {
    idempotencyKey,
    roomKey,
    targetSessionId,
    targetChatId,
    source: optionalString(body.source) ?? 'ui',
    title,
    basis,
    intent,
    scheduleKind,
    timeMode: rawTimeMode ? (rawTimeMode as MemoTimeMode) : undefined,
    timezone: optionalString(rec.timezone) ?? optionalString(body.timezone) ?? undefined,
    rule,
    notifyWechatChatId: optionalString(body.notifyWechatChatId),
    metadata,
  };
}

function buildRoutes(watcher: HubHttpTarget, options: HubHttpOptions): RouteDef[] {
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const getMemoEngine = (): MemoEngineLike | undefined =>
    options.memoEngine ?? options.resolveMemoEngine?.() ?? watcher.memoEngine;
  const requireWardrobe = (): PersonaWardrobe => {
    const wardrobe = watcher.getWardrobe?.() ?? watcher.wardrobe ?? null;
    if (!wardrobe) {
      throw new HttpRouteError(503, 'persona_service_unavailable');
    }
    return wardrobe;
  };

  return [
    {
      method: 'GET',
      path: '/local-watcher/connectors',
      handle: () => {
        const status = watcher.getStatus();
        return {
          body: {
            connectors: watcher.listConnectors(),
            sources: status.sources,
            sinks: status.sinks,
          },
        };
      },
    },
    {
      method: 'GET',
      path: '/local-watcher/subscriptions',
      handle: (_req, _params, url) => {
        const subscriptions = watcher.listSubscriptions({
          source: url.searchParams.get('source') || undefined,
          status: url.searchParams.get('status') || undefined,
        });
        return { body: { subscriptions } };
      },
    },
    {
      method: 'POST',
      path: '/local-watcher/subscriptions',
      handle: async (req) => {
        const body = await readJsonBody(req, maxBodyBytes);
        const source = optionalString(body.source);
        const threadKey = optionalString(body.threadKey);
        const sessionId = optionalString(body.sessionId);
        if (!source || !threadKey || !sessionId) {
          throw new HttpRouteError(400, 'subscription_fields_required');
        }
        const metadata =
          body.metadata && typeof body.metadata === 'object' && !Array.isArray(body.metadata)
            ? (body.metadata as Record<string, unknown>)
            : undefined;
        const subscription = watcher.registerSubscription({
          source,
          threadKey,
          sessionId,
          workstreamId: optionalString(body.workstreamId),
          personaId: optionalString(body.personaId),
          owner: optionalString(body.owner) ?? undefined,
          status: optionalString(body.status) ?? undefined,
          metadata,
        });
        return { status: 201, body: { subscription } };
      },
    },
    {
      method: 'DELETE',
      path: '/local-watcher/subscriptions',
      handle: async (req, _params, url) => {
        let source = url.searchParams.get('source')?.trim() || '';
        let threadKey = url.searchParams.get('threadKey')?.trim() || '';
        if (!source || !threadKey) {
          const body = await readJsonBody(req, maxBodyBytes);
          source = source || optionalString(body.source) || '';
          threadKey = threadKey || optionalString(body.threadKey) || '';
        }
        if (!source || !threadKey) {
          throw new HttpRouteError(400, 'subscription_key_required');
        }
        const ok = watcher.removeSubscription(source, threadKey);
        return { body: { ok, source, threadKey } };
      },
    },
    {
      method: 'GET',
      path: '/local-watcher/status',
      handle: async () => {
        const status = watcher.getStatus();
        const transport = watcher.getWechatTransport?.() ?? null;
        let wechatTransport: unknown = null;
        if (transport) {
          try {
            const st = await transport.status();
            wechatTransport = st;
            status.wechatTransportMode = st.mode;
          } catch {
            wechatTransport = null;
          }
        }
        const row = watcher.db.db
          .prepare("SELECT COUNT(*) AS cnt FROM memos WHERE status = 'active'")
          .get() as { cnt: number } | undefined;
        const planRow = watcher.db.db
          .prepare("SELECT COUNT(*) AS cnt FROM memo_plans WHERE status = 'active'")
          .get() as { cnt: number } | undefined;
        return {
          body: {
            ...status,
            wechatTransport,
            activeMemos: Number(row?.cnt ?? 0),
            activeMemoPlans: Number(planRow?.cnt ?? 0),
          },
        };
      },
    },
    {
      method: 'GET',
      path: '/local-watcher/inbox',
      handle: (_req, _params, url) => {
        const limitParam = url.searchParams.get('limit');
        const limit = limitParam ? Math.min(200, Math.max(1, Number(limitParam) || 50)) : 50;
        const items = watcher.listInbox({
          source: url.searchParams.get('source') || undefined,
          status: (url.searchParams.get('status') as InboxItem['status'] | null) || undefined,
          limit,
        });
        return { body: { items } };
      },
    },
    {
      method: 'GET',
      path: '/local-watcher/workstreams',
      handle: (_req, _params, url) => {
        const workstreams = watcher.listWorkstreams({
          sessionId: url.searchParams.get('sessionId') || undefined,
          status: (url.searchParams.get('status') as WatchStatus | null) || undefined,
        });
        return { body: { workstreams } };
      },
    },
    {
      method: 'POST',
      path: '/local-watcher/workstreams/:id/cancel',
      handle: async (req, params) => {
        const body = await readJsonBody(req, maxBodyBytes);
        const reason = optionalString(body.reason) ?? 'cancelled_by_ui';
        if (watcher.cancelWorkstream) {
          const ok = Boolean(await watcher.cancelWorkstream(params.id, reason));
          return { body: { ok, id: params.id } };
        }
        const now = new Date().toISOString();
        const result = watcher.db.db
          .prepare("UPDATE workstreams SET status = 'ended', end_reason = ?, updated_at = ? WHERE id = ?")
          .run(reason, now, params.id);
        return { body: { ok: Number(result.changes) > 0, id: params.id } };
      },
    },
    {
      method: 'GET',
      path: '/local-watcher/drafts',
      handle: (_req, _params, url) => {
        const status = url.searchParams.get('status') as StagedDraft['status'] | null;
        return { body: { drafts: watcher.listDrafts(status ? { status } : undefined) } };
      },
    },
    {
      method: 'POST',
      path: '/local-watcher/drafts/:id/approve',
      handle: async (_req, params) => {
        const result = await watcher.approveDraft(params.id);
        return { body: result };
      },
    },
    {
      method: 'POST',
      path: '/local-watcher/drafts/:id/discard',
      handle: async (req, params) => {
        const body = await readJsonBody(req, maxBodyBytes);
        await watcher.discardDraft(params.id, optionalString(body.reason) ?? undefined);
        return { body: { ok: true, id: params.id } };
      },
    },
    {
      method: 'GET',
      path: '/local-watcher/memos',
      handle: (_req, _params, url) => {
        const limitParam = url.searchParams.get('limit');
        const parsedLimit = limitParam ? Number(limitParam) : undefined;
        const memos = listMemosFromDb(watcher.db, {
          status: url.searchParams.get('status') || undefined,
          kind: url.searchParams.get('kind') || undefined,
          roomKey: url.searchParams.get('roomKey') || undefined,
          sessionId: url.searchParams.get('sessionId') || undefined,
          limit:
            parsedLimit !== undefined && Number.isFinite(parsedLimit) && parsedLimit > 0
              ? parsedLimit
              : undefined,
        });
        return { body: { memos } };
      },
    },
    {
      method: 'POST',
      path: '/local-watcher/memos',
      handle: async (req) => {
        const body = await readJsonBody(req, maxBodyBytes);
        const engine = getMemoEngine();
        const hasRecurrence = body.recurrence !== undefined && body.recurrence !== null;
        if (hasRecurrence) {
          if (!engine?.createPlan) {
            return {
              status: 503,
              body: { ok: false, error: 'memo_engine_unavailable' },
            };
          }
          const planInput = buildMemoPlanCreateInput(body);
          const created = await engine.createPlan(planInput);
          return {
            status: 201,
            body: {
              plan: created.plan,
              memo: created.occurrence,
              occurrence: created.occurrence,
              ...(created.deferredByQuietHoursTo
                ? { deferredByQuietHoursTo: created.deferredByQuietHoursTo }
                : {}),
            },
          };
        }
        if (!engine?.createMemo) {
          return {
            status: 503,
            body: { ok: false, error: 'memo_engine_unavailable' },
          };
        }
        const input = buildMemoCreateInput(body);
        const memo = await engine.createMemo(input);
        return { status: 201, body: { memo } };
      },
    },
    {
      method: 'POST',
      path: '/local-watcher/memos/:id/cancel',
      handle: async (req, params) => {
        const engine = getMemoEngine();
        if (!engine?.cancelMemo) {
          return {
            status: 503,
            body: { ok: false, error: 'memo_engine_unavailable' },
          };
        }
        const existing = getMemoById(watcher.db, params.id);
        if (!existing) throw new HttpRouteError(404, 'memo_not_found');
        if (existing.status !== 'active') {
          return {
            status: 409,
            body: { ok: false, error: 'memo_not_active' },
          };
        }
        const body = await readJsonBody(req, maxBodyBytes);
        const reason = optionalString(body.reason) ?? 'cancelled_by_ui';
        const cancelled = await engine.cancelMemo(params.id, reason, { allowCrossRoom: true });
        if (!cancelled) {
          return {
            status: 409,
            body: { ok: false, error: 'memo_not_active' },
          };
        }
        return { body: { ok: true, memo: cancelled } };
      },
    },
    {
      method: 'POST',
      path: '/local-watcher/memos/:id/check',
      handle: async (_req, params) => {
        const engine = getMemoEngine();
        if (!engine?.checkNow) {
          return {
            status: 503,
            body: { ok: false, checked: false, error: 'memo_engine_unavailable' },
          };
        }
        const existing = getMemoById(watcher.db, params.id);
        if (!existing) throw new HttpRouteError(404, 'memo_not_found');
        const result = await engine.checkNow(params.id);
        return { body: { ok: true, checked: true, result, memo: getMemoById(watcher.db, params.id) } };
      },
    },
    {
      method: 'GET',
      path: '/local-watcher/memo-plans',
      handle: async (_req, _params, url) => {
        const limitParam = url.searchParams.get('limit');
        const parsedLimit = limitParam ? Number(limitParam) : undefined;
        const filter = {
          status: url.searchParams.get('status') || undefined,
          roomKey: url.searchParams.get('roomKey') || undefined,
          sessionId: url.searchParams.get('sessionId') || undefined,
          limit:
            parsedLimit !== undefined && Number.isFinite(parsedLimit) && parsedLimit > 0
              ? parsedLimit
              : undefined,
        };
        const engine = getMemoEngine();
        if (engine?.listPlans) {
          if (filter.status) {
            const queryFilter =
              (filter.status === 'active' || filter.status === 'paused') && filter.limit === undefined
                ? { ...filter, limit: 500 }
                : filter;
            const plans = await engine.listPlans(queryFilter);
            return { body: { plans } };
          }
          const historyLimit = Math.min(200, Math.max(1, filter.limit ?? 100));
          const [activePlans, pausedPlans, cancelledPlans, endedPlans] = await Promise.all([
            engine.listPlans({ ...filter, status: 'active', limit: 500 }),
            engine.listPlans({ ...filter, status: 'paused', limit: 500 }),
            engine.listPlans({ ...filter, status: 'cancelled', limit: historyLimit }),
            engine.listPlans({ ...filter, status: 'ended', limit: historyLimit }),
          ]);
          const seen = new Set<string>();
          const live: MemoPlanRecord[] = [];
          for (const plan of [...activePlans, ...pausedPlans]) {
            if ((plan.status !== 'active' && plan.status !== 'paused') || seen.has(plan.id)) continue;
            seen.add(plan.id);
            live.push(plan);
          }
          const terminalPool: MemoPlanRecord[] = [];
          for (const plan of [...cancelledPlans, ...endedPlans]) {
            if (seen.has(plan.id)) continue;
            seen.add(plan.id);
            if (plan.status === 'active' || plan.status === 'paused') {
              live.push(plan);
            } else {
              terminalPool.push(plan);
            }
          }
          terminalPool.sort((a, b) => {
            const byUpdated = (b.updatedAt || '').localeCompare(a.updatedAt || '');
            return byUpdated !== 0 ? byUpdated : (b.createdAt || '').localeCompare(a.createdAt || '');
          });
          return { body: { plans: [...live, ...terminalPool.slice(0, historyLimit)] } };
        }
        return { body: { plans: listMemoPlansFromDb(watcher.db, filter) } };
      },
    },
    {
      method: 'POST',
      path: '/local-watcher/memo-plans/:id/:action',
      handle: async (req, params) => {
        const action = params.action;
        if (!VALID_PLAN_ACTIONS.has(action)) {
          throw new HttpRouteError(400, 'invalid_plan_action');
        }
        const engine = getMemoEngine();
        const method =
          action === 'pause'
            ? engine?.pausePlan
            : action === 'resume'
              ? engine?.resumePlan
              : action === 'skip'
                ? engine?.skipPlan
                : engine?.cancelPlan;
        if (typeof method !== 'function') {
          return {
            status: 503,
            body: { ok: false, error: 'memo_engine_unavailable' },
          };
        }
        const body = await readJsonBody(req, maxBodyBytes);
        const validatedSkipDate = action === 'skip' ? validateSkipDate(body.date) : undefined;
        const actionOpts: HubMemoPlanActionOptions = {
          reason: optionalString(body.reason) ?? undefined,
          until: optionalTimestampString(body.until) ?? undefined,
          date: validatedSkipDate,
        };
        const plan = await method.call(engine, params.id, actionOpts);
        if (!plan) {
          throw new HttpRouteError(404, 'memo_plan_not_found');
        }
        return { body: { ok: true, action, plan } };
      },
    },
    {
      method: 'GET',
      path: '/local-watcher/personas',
      handle: () => ({ body: { personas: requireWardrobe().list() } }),
    },
    {
      method: 'POST',
      path: '/local-watcher/personas',
      handle: async (req) => {
        const body = await readJsonBody(req, maxBodyBytes);
        const kind = String(body.kind ?? 'original') as PersonaKind;
        if (!VALID_PERSONA_KINDS.has(kind)) {
          throw new HttpRouteError(400, 'invalid_persona_kind');
        }
        const persona = requireWardrobe().create(kind);
        return { status: 201, body: { persona } };
      },
    },
    {
      method: 'PUT',
      path: '/local-watcher/personas/:id',
      handle: async (req, params) => {
        const wardrobe = requireWardrobe();
        const body = await readJsonBody(req, maxBodyBytes);
        const rawPersona =
          body.persona && typeof body.persona === 'object' && !Array.isArray(body.persona)
            ? (body.persona as Record<string, unknown>)
            : body;
        const current = wardrobe.get(params.id);
        const revision =
          typeof body.revision === 'number'
            ? body.revision
            : typeof rawPersona.revision === 'number'
              ? rawPersona.revision
              : current.revision;
        const config: PersonaConfig = {
          id: params.id,
          kind: (rawPersona.kind as PersonaKind | undefined) ?? current.kind,
          name: typeof rawPersona.name === 'string' ? rawPersona.name : current.name,
          definition: typeof rawPersona.definition === 'string' ? rawPersona.definition : current.definition,
          learning: typeof rawPersona.learning === 'boolean' ? rawPersona.learning : current.learning,
          work: typeof rawPersona.work === 'string' ? rawPersona.work : current.work,
          character: typeof rawPersona.character === 'string' ? rawPersona.character : current.character,
          style: typeof rawPersona.style === 'string' ? rawPersona.style : current.style,
        };
        const persona = wardrobe.save(config, revision);
        return { body: { persona } };
      },
    },
    {
      method: 'GET',
      path: '/local-watcher/personas/:id/memories',
      handle: (_req, params, url) => {
        const limitParam = url.searchParams.get('limit');
        const memories = requireWardrobe().listMemories(params.id, {
          scope: url.searchParams.get('scope') || undefined,
          limit: limitParam ? Math.min(200, Math.max(1, Number(limitParam) || 24)) : undefined,
        });
        return { body: { memories } };
      },
    },
    {
      method: 'PUT',
      path: '/local-watcher/personas/:id/memories/:memId',
      handle: async (req, params) => {
        const memId = Number(params.memId);
        if (!Number.isInteger(memId) || memId <= 0) {
          throw new HttpRouteError(400, 'invalid_memory_id');
        }
        const body = await readJsonBody(req, maxBodyBytes);
        const note = typeof body.note === 'string' ? body.note.trim() : '';
        if (!note) throw new HttpRouteError(400, 'memory_note_required');
        requireWardrobe().editMemory(params.id, memId, note);
        return { body: { ok: true, id: memId, note } };
      },
    },
    {
      method: 'DELETE',
      path: '/local-watcher/personas/:id/memories',
      handle: (_req, params, url) => {
        const result = requireWardrobe().clearMemories(params.id, url.searchParams.get('scope') || undefined);
        return { body: { ok: true, deleted: result.deleted } };
      },
    },
    {
      method: 'POST',
      path: '/local-watcher/personas/:id/learn-style',
      handle: async (req, params) => {
        const wardrobe = requireWardrobe();
        const body = await readJsonBody(req, maxBodyBytes);
        const current = wardrobe.get(params.id);
        const revision = typeof body.revision === 'number' ? body.revision : current.revision;
        const samples = Array.isArray(body.samples)
          ? (body.samples as Array<{ text: string; context?: string }>)
          : undefined;
        const persona = await wardrobe.learnStyleFromSamples(params.id, revision, {
          samplePath: optionalString(body.samplePath) ?? undefined,
          samples,
          source: optionalString(body.source) ?? undefined,
          policy:
            body.policy && typeof body.policy === 'object' && !Array.isArray(body.policy)
              ? (body.policy as Record<string, unknown>)
              : undefined,
        });
        return { body: { persona } };
      },
    },
    {
      method: 'POST',
      path: '/local-watcher/personas/:id/preview',
      handle: async (req, params) => {
        const body = await readJsonBody(req, maxBodyBytes);
        const message =
          typeof body.message === 'string'
            ? body.message.trim()
            : typeof body.text === 'string'
              ? body.text.trim()
              : '';
        if (!message) throw new HttpRouteError(400, 'preview_message_required');
        const history = Array.isArray(body.history)
          ? (body.history as Array<{ role: 'user' | 'assistant'; content: string }>)
          : undefined;
        const result = await requireWardrobe().previewChat({
          personaId: params.id,
          message,
          history,
          scope: optionalString(body.scope) ?? undefined,
          channel: optionalString(body.channel) ?? undefined,
          ownerId: optionalString(body.ownerId) ?? undefined,
        });
        return { body: result };
      },
    },
    {
      method: 'POST',
      path: '/local-watcher/sources/:id/poll',
      handle: async (_req, params) => {
        const poller = watcher.pollSourceNow
          ? (sourceId: string) => watcher.pollSourceNow!(sourceId)
          : options.pollSource;
        if (!poller) {
          throw new HttpRouteError(404, 'source_poller_unavailable');
        }
        const result = await poller(params.id);
        return { body: { ok: true, sourceId: params.id, ...result } };
      },
    },
  ];
}

function compileRoutePattern(routePath: string): { regex: RegExp; paramNames: string[] } {
  const paramNames: string[] = [];
  const escaped = routePath
    .split('/')
    .map((segment) => {
      if (segment.startsWith(':')) {
        paramNames.push(segment.slice(1));
        return '([^/]+)';
      }
      return segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    })
    .join('/');
  return { regex: new RegExp(`^${escaped}$`), paramNames };
}

function normalizeErrorStatus(err: unknown): {
  status: number;
  message: string;
  body?: Record<string, unknown>;
} {
  if (err instanceof HttpRouteError) {
    return { status: err.status, message: err.message, body: err.body };
  }
  const message = err instanceof Error ? err.message : String(err);
  if (/not found/i.test(message)) return { status: 404, message };
  if (/revision|conflict/i.test(message)) return { status: 409, message };
  return { status: 400, message };
}

function normalizeRoutePathname(pathname: string): string {
  return pathname.replace(/^\/local-hub(?=\/|$)/, '/local-watcher');
}

export function createHubHttpHandler(
  watcher: HubHttpTarget,
  options: HubHttpOptions = {},
): (req: IncomingMessage, res: ServerResponse, peer?: PeerLike) => Promise<void> {
  const compiled = buildRoutes(watcher, options).map((route) => ({
    route,
    ...compileRoutePattern(route.path),
  }));

  return async (
    req: IncomingMessage,
    res: ServerResponse,
    peer?: PeerLike,
  ): Promise<void> => {
    const connection =
      peer !== undefined
        ? undefined
        : options.resolveConnection
          ? options.resolveConnection()
          : options.connection;
    const gate = await checkLocalOwnerRequest(req, connection, peer, options.requireAuth === true);
    if (!gate.ok) {
      sendJson(res, gate.status, { error: gate.error ?? 'forbidden' });
      return;
    }

    const method = (req.method ?? 'GET').toUpperCase();
    const url = new URL(req.url ?? '/', LOCAL_BASE_URL);
    const normalizedPath = normalizeRoutePathname(url.pathname);

    for (const entry of compiled) {
      if (entry.route.method !== method) continue;
      const match = entry.regex.exec(normalizedPath);
      if (!match) continue;
      const params: Record<string, string> = {};
      for (let i = 0; i < entry.paramNames.length; i += 1) {
        params[entry.paramNames[i]] = decodeURIComponent(match[i + 1] ?? '');
      }
      try {
        const result = await entry.route.handle(req, params, url);
        sendJson(res, result.status ?? 200, result.body);
      } catch (err) {
        const info = normalizeErrorStatus(err);
        sendJson(res, info.status, info.body ?? { error: info.message });
      }
      return;
    }

    sendJson(res, 404, { error: 'not_found' });
  };
}

export const createWatcherHttpHandler = createHubHttpHandler;

export function mountHttpRoutes(
  ctx: HubHttpContext,
  watcher: HubHttpTarget,
  options: HubHttpOptions = {},
): () => void {
  const webServer =
    typeof ctx.get === 'function'
      ? (ctx.get('webServer') as WebServerLike | undefined)
      : ctx.webServer;
  if (!webServer?.register) return () => {};
  const resolveConnection = (): ConnectionGate | undefined =>
    options.connection ??
    (typeof ctx.get === 'function'
      ? (ctx.get('connection') as ConnectionGate | undefined)
      : ctx.connection);
  const resolveMemoEngine = (): MemoEngineLike | undefined =>
    options.memoEngine ??
    (typeof ctx.get === 'function'
      ? (ctx.get('memoEngine') as MemoEngineLike | undefined)
      : ctx.memoEngine) ??
    watcher.memoEngine;
  const requireAuth =
    options.requireAuth ??
    (typeof ctx.get === 'function' ||
      options.connection !== undefined ||
      ctx.connection !== undefined);
  const mergedOptions: HubHttpOptions = {
    ...options,
    connection: undefined,
    resolveConnection,
    requireAuth,
    memoEngine: options.memoEngine,
    resolveMemoEngine,
  };

  if (webServer.register.length <= 1) {
    const handler = createHubHttpHandler(watcher, mergedOptions);
    const registerPrefix = (webServer.register as WebServerPrefixRegister).bind(webServer);
    const offHub = registerPrefix({
      kind: 'prefix',
      path: '/local-hub',
      auth: 'required',
      handler,
    });
    const offWatcher = registerPrefix({
      kind: 'prefix',
      path: '/local-watcher',
      auth: 'required',
      handler,
    });
    return () => {
      if (typeof offHub === 'function') offHub();
      if (typeof offWatcher === 'function') offWatcher();
    };
  }

  const routes = buildRoutes(watcher, mergedOptions);
  const disposers: Array<() => void> = [];
  const registerMethod = (webServer.register as WebServerMethodRegister).bind(webServer);

  for (const route of routes) {
    const invokeRoute = async (
      req: IncomingMessage,
      res: ServerResponse,
      params?: Record<string, string>,
    ): Promise<void> => {
      const gate = await checkLocalOwnerRequest(req, resolveConnection(), undefined, requireAuth);
      if (!gate.ok) {
        sendJson(res, gate.status, { error: gate.error ?? 'forbidden' });
        return;
      }
      try {
        const url = new URL(req.url ?? '/', LOCAL_BASE_URL);
        const result = await route.handle(req, params ?? {}, url);
        sendJson(res, result.status ?? 200, result.body);
      } catch (err) {
        const info = normalizeErrorStatus(err);
        sendJson(res, info.status, info.body ?? { error: info.message });
      }
    };
    const hubPath = route.path.replace(/^\/local-watcher(?=\/|$)/, '/local-hub');
    const offHub = registerMethod(route.method, hubPath, invokeRoute);
    if (typeof offHub === 'function') disposers.push(offHub);
    const offWatcher = registerMethod(route.method, route.path, invokeRoute);
    if (typeof offWatcher === 'function') disposers.push(offWatcher);
  }

  return () => {
    while (disposers.length > 0) {
      disposers.pop()?.();
    }
  };
}

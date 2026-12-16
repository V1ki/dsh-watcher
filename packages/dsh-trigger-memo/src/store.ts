import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type {
  HubDb,
  MemoDeliveryStatus,
  MemoFactKind,
  MemoFactRecord,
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
} from '@local/dsh-hub/contracts';
import {
  DEFAULT_TIMEZONE,
  assertValidTimeZone,
  computeNextOccurrence,
  formatLocalDateKey,
  getActiveOverride,
  localMidnightUtcIsoForNextDay,
  nextLocalDateKey,
  nextLocalMidnightUtcIso,
  normalizeOptionalUtcIso,
  normalizePlanRule,
  parseTimestampToUtcIso,
  planOccurrenceDeliveryKey,
  planOccurrenceIdempotencyKey,
  type ComputedOccurrence,
} from './plans.js';

export type DbHandle = HubDb | DatabaseSync;

export interface CreateMemoInput {
  id?: string;
  idempotencyKey?: string | null;
  kind: MemoKind;
  intent?: MemoIntent;
  timeMode?: MemoTimeMode;
  targetAt?: string | null;
  planId?: string | null;
  occurrenceSeq?: number | null;
  planRevision?: number | null;
  attemptCount?: number;
  deliveryStatus?: MemoDeliveryStatus | null;
  wechatJobId?: number | null;
  reasonCode?: string | null;
  roomKey: string;
  targetSessionId?: string | null;
  targetChatId?: string | null;
  source?: string;
  title?: string;
  basis: string;
  windowStart?: string | null;
  windowEnd?: string | null;
  randomFireAt?: string | null;
  intervalHours?: number | null;
  expiresAt?: string | null;
  graceMinutes?: number | null;
  keywords?: string[];
  knownFacts?: string[];
  knownFactsUpdatedAt?: string | null;
  acceptCriteria?: string | null;
  officialDomains?: string[];
  status?: MemoStatus;
  nextCheckAt?: string | null;
  notifyWechatChatId?: string | null;
  metadata?: Record<string, unknown>;
}

export interface CreateMemoResult {
  memo: MemoRecord;
  deduplicated: boolean;
  deferredByQuietHoursTo?: string;
}

export interface CreateMemoPlanInput {
  id?: string;
  idempotencyKey?: string | null;
  roomKey: string;
  targetSessionId?: string | null;
  targetChatId?: string | null;
  accountId?: string | null;
  source?: string;
  title?: string;
  basis: string;
  intent?: MemoIntent;
  scheduleKind: MemoPlanScheduleKind;
  timeMode?: MemoTimeMode;
  timezone?: string;
  rule: MemoPlanRule;
  override?: MemoTemporaryOverride | null;
  notifyWechatChatId?: string | null;
  metadata?: Record<string, unknown>;
}

export interface ListPlansFilter {
  roomKey?: string;
  status?: MemoPlanStatus | MemoPlanStatus[] | string;
  sessionId?: string;
  limit?: number;
}

export interface CancelMemoOptions {
  roomKey?: string | null;
  targetSessionId?: string | null;
  allowCrossRoom?: boolean;
  now?: Date;
}

export interface ListMemosFilter {
  roomKey?: string;
  status?: MemoStatus | MemoStatus[];
  kind?: MemoKind;
  targetSessionId?: string;
  planId?: string;
  limit?: number;
}

export interface MemoSeenUrlRecord {
  memoId: string;
  url: string;
  title: string;
  publishedAt: string | null;
  verdict: string;
  seenAt: string;
}

export interface ProactiveBudgetRecord {
  id: number;
  roomKey: string;
  channel: string;
  memoId: string | null;
  sentAt: string;
  summary: string;
}

export type ProactiveBudgetMode = 'calendar_day' | 'rolling';

export interface MemoStoreOptions {
  maxActivePerRoom?: number;
  maxExplicitActivePerRoom?: number;
  proactiveBudgetMode?: ProactiveBudgetMode;
  proactiveBudgetHours?: number;
  proactiveBudgetMaxPerRoom?: number;
}

export interface SettleOccurrenceOptions {
  memoId: string;
  status: Exclude<MemoStatus, 'active'>;
  deliveryStatus?: MemoDeliveryStatus | null;
  wechatJobId?: number | null;
  reasonCode?: string | null;
  resultSummary?: string | null;
  current: Date;
  ambient?: boolean;
  recordBudget?: boolean;
  channel?: string;
  budgetSummary?: string;
  candidate?: { url: string; title: string; publishedAt: string | null } | null;
  metadataPatch?: Record<string, unknown>;
  planMetadataPatch?: Record<string, unknown>;
  advancePlan?: boolean;
  markTriggered?: boolean;
  markCompleted?: boolean;
  unansweredStreak?: number;
  expectedPlanId?: string | null;
  expectedOccurrenceSeq?: number | null;
  expectedPlanRevision?: number | null;
  expectedWechatJobId?: number | null;
  expectedRoomKey?: string | null;
  expectedDeliveryKey?: string | null;
  strictIdentity?: boolean;
  countTowardMaxOccurrences?: boolean;
  allowUncertainToSent?: boolean;
  rng?: () => number;
  tickIntervalMs?: number;
}

export interface SettleOccurrenceResult {
  settled: boolean;
  memo: MemoRecord | null;
  plan: MemoPlanRecord | null;
  nextOccurrence: MemoRecord | null;
}

export interface SkipOccurrenceResult {
  cancelledMemo: MemoRecord;
  plan: MemoPlanRecord | null;
  nextOccurrence: MemoRecord | null;
}

export interface RecordPlanDoneOptions {
  roomKey?: string | null;
  allowCrossRoom?: boolean;
  note?: string | null;
  sourceMessageId?: string | null;
  now?: Date;
  rng?: () => number;
  tickIntervalMs?: number;
}

export interface RecordPlanDoneResult {
  plan: MemoPlanRecord;
  fact: MemoFactRecord;
  occurrence: MemoRecord | null;
  previousOccurrence: MemoRecord | null;
}

export class MemoRoomCapError extends Error {
  readonly code = 'MEMO_ROOM_CAP_EXCEEDED';
  readonly roomKey: string;
  readonly activeCount: number;
  readonly limit: number;

  constructor(roomKey: string, activeCount: number, limit: number) {
    super(`Room "${roomKey}" already has ${activeCount} active memo(s), reaching cap ${limit}`);
    this.name = 'MemoRoomCapError';
    this.roomKey = roomKey;
    this.activeCount = activeCount;
    this.limit = limit;
  }
}

export class MemoIdempotencyConflictError extends Error {
  readonly code = 'MEMO_IDEMPOTENCY_CONFLICT';
  readonly idempotencyKey: string;
  readonly requestedRoomKey: string;

  constructor(idempotencyKey: string, requestedRoomKey: string, _existingRoomKey?: string) {
    super(`Idempotency key "${idempotencyKey}" conflicts with an existing binding`);
    this.name = 'MemoIdempotencyConflictError';
    this.idempotencyKey = idempotencyKey;
    this.requestedRoomKey = requestedRoomKey;
  }
}

export const RESERVED_IDEMPOTENCY_PREFIXES = [
  'plan:',
  'memo-nudge:',
  'owner_memo:',
  'owner-memo:',
] as const;

export function hasReservedIdempotencyPrefix(rawKey: string): boolean {
  const lower = rawKey.trim().toLowerCase();
  for (const prefix of RESERVED_IDEMPOTENCY_PREFIXES) {
    if (lower.startsWith(prefix)) {
      return true;
    }
  }
  return false;
}

export function assertAllowedCreationIdempotencyKey(rawKey: string): string {
  const trimmed = rawKey.trim();
  const lower = trimmed.toLowerCase();
  for (const prefix of RESERVED_IDEMPOTENCY_PREFIXES) {
    if (lower.startsWith(prefix)) {
      throw new TypeError(
        `Idempotency key cannot start with reserved internal prefix "${prefix}"`,
      );
    }
  }
  return trimmed;
}

export function extractReleasedWechatJobIds(
  metadata: Record<string, unknown> | null | undefined,
): number[] {
  const raw = metadata?.releasedWechatJobIds;
  if (!Array.isArray(raw)) return [];
  const seen = new Set<number>();
  const result: number[] = [];
  for (const item of raw) {
    if (typeof item === 'number' && Number.isInteger(item) && item > 0 && !seen.has(item)) {
      seen.add(item);
      result.push(item);
    }
  }
  return result;
}

export function appendReleasedWechatJobId(
  metadata: Record<string, unknown> | null | undefined,
  jobId: number | null | undefined,
): number[] {
  const existing = extractReleasedWechatJobIds(metadata);
  if (typeof jobId !== 'number' || !Number.isFinite(jobId)) {
    return existing;
  }
  const normalized = Math.trunc(jobId);
  if (normalized <= 0 || existing.includes(normalized)) {
    return existing;
  }
  return [...existing, normalized];
}

export function isReleasedWechatJobId(
  memo: Pick<MemoRecord, 'metadata'>,
  jobId: number | null | undefined,
): boolean {
  if (typeof jobId !== 'number' || !Number.isFinite(jobId)) {
    return false;
  }
  const normalized = Math.trunc(jobId);
  if (normalized <= 0) return false;
  return extractReleasedWechatJobIds(memo.metadata).includes(normalized);
}

export interface PendingDispatchToken {
  deliveryKey: string;
  memoId: string;
  planId: string | null;
  occurrenceSeq: number | null;
  planRevision: number | null;
  roomKey: string;
}

export function extractPendingDispatchToken(
  metadata: Record<string, unknown> | null | undefined,
): PendingDispatchToken | null {
  const raw = metadata?.pendingDispatch;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  const deliveryKey = typeof obj.deliveryKey === 'string' ? obj.deliveryKey.trim() : '';
  const memoId = typeof obj.memoId === 'string' ? obj.memoId.trim() : '';
  const roomKey = typeof obj.roomKey === 'string' ? obj.roomKey.trim() : '';
  if (!deliveryKey || !memoId || !roomKey) {
    return null;
  }
  let planId: string | null;
  if (obj.planId === null) {
    planId = null;
  } else if (typeof obj.planId === 'string' && obj.planId.trim()) {
    planId = obj.planId.trim();
  } else {
    return null;
  }
  let occurrenceSeq: number | null;
  if (obj.occurrenceSeq === null) {
    occurrenceSeq = null;
  } else if (typeof obj.occurrenceSeq === 'number' && Number.isInteger(obj.occurrenceSeq)) {
    occurrenceSeq = obj.occurrenceSeq;
  } else {
    return null;
  }
  let planRevision: number | null;
  if (obj.planRevision === null) {
    planRevision = null;
  } else if (typeof obj.planRevision === 'number' && Number.isInteger(obj.planRevision)) {
    planRevision = obj.planRevision;
  } else {
    return null;
  }
  return {
    deliveryKey,
    memoId,
    planId,
    occurrenceSeq,
    planRevision,
    roomKey: canonicalizeWechatRoomKey(roomKey),
  };
}

export function matchesPendingDispatchToken(
  memo: Pick<MemoRecord, 'id' | 'planId' | 'occurrenceSeq' | 'planRevision' | 'roomKey' | 'metadata'>,
  candidate: {
    deliveryKey?: string | null;
    memoId?: string | null;
    planId?: string | null;
    occurrenceSeq?: number | null;
    planRevision?: number | null;
    roomKey?: string | null;
  },
): boolean {
  const token = extractPendingDispatchToken(memo.metadata);
  if (!token) {
    return false;
  }
  const expectedMemoDeliveryKey =
    memo.planId && typeof memo.occurrenceSeq === 'number'
      ? planOccurrenceDeliveryKey(memo.planId, memo.occurrenceSeq, memo.planRevision ?? 1)
      : `memo-nudge:${memo.id}`;
  if (
    token.memoId !== memo.id ||
    token.planId !== (memo.planId ?? null) ||
    token.occurrenceSeq !== (memo.occurrenceSeq ?? null) ||
    token.planRevision !== (memo.planRevision ?? null) ||
    token.deliveryKey !== expectedMemoDeliveryKey ||
    canonicalizeWechatRoomKey(token.roomKey) !== canonicalizeWechatRoomKey(memo.roomKey)
  ) {
    return false;
  }
  if (typeof candidate.deliveryKey !== 'string' || candidate.deliveryKey.trim() !== token.deliveryKey) {
    return false;
  }
  if (typeof candidate.memoId !== 'string' || candidate.memoId.trim() !== token.memoId) {
    return false;
  }
  if (candidate.planId === undefined) {
    return false;
  }
  if (token.planId === null) {
    if (candidate.planId !== null) return false;
  } else if (typeof candidate.planId !== 'string' || candidate.planId.trim() !== token.planId) {
    return false;
  }
  if (candidate.occurrenceSeq === undefined) {
    return false;
  }
  if (token.occurrenceSeq === null) {
    if (candidate.occurrenceSeq !== null) return false;
  } else if (
    typeof candidate.occurrenceSeq !== 'number' ||
    !Number.isInteger(candidate.occurrenceSeq) ||
    candidate.occurrenceSeq !== token.occurrenceSeq
  ) {
    return false;
  }
  if (candidate.planRevision === undefined) {
    return false;
  }
  if (token.planRevision === null) {
    if (candidate.planRevision !== null) return false;
  } else if (
    typeof candidate.planRevision !== 'number' ||
    !Number.isInteger(candidate.planRevision) ||
    candidate.planRevision !== token.planRevision
  ) {
    return false;
  }
  if (
    typeof candidate.roomKey !== 'string' ||
    !candidate.roomKey.trim() ||
    canonicalizeWechatRoomKey(candidate.roomKey) !== canonicalizeWechatRoomKey(token.roomKey)
  ) {
    return false;
  }
  return true;
}

export function isOccurrenceDeliveryStarted(memo: MemoRecord): boolean {
  return (
    memo.deliveryStatus === 'queued' ||
    memo.deliveryStatus === 'awaiting_confirmation' ||
    (memo.wechatJobId !== null && memo.wechatJobId !== undefined) ||
    (memo.attemptCount ?? 0) > 0 ||
    extractPendingDispatchToken(memo.metadata) !== null
  );
}

interface RawMemoRow {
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
  plan_id?: string | null;
  occurrence_seq?: number | null;
  plan_revision?: number | null;
  time_mode?: string | null;
  target_at?: string | null;
  attempt_count?: number | null;
  delivery_status?: MemoDeliveryStatus | null;
  wechat_job_id?: number | null;
  reason_code?: string | null;
  created_at: string;
  updated_at: string;
}

interface RawMemoPlanRow {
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

interface RawMemoFactRow {
  id: string;
  plan_id: string;
  room_key: string;
  fact_date: string;
  fact_kind: MemoFactKind;
  note: string | null;
  source_message_id: string | null;
  expires_at: string | null;
  created_at: string;
}

interface RawSeenUrlRow {
  memo_id: string;
  url: string;
  title: string;
  published_at: string | null;
  verdict: string;
  seen_at: string;
}

interface RawBudgetRow {
  id: number;
  room_key: string;
  channel: string;
  memo_id: string | null;
  sent_at: string;
  summary: string;
}

const VALID_KINDS = new Set<MemoKind>(['time_nudge', 'news_followup', 'long_watch']);
const VALID_STATUSES = new Set<MemoStatus>(['active', 'fired', 'torn', 'completed', 'expired']);
const VALID_PLAN_KINDS = new Set<MemoPlanScheduleKind>(['daily', 'weekly', 'interval']);
const VALID_PLAN_STATUSES = new Set<MemoPlanStatus>(['active', 'paused', 'cancelled', 'ended']);
const VALID_FACT_KINDS = new Set<MemoFactKind>(['done', 'skip']);
const SCHEME_SEP = '//';
const TRACKING_QUERY_PARAMS = new Set([
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_term',
  'utm_content',
  'spm',
  'from',
  'ref',
  'fbclid',
  'gclid',
]);

function resolveSqlite(handle: DbHandle): DatabaseSync {
  if ('prepare' in handle && typeof handle.prepare === 'function') {
    return handle;
  }
  if ('db' in handle && handle.db && typeof handle.db.prepare === 'function') {
    return handle.db;
  }
  throw new TypeError('MemoStore requires a WatcherDb or node:sqlite DatabaseSync instance');
}

function safeParseStringArray(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.map((v) => String(v).trim()).filter(Boolean);
  } catch {
    return [];
  }
}

function safeParseRecord(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return {};
  } catch {
    return {};
  }
}

export function isBareWechatChatId(value: string): boolean {
  if (!value || value.includes(':') || /\s/.test(value)) return false;
  return value.endsWith('@chatroom') || value.startsWith('wxid_');
}

export function canonicalizeWechatRoomKey(raw: string): string {
  const trimmed = raw.trim();
  const lower = trimmed.toLowerCase();
  if (lower.startsWith('wxarc:')) {
    const rest = trimmed.slice('wxarc:'.length).trim();
    return rest ? `wechat:${rest}` : trimmed;
  }
  if (lower.startsWith('wechat:')) {
    const rest = trimmed.slice('wechat:'.length).trim();
    return rest ? `wechat:${rest}` : trimmed;
  }
  if (isBareWechatChatId(trimmed)) {
    return `wechat:${trimmed}`;
  }
  return trimmed;
}

function normalizeStringList(items?: string[]): string[] {
  if (!Array.isArray(items)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const trimmed = String(item ?? '').trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

export function resolveMemoIntent(kind: MemoKind, metadata: Record<string, unknown>): MemoIntent {
  const intent = metadata.intent;
  if (intent === 'explicit' || intent === 'ambient') return intent;
  return kind === 'news_followup' ? 'ambient' : 'explicit';
}

function resolveTimeMode(value: unknown): MemoTimeMode {
  return value === 'exact' ? 'exact' : 'window';
}

function mapMemoRow(row: RawMemoRow): MemoRecord {
  const metadata = safeParseRecord(row.metadata_json);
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
    keywords: safeParseStringArray(row.keywords_json),
    knownFacts: safeParseStringArray(row.known_facts_json),
    acceptCriteria: row.accept_criteria,
    officialDomains: safeParseStringArray(row.official_domains_json),
    status: row.status,
    lastCheckedAt: row.last_checked_at,
    nextCheckAt: row.next_check_at,
    notifyWechatChatId: row.notify_wechat_chat_id,
    resultSummary: row.result_summary,
    metadata,
    planId: row.plan_id ?? null,
    occurrenceSeq: row.occurrence_seq ?? null,
    planRevision: row.plan_revision ?? null,
    timeMode: resolveTimeMode(row.time_mode),
    targetAt: row.target_at ?? null,
    attemptCount: Number(row.attempt_count ?? 0),
    deliveryStatus: row.delivery_status ?? null,
    wechatJobId: row.wechat_job_id ?? null,
    reasonCode: row.reason_code ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapMemoPlanRow(row: RawMemoPlanRow): MemoPlanRecord {
  const rule = safeParseRecord(row.rule_json) as MemoPlanRule;
  const override = row.override_json
    ? (safeParseRecord(row.override_json) as unknown as MemoTemporaryOverride)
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
    timeMode: resolveTimeMode(row.time_mode),
    timezone: row.timezone || DEFAULT_TIMEZONE,
    rule,
    override,
    status: row.status,
    pausedUntil: row.paused_until,
    occurrenceSeq: Number(row.occurrence_seq ?? 0),
    nextDueAt: row.next_due_at,
    lastTriggeredAt: row.last_triggered_at,
    lastCompletedAt: row.last_completed_at,
    unansweredStreak: Number(row.unanswered_streak ?? 0),
    revision: Number(row.revision ?? 1),
    notifyWechatChatId: row.notify_wechat_chat_id,
    metadata: safeParseRecord(row.metadata_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapMemoFactRow(row: RawMemoFactRow): MemoFactRecord {
  return {
    id: row.id,
    planId: row.plan_id,
    roomKey: row.room_key,
    factDate: row.fact_date,
    factKind: row.fact_kind,
    note: row.note,
    sourceMessageId: row.source_message_id,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
  };
}

export function normalizeUrlKey(rawUrl: string): string {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    parsed.hash = '';
    const keptParams: Array<[string, string]> = [];
    for (const [k, v] of parsed.searchParams.entries()) {
      if (!TRACKING_QUERY_PARAMS.has(k.toLowerCase())) {
        keptParams.push([k, v]);
      }
    }
    keptParams.sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
    parsed.search = '';
    for (const [k, v] of keptParams) {
      parsed.searchParams.append(k, v);
    }
    const hostname = parsed.hostname.toLowerCase();
    const pathname = parsed.pathname.replace(/\/+$/, '') || '/';
    const search = parsed.search;
    const protocol = parsed.protocol.toLowerCase();
    const port = parsed.port ? `:${parsed.port}` : '';
    return protocol + SCHEME_SEP + hostname + port + pathname + search;
  } catch {
    return trimmed.toLowerCase().replace(/\/+$/, '');
  }
}

export class MemoStore {
  readonly db: DatabaseSync;
  readonly maxActivePerRoom: number;
  readonly maxExplicitActivePerRoom: number;
  readonly proactiveBudgetMode: ProactiveBudgetMode;
  readonly proactiveBudgetHours: number;
  readonly proactiveBudgetMaxPerRoom: number;
  private savepointSeq: number;

  constructor(handle: DbHandle, options: MemoStoreOptions = {}) {
    this.db = resolveSqlite(handle);
    const hasCustomAmbient = options.maxActivePerRoom !== undefined;
    const hasCustomExplicit = options.maxExplicitActivePerRoom !== undefined;
    this.maxActivePerRoom = Math.max(1, Number(options.maxActivePerRoom) || 5);
    this.maxExplicitActivePerRoom = hasCustomExplicit
      ? Math.max(1, Number(options.maxExplicitActivePerRoom) || 20)
      : hasCustomAmbient
        ? this.maxActivePerRoom
        : 20;
    this.proactiveBudgetMode =
      options.proactiveBudgetMode === 'rolling' ? 'rolling' : 'calendar_day';
    this.proactiveBudgetHours = Math.max(1, Number(options.proactiveBudgetHours) || 18);
    this.proactiveBudgetMaxPerRoom = Math.max(1, Number(options.proactiveBudgetMaxPerRoom) || 1);
    this.savepointSeq = 0;
    this.ensureSchema();
  }

  runInTransaction<T>(fn: () => T): T {
    const dbWithTx = this.db as DatabaseSync & { isTransaction?: boolean };
    const nested = Boolean(dbWithTx.isTransaction);
    if (!nested) {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const result = fn();
        this.db.exec('COMMIT');
        return result;
      } catch (err) {
        try {
          this.db.exec('ROLLBACK');
        } catch {
          void 0;
        }
        throw err;
      }
    }
    this.savepointSeq += 1;
    const sp = `memo_sp_${this.savepointSeq}`;
    this.db.exec(`SAVEPOINT ${sp}`);
    try {
      const result = fn();
      this.db.exec(`RELEASE SAVEPOINT ${sp}`);
      return result;
    } catch (err) {
      try {
        this.db.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
        this.db.exec(`RELEASE SAVEPOINT ${sp}`);
      } catch {
        void 0;
      }
      throw err;
    }
  }

  private hasTable(tableName: string): boolean {
    const row = this.db
      .prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(tableName) as { found: number } | undefined;
    return Boolean(row?.found);
  }

  private ensureSchema(): void {
    if (!this.hasTable('memos')) {
      return;
    }
    this.db.exec('PRAGMA foreign_keys = ON;');
    const dbList = this.db.prepare('PRAGMA database_list').all() as unknown as Array<{
      name?: string;
      file?: string;
    }>;
    const mainDb = dbList.find((row) => row.name === 'main');
    if (mainDb?.file && mainDb.file.trim() !== '') {
      this.db.exec('PRAGMA journal_mode = WAL;');
    }
    const hasProactiveBudget = this.hasTable('proactive_budget');
    const hasMemoPlans = this.hasTable('memo_plans');
    this.runInTransaction(() => {
      this.db.exec(
        `CREATE TABLE IF NOT EXISTS memo_idempotency (
           idempotency_key TEXT PRIMARY KEY,
           room_key        TEXT NOT NULL,
           memo_id         TEXT NOT NULL REFERENCES memos(id) ON DELETE CASCADE,
           created_at      TEXT NOT NULL
         ) STRICT;
         CREATE INDEX IF NOT EXISTS idx_memo_idempotency_memo_id
           ON memo_idempotency (memo_id);`,
      );
      if (hasMemoPlans) {
        this.db.exec(
          `CREATE TABLE IF NOT EXISTS memo_plan_idempotency (
             idempotency_key TEXT PRIMARY KEY,
             room_key        TEXT NOT NULL,
             plan_id         TEXT NOT NULL REFERENCES memo_plans(id) ON DELETE CASCADE,
             created_at      TEXT NOT NULL
           ) STRICT;
           CREATE INDEX IF NOT EXISTS idx_memo_plan_idempotency_plan_id
             ON memo_plan_idempotency (plan_id);`,
        );
      }
      if (hasProactiveBudget) {
        this.db
          .prepare(
            `DELETE FROM proactive_budget
             WHERE channel = 'room'
               AND memo_id IN (
                 SELECT id FROM memos
                 WHERE (room_key LIKE '%@chatroom' OR room_key LIKE 'wxid_%')
                   AND room_key NOT LIKE '%:%'
                   AND kind = 'time_nudge'
                   AND status = 'fired'
                   AND target_chat_id IS NULL
                   AND notify_wechat_chat_id IS NULL
                   AND result_summary LIKE 'fired:%'
                   AND result_summary NOT LIKE 'fired_wechat%'
               )`,
          )
          .run();
      }
      this.db
        .prepare(
          `UPDATE memos
           SET status = 'expired',
               result_summary = 'missed_wechat_target_unfired'
           WHERE (room_key LIKE '%@chatroom' OR room_key LIKE 'wxid_%')
             AND room_key NOT LIKE '%:%'
             AND kind = 'time_nudge'
             AND status = 'fired'
             AND target_chat_id IS NULL
             AND notify_wechat_chat_id IS NULL
             AND result_summary LIKE 'fired:%'
             AND result_summary NOT LIKE 'fired_wechat%'`,
        )
        .run();
      this.db
        .prepare(
          `UPDATE memos
           SET target_chat_id = COALESCE(NULLIF(TRIM(target_chat_id), ''), room_key),
               room_key = 'wechat:' || room_key
           WHERE (room_key LIKE '%@chatroom' OR room_key LIKE 'wxid_%')
             AND room_key NOT LIKE '%:%'`,
        )
        .run();
      this.db
        .prepare(
          `UPDATE memos
           SET target_chat_id = COALESCE(NULLIF(TRIM(target_chat_id), ''), TRIM(SUBSTR(room_key, 7))),
               room_key = 'wechat:' || TRIM(SUBSTR(room_key, 7))
           WHERE LOWER(room_key) LIKE 'wxarc:%'
             AND TRIM(SUBSTR(room_key, 7)) != ''`,
        )
        .run();
      this.backfillIdempotencyKeys();
      this.db
        .prepare(
          `UPDATE memo_idempotency
           SET room_key = 'wechat:' || room_key
           WHERE (room_key LIKE '%@chatroom' OR room_key LIKE 'wxid_%')
             AND room_key NOT LIKE '%:%'`,
        )
        .run();
      this.db
        .prepare(
          `UPDATE memo_idempotency
           SET room_key = 'wechat:' || TRIM(SUBSTR(room_key, 7))
           WHERE LOWER(room_key) LIKE 'wxarc:%'
             AND TRIM(SUBSTR(room_key, 7)) != ''`,
        )
        .run();
      if (hasMemoPlans) {
        this.db
          .prepare(
            `UPDATE memo_plans
             SET target_chat_id = COALESCE(NULLIF(TRIM(target_chat_id), ''), TRIM(SUBSTR(room_key, 7))),
                 room_key = 'wechat:' || TRIM(SUBSTR(room_key, 7))
             WHERE LOWER(room_key) LIKE 'wxarc:%'
               AND TRIM(SUBSTR(room_key, 7)) != ''`,
          )
          .run();
        this.db
          .prepare(
            `UPDATE memo_plan_idempotency
             SET room_key = 'wechat:' || TRIM(SUBSTR(room_key, 7))
             WHERE LOWER(room_key) LIKE 'wxarc:%'
               AND TRIM(SUBSTR(room_key, 7)) != ''`,
          )
          .run();
      }
      if (this.hasTable('memo_facts')) {
        this.db
          .prepare(
            `UPDATE memo_facts
             SET room_key = 'wechat:' || TRIM(SUBSTR(room_key, 7))
             WHERE LOWER(room_key) LIKE 'wxarc:%'
               AND TRIM(SUBSTR(room_key, 7)) != ''`,
          )
          .run();
      }
      if (hasProactiveBudget) {
        this.db
          .prepare(
            `UPDATE proactive_budget
             SET room_key = 'wechat:' || room_key
             WHERE (room_key LIKE '%@chatroom' OR room_key LIKE 'wxid_%')
               AND room_key NOT LIKE '%:%'`,
          )
          .run();
        this.db
          .prepare(
            `UPDATE proactive_budget
             SET room_key = 'wechat:' || TRIM(SUBSTR(room_key, 7))
             WHERE LOWER(room_key) LIKE 'wxarc:%'
               AND TRIM(SUBSTR(room_key, 7)) != ''`,
          )
          .run();
      }
    });
  }

  private backfillIdempotencyKeys(): void {
    const existingRows = this.db
      .prepare(
        `SELECT mi.idempotency_key, m.plan_id, m.occurrence_seq
         FROM memo_idempotency mi
         JOIN memos m ON m.id = mi.memo_id`,
      )
      .all() as unknown as Array<{
      idempotency_key: string;
      plan_id: string | null;
      occurrence_seq: number | null;
    }>;
    const deletePoisoned = this.db.prepare(
      'DELETE FROM memo_idempotency WHERE idempotency_key = ?',
    );
    for (const row of existingRows) {
      if (!hasReservedIdempotencyPrefix(row.idempotency_key)) continue;
      const validPlanKey =
        Boolean(row.plan_id) &&
        typeof row.occurrence_seq === 'number' &&
        row.idempotency_key === planOccurrenceIdempotencyKey(row.plan_id!, row.occurrence_seq);
      if (!validPlanKey) {
        deletePoisoned.run(row.idempotency_key);
      }
    }

    const candidates = this.db
      .prepare(
        `SELECT
           id,
           room_key,
           plan_id,
           occurrence_seq,
           created_at,
           TRIM(CAST(json_extract(metadata_json, '$.idempotencyKey') AS TEXT)) AS idemp_key
         FROM memos
         WHERE json_extract(metadata_json, '$.idempotencyKey') IS NOT NULL
           AND TRIM(CAST(json_extract(metadata_json, '$.idempotencyKey') AS TEXT)) != ''`,
      )
      .all() as unknown as Array<{
      id: string;
      room_key: string;
      plan_id: string | null;
      occurrence_seq: number | null;
      created_at: string;
      idemp_key: string;
    }>;
    const insertStmt = this.db.prepare(
      `INSERT OR IGNORE INTO memo_idempotency (idempotency_key, room_key, memo_id, created_at)
       VALUES (?, ?, ?, ?)`,
    );
    for (const row of candidates) {
      const key = String(row.idemp_key || '').trim();
      if (!key) continue;
      if (hasReservedIdempotencyPrefix(key)) {
        const validPlanKey =
          Boolean(row.plan_id) &&
          typeof row.occurrence_seq === 'number' &&
          key === planOccurrenceIdempotencyKey(row.plan_id!, row.occurrence_seq);
        if (!validPlanKey) continue;
      }
      insertStmt.run(key, canonicalizeWechatRoomKey(row.room_key), row.id, row.created_at);
    }
  }

  countActiveMemos(roomKey: string): number {
    const normalizedRoomKey = canonicalizeWechatRoomKey(roomKey);
    const row = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM memos WHERE room_key = ? AND status = 'active'")
      .get(normalizedRoomKey) as { cnt: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  countActiveMemosByIntent(roomKey: string, intent: MemoIntent): number {
    const normalizedRoomKey = canonicalizeWechatRoomKey(roomKey);
    const rows = this.db
      .prepare("SELECT kind, metadata_json FROM memos WHERE room_key = ? AND status = 'active'")
      .all(normalizedRoomKey) as unknown as Array<{ kind: MemoKind; metadata_json: string }>;
    let count = 0;
    for (const row of rows) {
      if (resolveMemoIntent(row.kind, safeParseRecord(row.metadata_json)) === intent) {
        count += 1;
      }
    }
    return count;
  }

  private resolveCapForIntent(
    intent: MemoIntent,
    options: { maxActivePerRoom?: number; maxExplicitActivePerRoom?: number } = {},
  ): number {
    if (intent === 'explicit') {
      if (options.maxExplicitActivePerRoom !== undefined) {
        return Math.max(1, Number(options.maxExplicitActivePerRoom) || 20);
      }
      if (options.maxActivePerRoom !== undefined) {
        return Math.max(1, Number(options.maxActivePerRoom) || this.maxExplicitActivePerRoom);
      }
      return this.maxExplicitActivePerRoom;
    }
    if (options.maxActivePerRoom !== undefined) {
      return Math.max(1, Number(options.maxActivePerRoom) || this.maxActivePerRoom);
    }
    return this.maxActivePerRoom;
  }

  createMemo(
    input: CreateMemoInput,
    options: { maxActivePerRoom?: number; maxExplicitActivePerRoom?: number; now?: Date } = {},
  ): MemoRecord {
    return this.createMemoWithIdempotency(input, options).memo;
  }

  createMemoWithIdempotency(
    input: CreateMemoInput,
    options: {
      maxActivePerRoom?: number;
      maxExplicitActivePerRoom?: number;
      now?: Date;
      allowReservedIdempotencyKey?: boolean;
    } = {},
  ): CreateMemoResult {
    if (!VALID_KINDS.has(input.kind)) {
      throw new TypeError(`Invalid memo kind: ${String(input.kind)}`);
    }
    const roomKey = canonicalizeWechatRoomKey(String(input.roomKey || ''));
    if (!roomKey) {
      throw new TypeError('Memo requires a non-empty roomKey');
    }
    const basis = String(input.basis || '').trim();
    if (!basis) {
      throw new TypeError('Memo requires a non-empty basis');
    }
    const status: MemoStatus = input.status ?? 'active';
    if (!VALID_STATUSES.has(status)) {
      throw new TypeError(`Invalid memo status: ${String(status)}`);
    }

    const windowStart = normalizeOptionalUtcIso(input.windowStart, 'windowStart');
    const windowEnd = normalizeOptionalUtcIso(input.windowEnd, 'windowEnd');
    const targetAt = normalizeOptionalUtcIso(input.targetAt, 'targetAt');
    const randomFireAt = normalizeOptionalUtcIso(input.randomFireAt, 'randomFireAt');
    const expiresAt = normalizeOptionalUtcIso(input.expiresAt, 'expiresAt');
    const nextCheckAt = normalizeOptionalUtcIso(
      input.nextCheckAt ?? randomFireAt ?? targetAt ?? null,
      'nextCheckAt',
    );
    const knownFactsUpdatedAt = normalizeOptionalUtcIso(
      input.knownFactsUpdatedAt,
      'knownFactsUpdatedAt',
    );

    const idempotencyKey =
      typeof input.idempotencyKey === 'string' && input.idempotencyKey.trim()
        ? options.allowReservedIdempotencyKey
          ? input.idempotencyKey.trim()
          : assertAllowedCreationIdempotencyKey(input.idempotencyKey)
        : null;
    const nowIso = (options.now ?? new Date()).toISOString();
    const id = input.id?.trim() || `memo_${randomUUID()}`;
    const metadata: Record<string, unknown> = { ...(input.metadata ?? {}) };
    delete metadata.releasedWechatJobIds;
    delete metadata.pendingDispatch;
    if (!options.allowReservedIdempotencyKey) {
      for (const metaField of ['idempotencyKey', 'idempotency_key'] as const) {
        const rawMeta = metadata[metaField];
        if (typeof rawMeta === 'string' && hasReservedIdempotencyPrefix(rawMeta)) {
          delete metadata[metaField];
        }
      }
    }
    if (input.intent) metadata.intent = input.intent;
    const resolvedIntent = resolveMemoIntent(input.kind, metadata);
    const cap = this.resolveCapForIntent(resolvedIntent, options);
    const timeMode: MemoTimeMode = input.timeMode === 'exact' ? 'exact' : 'window';

    if (idempotencyKey) {
      metadata.idempotencyKey = idempotencyKey;
    }
    if (knownFactsUpdatedAt) {
      metadata.knownFactsUpdatedAt = knownFactsUpdatedAt;
    } else if (
      input.kind !== 'time_nudge' &&
      typeof metadata.knownFactsUpdatedAt !== 'string'
    ) {
      metadata.knownFactsUpdatedAt = nowIso;
    }

    return this.runInTransaction(() => {
      if (idempotencyKey) {
        const existingKey = this.db
          .prepare(
            'SELECT room_key, memo_id FROM memo_idempotency WHERE idempotency_key = ?',
          )
          .get(idempotencyKey) as { room_key: string; memo_id: string } | undefined;
        if (existingKey) {
          if (existingKey.room_key !== roomKey) {
            throw new MemoIdempotencyConflictError(
              idempotencyKey,
              roomKey,
              existingKey.room_key,
            );
          }
          const existingMemo = this.getMemo(existingKey.memo_id);
          if (existingMemo && existingMemo.status === 'active') {
            return { memo: existingMemo, deduplicated: true };
          }
          this.db
            .prepare('DELETE FROM memo_idempotency WHERE idempotency_key = ?')
            .run(idempotencyKey);
        }
      }

      if (status === 'active') {
        const activeCount = this.countActiveMemosByIntent(roomKey, resolvedIntent);
        if (activeCount >= cap) {
          throw new MemoRoomCapError(roomKey, activeCount, cap);
        }
      }

      this.db
        .prepare(
          `INSERT INTO memos (
             id, kind, room_key, target_session_id, target_chat_id, source, title, basis,
             window_start, window_end, random_fire_at, interval_hours, expires_at,
             keywords_json, known_facts_json, accept_criteria, official_domains_json,
             status, last_checked_at, next_check_at, notify_wechat_chat_id, result_summary,
             metadata_json, plan_id, occurrence_seq, plan_revision, time_mode, target_at,
             attempt_count, delivery_status, wechat_job_id, reason_code, created_at, updated_at
           ) VALUES (
             ?, ?, ?, ?, ?, ?, ?, ?,
             ?, ?, ?, ?, ?,
             ?, ?, ?, ?,
             ?, ?, ?, ?, ?,
             ?, ?, ?, ?, ?, ?,
             ?, ?, ?, ?, ?, ?
           )`,
        )
        .run(
          id,
          input.kind,
          roomKey,
          input.targetSessionId ?? null,
          input.targetChatId ?? null,
          input.source?.trim() || 'manual',
          String(input.title ?? '').trim(),
          basis,
          windowStart,
          windowEnd,
          randomFireAt,
          input.intervalHours ?? null,
          expiresAt,
          JSON.stringify(normalizeStringList(input.keywords)),
          JSON.stringify(normalizeStringList(input.knownFacts)),
          input.acceptCriteria?.trim() || null,
          JSON.stringify(normalizeStringList(input.officialDomains)),
          status,
          null,
          nextCheckAt,
          input.notifyWechatChatId ?? null,
          null,
          JSON.stringify(metadata),
          input.planId ?? null,
          input.occurrenceSeq ?? null,
          input.planRevision ?? null,
          timeMode,
          targetAt,
          Math.max(0, Math.trunc(Number(input.attemptCount ?? 0))),
          input.deliveryStatus ?? null,
          input.wechatJobId ?? null,
          input.reasonCode ?? null,
          nowIso,
          nowIso,
        );

      if (idempotencyKey) {
        this.db
          .prepare(
            `INSERT INTO memo_idempotency (idempotency_key, room_key, memo_id, created_at)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(idempotency_key) DO UPDATE SET
               room_key = excluded.room_key,
               memo_id = excluded.memo_id,
               created_at = excluded.created_at`,
          )
          .run(idempotencyKey, roomKey, id, nowIso);
      }

      const created = this.getMemo(id);
      if (!created) {
        throw new Error(`Failed to persist memo ${id}`);
      }
      return { memo: created, deduplicated: false };
    });
  }

  getMemo(id: string): MemoRecord | null {
    const row = this.db.prepare('SELECT * FROM memos WHERE id = ?').get(id) as
      | RawMemoRow
      | undefined;
    return row ? mapMemoRow(row) : null;
  }

  listMemos(filter: ListMemosFilter = {}): MemoRecord[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];

    if (filter.roomKey) {
      clauses.push('room_key = ?');
      params.push(canonicalizeWechatRoomKey(filter.roomKey));
    }
    if (filter.kind) {
      clauses.push('kind = ?');
      params.push(filter.kind);
    }
    if (filter.targetSessionId) {
      clauses.push('target_session_id = ?');
      params.push(filter.targetSessionId);
    }
    if (filter.planId) {
      clauses.push('plan_id = ?');
      params.push(filter.planId);
    }
    if (filter.status) {
      const statuses = Array.isArray(filter.status) ? filter.status : [filter.status];
      if (statuses.length > 0) {
        clauses.push(`status IN (${statuses.map(() => '?').join(', ')})`);
        params.push(...statuses);
      }
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.max(1, Math.min(500, Number(filter.limit) || 100));
    params.push(limit);

    const rows = this.db
      .prepare(`SELECT * FROM memos ${where} ORDER BY created_at DESC LIMIT ?`)
      .all(...params) as unknown as RawMemoRow[];
    return rows.map(mapMemoRow);
  }

  listDueMemos(now: Date = new Date(), limit = 50): MemoRecord[] {
    const nowIso = now.toISOString();
    const maxRows = Math.max(1, Math.min(200, Number(limit) || 50));
    const rows = this.db
      .prepare(
        `SELECT * FROM memos
         WHERE status = 'active'
           AND (
             (
               COALESCE(delivery_status, '') NOT IN ('queued', 'awaiting_confirmation')
               AND NOT (COALESCE(reason_code, '') = 'reconciliation_pending' AND next_check_at IS NOT NULL)
               AND expires_at IS NOT NULL
               AND expires_at <= ?
             )
             OR (
               COALESCE(delivery_status, '') = 'awaiting_confirmation'
               AND (
                 (next_check_at IS NULL AND expires_at IS NOT NULL AND expires_at <= ?)
                 OR (next_check_at IS NOT NULL AND next_check_at <= ?)
               )
             )
             OR (
               COALESCE(delivery_status, '') != 'awaiting_confirmation'
               AND COALESCE(next_check_at, random_fire_at, target_at, created_at) <= ?
             )
           )
         ORDER BY COALESCE(next_check_at, random_fire_at, target_at, created_at) ASC
         LIMIT ?`,
      )
      .all(nowIso, nowIso, nowIso, nowIso, maxRows) as unknown as RawMemoRow[];
    return rows.map(mapMemoRow);
  }

  listStaleQueuedMemos(cutoffIso: string, limit = 50): MemoRecord[] {
    const maxRows = Math.max(1, Math.min(200, Number(limit) || 50));
    const rows = this.db
      .prepare(
        `SELECT * FROM memos
         WHERE status = 'active'
           AND delivery_status = 'queued'
           AND updated_at <= ?
         ORDER BY updated_at ASC
         LIMIT ?`,
      )
      .all(cutoffIso, maxRows) as unknown as RawMemoRow[];
    return rows.map(mapMemoRow);
  }

  getEarliestWakeupAt(): string | null {
    const candidates: number[] = [];

    const memoNext = this.db
      .prepare(
        `SELECT MIN(COALESCE(next_check_at, random_fire_at, target_at, created_at)) AS ts
         FROM memos
         WHERE status = 'active'
           AND (
             COALESCE(delivery_status, '') != 'awaiting_confirmation'
             OR next_check_at IS NOT NULL
           )`,
      )
      .get() as { ts: string | null } | undefined;
    if (memoNext?.ts) {
      const ms = Date.parse(memoNext.ts);
      if (Number.isFinite(ms)) candidates.push(ms);
    }

    const memoExp = this.db
      .prepare(
        `SELECT MIN(expires_at) AS ts
         FROM memos
         WHERE status = 'active'
           AND COALESCE(delivery_status, '') != 'queued'
           AND NOT (COALESCE(delivery_status, '') = 'awaiting_confirmation' AND next_check_at IS NOT NULL)
           AND NOT (COALESCE(reason_code, '') = 'reconciliation_pending' AND next_check_at IS NOT NULL)
           AND expires_at IS NOT NULL`,
      )
      .get() as { ts: string | null } | undefined;
    if (memoExp?.ts) {
      const ms = Date.parse(memoExp.ts);
      if (Number.isFinite(ms)) candidates.push(ms);
    }

    if (this.hasTable('memo_plans')) {
      const planResume = this.db
        .prepare(
          `SELECT MIN(paused_until) AS ts
           FROM memo_plans
           WHERE status = 'paused' AND paused_until IS NOT NULL`,
        )
        .get() as { ts: string | null } | undefined;
      if (planResume?.ts) {
        const ms = Date.parse(planResume.ts);
        if (Number.isFinite(ms)) candidates.push(ms);
      }
    }

    if (candidates.length === 0) return null;
    return new Date(Math.min(...candidates)).toISOString();
  }

  incrementAttemptCount(
    id: string,
    now: Date = new Date(),
    fence?: {
      onlyIfActive?: boolean;
      expectedPlanId?: string | null;
      expectedOccurrenceSeq?: number | null;
      expectedPlanRevision?: number | null;
      pendingDispatch?: PendingDispatchToken | null;
    },
  ): number {
    const nowIso = now.toISOString();
    const whereClauses = ['id = ?'];
    const whereParams: Array<string | number> = [id];
    if (fence?.onlyIfActive) {
      whereClauses.push("status = 'active'");
    }
    if (fence && fence.expectedPlanId !== undefined) {
      if (fence.expectedPlanId === null) {
        whereClauses.push('plan_id IS NULL');
      } else {
        whereClauses.push('plan_id = ?');
        whereParams.push(fence.expectedPlanId);
      }
    }
    if (fence && fence.expectedOccurrenceSeq !== undefined) {
      if (fence.expectedOccurrenceSeq === null) {
        whereClauses.push('occurrence_seq IS NULL');
      } else {
        whereClauses.push('occurrence_seq = ?');
        whereParams.push(fence.expectedOccurrenceSeq);
      }
    }
    if (fence && fence.expectedPlanRevision !== undefined) {
      if (fence.expectedPlanRevision === null) {
        whereClauses.push('plan_revision IS NULL');
      } else {
        whereClauses.push('plan_revision = ?');
        whereParams.push(fence.expectedPlanRevision);
      }
    }
    if (fence && fence.pendingDispatch !== undefined) {
      return this.runInTransaction(() => {
        const existing = this.getMemo(id);
        if (!existing) {
          return 0;
        }
        const nextMetadata: Record<string, unknown> = {
          ...existing.metadata,
          pendingDispatch: fence.pendingDispatch,
        };
        const res = this.db
          .prepare(
            `UPDATE memos
             SET attempt_count = COALESCE(attempt_count, 0) + 1,
                 metadata_json = ?,
                 updated_at = ?
             WHERE ${whereClauses.join(' AND ')}`,
          )
          .run(JSON.stringify(nextMetadata), nowIso, ...whereParams);
        if (Number(res.changes) === 0) {
          return 0;
        }
        const row = this.db
          .prepare('SELECT attempt_count FROM memos WHERE id = ?')
          .get(id) as { attempt_count: number } | undefined;
        return Number(row?.attempt_count ?? 0);
      });
    }
    const res = this.db
      .prepare(
        `UPDATE memos
         SET attempt_count = COALESCE(attempt_count, 0) + 1,
             updated_at = ?
         WHERE ${whereClauses.join(' AND ')}`,
      )
      .run(nowIso, ...whereParams);
    if (Number(res.changes) === 0) {
      return 0;
    }
    const row = this.db
      .prepare('SELECT attempt_count FROM memos WHERE id = ?')
      .get(id) as { attempt_count: number } | undefined;
    return Number(row?.attempt_count ?? 0);
  }

  markMemoQueued(
    id: string,
    patch: {
      jobId: number;
      sessionId?: string | null;
      nextCheckAt: string;
      metadata?: Record<string, unknown>;
      expectedPlanId?: string | null;
      expectedOccurrenceSeq?: number | null;
      expectedPlanRevision?: number | null;
      now?: Date;
    },
  ): MemoRecord | null {
    const existing = this.getMemo(id);
    if (!existing || existing.status !== 'active') return null;
    const now = patch.now ?? new Date();
    const nowIso = now.toISOString();
    const nextCheckAt = parseTimestampToUtcIso(patch.nextCheckAt);
    const nextMetadata: Record<string, unknown> = {
      ...existing.metadata,
      ...(patch.metadata ?? {}),
      pendingDispatch: null,
      queuedAt: nowIso,
      ...(patch.sessionId ? { queuedSessionId: patch.sessionId } : {}),
    };
    const whereClauses = ['id = ?', "status = 'active'"];
    const whereParams: Array<string | number> = [id];
    if (patch.expectedPlanId !== undefined) {
      if (patch.expectedPlanId === null) {
        whereClauses.push('plan_id IS NULL');
      } else {
        whereClauses.push('plan_id = ?');
        whereParams.push(patch.expectedPlanId);
      }
    }
    if (patch.expectedOccurrenceSeq !== undefined) {
      if (patch.expectedOccurrenceSeq === null) {
        whereClauses.push('occurrence_seq IS NULL');
      } else {
        whereClauses.push('occurrence_seq = ?');
        whereParams.push(patch.expectedOccurrenceSeq);
      }
    }
    if (patch.expectedPlanRevision !== undefined) {
      if (patch.expectedPlanRevision === null) {
        whereClauses.push('plan_revision IS NULL');
      } else {
        whereClauses.push('plan_revision = ?');
        whereParams.push(patch.expectedPlanRevision);
      }
    }
    const res = this.db
      .prepare(
        `UPDATE memos
         SET delivery_status = 'queued',
             wechat_job_id = ?,
             last_checked_at = ?,
             next_check_at = ?,
             result_summary = ?,
             metadata_json = ?,
             updated_at = ?
         WHERE ${whereClauses.join(' AND ')}`,
      )
      .run(
        Math.trunc(patch.jobId),
        nowIso,
        nextCheckAt,
        `queued_job:${Math.trunc(patch.jobId)}`,
        JSON.stringify(nextMetadata),
        nowIso,
        ...whereParams,
      );
    if (Number(res.changes) === 0) {
      return null;
    }
    return this.getMemo(id);
  }

  updateMemoStatus(
    id: string,
    status: MemoStatus,
    patch: {
      resultSummary?: string | null;
      lastCheckedAt?: string | null;
      nextCheckAt?: string | null;
      deliveryStatus?: MemoDeliveryStatus | null;
      wechatJobId?: number | null;
      reasonCode?: string | null;
      metadata?: Record<string, unknown>;
      expectedStatus?: MemoStatus;
      expectedPlanId?: string | null;
      expectedOccurrenceSeq?: number | null;
      expectedPlanRevision?: number | null;
      now?: Date;
    } = {},
  ): MemoRecord | null {
    if (!VALID_STATUSES.has(status)) {
      throw new TypeError(`Invalid memo status: ${String(status)}`);
    }
    const existing = this.getMemo(id);
    if (!existing) return null;

    const nowIso = (patch.now ?? new Date()).toISOString();
    const lastCheckedAt =
      patch.lastCheckedAt !== undefined
        ? normalizeOptionalUtcIso(patch.lastCheckedAt, 'lastCheckedAt')
        : existing.lastCheckedAt;
    const nextCheckAt =
      patch.nextCheckAt !== undefined
        ? normalizeOptionalUtcIso(patch.nextCheckAt, 'nextCheckAt')
        : null;
    const baseMetadata = patch.metadata
      ? { ...existing.metadata, ...patch.metadata }
      : existing.metadata;
    const nextMetadata =
      status !== 'active' &&
      baseMetadata.pendingDispatch !== undefined &&
      baseMetadata.pendingDispatch !== null
        ? { ...baseMetadata, pendingDispatch: null }
        : baseMetadata;

    const whereClauses = ['id = ?'];
    const whereParams: Array<string | number> = [id];
    if (patch.expectedStatus !== undefined) {
      whereClauses.push('status = ?');
      whereParams.push(patch.expectedStatus);
    }
    if (patch.expectedPlanId !== undefined) {
      if (patch.expectedPlanId === null) {
        whereClauses.push('plan_id IS NULL');
      } else {
        whereClauses.push('plan_id = ?');
        whereParams.push(patch.expectedPlanId);
      }
    }
    if (patch.expectedOccurrenceSeq !== undefined) {
      if (patch.expectedOccurrenceSeq === null) {
        whereClauses.push('occurrence_seq IS NULL');
      } else {
        whereClauses.push('occurrence_seq = ?');
        whereParams.push(patch.expectedOccurrenceSeq);
      }
    }
    if (patch.expectedPlanRevision !== undefined) {
      if (patch.expectedPlanRevision === null) {
        whereClauses.push('plan_revision IS NULL');
      } else {
        whereClauses.push('plan_revision = ?');
        whereParams.push(patch.expectedPlanRevision);
      }
    }

    const res = this.db
      .prepare(
        `UPDATE memos
         SET status = ?,
             result_summary = ?,
             last_checked_at = ?,
             next_check_at = ?,
             delivery_status = ?,
             wechat_job_id = ?,
             reason_code = ?,
             metadata_json = ?,
             updated_at = ?
         WHERE ${whereClauses.join(' AND ')}`,
      )
      .run(
        status,
        patch.resultSummary !== undefined ? patch.resultSummary : existing.resultSummary,
        lastCheckedAt,
        nextCheckAt,
        patch.deliveryStatus !== undefined ? patch.deliveryStatus : (existing.deliveryStatus ?? null),
        patch.wechatJobId !== undefined ? patch.wechatJobId : (existing.wechatJobId ?? null),
        patch.reasonCode !== undefined ? patch.reasonCode : (existing.reasonCode ?? null),
        JSON.stringify(nextMetadata),
        nowIso,
        ...whereParams,
      );

    if (Number(res.changes) === 0) {
      return null;
    }

    return this.getMemo(id);
  }

  updateMemoSchedule(
    id: string,
    patch: {
      lastCheckedAt?: string | null;
      nextCheckAt?: string | null;
      randomFireAt?: string | null;
      targetAt?: string | null;
      windowStart?: string | null;
      windowEnd?: string | null;
      expiresAt?: string | null;
      planRevision?: number | null;
      deliveryStatus?: MemoDeliveryStatus | null;
      wechatJobId?: number | null;
      reasonCode?: string | null;
      resultSummary?: string | null;
      knownFacts?: string[];
      metadata?: Record<string, unknown>;
      onlyIfActive?: boolean;
      expectedPlanId?: string | null;
      expectedOccurrenceSeq?: number | null;
      expectedPlanRevision?: number | null;
      expectedWechatJobId?: number | null;
      now?: Date;
    },
  ): MemoRecord | null {
    const existing = this.getMemo(id);
    if (!existing) return null;
    if (patch.onlyIfActive && existing.status !== 'active') {
      return null;
    }
    if (patch.expectedPlanId !== undefined && (existing.planId ?? null) !== patch.expectedPlanId) {
      return null;
    }
    if (
      patch.expectedOccurrenceSeq !== undefined &&
      (existing.occurrenceSeq ?? null) !== patch.expectedOccurrenceSeq
    ) {
      return null;
    }
    if (
      patch.expectedPlanRevision !== undefined &&
      (existing.planRevision ?? null) !== patch.expectedPlanRevision
    ) {
      return null;
    }
    if (
      patch.expectedWechatJobId !== undefined &&
      patch.expectedWechatJobId !== null &&
      existing.wechatJobId !== null &&
      existing.wechatJobId !== undefined &&
      existing.wechatJobId !== patch.expectedWechatJobId
    ) {
      return null;
    }

    const nowIso = (patch.now ?? new Date()).toISOString();
    const lastCheckedAt =
      patch.lastCheckedAt !== undefined
        ? normalizeOptionalUtcIso(patch.lastCheckedAt, 'lastCheckedAt')
        : existing.lastCheckedAt;
    const nextCheckAt =
      patch.nextCheckAt !== undefined
        ? normalizeOptionalUtcIso(patch.nextCheckAt, 'nextCheckAt')
        : existing.nextCheckAt;
    const randomFireAt =
      patch.randomFireAt !== undefined
        ? normalizeOptionalUtcIso(patch.randomFireAt, 'randomFireAt')
        : existing.randomFireAt;
    const targetAt =
      patch.targetAt !== undefined
        ? normalizeOptionalUtcIso(patch.targetAt, 'targetAt')
        : (existing.targetAt ?? null);
    const windowStart =
      patch.windowStart !== undefined
        ? normalizeOptionalUtcIso(patch.windowStart, 'windowStart')
        : existing.windowStart;
    const windowEnd =
      patch.windowEnd !== undefined
        ? normalizeOptionalUtcIso(patch.windowEnd, 'windowEnd')
        : existing.windowEnd;
    const expiresAt =
      patch.expiresAt !== undefined
        ? normalizeOptionalUtcIso(patch.expiresAt, 'expiresAt')
        : existing.expiresAt;
    const nextMetadata = patch.metadata
      ? { ...existing.metadata, ...patch.metadata }
      : existing.metadata;

    const whereClauses = ['id = ?'];
    const whereParams: Array<string | number> = [id];
    if (patch.onlyIfActive) {
      whereClauses.push("status = 'active'");
    }
    if (patch.expectedPlanId !== undefined) {
      if (patch.expectedPlanId === null) {
        whereClauses.push('plan_id IS NULL');
      } else {
        whereClauses.push('plan_id = ?');
        whereParams.push(patch.expectedPlanId);
      }
    }
    if (patch.expectedOccurrenceSeq !== undefined) {
      if (patch.expectedOccurrenceSeq === null) {
        whereClauses.push('occurrence_seq IS NULL');
      } else {
        whereClauses.push('occurrence_seq = ?');
        whereParams.push(patch.expectedOccurrenceSeq);
      }
    }
    if (patch.expectedPlanRevision !== undefined) {
      if (patch.expectedPlanRevision === null) {
        whereClauses.push('plan_revision IS NULL');
      } else {
        whereClauses.push('plan_revision = ?');
        whereParams.push(patch.expectedPlanRevision);
      }
    }
    if (patch.expectedWechatJobId !== undefined && patch.expectedWechatJobId !== null) {
      whereClauses.push('(wechat_job_id IS NULL OR wechat_job_id = ?)');
      whereParams.push(patch.expectedWechatJobId);
    }

    const res = this.db
      .prepare(
        `UPDATE memos
         SET last_checked_at = ?,
             next_check_at = ?,
             random_fire_at = ?,
             target_at = ?,
             window_start = ?,
             window_end = ?,
             expires_at = ?,
             plan_revision = ?,
             delivery_status = ?,
             wechat_job_id = ?,
             reason_code = ?,
             result_summary = ?,
             known_facts_json = ?,
             metadata_json = ?,
             updated_at = ?
         WHERE ${whereClauses.join(' AND ')}`,
      )
      .run(
        lastCheckedAt,
        nextCheckAt,
        randomFireAt,
        targetAt,
        windowStart,
        windowEnd,
        expiresAt,
        patch.planRevision !== undefined ? patch.planRevision : (existing.planRevision ?? null),
        patch.deliveryStatus !== undefined ? patch.deliveryStatus : (existing.deliveryStatus ?? null),
        patch.wechatJobId !== undefined ? patch.wechatJobId : (existing.wechatJobId ?? null),
        patch.reasonCode !== undefined ? patch.reasonCode : (existing.reasonCode ?? null),
        patch.resultSummary !== undefined ? patch.resultSummary : existing.resultSummary,
        JSON.stringify(
          patch.knownFacts !== undefined
            ? normalizeStringList(patch.knownFacts)
            : existing.knownFacts,
        ),
        JSON.stringify(nextMetadata),
        nowIso,
        ...whereParams,
      );

    if (Number(res.changes) === 0) {
      return null;
    }

    return this.getMemo(id);
  }

  cancelMemo(
    id: string,
    reason = 'cancelled',
    nowOrOptions?: Date | CancelMemoOptions,
  ): MemoRecord | null {
    const memoId = String(id || '').trim();
    if (!memoId) return null;

    const opts: CancelMemoOptions =
      nowOrOptions instanceof Date
        ? { now: nowOrOptions, allowCrossRoom: true }
        : nowOrOptions === undefined
          ? { allowCrossRoom: true }
          : nowOrOptions;

    const allowCrossRoom = opts.allowCrossRoom === true;
    const requiredRoomKey =
      typeof opts.roomKey === 'string' && opts.roomKey.trim()
        ? canonicalizeWechatRoomKey(opts.roomKey)
        : null;
    const requiredSessionId =
      typeof opts.targetSessionId === 'string' && opts.targetSessionId.trim()
        ? opts.targetSessionId.trim()
        : null;

    if (!allowCrossRoom && !requiredRoomKey && !requiredSessionId) {
      return null;
    }

    const nowIso = (opts.now ?? new Date()).toISOString();

    return this.runInTransaction(() => {
      let existingRow: RawMemoRow | undefined;
      if (allowCrossRoom) {
        if (requiredRoomKey) {
          existingRow = this.db
            .prepare("SELECT * FROM memos WHERE id = ? AND room_key = ? AND status = 'active'")
            .get(memoId, requiredRoomKey) as RawMemoRow | undefined;
        } else {
          existingRow = this.db
            .prepare("SELECT * FROM memos WHERE id = ? AND status = 'active'")
            .get(memoId) as RawMemoRow | undefined;
        }
      } else if (requiredRoomKey && requiredSessionId) {
        existingRow = this.db
          .prepare(
            "SELECT * FROM memos WHERE id = ? AND room_key = ? AND (room_key = ? OR target_session_id = ?) AND status = 'active'",
          )
          .get(memoId, requiredRoomKey, `session:${requiredSessionId}`, requiredSessionId) as
          | RawMemoRow
          | undefined;
      } else if (requiredRoomKey) {
        existingRow = this.db
          .prepare("SELECT * FROM memos WHERE id = ? AND room_key = ? AND status = 'active'")
          .get(memoId, requiredRoomKey) as RawMemoRow | undefined;
      } else if (requiredSessionId) {
        existingRow = this.db
          .prepare(
            "SELECT * FROM memos WHERE id = ? AND (room_key = ? OR target_session_id = ?) AND status = 'active'",
          )
          .get(memoId, `session:${requiredSessionId}`, requiredSessionId) as
          | RawMemoRow
          | undefined;
      }

      if (!existingRow) {
        return null;
      }

      const existingMeta = safeParseRecord(existingRow.metadata_json);
      const nextMetadataJson =
        existingMeta.pendingDispatch !== undefined && existingMeta.pendingDispatch !== null
          ? JSON.stringify({ ...existingMeta, pendingDispatch: null })
          : existingRow.metadata_json;

      const res = this.db
        .prepare(
          `UPDATE memos
           SET status = 'torn',
               result_summary = ?,
               reason_code = ?,
               next_check_at = NULL,
               metadata_json = ?,
               updated_at = ?
           WHERE id = ? AND room_key = ? AND status = 'active'`,
        )
        .run(reason, reason, nextMetadataJson, nowIso, existingRow.id, existingRow.room_key);

      if (Number(res.changes) === 0) {
        return null;
      }

      const updated = this.db
        .prepare('SELECT * FROM memos WHERE id = ? AND room_key = ?')
        .get(existingRow.id, existingRow.room_key) as RawMemoRow | undefined;
      return updated ? mapMemoRow(updated) : null;
    });
  }

  private insertOccurrenceRow(
    plan: MemoPlanRecord,
    occ: ComputedOccurrence,
    now: Date,
  ): MemoRecord {
    const idempotencyKey = planOccurrenceIdempotencyKey(plan.id, occ.occurrenceSeq);
    const { memo } = this.createMemoWithIdempotency(
      {
        kind: 'time_nudge',
        intent: plan.intent,
        timeMode: occ.timeMode,
        targetAt: occ.targetAt,
        planId: plan.id,
        occurrenceSeq: occ.occurrenceSeq,
        planRevision: plan.revision,
        idempotencyKey,
        roomKey: plan.roomKey,
        targetSessionId: plan.targetSessionId,
        targetChatId: plan.targetChatId,
        source: plan.source,
        title: plan.title,
        basis: plan.basis,
        windowStart: occ.windowStart,
        windowEnd: occ.windowEnd,
        randomFireAt: occ.randomFireAt,
        expiresAt: occ.expiresAt,
        nextCheckAt: occ.nextCheckAt,
        notifyWechatChatId: plan.notifyWechatChatId,
        metadata: {
          ...plan.metadata,
          intent: plan.intent,
          planScheduleKind: plan.scheduleKind,
          occurrenceLocalDate: occ.localDate,
        },
      },
      { now, allowReservedIdempotencyKey: true },
    );
    if (memo.planId !== plan.id || memo.occurrenceSeq !== occ.occurrenceSeq) {
      throw new Error(
        `Plan occurrence identity conflict for plan ${plan.id} seq ${occ.occurrenceSeq}`,
      );
    }
    return memo;
  }

  createPlanWithOccurrence(
    input: CreateMemoPlanInput,
    options: {
      now?: Date;
      rng?: () => number;
      tickIntervalMs?: number;
    } = {},
  ): { plan: MemoPlanRecord; occurrence: MemoRecord | null; deduplicated: boolean } {
    if (!VALID_PLAN_KINDS.has(input.scheduleKind)) {
      throw new TypeError(`Invalid plan scheduleKind: ${String(input.scheduleKind)}`);
    }
    const roomKey = canonicalizeWechatRoomKey(String(input.roomKey || ''));
    if (!roomKey) {
      throw new TypeError('Plan requires a non-empty roomKey');
    }
    const basis = String(input.basis || '').trim();
    if (!basis) {
      throw new TypeError('Plan requires a non-empty basis');
    }
    const timezone = assertValidTimeZone(input.timezone || DEFAULT_TIMEZONE);
    const timeMode: MemoTimeMode =
      input.scheduleKind === 'interval'
        ? 'exact'
        : input.timeMode === 'exact'
          ? 'exact'
          : input.timeMode === 'window'
            ? 'window'
            : input.rule.targetLocal || input.rule.time
              ? 'exact'
              : 'window';
    const normalizedRule = normalizePlanRule(input.scheduleKind, timeMode, input.rule, timezone);
    const intent: MemoIntent = input.intent === 'ambient' ? 'ambient' : 'explicit';
    const idempotencyKey =
      typeof input.idempotencyKey === 'string' && input.idempotencyKey.trim()
        ? assertAllowedCreationIdempotencyKey(input.idempotencyKey)
        : null;
    const now = options.now ?? new Date();
    const nowIso = now.toISOString();
    const id = input.id?.trim() || `plan_${randomUUID()}`;
    const metadata: Record<string, unknown> = { ...(input.metadata ?? {}) };
    delete metadata.releasedWechatJobIds;
    delete metadata.pendingDispatch;
    for (const metaField of ['idempotencyKey', 'idempotency_key'] as const) {
      const rawMeta = metadata[metaField];
      if (typeof rawMeta === 'string' && hasReservedIdempotencyPrefix(rawMeta)) {
        delete metadata[metaField];
      }
    }
    if (idempotencyKey) {
      metadata.idempotencyKey = idempotencyKey;
    }
    metadata.completedOccurrences = 0;

    const draftPlan: Pick<
      MemoPlanRecord,
      'scheduleKind' | 'timeMode' | 'timezone' | 'rule' | 'override' | 'unansweredStreak' | 'intent'
    > & { metadata?: Record<string, unknown> } = {
      scheduleKind: input.scheduleKind,
      timeMode,
      timezone,
      rule: normalizedRule,
      override: input.override ?? null,
      unansweredStreak: 0,
      intent,
      metadata,
    };

    const firstOcc = computeNextOccurrence(draftPlan, now, 1, {
      rng: options.rng,
      tickIntervalMs: options.tickIntervalMs,
      isInitial: true,
      completedOccurrences: 0,
    });

    return this.runInTransaction(() => {
      if (idempotencyKey && this.hasTable('memo_plan_idempotency')) {
        const existingKey = this.db
          .prepare(
            'SELECT room_key, plan_id FROM memo_plan_idempotency WHERE idempotency_key = ?',
          )
          .get(idempotencyKey) as { room_key: string; plan_id: string } | undefined;
        if (existingKey) {
          if (existingKey.room_key !== roomKey) {
            throw new MemoIdempotencyConflictError(
              idempotencyKey,
              roomKey,
              existingKey.room_key,
            );
          }
          const existingPlan = this.getPlan(existingKey.plan_id);
          if (
            existingPlan &&
            (existingPlan.status === 'active' || existingPlan.status === 'paused')
          ) {
            return {
              plan: existingPlan,
              occurrence: this.getActiveOccurrenceForPlan(existingPlan.id),
              deduplicated: true,
            };
          }
          this.db
            .prepare('DELETE FROM memo_plan_idempotency WHERE idempotency_key = ?')
            .run(idempotencyKey);
        }
      }

      const initialStatus: MemoPlanStatus = firstOcc ? 'active' : 'ended';
      const initialSeq = firstOcc ? firstOcc.occurrenceSeq : 0;
      const nextDueAt = firstOcc ? firstOcc.nextCheckAt : null;

      this.db
        .prepare(
          `INSERT INTO memo_plans (
             id, room_key, target_session_id, target_chat_id, account_id, source,
             title, basis, intent, schedule_kind, time_mode, timezone,
             rule_json, override_json, status, paused_until, occurrence_seq,
             next_due_at, last_triggered_at, last_completed_at, unanswered_streak,
             revision, notify_wechat_chat_id, metadata_json, created_at, updated_at
           ) VALUES (
             ?, ?, ?, ?, ?, ?,
             ?, ?, ?, ?, ?, ?,
             ?, ?, ?, ?, ?,
             ?, ?, ?, ?,
             ?, ?, ?, ?, ?
           )`,
        )
        .run(
          id,
          roomKey,
          input.targetSessionId ?? null,
          input.targetChatId ?? null,
          input.accountId ?? null,
          input.source?.trim() || 'manual',
          String(input.title ?? '').trim(),
          basis,
          intent,
          input.scheduleKind,
          timeMode,
          timezone,
          JSON.stringify(normalizedRule),
          input.override ? JSON.stringify(input.override) : null,
          initialStatus,
          null,
          initialSeq,
          nextDueAt,
          null,
          null,
          0,
          1,
          input.notifyWechatChatId ?? null,
          JSON.stringify(metadata),
          nowIso,
          nowIso,
        );

      if (idempotencyKey && this.hasTable('memo_plan_idempotency')) {
        this.db
          .prepare(
            `INSERT INTO memo_plan_idempotency (idempotency_key, room_key, plan_id, created_at)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(idempotency_key) DO UPDATE SET
               room_key = excluded.room_key,
               plan_id = excluded.plan_id,
               created_at = excluded.created_at`,
          )
          .run(idempotencyKey, roomKey, id, nowIso);
      }

      const plan = this.getPlan(id);
      if (!plan) {
        throw new Error(`Failed to persist memo plan ${id}`);
      }

      const occurrence = firstOcc ? this.insertOccurrenceRow(plan, firstOcc, now) : null;
      return { plan, occurrence, deduplicated: false };
    });
  }

  getPlan(planId: string): MemoPlanRecord | null {
    if (!this.hasTable('memo_plans')) return null;
    const row = this.db.prepare('SELECT * FROM memo_plans WHERE id = ?').get(planId) as
      | RawMemoPlanRow
      | undefined;
    return row ? mapMemoPlanRow(row) : null;
  }

  listPlans(filter: ListPlansFilter = {}): MemoPlanRecord[] {
    if (!this.hasTable('memo_plans')) return [];
    const clauses: string[] = [];
    const params: Array<string | number> = [];

    if (filter.roomKey) {
      clauses.push('room_key = ?');
      params.push(canonicalizeWechatRoomKey(filter.roomKey));
    }
    if (filter.sessionId) {
      clauses.push('target_session_id = ?');
      params.push(filter.sessionId);
    }
    if (filter.status) {
      const statuses = (Array.isArray(filter.status) ? filter.status : [filter.status]).filter(
        (s): s is MemoPlanStatus => VALID_PLAN_STATUSES.has(s as MemoPlanStatus),
      );
      if (statuses.length > 0) {
        clauses.push(`status IN (${statuses.map(() => '?').join(', ')})`);
        params.push(...statuses);
      }
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.max(1, Math.min(500, Number(filter.limit) || 100));
    params.push(limit);

    const rows = this.db
      .prepare(`SELECT * FROM memo_plans ${where} ORDER BY created_at DESC LIMIT ?`)
      .all(...params) as unknown as RawMemoPlanRow[];
    return rows.map(mapMemoPlanRow);
  }

  listPausedPlansReadyToResume(now: Date): MemoPlanRecord[] {
    if (!this.hasTable('memo_plans')) return [];
    const rows = this.db
      .prepare(
        `SELECT * FROM memo_plans
         WHERE status = 'paused'
           AND paused_until IS NOT NULL
           AND paused_until <= ?
         ORDER BY paused_until ASC`,
      )
      .all(now.toISOString()) as unknown as RawMemoPlanRow[];
    return rows.map(mapMemoPlanRow);
  }

  getActiveOccurrenceForPlan(planId: string): MemoRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM memos
         WHERE plan_id = ? AND status = 'active'
         ORDER BY occurrence_seq DESC, created_at DESC
         LIMIT 1`,
      )
      .get(planId) as RawMemoRow | undefined;
    return row ? mapMemoRow(row) : null;
  }

  updatePlanUnansweredStreak(planId: string, streak: number, now: Date = new Date()): void {
    if (!this.hasTable('memo_plans')) return;
    this.db
      .prepare('UPDATE memo_plans SET unanswered_streak = ?, updated_at = ? WHERE id = ?')
      .run(Math.max(0, Math.trunc(streak)), now.toISOString(), planId);
  }

  recordFact(input: {
    planId: string;
    roomKey: string;
    factDate: string;
    factKind: MemoFactKind;
    note?: string | null;
    sourceMessageId?: string | null;
    expiresAt?: string | null;
    now?: Date;
  }): MemoFactRecord {
    if (!VALID_FACT_KINDS.has(input.factKind)) {
      throw new TypeError(`Invalid memo factKind: ${String(input.factKind)}`);
    }
    const roomKey = canonicalizeWechatRoomKey(input.roomKey);
    const nowIso = (input.now ?? new Date()).toISOString();
    const id = `fact_${randomUUID()}`;
    const expiresAt = normalizeOptionalUtcIso(input.expiresAt, 'fact.expiresAt');

    this.db
      .prepare(
        `INSERT INTO memo_facts (
           id, plan_id, room_key, fact_date, fact_kind, note, source_message_id, expires_at, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(plan_id, fact_date, fact_kind) DO UPDATE SET
           note = COALESCE(excluded.note, memo_facts.note),
           source_message_id = COALESCE(excluded.source_message_id, memo_facts.source_message_id),
           expires_at = COALESCE(excluded.expires_at, memo_facts.expires_at),
           created_at = excluded.created_at`,
      )
      .run(
        id,
        input.planId,
        roomKey,
        input.factDate,
        input.factKind,
        input.note ?? null,
        input.sourceMessageId ?? null,
        expiresAt,
        nowIso,
      );

    const row = this.db
      .prepare(
        'SELECT * FROM memo_facts WHERE plan_id = ? AND fact_date = ? AND fact_kind = ?',
      )
      .get(input.planId, input.factDate, input.factKind) as RawMemoFactRow | undefined;
    if (!row) {
      throw new Error(`Failed to persist memo fact for plan ${input.planId}`);
    }
    return mapMemoFactRow(row);
  }

  hasFact(
    planId: string,
    factDate: string,
    kinds: MemoFactKind[] = ['done', 'skip'],
    now: Date = new Date(),
  ): MemoFactRecord | null {
    if (!this.hasTable('memo_facts') || kinds.length === 0) return null;
    const placeholders = kinds.map(() => '?').join(', ');
    const nowIso = now.toISOString();
    const row = this.db
      .prepare(
        `SELECT * FROM memo_facts
         WHERE plan_id = ?
           AND fact_date = ?
           AND fact_kind IN (${placeholders})
           AND (expires_at IS NULL OR expires_at > ?)
         ORDER BY created_at DESC
         LIMIT 1`,
      )
      .get(planId, factDate, ...kinds, nowIso) as RawMemoFactRow | undefined;
    return row ? mapMemoFactRow(row) : null;
  }

  listFacts(filter: { planId?: string; roomKey?: string; factDate?: string; limit?: number } = {}): MemoFactRecord[] {
    if (!this.hasTable('memo_facts')) return [];
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filter.planId) {
      clauses.push('plan_id = ?');
      params.push(filter.planId);
    }
    if (filter.roomKey) {
      clauses.push('room_key = ?');
      params.push(canonicalizeWechatRoomKey(filter.roomKey));
    }
    if (filter.factDate) {
      clauses.push('fact_date = ?');
      params.push(filter.factDate);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.max(1, Math.min(200, Number(filter.limit) || 50));
    params.push(limit);
    const rows = this.db
      .prepare(`SELECT * FROM memo_facts ${where} ORDER BY created_at DESC LIMIT ?`)
      .all(...params) as unknown as RawMemoFactRow[];
    return rows.map(mapMemoFactRow);
  }

  private tearActivePlanOccurrences(planId: string, reason: string, nowIso: string): MemoRecord | null {
    const active = this.getActiveOccurrenceForPlan(planId);
    const activeRows = this.db
      .prepare("SELECT id, metadata_json FROM memos WHERE plan_id = ? AND status = 'active'")
      .all(planId) as unknown as Array<{ id: string; metadata_json: string }>;
    this.db
      .prepare(
        `UPDATE memos
         SET status = 'torn',
             delivery_status = CASE
               WHEN delivery_status IN ('queued', 'awaiting_confirmation')
                 OR wechat_job_id IS NOT NULL
                 OR COALESCE(attempt_count, 0) > 0
               THEN 'cancelled'
               ELSE COALESCE(delivery_status, 'skipped')
             END,
             reason_code = ?,
             result_summary = ?,
             next_check_at = NULL,
             updated_at = ?
         WHERE plan_id = ? AND status = 'active'`,
      )
      .run(reason, reason, nowIso, planId);
    for (const row of activeRows) {
      const parsed = safeParseRecord(row.metadata_json);
      if (parsed.pendingDispatch !== undefined && parsed.pendingDispatch !== null) {
        this.db
          .prepare('UPDATE memos SET metadata_json = ? WHERE id = ?')
          .run(JSON.stringify({ ...parsed, pendingDispatch: null }), row.id);
      }
    }
    return active ? this.getMemo(active.id) : null;
  }

  private supersedeActiveOccurrence(
    memoId: string,
    reason: string,
    nowIso: string,
  ): MemoRecord | null {
    const existing = this.getMemo(memoId);
    const hasPending =
      existing !== null &&
      existing.metadata.pendingDispatch !== undefined &&
      existing.metadata.pendingDispatch !== null;
    if (hasPending && existing) {
      this.db
        .prepare(
          `UPDATE memos
           SET status = 'torn',
               delivery_status = 'cancelled',
               reason_code = ?,
               result_summary = ?,
               next_check_at = NULL,
               metadata_json = ?,
               updated_at = ?
           WHERE id = ? AND status = 'active'`,
        )
        .run(
          reason,
          reason,
          JSON.stringify({ ...existing.metadata, pendingDispatch: null }),
          nowIso,
          memoId,
        );
    } else {
      this.db
        .prepare(
          `UPDATE memos
           SET status = 'torn',
               delivery_status = 'cancelled',
               reason_code = ?,
               result_summary = ?,
               next_check_at = NULL,
               updated_at = ?
           WHERE id = ? AND status = 'active'`,
        )
        .run(reason, reason, nowIso, memoId);
    }
    return this.getMemo(memoId);
  }

  private matchesExpectedOccurrenceIdentity(
    memo: MemoRecord,
    opts: Pick<
      SettleOccurrenceOptions,
      | 'memoId'
      | 'expectedPlanId'
      | 'expectedOccurrenceSeq'
      | 'expectedPlanRevision'
      | 'expectedWechatJobId'
      | 'expectedRoomKey'
      | 'expectedDeliveryKey'
      | 'strictIdentity'
    >,
  ): boolean {
    const hasPlan = memo.planId !== null && memo.planId !== undefined;
    if (opts.strictIdentity) {
      if (hasPlan) {
        if (opts.expectedPlanId !== memo.planId) return false;
        if (opts.expectedOccurrenceSeq !== memo.occurrenceSeq) return false;
        if (opts.expectedPlanRevision !== memo.planRevision) return false;
      } else {
        if (opts.expectedPlanId !== undefined && opts.expectedPlanId !== null) return false;
        if (opts.expectedOccurrenceSeq !== undefined && opts.expectedOccurrenceSeq !== null) return false;
        if (opts.expectedPlanRevision !== undefined && opts.expectedPlanRevision !== null) return false;
      }
      if (memo.wechatJobId !== null && memo.wechatJobId !== undefined) {
        if (opts.expectedWechatJobId !== memo.wechatJobId) return false;
      } else if (
        opts.expectedWechatJobId !== undefined &&
        opts.expectedWechatJobId !== null &&
        !isReleasedWechatJobId(memo, opts.expectedWechatJobId) &&
        !matchesPendingDispatchToken(memo, {
          deliveryKey: opts.expectedDeliveryKey,
          memoId: opts.memoId,
          planId: opts.expectedPlanId,
          occurrenceSeq: opts.expectedOccurrenceSeq,
          planRevision: opts.expectedPlanRevision,
          roomKey: opts.expectedRoomKey,
        })
      ) {
        return false;
      }
    } else {
      if (opts.expectedPlanId !== undefined && (memo.planId ?? null) !== opts.expectedPlanId) {
        return false;
      }
      if (
        opts.expectedOccurrenceSeq !== undefined &&
        (memo.occurrenceSeq ?? null) !== opts.expectedOccurrenceSeq
      ) {
        return false;
      }
      if (
        opts.expectedPlanRevision !== undefined &&
        (memo.planRevision ?? null) !== opts.expectedPlanRevision
      ) {
        return false;
      }
      if (
        opts.expectedWechatJobId !== undefined &&
        opts.expectedWechatJobId !== null &&
        memo.wechatJobId !== null &&
        memo.wechatJobId !== undefined
      ) {
        if (memo.wechatJobId !== opts.expectedWechatJobId) return false;
      }
    }
    if (opts.expectedRoomKey !== undefined && opts.expectedRoomKey !== null) {
      const normalizedRoom = opts.expectedRoomKey.trim();
      if (
        !normalizedRoom ||
        canonicalizeWechatRoomKey(normalizedRoom) !==
          canonicalizeWechatRoomKey(memo.roomKey)
      ) {
        return false;
      }
    }
    if (opts.expectedDeliveryKey !== undefined && opts.expectedDeliveryKey !== null) {
      const normalizedKey = opts.expectedDeliveryKey.trim();
      const expectedKey =
        memo.planId && typeof memo.occurrenceSeq === 'number'
          ? planOccurrenceDeliveryKey(memo.planId, memo.occurrenceSeq, memo.planRevision ?? 1)
          : `memo-nudge:${memo.id}`;
      if (!normalizedKey || normalizedKey !== expectedKey) {
        return false;
      }
    }
    return true;
  }

  private getCompletedOccurrences(plan: MemoPlanRecord): number {
    const raw = plan.metadata?.completedOccurrences;
    if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) {
      return Math.trunc(raw);
    }
    return 0;
  }

  private getBlockedLocalDates(plan: MemoPlanRecord, now: Date): Set<string> {
    if (!this.hasTable('memo_facts')) {
      return new Set<string>();
    }
    const kinds: MemoFactKind[] =
      (plan.scheduleKind === 'daily' || plan.scheduleKind === 'weekly') &&
      plan.rule.skipIfDone !== false
        ? ['skip', 'done']
        : ['skip'];
    const placeholders = kinds.map(() => '?').join(', ');
    const rows = this.db
      .prepare(
        `SELECT DISTINCT fact_date
         FROM memo_facts
         WHERE plan_id = ?
           AND fact_kind IN (${placeholders})
           AND (expires_at IS NULL OR expires_at > ?)`,
      )
      .all(plan.id, ...kinds, now.toISOString()) as unknown as Array<{ fact_date: string }>;
    return new Set(rows.map((r) => r.fact_date));
  }

  private hasBudgetEntryForMemo(roomKey: string, channel: string, memoId: string): boolean {
    if (!this.hasTable('proactive_budget')) return false;
    const normalizedRoomKey = canonicalizeWechatRoomKey(roomKey);
    const row = this.db
      .prepare(
        'SELECT 1 AS found FROM proactive_budget WHERE room_key = ? AND channel = ? AND memo_id = ? LIMIT 1',
      )
      .get(normalizedRoomKey, channel, memoId) as { found: number } | undefined;
    return Boolean(row?.found);
  }

  private assertPlanRoomScope(
    plan: MemoPlanRecord | null,
    opts: { roomKey?: string | null; allowCrossRoom?: boolean } = {},
  ): MemoPlanRecord | null {
    if (!plan) return null;
    const allowCrossRoom = opts.allowCrossRoom === true;
    const reqRoom =
      typeof opts.roomKey === 'string' && opts.roomKey.trim()
        ? canonicalizeWechatRoomKey(opts.roomKey)
        : null;
    if (allowCrossRoom) {
      if (reqRoom && plan.roomKey !== reqRoom) return null;
      return plan;
    }
    if (!reqRoom || plan.roomKey !== reqRoom) return null;
    return plan;
  }

  settleOccurrenceAndAdvancePlan(opts: SettleOccurrenceOptions): SettleOccurrenceResult {
    const nowIso = opts.current.toISOString();

    return this.runInTransaction(() => {
      const currentMemo = this.getMemo(opts.memoId);
      if (!currentMemo) {
        return { settled: false, memo: null, plan: null, nextOccurrence: null };
      }

      if (
        opts.allowUncertainToSent &&
        currentMemo.status === 'fired' &&
        currentMemo.deliveryStatus === 'uncertain'
      ) {
        if (!this.matchesExpectedOccurrenceIdentity(currentMemo, opts)) {
          return { settled: false, memo: currentMemo, plan: null, nextOccurrence: null };
        }
        const alreadyReconciled = currentMemo.metadata?.uncertainReconciledSent === true;
        const budgetChannel = opts.channel ?? 'wechat';
        if (
          opts.recordBudget &&
          opts.ambient &&
          !alreadyReconciled &&
          !this.hasBudgetEntryForMemo(currentMemo.roomKey, budgetChannel, currentMemo.id)
        ) {
          this.recordProactiveSend({
            roomKey: currentMemo.roomKey,
            channel: budgetChannel,
            memoId: currentMemo.id,
            summary: opts.budgetSummary ?? currentMemo.title ?? currentMemo.basis,
            sentAt: nowIso,
          });
        }
        if (opts.candidate) {
          this.recordSeenUrl(currentMemo.id, {
            url: opts.candidate.url,
            title: opts.candidate.title,
            publishedAt: opts.candidate.publishedAt,
            verdict: 'accepted',
            seenAt: nowIso,
          });
        }
        const reconciledMemo = this.updateMemoStatus(currentMemo.id, opts.status, {
          deliveryStatus: 'sent',
          wechatJobId: opts.wechatJobId ?? currentMemo.wechatJobId ?? null,
          reasonCode: opts.reasonCode ?? 'sent',
          resultSummary: opts.resultSummary ?? currentMemo.resultSummary,
          lastCheckedAt: nowIso,
          nextCheckAt: null,
          metadata: {
            ...(opts.metadataPatch ?? {}),
            uncertainReconciledSent: true,
          },
          expectedStatus: 'fired',
          expectedPlanId: currentMemo.planId ?? null,
          expectedOccurrenceSeq: currentMemo.occurrenceSeq ?? null,
          expectedPlanRevision: currentMemo.planRevision ?? null,
          now: opts.current,
        });
        if (!reconciledMemo) {
          return { settled: false, memo: currentMemo, plan: null, nextOccurrence: null };
        }
        return {
          settled: true,
          memo: reconciledMemo,
          plan: currentMemo.planId ? this.getPlan(currentMemo.planId) : null,
          nextOccurrence: null,
        };
      }

      if (currentMemo.status !== 'active') {
        return { settled: false, memo: currentMemo, plan: null, nextOccurrence: null };
      }

      if (!this.matchesExpectedOccurrenceIdentity(currentMemo, opts)) {
        return { settled: false, memo: currentMemo, plan: null, nextOccurrence: null };
      }

      const settledMemo = this.updateMemoStatus(currentMemo.id, opts.status, {
        deliveryStatus: opts.deliveryStatus,
        wechatJobId: opts.wechatJobId,
        reasonCode: opts.reasonCode,
        resultSummary: opts.resultSummary,
        lastCheckedAt: nowIso,
        nextCheckAt: null,
        metadata: opts.metadataPatch,
        expectedStatus: 'active',
        expectedPlanId: currentMemo.planId ?? null,
        expectedOccurrenceSeq: currentMemo.occurrenceSeq ?? null,
        expectedPlanRevision: currentMemo.planRevision ?? null,
        now: opts.current,
      });
      if (!settledMemo) {
        return { settled: false, memo: this.getMemo(currentMemo.id), plan: null, nextOccurrence: null };
      }

      const budgetChannel = opts.channel ?? 'wechat';
      if (
        opts.recordBudget &&
        opts.ambient &&
        !this.hasBudgetEntryForMemo(currentMemo.roomKey, budgetChannel, currentMemo.id)
      ) {
        this.recordProactiveSend({
          roomKey: currentMemo.roomKey,
          channel: budgetChannel,
          memoId: currentMemo.id,
          summary: opts.budgetSummary ?? currentMemo.title ?? currentMemo.basis,
          sentAt: nowIso,
        });
      }

      if (opts.candidate) {
        this.recordSeenUrl(currentMemo.id, {
          url: opts.candidate.url,
          title: opts.candidate.title,
          publishedAt: opts.candidate.publishedAt,
          verdict: 'accepted',
          seenAt: nowIso,
        });
      }

      let updatedPlan: MemoPlanRecord | null = null;
      let nextOccurrence: MemoRecord | null = null;

      if (opts.advancePlan !== false && currentMemo.planId) {
        const plan = this.getPlan(currentMemo.planId);
        if (plan && plan.status === 'active') {
          const activeOverride = getActiveOverride(plan.override, opts.current);
          const nextStreak =
            opts.unansweredStreak !== undefined
              ? Math.max(0, Math.trunc(opts.unansweredStreak))
              : opts.markCompleted
                ? 0
                : plan.unansweredStreak;
          const nextLastTriggeredAt = opts.markTriggered ? nowIso : plan.lastTriggeredAt;
          const nextLastCompletedAt = opts.markCompleted ? nowIso : plan.lastCompletedAt;
          const countsTowardLimit =
            opts.countTowardMaxOccurrences ??
            (opts.status === 'fired' || opts.status === 'completed' || opts.status === 'expired');
          const nextCompletedOccurrences =
            this.getCompletedOccurrences(plan) + (countsTowardLimit ? 1 : 0);
          const nextPlanMetadata: Record<string, unknown> = {
            ...plan.metadata,
            ...(opts.planMetadataPatch ?? {}),
            ...(opts.markTriggered
              ? { lastTriggeredSeq: currentMemo.occurrenceSeq ?? plan.occurrenceSeq }
              : {}),
            completedOccurrences: nextCompletedOccurrences,
          };

          const effectivePlan: MemoPlanRecord = {
            ...plan,
            override: activeOverride,
            unansweredStreak: nextStreak,
            lastTriggeredAt: nextLastTriggeredAt,
            lastCompletedAt: nextLastCompletedAt,
            metadata: nextPlanMetadata,
          };

          const existingActive = this.getActiveOccurrenceForPlan(plan.id);
          if (existingActive) {
            updatedPlan = plan;
            nextOccurrence = existingActive;
          } else {
            const nextSeq = Math.max(plan.occurrenceSeq, currentMemo.occurrenceSeq ?? 0) + 1;
            let minLocalDate: string | undefined;
            if (plan.scheduleKind === 'daily' || plan.scheduleKind === 'weekly') {
              const occDate =
                typeof currentMemo.metadata?.occurrenceLocalDate === 'string' &&
                currentMemo.metadata.occurrenceLocalDate
                  ? currentMemo.metadata.occurrenceLocalDate
                  : formatLocalDateKey(
                      new Date(
                        Date.parse(currentMemo.targetAt ?? currentMemo.windowStart ?? nowIso),
                      ),
                      plan.timezone,
                    );
              const todayLocal = formatLocalDateKey(opts.current, plan.timezone);
              const dayAfterOcc = nextLocalDateKey(occDate);
              minLocalDate = dayAfterOcc >= todayLocal ? dayAfterOcc : todayLocal;
            }
            const skipLocalDates = this.getBlockedLocalDates(effectivePlan, opts.current);

            const computed = computeNextOccurrence(effectivePlan, opts.current, nextSeq, {
              rng: opts.rng,
              tickIntervalMs: opts.tickIntervalMs,
              minLocalDate,
              skipLocalDates,
              completedOccurrences: nextCompletedOccurrences,
            });

            if (!computed) {
              this.db
                .prepare(
                  `UPDATE memo_plans
                   SET status = 'ended',
                       override_json = ?,
                       next_due_at = NULL,
                       last_triggered_at = ?,
                       last_completed_at = ?,
                       unanswered_streak = ?,
                       metadata_json = ?,
                       updated_at = ?
                   WHERE id = ?`,
                )
                .run(
                  activeOverride ? JSON.stringify(activeOverride) : null,
                  nextLastTriggeredAt,
                  nextLastCompletedAt,
                  nextStreak,
                  JSON.stringify(nextPlanMetadata),
                  nowIso,
                  plan.id,
                );
              updatedPlan = this.getPlan(plan.id);
            } else {
              this.db
                .prepare(
                  `UPDATE memo_plans
                   SET occurrence_seq = ?,
                       override_json = ?,
                       next_due_at = ?,
                       last_triggered_at = ?,
                       last_completed_at = ?,
                       unanswered_streak = ?,
                       metadata_json = ?,
                       updated_at = ?
                   WHERE id = ?`,
                )
                .run(
                  computed.occurrenceSeq,
                  activeOverride ? JSON.stringify(activeOverride) : null,
                  computed.nextCheckAt,
                  nextLastTriggeredAt,
                  nextLastCompletedAt,
                  nextStreak,
                  JSON.stringify(nextPlanMetadata),
                  nowIso,
                  plan.id,
                );
              updatedPlan = this.getPlan(plan.id);
              if (updatedPlan) {
                nextOccurrence = this.insertOccurrenceRow(updatedPlan, computed, opts.current);
              }
            }
          }
        }
      }

      return {
        settled: true,
        memo: settledMemo,
        plan: updatedPlan,
        nextOccurrence,
      };
    });
  }

  listActivePlansWithoutActiveOccurrence(): MemoPlanRecord[] {
    if (!this.hasTable('memo_plans')) return [];
    const rows = this.db
      .prepare(
        `SELECT p.* FROM memo_plans p
         WHERE p.status = 'active'
           AND NOT EXISTS (
             SELECT 1 FROM memos m
             WHERE m.plan_id = p.id AND m.status = 'active'
           )
         ORDER BY p.created_at ASC`,
      )
      .all() as unknown as RawMemoPlanRow[];
    return rows.map(mapMemoPlanRow);
  }

  materializeNextOccurrenceForActivePlan(
    planId: string,
    opts: {
      now?: Date;
      rng?: () => number;
      tickIntervalMs?: number;
    } = {},
  ): { plan: MemoPlanRecord; occurrence: MemoRecord | null } | null {
    const now = opts.now ?? new Date();
    const nowIso = now.toISOString();

    return this.runInTransaction(() => {
      const plan = this.getPlan(planId);
      if (!plan || plan.status !== 'active') return null;

      const existingActive = this.getActiveOccurrenceForPlan(plan.id);
      if (existingActive) {
        return { plan, occurrence: existingActive };
      }

      const activeOverride = getActiveOverride(plan.override, now);
      const nextSeq = plan.occurrenceSeq + 1;
      const completedOccurrences = this.getCompletedOccurrences(plan);
      const skipLocalDates = this.getBlockedLocalDates(plan, now);

      const computed = computeNextOccurrence(
        { ...plan, override: activeOverride },
        now,
        nextSeq,
        {
          rng: opts.rng,
          tickIntervalMs: opts.tickIntervalMs,
          skipLocalDates,
          isInitial: true,
          completedOccurrences,
        },
      );

      if (!computed) {
        this.db
          .prepare(
            `UPDATE memo_plans
             SET status = 'ended',
                 override_json = ?,
                 next_due_at = NULL,
                 updated_at = ?
             WHERE id = ?`,
          )
          .run(activeOverride ? JSON.stringify(activeOverride) : null, nowIso, plan.id);
        return { plan: this.getPlan(plan.id)!, occurrence: null };
      }

      this.db
        .prepare(
          `UPDATE memo_plans
           SET occurrence_seq = ?,
               override_json = ?,
               next_due_at = ?,
               updated_at = ?
           WHERE id = ?`,
        )
        .run(
          computed.occurrenceSeq,
          activeOverride ? JSON.stringify(activeOverride) : null,
          computed.nextCheckAt,
          nowIso,
          plan.id,
        );
      const updatedPlan = this.getPlan(plan.id)!;
      const occurrence = this.insertOccurrenceRow(updatedPlan, computed, now);
      return { plan: updatedPlan, occurrence };
    });
  }

  skipOccurrenceAtomic(
    memoId: string,
    opts: {
      reason?: string;
      roomKey?: string | null;
      targetSessionId?: string | null;
      allowCrossRoom?: boolean;
      now?: Date;
      rng?: () => number;
      tickIntervalMs?: number;
    } = {},
  ): SkipOccurrenceResult | null {
    const trimmedId = String(memoId || '').trim();
    if (!trimmedId) return null;

    const allowCrossRoom = opts.allowCrossRoom === true;
    const requiredRoomKey =
      typeof opts.roomKey === 'string' && opts.roomKey.trim()
        ? canonicalizeWechatRoomKey(opts.roomKey)
        : null;
    const requiredSessionId =
      typeof opts.targetSessionId === 'string' && opts.targetSessionId.trim()
        ? opts.targetSessionId.trim()
        : null;
    if (!allowCrossRoom && !requiredRoomKey && !requiredSessionId) {
      return null;
    }

    const now = opts.now ?? new Date();
    const nowIso = now.toISOString();
    const reason = opts.reason || 'cancelled';

    return this.runInTransaction(() => {
      let existingRow: RawMemoRow | undefined;
      if (allowCrossRoom) {
        if (requiredRoomKey) {
          existingRow = this.db
            .prepare("SELECT * FROM memos WHERE id = ? AND room_key = ? AND status = 'active'")
            .get(trimmedId, requiredRoomKey) as RawMemoRow | undefined;
        } else {
          existingRow = this.db
            .prepare("SELECT * FROM memos WHERE id = ? AND status = 'active'")
            .get(trimmedId) as RawMemoRow | undefined;
        }
      } else if (requiredRoomKey && requiredSessionId) {
        existingRow = this.db
          .prepare(
            "SELECT * FROM memos WHERE id = ? AND room_key = ? AND (room_key = ? OR target_session_id = ?) AND status = 'active'",
          )
          .get(trimmedId, requiredRoomKey, `session:${requiredSessionId}`, requiredSessionId) as
          | RawMemoRow
          | undefined;
      } else if (requiredRoomKey) {
        existingRow = this.db
          .prepare("SELECT * FROM memos WHERE id = ? AND room_key = ? AND status = 'active'")
          .get(trimmedId, requiredRoomKey) as RawMemoRow | undefined;
      } else if (requiredSessionId) {
        existingRow = this.db
          .prepare(
            "SELECT * FROM memos WHERE id = ? AND (room_key = ? OR target_session_id = ?) AND status = 'active'",
          )
          .get(trimmedId, `session:${requiredSessionId}`, requiredSessionId) as
          | RawMemoRow
          | undefined;
      }

      if (!existingRow) return null;
      const existingMemo = mapMemoRow(existingRow);
      const deliveryStarted = isOccurrenceDeliveryStarted(existingMemo);
      const plan = existingMemo.planId ? this.getPlan(existingMemo.planId) : null;

      const occDate = plan
        ? typeof existingMemo.metadata?.occurrenceLocalDate === 'string' &&
          existingMemo.metadata.occurrenceLocalDate
          ? existingMemo.metadata.occurrenceLocalDate
          : formatLocalDateKey(
              new Date(Date.parse(existingMemo.targetAt ?? existingMemo.windowStart ?? nowIso)),
              plan.timezone,
            )
        : null;
      const occTargetMs = existingMemo.targetAt ? Date.parse(existingMemo.targetAt) : NaN;

      const skipMetaJson =
        existingMemo.metadata.pendingDispatch !== undefined &&
        existingMemo.metadata.pendingDispatch !== null
          ? JSON.stringify({ ...existingMemo.metadata, pendingDispatch: null })
          : existingRow.metadata_json;

      const res = this.db
        .prepare(
          `UPDATE memos
           SET status = 'torn',
               delivery_status = ?,
               result_summary = ?,
               reason_code = ?,
               next_check_at = NULL,
               metadata_json = ?,
               updated_at = ?
           WHERE id = ? AND room_key = ? AND status = 'active'`,
        )
        .run(
          deliveryStarted ? 'cancelled' : (existingMemo.deliveryStatus ?? 'skipped'),
          reason,
          reason,
          skipMetaJson,
          nowIso,
          existingMemo.id,
          existingMemo.roomKey,
        );
      if (Number(res.changes) === 0) return null;

      const cancelledMemo = this.getMemo(existingMemo.id)!;
      if (!plan) {
        return { cancelledMemo, plan: null, nextOccurrence: null };
      }

      if ((plan.scheduleKind === 'daily' || plan.scheduleKind === 'weekly') && occDate) {
        this.recordFact({
          planId: plan.id,
          roomKey: plan.roomKey,
          factDate: occDate,
          factKind: 'skip',
          note: reason,
          expiresAt: localMidnightUtcIsoForNextDay(occDate, plan.timezone),
          now,
        });
      }

      if (plan.status !== 'active') {
        this.db
          .prepare('UPDATE memo_plans SET revision = revision + 1, updated_at = ? WHERE id = ?')
          .run(nowIso, plan.id);
        return { cancelledMemo, plan: this.getPlan(plan.id), nextOccurrence: null };
      }

      const activeOverride = getActiveOverride(plan.override, now);
      const nextSeq = Math.max(plan.occurrenceSeq, existingMemo.occurrenceSeq ?? 0) + 1;
      const nextCompletedOccurrences = this.getCompletedOccurrences(plan) + 1;
      const nextPlanMetadata: Record<string, unknown> = {
        ...plan.metadata,
        completedOccurrences: nextCompletedOccurrences,
      };
      const anchor =
        plan.scheduleKind === 'interval' && Number.isFinite(occTargetMs)
          ? new Date(Math.max(now.getTime(), occTargetMs))
          : now;
      let minLocalDate: string | undefined;
      if ((plan.scheduleKind === 'daily' || plan.scheduleKind === 'weekly') && occDate) {
        const todayLocal = formatLocalDateKey(now, plan.timezone);
        const dayAfterOcc = nextLocalDateKey(occDate);
        minLocalDate = dayAfterOcc >= todayLocal ? dayAfterOcc : todayLocal;
      }
      const skipLocalDates = this.getBlockedLocalDates(plan, now);

      const computed = computeNextOccurrence(
        { ...plan, override: activeOverride, metadata: nextPlanMetadata },
        now,
        nextSeq,
        {
          rng: opts.rng,
          tickIntervalMs: opts.tickIntervalMs,
          minLocalDate,
          skipLocalDates,
          anchorDate: anchor,
          completedOccurrences: nextCompletedOccurrences,
        },
      );

      if (!computed) {
        this.db
          .prepare(
            `UPDATE memo_plans
             SET status = 'ended',
                 override_json = ?,
                 next_due_at = NULL,
                 metadata_json = ?,
                 revision = revision + 1,
                 updated_at = ?
             WHERE id = ?`,
          )
          .run(
            activeOverride ? JSON.stringify(activeOverride) : null,
            JSON.stringify(nextPlanMetadata),
            nowIso,
            plan.id,
          );
        return { cancelledMemo, plan: this.getPlan(plan.id), nextOccurrence: null };
      }

      this.db
        .prepare(
          `UPDATE memo_plans
           SET occurrence_seq = ?,
               override_json = ?,
               next_due_at = ?,
               metadata_json = ?,
               revision = revision + 1,
               updated_at = ?
           WHERE id = ?`,
        )
        .run(
          computed.occurrenceSeq,
          activeOverride ? JSON.stringify(activeOverride) : null,
          computed.nextCheckAt,
          JSON.stringify(nextPlanMetadata),
          nowIso,
          plan.id,
        );
      const updatedPlan = this.getPlan(plan.id)!;
      const nextOccurrence = this.insertOccurrenceRow(updatedPlan, computed, now);
      return { cancelledMemo, plan: updatedPlan, nextOccurrence };
    });
  }

  pausePlan(
    planId: string,
    opts: {
      reason?: string;
      until?: string | null;
      roomKey?: string | null;
      allowCrossRoom?: boolean;
      now?: Date;
    } = {},
  ): MemoPlanRecord | null {
    const now = opts.now ?? new Date();
    const nowIso = now.toISOString();
    const pausedUntil = normalizeOptionalUtcIso(opts.until, 'pausedUntil');

    return this.runInTransaction(() => {
      const plan = this.assertPlanRoomScope(this.getPlan(planId), opts);
      if (!plan || plan.status === 'cancelled' || plan.status === 'ended') return null;

      this.tearActivePlanOccurrences(plan.id, opts.reason || 'plan_paused', nowIso);
      this.db
        .prepare(
          `UPDATE memo_plans
           SET status = 'paused',
               paused_until = ?,
               next_due_at = NULL,
               revision = revision + 1,
               updated_at = ?
           WHERE id = ?`,
        )
        .run(pausedUntil, nowIso, plan.id);
      return this.getPlan(plan.id);
    });
  }

  resumePlan(
    planId: string,
    opts: {
      roomKey?: string | null;
      allowCrossRoom?: boolean;
      now?: Date;
      rng?: () => number;
      tickIntervalMs?: number;
    } = {},
  ): { plan: MemoPlanRecord; occurrence: MemoRecord | null } | null {
    const now = opts.now ?? new Date();
    const nowIso = now.toISOString();

    return this.runInTransaction(() => {
      const plan = this.assertPlanRoomScope(this.getPlan(planId), opts);
      if (!plan || plan.status === 'cancelled' || plan.status === 'ended') return null;

      const activeOverride = getActiveOverride(plan.override, now);
      const existingActive = this.getActiveOccurrenceForPlan(plan.id);
      if (existingActive && !isOccurrenceDeliveryStarted(existingActive)) {
        this.db
          .prepare(
            `UPDATE memo_plans
             SET status = 'active',
                 paused_until = NULL,
                 override_json = ?,
                 next_due_at = ?,
                 revision = revision + 1,
                 updated_at = ?
             WHERE id = ?`,
          )
          .run(
            activeOverride ? JSON.stringify(activeOverride) : null,
            existingActive.nextCheckAt,
            nowIso,
            plan.id,
          );
        const updatedPlan = this.getPlan(plan.id)!;
        const synced = this.updateMemoSchedule(existingActive.id, {
          planRevision: updatedPlan.revision,
          now,
        });
        return { plan: updatedPlan, occurrence: synced };
      }

      if (existingActive) {
        this.supersedeActiveOccurrence(existingActive.id, 'superseded_by_update', nowIso);
      }

      const nextSeq = Math.max(plan.occurrenceSeq, existingActive?.occurrenceSeq ?? 0) + 1;
      const completedOccurrences = this.getCompletedOccurrences(plan);
      const skipLocalDates = this.getBlockedLocalDates(plan, now);
      const computed = computeNextOccurrence(
        { ...plan, override: activeOverride },
        now,
        nextSeq,
        {
          rng: opts.rng,
          tickIntervalMs: opts.tickIntervalMs,
          skipLocalDates,
          isInitial: true,
          completedOccurrences,
        },
      );

      if (!computed) {
        this.db
          .prepare(
            `UPDATE memo_plans
             SET status = 'ended',
                 paused_until = NULL,
                 override_json = ?,
                 next_due_at = NULL,
                 revision = revision + 1,
                 updated_at = ?
             WHERE id = ?`,
          )
          .run(activeOverride ? JSON.stringify(activeOverride) : null, nowIso, plan.id);
        return { plan: this.getPlan(plan.id)!, occurrence: null };
      }

      this.db
        .prepare(
          `UPDATE memo_plans
           SET status = 'active',
               paused_until = NULL,
               override_json = ?,
               occurrence_seq = ?,
               next_due_at = ?,
               revision = revision + 1,
               updated_at = ?
           WHERE id = ?`,
        )
        .run(
          activeOverride ? JSON.stringify(activeOverride) : null,
          computed.occurrenceSeq,
          computed.nextCheckAt,
          nowIso,
          plan.id,
        );
      const updatedPlan = this.getPlan(plan.id)!;
      const occurrence = this.insertOccurrenceRow(updatedPlan, computed, now);
      return { plan: updatedPlan, occurrence };
    });
  }

  skipPlan(
    planId: string,
    opts: {
      reason?: string;
      date?: string;
      roomKey?: string | null;
      allowCrossRoom?: boolean;
      now?: Date;
      rng?: () => number;
      tickIntervalMs?: number;
    } = {},
  ): { plan: MemoPlanRecord; occurrence: MemoRecord | null } | null {
    const now = opts.now ?? new Date();
    const nowIso = now.toISOString();

    return this.runInTransaction(() => {
      const plan = this.assertPlanRoomScope(this.getPlan(planId), opts);
      if (!plan || plan.status === 'cancelled' || plan.status === 'ended') return null;

      const active = this.getActiveOccurrenceForPlan(plan.id);
      const activeLocalDate = active
        ? (typeof active.metadata?.occurrenceLocalDate === 'string' &&
          active.metadata.occurrenceLocalDate
            ? active.metadata.occurrenceLocalDate
            : formatLocalDateKey(
                new Date(Date.parse(active.targetAt ?? active.windowStart ?? nowIso)),
                plan.timezone,
              ))
        : null;
      const requestedDate = opts.date?.trim() || null;
      const todayLocal = formatLocalDateKey(now, plan.timezone);
      const skipDate = requestedDate || activeLocalDate || todayLocal;
      const isFutureDateRelativeToActive = Boolean(
        requestedDate &&
          (active && activeLocalDate
            ? requestedDate > activeLocalDate
            : requestedDate > todayLocal),
      );

      if (
        plan.scheduleKind === 'daily' ||
        plan.scheduleKind === 'weekly' ||
        isFutureDateRelativeToActive
      ) {
        this.recordFact({
          planId: plan.id,
          roomKey: plan.roomKey,
          factDate: skipDate,
          factKind: 'skip',
          note: opts.reason || 'skipped_by_user',
          expiresAt: localMidnightUtcIsoForNextDay(skipDate, plan.timezone),
          now,
        });
        if (
          isFutureDateRelativeToActive ||
          (requestedDate && active && activeLocalDate && requestedDate !== activeLocalDate)
        ) {
          this.db
            .prepare('UPDATE memo_plans SET updated_at = ? WHERE id = ?')
            .run(nowIso, plan.id);
          return { plan: this.getPlan(plan.id)!, occurrence: active };
        }
      } else if (requestedDate && active && activeLocalDate && requestedDate < activeLocalDate) {
        this.recordFact({
          planId: plan.id,
          roomKey: plan.roomKey,
          factDate: requestedDate,
          factKind: 'skip',
          note: opts.reason || 'skipped_by_user',
          expiresAt: localMidnightUtcIsoForNextDay(requestedDate, plan.timezone),
          now,
        });
        this.db
          .prepare('UPDATE memo_plans SET updated_at = ? WHERE id = ?')
          .run(nowIso, plan.id);
        return { plan: this.getPlan(plan.id)!, occurrence: active };
      }

      if (active && isOccurrenceDeliveryStarted(active)) {
        this.supersedeActiveOccurrence(active.id, 'superseded_by_update', nowIso);
      } else {
        this.tearActivePlanOccurrences(plan.id, opts.reason || 'skipped_by_user', nowIso);
      }

      const nextCompletedOccurrences =
        this.getCompletedOccurrences(plan) + (active ? 1 : 0);
      const nextPlanMetadata: Record<string, unknown> = {
        ...plan.metadata,
        completedOccurrences: nextCompletedOccurrences,
      };

      if (plan.status !== 'active') {
        this.db
          .prepare(
            'UPDATE memo_plans SET metadata_json = ?, revision = revision + 1, updated_at = ? WHERE id = ?',
          )
          .run(JSON.stringify(nextPlanMetadata), nowIso, plan.id);
        return { plan: this.getPlan(plan.id)!, occurrence: null };
      }

      const activeOverride = getActiveOverride(plan.override, now);
      const nextSeq = Math.max(plan.occurrenceSeq, active?.occurrenceSeq ?? 0) + 1;
      const anchor =
        plan.scheduleKind === 'interval' && active?.targetAt
          ? new Date(Math.max(now.getTime(), Date.parse(active.targetAt)))
          : now;
      let minLocalDate: string | undefined;
      if (plan.scheduleKind === 'daily' || plan.scheduleKind === 'weekly') {
        const todayLocal = formatLocalDateKey(now, plan.timezone);
        const dayAfterSkip = nextLocalDateKey(skipDate);
        minLocalDate = dayAfterSkip >= todayLocal ? dayAfterSkip : todayLocal;
      }
      const skipLocalDates = this.getBlockedLocalDates(plan, now);

      const computed = computeNextOccurrence(
        { ...plan, override: activeOverride, metadata: nextPlanMetadata },
        now,
        nextSeq,
        {
          rng: opts.rng,
          tickIntervalMs: opts.tickIntervalMs,
          minLocalDate,
          skipLocalDates,
          anchorDate: anchor,
          completedOccurrences: nextCompletedOccurrences,
        },
      );

      if (!computed) {
        this.db
          .prepare(
            `UPDATE memo_plans
             SET status = 'ended',
                 next_due_at = NULL,
                 metadata_json = ?,
                 revision = revision + 1,
                 updated_at = ?
             WHERE id = ?`,
          )
          .run(JSON.stringify(nextPlanMetadata), nowIso, plan.id);
        return { plan: this.getPlan(plan.id)!, occurrence: null };
      }

      this.db
        .prepare(
          `UPDATE memo_plans
           SET occurrence_seq = ?,
               override_json = ?,
               next_due_at = ?,
               metadata_json = ?,
               revision = revision + 1,
               updated_at = ?
           WHERE id = ?`,
        )
        .run(
          computed.occurrenceSeq,
          activeOverride ? JSON.stringify(activeOverride) : null,
          computed.nextCheckAt,
          JSON.stringify(nextPlanMetadata),
          nowIso,
          plan.id,
        );
      const updatedPlan = this.getPlan(plan.id)!;
      const occurrence = this.insertOccurrenceRow(updatedPlan, computed, now);
      return { plan: updatedPlan, occurrence };
    });
  }

  cancelPlan(
    planId: string,
    opts: {
      reason?: string;
      roomKey?: string | null;
      allowCrossRoom?: boolean;
      now?: Date;
    } = {},
  ): MemoPlanRecord | null {
    const now = opts.now ?? new Date();
    const nowIso = now.toISOString();

    return this.runInTransaction(() => {
      const plan = this.assertPlanRoomScope(this.getPlan(planId), opts);
      if (!plan) return null;

      this.tearActivePlanOccurrences(plan.id, opts.reason || 'plan_cancelled', nowIso);
      this.db
        .prepare(
          `UPDATE memo_plans
           SET status = 'cancelled',
               paused_until = NULL,
               next_due_at = NULL,
               revision = revision + 1,
               updated_at = ?
           WHERE id = ?`,
        )
        .run(nowIso, plan.id);
      return this.getPlan(plan.id);
    });
  }

  updatePlanSchedule(
    planId: string,
    patch: {
      rule?: MemoPlanRule;
      override?: MemoTemporaryOverride | null;
      resetStreak?: boolean;
      reanchorFrom?: Date;
      roomKey?: string | null;
      allowCrossRoom?: boolean;
      now?: Date;
      rng?: () => number;
      tickIntervalMs?: number;
    },
  ): { plan: MemoPlanRecord; occurrence: MemoRecord | null } | null {
    const now = patch.now ?? new Date();
    const nowIso = now.toISOString();

    return this.runInTransaction(() => {
      const plan = this.assertPlanRoomScope(this.getPlan(planId), patch);
      if (!plan || plan.status === 'cancelled' || plan.status === 'ended') return null;

      const nextRule = patch.rule
        ? normalizePlanRule(plan.scheduleKind, plan.timeMode, patch.rule, plan.timezone)
        : plan.rule;
      const nextOverride =
        patch.override !== undefined ? patch.override : getActiveOverride(plan.override, now);
      const nextStreak = patch.resetStreak ? 0 : plan.unansweredStreak;

      const previewPlan: MemoPlanRecord = {
        ...plan,
        rule: nextRule,
        override: nextOverride,
        unansweredStreak: nextStreak,
        revision: plan.revision + 1,
      };

      const active = this.getActiveOccurrenceForPlan(plan.id);

      if (plan.status !== 'active') {
        this.db
          .prepare(
            `UPDATE memo_plans
             SET rule_json = ?,
                 override_json = ?,
                 unanswered_streak = ?,
                 revision = revision + 1,
                 updated_at = ?
             WHERE id = ?`,
          )
          .run(
            JSON.stringify(nextRule),
            nextOverride ? JSON.stringify(nextOverride) : null,
            nextStreak,
            nowIso,
            plan.id,
          );
        return { plan: this.getPlan(plan.id)!, occurrence: null };
      }

      const mustSupersede = Boolean(active && isOccurrenceDeliveryStarted(active));
      const seq =
        active && !mustSupersede
          ? (active.occurrenceSeq ?? plan.occurrenceSeq)
          : Math.max(plan.occurrenceSeq, active?.occurrenceSeq ?? 0) + 1;
      const completedOccurrences = this.getCompletedOccurrences(plan);
      const skipLocalDates = this.getBlockedLocalDates(previewPlan, now);
      const computed = computeNextOccurrence(previewPlan, now, seq, {
        rng: patch.rng,
        tickIntervalMs: patch.tickIntervalMs,
        anchorDate: patch.reanchorFrom ?? now,
        skipLocalDates,
        isInitial: true,
        completedOccurrences,
      });

      if (!computed) {
        if (mustSupersede && active) {
          this.supersedeActiveOccurrence(active.id, 'superseded_by_update', nowIso);
        } else {
          this.tearActivePlanOccurrences(plan.id, 'plan_ended', nowIso);
        }
        this.db
          .prepare(
            `UPDATE memo_plans
             SET status = 'ended',
                 rule_json = ?,
                 override_json = ?,
                 unanswered_streak = ?,
                 next_due_at = NULL,
                 revision = revision + 1,
                 updated_at = ?
             WHERE id = ?`,
          )
          .run(
            JSON.stringify(nextRule),
            nextOverride ? JSON.stringify(nextOverride) : null,
            nextStreak,
            nowIso,
            plan.id,
          );
        return { plan: this.getPlan(plan.id)!, occurrence: null };
      }

      if (mustSupersede && active) {
        this.supersedeActiveOccurrence(active.id, 'superseded_by_update', nowIso);
      }

      this.db
        .prepare(
          `UPDATE memo_plans
           SET rule_json = ?,
               override_json = ?,
               unanswered_streak = ?,
               occurrence_seq = ?,
               next_due_at = ?,
               revision = revision + 1,
               updated_at = ?
           WHERE id = ?`,
        )
        .run(
          JSON.stringify(nextRule),
          nextOverride ? JSON.stringify(nextOverride) : null,
          nextStreak,
          computed.occurrenceSeq,
          computed.nextCheckAt,
          nowIso,
          plan.id,
        );
      const updatedPlan = this.getPlan(plan.id)!;

      let occurrence: MemoRecord | null;
      if (active && !mustSupersede) {
        occurrence = this.updateMemoSchedule(active.id, {
          targetAt: computed.targetAt,
          windowStart: computed.windowStart,
          windowEnd: computed.windowEnd,
          randomFireAt: computed.randomFireAt,
          expiresAt: computed.expiresAt,
          nextCheckAt: computed.nextCheckAt,
          planRevision: updatedPlan.revision,
          deliveryStatus: null,
          wechatJobId: null,
          reasonCode: null,
          metadata: { occurrenceLocalDate: computed.localDate },
          now,
        });
      } else {
        occurrence = this.insertOccurrenceRow(updatedPlan, computed, now);
      }

      return { plan: updatedPlan, occurrence };
    });
  }

  recordPlanDone(
    idOrPlanId: string,
    opts: RecordPlanDoneOptions = {},
  ): RecordPlanDoneResult | null {
    const now = opts.now ?? new Date();
    const nowIso = now.toISOString();

    return this.runInTransaction(() => {
      let plan = this.getPlan(idOrPlanId);
      if (!plan) {
        const memo = this.getMemo(idOrPlanId);
        if (memo?.planId) {
          plan = this.getPlan(memo.planId);
        }
      }
      plan = this.assertPlanRoomScope(plan, opts);
      if (!plan) return null;

      const localToday = formatLocalDateKey(now, plan.timezone);
      const fact = this.recordFact({
        planId: plan.id,
        roomKey: plan.roomKey,
        factDate: localToday,
        factKind: 'done',
        note: opts.note ?? null,
        sourceMessageId: opts.sourceMessageId ?? null,
        expiresAt: nextLocalMidnightUtcIso(now, plan.timezone),
        now,
      });

      const activeOverride = getActiveOverride(plan.override, now);
      const active = this.getActiveOccurrenceForPlan(plan.id);
      let previousOccurrence: MemoRecord | null = null;
      let occurrence: MemoRecord | null = active;

      if (plan.scheduleKind === 'interval') {
        const previewPlan: MemoPlanRecord = {
          ...plan,
          override: activeOverride,
          unansweredStreak: 0,
          lastCompletedAt: nowIso,
          revision: plan.revision + 1,
        };
        if (plan.status === 'active') {
          const mustSupersede = Boolean(active && isOccurrenceDeliveryStarted(active));
          const seq =
            active && !mustSupersede
              ? (active.occurrenceSeq ?? plan.occurrenceSeq)
              : Math.max(plan.occurrenceSeq, active?.occurrenceSeq ?? 0) + 1;
          const completedOccurrences = this.getCompletedOccurrences(plan);
          const computed = computeNextOccurrence(previewPlan, now, seq, {
            rng: opts.rng,
            tickIntervalMs: opts.tickIntervalMs,
            anchorDate: now,
            completedOccurrences,
          });
          if (!computed) {
            if (active) {
              previousOccurrence = mustSupersede
                ? this.supersedeActiveOccurrence(active.id, 'superseded_by_update', nowIso)
                : this.updateMemoStatus(active.id, 'completed', {
                    deliveryStatus: 'skipped',
                    reasonCode: 'fact_done',
                    resultSummary: opts.note || 'fact_done',
                    now,
                  });
            }
            this.db
              .prepare(
                `UPDATE memo_plans
                 SET status = 'ended',
                     override_json = ?,
                     next_due_at = NULL,
                     last_completed_at = ?,
                     unanswered_streak = 0,
                     revision = revision + 1,
                     updated_at = ?
                 WHERE id = ?`,
              )
              .run(
                activeOverride ? JSON.stringify(activeOverride) : null,
                nowIso,
                nowIso,
                plan.id,
              );
            occurrence = null;
          } else {
            if (mustSupersede && active) {
              previousOccurrence = this.supersedeActiveOccurrence(
                active.id,
                'superseded_by_update',
                nowIso,
              );
            }
            this.db
              .prepare(
                `UPDATE memo_plans
                 SET override_json = ?,
                     occurrence_seq = ?,
                     next_due_at = ?,
                     last_completed_at = ?,
                     unanswered_streak = 0,
                     revision = revision + 1,
                     updated_at = ?
                 WHERE id = ?`,
              )
              .run(
                activeOverride ? JSON.stringify(activeOverride) : null,
                computed.occurrenceSeq,
                computed.nextCheckAt,
                nowIso,
                nowIso,
                plan.id,
              );
            const updatedPlan = this.getPlan(plan.id)!;
            if (active && !mustSupersede) {
              occurrence = this.updateMemoSchedule(active.id, {
                targetAt: computed.targetAt,
                windowStart: computed.windowStart,
                windowEnd: computed.windowEnd,
                randomFireAt: computed.randomFireAt,
                expiresAt: computed.expiresAt,
                nextCheckAt: computed.nextCheckAt,
                planRevision: updatedPlan.revision,
                deliveryStatus: null,
                wechatJobId: null,
                reasonCode: 'reanchored_on_done',
                resultSummary: opts.note || 'reanchored_on_done',
                metadata: { occurrenceLocalDate: computed.localDate },
                now,
              });
            } else {
              occurrence = this.insertOccurrenceRow(updatedPlan, computed, now);
            }
          }
        } else {
          this.db
            .prepare(
              `UPDATE memo_plans
               SET last_completed_at = ?,
                   unanswered_streak = 0,
                   revision = revision + 1,
                   updated_at = ?
               WHERE id = ?`,
            )
            .run(nowIso, nowIso, plan.id);
        }
        return {
          plan: this.getPlan(plan.id)!,
          fact,
          occurrence,
          previousOccurrence,
        };
      }

      const activeLocalDate = active
        ? (typeof active.metadata?.occurrenceLocalDate === 'string' &&
          active.metadata.occurrenceLocalDate
            ? active.metadata.occurrenceLocalDate
            : formatLocalDateKey(
                new Date(Date.parse(active.targetAt ?? active.windowStart ?? nowIso)),
                plan.timezone,
              ))
        : null;

      const shouldSkipToday = plan.rule.skipIfDone !== false;
      if (shouldSkipToday && active && activeLocalDate && activeLocalDate <= localToday) {
        previousOccurrence = isOccurrenceDeliveryStarted(active)
          ? this.supersedeActiveOccurrence(active.id, 'superseded_by_update', nowIso)
          : this.updateMemoStatus(active.id, 'completed', {
              deliveryStatus: 'skipped',
              reasonCode: 'fact_done',
              resultSummary: opts.note || 'fact_done',
              lastCheckedAt: nowIso,
              nextCheckAt: null,
              now,
            });

        const nextCompletedOccurrences = this.getCompletedOccurrences(plan) + 1;
        const nextPlanMetadata: Record<string, unknown> = {
          ...plan.metadata,
          completedOccurrences: nextCompletedOccurrences,
        };
        if (plan.status === 'active') {
          const nextSeq = Math.max(plan.occurrenceSeq, active.occurrenceSeq ?? 0) + 1;
          const skipLocalDates = this.getBlockedLocalDates(plan, now);
          const computed = computeNextOccurrence(
            { ...plan, override: activeOverride, unansweredStreak: 0, metadata: nextPlanMetadata },
            now,
            nextSeq,
            {
              rng: opts.rng,
              tickIntervalMs: opts.tickIntervalMs,
              minLocalDate: nextLocalDateKey(localToday),
              skipLocalDates,
              completedOccurrences: nextCompletedOccurrences,
            },
          );
          if (!computed) {
            this.db
              .prepare(
                `UPDATE memo_plans
                 SET status = 'ended',
                     next_due_at = NULL,
                     last_completed_at = ?,
                     unanswered_streak = 0,
                     metadata_json = ?,
                     revision = revision + 1,
                     updated_at = ?
                 WHERE id = ?`,
              )
              .run(nowIso, JSON.stringify(nextPlanMetadata), nowIso, plan.id);
            occurrence = null;
          } else {
            this.db
              .prepare(
                `UPDATE memo_plans
                 SET occurrence_seq = ?,
                     next_due_at = ?,
                     last_completed_at = ?,
                     unanswered_streak = 0,
                     metadata_json = ?,
                     revision = revision + 1,
                     updated_at = ?
                 WHERE id = ?`,
              )
              .run(
                computed.occurrenceSeq,
                computed.nextCheckAt,
                nowIso,
                JSON.stringify(nextPlanMetadata),
                nowIso,
                plan.id,
              );
            const updatedPlan = this.getPlan(plan.id)!;
            occurrence = this.insertOccurrenceRow(updatedPlan, computed, now);
          }
        } else {
          this.db
            .prepare(
              `UPDATE memo_plans
               SET last_completed_at = ?,
                   unanswered_streak = 0,
                   metadata_json = ?,
                   revision = revision + 1,
                   updated_at = ?
               WHERE id = ?`,
            )
            .run(nowIso, JSON.stringify(nextPlanMetadata), nowIso, plan.id);
          occurrence = null;
        }
      } else {
        this.db
          .prepare(
            `UPDATE memo_plans
             SET last_completed_at = ?,
                 unanswered_streak = 0,
                 updated_at = ?
             WHERE id = ?`,
          )
          .run(nowIso, nowIso, plan.id);
        occurrence = active;
      }

      return {
        plan: this.getPlan(plan.id)!,
        fact,
        occurrence,
        previousOccurrence,
      };
    });
  }

  getSeenUrlSet(memoId: string): Set<string> {
    const rows = this.db
      .prepare('SELECT url FROM memo_seen_urls WHERE memo_id = ?')
      .all(memoId) as unknown as Array<{ url: string }>;
    return new Set(rows.map((r) => r.url));
  }

  listSeenUrls(memoId: string): MemoSeenUrlRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM memo_seen_urls WHERE memo_id = ? ORDER BY seen_at DESC')
      .all(memoId) as unknown as RawSeenUrlRow[];
    return rows.map((r) => ({
      memoId: r.memo_id,
      url: r.url,
      title: r.title,
      publishedAt: r.published_at,
      verdict: r.verdict,
      seenAt: r.seen_at,
    }));
  }

  recordSeenUrl(
    memoId: string,
    entry: {
      url: string;
      title?: string;
      publishedAt?: string | null;
      verdict?: string;
      seenAt?: string;
    },
  ): void {
    const key = normalizeUrlKey(entry.url);
    if (!key) return;
    const seenAt = entry.seenAt || new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO memo_seen_urls (memo_id, url, title, published_at, verdict, seen_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(memo_id, url) DO UPDATE SET
           title = CASE WHEN excluded.title != '' THEN excluded.title ELSE memo_seen_urls.title END,
           published_at = COALESCE(excluded.published_at, memo_seen_urls.published_at),
           verdict = excluded.verdict,
           seen_at = excluded.seen_at`,
      )
      .run(
        memoId,
        key,
        String(entry.title ?? '').trim(),
        entry.publishedAt ?? null,
        entry.verdict ?? 'seen',
        seenAt,
      );
  }

  private resolveBudgetWindowStart(
    now: Date,
    mode: ProactiveBudgetMode,
    windowHours: number,
  ): Date {
    if (mode === 'calendar_day') {
      return new Date(Math.floor((now.getTime() + 28_800_000) / 86_400_000) * 86_400_000 - 28_800_000);
    }
    return new Date(now.getTime() - windowHours * 3_600_000);
  }

  countProactiveInWindow(
    roomKey: string,
    options: {
      mode?: ProactiveBudgetMode;
      windowHours?: number;
      now?: Date;
      channel?: string;
    } = {},
  ): number {
    const normalizedRoomKey = canonicalizeWechatRoomKey(roomKey);
    const mode = options.mode ?? this.proactiveBudgetMode;
    const windowHours = Math.max(1, Number(options.windowHours) || this.proactiveBudgetHours);
    const now = options.now ?? new Date();
    const sinceIso = this.resolveBudgetWindowStart(now, mode, windowHours).toISOString();

    if (options.channel) {
      const row = this.db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM proactive_budget
           WHERE room_key = ? AND channel = ? AND sent_at >= ?`,
        )
        .get(normalizedRoomKey, options.channel, sinceIso) as { cnt: number } | undefined;
      return Number(row?.cnt ?? 0);
    }

    const row = this.db
      .prepare('SELECT COUNT(*) AS cnt FROM proactive_budget WHERE room_key = ? AND sent_at >= ?')
      .get(normalizedRoomKey, sinceIso) as { cnt: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  countInFlightAmbientMemos(roomKey: string, excludeMemoId?: string | null): number {
    const normalizedRoomKey = canonicalizeWechatRoomKey(roomKey);
    const rows = this.db
      .prepare(
        `SELECT id, kind, metadata_json FROM memos
         WHERE room_key = ?
           AND status = 'active'
           AND delivery_status IN ('queued', 'awaiting_confirmation')`,
      )
      .all(normalizedRoomKey) as unknown as Array<{
      id: string;
      kind: MemoKind;
      metadata_json: string;
    }>;
    let count = 0;
    for (const row of rows) {
      if (excludeMemoId && row.id === excludeMemoId) continue;
      if (resolveMemoIntent(row.kind, safeParseRecord(row.metadata_json)) === 'ambient') {
        count += 1;
      }
    }
    return count;
  }

  private listUncertainAmbientTimestampsInWindow(
    roomKey: string,
    sinceIso: string,
    excludeMemoId?: string | null,
  ): string[] {
    const normalizedRoomKey = canonicalizeWechatRoomKey(roomKey);
    const rows = this.db
      .prepare(
        `SELECT id, kind, metadata_json, COALESCE(last_checked_at, updated_at) AS ts
         FROM memos
         WHERE room_key = ?
           AND delivery_status = 'uncertain'
           AND COALESCE(last_checked_at, updated_at) >= ?
         ORDER BY ts DESC`,
      )
      .all(normalizedRoomKey, sinceIso) as unknown as Array<{
      id: string;
      kind: MemoKind;
      metadata_json: string;
      ts: string;
    }>;
    const timestamps: string[] = [];
    for (const row of rows) {
      if (excludeMemoId && row.id === excludeMemoId) continue;
      if (resolveMemoIntent(row.kind, safeParseRecord(row.metadata_json)) === 'ambient') {
        timestamps.push(row.ts);
      }
    }
    return timestamps;
  }

  hasProactiveBudget(
    roomKey: string,
    options: {
      mode?: ProactiveBudgetMode;
      windowHours?: number;
      maxPerRoom?: number;
      now?: Date;
      channel?: string;
      excludeMemoId?: string | null;
      includeInFlight?: boolean;
    } = {},
  ): boolean {
    const mode = options.mode ?? this.proactiveBudgetMode;
    const windowHours = Math.max(1, Number(options.windowHours) || this.proactiveBudgetHours);
    const now = options.now ?? new Date();
    const sinceIso = this.resolveBudgetWindowStart(now, mode, windowHours).toISOString();
    const limit = Math.max(1, Number(options.maxPerRoom) || this.proactiveBudgetMaxPerRoom);
    const uncertainCount =
      options.includeInFlight !== false
        ? this.listUncertainAmbientTimestampsInWindow(roomKey, sinceIso, options.excludeMemoId)
            .length
        : 0;
    const used =
      this.countProactiveInWindow(roomKey, options) +
      uncertainCount +
      (options.includeInFlight !== false
        ? this.countInFlightAmbientMemos(roomKey, options.excludeMemoId)
        : 0);
    return used < limit;
  }

  getNextProactiveBudgetAt(
    roomKey: string,
    options: {
      mode?: ProactiveBudgetMode;
      windowHours?: number;
      maxPerRoom?: number;
      now?: Date;
      channel?: string;
      excludeMemoId?: string | null;
      includeInFlight?: boolean;
    } = {},
  ): Date | null {
    const normalizedRoomKey = canonicalizeWechatRoomKey(roomKey);
    const mode = options.mode ?? this.proactiveBudgetMode;
    const windowHours = Math.max(1, Number(options.windowHours) || this.proactiveBudgetHours);
    const limit = Math.max(1, Number(options.maxPerRoom) || this.proactiveBudgetMaxPerRoom);
    const now = options.now ?? new Date();
    const sinceIso = this.resolveBudgetWindowStart(now, mode, windowHours).toISOString();

    const rows = options.channel
      ? (this.db
          .prepare(
            `SELECT sent_at FROM proactive_budget
             WHERE room_key = ? AND channel = ? AND sent_at >= ?
             ORDER BY sent_at DESC`,
          )
          .all(normalizedRoomKey, options.channel, sinceIso) as unknown as Array<{
          sent_at: string;
        }>)
      : (this.db
          .prepare(
            `SELECT sent_at FROM proactive_budget
             WHERE room_key = ? AND sent_at >= ?
             ORDER BY sent_at DESC`,
          )
          .all(normalizedRoomKey, sinceIso) as unknown as Array<{ sent_at: string }>);

    const uncertainTimestamps =
      options.includeInFlight !== false
        ? this.listUncertainAmbientTimestampsInWindow(
            normalizedRoomKey,
            sinceIso,
            options.excludeMemoId,
          )
        : [];
    const inFlight =
      options.includeInFlight !== false
        ? this.countInFlightAmbientMemos(normalizedRoomKey, options.excludeMemoId)
        : 0;

    const heldTimestamps = [
      ...rows.map((r) => r.sent_at),
      ...uncertainTimestamps,
    ].sort((a, b) => Date.parse(b) - Date.parse(a));

    if (heldTimestamps.length + inFlight < limit) {
      return null;
    }

    if (heldTimestamps.length < limit) {
      return new Date(now.getTime() + 120_000);
    }

    if (mode === 'calendar_day') {
      return new Date(Date.parse(sinceIso) + 86_400_000);
    }

    const blockingTs = heldTimestamps[limit - 1];
    const blockingMs = Date.parse(blockingTs);
    if (!Number.isFinite(blockingMs)) {
      return new Date(now.getTime() + windowHours * 3_600_000);
    }
    return new Date(blockingMs + windowHours * 3_600_000 + 1_000);
  }

  confirmDelivery(
    memo: MemoRecord,
    delivery: {
      current: Date;
      status: 'fired' | 'completed';
      ambient: boolean;
      channel: string;
      summary: string;
      resultSummary: string;
      candidate?: { url: string; title: string; publishedAt: string | null };
      wechatPingSent: boolean;
      deliveryStatus?: MemoDeliveryStatus;
      wechatJobId?: number | null;
      reasonCode?: string | null;
      advancePlan?: boolean;
      unansweredStreak?: number;
      planMetadataPatch?: Record<string, unknown>;
      expectedPlanId?: string | null;
      expectedOccurrenceSeq?: number | null;
      expectedPlanRevision?: number | null;
      expectedWechatJobId?: number | null;
      expectedRoomKey?: string | null;
      expectedDeliveryKey?: string | null;
      strictIdentity?: boolean;
      rng?: () => number;
      tickIntervalMs?: number;
    },
  ): SettleOccurrenceResult {
    return this.settleOccurrenceAndAdvancePlan({
      memoId: memo.id,
      status: delivery.status,
      deliveryStatus: delivery.deliveryStatus ?? 'sent',
      wechatJobId: delivery.wechatJobId ?? memo.wechatJobId ?? null,
      reasonCode: delivery.reasonCode ?? 'sent',
      resultSummary: delivery.resultSummary,
      current: delivery.current,
      ambient: delivery.ambient,
      recordBudget: delivery.ambient,
      channel: delivery.channel,
      budgetSummary: delivery.summary,
      candidate: delivery.candidate ?? null,
      metadataPatch: delivery.candidate
        ? {
            matchedUrl: delivery.candidate.url,
            matchedTitle: delivery.candidate.title,
            wechatPingSent: delivery.wechatPingSent,
            pendingCandidate: null,
          }
        : { pendingCandidate: null },
      planMetadataPatch: delivery.planMetadataPatch,
      advancePlan: delivery.advancePlan !== false,
      markTriggered: true,
      markCompleted: delivery.status === 'completed' && !delivery.candidate,
      unansweredStreak: delivery.unansweredStreak,
      expectedPlanId: delivery.expectedPlanId,
      expectedOccurrenceSeq: delivery.expectedOccurrenceSeq,
      expectedPlanRevision: delivery.expectedPlanRevision,
      expectedWechatJobId: delivery.expectedWechatJobId,
      expectedRoomKey: delivery.expectedRoomKey,
      expectedDeliveryKey: delivery.expectedDeliveryKey,
      strictIdentity: delivery.strictIdentity,
      rng: delivery.rng,
      tickIntervalMs: delivery.tickIntervalMs,
    });
  }

  recordProactiveSend(entry: {
    roomKey: string;
    channel?: string;
    memoId?: string | null;
    summary?: string;
    sentAt?: string;
  }): ProactiveBudgetRecord {
    const normalizedRoomKey = canonicalizeWechatRoomKey(entry.roomKey);
    const sentAt = entry.sentAt || new Date().toISOString();
    const channel = entry.channel || 'wechat';
    const summary = String(entry.summary ?? '').slice(0, 300);
    const res = this.db
      .prepare(
        `INSERT INTO proactive_budget (room_key, channel, memo_id, sent_at, summary)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(normalizedRoomKey, channel, entry.memoId ?? null, sentAt, summary);

    return {
      id: Number(res.lastInsertRowid),
      roomKey: normalizedRoomKey,
      channel,
      memoId: entry.memoId ?? null,
      sentAt,
      summary,
    };
  }

  listProactiveBudget(roomKey: string, limit = 20): ProactiveBudgetRecord[] {
    const normalizedRoomKey = canonicalizeWechatRoomKey(roomKey);
    const maxRows = Math.max(1, Math.min(200, Number(limit) || 20));
    const rows = this.db
      .prepare(
        'SELECT * FROM proactive_budget WHERE room_key = ? ORDER BY sent_at DESC LIMIT ?',
      )
      .all(normalizedRoomKey, maxRows) as unknown as RawBudgetRow[];
    return rows.map((r) => ({
      id: r.id,
      roomKey: r.room_key,
      channel: r.channel,
      memoId: r.memo_id,
      sentAt: r.sent_at,
      summary: r.summary,
    }));
  }
}

export function createMemoStore(handle: DbHandle, options?: MemoStoreOptions): MemoStore {
  return new MemoStore(handle, options);
}

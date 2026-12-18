import { randomUUID } from 'node:crypto';
import type {
  HubMemoCreateInput,
  HubMemoEngineLike,
  HubMemoPlanActionOptions,
  HubService,
  MemoDeliveryOutcomeInput,
  MemoDeliveryStatus,
  MemoEligibilityResult,
  MemoFactRecord,
  MemoIntent,
  MemoKind,
  MemoPlanRecord,
  MemoRecord,
  MemoStatus,
  MemoTimeMode,
  NormalizedEvent,
  WatchSource,
  WechatAtmosphere,
  WechatMemoJobStatusResult,
  WechatMemoNudgeInput,
  WechatReceiptOrigin,
} from '@local/dsh-hub/contracts';
import {
  DEFAULT_GRACE_MINUTES,
  DEFAULT_TIMEZONE,
  clampNumber,
  formatLocalDateKey,
  getLocalDateTimeParts,
  normalizeOptionalUtcIso,
  normalizeTemporaryOverride,
  parseTimestampToUtcIso,
  pickRandomFireAt,
  planOccurrenceDeliveryKey,
} from './plans.js';
import {
  MemoStore,
  appendReleasedWechatJobId,
  canonicalizeWechatRoomKey,
  extractPendingDispatchToken,
  extractReleasedWechatJobIds,
  isBareWechatChatId,
  isReleasedWechatJobId,
  matchesPendingDispatchToken,
  resolveMemoIntent,
  type CancelMemoOptions,
  type CreateMemoInput,
  type CreateMemoPlanInput,
  type CreateMemoResult,
  type ListPlansFilter,
  type PendingDispatchToken,
  type ProactiveBudgetMode,
  type RecordPlanDoneOptions,
  type RecordPlanDoneResult,
} from './store.js';
import {
  WebScout,
  type ScoutOutcome,
  type WebSearchClient,
} from './web-scout.js';

export { pickRandomFireAt };

export interface MemoEngineConfig {
  tickIntervalMs: number;
  fallbackHeartbeatMs: number;
  memoEvalTimeoutMs: number;
  staleQueuedTimeoutMs: number;
  maxRoomConcurrency: number;
  defaultGraceMinutes: number;
  maxActivePerRoom: number;
  maxExplicitActivePerRoom: number;
  proactiveBudgetMode: ProactiveBudgetMode;
  proactiveBudgetHours: number;
  proactiveBudgetMaxPerRoom: number;
  defaultNotifyWechatChatId: string;
  newsDefaultIntervalHours: number;
  newsMaxDays: number;
  longWatchDefaultIntervalHours: number;
  atmosphereWindowMinutes: number;
  activeChatQuietSeconds: number;
}

export interface RawMemoEngineConfig {
  tickIntervalMs?: number;
  fallbackHeartbeatMs?: number;
  memoEvalTimeoutMs?: number;
  staleQueuedTimeoutMs?: number;
  maxRoomConcurrency?: number;
  defaultGraceMinutes?: number;
  maxActivePerRoom?: number;
  maxExplicitActivePerRoom?: number;
  proactiveBudgetMode?: ProactiveBudgetMode;
  proactiveBudgetHours?: number;
  proactiveBudgetMaxPerRoom?: number;
  defaultNotifyWechatChatId?: string;
  newsDefaultIntervalHours?: number;
  newsMaxDays?: number;
  longWatchDefaultIntervalHours?: number;
  atmosphereWindowMinutes?: number;
  activeChatQuietSeconds?: number;
}

export interface MemoCheckResult {
  memoId: string;
  kind: MemoKind;
  action: 'fired' | 'queued' | 'completed' | 'torn' | 'expired' | 'deferred' | 'skipped' | 'uncertain';
  status: MemoStatus;
  reason: string;
  eventIngested?: boolean;
  wechatPingSent?: boolean;
  scoutOutcome?: ScoutOutcome;
}

export interface MemoLogger {
  info?: (...args: unknown[]) => void;
  warn?: (...args: unknown[]) => void;
  error?: (...args: unknown[]) => void;
  debug?: (...args: unknown[]) => void;
}

export interface MemoEngineOptions {
  hub?: HubService;
  watcher?: HubService;
  store?: MemoStore;
  web?: WebSearchClient;
  getWebClient?: () => WebSearchClient | null | undefined;
  scout?: WebScout;
  config?: RawMemoEngineConfig;
  logger?: MemoLogger;
  now?: () => Date;
  rng?: () => number;
}

export interface CreatePlanResult {
  plan: MemoPlanRecord;
  occurrence: MemoRecord | null;
  deduplicated: boolean;
  deferredByQuietHoursTo?: string;
}

interface PendingOwnerAlert {
  memo: MemoRecord;
  code: string;
  message: string;
}

const HUMAN_REPLY_TOLERANCE_MS = 2_000;

export interface PlanActionScopeOptions extends HubMemoPlanActionOptions {
  roomKey?: string | null;
  allowCrossRoom?: boolean;
}

export interface PlanScheduleUpdateInput {
  action: 'set_interval' | 'temporary_override' | 'reanchor';
  everyMinutes?: number;
  expiresAt?: string;
  reason?: string;
  roomKey?: string | null;
  allowCrossRoom?: boolean;
}

const ALERT_THROTTLE_MS = 5 * 60_000;
const DEFER_EXPIRY_SAFETY_MS = 15_000;
const QUEUED_RECONCILE_INTERVAL_MS = 60_000;
const TRANSIENT_SKIP_REASONS = new Set([
  'quiet_hours',
  'chat_paused',
  'owner_session_busy',
  'eligibility_checker_unavailable',
  'eligibility_check_failed',
  'eligibility_check_error',
  'memo_engine_unavailable',
]);

interface ExecutionIdentity {
  memoId: string;
  planId: string | null;
  occurrenceSeq: number | null;
  planRevision: number | null;
  roomKey: string;
}

function captureExecutionIdentity(memo: MemoRecord): ExecutionIdentity {
  return {
    memoId: memo.id,
    planId: memo.planId ?? null,
    occurrenceSeq: memo.occurrenceSeq ?? null,
    planRevision: memo.planRevision ?? null,
    roomKey: canonicalizeWechatRoomKey(memo.roomKey),
  };
}

export function normalizeMemoConfig(raw: RawMemoEngineConfig = {}): MemoEngineConfig {
  const tickIntervalMs = Math.max(5_000, Number(raw.tickIntervalMs) || 60_000);
  const hasCustomAmbient = raw.maxActivePerRoom !== undefined;
  const hasCustomExplicit = raw.maxExplicitActivePerRoom !== undefined;
  const maxActivePerRoom = Math.max(1, Number(raw.maxActivePerRoom) || 5);
  const maxExplicitActivePerRoom = hasCustomExplicit
    ? Math.max(1, Number(raw.maxExplicitActivePerRoom) || 20)
    : hasCustomAmbient
      ? maxActivePerRoom
      : 20;

  return {
    tickIntervalMs,
    fallbackHeartbeatMs: Math.max(
      1_000,
      Number(raw.fallbackHeartbeatMs) || Math.min(30_000, tickIntervalMs),
    ),
    memoEvalTimeoutMs: Math.max(50, Number(raw.memoEvalTimeoutMs) || 180_000),
    staleQueuedTimeoutMs: Math.max(1_000, Number(raw.staleQueuedTimeoutMs) || 600_000),
    maxRoomConcurrency: Math.max(1, Math.min(16, Math.trunc(Number(raw.maxRoomConcurrency) || 4))),
    defaultGraceMinutes: Math.max(
      1,
      Math.min(180, Math.trunc(Number(raw.defaultGraceMinutes) || DEFAULT_GRACE_MINUTES)),
    ),
    maxActivePerRoom,
    maxExplicitActivePerRoom,
    proactiveBudgetMode: raw.proactiveBudgetMode === 'rolling' ? 'rolling' : 'calendar_day',
    proactiveBudgetHours: Math.max(1, Number(raw.proactiveBudgetHours) || 18),
    proactiveBudgetMaxPerRoom: Math.max(1, Number(raw.proactiveBudgetMaxPerRoom) || 1),
    defaultNotifyWechatChatId:
      typeof raw.defaultNotifyWechatChatId === 'string'
        ? raw.defaultNotifyWechatChatId.trim()
        : '',
    newsDefaultIntervalHours: clampNumber(Number(raw.newsDefaultIntervalHours) || 8, 6, 12),
    newsMaxDays: Math.max(1, Math.min(7, Number(raw.newsMaxDays) || 3)),
    longWatchDefaultIntervalHours: clampNumber(
      Number(raw.longWatchDefaultIntervalHours) || 96,
      72,
      168,
    ),
    atmosphereWindowMinutes: Math.max(15, Number(raw.atmosphereWindowMinutes) || 180),
    activeChatQuietSeconds: Math.max(30, Number(raw.activeChatQuietSeconds) || 300),
  };
}

function addHoursIso(base: Date, hours: number): string {
  return new Date(base.getTime() + hours * 3_600_000).toISOString();
}

function memoIntent(memo: MemoRecord): MemoIntent {
  return resolveMemoIntent(memo.kind, memo.metadata ?? {});
}

function shanghaiLocalMinutes(at: Date): number {
  const parts = getLocalDateTimeParts(at, DEFAULT_TIMEZONE);
  return parts.hour * 60 + parts.minute;
}

function isEarlyMorningBeforeQuietEnd(at: Date): boolean {
  const minutes = shanghaiLocalMinutes(at);
  return minutes >= 330 && minutes < 510;
}

function quietHoursEnd(at: Date, jitter: number): Date | null {
  const shanghaiOffset = 8 * 3_600_000;
  const local = new Date(at.getTime() + shanghaiOffset);
  const minutes = local.getUTCHours() * 60 + local.getUTCMinutes();
  if (minutes >= 510 && minutes < 1380) return null;
  if (minutes >= 1380) local.setUTCDate(local.getUTCDate() + 1);
  local.setUTCHours(8, 30 + jitter, 0, 0);
  return new Date(local.getTime() - shanghaiOffset);
}

function computeGroupQuietHoursDeferral(
  chatId: string | null,
  windowStartIso: string | null,
  windowEndIso: string | null,
): string | undefined {
  if (!chatId || !chatId.endsWith('@chatroom') || !windowStartIso) return undefined;
  const startMs = Date.parse(windowStartIso);
  const endMs = windowEndIso ? Date.parse(windowEndIso) : startMs;
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return undefined;
  const quietBoundary = quietHoursEnd(new Date(startMs), 0);
  if (!quietBoundary) return undefined;
  if (endMs <= quietBoundary.getTime()) {
    const resumeAt = quietHoursEnd(new Date(startMs), 1);
    return resumeAt ? resumeAt.toISOString() : undefined;
  }
  return undefined;
}

function isWechatRoomKey(roomKey: string): boolean {
  const trimmed = roomKey.trim();
  return (
    trimmed.startsWith('wechat:') ||
    trimmed.startsWith('wxarc:') ||
    isBareWechatChatId(trimmed)
  );
}

function resolveWechatChatId(memo: Pick<MemoRecord, 'roomKey' | 'targetChatId'>): string | null {
  if (memo.targetChatId?.trim()) return memo.targetChatId.trim();
  const trimmed = memo.roomKey.trim();
  if (trimmed.startsWith('wechat:')) {
    return trimmed.slice('wechat:'.length).trim() || null;
  }
  if (trimmed.startsWith('wxarc:')) {
    return trimmed.slice('wxarc:'.length).trim() || null;
  }
  if (isBareWechatChatId(trimmed)) {
    return trimmed;
  }
  return null;
}

function extractLastHumanMessageMs(atmosphere: WechatAtmosphere): number | null {
  if (typeof atmosphere.lastHumanMessageAt === 'string' && atmosphere.lastHumanMessageAt.trim()) {
    const parsed = Date.parse(atmosphere.lastHumanMessageAt);
    if (Number.isFinite(parsed)) return parsed;
  }
  if (Array.isArray(atmosphere.recentMessages) && atmosphere.recentMessages.length > 0) {
    let latest: number | null = null;
    for (const msg of atmosphere.recentMessages) {
      if (msg.isOwn) continue;
      if (typeof msg.timestamp === 'number' && Number.isFinite(msg.timestamp)) {
        const ms = msg.timestamp < 1e12 ? msg.timestamp * 1000 : msg.timestamp;
        if (latest === null || ms > latest) latest = ms;
      }
    }
    return latest;
  }
  return null;
}

function formatErrorInfo(err: unknown): { code?: string; message: string } {
  if (err instanceof Error) {
    const withCode = err as Error & { code?: unknown };
    const code = typeof withCode.code === 'string' ? withCode.code : undefined;
    return { code, message: err.message || err.name };
  }
  return { message: String(err) };
}

function buildNudgeIdempotencyKey(memo: MemoRecord): string {
  if (memo.planId && typeof memo.occurrenceSeq === 'number') {
    return planOccurrenceDeliveryKey(memo.planId, memo.occurrenceSeq, memo.planRevision ?? 1);
  }
  return `memo-nudge:${memo.id}`;
}

type DeliveryOutcomeSource = 'async_receipt' | 'active_reconciliation' | 'sync_dispatch';

function validateDeliveryReceiptIdentity(
  memo: MemoRecord,
  input: MemoDeliveryOutcomeInput,
  source: DeliveryOutcomeSource = 'async_receipt',
): { ok: true } | { ok: false; reason: string } {
  const hasPlan = memo.planId !== null && memo.planId !== undefined;
  const inputPlanId =
    typeof input.planId === 'string' && input.planId.trim() ? input.planId.trim() : null;
  const inputOccurrenceSeq =
    typeof input.occurrenceSeq === 'number' && Number.isFinite(input.occurrenceSeq)
      ? Math.trunc(input.occurrenceSeq)
      : null;
  const inputPlanRevision =
    typeof input.planRevision === 'number' && Number.isFinite(input.planRevision)
      ? Math.trunc(input.planRevision)
      : null;

  if (hasPlan) {
    if (inputPlanId !== memo.planId) {
      return { ok: false, reason: 'plan_id_mismatch' };
    }
    if (inputOccurrenceSeq !== memo.occurrenceSeq) {
      return { ok: false, reason: 'occurrence_seq_mismatch' };
    }
    if (inputPlanRevision !== memo.planRevision) {
      return { ok: false, reason: 'plan_revision_mismatch' };
    }
  } else {
    if (inputPlanId !== null) {
      return { ok: false, reason: 'plan_id_mismatch' };
    }
    if (inputOccurrenceSeq !== null) {
      return { ok: false, reason: 'occurrence_seq_mismatch' };
    }
    if (inputPlanRevision !== null) {
      return { ok: false, reason: 'plan_revision_mismatch' };
    }
  }

  const hasDeliveryKey = input.deliveryKey !== undefined && input.deliveryKey !== null;
  const hasIdempotencyKey =
    !hasDeliveryKey && input.idempotencyKey !== undefined && input.idempotencyKey !== null;
  if (hasDeliveryKey || hasIdempotencyKey) {
    const rawKey = hasDeliveryKey ? input.deliveryKey : input.idempotencyKey;
    const trimmedKey = typeof rawKey === 'string' ? rawKey.trim() : '';
    const expectedDeliveryKey = buildNudgeIdempotencyKey(memo);
    if (!trimmedKey || trimmedKey !== expectedDeliveryKey) {
      return { ok: false, reason: 'delivery_key_mismatch' };
    }
  }

  const hasRawJobId = input.jobId !== undefined && input.jobId !== null;
  const inputJobId =
    typeof input.jobId === 'number' && Number.isInteger(input.jobId) && input.jobId > 0
      ? input.jobId
      : null;
  if (hasRawJobId && inputJobId === null) {
    return { ok: false, reason: 'wechat_job_id_mismatch' };
  }
  if (memo.wechatJobId !== null && memo.wechatJobId !== undefined) {
    if (inputJobId !== memo.wechatJobId) {
      return { ok: false, reason: 'wechat_job_id_mismatch' };
    }
  } else {
    const hasPendingDispatch = extractPendingDispatchToken(memo.metadata) !== null;
    const isReleasedJob = inputJobId !== null && isReleasedWechatJobId(memo, inputJobId);
    if (source === 'async_receipt' && isReleasedJob) {
      return { ok: false, reason: 'stale_released_job_receipt_ignored' };
    }
    const pendingCandidate = {
      deliveryKey: typeof input.deliveryKey === 'string' ? input.deliveryKey : undefined,
      memoId: typeof input.memoId === 'string' ? input.memoId : undefined,
      planId: input.planId,
      occurrenceSeq: input.occurrenceSeq,
      planRevision: input.planRevision,
      roomKey: typeof input.roomKey === 'string' ? input.roomKey : undefined,
    };
    if (
      source === 'async_receipt' &&
      hasPendingDispatch &&
      inputJobId === null &&
      (extractReleasedWechatJobIds(memo.metadata).length > 0 ||
        !matchesPendingDispatchToken(memo, pendingCandidate))
    ) {
      return { ok: false, reason: 'wechat_job_id_mismatch' };
    }
    if (
      inputJobId !== null &&
      !isReleasedJob &&
      !matchesPendingDispatchToken(memo, pendingCandidate)
    ) {
      return { ok: false, reason: 'wechat_job_id_mismatch' };
    }
  }

  if (input.roomKey !== undefined && input.roomKey !== null) {
    const normalizedRoom = typeof input.roomKey === 'string' ? input.roomKey.trim() : '';
    if (
      !normalizedRoom ||
      canonicalizeWechatRoomKey(normalizedRoom) !== canonicalizeWechatRoomKey(memo.roomKey)
    ) {
      return { ok: false, reason: 'room_key_mismatch' };
    }
  }
  if (input.chatId !== undefined && input.chatId !== null) {
    const normalizedChat = typeof input.chatId === 'string' ? input.chatId.trim() : '';
    if (
      !normalizedChat ||
      canonicalizeWechatRoomKey(normalizedChat) !== canonicalizeWechatRoomKey(memo.roomKey)
    ) {
      return { ok: false, reason: 'room_key_mismatch' };
    }
  }
  return { ok: true };
}

function verifyRemoteJobStatusIdentity(
  memo: MemoRecord,
  remote: WechatMemoJobStatusResult,
):
  | {
      ok: true;
      identity: Pick<
        MemoDeliveryOutcomeInput,
        | 'memoId'
        | 'planId'
        | 'occurrenceSeq'
        | 'planRevision'
        | 'roomKey'
        | 'jobId'
        | 'deliveryKey'
      >;
    }
  | { ok: false; reason: string } {
  if (remote.memoId !== undefined) {
    const remoteMemoId = typeof remote.memoId === 'string' ? remote.memoId.trim() : '';
    if (!remoteMemoId || remoteMemoId !== memo.id) {
      return { ok: false, reason: 'memo_id_mismatch' };
    }
  }
  const hasRemoteMemoId = typeof remote.memoId === 'string' && remote.memoId.trim().length > 0;
  const hasRawRemoteJobId = remote.jobId !== undefined && remote.jobId !== null;
  const remoteJobId =
    typeof remote.jobId === 'number' && Number.isInteger(remote.jobId) && remote.jobId > 0
      ? remote.jobId
      : null;
  if (hasRawRemoteJobId && remoteJobId === null) {
    return { ok: false, reason: 'wechat_job_id_mismatch' };
  }
  const check = validateDeliveryReceiptIdentity(
    memo,
    {
      memoId: hasRemoteMemoId ? remote.memoId!.trim() : '',
      ...(remote.planId !== undefined ? { planId: remote.planId } : {}),
      ...(remote.occurrenceSeq !== undefined ? { occurrenceSeq: remote.occurrenceSeq } : {}),
      ...(remote.planRevision !== undefined ? { planRevision: remote.planRevision } : {}),
      ...(remote.roomKey !== undefined ? { roomKey: remote.roomKey } : {}),
      ...(remote.deliveryKey !== undefined ? { deliveryKey: remote.deliveryKey } : {}),
      jobId: remoteJobId,
      outcome: 'sent',
    },
    'active_reconciliation',
  );
  if (!check.ok) {
    return check;
  }
  const identity: Pick<
    MemoDeliveryOutcomeInput,
    | 'memoId'
    | 'planId'
    | 'occurrenceSeq'
    | 'planRevision'
    | 'roomKey'
    | 'jobId'
    | 'deliveryKey'
  > = {
    memoId: hasRemoteMemoId ? remote.memoId!.trim() : memo.id,
    planId: remote.planId ?? null,
    occurrenceSeq: remote.occurrenceSeq ?? null,
    planRevision: remote.planRevision ?? null,
    ...(remote.roomKey !== undefined ? { roomKey: remote.roomKey } : {}),
    ...(remote.deliveryKey !== undefined ? { deliveryKey: remote.deliveryKey } : {}),
    jobId: remoteJobId,
  };
  return { ok: true, identity };
}

function buildExpectedIdentity(input: MemoDeliveryOutcomeInput): {
  expectedPlanId?: string | null;
  expectedOccurrenceSeq?: number | null;
  expectedPlanRevision?: number | null;
  expectedWechatJobId: number | null;
  expectedRoomKey?: string | null;
  expectedDeliveryKey?: string | null;
  strictIdentity: true;
} {
  const receiptRoom =
    input.roomKey !== undefined && input.roomKey !== null
      ? String(input.roomKey).trim()
      : input.chatId !== undefined && input.chatId !== null
        ? String(input.chatId).trim()
        : null;
  const rawDeliveryKey =
    input.deliveryKey !== undefined && input.deliveryKey !== null
      ? String(input.deliveryKey).trim()
      : input.idempotencyKey !== undefined && input.idempotencyKey !== null
        ? String(input.idempotencyKey).trim()
        : null;
  return {
    ...(input.planId !== undefined
      ? {
          expectedPlanId:
            typeof input.planId === 'string' && input.planId.trim() ? input.planId.trim() : null,
        }
      : {}),
    ...(input.occurrenceSeq !== undefined
      ? {
          expectedOccurrenceSeq:
            typeof input.occurrenceSeq === 'number' && Number.isFinite(input.occurrenceSeq)
              ? Math.trunc(input.occurrenceSeq)
              : null,
        }
      : {}),
    ...(input.planRevision !== undefined
      ? {
          expectedPlanRevision:
            typeof input.planRevision === 'number' && Number.isFinite(input.planRevision)
              ? Math.trunc(input.planRevision)
              : null,
        }
      : {}),
    expectedWechatJobId:
      typeof input.jobId === 'number' && Number.isInteger(input.jobId) && input.jobId > 0
        ? input.jobId
        : null,
    ...(receiptRoom !== null
      ? { expectedRoomKey: receiptRoom ? canonicalizeWechatRoomKey(receiptRoom) : '' }
      : {}),
    ...(rawDeliveryKey !== null ? { expectedDeliveryKey: rawDeliveryKey } : {}),
    strictIdentity: true,
  };
}

export class MemoEngine implements HubMemoEngineLike {
  readonly config: MemoEngineConfig;
  readonly store: MemoStore;
  readonly hub: HubService;
  private readonly watcher: HubService;
  private readonly explicitScout: WebScout | null;
  private readonly staticWeb: WebSearchClient | null;
  private readonly getWebClient?: () => WebSearchClient | null | undefined;
  private cachedScoutWeb: WebSearchClient | null;
  private cachedScout: WebScout | null;
  private readonly logger: MemoLogger;
  private readonly now: () => Date;
  private readonly rng: () => number;
  private timer: ReturnType<typeof setTimeout> | null;
  private started: boolean;
  private stopped: boolean;
  private abortSignal: AbortSignal | undefined;
  private inFlight: boolean;
  private generation: number;
  private readonly roomChecks = new Map<string, Promise<void>>();
  private readonly alertCooldowns = new Map<string, number>();
  private consecutiveErrors: number;
  private lastError: string | undefined;
  private webHealthy: boolean;
  private webConsecutiveErrors: number;
  private lastWebError: string | undefined;
  private nextTickAt: string | undefined;

  constructor(options: MemoEngineOptions) {
    const hub = options.hub ?? options.watcher;
    if (!hub) {
      throw new TypeError('MemoEngine requires a hub or watcher service');
    }
    this.config = normalizeMemoConfig(options.config);
    this.hub = hub;
    this.watcher = hub;
    this.store =
      options.store ??
      new MemoStore(hub.db, {
        maxActivePerRoom: this.config.maxActivePerRoom,
        maxExplicitActivePerRoom: this.config.maxExplicitActivePerRoom,
        proactiveBudgetMode: this.config.proactiveBudgetMode,
        proactiveBudgetHours: this.config.proactiveBudgetHours,
        proactiveBudgetMaxPerRoom: this.config.proactiveBudgetMaxPerRoom,
      });
    this.now = options.now ?? (() => new Date());
    this.rng = options.rng ?? Math.random;
    this.logger = options.logger ?? console;
    this.explicitScout = options.scout ?? null;
    this.staticWeb = options.web ?? null;
    this.getWebClient = options.getWebClient;
    this.cachedScoutWeb = null;
    this.cachedScout = null;
    this.timer = null;
    this.started = false;
    this.stopped = false;
    this.abortSignal = undefined;
    this.inFlight = false;
    this.generation = 0;
    this.consecutiveErrors = 0;
    this.lastError = undefined;
    this.webHealthy = true;
    this.webConsecutiveErrors = 0;
    this.lastWebError = undefined;
    this.nextTickAt = undefined;
  }

  private isStaleRun(expectedGen: number, signal?: AbortSignal): boolean {
    return (
      this.stopped ||
      expectedGen !== this.generation ||
      Boolean(signal?.aborted) ||
      Boolean(this.abortSignal?.aborted)
    );
  }

  private isMemoIdentityValid(expected: ExecutionIdentity): MemoRecord | null {
    const latest = this.store.getMemo(expected.memoId);
    if (!latest || latest.status !== 'active') return null;
    if ((latest.planId ?? null) !== expected.planId) return null;
    if ((latest.occurrenceSeq ?? null) !== expected.occurrenceSeq) return null;
    if ((latest.planRevision ?? null) !== expected.planRevision) return null;
    if (canonicalizeWechatRoomKey(latest.roomKey) !== expected.roomKey) return null;
    return latest;
  }

  private flushPendingAlerts(alerts: PendingOwnerAlert[]): void {
    for (const alert of alerts) {
      this.emitThrottledOwnerAlert(alert.memo, alert.code, alert.message);
    }
  }

  private resolveScout(): WebScout | null {
    if (this.explicitScout) return this.explicitScout;
    const candidate = this.getWebClient?.() ?? this.staticWeb;
    if (!candidate || typeof candidate.search !== 'function') {
      return null;
    }
    if (this.cachedScout && this.cachedScoutWeb === candidate) {
      return this.cachedScout;
    }
    this.cachedScoutWeb = candidate;
    this.cachedScout = new WebScout({
      web: candidate,
      store: this.store,
      maxResults: 8,
    });
    return this.cachedScout;
  }

  private resolveGraceMinutes(input: { graceMinutes?: number | null; metadata?: Record<string, unknown> }): number {
    const candidate = input.graceMinutes ?? input.metadata?.graceMinutes;
    const num = Number(candidate);
    if (Number.isFinite(num) && num >= 0) {
      return Math.min(180, Math.trunc(num));
    }
    return this.config.defaultGraceMinutes;
  }

  createMemo(input: CreateMemoInput | HubMemoCreateInput): MemoRecord {
    return this.createMemoWithIdempotency(input as CreateMemoInput).memo;
  }

  createMemoWithIdempotency(input: CreateMemoInput): CreateMemoResult {
    const current = this.now();
    const nowMs = current.getTime();
    const prepared: CreateMemoInput = {
      ...input,
      roomKey: canonicalizeWechatRoomKey(String(input.roomKey || '')),
    };
    const metadata: Record<string, unknown> = { ...(input.metadata ?? {}) };
    const graceMinutes = this.resolveGraceMinutes(input);
    const graceMs = graceMinutes * 60_000;
    const checkPast = (input.status ?? 'active') === 'active';

    const normalizedStart = normalizeOptionalUtcIso(prepared.windowStart, 'windowStart');
    const normalizedEnd = normalizeOptionalUtcIso(prepared.windowEnd, 'windowEnd');
    const normalizedTarget = normalizeOptionalUtcIso(prepared.targetAt, 'targetAt');
    const normalizedRandomFire = normalizeOptionalUtcIso(prepared.randomFireAt, 'randomFireAt');
    const normalizedExpires = normalizeOptionalUtcIso(prepared.expiresAt, 'expiresAt');
    const normalizedNextCheck = normalizeOptionalUtcIso(prepared.nextCheckAt, 'nextCheckAt');

    prepared.windowStart = normalizedStart;
    prepared.windowEnd = normalizedEnd;
    prepared.targetAt = normalizedTarget;
    prepared.randomFireAt = normalizedRandomFire;
    prepared.expiresAt = normalizedExpires;
    prepared.nextCheckAt = normalizedNextCheck;

    let deferredByQuietHoursTo: string | undefined;

    if (input.kind === 'time_nudge') {
      const explicitDirect =
        input.intent !== 'ambient' &&
        (Boolean(input.targetChatId) || isWechatRoomKey(input.roomKey));
      const explicitUserExpires = Boolean(normalizedExpires);
      if (explicitUserExpires) {
        metadata.explicitExpiresAt = true;
      }

      let inferredTimeMode: MemoTimeMode;
      if (input.timeMode === 'exact' || input.timeMode === 'window') {
        inferredTimeMode = input.timeMode;
      } else if (normalizedTarget) {
        inferredTimeMode = 'exact';
      } else if (
        explicitDirect &&
        !normalizedRandomFire &&
        normalizedStart &&
        normalizedEnd &&
        Date.parse(normalizedEnd) - Date.parse(normalizedStart) <= 10 * 60_000
      ) {
        inferredTimeMode = 'exact';
      } else {
        inferredTimeMode = 'window';
      }
      prepared.timeMode = inferredTimeMode;

      if (inferredTimeMode === 'exact') {
        const effectiveTarget = normalizedTarget ?? normalizedRandomFire ?? normalizedStart;
        if (!effectiveTarget) {
          throw new TypeError('time_nudge exact memo requires targetAt or windowStart');
        }
        const targetMs = Date.parse(effectiveTarget);
        if (checkPast && targetMs < nowMs) {
          throw new RangeError(`targetAt (${effectiveTarget}) is already in the past`);
        }
        if (normalizedEnd && checkPast && Date.parse(normalizedEnd) <= nowMs) {
          throw new RangeError(`windowEnd (${normalizedEnd}) is already in the past`);
        }
        if (normalizedExpires && checkPast && Date.parse(normalizedExpires) <= nowMs) {
          throw new RangeError(`expiresAt (${normalizedExpires}) is already in the past`);
        }
        prepared.targetAt = effectiveTarget;
        prepared.randomFireAt = effectiveTarget;
        prepared.windowStart = normalizedStart ?? effectiveTarget;
        prepared.windowEnd = normalizedEnd ?? effectiveTarget;
        const baseEndMs = Math.max(Date.parse(prepared.windowEnd), targetMs);
        prepared.expiresAt =
          normalizedExpires ?? new Date(Math.max(baseEndMs, targetMs + graceMs)).toISOString();
        prepared.nextCheckAt =
          normalizedNextCheck && Date.parse(normalizedNextCheck) >= targetMs
            ? normalizedNextCheck
            : effectiveTarget;
      } else {
        if (!prepared.randomFireAt) {
          if (!prepared.windowStart) {
            throw new TypeError('time_nudge memo requires windowStart and windowEnd');
          }
          const startMs = Date.parse(prepared.windowStart);
          let endMs = prepared.windowEnd ? Date.parse(prepared.windowEnd) : NaN;
          if (
            explicitDirect &&
            Number.isFinite(startMs) &&
            (!Number.isFinite(endMs) || endMs <= startMs)
          ) {
            endMs = startMs + 30 * 60_000;
            prepared.windowEnd = new Date(endMs).toISOString();
          }
          if (!prepared.windowEnd) {
            throw new TypeError('time_nudge memo requires windowStart and windowEnd');
          }
          endMs = Date.parse(prepared.windowEnd);
          if (endMs <= startMs) {
            throw new RangeError('windowEnd must be strictly after windowStart');
          }
          if (checkPast && endMs <= nowMs) {
            throw new RangeError(`windowEnd (${prepared.windowEnd}) is already in the past`);
          }
          const effectiveStartMs = Math.max(startMs, nowMs);
          if (effectiveStartMs >= endMs) {
            throw new RangeError(`windowEnd (${prepared.windowEnd}) is already in the past`);
          }
          prepared.randomFireAt = pickRandomFireAt(
            new Date(effectiveStartMs),
            new Date(endMs),
            this.rng,
            this.config.tickIntervalMs,
          );
        } else {
          if (prepared.windowEnd && checkPast && Date.parse(prepared.windowEnd) <= nowMs) {
            throw new RangeError(`windowEnd (${prepared.windowEnd}) is already in the past`);
          }
        }
        if (normalizedExpires && checkPast && Date.parse(normalizedExpires) <= nowMs) {
          throw new RangeError(`expiresAt (${normalizedExpires}) is already in the past`);
        }
        if (!prepared.expiresAt && prepared.windowEnd) {
          const endMs = Date.parse(prepared.windowEnd);
          const fireMs = prepared.randomFireAt ? Date.parse(prepared.randomFireAt) : endMs;
          const intent = input.intent === 'ambient' ? 'ambient' : 'explicit';
          prepared.expiresAt =
            intent === 'explicit'
              ? new Date(Math.max(endMs, fireMs + graceMs)).toISOString()
              : prepared.windowEnd;
        }
        const fireFloorMs = prepared.randomFireAt
          ? Date.parse(prepared.randomFireAt)
          : prepared.windowStart
            ? Date.parse(prepared.windowStart)
            : NaN;
        prepared.nextCheckAt =
          normalizedNextCheck &&
          (!Number.isFinite(fireFloorMs) || Date.parse(normalizedNextCheck) >= fireFloorMs)
            ? normalizedNextCheck
            : prepared.randomFireAt;
      }

      const chatId = resolveWechatChatId({
        roomKey: prepared.roomKey,
        targetChatId: prepared.targetChatId ?? null,
      });
      deferredByQuietHoursTo = computeGroupQuietHoursDeferral(
        chatId,
        prepared.windowStart ?? prepared.targetAt ?? null,
        prepared.windowEnd ?? prepared.targetAt ?? null,
      );
      if (deferredByQuietHoursTo) {
        metadata.deferredByQuietHoursTo = deferredByQuietHoursTo;
      }
      metadata.graceMinutes = graceMinutes;
    } else if (input.kind === 'news_followup') {
      const interval = clampNumber(
        Number(input.intervalHours) || this.config.newsDefaultIntervalHours,
        6,
        12,
      );
      prepared.intervalHours = interval;
      const maxExpiryIso = addHoursIso(current, this.config.newsMaxDays * 24);
      if (!prepared.expiresAt || Date.parse(prepared.expiresAt) > Date.parse(maxExpiryIso)) {
        prepared.expiresAt = maxExpiryIso;
      } else if (checkPast && Date.parse(prepared.expiresAt) <= nowMs) {
        throw new RangeError(`expiresAt (${prepared.expiresAt}) is already in the past`);
      }
      if (!prepared.nextCheckAt) {
        prepared.nextCheckAt = addHoursIso(current, interval);
      }
    } else if (input.kind === 'long_watch') {
      const interval = clampNumber(
        Number(input.intervalHours) || this.config.longWatchDefaultIntervalHours,
        72,
        168,
      );
      prepared.intervalHours = interval;
      if (prepared.expiresAt && checkPast && Date.parse(prepared.expiresAt) <= nowMs) {
        throw new RangeError(`expiresAt (${prepared.expiresAt}) is already in the past`);
      }
      if (!prepared.nextCheckAt) {
        prepared.nextCheckAt = addHoursIso(current, interval);
      }
    }

    prepared.metadata = metadata;
    const result = this.store.createMemoWithIdempotency(prepared, {
      maxActivePerRoom: this.config.maxActivePerRoom,
      maxExplicitActivePerRoom: this.config.maxExplicitActivePerRoom,
      now: current,
    });
    if (deferredByQuietHoursTo) {
      result.deferredByQuietHoursTo = deferredByQuietHoursTo;
    }
    this.scheduleNextWakeup();
    return result;
  }

  createPlan(input: CreateMemoPlanInput): CreatePlanResult {
    const current = this.now();
    const result = this.store.createPlanWithOccurrence(input, {
      now: current,
      rng: this.rng,
      tickIntervalMs: this.config.tickIntervalMs,
    });
    const chatId = resolveWechatChatId({
      roomKey: result.plan.roomKey,
      targetChatId: result.plan.targetChatId,
    });
    const deferredByQuietHoursTo = result.occurrence
      ? computeGroupQuietHoursDeferral(
          chatId,
          result.occurrence.windowStart ?? result.occurrence.targetAt ?? null,
          result.occurrence.windowEnd ?? result.occurrence.targetAt ?? null,
        )
      : undefined;
    this.logger.info?.('memo.plan_created', {
      planId: result.plan.id,
      roomKey: result.plan.roomKey,
      scheduleKind: result.plan.scheduleKind,
      nextDueAt: result.plan.nextDueAt,
      occurrenceId: result.occurrence?.id ?? null,
    });
    this.scheduleNextWakeup();
    return {
      ...result,
      ...(deferredByQuietHoursTo ? { deferredByQuietHoursTo } : {}),
    };
  }

  listPlans(filter: ListPlansFilter = {}): MemoPlanRecord[] {
    return this.store.listPlans(filter);
  }

  getPlan(planId: string): MemoPlanRecord | null {
    return this.store.getPlan(planId);
  }

  getMemo(memoId: string): MemoRecord | null {
    return this.store.getMemo(memoId);
  }

  pausePlan(planId: string, options: PlanActionScopeOptions = {}): MemoPlanRecord | null {
    const plan = this.store.pausePlan(planId, {
      reason: options.reason,
      until: options.until,
      roomKey: options.roomKey,
      allowCrossRoom: options.allowCrossRoom ?? true,
      now: this.now(),
    });
    if (plan) {
      this.logger.info?.('memo.plan_paused', {
        planId: plan.id,
        pausedUntil: plan.pausedUntil,
        revision: plan.revision,
      });
      this.scheduleNextWakeup();
    }
    return plan;
  }

  resumePlan(planId: string, options: PlanActionScopeOptions = {}): MemoPlanRecord | null {
    const res = this.store.resumePlan(planId, {
      roomKey: options.roomKey,
      allowCrossRoom: options.allowCrossRoom ?? true,
      now: this.now(),
      rng: this.rng,
      tickIntervalMs: this.config.tickIntervalMs,
    });
    if (res) {
      this.logger.info?.('memo.plan_resumed', {
        planId: res.plan.id,
        nextDueAt: res.plan.nextDueAt,
        occurrenceId: res.occurrence?.id ?? null,
        revision: res.plan.revision,
      });
      this.scheduleNextWakeup();
      return res.plan;
    }
    return null;
  }

  skipPlan(planId: string, options: PlanActionScopeOptions = {}): MemoPlanRecord | null {
    const res = this.store.skipPlan(planId, {
      reason: options.reason,
      date: options.date,
      roomKey: options.roomKey,
      allowCrossRoom: options.allowCrossRoom ?? true,
      now: this.now(),
      rng: this.rng,
      tickIntervalMs: this.config.tickIntervalMs,
    });
    if (res) {
      this.logger.info?.('memo.plan_skipped', {
        planId: res.plan.id,
        nextDueAt: res.plan.nextDueAt,
        occurrenceId: res.occurrence?.id ?? null,
        revision: res.plan.revision,
      });
      this.scheduleNextWakeup();
      return res.plan;
    }
    return null;
  }

  cancelPlan(planId: string, options: PlanActionScopeOptions = {}): MemoPlanRecord | null {
    const plan = this.store.cancelPlan(planId, {
      reason: options.reason,
      roomKey: options.roomKey,
      allowCrossRoom: options.allowCrossRoom ?? true,
      now: this.now(),
    });
    if (plan) {
      this.logger.info?.('memo.plan_cancelled', {
        planId: plan.id,
        revision: plan.revision,
      });
      this.scheduleNextWakeup();
    }
    return plan;
  }

  updatePlanSchedule(
    planId: string,
    input: PlanScheduleUpdateInput,
  ): { plan: MemoPlanRecord; occurrence: MemoRecord | null } | null {
    const existing = this.store.getPlan(planId);
    if (!existing) return null;
    const allowCrossRoom = input.allowCrossRoom ?? true;
    const reqRoom =
      typeof input.roomKey === 'string' && input.roomKey.trim()
        ? canonicalizeWechatRoomKey(input.roomKey)
        : null;
    if (allowCrossRoom) {
      if (reqRoom && existing.roomKey !== reqRoom) return null;
    } else {
      if (!reqRoom || existing.roomKey !== reqRoom) return null;
    }
    const current = this.now();

    let res: { plan: MemoPlanRecord; occurrence: MemoRecord | null } | null = null;
    if (input.action === 'set_interval') {
      if (existing.scheduleKind !== 'interval') {
        throw new TypeError('set_interval is only supported for interval plans');
      }
      if (typeof input.everyMinutes !== 'number' || !Number.isFinite(input.everyMinutes)) {
        throw new TypeError('set_interval requires everyMinutes');
      }
      res = this.store.updatePlanSchedule(planId, {
        rule: { ...existing.rule, everyMinutes: input.everyMinutes, intervalMinutes: input.everyMinutes },
        roomKey: input.roomKey,
        allowCrossRoom: input.allowCrossRoom ?? true,
        now: current,
        rng: this.rng,
        tickIntervalMs: this.config.tickIntervalMs,
      });
    } else if (input.action === 'temporary_override') {
      if (existing.scheduleKind !== 'interval') {
        throw new TypeError('temporary_override is only supported for interval plans');
      }
      if (typeof input.everyMinutes !== 'number' || !Number.isFinite(input.everyMinutes)) {
        throw new TypeError('temporary_override requires everyMinutes');
      }
      if (!input.expiresAt) {
        throw new TypeError('temporary_override requires expiresAt');
      }
      const override = normalizeTemporaryOverride(
        {
          everyMinutes: input.everyMinutes,
          expiresAt: input.expiresAt,
          reason: input.reason,
        },
        existing.timezone,
      );
      if (Date.parse(override.expiresAt) <= current.getTime()) {
        throw new RangeError('temporary_override expiresAt must be in the future');
      }
      res = this.store.updatePlanSchedule(planId, {
        override,
        roomKey: input.roomKey,
        allowCrossRoom: input.allowCrossRoom ?? true,
        now: current,
        rng: this.rng,
        tickIntervalMs: this.config.tickIntervalMs,
      });
    } else if (input.action === 'reanchor') {
      res = this.store.updatePlanSchedule(planId, {
        resetStreak: true,
        reanchorFrom: current,
        roomKey: input.roomKey,
        allowCrossRoom: input.allowCrossRoom ?? true,
        now: current,
        rng: this.rng,
        tickIntervalMs: this.config.tickIntervalMs,
      });
    }

    if (res) {
      this.logger.info?.('memo.plan_updated', {
        planId: res.plan.id,
        action: input.action,
        nextDueAt: res.plan.nextDueAt,
        revision: res.plan.revision,
      });
      this.scheduleNextWakeup();
    }
    return res;
  }

  recordPlanDone(
    idOrPlanId: string,
    options: RecordPlanDoneOptions = {},
  ): RecordPlanDoneResult | null {
    const res = this.store.recordPlanDone(idOrPlanId, {
      ...options,
      now: options.now ?? this.now(),
      rng: this.rng,
      tickIntervalMs: this.config.tickIntervalMs,
    });
    if (res) {
      this.logger.info?.('memo.plan_done', {
        planId: res.plan.id,
        factDate: res.fact.factDate,
        nextDueAt: res.plan.nextDueAt,
        occurrenceId: res.occurrence?.id ?? null,
      });
      this.scheduleNextWakeup();
    }
    return res;
  }

  cancelMemo(
    memoId: string,
    reason = 'cancelled',
    options?: CancelMemoOptions & { scope?: 'occurrence' | 'series' },
  ): MemoRecord | null {
    const current = this.now();
    const existing = this.store.getMemo(memoId);
    if (!existing || existing.status !== 'active') return null;

    if (existing.planId && options?.scope === 'series') {
      const plan = this.store.cancelPlan(existing.planId, {
        reason,
        roomKey: options.roomKey,
        allowCrossRoom: options.allowCrossRoom ?? true,
        now: current,
      });
      if (!plan) return null;
      this.scheduleNextWakeup();
      return this.store.getMemo(memoId);
    }

    const res = this.store.skipOccurrenceAtomic(memoId, {
      reason,
      roomKey: options?.roomKey,
      targetSessionId: options?.targetSessionId,
      allowCrossRoom: options?.allowCrossRoom ?? true,
      now: current,
      rng: this.rng,
      tickIntervalMs: this.config.tickIntervalMs,
    });
    if (!res) return null;

    this.scheduleNextWakeup();
    return res.cancelledMemo;
  }

  checkDeliveryEligibility(
    memoId: string,
    planId?: string | null,
    planRevision?: number | null,
  ): MemoEligibilityResult {
    const trimmed = String(memoId || '').trim();
    if (!trimmed) {
      return { eligible: false, reasonCode: 'memo_not_found', detail: 'memoId is required', memoStatus: null };
    }
    const memo = this.store.getMemo(trimmed);
    if (!memo) {
      return { eligible: false, reasonCode: 'memo_not_found', detail: 'memo not found', memoStatus: null };
    }
    if (memo.status !== 'active') {
      return {
        eligible: false,
        reasonCode: `memo_${memo.status}`,
        detail: `memo status is ${memo.status}`,
        memoStatus: memo.status,
      };
    }
    if (
      memo.deliveryStatus === 'sent' ||
      memo.deliveryStatus === 'ignored' ||
      memo.deliveryStatus === 'skipped' ||
      memo.deliveryStatus === 'uncertain' ||
      (memo.deliveryStatus as string | null | undefined) === 'cancelled'
    ) {
      return {
        eligible: false,
        reasonCode: 'memo_already_settled',
        detail: `delivery status is ${memo.deliveryStatus}`,
        memoStatus: memo.status,
      };
    }
    const now = this.now();
    const expiryIso = memo.expiresAt ?? (memo.kind === 'time_nudge' ? memo.windowEnd : null);
    if (expiryIso) {
      const expiryMs = Date.parse(expiryIso);
      if (Number.isFinite(expiryMs) && now.getTime() >= expiryMs) {
        return {
          eligible: false,
          reasonCode: 'memo_expired',
          detail: 'memo expired before delivery',
          memoStatus: memo.status,
        };
      }
    }
    const normalizedPlanId =
      planId === undefined
        ? undefined
        : typeof planId === 'string' && planId.trim()
          ? planId.trim()
          : null;
    if (normalizedPlanId !== undefined && normalizedPlanId !== (memo.planId ?? null)) {
      return {
        eligible: false,
        reasonCode: 'plan_id_mismatch',
        detail: `expected planId ${memo.planId ?? 'null'}, received ${normalizedPlanId ?? 'null'}`,
        memoStatus: memo.status,
        planStatus: null,
      };
    }
    const effectivePlanId = memo.planId ?? null;
    if (effectivePlanId) {
      const plan = this.store.getPlan(effectivePlanId);
      if (!plan) {
        return {
          eligible: false,
          reasonCode: 'plan_not_found',
          detail: 'plan not found',
          memoStatus: memo.status,
          planStatus: null,
        };
      }
      if (plan.status !== 'active') {
        return {
          eligible: false,
          reasonCode: `plan_${plan.status}`,
          detail: `plan status is ${plan.status}`,
          memoStatus: memo.status,
          planStatus: plan.status,
          currentPlanRevision: plan.revision,
        };
      }
      if (plan.pausedUntil && Date.parse(plan.pausedUntil) > now.getTime()) {
        return {
          eligible: false,
          reasonCode: 'plan_paused',
          detail: `plan paused until ${plan.pausedUntil}`,
          memoStatus: memo.status,
          planStatus: plan.status,
          currentPlanRevision: plan.revision,
        };
      }
      const expectedRev = planRevision ?? memo.planRevision ?? null;
      if (typeof expectedRev === 'number' && expectedRev !== plan.revision) {
        return {
          eligible: false,
          reasonCode: 'plan_revision_mismatch',
          detail: `expected revision ${expectedRev}, current ${plan.revision}`,
          memoStatus: memo.status,
          planStatus: plan.status,
          currentPlanRevision: plan.revision,
        };
      }
      const localToday = formatLocalDateKey(now, plan.timezone);
      const skipFact = this.store.hasFact(plan.id, localToday, ['skip'], now);
      const fact =
        skipFact ??
        ((plan.scheduleKind === 'daily' || plan.scheduleKind === 'weekly') &&
        plan.rule.skipIfDone !== false
          ? this.store.hasFact(plan.id, localToday, ['done'], now)
          : null);
      if (fact) {
        return {
          eligible: false,
          reasonCode: fact.factKind === 'skip' ? 'fact_skip' : 'fact_done',
          detail:
            fact.note ??
            (fact.factKind === 'skip' ? 'skipped today' : 'already completed today'),
          memoStatus: memo.status,
          planStatus: plan.status,
          currentPlanRevision: plan.revision,
        };
      }
      return {
        eligible: true,
        memoStatus: memo.status,
        planStatus: plan.status,
        currentPlanRevision: plan.revision,
      };
    }

    return {
      eligible: true,
      memoStatus: memo.status,
      planStatus: null,
      currentPlanRevision: null,
    };
  }

  async handleDeliveryOutcome(input: MemoDeliveryOutcomeInput): Promise<void> {
    if (this.stopped || this.abortSignal?.aborted) {
      throw new Error('memo_engine_disposed_retryable');
    }
    const memoId = typeof input.memoId === 'string' ? input.memoId.trim() : '';
    if (!memoId) return;
    const memo = this.store.getMemo(memoId);
    if (!memo) return;
    const canReconcileUncertain =
      input.outcome === 'sent' &&
      memo.status === 'fired' &&
      memo.deliveryStatus === 'uncertain';
    if (memo.status !== 'active' && !canReconcileUncertain) {
      this.logger.info?.('memo.delivery_outcome_ignored', {
        memoId,
        status: memo.status,
        deliveryStatus: memo.deliveryStatus ?? null,
        outcome: input.outcome,
      });
      return;
    }

    const runGen = this.generation;
    const pendingAlerts: PendingOwnerAlert[] = [];
    await this.inRoom(memo.roomKey, () =>
      this.applyDeliveryOutcomeInRoom(memoId, input, runGen, pendingAlerts, 'async_receipt'),
    );
    if (!this.isStaleRun(runGen)) {
      this.flushPendingAlerts(pendingAlerts);
    }
  }

  private async applyDeliveryOutcomeInRoom(
    memoId: string,
    input: MemoDeliveryOutcomeInput,
    runGen: number,
    pendingAlerts: PendingOwnerAlert[],
    source: DeliveryOutcomeSource,
    syncMetadataPatch?: Record<string, unknown>,
  ): Promise<void> {
    if (this.isStaleRun(runGen)) {
      throw new Error('memo_engine_disposed_retryable');
    }
    const latest = this.store.getMemo(memoId);
    if (!latest) return;

    const isUncertainReconcile =
      input.outcome === 'sent' &&
      latest.status === 'fired' &&
      latest.deliveryStatus === 'uncertain';
    if (latest.status !== 'active' && !isUncertainReconcile) {
      this.logger.info?.('memo.delivery_outcome_ignored', {
        memoId: latest.id,
        status: latest.status,
        deliveryStatus: latest.deliveryStatus ?? null,
        outcome: input.outcome,
      });
      return;
    }

    const identityCheck = validateDeliveryReceiptIdentity(latest, input, source);
    if (!identityCheck.ok) {
      this.logger.warn?.('memo.delivery_outcome_stale', {
        memoId: latest.id,
        reason: identityCheck.reason,
        source,
        hasPendingDispatch: extractPendingDispatchToken(latest.metadata) !== null,
        expectedPlanId: latest.planId ?? null,
        receivedPlanId: input.planId ?? null,
        expectedOccurrenceSeq: latest.occurrenceSeq ?? null,
        receivedOccurrenceSeq: input.occurrenceSeq ?? null,
        expectedPlanRevision: latest.planRevision ?? null,
        receivedPlanRevision: input.planRevision ?? null,
        expectedWechatJobId: latest.wechatJobId ?? null,
        receivedWechatJobId: input.jobId ?? null,
        expectedRoomKey: latest.roomKey,
        receivedRoomKey: input.roomKey ?? null,
        receivedDeliveryKey: input.deliveryKey ?? null,
        outcome: input.outcome,
      });
      return;
    }

    const expectedIdentity = buildExpectedIdentity(input);
    const rawTime =
      typeof input.occurredAt === 'string' && input.occurredAt.trim()
        ? input.occurredAt
        : typeof input.at === 'string' && input.at.trim()
          ? input.at
          : null;
    const current = rawTime ? new Date(parseTimestampToUtcIso(rawTime)) : this.now();
    const nowIso = current.toISOString();
    const intent = memoIntent(latest);
    const chatId = resolveWechatChatId(latest);
    const rawPending = latest.metadata?.pendingCandidate as
      | Partial<NonNullable<ScoutOutcome['topCandidate']>>
      | null
      | undefined;
    const candidate =
      rawPending &&
      typeof rawPending.url === 'string' &&
      rawPending.url &&
      typeof rawPending.title === 'string' &&
      rawPending.title
        ? (rawPending as NonNullable<ScoutOutcome['topCandidate']>)
        : null;

    const extra = input as MemoDeliveryOutcomeInput & { retryable?: boolean };
    const outcome = input.outcome;
    const jobId =
      typeof input.jobId === 'number' && Number.isInteger(input.jobId) && input.jobId > 0
        ? input.jobId
        : (latest.wechatJobId ?? null);

    const queuedStreak =
      typeof latest.metadata?.queuedUnansweredStreak === 'number'
        ? Math.trunc(latest.metadata.queuedUnansweredStreak)
        : undefined;
    const queuedObservedSeq =
      typeof latest.metadata?.queuedObservedSeq === 'number'
        ? Math.trunc(latest.metadata.queuedObservedSeq)
        : undefined;
    const streakPlanPatch =
      queuedObservedSeq !== undefined ? { unansweredCountedForSeq: queuedObservedSeq } : undefined;

    if (outcome === 'queued' || outcome === 'awaiting_confirmation') {
      const rc = input.reasonCode ?? input.detail ?? outcome;
      const isDraft = outcome === 'awaiting_confirmation' || rc === 'staged_draft';
      this.store.updateMemoSchedule(latest.id, {
        deliveryStatus: isDraft ? 'awaiting_confirmation' : 'queued',
        wechatJobId: jobId,
        reasonCode: isDraft ? 'staged_draft' : rc,
        resultSummary: input.detail ?? (isDraft ? 'staged_draft' : rc),
        ...(isDraft ? { nextCheckAt: null } : {}),
        ...(jobId !== null ? { metadata: { pendingDispatch: null } } : {}),
        onlyIfActive: true,
        expectedPlanId: latest.planId ?? null,
        expectedOccurrenceSeq: latest.occurrenceSeq ?? null,
        expectedPlanRevision: latest.planRevision ?? null,
        now: current,
      });
      this.scheduleNextWakeup();
      return;
    }

    if (outcome === 'sent') {
      if (isUncertainReconcile) {
        const reconciled = this.store.settleOccurrenceAndAdvancePlan({
          memoId: latest.id,
          status: candidate ? 'completed' : 'fired',
          deliveryStatus: 'sent',
          wechatJobId: jobId,
          reasonCode: input.reasonCode ?? 'sent',
          resultSummary: input.detail ?? latest.resultSummary ?? `fired_wechat_session:${nowIso}`,
          current,
          ambient: intent === 'ambient',
          recordBudget: intent === 'ambient',
          channel: chatId ? 'wechat' : 'room',
          budgetSummary: latest.title || latest.basis,
          candidate: candidate ?? undefined,
          metadataPatch: { pendingCandidate: null },
          advancePlan: false,
          allowUncertainToSent: true,
          ...expectedIdentity,
        });
        if (reconciled.settled) {
          this.logger.info?.('memo.delivery_uncertain_reconciled', {
            memoId: latest.id,
            planId: latest.planId ?? null,
            outcome: 'sent',
          });
        }
        return;
      }

      const sessionId =
        input.sessionId ??
        (typeof latest.metadata?.queuedSessionId === 'string'
          ? latest.metadata.queuedSessionId
          : latest.targetSessionId);
      const event = this.buildMemoEvent(latest, {
        eventType: candidate ? `memo.${latest.kind}.matched` : 'memo.time_nudge.due',
        nowIso,
        summary: candidate
          ? `${latest.title}: ${candidate.title} (${candidate.url})`
          : latest.title || latest.basis,
        rawUrl: candidate?.url,
        extraPayload: {
          randomFireAt: latest.randomFireAt,
          windowStart: latest.windowStart,
          windowEnd: latest.windowEnd,
          wechatPingSent: Boolean(chatId),
          wechatSessionQueued: Boolean(chatId),
          ...(chatId
            ? {
                handledByWechatSession: true,
                ...(sessionId ? { handledSessionId: sessionId } : {}),
              }
            : {}),
          ...(candidate
            ? {
                matchedTitle: candidate.title,
                matchedUrl: candidate.url,
                matchedSnippet: candidate.snippet,
                matchedDomain: candidate.domain,
                publishedAt: candidate.publishedAt,
                reasons: candidate.reasons,
                acceptCriteria: latest.acceptCriteria,
              }
            : {}),
        },
      });
      await this.watcher.ingest(event).catch(() => null);
      if (this.isStaleRun(runGen)) {
        throw new Error('memo_engine_disposed_retryable');
      }

      const finalStatus = candidate ? 'completed' : 'fired';
      const settled = this.store.confirmDelivery(latest, {
        current,
        status: finalStatus,
        ambient: intent === 'ambient',
        channel: chatId ? 'wechat' : 'room',
        summary: event.summary,
        resultSummary: input.detail ?? `fired_wechat_session:${nowIso}`,
        candidate: candidate ?? undefined,
        wechatPingSent: Boolean(chatId),
        deliveryStatus: 'sent',
        wechatJobId: jobId,
        reasonCode: input.reasonCode ?? 'sent',
        unansweredStreak: queuedStreak,
        planMetadataPatch: streakPlanPatch,
        ...expectedIdentity,
        rng: this.rng,
        tickIntervalMs: this.config.tickIntervalMs,
      });
      if (!settled.settled) {
        this.logger.warn?.('memo.delivery_outcome_stale', {
          memoId: latest.id,
          reason: 'settlement_identity_changed',
          outcome: 'sent',
        });
        return;
      }
      this.logger.info?.('memo.delivery_outcome', {
        memoId: latest.id,
        planId: latest.planId ?? null,
        outcome: 'sent',
        status: finalStatus,
        nextOccurrenceId: settled.nextOccurrence?.id ?? null,
      });
      this.scheduleNextWakeup();
      return;
    }

    if (outcome === 'ignored') {
      const settled = this.store.settleOccurrenceAndAdvancePlan({
        memoId: latest.id,
        status: 'completed',
        deliveryStatus: 'ignored',
        wechatJobId: jobId,
        reasonCode: input.reasonCode ?? 'already_addressed',
        resultSummary: input.detail ?? 'already_addressed',
        current,
        metadataPatch: { pendingCandidate: null },
        advancePlan: true,
        markCompleted: true,
        unansweredStreak: 0,
        ...expectedIdentity,
        rng: this.rng,
        tickIntervalMs: this.config.tickIntervalMs,
      });
      if (!settled.settled) return;
      this.logger.info?.('memo.delivery_outcome', {
        memoId: latest.id,
        planId: latest.planId ?? null,
        outcome: 'ignored',
        nextOccurrenceId: settled.nextOccurrence?.id ?? null,
      });
      this.scheduleNextWakeup();
      return;
    }

    if (outcome === 'uncertain') {
      const settled = this.store.settleOccurrenceAndAdvancePlan({
        memoId: latest.id,
        status: 'fired',
        deliveryStatus: 'uncertain',
        wechatJobId: jobId,
        reasonCode: input.reasonCode ?? 'delivery_uncertain',
        resultSummary: input.detail ?? 'delivery_uncertain',
        current,
        advancePlan: true,
        markTriggered: false,
        ...expectedIdentity,
        rng: this.rng,
        tickIntervalMs: this.config.tickIntervalMs,
      });
      if (!settled.settled) return;
      this.logger.warn?.('memo.delivery_uncertain', {
        memoId: latest.id,
        roomKey: latest.roomKey,
        planId: latest.planId ?? null,
        detail: input.detail ?? 'delivery_uncertain',
        nextOccurrenceId: settled.nextOccurrence?.id ?? null,
      });
      pendingAlerts.push({
        memo: latest,
        code: 'delivery_uncertain',
        message: '发送结果不确定，已停止自动重试。',
      });
      this.scheduleNextWakeup();
      return;
    }

    if (outcome === 'skipped') {
      const rc = input.reasonCode ?? input.detail ?? 'skipped';
      if (rc === 'staged_draft') {
        this.store.updateMemoSchedule(latest.id, {
          deliveryStatus: 'awaiting_confirmation',
          wechatJobId: jobId,
          reasonCode: 'staged_draft',
          resultSummary: 'staged_draft',
          nextCheckAt: null,
          ...(jobId !== null ? { metadata: { pendingDispatch: null } } : {}),
          onlyIfActive: true,
          expectedPlanId: latest.planId ?? null,
          expectedOccurrenceSeq: latest.occurrenceSeq ?? null,
          expectedPlanRevision: latest.planRevision ?? null,
          now: current,
        });
        this.scheduleNextWakeup();
        return;
      }
      if (TRANSIENT_SKIP_REASONS.has(rc)) {
        const jitter = 1 + Math.floor(clampNumber(this.rng(), 0, 0.999999) * 15);
        const nextDeferAt =
          rc === 'quiet_hours'
            ? (quietHoursEnd(current, jitter) ?? new Date(current.getTime() + 120_000))
            : new Date(current.getTime() + 120_000);
        let extendedExpiresAt: string | undefined;
        const explicitCustomExpiry = latest.metadata?.explicitExpiresAt === true;
        if (
          rc === 'quiet_hours' &&
          intent === 'explicit' &&
          !explicitCustomExpiry &&
          chatId?.endsWith('@chatroom') &&
          isEarlyMorningBeforeQuietEnd(current)
        ) {
          const existingExpiryMs = latest.expiresAt ? Date.parse(latest.expiresAt) : NaN;
          const floorMs = nextDeferAt.getTime() + 25 * 60_000;
          const targetExpiryMs = Number.isFinite(existingExpiryMs)
            ? Math.max(existingExpiryMs, floorMs)
            : floorMs;
          extendedExpiresAt = new Date(targetExpiryMs).toISOString();
        }
        const effectiveExpiryIso =
          extendedExpiresAt ??
          latest.expiresAt ??
          (latest.kind === 'time_nudge' ? latest.windowEnd : null);
        const effectiveExpiryMs = effectiveExpiryIso ? Date.parse(effectiveExpiryIso) : NaN;
        if (Number.isFinite(effectiveExpiryMs) && current.getTime() >= effectiveExpiryMs) {
          const settled = this.store.settleOccurrenceAndAdvancePlan({
            memoId: latest.id,
            status: 'expired',
            deliveryStatus: 'skipped',
            wechatJobId: null,
            reasonCode: rc,
            resultSummary: input.detail ?? rc,
            current,
            metadataPatch: { pendingCandidate: null },
            advancePlan: true,
            ...expectedIdentity,
            rng: this.rng,
            tickIntervalMs: this.config.tickIntervalMs,
          });
          if (!settled.settled) return;
          if (intent === 'explicit') {
            pendingAlerts.push({
              memo: latest,
              code: rc,
              message: '提醒在发送前已超过有效期。',
            });
          }
          this.scheduleNextWakeup();
          return;
        }
        const releasedJobIds = appendReleasedWechatJobId(latest.metadata, jobId);
        const cleared = this.store.updateMemoSchedule(latest.id, {
          deliveryStatus: null,
          wechatJobId: null,
          reasonCode: rc,
          metadata: {
            ...(syncMetadataPatch ?? {}),
            pendingDispatch: null,
            ...(releasedJobIds.length > 0 ? { releasedWechatJobIds: releasedJobIds } : {}),
          },
          onlyIfActive: true,
          expectedPlanId: latest.planId ?? null,
          expectedOccurrenceSeq: latest.occurrenceSeq ?? null,
          expectedPlanRevision: latest.planRevision ?? null,
          now: current,
        });
        if (cleared) {
          this.defer(cleared, current, rc, nextDeferAt, { expiresAt: extendedExpiresAt });
          this.scheduleNextWakeup();
        }
        return;
      }
      if (rc === 'fact_done' || rc === 'fact_skip' || rc === 'already_addressed') {
        const settled = this.store.settleOccurrenceAndAdvancePlan({
          memoId: latest.id,
          status: 'completed',
          deliveryStatus: 'skipped',
          wechatJobId: jobId,
          reasonCode: rc,
          resultSummary: input.detail ?? rc,
          current,
          metadataPatch: { pendingCandidate: null },
          advancePlan: true,
          markCompleted: true,
          unansweredStreak: 0,
          ...expectedIdentity,
          rng: this.rng,
          tickIntervalMs: this.config.tickIntervalMs,
        });
        if (!settled.settled) return;
      } else if (rc === 'memo_expired' || rc === 'draft_expired_unconfirmed') {
        const settled = this.store.settleOccurrenceAndAdvancePlan({
          memoId: latest.id,
          status: 'expired',
          deliveryStatus: 'skipped',
          wechatJobId: null,
          reasonCode: rc,
          resultSummary: input.detail ?? rc,
          current,
          metadataPatch: { pendingCandidate: null },
          advancePlan: true,
          ...expectedIdentity,
          rng: this.rng,
          tickIntervalMs: this.config.tickIntervalMs,
        });
        if (!settled.settled) return;
        if (intent === 'explicit') {
          pendingAlerts.push({
            memo: latest,
            code: rc,
            message:
              rc === 'draft_expired_unconfirmed'
                ? '草稿提醒在有效期内未确认发送，已过期。'
                : '提醒在发送前已超过有效期。',
          });
        }
      } else {
        const settled = this.store.settleOccurrenceAndAdvancePlan({
          memoId: latest.id,
          status: 'torn',
          deliveryStatus: 'skipped',
          wechatJobId: jobId,
          reasonCode: rc,
          resultSummary: input.detail ?? rc,
          current,
          advancePlan: Boolean(latest.planId),
          ...expectedIdentity,
          rng: this.rng,
          tickIntervalMs: this.config.tickIntervalMs,
        });
        if (!settled.settled) return;
      }
      this.scheduleNextWakeup();
      return;
    }

    if (outcome === 'failed') {
      const retryable =
        extra.retryable !== false &&
        input.reasonCode !== 'non_retryable' &&
        input.reasonCode !== 'memo_expired' &&
        input.reasonCode !== 'chat_not_found';
      const expiryIso = latest.expiresAt ?? (latest.kind === 'time_nudge' ? latest.windowEnd : null);
      const expiryMs = expiryIso ? Date.parse(expiryIso) : NaN;
      if (retryable && (!Number.isFinite(expiryMs) || current.getTime() < expiryMs)) {
        const releasedJobIds = appendReleasedWechatJobId(latest.metadata, jobId);
        const updated = this.store.updateMemoSchedule(latest.id, {
          deliveryStatus: 'failed',
          wechatJobId: null,
          reasonCode: input.reasonCode ?? 'delivery_failed_retry',
          metadata: {
            pendingDispatch: null,
            ...(releasedJobIds.length > 0 ? { releasedWechatJobIds: releasedJobIds } : {}),
          },
          onlyIfActive: true,
          expectedPlanId: latest.planId ?? null,
          expectedOccurrenceSeq: latest.occurrenceSeq ?? null,
          expectedPlanRevision: latest.planRevision ?? null,
          now: current,
        });
        if (!updated) return;
        this.defer(
          updated,
          current,
          input.reasonCode ?? 'wechat_delivery_failed',
          new Date(current.getTime() + 120_000),
        );
        this.scheduleNextWakeup();
        return;
      }
      const settled = this.store.settleOccurrenceAndAdvancePlan({
        memoId: latest.id,
        status: 'expired',
        deliveryStatus: 'failed',
        wechatJobId: jobId,
        reasonCode: input.reasonCode ?? 'delivery_failed',
        resultSummary: input.detail ?? 'delivery_failed',
        current,
        metadataPatch: { pendingCandidate: null },
        advancePlan: true,
        ...expectedIdentity,
        rng: this.rng,
        tickIntervalMs: this.config.tickIntervalMs,
      });
      if (!settled.settled) return;
      if (intent === 'explicit') {
        pendingAlerts.push({
          memo: latest,
          code: 'delivery_failed',
          message: '提醒发送失败且已超过有效期。',
        });
      }
      this.scheduleNextWakeup();
    }
  }

  private emitThrottledOwnerAlert(
    memo: MemoRecord,
    code: string,
    message: string,
  ): void {
    if (typeof this.hub.emitOwnerAlert !== 'function') return;
    const nowMs = this.now().getTime();
    const memoKey = `${code}:${memo.id}`;
    const lastMemoAlert = this.alertCooldowns.get(memoKey);
    if (lastMemoAlert !== undefined && nowMs - lastMemoAlert < ALERT_THROTTLE_MS) {
      return;
    }
    this.alertCooldowns.set(memoKey, nowMs);
    if (this.alertCooldowns.size > 200) {
      for (const [k, ts] of this.alertCooldowns) {
        if (nowMs - ts >= ALERT_THROTTLE_MS) {
          this.alertCooldowns.delete(k);
        }
      }
    }
    const shortId = memo.id.slice(0, 12);
    void Promise.resolve(
      this.hub.emitOwnerAlert({
        source: 'trigger-memo',
        severity: 'warn',
        code,
        title: `提醒未能发出（便签 ${shortId}）`,
        message,
        roomKey: memo.roomKey,
        memoId: memo.id,
        planId: memo.planId ?? null,
        dedupeKey: `memo:${code}:${memo.id}`,
        metadata: {
          kind: memo.kind,
          deliveryStatus: memo.deliveryStatus ?? null,
          reasonCode: memo.reasonCode ?? code,
        },
      }),
    ).catch(() => false);
  }

  private readonly runTick = (): void => {
    void this.tick(this.abortSignal)
      .catch((err) => {
        this.logger.warn?.('MemoEngine tick failed:', err);
      })
      .finally(() => {
        this.scheduleNextWakeup();
      });
  };

  private scheduleNextWakeup(initial = false): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (!this.started || this.abortSignal?.aborted) {
      this.nextTickAt = undefined;
      return;
    }

    const nowMs = this.now().getTime();
    const fallbackMs = this.config.fallbackHeartbeatMs;
    let delayMs = fallbackMs;

    try {
      const earliestIso = this.store.getEarliestWakeupAt();
      if (earliestIso) {
        const earliestMs = Date.parse(earliestIso);
        if (Number.isFinite(earliestMs)) {
          const delta = earliestMs - nowMs;
          delayMs = delta <= 0 ? (initial ? 10 : 50) : Math.min(fallbackMs, delta);
        }
      }
    } catch {
      delayMs = fallbackMs;
    }

    this.nextTickAt = new Date(nowMs + delayMs).toISOString();
    this.timer = setTimeout(this.runTick, delayMs);
    this.timer.unref?.();
  }

  start(signal?: AbortSignal): void {
    if (this.started) return;
    this.started = true;
    this.stopped = false;
    this.abortSignal = signal;
    this.reconcileActivePlans(this.now());
    this.scheduleNextWakeup(true);
    if (signal) {
      if (signal.aborted) {
        this.stop();
        return;
      }
      signal.addEventListener(
        'abort',
        () => {
          this.stop();
        },
        { once: true },
      );
    }
  }

  stop(): void {
    this.started = false;
    this.stopped = true;
    this.generation += 1;
    this.abortSignal = undefined;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.nextTickAt = undefined;
  }

  reconcileActivePlans(current: Date = this.now()): number {
    const stranded = this.store.listActivePlansWithoutActiveOccurrence();
    let repaired = 0;
    for (const plan of stranded) {
      try {
        const materialized = this.store.materializeNextOccurrenceForActivePlan(plan.id, {
          now: current,
          rng: this.rng,
          tickIntervalMs: this.config.tickIntervalMs,
        });
        if (materialized) {
          repaired += 1;
          this.logger.info?.('memo.plan_reconciled', {
            planId: materialized.plan.id,
            status: materialized.plan.status,
            nextDueAt: materialized.plan.nextDueAt,
            occurrenceId: materialized.occurrence?.id ?? null,
          });
        }
      } catch (err) {
        this.logger.warn?.('memo.plan_reconcile_failed', {
          planId: plan.id,
          error: formatErrorInfo(err),
        });
      }
    }
    return repaired;
  }

  private reconcilePausedPlans(current: Date): void {
    const ready = this.store.listPausedPlansReadyToResume(current);
    for (const plan of ready) {
      try {
        const resumed = this.store.resumePlan(plan.id, {
          roomKey: plan.roomKey,
          allowCrossRoom: true,
          now: current,
          rng: this.rng,
          tickIntervalMs: this.config.tickIntervalMs,
        });
        if (resumed) {
          this.logger.info?.('memo.plan_auto_resumed', {
            planId: resumed.plan.id,
            nextDueAt: resumed.plan.nextDueAt,
          });
        }
      } catch (err) {
        this.logger.warn?.('memo.plan_auto_resume_failed', {
          planId: plan.id,
          error: formatErrorInfo(err),
        });
      }
    }
  }

  async tick(
    signal?: AbortSignal,
  ): Promise<{ polled: number; events: number; results: MemoCheckResult[] }> {
    if (this.inFlight) {
      return { polled: 0, events: 0, results: [] };
    }
    this.inFlight = true;
    const results: MemoCheckResult[] = [];
    let events = 0;
    let tickHadError = false;
    let lastTickError: string | undefined;

    try {
      const runGen = this.generation;
      const current = this.now();
      this.reconcilePausedPlans(current);
      this.reconcileActivePlans(current);

      const due = this.store.listDueMemos(current, 50);
      const roomQueues = new Map<string, MemoRecord[]>();
      for (const memo of due) {
        const list = roomQueues.get(memo.roomKey);
        if (list) {
          list.push(memo);
        } else {
          roomQueues.set(memo.roomKey, [memo]);
        }
      }

      const queues = Array.from(roomQueues.values());
      const concurrency = Math.min(this.config.maxRoomConcurrency, Math.max(1, queues.length));
      let nextQueueIdx = 0;

      const worker = async (): Promise<void> => {
        while (nextQueueIdx < queues.length) {
          if (this.isStaleRun(runGen, signal)) break;
          const idx = nextQueueIdx;
          nextQueueIdx += 1;
          const batch = queues[idx];
          for (const memo of batch) {
            if (this.isStaleRun(runGen, signal)) break;
            try {
              const result = await this.evaluateMemo(memo, {
                force: false,
                forceSend: false,
                signal,
                runGen,
              });
              results.push(result);
              if (result.eventIngested) events += 1;
              if (
                result.reason.startsWith('evaluation_error:') ||
                result.reason === 'evaluation_timeout'
              ) {
                tickHadError = true;
                lastTickError = result.reason;
              }
            } catch (err) {
              const info = formatErrorInfo(err);
              tickHadError = true;
              lastTickError = info.message;
              this.logger.warn?.('memo.eval_unhandled_error', {
                memoId: memo.id,
                roomKey: memo.roomKey,
                error: info,
              });
              results.push({
                memoId: memo.id,
                kind: memo.kind,
                action: 'skipped',
                status: memo.status,
                reason: `evaluation_error:${info.message}`,
              });
            }
          }
        }
      };

      await Promise.all(Array.from({ length: concurrency }, () => worker()));

      if (tickHadError) {
        this.consecutiveErrors = Math.max(1, this.consecutiveErrors + 1);
        this.lastError = lastTickError ?? this.lastError ?? 'memo_evaluation_error';
      } else {
        this.consecutiveErrors = 0;
        this.lastError = undefined;
      }

      if (this.started) {
        this.scheduleNextWakeup();
      } else {
        this.nextTickAt = new Date(this.now().getTime() + this.config.fallbackHeartbeatMs).toISOString();
      }
      return { polled: due.length, events, results };
    } catch (err) {
      this.consecutiveErrors += 1;
      this.lastError = err instanceof Error ? err.message : String(err);
      throw err;
    } finally {
      this.inFlight = false;
    }
  }

  async checkNow(
    memoId: string,
    signalOrOptions?: AbortSignal | { signal?: AbortSignal; forceSend?: boolean },
    options?: { forceSend?: boolean },
  ): Promise<MemoCheckResult> {
    let signal: AbortSignal | undefined;
    let forceSend = options?.forceSend === true;
    if (signalOrOptions instanceof AbortSignal) {
      signal = signalOrOptions;
    } else if (signalOrOptions && typeof signalOrOptions === 'object') {
      signal = signalOrOptions.signal;
      if (signalOrOptions.forceSend === true) {
        forceSend = true;
      }
    }

    const memo = this.store.getMemo(memoId);
    if (!memo) {
      throw new Error(`Memo not found: ${memoId}`);
    }
    if (memo.status !== 'active') {
      return {
        memoId: memo.id,
        kind: memo.kind,
        action: 'skipped',
        status: memo.status,
        reason: `memo_not_active:${memo.status}`,
      };
    }
    return this.evaluateMemo(memo, {
      force: memo.kind !== 'time_nudge',
      forceSend,
      signal,
      runGen: this.generation,
    });
  }

  private async inRoom<T>(roomKey: string, action: () => Promise<T>): Promise<T> {
    const canonicalKey = canonicalizeWechatRoomKey(roomKey);
    const pending = (this.roomChecks.get(canonicalKey) ?? Promise.resolve()).then(action);
    const settled = pending.then(
      () => undefined,
      () => undefined,
    );
    this.roomChecks.set(canonicalKey, settled);
    try {
      return await pending;
    } finally {
      if (this.roomChecks.get(canonicalKey) === settled) this.roomChecks.delete(canonicalKey);
    }
  }

  private async runWithMemoTimeout(
    memo: MemoRecord,
    parentSignal: AbortSignal | undefined,
    runGen: number,
    fn: (signal: AbortSignal) => Promise<MemoCheckResult>,
  ): Promise<MemoCheckResult> {
    const timeoutMs = this.config.memoEvalTimeoutMs;
    const ac = new AbortController();
    const onParentAbort = () => ac.abort(parentSignal?.reason);
    if (parentSignal) {
      if (parentSignal.aborted) {
        ac.abort(parentSignal.reason);
      } else {
        parentSignal.addEventListener('abort', onParentAbort, { once: true });
      }
    }

    let timedOut = false;
    let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
    const timeoutPromise = new Promise<MemoCheckResult>((resolve) => {
      timeoutHandle = setTimeout(() => {
        timedOut = true;
        ac.abort(new Error(`Memo evaluation timed out after ${timeoutMs}ms`));
        this.logger.warn?.('memo.eval_timeout', {
          memoId: memo.id,
          roomKey: memo.roomKey,
          timeoutMs,
        });
        if (!this.isStaleRun(runGen)) {
          const current = this.now();
          this.defer(memo, current, 'evaluation_timeout', new Date(current.getTime() + 120_000));
        }
        resolve({
          memoId: memo.id,
          kind: memo.kind,
          action: 'deferred',
          status: 'active',
          reason: 'evaluation_timeout',
        });
      }, timeoutMs);
      timeoutHandle.unref?.();
    });

    try {
      return await Promise.race([
        fn(ac.signal).catch((err): MemoCheckResult => {
          const info = formatErrorInfo(err);
          if (timedOut || this.isStaleRun(runGen, ac.signal)) {
            return {
              memoId: memo.id,
              kind: memo.kind,
              action: 'skipped',
              status: memo.status,
              reason: 'execution_aborted',
            };
          }
          this.logger.warn?.('memo.eval_error', {
            memoId: memo.id,
            roomKey: memo.roomKey,
            error: info,
          });
          const current = this.now();
          this.defer(memo, current, 'evaluation_error', new Date(current.getTime() + 120_000));
          return {
            memoId: memo.id,
            kind: memo.kind,
            action: 'deferred',
            status: 'active',
            reason: `evaluation_error:${info.message}`,
          };
        }),
        timeoutPromise,
      ]);
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle);
      parentSignal?.removeEventListener('abort', onParentAbort);
    }
  }

  private async evaluateMemo(
    memo: MemoRecord,
    opts: { force: boolean; forceSend?: boolean; signal?: AbortSignal; runGen?: number },
  ): Promise<MemoCheckResult> {
    const runGen = opts.runGen ?? this.generation;
    const pendingAlerts: PendingOwnerAlert[] = [];
    const result = await this.inRoom(memo.roomKey, async () => {
      if (this.isStaleRun(runGen, opts.signal)) {
        return {
          memoId: memo.id,
          kind: memo.kind,
          action: 'skipped' as const,
          status: memo.status,
          reason: 'execution_aborted',
        };
      }
      const latest = this.store.getMemo(memo.id);
      if (!latest || latest.status !== 'active') {
        return {
          memoId: memo.id,
          kind: memo.kind,
          action: 'skipped' as const,
          status: latest?.status ?? memo.status,
          reason: 'memo_not_active',
        };
      }
      const nowMs = this.now().getTime();
      const notExpired = !latest.expiresAt || Date.parse(latest.expiresAt) > nowMs;
      if (latest.kind === 'time_nudge') {
        if (!opts.forceSend && notExpired) {
          const nextMs = latest.nextCheckAt ? Date.parse(latest.nextCheckAt) : NaN;
          const targetMs = latest.targetAt ? Date.parse(latest.targetAt) : NaN;
          const earliestMs =
            Number.isFinite(nextMs) && Number.isFinite(targetMs)
              ? Math.max(nextMs, targetMs)
              : Number.isFinite(nextMs)
                ? nextMs
                : targetMs;
          if (Number.isFinite(earliestMs) && earliestMs > nowMs) {
            return {
              memoId: memo.id,
              kind: memo.kind,
              action: 'deferred' as const,
              status: latest.status,
              reason: 'before_next_check',
            };
          }
        }
      } else if (
        !opts.force &&
        latest.nextCheckAt &&
        Date.parse(latest.nextCheckAt) > nowMs &&
        notExpired
      ) {
        return {
          memoId: memo.id,
          kind: memo.kind,
          action: 'deferred' as const,
          status: latest.status,
          reason: 'before_next_check',
        };
      }
      return this.runWithMemoTimeout(latest, opts.signal, runGen, (signal) =>
        this.evaluateCurrentMemo(
          latest,
          { force: opts.force, forceSend: opts.forceSend, signal, runGen },
          pendingAlerts,
        ),
      );
    });
    if (!this.isStaleRun(runGen, opts.signal)) {
      this.flushPendingAlerts(pendingAlerts);
    }
    return result;
  }

  private async reconcileRemoteMemoJob(
    memo: MemoRecord,
    current: Date,
    signal: AbortSignal | undefined,
    runGen: number,
    pendingAlerts: PendingOwnerAlert[],
  ): Promise<
    | { kind: 'handled'; result: MemoCheckResult }
    | { kind: 'confirmed_absent'; memo: MemoRecord }
  > {
    const initialDeliveryStatus = memo.deliveryStatus;
    const expected = captureExecutionIdentity(memo);
    const nowMs = current.getTime();
    const nowIso = current.toISOString();
    const deliveryKey = buildNudgeIdempotencyKey(memo);

    const deferReconciliation = (
      targetMemo: MemoRecord,
      reason: string,
    ): { kind: 'handled'; result: MemoCheckResult } => {
      const nextCheckIso = new Date(nowMs + QUEUED_RECONCILE_INTERVAL_MS).toISOString();
      const updated = this.store.updateMemoSchedule(targetMemo.id, {
        nextCheckAt: nextCheckIso,
        lastCheckedAt: nowIso,
        reasonCode: reason,
        onlyIfActive: true,
        expectedPlanId: expected.planId,
        expectedOccurrenceSeq: expected.occurrenceSeq,
        expectedPlanRevision: expected.planRevision,
        now: current,
      });
      if (!updated) {
        return {
          kind: 'handled',
          result: {
            memoId: targetMemo.id,
            kind: targetMemo.kind,
            action: 'skipped',
            status: this.store.getMemo(targetMemo.id)?.status ?? targetMemo.status,
            reason: 'memo_mutated_mid_flight',
          },
        };
      }
      return {
        kind: 'handled',
        result: {
          memoId: targetMemo.id,
          kind: targetMemo.kind,
          action: 'deferred',
          status: 'active',
          reason,
        },
      };
    };

    const transport = this.watcher.getWechatTransport();
    if (typeof transport?.queryMemoJobStatus !== 'function') {
      this.logger.warn?.('memo.reconciliation_deferred', {
        memoId: memo.id,
        wechatJobId: memo.wechatJobId ?? null,
        deliveryStatus: initialDeliveryStatus ?? null,
        reason: 'query_transport_unavailable',
      });
      return deferReconciliation(memo, 'reconciliation_pending');
    }

    let jobStatus: WechatMemoJobStatusResult | null = null;
    let queryFailed = false;
    try {
      jobStatus = await transport.queryMemoJobStatus(
        {
          jobId: memo.wechatJobId ?? null,
          memoId: memo.id,
          idempotencyKey: deliveryKey,
        },
        signal,
      );
    } catch {
      queryFailed = true;
      jobStatus = null;
    }

    if (this.isStaleRun(runGen, signal)) {
      return {
        kind: 'handled',
        result: {
          memoId: memo.id,
          kind: memo.kind,
          action: 'skipped',
          status: memo.status,
          reason: 'execution_aborted',
        },
      };
    }

    const verifiedAfterQuery = this.isMemoIdentityValid(expected);
    if (!verifiedAfterQuery || verifiedAfterQuery.deliveryStatus !== initialDeliveryStatus) {
      return {
        kind: 'handled',
        result: {
          memoId: memo.id,
          kind: memo.kind,
          action: 'skipped',
          status: verifiedAfterQuery?.status ?? this.store.getMemo(memo.id)?.status ?? memo.status,
          reason: 'memo_mutated_mid_flight',
        },
      };
    }
    memo = verifiedAfterQuery;

    if (queryFailed || !jobStatus) {
      this.logger.warn?.('memo.reconciliation_deferred', {
        memoId: memo.id,
        wechatJobId: memo.wechatJobId ?? null,
        deliveryStatus: initialDeliveryStatus ?? null,
        reason: queryFailed ? 'query_threw' : 'query_returned_null',
      });
      return deferReconciliation(memo, 'reconciliation_pending');
    }

    if (jobStatus.found) {
      if (!jobStatus.status || jobStatus.status === 'queued' || jobStatus.status === 'draft') {
        const hasPendingDispatch =
          memo.wechatJobId === null && extractPendingDispatchToken(memo.metadata) !== null;
        if (
          hasPendingDispatch &&
          (jobStatus.status === 'queued' || jobStatus.status === 'draft') &&
          typeof jobStatus.jobId === 'number' &&
          Number.isInteger(jobStatus.jobId) &&
          jobStatus.jobId > 0
        ) {
          const remoteJobId = jobStatus.jobId;
          const canBindPending =
            !isReleasedWechatJobId(memo, remoteJobId) &&
            matchesPendingDispatchToken(memo, {
              deliveryKey: jobStatus.deliveryKey,
              memoId: jobStatus.memoId,
              planId: jobStatus.planId,
              occurrenceSeq: jobStatus.occurrenceSeq,
              planRevision: jobStatus.planRevision,
              roomKey: jobStatus.roomKey,
            });
          if (canBindPending) {
            const isDraft = jobStatus.status === 'draft';
            const expiryIso =
              memo.expiresAt ?? (memo.kind === 'time_nudge' ? memo.windowEnd : null);
            const expiryMs = expiryIso ? Date.parse(expiryIso) : NaN;
            const isExpired = Number.isFinite(expiryMs) && nowMs >= expiryMs;
            const watchdogMs = nowMs + this.config.staleQueuedTimeoutMs;
            const nextCheckAt = isExpired
              ? new Date(nowMs + QUEUED_RECONCILE_INTERVAL_MS).toISOString()
              : isDraft
                ? null
                : new Date(
                    Number.isFinite(expiryMs) && expiryMs > nowMs
                      ? Math.min(watchdogMs, expiryMs)
                      : watchdogMs,
                  ).toISOString();
            const bound = this.store.updateMemoSchedule(memo.id, {
              deliveryStatus: isDraft ? 'awaiting_confirmation' : 'queued',
              wechatJobId: remoteJobId,
              nextCheckAt,
              lastCheckedAt: nowIso,
              reasonCode: isExpired
                ? 'reconciliation_pending'
                : isDraft
                  ? 'staged_draft'
                  : null,
              resultSummary: isDraft ? 'staged_draft' : `queued_job:${remoteJobId}`,
              metadata: {
                pendingDispatch: null,
                ...(isDraft ? {} : { queuedAt: nowIso }),
              },
              onlyIfActive: true,
              expectedPlanId: expected.planId,
              expectedOccurrenceSeq: expected.occurrenceSeq,
              expectedPlanRevision: expected.planRevision,
              now: current,
            });
            if (!bound) {
              return {
                kind: 'handled',
                result: {
                  memoId: memo.id,
                  kind: memo.kind,
                  action: 'skipped',
                  status: this.store.getMemo(memo.id)?.status ?? memo.status,
                  reason: 'memo_mutated_mid_flight',
                },
              };
            }
            this.logger.info?.('memo.pending_dispatch_bound', {
              memoId: memo.id,
              roomKey: memo.roomKey,
              wechatJobId: remoteJobId,
              deliveryStatus: bound.deliveryStatus,
            });
            return {
              kind: 'handled',
              result: {
                memoId: memo.id,
                kind: memo.kind,
                action: 'queued',
                status: 'active',
                reason: isDraft ? 'reconciled_draft_bound' : 'reconciled_queued_bound',
              },
            };
          }
          this.logger.warn?.('memo.reconciliation_identity_mismatch', {
            memoId: memo.id,
            reason: 'wechat_job_id_mismatch',
            expectedPlanId: memo.planId ?? null,
            remotePlanId: jobStatus.planId ?? null,
            expectedOccurrenceSeq: memo.occurrenceSeq ?? null,
            remoteOccurrenceSeq: jobStatus.occurrenceSeq ?? null,
            expectedPlanRevision: memo.planRevision ?? null,
            remotePlanRevision: jobStatus.planRevision ?? null,
            expectedWechatJobId: memo.wechatJobId ?? null,
            remoteJobId: jobStatus.jobId ?? null,
            expectedRoomKey: memo.roomKey,
            remoteRoomKey: jobStatus.roomKey ?? null,
            remoteMemoId: jobStatus.memoId ?? null,
            remoteDeliveryKey: jobStatus.deliveryKey ?? null,
            remoteStatus: jobStatus.status,
          });
        }
        return deferReconciliation(memo, 'reconciliation_pending');
      }

      const verifiedRemote = verifyRemoteJobStatusIdentity(memo, jobStatus);
      if (!verifiedRemote.ok) {
        this.logger.warn?.('memo.reconciliation_identity_mismatch', {
          memoId: memo.id,
          reason: verifiedRemote.reason,
          expectedPlanId: memo.planId ?? null,
          remotePlanId: jobStatus.planId ?? null,
          expectedOccurrenceSeq: memo.occurrenceSeq ?? null,
          remoteOccurrenceSeq: jobStatus.occurrenceSeq ?? null,
          expectedPlanRevision: memo.planRevision ?? null,
          remotePlanRevision: jobStatus.planRevision ?? null,
          expectedWechatJobId: memo.wechatJobId ?? null,
          remoteJobId: jobStatus.jobId ?? null,
          expectedRoomKey: memo.roomKey,
          remoteRoomKey: jobStatus.roomKey ?? null,
          remoteMemoId: jobStatus.memoId ?? null,
          remoteDeliveryKey: jobStatus.deliveryKey ?? null,
          remoteStatus: jobStatus.status,
        });
        return deferReconciliation(memo, 'reconciliation_pending');
      }

      const remoteIdentity = verifiedRemote.identity;

      if (jobStatus.status === 'sent') {
        await this.applyDeliveryOutcomeInRoom(
          memo.id,
          {
            ...remoteIdentity,
            outcome: 'sent',
            detail: jobStatus.detail ?? 'reconciled_from_job_status',
            occurredAt: jobStatus.sentAt ?? nowIso,
          },
          runGen,
          pendingAlerts,
          'active_reconciliation',
        );
        const settledAfter = this.store.getMemo(memo.id);
        return {
          kind: 'handled',
          result: {
            memoId: memo.id,
            kind: memo.kind,
            action: settledAfter?.status === 'completed' ? 'completed' : 'fired',
            status: settledAfter?.status ?? 'fired',
            reason: 'reconciled_sent',
          },
        };
      }

      if (jobStatus.status === 'ignored') {
        await this.applyDeliveryOutcomeInRoom(
          memo.id,
          {
            ...remoteIdentity,
            outcome: 'ignored',
            reasonCode: jobStatus.detail ?? 'already_addressed',
            detail: jobStatus.detail ?? 'already_addressed',
            occurredAt: nowIso,
          },
          runGen,
          pendingAlerts,
          'active_reconciliation',
        );
        return {
          kind: 'handled',
          result: {
            memoId: memo.id,
            kind: memo.kind,
            action: 'completed',
            status: 'completed',
            reason: 'reconciled_ignored',
          },
        };
      }

      if (jobStatus.status === 'uncertain') {
        await this.applyDeliveryOutcomeInRoom(
          memo.id,
          {
            ...remoteIdentity,
            outcome: 'uncertain',
            reasonCode: 'delivery_uncertain',
            detail: jobStatus.detail ?? 'delivery_uncertain',
            occurredAt: nowIso,
          },
          runGen,
          pendingAlerts,
          'active_reconciliation',
        );
        return {
          kind: 'handled',
          result: {
            memoId: memo.id,
            kind: memo.kind,
            action: 'uncertain',
            status: 'fired',
            reason: 'delivery_uncertain',
          },
        };
      }

      if (jobStatus.status === 'failed') {
        await this.applyDeliveryOutcomeInRoom(
          memo.id,
          {
            ...remoteIdentity,
            outcome: 'failed',
            reasonCode: jobStatus.detail ?? 'delivery_failed',
            detail: jobStatus.detail ?? 'reconciled_failed',
            occurredAt: nowIso,
          },
          runGen,
          pendingAlerts,
          'active_reconciliation',
        );
        const settledAfter = this.store.getMemo(memo.id);
        return {
          kind: 'handled',
          result: {
            memoId: memo.id,
            kind: memo.kind,
            action: settledAfter?.status === 'expired' ? 'expired' : 'deferred',
            status: settledAfter?.status ?? 'active',
            reason: 'reconciled_failed',
          },
        };
      }

      if (jobStatus.status === 'cancelled') {
        await this.applyDeliveryOutcomeInRoom(
          memo.id,
          {
            ...remoteIdentity,
            outcome: 'skipped',
            reasonCode: jobStatus.detail ?? 'cancelled',
            detail: jobStatus.detail ?? 'reconciled_cancelled',
            occurredAt: nowIso,
          },
          runGen,
          pendingAlerts,
          'active_reconciliation',
        );
        const settledAfter = this.store.getMemo(memo.id);
        return {
          kind: 'handled',
          result: {
            memoId: memo.id,
            kind: memo.kind,
            action:
              settledAfter?.status === 'expired'
                ? 'expired'
                : settledAfter?.status === 'completed'
                  ? 'completed'
                  : settledAfter?.status === 'active'
                    ? 'deferred'
                    : 'skipped',
            status: settledAfter?.status ?? 'torn',
            reason:
              settledAfter?.status === 'expired' && settledAfter.reasonCode
                ? settledAfter.reasonCode
                : 'reconciled_cancelled',
          },
        };
      }

      if ((jobStatus.status as string) === 'expired') {
        const expiredReason =
          jobStatus.detail === 'draft_expired_unconfirmed'
            ? 'draft_expired_unconfirmed'
            : 'memo_expired';
        await this.applyDeliveryOutcomeInRoom(
          memo.id,
          {
            ...remoteIdentity,
            outcome: 'skipped',
            reasonCode: expiredReason,
            detail: jobStatus.detail ?? expiredReason,
            occurredAt: nowIso,
          },
          runGen,
          pendingAlerts,
          'active_reconciliation',
        );
        const settledAfter = this.store.getMemo(memo.id);
        return {
          kind: 'handled',
          result: {
            memoId: memo.id,
            kind: memo.kind,
            action: settledAfter?.status === 'expired' ? 'expired' : 'skipped',
            status: settledAfter?.status ?? 'expired',
            reason: settledAfter?.reasonCode ?? expiredReason,
          },
        };
      }

      return deferReconciliation(memo, 'reconciliation_pending');
    }

    const queuedAtRaw =
      typeof memo.metadata?.queuedAt === 'string' ? memo.metadata.queuedAt : memo.updatedAt;
    const clearReason =
      initialDeliveryStatus === 'awaiting_confirmation'
        ? 'draft_expired_not_found'
        : initialDeliveryStatus === 'queued'
          ? 'stale_queued_timeout'
          : 'attempted_delivery_not_found';
    this.logger.warn?.('memo.stale_queued_watchdog', {
      memoId: memo.id,
      wechatJobId: memo.wechatJobId ?? null,
      deliveryStatus: initialDeliveryStatus ?? null,
      queuedAt: queuedAtRaw,
      reason: clearReason,
    });
    const hasPendingDispatch = extractPendingDispatchToken(memo.metadata) !== null;
    const cleared = this.store.updateMemoSchedule(memo.id, {
      deliveryStatus: 'failed',
      wechatJobId: null,
      reasonCode: clearReason,
      resultSummary: clearReason,
      ...(hasPendingDispatch ? { metadata: { pendingDispatch: null } } : {}),
      onlyIfActive: true,
      expectedPlanId: expected.planId,
      expectedOccurrenceSeq: expected.occurrenceSeq,
      expectedPlanRevision: expected.planRevision,
      now: current,
    });
    if (!cleared) {
      return {
        kind: 'handled',
        result: {
          memoId: memo.id,
          kind: memo.kind,
          action: 'skipped',
          status: this.store.getMemo(memo.id)?.status ?? memo.status,
          reason: 'memo_mutated_mid_flight',
        },
      };
    }
    return { kind: 'confirmed_absent', memo: cleared };
  }

  private async evaluateCurrentMemo(
    memo: MemoRecord,
    opts: { force: boolean; forceSend?: boolean; signal?: AbortSignal; runGen: number },
    pendingAlerts: PendingOwnerAlert[],
  ): Promise<MemoCheckResult> {
    if (this.isStaleRun(opts.runGen, opts.signal)) {
      return {
        memoId: memo.id,
        kind: memo.kind,
        action: 'skipped',
        status: memo.status,
        reason: 'execution_aborted',
      };
    }
    const current = this.now();
    const nowMs = current.getTime();
    const nowIso = current.toISOString();
    const intent = memoIntent(memo);
    const expected = captureExecutionIdentity(memo);

    const expiryIso = memo.expiresAt ?? (memo.kind === 'time_nudge' ? memo.windowEnd : null);
    const expiryMs = expiryIso ? Date.parse(expiryIso) : NaN;
    let reconciledBeforeExpiry = false;

    if (memo.deliveryStatus === 'awaiting_confirmation') {
      if (!Number.isFinite(expiryMs) || nowMs < expiryMs) {
        return {
          memoId: memo.id,
          kind: memo.kind,
          action: 'skipped',
          status: 'active',
          reason: 'awaiting_confirmation',
        };
      }
      const reconciled = await this.reconcileRemoteMemoJob(
        memo,
        current,
        opts.signal,
        opts.runGen,
        pendingAlerts,
      );
      if (reconciled.kind === 'handled') {
        return reconciled.result;
      }
      memo = reconciled.memo;
      reconciledBeforeExpiry = true;
    }

    if (memo.deliveryStatus === 'queued') {
      const queuedAtRaw =
        typeof memo.metadata?.queuedAt === 'string' ? memo.metadata.queuedAt : memo.updatedAt;
      const queuedAtMs = Date.parse(queuedAtRaw);
      const isStaleWatchdog =
        !Number.isFinite(queuedAtMs) || nowMs - queuedAtMs >= this.config.staleQueuedTimeoutMs;
      const isExpired = Boolean(expiryIso && Number.isFinite(expiryMs) && nowMs >= expiryMs);

      if (!isStaleWatchdog && !isExpired) {
        const nextReconcileMs = Math.min(
          queuedAtMs + this.config.staleQueuedTimeoutMs,
          Number.isFinite(expiryMs) && expiryMs > nowMs
            ? expiryMs
            : queuedAtMs + this.config.staleQueuedTimeoutMs,
        );
        const existingNextMs = memo.nextCheckAt ? Date.parse(memo.nextCheckAt) : NaN;
        if (!Number.isFinite(existingNextMs) || existingNextMs <= nowMs) {
          const targetNextMs = Math.max(nowMs + QUEUED_RECONCILE_INTERVAL_MS, nextReconcileMs);
          this.store.updateMemoSchedule(memo.id, {
            nextCheckAt: new Date(targetNextMs).toISOString(),
            onlyIfActive: true,
            expectedPlanId: expected.planId,
            expectedOccurrenceSeq: expected.occurrenceSeq,
            expectedPlanRevision: expected.planRevision,
            now: current,
          });
        }
        return {
          memoId: memo.id,
          kind: memo.kind,
          action: 'skipped',
          status: 'active',
          reason: 'already_queued',
        };
      }

      const reconciled = await this.reconcileRemoteMemoJob(
        memo,
        current,
        opts.signal,
        opts.runGen,
        pendingAlerts,
      );
      if (reconciled.kind === 'handled') {
        return reconciled.result;
      }
      memo = reconciled.memo;
      reconciledBeforeExpiry = true;
    }

    if (
      !reconciledBeforeExpiry &&
      memo.wechatJobId === null &&
      extractPendingDispatchToken(memo.metadata) !== null &&
      Boolean(resolveWechatChatId(memo)) &&
      (typeof this.watcher.getWechatTransport()?.queryMemoJobStatus === 'function' ||
        (Boolean(expiryIso) && Number.isFinite(expiryMs) && nowMs >= expiryMs))
    ) {
      const reconciled = await this.reconcileRemoteMemoJob(
        memo,
        current,
        opts.signal,
        opts.runGen,
        pendingAlerts,
      );
      if (reconciled.kind === 'handled') {
        return reconciled.result;
      }
      memo = reconciled.memo;
      reconciledBeforeExpiry = true;
    }

    if (expiryIso && Number.isFinite(expiryMs) && nowMs >= expiryMs) {
      const attemptCount = memo.attemptCount ?? 0;
      if (!reconciledBeforeExpiry && Boolean(resolveWechatChatId(memo)) && attemptCount > 0) {
        const reconciled = await this.reconcileRemoteMemoJob(
          memo,
          current,
          opts.signal,
          opts.runGen,
          pendingAlerts,
        );
        if (reconciled.kind === 'handled') {
          return reconciled.result;
        }
        memo = reconciled.memo;
      }
      const graceMs = this.resolveGraceMinutes({ metadata: memo.metadata }) * 60_000;
      const explicitCustomExpiry = memo.metadata?.explicitExpiresAt === true;
      const allowGraceAttempt =
        memo.kind === 'time_nudge' &&
        intent === 'explicit' &&
        attemptCount === 0 &&
        !explicitCustomExpiry &&
        memo.expiresAt === memo.windowEnd &&
        nowMs <= expiryMs + graceMs;

      if (allowGraceAttempt) {
        const effectiveExpiresAt = new Date(expiryMs + graceMs).toISOString();
        const updated = this.store.updateMemoSchedule(memo.id, {
          expiresAt: effectiveExpiresAt,
          metadata: { graceApplied: true },
          onlyIfActive: true,
          expectedPlanId: expected.planId,
          expectedOccurrenceSeq: expected.occurrenceSeq,
          expectedPlanRevision: expected.planRevision,
          now: current,
        });
        if (!updated) {
          return {
            memoId: memo.id,
            kind: memo.kind,
            action: 'skipped',
            status: this.store.getMemo(memo.id)?.status ?? memo.status,
            reason: 'memo_mutated_mid_flight',
          };
        }
        memo = updated;
      } else {
        const reason =
          memo.kind === 'time_nudge' ? 'missed_time_window_no_backfill' : 'memo_expired';
        const settled = this.store.settleOccurrenceAndAdvancePlan({
          memoId: memo.id,
          status: 'expired',
          deliveryStatus: memo.deliveryStatus ?? 'failed',
          reasonCode: reason,
          resultSummary: reason,
          current,
          metadataPatch: { pendingCandidate: null },
          advancePlan: true,
          expectedPlanId: expected.planId,
          expectedOccurrenceSeq: expected.occurrenceSeq,
          expectedPlanRevision: expected.planRevision,
          expectedRoomKey: expected.roomKey,
          rng: this.rng,
          tickIntervalMs: this.config.tickIntervalMs,
        });
        if (!settled.settled) {
          return {
            memoId: memo.id,
            kind: memo.kind,
            action: 'skipped',
            status: settled.memo?.status ?? memo.status,
            reason: 'memo_mutated_mid_flight',
          };
        }
        this.logger.warn?.('memo.expired', {
          memoId: memo.id,
          roomKey: memo.roomKey,
          planId: memo.planId ?? null,
          reason,
          nextOccurrenceId: settled.nextOccurrence?.id ?? null,
        });
        if (intent === 'explicit') {
          pendingAlerts.push({
            memo,
            code: reason,
            message: `提醒（便签 ${memo.id.slice(0, 12)}）未在有效期内发出，已过期。`,
          });
        }
        return {
          memoId: memo.id,
          kind: memo.kind,
          action: 'expired',
          status: 'expired',
          reason,
        };
      }
    }

    if (memo.planId) {
      const plan = this.store.getPlan(memo.planId);
      if (!plan || plan.status !== 'active') {
        this.store.updateMemoStatus(memo.id, 'torn', {
          deliveryStatus: 'skipped',
          reasonCode: plan ? `plan_${plan.status}` : 'plan_not_found',
          resultSummary: plan ? `plan_${plan.status}` : 'plan_not_found',
          lastCheckedAt: nowIso,
          nextCheckAt: null,
          expectedStatus: 'active',
          expectedPlanId: expected.planId,
          expectedOccurrenceSeq: expected.occurrenceSeq,
          expectedPlanRevision: expected.planRevision,
          now: current,
        });
        return {
          memoId: memo.id,
          kind: memo.kind,
          action: 'skipped',
          status: 'torn',
          reason: plan ? `plan_${plan.status}` : 'plan_not_found',
        };
      }
      const localToday = formatLocalDateKey(current, plan.timezone);
      const skipFact = this.store.hasFact(plan.id, localToday, ['skip'], current);
      const fact =
        skipFact ??
        ((plan.scheduleKind === 'daily' || plan.scheduleKind === 'weekly') &&
        plan.rule.skipIfDone !== false
          ? this.store.hasFact(plan.id, localToday, ['done'], current)
          : null);
      if (fact) {
        const reasonCode = fact.factKind === 'skip' ? 'fact_skip' : 'fact_done';
        const settled = this.store.settleOccurrenceAndAdvancePlan({
          memoId: memo.id,
          status: 'completed',
          deliveryStatus: 'skipped',
          reasonCode,
          resultSummary: fact.note || reasonCode,
          current,
          metadataPatch: { pendingCandidate: null },
          advancePlan: true,
          markCompleted: true,
          unansweredStreak: 0,
          expectedPlanId: expected.planId,
          expectedOccurrenceSeq: expected.occurrenceSeq,
          expectedPlanRevision: expected.planRevision,
          expectedRoomKey: expected.roomKey,
          rng: this.rng,
          tickIntervalMs: this.config.tickIntervalMs,
        });
        if (!settled.settled) {
          return {
            memoId: memo.id,
            kind: memo.kind,
            action: 'skipped',
            status: settled.memo?.status ?? memo.status,
            reason: 'memo_mutated_mid_flight',
          };
        }
        this.logger.info?.('memo.skipped_by_fact', {
          memoId: memo.id,
          planId: plan.id,
          factDate: localToday,
          reasonCode,
          nextOccurrenceId: settled.nextOccurrence?.id ?? null,
        });
        return {
          memoId: memo.id,
          kind: memo.kind,
          action: 'completed',
          status: 'completed',
          reason: reasonCode,
        };
      }
    }

    if (memo.kind === 'time_nudge') {
      return this.deliver(memo, current, opts.runGen, pendingAlerts, opts.signal);
    }
    return this.evaluateWebMemo(memo, current, opts, pendingAlerts);
  }

  private defer(
    memo: MemoRecord,
    current: Date,
    reason: string,
    next: Date,
    options: {
      metadata?: Record<string, unknown>;
      expiresAt?: string;
    } = {},
  ): MemoCheckResult {
    const effectiveExpires = options.expiresAt ?? memo.expiresAt ?? memo.windowEnd;
    const expiry = effectiveExpires ? Date.parse(effectiveExpires) : NaN;
    const clampToExpiry =
      Number.isFinite(expiry) &&
      reason !== 'quiet_hours' &&
      reason !== 'proactive_budget_exhausted';

    let retryMs = next.getTime();
    if (clampToExpiry) {
      const safeCeiling = expiry - DEFER_EXPIRY_SAFETY_MS;
      if (retryMs > safeCeiling) {
        if (safeCeiling > current.getTime()) {
          retryMs = safeCeiling;
        } else if (expiry - current.getTime() > 2_000) {
          retryMs = Math.min(retryMs, expiry - 1_000);
        }
      }
    }

    const retryIso = new Date(retryMs).toISOString();
    const updated = this.store.updateMemoSchedule(memo.id, {
      nextCheckAt: retryIso,
      lastCheckedAt: current.toISOString(),
      resultSummary: `deferred:${reason}`,
      reasonCode: reason,
      onlyIfActive: true,
      expectedPlanId: memo.planId ?? null,
      expectedOccurrenceSeq: memo.occurrenceSeq ?? null,
      expectedPlanRevision: memo.planRevision ?? null,
      ...(options.expiresAt ? { expiresAt: options.expiresAt } : {}),
      ...(options.metadata ? { metadata: options.metadata } : {}),
      now: current,
    });
    if (!updated) {
      return {
        memoId: memo.id,
        kind: memo.kind,
        action: 'skipped',
        status: this.store.getMemo(memo.id)?.status ?? memo.status,
        reason: 'memo_mutated_mid_flight',
      };
    }
    this.logger.info?.('memo.deferred', {
      memoId: memo.id,
      roomKey: memo.roomKey,
      reason,
      nextCheckAt: retryIso,
      ...(options.expiresAt ? { expiresAt: options.expiresAt } : {}),
    });
    return { memoId: memo.id, kind: memo.kind, action: 'deferred', status: 'active', reason };
  }

  private async deliver(
    memo: MemoRecord,
    current: Date,
    runGen: number,
    pendingAlerts: PendingOwnerAlert[],
    signal?: AbortSignal,
    outcome?: ScoutOutcome,
  ): Promise<MemoCheckResult> {
    if (this.isStaleRun(runGen, signal)) {
      return {
        memoId: memo.id,
        kind: memo.kind,
        action: 'skipped',
        status: memo.status,
        reason: 'execution_aborted',
      };
    }
    const expected = captureExecutionIdentity(memo);
    const nowMs = current.getTime();
    const nowIso = current.toISOString();
    const chatId = resolveWechatChatId(memo);
    const intent = memoIntent(memo);
    const top = outcome?.topCandidate;
    const pendingMeta = top ? { pendingCandidate: top } : undefined;
    const defer = (reason: string, next: Date, expiresAt?: string) =>
      this.defer(memo, current, reason, next, { metadata: pendingMeta, expiresAt });
    const transport = this.watcher.getWechatTransport();
    const retryAt = new Date(nowMs + 120_000);
    const jitter = 1 + Math.floor(clampNumber(this.rng(), 0, 0.999999) * 15);
    const budget = {
      mode: this.config.proactiveBudgetMode,
      windowHours: this.config.proactiveBudgetHours,
      maxPerRoom: this.config.proactiveBudgetMaxPerRoom,
      now: current,
      excludeMemoId: memo.id,
    };

    const quietEnd = chatId ? quietHoursEnd(current, jitter) : null;
    let ownerSchedule = false;
    if (quietEnd && !chatId?.endsWith('@chatroom') && intent === 'explicit' && transport) {
      try {
        const status = await transport.status(signal);
        if (this.isStaleRun(runGen, signal)) {
          return {
            memoId: memo.id,
            kind: memo.kind,
            action: 'skipped',
            status: memo.status,
            reason: 'execution_aborted',
          };
        }
        const verified = this.isMemoIdentityValid(expected);
        if (!verified) {
          return {
            memoId: memo.id,
            kind: memo.kind,
            action: 'skipped',
            status: this.store.getMemo(memo.id)?.status ?? memo.status,
            reason: 'memo_mutated_mid_flight',
          };
        }
        memo = verified;
        ownerSchedule = chatId === status.controllerId;
      } catch {
        if (this.isStaleRun(runGen, signal)) {
          return {
            memoId: memo.id,
            kind: memo.kind,
            action: 'skipped',
            status: memo.status,
            reason: 'execution_aborted',
          };
        }
        if (!this.isMemoIdentityValid(expected)) {
          return {
            memoId: memo.id,
            kind: memo.kind,
            action: 'skipped',
            status: this.store.getMemo(memo.id)?.status ?? memo.status,
            reason: 'memo_mutated_mid_flight',
          };
        }
        return defer('wechat_transport_unavailable', retryAt);
      }
    }
    if (quietEnd && !ownerSchedule) {
      let extendedExpiresAt: string | undefined;
      const explicitCustomExpiry = memo.metadata?.explicitExpiresAt === true;
      if (
        intent === 'explicit' &&
        !explicitCustomExpiry &&
        chatId?.endsWith('@chatroom') &&
        isEarlyMorningBeforeQuietEnd(current)
      ) {
        const existingExpiryMs = memo.expiresAt ? Date.parse(memo.expiresAt) : NaN;
        const floorMs = quietEnd.getTime() + 25 * 60_000;
        const targetExpiryMs = Number.isFinite(existingExpiryMs)
          ? Math.max(existingExpiryMs, floorMs)
          : floorMs;
        extendedExpiresAt = new Date(targetExpiryMs).toISOString();
      }
      return defer('quiet_hours', quietEnd, extendedExpiresAt);
    }

    if (intent === 'ambient') {
      const recovery = this.store.getNextProactiveBudgetAt(memo.roomKey, budget);
      if (recovery) {
        const next = chatId ? (quietHoursEnd(recovery, jitter) ?? recovery) : recovery;
        return defer('proactive_budget_exhausted', next);
      }
    }

    let sessionId = memo.targetSessionId;
    let updatedStreak: number | undefined;
    let observedTriggerSeq: number | undefined;
    let directSentJobId: number | null = null;
    let deliveryTime = current;
    let deliveryReason: string | undefined;
    let directSent = false;

    if (chatId) {
      if (!transport?.triggerMemoNudge) {
        return defer('wechat_transport_unavailable', retryAt);
      }
      try {
        const atmosphere = await transport.getAtmosphere(
          {
            chatId,
            sinceMinutes: this.config.atmosphereWindowMinutes,
            limit: 30,
            quietThresholdSeconds: this.config.activeChatQuietSeconds,
          },
          signal,
        );
        if (this.isStaleRun(runGen, signal)) {
          return {
            memoId: memo.id,
            kind: memo.kind,
            action: 'skipped',
            status: memo.status,
            reason: 'execution_aborted',
          };
        }
        const verifiedAfterAtmos = this.isMemoIdentityValid(expected);
        if (!verifiedAfterAtmos) {
          return {
            memoId: memo.id,
            kind: memo.kind,
            action: 'skipped',
            status: this.store.getMemo(memo.id)?.status ?? memo.status,
            reason: 'memo_mutated_mid_flight',
          };
        }
        memo = verifiedAfterAtmos;

        if (!atmosphere.healthy || atmosphere.paused) {
          return defer(
            atmosphere.paused ? 'chat_paused' : 'wechat_transport_unhealthy',
            retryAt,
          );
        }

        if (memo.planId) {
          const plan = this.store.getPlan(memo.planId);
          if (plan && plan.scheduleKind === 'interval' && plan.lastTriggeredAt) {
            const lastTriggerMs = Date.parse(plan.lastTriggeredAt);
            const lastHumanMs = extractLastHumanMessageMs(atmosphere);
            const seq =
              typeof plan.metadata?.lastTriggeredSeq === 'number'
                ? Math.trunc(plan.metadata.lastTriggeredSeq)
                : Math.max(1, (memo.occurrenceSeq ?? plan.occurrenceSeq) - 1);
            observedTriggerSeq = seq;
            const humanReplied =
              lastHumanMs !== null &&
              Number.isFinite(lastTriggerMs) &&
              lastHumanMs >= lastTriggerMs - HUMAN_REPLY_TOLERANCE_MS;
            if (humanReplied) {
              updatedStreak = 0;
            } else {
              const countedFor =
                typeof plan.metadata?.unansweredCountedForSeq === 'number'
                  ? Math.trunc(plan.metadata.unansweredCountedForSeq)
                  : null;
              updatedStreak =
                countedFor === seq ? plan.unansweredStreak : plan.unansweredStreak + 1;
            }
          }
        }

        const deadline = Date.parse(memo.windowEnd ?? memo.expiresAt ?? '');
        const lastTick = deadline - this.config.tickIntervalMs;
        const nearExpiry =
          Number.isFinite(deadline) && deadline - nowMs <= DEFER_EXPIRY_SAFETY_MS;
        const dueAtDeadline =
          intent === 'explicit' &&
          memo.kind === 'time_nudge' &&
          (nowMs >= lastTick || nearExpiry);
        const busy = !atmosphere.quiet;
        if (chatId.endsWith('@chatroom') && busy && !dueAtDeadline) {
          const next =
            Number.isFinite(lastTick) && lastTick > nowMs
              ? new Date(Math.min(lastTick, retryAt.getTime()))
              : retryAt;
          return defer('active_conversation', next);
        }

        const nudgeInput: WechatMemoNudgeInput = {
          memoId: memo.id,
          kind: memo.kind,
          intent,
          chatId,
          targetSessionId: sessionId,
          title: memo.title,
          basis: memo.basis,
          windowStart: memo.windowStart,
          windowEnd: memo.windowEnd,
          expiresAt: memo.expiresAt,
          planId: memo.planId ?? null,
          occurrenceSeq: memo.occurrenceSeq ?? null,
          planRevision: memo.planRevision ?? null,
          timeMode: memo.timeMode ?? 'window',
          targetAt: memo.targetAt ?? null,
          idempotencyKey: buildNudgeIdempotencyKey(memo),
          ...(top
            ? { matchedTitle: top.title, matchedUrl: top.url, matchedSnippet: top.snippet }
            : {}),
        };
        if (this.isStaleRun(runGen, signal)) {
          return {
            memoId: memo.id,
            kind: memo.kind,
            action: 'skipped',
            status: memo.status,
            reason: 'execution_aborted',
          };
        }
        const pendingDispatch: PendingDispatchToken = {
          deliveryKey: nudgeInput.idempotencyKey!,
          memoId: memo.id,
          planId: memo.planId ?? null,
          occurrenceSeq: memo.occurrenceSeq ?? null,
          planRevision: memo.planRevision ?? null,
          roomKey: canonicalizeWechatRoomKey(memo.roomKey),
        };
        const nextAttempt = this.store.incrementAttemptCount(memo.id, current, {
          onlyIfActive: true,
          expectedPlanId: expected.planId,
          expectedOccurrenceSeq: expected.occurrenceSeq,
          expectedPlanRevision: expected.planRevision,
          pendingDispatch,
        });
        if (nextAttempt === 0) {
          return {
            memoId: memo.id,
            kind: memo.kind,
            action: 'skipped',
            status: this.store.getMemo(memo.id)?.status ?? memo.status,
            reason: 'memo_mutated_mid_flight',
          };
        }
        const result = await transport.triggerMemoNudge(nudgeInput, signal);
        if (this.isStaleRun(runGen, signal)) {
          return {
            memoId: memo.id,
            kind: memo.kind,
            action: 'skipped',
            status: memo.status,
            reason: 'execution_aborted',
          };
        }
        const verifiedAfterNudge = this.isMemoIdentityValid(expected);
        if (!verifiedAfterNudge) {
          return {
            memoId: memo.id,
            kind: memo.kind,
            action: 'skipped',
            status: this.store.getMemo(memo.id)?.status ?? memo.status,
            reason: 'memo_mutated_mid_flight',
          };
        }
        memo = verifiedAfterNudge;

        if (result.status === 'skipped' && result.detail === 'already_addressed') {
          const settled = this.store.settleOccurrenceAndAdvancePlan({
            memoId: memo.id,
            status: 'completed',
            deliveryStatus: 'ignored',
            reasonCode: 'already_addressed',
            resultSummary: result.detail,
            current,
            metadataPatch: top ? { pendingCandidate: null } : undefined,
            advancePlan: true,
            markCompleted: true,
            unansweredStreak: 0,
            expectedPlanId: expected.planId,
            expectedOccurrenceSeq: expected.occurrenceSeq,
            expectedPlanRevision: expected.planRevision,
            expectedRoomKey: expected.roomKey,
            rng: this.rng,
            tickIntervalMs: this.config.tickIntervalMs,
          });
          if (!settled.settled) {
            return {
              memoId: memo.id,
              kind: memo.kind,
              action: 'skipped',
              status: settled.memo?.status ?? memo.status,
              reason: 'memo_mutated_mid_flight',
            };
          }
          this.logger.info?.('memo.completed', {
            memoId: memo.id,
            roomKey: memo.roomKey,
            reason: 'already_addressed',
          });
          return {
            memoId: memo.id,
            kind: memo.kind,
            action: 'completed',
            status: 'completed',
            reason: result.detail,
          };
        }

        if (result.status === 'uncertain') {
          const settled = this.store.settleOccurrenceAndAdvancePlan({
            memoId: memo.id,
            status: 'fired',
            deliveryStatus: 'uncertain',
            reasonCode: 'delivery_uncertain',
            resultSummary: result.detail ?? 'delivery_uncertain',
            current,
            metadataPatch: top ? { pendingCandidate: top } : undefined,
            advancePlan: true,
            markTriggered: false,
            expectedPlanId: expected.planId,
            expectedOccurrenceSeq: expected.occurrenceSeq,
            expectedPlanRevision: expected.planRevision,
            expectedRoomKey: expected.roomKey,
            rng: this.rng,
            tickIntervalMs: this.config.tickIntervalMs,
          });
          if (!settled.settled) {
            return {
              memoId: memo.id,
              kind: memo.kind,
              action: 'skipped',
              status: settled.memo?.status ?? memo.status,
              reason: 'memo_mutated_mid_flight',
            };
          }
          this.logger.warn?.('memo.delivery_uncertain', {
            memoId: memo.id,
            roomKey: memo.roomKey,
            detail: result.detail ?? 'delivery_uncertain',
          });
          pendingAlerts.push({
            memo,
            code: 'delivery_uncertain',
            message: '发送结果不确定，已停止自动重试。',
          });
          return {
            memoId: memo.id,
            kind: memo.kind,
            action: 'uncertain',
            status: 'fired',
            reason: 'delivery_uncertain',
          };
        }

        if (result.status === 'sent') {
          directSent = true;
          sessionId = result.sessionId ?? sessionId;
          directSentJobId =
            typeof result.jobId === 'number' && Number.isFinite(result.jobId)
              ? Math.trunc(result.jobId)
              : null;
          if (typeof result.sentAt === 'string' && result.sentAt.trim()) {
            try {
              deliveryTime = new Date(parseTimestampToUtcIso(result.sentAt));
            } catch {
              deliveryTime = current;
            }
          }
          deliveryReason = result.detail;
        } else if (result.status !== 'queued') {
          if (
            result.status === 'skipped' &&
            typeof result.detail === 'string' &&
            (result.detail.startsWith('memo_') ||
              result.detail.startsWith('plan_') ||
              result.detail.startsWith('fact_') ||
              TRANSIENT_SKIP_REASONS.has(result.detail))
          ) {
            await this.applyDeliveryOutcomeInRoom(
              memo.id,
              {
                memoId: memo.id,
                planId: memo.planId ?? null,
                occurrenceSeq: memo.occurrenceSeq ?? null,
                planRevision: memo.planRevision ?? null,
                roomKey: memo.roomKey,
                outcome: 'skipped',
                reasonCode: result.detail,
                detail: result.detail,
                occurredAt: nowIso,
              },
              runGen,
              pendingAlerts,
              'sync_dispatch',
              pendingMeta,
            );
            const updated = this.store.getMemo(memo.id);
            return {
              memoId: memo.id,
              kind: memo.kind,
              action: TRANSIENT_SKIP_REASONS.has(result.detail) ? 'deferred' : 'skipped',
              status: updated?.status ?? memo.status,
              reason: result.detail,
            };
          }
          if (result.status === 'skipped') {
            return this.defer(memo, current, 'wechat_delivery_failed', retryAt, {
              metadata: { ...(pendingMeta ?? {}), pendingDispatch: null },
            });
          }
          return defer('wechat_delivery_failed', retryAt);
        } else {
          sessionId = result.sessionId ?? sessionId;
          if (typeof result.jobId === 'number' && Number.isFinite(result.jobId)) {
            const watchdogMs = nowMs + this.config.staleQueuedTimeoutMs;
            const memoExpiryMs = memo.expiresAt ? Date.parse(memo.expiresAt) : NaN;
            const reconcileMs =
              Number.isFinite(memoExpiryMs) && memoExpiryMs > nowMs
                ? Math.min(watchdogMs, memoExpiryMs)
                : watchdogMs;
            const watchdogAt = new Date(reconcileMs).toISOString();
            const queuedMetadata: Record<string, unknown> = {
              ...(pendingMeta ?? {}),
              ...(updatedStreak !== undefined ? { queuedUnansweredStreak: updatedStreak } : {}),
              ...(observedTriggerSeq !== undefined ? { queuedObservedSeq: observedTriggerSeq } : {}),
            };
            const queuedMemo = this.store.markMemoQueued(memo.id, {
              jobId: result.jobId,
              sessionId,
              nextCheckAt: watchdogAt,
              metadata: queuedMetadata,
              expectedPlanId: expected.planId,
              expectedOccurrenceSeq: expected.occurrenceSeq,
              expectedPlanRevision: expected.planRevision,
              now: current,
            });
            if (!queuedMemo) {
              return {
                memoId: memo.id,
                kind: memo.kind,
                action: 'skipped',
                status: this.store.getMemo(memo.id)?.status ?? memo.status,
                reason: 'memo_mutated_mid_flight',
              };
            }
            this.logger.info?.('memo.queued', {
              memoId: memo.id,
              roomKey: memo.roomKey,
              wechatJobId: result.jobId,
              watchdogAt,
            });
            return {
              memoId: memo.id,
              kind: memo.kind,
              action: 'queued',
              status: 'active',
              reason: 'queued_to_wechat_session',
              eventIngested: false,
              wechatPingSent: false,
              scoutOutcome: outcome,
            };
          }
        }
      } catch {
        if (this.isStaleRun(runGen, signal)) {
          return {
            memoId: memo.id,
            kind: memo.kind,
            action: 'skipped',
            status: memo.status,
            reason: 'execution_aborted',
          };
        }
        if (!this.isMemoIdentityValid(expected)) {
          return {
            memoId: memo.id,
            kind: memo.kind,
            action: 'skipped',
            status: this.store.getMemo(memo.id)?.status ?? memo.status,
            reason: 'memo_mutated_mid_flight',
          };
        }
        return defer('wechat_delivery_failed', retryAt);
      }
    }

    const deliveryNowIso = deliveryTime.toISOString();
    const event = this.buildMemoEvent(memo, {
      eventType: top ? `memo.${memo.kind}.matched` : 'memo.time_nudge.due',
      nowIso: deliveryNowIso,
      summary: top ? `${memo.title}: ${top.title} (${top.url})` : memo.title || memo.basis,
      rawUrl: top?.url,
      extraPayload: {
        randomFireAt: memo.randomFireAt,
        windowStart: memo.windowStart,
        windowEnd: memo.windowEnd,
        wechatPingSent: Boolean(chatId),
        wechatSessionQueued: Boolean(chatId),
        ...(chatId
          ? {
              handledByWechatSession: true,
              ...(sessionId ? { handledSessionId: sessionId } : {}),
            }
          : {}),
        ...(top
          ? {
              query: outcome?.query,
              matchedTitle: top.title,
              matchedUrl: top.url,
              matchedSnippet: top.snippet,
              matchedDomain: top.domain,
              publishedAt: top.publishedAt,
              reasons: top.reasons,
              acceptCriteria: memo.acceptCriteria,
            }
          : {}),
      },
    });
    const ingested = await this.watcher.ingest(event).catch(() => null);
    if (directSent ? this.isStaleRun(runGen) : this.isStaleRun(runGen, signal)) {
      return {
        memoId: memo.id,
        kind: memo.kind,
        action: 'skipped',
        status: memo.status,
        reason: 'execution_aborted',
      };
    }
    const verifiedAfterIngest = this.isMemoIdentityValid(expected);
    if (!verifiedAfterIngest) {
      return {
        memoId: memo.id,
        kind: memo.kind,
        action: 'skipped',
        status: this.store.getMemo(memo.id)?.status ?? memo.status,
        reason: 'memo_mutated_mid_flight',
      };
    }
    memo = verifiedAfterIngest;
    if (!directSent && !ingested?.accepted && !ingested?.deduped) {
      return defer('room_delivery_failed', retryAt);
    }
    const notify =
      memo.notifyWechatChatId ||
      (memo.kind === 'long_watch' ? this.config.defaultNotifyWechatChatId : '');
    let secondarySent = false;
    if (!chatId && notify && top) {
      secondarySent = await this.inRoom(`wechat:${notify}`, () =>
        this.sendCrossChannelWechatPing(memo, notify, top.title, top.url, deliveryTime, runGen, signal),
      ).catch(() => false);
      if (this.isStaleRun(runGen, signal)) {
        return {
          memoId: memo.id,
          kind: memo.kind,
          action: 'skipped',
          status: memo.status,
          reason: 'execution_aborted',
        };
      }
      const verifiedAfterSecondary = this.isMemoIdentityValid(expected);
      if (!verifiedAfterSecondary) {
        return {
          memoId: memo.id,
          kind: memo.kind,
          action: 'skipped',
          status: this.store.getMemo(memo.id)?.status ?? memo.status,
          reason: 'memo_mutated_mid_flight',
        };
      }
      memo = verifiedAfterSecondary;
    }
    const status = top ? 'completed' : 'fired';
    const settled = this.store.confirmDelivery(memo, {
      current: deliveryTime,
      status,
      ambient: intent === 'ambient',
      channel: chatId ? 'wechat' : 'room',
      summary: event.summary,
      resultSummary:
        outcome?.summary ??
        deliveryReason ??
        `${chatId ? 'fired_wechat_session' : 'fired'}:${deliveryNowIso}`,
      candidate: top ?? undefined,
      wechatPingSent: secondarySent,
      deliveryStatus: 'sent',
      wechatJobId: directSentJobId,
      reasonCode: 'sent',
      unansweredStreak: updatedStreak,
      planMetadataPatch:
        observedTriggerSeq !== undefined
          ? { unansweredCountedForSeq: observedTriggerSeq }
          : undefined,
      expectedPlanId: expected.planId,
      expectedOccurrenceSeq: expected.occurrenceSeq,
      expectedPlanRevision: expected.planRevision,
      expectedRoomKey: expected.roomKey,
      rng: this.rng,
      tickIntervalMs: this.config.tickIntervalMs,
    });
    if (!settled.settled) {
      return {
        memoId: memo.id,
        kind: memo.kind,
        action: 'skipped',
        status: settled.memo?.status ?? memo.status,
        reason: 'memo_mutated_mid_flight',
      };
    }
    this.logger.info?.('memo.fired', {
      memoId: memo.id,
      roomKey: memo.roomKey,
      planId: memo.planId ?? null,
      status,
      nextOccurrenceId: settled.nextOccurrence?.id ?? null,
    });
    return {
      memoId: memo.id,
      kind: memo.kind,
      action: status,
      status,
      reason: top
        ? 'matched_and_delivered'
        : chatId
          ? 'queued_to_wechat_session'
          : 'delivered_to_room',
      eventIngested: Boolean(ingested?.accepted || ingested?.deduped),
      wechatPingSent: Boolean(chatId) || secondarySent,
      scoutOutcome: outcome,
    };
  }

  private computeWebBackoffDate(memo: MemoRecord, current: Date): { next: Date; nextErrorCount: number } {
    const prevCount = Math.max(0, Math.trunc(Number(memo.metadata?.webErrorCount ?? 0)));
    const backoffMinutes = Math.min(120, 30 * Math.pow(2, prevCount));
    return {
      next: new Date(current.getTime() + backoffMinutes * 60_000),
      nextErrorCount: prevCount + 1,
    };
  }

  private async evaluateWebMemo(
    memo: MemoRecord,
    current: Date,
    opts: { force: boolean; signal?: AbortSignal; runGen: number },
    pendingAlerts: PendingOwnerAlert[],
  ): Promise<MemoCheckResult> {
    if (this.isStaleRun(opts.runGen, opts.signal)) {
      return {
        memoId: memo.id,
        kind: memo.kind,
        action: 'skipped',
        status: memo.status,
        reason: 'execution_aborted',
      };
    }
    const expected = captureExecutionIdentity(memo);
    const nowIso = current.toISOString();
    const rawPending = memo.metadata?.pendingCandidate as
      | Partial<ScoutOutcome['topCandidate'] & object>
      | null
      | undefined;
    const cachedCandidate =
      rawPending &&
      typeof rawPending.url === 'string' &&
      rawPending.url &&
      typeof rawPending.title === 'string' &&
      rawPending.title
        ? (rawPending as NonNullable<ScoutOutcome['topCandidate']>)
        : null;

    if (cachedCandidate) {
      const outcome: ScoutOutcome = {
        matched: true,
        query: '',
        accepted: [cachedCandidate],
        rejected: [],
        totalResults: 1,
        summary: cachedCandidate.title,
        topCandidate: cachedCandidate,
      };
      return this.deliver(memo, current, opts.runGen, pendingAlerts, opts.signal, outcome);
    }

    const scout = this.resolveScout();
    if (!scout) {
      const { next, nextErrorCount } = this.computeWebBackoffDate(memo, current);
      this.logger.warn?.('memo.web_search_unavailable', {
        memoId: memo.id,
        roomKey: memo.roomKey,
        nextCheckAt: next.toISOString(),
        webErrorCount: nextErrorCount,
      });
      this.webHealthy = false;
      this.webConsecutiveErrors = Math.max(1, this.webConsecutiveErrors + 1);
      this.lastWebError = 'web_search_unavailable';
      this.store.updateMemoSchedule(memo.id, {
        lastCheckedAt: nowIso,
        nextCheckAt: next.toISOString(),
        resultSummary: 'web_search_unavailable',
        reasonCode: 'web_search_unavailable',
        metadata: { webErrorCount: nextErrorCount },
        onlyIfActive: true,
        expectedPlanId: expected.planId,
        expectedOccurrenceSeq: expected.occurrenceSeq,
        expectedPlanRevision: expected.planRevision,
        now: current,
      });
      return {
        memoId: memo.id,
        kind: memo.kind,
        action: 'skipped',
        status: 'active',
        reason: 'web_search_unavailable',
      };
    }

    const intervalHours =
      memo.intervalHours ??
      (memo.kind === 'news_followup'
        ? this.config.newsDefaultIntervalHours
        : this.config.longWatchDefaultIntervalHours);
    const nextCheckAt = addHoursIso(current, intervalHours);

    let outcome: ScoutOutcome;
    try {
      outcome = await scout.scout(memo, opts.signal);
    } catch (err) {
      if (this.isStaleRun(opts.runGen, opts.signal)) {
        return {
          memoId: memo.id,
          kind: memo.kind,
          action: 'skipped',
          status: memo.status,
          reason: 'execution_aborted',
        };
      }
      if (!this.isMemoIdentityValid(expected)) {
        return {
          memoId: memo.id,
          kind: memo.kind,
          action: 'skipped',
          status: this.store.getMemo(memo.id)?.status ?? memo.status,
          reason: 'memo_mutated_mid_flight',
        };
      }
      const info = formatErrorInfo(err);
      const { next, nextErrorCount } = this.computeWebBackoffDate(memo, current);
      this.logger.warn?.('memo.web_search_failed', {
        memoId: memo.id,
        roomKey: memo.roomKey,
        code: info.code,
        message: info.message,
        nextCheckAt: next.toISOString(),
        webErrorCount: nextErrorCount,
      });
      this.webHealthy = false;
      this.webConsecutiveErrors = Math.max(1, this.webConsecutiveErrors + 1);
      this.lastWebError = info.code ? `${info.code}: ${info.message}` : info.message;
      this.store.updateMemoSchedule(memo.id, {
        lastCheckedAt: nowIso,
        nextCheckAt: next.toISOString(),
        resultSummary: `web_search_failed:${info.message}`,
        reasonCode: 'web_search_failed',
        metadata: { webErrorCount: nextErrorCount },
        onlyIfActive: true,
        expectedPlanId: expected.planId,
        expectedOccurrenceSeq: expected.occurrenceSeq,
        expectedPlanRevision: expected.planRevision,
        now: current,
      });
      return {
        memoId: memo.id,
        kind: memo.kind,
        action: 'deferred',
        status: 'active',
        reason: 'web_search_failed',
      };
    }

    if (this.isStaleRun(opts.runGen, opts.signal)) {
      return {
        memoId: memo.id,
        kind: memo.kind,
        action: 'skipped',
        status: memo.status,
        reason: 'execution_aborted',
      };
    }
    const verifiedAfterScout = this.isMemoIdentityValid(expected);
    if (!verifiedAfterScout) {
      return {
        memoId: memo.id,
        kind: memo.kind,
        action: 'skipped',
        status: this.store.getMemo(memo.id)?.status ?? memo.status,
        reason: 'memo_mutated_mid_flight',
      };
    }
    memo = verifiedAfterScout;

    this.webHealthy = true;
    this.webConsecutiveErrors = 0;
    this.lastWebError = undefined;

    if (!outcome.matched || !outcome.topCandidate) {
      this.store.updateMemoSchedule(memo.id, {
        lastCheckedAt: nowIso,
        nextCheckAt,
        resultSummary: outcome.summary,
        metadata: { webErrorCount: 0 },
        onlyIfActive: true,
        expectedPlanId: expected.planId,
        expectedOccurrenceSeq: expected.occurrenceSeq,
        expectedPlanRevision: expected.planRevision,
        now: current,
      });
      return {
        memoId: memo.id,
        kind: memo.kind,
        action: 'deferred',
        status: 'active',
        reason: 'no_qualifying_update',
        scoutOutcome: outcome,
      };
    }

    return this.deliver(memo, current, opts.runGen, pendingAlerts, opts.signal, outcome);
  }

  private async sendCrossChannelWechatPing(
    memo: MemoRecord,
    notifyChatId: string,
    matchedTitle: string,
    matchedUrl: string,
    current: Date,
    runGen: number,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (this.isStaleRun(runGen, signal)) return false;
    if (notifyChatId.endsWith('@chatroom') || quietHoursEnd(current, 1)) return false;
    const preStatusCaptured = this.watcher.captureOwnerReceiptContext?.() ?? null;
    const transport = this.watcher.getWechatTransport();
    const status = await transport?.status(signal);
    if (this.isStaleRun(runGen, signal)) return false;
    if (!status?.healthy || notifyChatId !== status.controllerId?.trim()) return false;
    const ownerRevision =
      typeof status.ownerRevision === 'number' && Number.isFinite(status.ownerRevision)
        ? Math.trunc(status.ownerRevision)
        : null;
    const ambient = memoIntent(memo) === 'ambient';
    const roomKey = `wechat:${notifyChatId}`;
    if (
      ambient &&
      !this.store.hasProactiveBudget(roomKey, {
        mode: this.config.proactiveBudgetMode,
        windowHours: this.config.proactiveBudgetHours,
        maxPerRoom: this.config.proactiveBudgetMaxPerRoom,
        now: current,
        excludeMemoId: memo.id,
      })
    ) {
      return false;
    }
    const label = memo.title || memo.roomKey;
    const text = `你挂着的「${label}」有官方动静了：${matchedTitle}\n链接：${matchedUrl}`;
    const compactPingText = text.replace(/\s+/g, ' ').trim();
    const pingReceiptLine = compactPingText
      ? `[微信已发出] ${compactPingText.length <= 1500 ? compactPingText : `${compactPingText.slice(0, 1499)}…`}`
      : '';
    const idempotencyKey = `memo-ping:${memo.id}:${notifyChatId}`;
    const preStatusOwnerRevision =
      typeof preStatusCaptured?.expectedOwnerRevision === 'number' &&
      Number.isFinite(preStatusCaptured.expectedOwnerRevision)
        ? Math.trunc(preStatusCaptured.expectedOwnerRevision)
        : null;
    const hintOwnerRevision = preStatusOwnerRevision ?? ownerRevision;
    const capturedContext =
      this.watcher.captureOwnerReceiptContext?.(idempotencyKey, {
        expectedOwnerId: notifyChatId,
        ...(hintOwnerRevision !== null ? { expectedOwnerRevision: hintOwnerRevision } : {}),
        ...(preStatusCaptured?.expectedSessionId !== undefined
          ? {
              expectedSessionId: preStatusCaptured.expectedSessionId,
              requireExistingSession:
                preStatusCaptured.requireExistingSession ??
                Boolean(preStatusCaptured.expectedSessionId),
            }
          : {}),
        ...(pingReceiptLine ? { originalLines: [pingReceiptLine] } : {}),
      }) ?? preStatusCaptured;
    const effectiveOwnerRevision =
      typeof capturedContext?.expectedOwnerRevision === 'number' &&
      Number.isFinite(capturedContext.expectedOwnerRevision)
        ? Math.trunc(capturedContext.expectedOwnerRevision)
        : capturedContext?.ledgerExistedBeforeCapture === true
          ? null
          : hintOwnerRevision;
    const pingReceiptOrigin: WechatReceiptOrigin = {
      ownerId:
        typeof capturedContext?.expectedOwnerId === 'string' &&
        capturedContext.expectedOwnerId.trim()
          ? capturedContext.expectedOwnerId.trim()
          : notifyChatId,
      ownerRevision: effectiveOwnerRevision,
      ...(capturedContext?.expectedSessionId !== undefined
        ? { sessionId: capturedContext.expectedSessionId }
        : {}),
      ...(pingReceiptLine ? { lines: [pingReceiptLine] } : {}),
    };

    let delivered = false;
    try {
      const sink = await this.watcher.invokeSink(
        'wxarc.send',
        {
          action: 'send',
          target: { chatId: notifyChatId },
          payload: {
            text,
            memoId: memo.id,
            roomKey: memo.roomKey,
            url: matchedUrl,
            requireOwnerId: notifyChatId,
            ownerRevision,
            receiptOrigin: pingReceiptOrigin,
          },
          idempotencyKey,
          sessionId: memo.targetSessionId ?? undefined,
        },
        signal,
      );
      if (this.isStaleRun(runGen, signal)) return false;
      delivered = sink.status === 'executed';
      let idempotentReplay =
        sink.status === 'executed' &&
        (sink.idempotentReplay === true ||
          (typeof sink.detail === 'string' &&
            sink.detail.includes('Idempotent replay: already sent')));
      let returnedReceiptOrigin = sink.status === 'executed' ? sink.receiptOrigin : undefined;
      if (sink.status === 'failed' && sink.detail === 'sink_not_found:wxarc.send') {
        const sent = await this.watcher.getWechatTransport()?.send(
          {
            chatId: notifyChatId,
            text,
            idempotencyKey,
            reason: `memo.${memo.kind}.notify`,
            requireOwnerId: notifyChatId,
            ownerRevision,
            receiptOrigin: pingReceiptOrigin,
          },
          signal,
        );
        if (this.isStaleRun(runGen, signal)) return false;
        delivered = sent?.status === 'sent';
        idempotentReplay =
          sent?.status === 'sent' &&
          (sent.idempotentReplay === true ||
            (typeof sent.detail === 'string' &&
              sent.detail.includes('Idempotent replay: already sent')));
        returnedReceiptOrigin = sent?.status === 'sent' ? sent.receiptOrigin : undefined;
      }
      if (delivered) {
        const preSendReceiptContext =
          capturedContext ||
          effectiveOwnerRevision !== null ||
          idempotentReplay ||
          returnedReceiptOrigin
            ? {
                ...(capturedContext ?? {}),
                ...(effectiveOwnerRevision !== null
                  ? { expectedOwnerRevision: effectiveOwnerRevision }
                  : {}),
                ...(idempotentReplay ? { idempotentReplay: true } : {}),
                ...(returnedReceiptOrigin ? { receiptOrigin: returnedReceiptOrigin } : {}),
              }
            : undefined;
        if (preSendReceiptContext) {
          await this.watcher
            .injectOwnerReceipt?.(notifyChatId, text, idempotencyKey, preSendReceiptContext)
            .catch(() => false);
        } else {
          await this.watcher
            .injectOwnerReceipt?.(notifyChatId, text, idempotencyKey)
            .catch(() => false);
        }
      }
    } finally {
      if (capturedContext?.captureToken) {
        this.watcher.releaseOwnerReceiptCapture?.(capturedContext.captureToken);
      }
    }
    if (this.isStaleRun(runGen, signal)) return false;

    if (delivered && ambient) {
      this.store.recordProactiveSend({
        roomKey,
        channel: 'wechat',
        memoId: memo.id,
        summary: text,
        sentAt: current.toISOString(),
      });
    }
    return delivered;
  }

  private buildMemoEvent(
    memo: MemoRecord,
    params: {
      eventType: string;
      summary: string;
      nowIso: string;
      rawUrl?: string;
      extraPayload?: Record<string, unknown>;
    },
  ): NormalizedEvent {
    const dedupeSuffix = params.rawUrl ?? memo.id;
    return {
      id: `evt_memo_${randomUUID()}`,
      source: 'memo',
      type: params.eventType,
      dedupeKey: `memo:${memo.id}:${params.eventType}:${dedupeSuffix}`,
      threadKey: memo.roomKey,
      entityKey: memo.roomKey,
      actor: {
        id: 'system:memo',
        login: 'memo',
        displayName: '待惦记便签',
        isBot: false,
      },
      trustLevel: 'system',
      occurredAt: params.nowIso,
      summary: params.summary,
      payload: {
        memoId: memo.id,
        kind: memo.kind,
        roomKey: memo.roomKey,
        targetSessionId: memo.targetSessionId,
        targetChatId: memo.targetChatId,
        title: memo.title,
        basis: memo.basis,
        keywords: memo.keywords,
        knownFacts: memo.knownFacts,
        notifyWechatChatId: memo.notifyWechatChatId,
        planId: memo.planId ?? null,
        occurrenceSeq: memo.occurrenceSeq ?? null,
        ...(params.extraPayload ?? {}),
      },
      rawRef: params.rawUrl
        ? { url: params.rawUrl, externalId: memo.id }
        : { externalId: memo.id },
    };
  }

  asWatchSource(): WatchSource {
    return {
      id: 'memo',
      label: 'Proactive Memo Engine',
      pollNow: async (watchId?: string, signal?: AbortSignal) => {
        if (watchId) {
          const res = await this.checkNow(watchId, signal);
          return { polled: 1, events: res.eventIngested ? 1 : 0 };
        }
        const res = await this.tick(signal);
        return { polled: res.polled, events: res.events };
      },
      health: () => ({
        ok: this.consecutiveErrors === 0 && this.webHealthy,
        consecutiveErrors: this.consecutiveErrors + this.webConsecutiveErrors,
        lastError: this.lastError ?? this.lastWebError,
        nextPollAt: this.nextTickAt,
      }),
      dispose: () => {
        this.stop();
      },
    };
  }
}

export function createMemoEngine(options: MemoEngineOptions): MemoEngine {
  return new MemoEngine(options);
}

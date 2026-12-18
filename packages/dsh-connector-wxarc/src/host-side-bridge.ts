import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import type {
  HubService,
  MemoEligibilityResult,
  WechatMemoJobStatusQuery,
  WechatMemoJobStatusResult,
  WechatReceiptOrigin,
  WechatSendMemoRef,
} from '@local/dsh-hub/contracts';
import { resolveEffectiveChatPolicy } from './admin.js';
import type { AdminPolicyLike } from './admin.js';
import {
  normalizeProactiveMemoRef,
  normalizeProactiveMentions,
  normalizeProactiveParts,
} from './automation.js';
import type { MemoNudgeQueueInput, MemoNudgeQueueResult } from './automation.js';
import {
  constantTimeTokenMatch,
  extractHostname,
  parseMemoNudgeBody,
  readJsonBody,
  sendJson,
} from './bridge.js';
import { loadLocalImage } from './outgoing-image.js';
import { normalizeWechatReceiptOrigin, parseStoredReceiptOrigin } from './transport.js';

const DEFAULT_FALLBACK_ORIGIN = 'http://localhost';
const DEFAULT_RECENT_LIMIT = 20;
const MAX_RECENT_LIMIT = 200;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const SHANGHAI_UTC_OFFSET_MINUTES = 8 * 60;
const QUIET_HOURS_START_MINUTES = 23 * 60;
const QUIET_HOURS_END_MINUTES = 8 * 60 + 30;
const HOST_TRANSIENT_ELIGIBILITY_REASONS = new Set([
  'eligibility_checker_unavailable',
  'eligibility_check_error',
  'eligibility_check_failed',
  'memo_engine_unavailable',
]);

function isShanghaiQuietHours(timestampMs: number): boolean {
  const totalMinutes = Math.floor(timestampMs / 60_000) + SHANGHAI_UTC_OFFSET_MINUTES;
  const minuteOfDay = ((totalMinutes % 1440) + 1440) % 1440;
  return minuteOfDay >= QUIET_HOURS_START_MINUTES || minuteOfDay < QUIET_HOURS_END_MINUTES;
}

export type HostBridgeDeliveryStatus = 'sent' | 'staged' | 'uncertain' | 'skipped' | 'failed';

export interface HostBridgeSendRequest {
  chatId: string;
  text: string | string[];
  imagePath?: string;
  stickerId?: string;
  mentions?: string[];
  idempotencyKey: string;
  mode?: 'send' | 'draft';
  reason?: string;
  expectedOwnId?: string;
  memoRef?: WechatSendMemoRef;
  requireOwnerId?: string | null;
  ownerRevision?: number | null;
  receiptOrigin?: WechatReceiptOrigin;
}

export interface HostBridgeSendResponse {
  status: HostBridgeDeliveryStatus;
  deliveryId?: string;
  detail?: string;
  idempotentReplay?: boolean;
  receiptOrigin?: WechatReceiptOrigin;
}

export interface HostBridgeMessage {
  seq?: number;
  chatId: string;
  sender?: string;
  senderId?: string;
  isOwn?: boolean;
  text: string;
  timestamp: number;
}

export interface HostBridgeRecentParams {
  chatId: string;
  limit?: number;
  sinceTs?: number;
}

export interface HostBridgeRecentResponse {
  chatId: string;
  healthy: boolean;
  paused: boolean;
  ownId?: string;
  messages: HostBridgeMessage[];
  lastMessageAt: number | null;
  secondsSinceLastMessage: number | null;
  ownSpokeSince: boolean;
}

export interface HostBridgeStatusResponse {
  ok: boolean;
  healthy: boolean;
  ownId?: string;
  controllerId?: string;
  ownerRevision?: number;
  queueDepth: number;
  activeDeliveryId: string | null;
  detail?: string;
}

export interface HostBridgeListenerLike {
  status(): { healthy: boolean; [key: string]: unknown };
  tick?: () => Promise<void>;
}

export interface HostBridgeAutomationLike {
  queueMemoNudge?(input: MemoNudgeQueueInput): Promise<MemoNudgeQueueResult>;
  queryMemoJobStatus?(input: WechatMemoJobStatusQuery): WechatMemoJobStatusResult;
  memoEligibilityChecker?: HubService['checkMemoDeliveryEligibility'];
  active?: unknown;
  settings?: () => { policy?: AdminPolicyLike; revision?: number; ownerRevision?: number };
  stickers?: { lease?: unknown; hasActiveLease?: () => boolean };
}

export interface HostBridgeDeliverResult {
  confirmed: boolean;
  sentParts?: number;
}

export interface HostBridgeDeliverContext {
  deliveryId: string;
  session: string;
  parts: string[];
  imagePath?: string;
  stickerId?: string;
  mentions?: string[];
  mode: 'send' | 'draft';
  reason: string;
  memoRef?: WechatSendMemoRef;
  requireOwnerId?: string | null;
  ownerRevision?: number | null;
  signal?: AbortSignal;
  onBeforeClick: (partIndex: number) => Promise<void> | void;
}

export interface HostBridgeOptions {
  db: DatabaseSync;
  token?: string | (() => string | null | undefined);
  ownId?: string | (() => string | null | undefined);
  controllerId?: string | (() => string | null | undefined);
  ownerRevision?: number | (() => number | null | undefined);
  personaId?: string | (() => string | null | undefined);
  listener?: HostBridgeListenerLike;
  automation?: HostBridgeAutomationLike;
  memoEligibilityChecker?: HubService['checkMemoDeliveryEligibility'];
  allowLanHost?: boolean;
  verifyTarget?: (session: string, signal?: AbortSignal) => Promise<void> | void;
  prepareSend?: (ctx: HostBridgeDeliverContext) => Promise<void> | void;
  deliverParts?: (
    ctx: HostBridgeDeliverContext,
  ) => Promise<HostBridgeDeliverResult | void> | HostBridgeDeliverResult | void;
  now?: () => number;
}

interface ProactiveDeliveryRow {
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

interface EventTableRow {
  seq: number;
  payload: string;
}

export function ensureHostBridgeTables(db: DatabaseSync): void {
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

function tableExists(db: DatabaseSync, tableName: string): boolean {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(tableName) as { name?: string } | undefined;
  return Boolean(row?.name);
}

function normalizeParts(
  text: string | string[] | undefined,
  allowEmpty = false,
): { ok: true; parts: string[] } | { ok: false; error: string } {
  return normalizeProactiveParts(text, allowEmpty);
}

function normalizeTimestampMs(rawTs: unknown): number {
  const num = Number(rawTs);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return num < 10_000_000_000 ? Math.floor(num * 1000) : Math.floor(num);
}

function formatError(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

class HostPreClickAbortError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HostPreClickAbortError';
  }
}

function parseHostMemoRefJson(raw: string | null | undefined): WechatSendMemoRef | null {
  if (typeof raw !== 'string' || !raw.trim()) {
    return null;
  }
  try {
    return normalizeProactiveMemoRef(JSON.parse(raw));
  } catch {
    return null;
  }
}

function hasExplicitProperty(obj: unknown, key: string): boolean {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return false;
  }
  return (
    Object.prototype.hasOwnProperty.call(obj, key) &&
    (obj as Record<string, unknown>)[key] !== undefined
  );
}

function resolveProtectedDeliveryFields(
  existing: ProactiveDeliveryRow | undefined,
  session: string,
  input: HostBridgeSendRequest,
):
  | {
      ok: true;
      memoRef: WechatSendMemoRef | null;
      requireOwnerId: string | null;
      ownerRevision: number | null;
    }
  | { ok: false; detail: 'protected_delivery_conflict' } {
  const hasRawIncomingMemoRef = input.memoRef !== undefined && input.memoRef !== null;
  const incomingMemoRef = normalizeProactiveMemoRef(input.memoRef);
  if (hasRawIncomingMemoRef && !incomingMemoRef) {
    return { ok: false, detail: 'protected_delivery_conflict' };
  }
  const incomingRequireOwnerId =
    typeof input.requireOwnerId === 'string' && input.requireOwnerId.trim()
      ? input.requireOwnerId.trim()
      : null;
  const incomingExplicitOwnerRev =
    typeof input.ownerRevision === 'number' && Number.isFinite(input.ownerRevision)
      ? Math.trunc(input.ownerRevision)
      : null;
  const incomingMemoOwnerRev =
    typeof incomingMemoRef?.ownerRevision === 'number' &&
    Number.isFinite(incomingMemoRef.ownerRevision)
      ? Math.trunc(incomingMemoRef.ownerRevision)
      : null;
  if (
    incomingExplicitOwnerRev !== null &&
    incomingMemoOwnerRev !== null &&
    incomingExplicitOwnerRev !== incomingMemoOwnerRev
  ) {
    return { ok: false, detail: 'protected_delivery_conflict' };
  }
  const incomingOwnerRevision = incomingExplicitOwnerRev ?? incomingMemoOwnerRev;

  const hasRawStoredMemoRef =
    typeof existing?.memo_ref_json === 'string' && existing.memo_ref_json.trim().length > 0;
  const storedMemoRef = parseHostMemoRefJson(existing?.memo_ref_json);
  if (hasRawStoredMemoRef && !storedMemoRef) {
    return { ok: false, detail: 'protected_delivery_conflict' };
  }
  const storedRequireOwnerId =
    typeof existing?.require_owner_id === 'string' && existing.require_owner_id.trim()
      ? existing.require_owner_id.trim()
      : null;
  const storedRowOwnerRev =
    typeof existing?.owner_revision === 'number' && Number.isFinite(existing.owner_revision)
      ? Math.trunc(existing.owner_revision)
      : null;
  const storedMemoOwnerRev =
    typeof storedMemoRef?.ownerRevision === 'number' &&
    Number.isFinite(storedMemoRef.ownerRevision)
      ? Math.trunc(storedMemoRef.ownerRevision)
      : null;
  const storedOwnerRevision = storedRowOwnerRev ?? storedMemoOwnerRev;
  const existingProtected = Boolean(
    storedMemoRef || storedRequireOwnerId !== null || storedOwnerRevision !== null,
  );

  if (existing && existingProtected && existing.session !== session) {
    return { ok: false, detail: 'protected_delivery_conflict' };
  }
  if (storedMemoRef && incomingMemoRef) {
    if (storedMemoRef.memoId !== incomingMemoRef.memoId) {
      return { ok: false, detail: 'protected_delivery_conflict' };
    }
    if (
      hasExplicitProperty(input.memoRef, 'planId') &&
      (storedMemoRef.planId ?? null) !== (incomingMemoRef.planId ?? null)
    ) {
      return { ok: false, detail: 'protected_delivery_conflict' };
    }
    if (
      hasExplicitProperty(input.memoRef, 'occurrenceSeq') &&
      (storedMemoRef.occurrenceSeq ?? null) !== (incomingMemoRef.occurrenceSeq ?? null)
    ) {
      return { ok: false, detail: 'protected_delivery_conflict' };
    }
    if (
      hasExplicitProperty(input.memoRef, 'planRevision') &&
      (storedMemoRef.planRevision ?? null) !== (incomingMemoRef.planRevision ?? null)
    ) {
      return { ok: false, detail: 'protected_delivery_conflict' };
    }
    if (
      storedMemoRef.expiresAt &&
      incomingMemoRef.expiresAt &&
      storedMemoRef.expiresAt !== incomingMemoRef.expiresAt
    ) {
      return { ok: false, detail: 'protected_delivery_conflict' };
    }
  }
  if (
    storedRequireOwnerId !== null &&
    incomingRequireOwnerId !== null &&
    storedRequireOwnerId !== incomingRequireOwnerId
  ) {
    return { ok: false, detail: 'protected_delivery_conflict' };
  }
  if (
    storedOwnerRevision !== null &&
    incomingOwnerRevision !== null &&
    storedOwnerRevision !== incomingOwnerRevision
  ) {
    return { ok: false, detail: 'protected_delivery_conflict' };
  }

  const effectiveOwnerRevision = storedOwnerRevision ?? incomingOwnerRevision;
  const effectiveRequireOwnerId = storedRequireOwnerId ?? incomingRequireOwnerId;
  let effectiveMemoRef: WechatSendMemoRef | null = null;
  if (storedMemoRef && incomingMemoRef) {
    const mergedPlanId = storedMemoRef.planId ?? incomingMemoRef.planId;
    const mergedOcc = storedMemoRef.occurrenceSeq ?? incomingMemoRef.occurrenceSeq;
    const mergedPlanRev = storedMemoRef.planRevision ?? incomingMemoRef.planRevision;
    const mergedExpiresAt = storedMemoRef.expiresAt ?? incomingMemoRef.expiresAt;
    effectiveMemoRef = {
      memoId: storedMemoRef.memoId,
      ...(mergedPlanId !== undefined ? { planId: mergedPlanId } : {}),
      ...(mergedOcc !== undefined ? { occurrenceSeq: mergedOcc } : {}),
      ...(mergedPlanRev !== undefined ? { planRevision: mergedPlanRev } : {}),
      ...(mergedExpiresAt !== undefined ? { expiresAt: mergedExpiresAt } : {}),
      ...(effectiveOwnerRevision !== null ? { ownerRevision: effectiveOwnerRevision } : {}),
    };
  } else if (storedMemoRef) {
    effectiveMemoRef =
      effectiveOwnerRevision !== null && storedMemoRef.ownerRevision === undefined
        ? { ...storedMemoRef, ownerRevision: effectiveOwnerRevision }
        : storedMemoRef;
  } else if (incomingMemoRef) {
    effectiveMemoRef =
      effectiveOwnerRevision !== null && incomingMemoRef.ownerRevision === undefined
        ? { ...incomingMemoRef, ownerRevision: effectiveOwnerRevision }
        : incomingMemoRef;
  }

  return {
    ok: true,
    memoRef: effectiveMemoRef,
    requireOwnerId: effectiveRequireOwnerId,
    ownerRevision: effectiveOwnerRevision,
  };
}

export class WxarcHostBridge {
  private readonly db: DatabaseSync;
  private readonly tokenProvider?: string | (() => string | null | undefined);
  private readonly ownIdProvider?: string | (() => string | null | undefined);
  private readonly controllerIdProvider?: string | (() => string | null | undefined);
  private readonly ownerRevisionProvider?: number | (() => number | null | undefined);
  private readonly personaIdProvider?: string | (() => string | null | undefined);
  private readonly listener?: HostBridgeListenerLike;
  private readonly automation?: HostBridgeAutomationLike;
  private readonly memoEligibilityChecker?: HubService['checkMemoDeliveryEligibility'];
  private readonly allowLanHost: boolean;
  private readonly verifyTarget?: (session: string, signal?: AbortSignal) => Promise<void> | void;
  private readonly prepareSend?: (ctx: HostBridgeDeliverContext) => Promise<void> | void;
  private readonly deliverParts?: (
    ctx: HostBridgeDeliverContext,
  ) => Promise<HostBridgeDeliverResult | void> | HostBridgeDeliverResult | void;
  private readonly now: () => number;
  private queueTail: Promise<void>;
  private queueDepth: number;
  private activeDeliveryId: string | null;
  private readonly inFlightDeliveries: Map<
    string,
    { session: string; promise: Promise<HostBridgeSendResponse> }
  >;

  constructor(options: HostBridgeOptions) {
    this.db = options.db;
    this.tokenProvider = options.token;
    this.ownIdProvider = options.ownId;
    this.controllerIdProvider = options.controllerId;
    this.ownerRevisionProvider = options.ownerRevision;
    this.personaIdProvider = options.personaId;
    this.listener = options.listener;
    this.automation = options.automation;
    this.memoEligibilityChecker = options.memoEligibilityChecker;
    this.allowLanHost = Boolean(options.allowLanHost);
    this.verifyTarget = options.verifyTarget;
    this.prepareSend = options.prepareSend;
    this.deliverParts = options.deliverParts;
    this.now = options.now ?? Date.now;
    this.queueTail = Promise.resolve();
    this.queueDepth = 0;
    this.activeDeliveryId = null;
    this.inFlightDeliveries = new Map();

    ensureHostBridgeTables(this.db);
    this.recoverInterruptedDeliveries();
  }

  private recoverInterruptedDeliveries(): void {
    this.db
      .prepare(
        `UPDATE proactive_deliveries
         SET status = 'uncertain',
             detail = 'Interrupted during active send before restart; never automatically replayed',
             updated_at = ?
         WHERE status = 'sending'`,
      )
      .run(this.now());
  }

  private resolveToken(): string {
    const raw =
      typeof this.tokenProvider === 'function' ? this.tokenProvider() : this.tokenProvider;
    return typeof raw === 'string' ? raw.trim() : '';
  }

  getOwnId(): string {
    const raw =
      typeof this.ownIdProvider === 'function'
        ? this.ownIdProvider()
        : this.ownIdProvider ?? this.automation?.settings?.().policy?.ownId;
    return typeof raw === 'string' ? raw.trim() : '';
  }

  getControllerId(): string {
    const raw =
      typeof this.controllerIdProvider === 'function'
        ? this.controllerIdProvider()
        : this.controllerIdProvider ?? this.automation?.settings?.().policy?.controllerId;
    return typeof raw === 'string' ? raw.trim() : '';
  }

  getOwnerRevision(): number | undefined {
    const settings = this.automation?.settings?.();
    const raw =
      typeof this.ownerRevisionProvider === 'function'
        ? this.ownerRevisionProvider()
        : this.ownerRevisionProvider ?? settings?.ownerRevision ?? settings?.revision;
    return typeof raw === 'number' && Number.isFinite(raw) ? raw : undefined;
  }

  private resolveEligibilityChecker(): HubService['checkMemoDeliveryEligibility'] | undefined {
    return this.memoEligibilityChecker ?? this.automation?.memoEligibilityChecker;
  }

  private checkHostPreClickGuards(params: {
    deliveryId: string;
    session: string;
    memoRef: WechatSendMemoRef | null;
    requireOwnerId: string | null;
    expectedOwnerRevision: number | null;
    alreadyClicked?: boolean;
    partIndex?: number;
    totalSteps?: number;
  }): HostBridgeSendResponse | null {
    const {
      deliveryId,
      session,
      memoRef,
      requireOwnerId,
      expectedOwnerRevision,
      alreadyClicked = false,
      partIndex,
      totalSteps,
    } = params;
    const rejectGuard = (reasonCode: string, transient: boolean): HostBridgeSendResponse => {
      if (alreadyClicked) {
        const partLabel =
          typeof partIndex === 'number' && typeof totalSteps === 'number'
            ? `before part ${partIndex + 1}/${totalSteps}`
            : 'mid-delivery';
        const detail = `Partial delivery aborted ${partLabel} (${reasonCode}); marked uncertain`;
        this.updateDeliveryStatus(deliveryId, 'uncertain', detail);
        return { status: 'uncertain', deliveryId, detail };
      }
      if (transient) {
        const detail = `Pre-send prepare failed: ${reasonCode}`;
        this.updateDeliveryStatus(deliveryId, 'failed', detail);
        return { status: 'failed', deliveryId, detail };
      }
      this.updateDeliveryStatus(deliveryId, 'skipped', reasonCode);
      return { status: 'skipped', deliveryId, detail: reasonCode };
    };
    const liveOwnerId = this.getControllerId();
    const liveOwnerRevision = this.getOwnerRevision();
    if (requireOwnerId !== null || expectedOwnerRevision !== null) {
      const ownerIdMismatch =
        requireOwnerId !== null && (!liveOwnerId || liveOwnerId !== requireOwnerId);
      const sessionNotOwner = requireOwnerId !== null && session !== liveOwnerId;
      const ownerRevMismatch =
        expectedOwnerRevision !== null &&
        (liveOwnerRevision === undefined || liveOwnerRevision !== expectedOwnerRevision);
      if (ownerIdMismatch || sessionNotOwner || ownerRevMismatch) {
        return rejectGuard('owner_changed', false);
      }
    }
    if (!memoRef) {
      return null;
    }
    const isOwnerChat = Boolean(liveOwnerId && session === liveOwnerId);
    if (!isOwnerChat && this.isChatPaused(session)) {
      return rejectGuard('chat_paused', false);
    }
    const nowMs = this.now();
    if (typeof memoRef.expiresAt === 'string' && memoRef.expiresAt.trim()) {
      const expiresMs = Date.parse(memoRef.expiresAt);
      if (Number.isFinite(expiresMs) && nowMs >= expiresMs) {
        return rejectGuard('memo_expired', false);
      }
    }
    const isNonOwnerGroup = Boolean(
      session && session.endsWith('@chatroom') && (!liveOwnerId || session !== liveOwnerId),
    );
    if (isNonOwnerGroup && isShanghaiQuietHours(nowMs)) {
      return rejectGuard('quiet_hours', false);
    }
    const checker = this.resolveEligibilityChecker();
    if (!checker) {
      return rejectGuard('eligibility_checker_unavailable', true);
    }
    let result: MemoEligibilityResult | undefined;
    try {
      result = checker(
        memoRef.memoId,
        memoRef.planId ?? null,
        typeof memoRef.planRevision === 'number' && Number.isFinite(memoRef.planRevision)
          ? memoRef.planRevision
          : null,
      );
    } catch {
      return rejectGuard('eligibility_check_error', true);
    }
    if (!result || typeof result.eligible !== 'boolean') {
      return rejectGuard('eligibility_check_error', true);
    }
    if (!result.eligible) {
      const reasonCode = result.reasonCode || 'memo_ineligible';
      return rejectGuard(reasonCode, HOST_TRANSIENT_ELIGIBILITY_REASONS.has(reasonCode));
    }
    return null;
  }

  queryMemoJobStatus(input: WechatMemoJobStatusQuery): WechatMemoJobStatusResult {
    if (typeof this.automation?.queryMemoJobStatus === 'function') {
      return this.automation.queryMemoJobStatus(input);
    }
    type HostProactiveLookupRow = {
      id: string;
      idempotency_key: string;
      session: string;
      status: string;
      detail: string;
      updated_at: number;
      memo_ref_json: string | null;
    };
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
    let hit: HostProactiveLookupRow | undefined;
    const byKey = this.db.prepare(
      'SELECT id, idempotency_key, session, status, detail, updated_at, memo_ref_json FROM proactive_deliveries WHERE idempotency_key = ?',
    );
    for (const key of keys) {
      const row = byKey.get(key) as HostProactiveLookupRow | undefined;
      if (row) {
        hit = row;
        break;
      }
    }
    const cleanMemoId = typeof input?.memoId === 'string' ? input.memoId.trim() : '';
    if (!hit && cleanMemoId) {
      hit = this.db
        .prepare(
          `SELECT id, idempotency_key, session, status, detail, updated_at, memo_ref_json
           FROM proactive_deliveries
           WHERE json_extract(memo_ref_json, '$.memoId') = ?
           ORDER BY updated_at DESC
           LIMIT 1`,
        )
        .get(cleanMemoId) as HostProactiveLookupRow | undefined;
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
    const storedMemoRef = parseHostMemoRefJson(hit.memo_ref_json);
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
        ? { sentAt: new Date(hit.updated_at || this.now()).toISOString() }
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

  private getPersonaId(session: string): string {
    const policy = this.automation?.settings?.().policy ?? {};
    const raw =
      typeof this.personaIdProvider === 'function'
        ? this.personaIdProvider()
        : this.personaIdProvider ?? resolveEffectiveChatPolicy(policy, { kind: 'text', session }).personaId;
    return typeof raw === 'string' ? raw.trim() : '';
  }

  private isHealthy(): boolean {
    if (!this.listener) return true;
    try {
      return Boolean(this.listener.status()?.healthy);
    } catch {
      return false;
    }
  }

  private isChatPaused(session: string): boolean {
    if (!tableExists(this.db, 'wxarc_chat_state')) return false;
    const ownId = this.getOwnId();
    const personaId = this.getPersonaId(session);
    if (ownId) {
      const exactScope = JSON.stringify([ownId, personaId, session]);
      const exactRow = this.db
        .prepare('SELECT paused FROM wxarc_chat_state WHERE scope = ?')
        .get(exactScope) as { paused?: number } | undefined;
      if (exactRow !== undefined) {
        return Number(exactRow.paused) === 1;
      }
    }
    const fallbackRow = this.db
      .prepare(
        "SELECT MAX(paused) AS paused FROM wxarc_chat_state WHERE json_extract(scope, '$[2]') = ?",
      )
      .get(session) as { paused?: number | null } | undefined;
    return Number(fallbackRow?.paused ?? 0) === 1;
  }

  status(): HostBridgeStatusResponse {
    const healthy = this.isHealthy();
    const ownId = this.getOwnId();
    const controllerId = this.getControllerId();
    const ownerRevision = this.getOwnerRevision();
    return {
      ok: true,
      healthy,
      ownId: ownId || undefined,
      controllerId: controllerId || undefined,
      ownerRevision,
      queueDepth: this.queueDepth,
      activeDeliveryId: this.activeDeliveryId,
      detail: healthy ? 'ready' : 'listener_unhealthy',
    };
  }

  async recentMessages(
    params: HostBridgeRecentParams,
    _signal?: AbortSignal,
  ): Promise<HostBridgeRecentResponse> {
    const chatId = String(params?.chatId || '').trim();
    if (!chatId) {
      throw new Error('chatId is required');
    }

    const limit = Math.max(
      1,
      Math.min(MAX_RECENT_LIMIT, Math.floor(Number(params.limit) || DEFAULT_RECENT_LIMIT)),
    );
    const sinceTsMs =
      params.sinceTs !== undefined && Number.isFinite(Number(params.sinceTs))
        ? normalizeTimestampMs(params.sinceTs)
        : 0;

    if (this.listener && !this.isHealthy() && typeof this.listener.tick === 'function') {
      try {
        await this.listener.tick();
      } catch {
        void 0;
      }
    }

    const healthy = this.isHealthy();
    const paused = this.isChatPaused(chatId);
    const ownId = this.getOwnId();
    const messages: HostBridgeMessage[] = [];

    if (tableExists(this.db, 'events')) {
      const rows = this.db
        .prepare(
          `SELECT seq, payload
           FROM events
           WHERE kind = 'text' AND json_extract(payload, '$.session') = ?
           ORDER BY seq DESC
           LIMIT ?`,
        )
        .all(chatId, limit) as unknown as EventTableRow[];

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
            (Boolean(ownId) && (senderId === ownId || sender === ownId));
          const text = typeof parsed.text === 'string' ? parsed.text : '';
          messages.push({
            seq: row.seq,
            chatId,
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

    const nowMs = this.now();
    const secondsSinceLastMessage =
      lastMessageAt !== null ? Math.max(0, Math.floor((nowMs - lastMessageAt) / 1000)) : null;

    return {
      chatId,
      healthy,
      paused,
      ownId: ownId || undefined,
      messages,
      lastMessageAt,
      secondsSinceLastMessage,
      ownSpokeSince,
    };
  }

  async send(
    input: HostBridgeSendRequest,
    signal?: AbortSignal,
  ): Promise<HostBridgeSendResponse> {
    const session = String(input?.chatId || '').trim();
    if (!session) {
      return { status: 'failed', detail: 'Missing chatId' };
    }

    const idempotencyKey = String(input?.idempotencyKey || '').trim();
    if (!idempotencyKey) {
      return { status: 'failed', detail: 'Missing idempotencyKey' };
    }

    const mode = input.mode === 'draft' ? 'draft' : 'send';
    const reason = typeof input.reason === 'string' ? input.reason.slice(0, 300) : '';
    const mentionsCheck = normalizeProactiveMentions(input.mentions, session);
    if (!mentionsCheck.ok) {
      return { status: 'failed', detail: mentionsCheck.error };
    }
    const mentions = mentionsCheck.mentions;

    if (input.imagePath !== undefined && typeof input.imagePath !== 'string') {
      return { status: 'failed', detail: 'Invalid imagePath' };
    }
    const imagePath = typeof input.imagePath === 'string' ? input.imagePath.trim() : '';
    if (imagePath) {
      try {
        loadLocalImage(imagePath);
      } catch (err) {
        return { status: 'failed', detail: formatError(err) };
      }
    }
    if (input.stickerId !== undefined && typeof input.stickerId !== 'string') {
      return { status: 'failed', detail: 'Invalid stickerId' };
    }
    const stickerId = typeof input.stickerId === 'string' ? input.stickerId.trim() : '';

    const normalized = normalizeParts(input.text, Boolean(imagePath || stickerId));
    if (!normalized.ok) {
      return { status: 'failed', detail: normalized.error };
    }
    if (mentions.length > 0 && normalized.parts.length === 0) {
      return { status: 'failed', detail: 'mentions requires at least one text segment' };
    }

    const currentOwnId = this.getOwnId();
    const expectedOwnId =
      typeof input.expectedOwnId === 'string' ? input.expectedOwnId.trim() : '';
    if (expectedOwnId && currentOwnId && expectedOwnId !== currentOwnId) {
      return {
        status: 'failed',
        detail: `Account ownId mismatch: expected "${expectedOwnId}", bridge bound to "${currentOwnId}"`,
      };
    }
    if (expectedOwnId && !currentOwnId) {
      return {
        status: 'failed',
        detail: `Account ownId verification failed: bridge has no configured ownId (expected "${expectedOwnId}")`,
      };
    }

    const inFlight = this.inFlightDeliveries.get(idempotencyKey);
    if (inFlight) {
      if (inFlight.session && session && inFlight.session !== session) {
        return {
          status: 'failed',
          detail: 'idempotency_key_target_mismatch',
        };
      }
      return inFlight.promise.then((res) =>
        res.status === 'sent' || res.status === 'staged'
          ? { ...res, idempotentReplay: true }
          : res,
      );
    }

    const existing = this.db
      .prepare('SELECT * FROM proactive_deliveries WHERE idempotency_key = ?')
      .get(idempotencyKey) as ProactiveDeliveryRow | undefined;

    if (existing) {
      const existingSession = typeof existing.session === 'string' ? existing.session.trim() : '';
      if (existingSession && session && existingSession !== session) {
        return {
          status: 'failed',
          detail: 'idempotency_key_target_mismatch',
        };
      }
      const existingOrigin = parseStoredReceiptOrigin(existing.origin_meta);
      if (existing.status === 'sent') {
        return {
          status: 'sent',
          deliveryId: existing.id,
          detail: 'Idempotent replay: already sent',
          idempotentReplay: true,
          ...(existingOrigin ? { receiptOrigin: existingOrigin } : {}),
        };
      }
      if (existing.status === 'uncertain' || existing.status === 'sending') {
        return {
          status: 'uncertain',
          deliveryId: existing.id,
          detail: existing.detail || 'Previous delivery uncertain; never automatically replayed',
        };
      }
    }

    const resolvedProtection = resolveProtectedDeliveryFields(existing, session, input);
    if (!resolvedProtection.ok) {
      return {
        status: 'failed',
        ...(existing?.id ? { deliveryId: existing.id } : {}),
        detail: resolvedProtection.detail,
      };
    }

    if (existing && existing.status === 'staged' && mode === 'draft') {
      const existingOrigin = parseStoredReceiptOrigin(existing.origin_meta);
      return {
        status: 'staged',
        deliveryId: existing.id,
        detail: existing.detail || 'Draft already staged',
        idempotentReplay: true,
        ...(existingOrigin ? { receiptOrigin: existingOrigin } : {}),
      };
    }

    const nowMs = this.now();
    const deliveryId = existing?.id ?? `wxp_${randomUUID()}`;
    const storedParts = [
      ...normalized.parts,
      ...(imagePath ? [`[image:${imagePath}]`] : []),
      ...(stickerId ? [`[sticker:${stickerId}]`] : []),
    ];
    const incomingReceiptOrigin = normalizeWechatReceiptOrigin(input.receiptOrigin);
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
    const normalizedMemoRef = resolvedProtection.memoRef;
    const memoRefJson = normalizedMemoRef ? JSON.stringify(normalizedMemoRef) : null;
    const requireOwnerId = resolvedProtection.requireOwnerId;
    const expectedOwnerRevision = resolvedProtection.ownerRevision;

    if (mode === 'draft') {
      this.upsertDelivery({
        id: deliveryId,
        idempotencyKey,
        session,
        parts: storedParts,
        mode,
        status: 'staged',
        detail: 'Staged as proactive draft',
        reason,
        clickedAt: null,
        nowMs,
        memoRefJson,
        requireOwnerId,
        ownerRevision: expectedOwnerRevision,
        originMetaJson,
      });
      const extras = [
        ...(imagePath ? ['1 image'] : []),
        ...(stickerId ? ['1 sticker'] : []),
      ];
      return {
        status: 'staged',
        deliveryId,
        detail:
          extras.length > 0
            ? `Staged ${normalized.parts.length} segment(s) and ${extras.join(' + ')} for ${session}`
            : `Staged ${normalized.parts.length} segment(s) for ${session}`,
        ...(effectiveReceiptOrigin ? { receiptOrigin: effectiveReceiptOrigin } : {}),
      };
    }

    this.upsertDelivery({
      id: deliveryId,
      idempotencyKey,
      session,
      parts: storedParts,
      mode,
      status: 'queued',
      detail: 'Queued for serialized GUI delivery',
      reason,
      clickedAt: null,
      nowMs,
      memoRefJson,
      requireOwnerId,
      ownerRevision: expectedOwnerRevision,
      originMetaJson,
    });

    const taskPromise: Promise<HostBridgeSendResponse> = this.enqueueSerialized<HostBridgeSendResponse>(
      async (): Promise<HostBridgeSendResponse> => {
      this.activeDeliveryId = deliveryId;
      try {
        const currentRow = this.db
          .prepare(
            'SELECT id, session, status, detail, origin_meta FROM proactive_deliveries WHERE idempotency_key = ?',
          )
          .get(idempotencyKey) as
          | {
              id: string;
              session?: string | null;
              status: string;
              detail: string;
              origin_meta?: string | null;
            }
          | undefined;
        const currentRowSession =
          typeof currentRow?.session === 'string' ? currentRow.session.trim() : '';
        if (currentRowSession && session && currentRowSession !== session) {
          return {
            status: 'failed' as const,
            detail: 'idempotency_key_target_mismatch',
          };
        }
        if (currentRow?.status === 'sent') {
          const currentOrigin =
            parseStoredReceiptOrigin(currentRow.origin_meta) ?? effectiveReceiptOrigin;
          return {
            status: 'sent' as const,
            deliveryId: currentRow.id,
            detail: 'Idempotent replay: already sent',
            idempotentReplay: true,
            ...(currentOrigin ? { receiptOrigin: currentOrigin } : {}),
          };
        }
        if (currentRow?.status === 'uncertain' || currentRow?.status === 'sending') {
          return {
            status: 'uncertain' as const,
            deliveryId: currentRow.id,
            detail:
              currentRow.detail || 'Previous delivery uncertain; never automatically replayed',
          };
        }
        if (signal?.aborted) {
          this.updateDeliveryStatus(deliveryId, 'failed', 'Aborted before send started');
          return { status: 'failed', deliveryId, detail: 'Aborted before send started' };
        }

        const stickerLeaseActive =
          typeof this.automation?.stickers?.hasActiveLease === 'function'
            ? Boolean(this.automation.stickers.hasActiveLease())
            : Boolean(this.automation?.stickers?.lease);
        if (stickerLeaseActive) {
          this.updateDeliveryStatus(
            deliveryId,
            'failed',
            'Sticker panel lease active; skipped GUI conflict',
          );
          return {
            status: 'skipped',
            deliveryId,
            detail: 'Sticker panel lease active; skipped GUI conflict',
          };
        }

        const preQueueGuardFailure = this.checkHostPreClickGuards({
          deliveryId,
          session,
          memoRef: normalizedMemoRef,
          requireOwnerId,
          expectedOwnerRevision,
        });
        if (preQueueGuardFailure) {
          return preQueueGuardFailure;
        }

        const expectedStepCount =
          normalized.parts.length + (imagePath ? 1 : 0) + (stickerId ? 1 : 0);
        const isProtected = Boolean(
          normalizedMemoRef || requireOwnerId !== null || expectedOwnerRevision !== null,
        );
        const clickedPartIndexes = new Set<number>();
        let anyClickRecorded = false;
        let preClickAbortOutcome: HostBridgeSendResponse | null = null;
        const onBeforeClick = (partIndex: number): void => {
          if (
            typeof partIndex !== 'number' ||
            !Number.isInteger(partIndex) ||
            partIndex < 0 ||
            partIndex >= expectedStepCount
          ) {
            throw new Error(`Invalid onBeforeClick partIndex: ${String(partIndex)}`);
          }
          const guardFailure = this.checkHostPreClickGuards({
            deliveryId,
            session,
            memoRef: normalizedMemoRef,
            requireOwnerId,
            expectedOwnerRevision,
            alreadyClicked: anyClickRecorded,
            partIndex,
            totalSteps: expectedStepCount,
          });
          if (guardFailure) {
            preClickAbortOutcome = guardFailure;
            throw new HostPreClickAbortError(guardFailure.detail || 'pre_click_aborted');
          }
          const clickNow = this.now();
          this.db
            .prepare(
              `UPDATE proactive_deliveries
               SET status = 'sending',
                   detail = ?,
                   clicked_at = COALESCE(clicked_at, ?),
                   updated_at = ?
               WHERE id = ?`,
            )
            .run(
              `Commit in progress (${Math.min(clickedPartIndexes.size + 1, expectedStepCount)}/${expectedStepCount})`,
              clickNow,
              clickNow,
              deliveryId,
            );
          clickedPartIndexes.add(partIndex);
          anyClickRecorded = true;
        };

        const deliverCtx: HostBridgeDeliverContext = {
          deliveryId,
          session,
          parts: normalized.parts,
          ...(imagePath ? { imagePath } : {}),
          ...(stickerId ? { stickerId } : {}),
          ...(mentions.length > 0 ? { mentions } : {}),
          mode,
          reason,
          ...(normalizedMemoRef ? { memoRef: normalizedMemoRef } : {}),
          ...(requireOwnerId !== null ? { requireOwnerId } : {}),
          ...(expectedOwnerRevision !== null ? { ownerRevision: expectedOwnerRevision } : {}),
          signal,
          onBeforeClick,
        };

        if (this.verifyTarget) {
          try {
            await this.verifyTarget(session, signal);
          } catch (err) {
            const detail = `Target verification failed: ${formatError(err)}`;
            this.updateDeliveryStatus(deliveryId, 'failed', detail);
            return { status: 'failed', deliveryId, detail };
          }
        }

        if (this.prepareSend) {
          try {
            await this.prepareSend(deliverCtx);
          } catch (err) {
            const detail = `Pre-send prepare failed: ${formatError(err)}`;
            this.updateDeliveryStatus(deliveryId, 'failed', detail);
            return { status: 'failed', deliveryId, detail };
          }
        }

        const preClickGuardFailure = this.checkHostPreClickGuards({
          deliveryId,
          session,
          memoRef: normalizedMemoRef,
          requireOwnerId,
          expectedOwnerRevision,
          alreadyClicked: anyClickRecorded,
        });
        if (preClickGuardFailure) {
          return preClickGuardFailure;
        }

        if (!this.deliverParts) {
          if (isProtected) {
            const detail = 'Host bridge deliverParts is not configured; cannot verify delivery';
            this.updateDeliveryStatus(deliveryId, 'failed', detail);
            return { status: 'failed', deliveryId, detail };
          }
          const legacyClickAt = this.now();
          this.db
            .prepare(
              `UPDATE proactive_deliveries
               SET status = 'sending',
                   detail = 'Commit in progress',
                   clicked_at = COALESCE(clicked_at, ?),
                   updated_at = ?
               WHERE id = ?`,
            )
            .run(legacyClickAt, legacyClickAt, deliveryId);
        } else {
          let deliverResult: HostBridgeDeliverResult | void;
          try {
            deliverResult = await this.deliverParts(deliverCtx);
          } catch (err) {
            if (preClickAbortOutcome) {
              return preClickAbortOutcome;
            }
            if (isProtected && !anyClickRecorded) {
              const detail = `Pre-click delivery failed (${formatError(err)}); zero clicks recorded`;
              this.updateDeliveryStatus(deliveryId, 'failed', detail);
              return { status: 'failed', deliveryId, detail };
            }
            const detail = `Mid-send failure (${formatError(err)}); marked uncertain and never automatically replayed`;
            if (!anyClickRecorded) {
              const clickFallback = this.now();
              this.db
                .prepare(
                  `UPDATE proactive_deliveries
                   SET status = 'uncertain',
                       detail = ?,
                       clicked_at = COALESCE(clicked_at, ?),
                       updated_at = ?
                   WHERE id = ?`,
                )
                .run(detail, clickFallback, clickFallback, deliveryId);
            } else {
              this.updateDeliveryStatus(deliveryId, 'uncertain', detail);
            }
            return { status: 'uncertain', deliveryId, detail };
          }

          if (preClickAbortOutcome) {
            return preClickAbortOutcome;
          }

          const explicitConfirm =
            deliverResult !== null &&
            typeof deliverResult === 'object' &&
            deliverResult.confirmed === true;
          const explicitReject =
            deliverResult !== null &&
            typeof deliverResult === 'object' &&
            deliverResult.confirmed === false;
          const sentPartsValid =
            deliverResult === null ||
            typeof deliverResult !== 'object' ||
            deliverResult.sentParts === undefined ||
            (typeof deliverResult.sentParts === 'number' &&
              Number.isInteger(deliverResult.sentParts) &&
              deliverResult.sentParts === expectedStepCount);

          if (isProtected) {
            const allPartsChecked = clickedPartIndexes.size === expectedStepCount;
            if (!allPartsChecked || !explicitConfirm || !sentPartsValid) {
              if (!anyClickRecorded) {
                const detail =
                  'Host bridge deliverParts did not run per-part onBeforeClick or confirm delivery';
                this.updateDeliveryStatus(deliveryId, 'failed', detail);
                return { status: 'failed', deliveryId, detail };
              }
              const detail =
                'Host bridge delivery unconfirmed or incomplete after click; marked uncertain';
              this.updateDeliveryStatus(deliveryId, 'uncertain', detail);
              return { status: 'uncertain', deliveryId, detail };
            }
          } else if (explicitReject || !sentPartsValid) {
            if (!anyClickRecorded) {
              const detail = 'Host bridge delivery was not confirmed before click';
              this.updateDeliveryStatus(deliveryId, 'failed', detail);
              return { status: 'failed', deliveryId, detail };
            }
            const detail = 'Host bridge delivery was not confirmed after click; marked uncertain';
            this.updateDeliveryStatus(deliveryId, 'uncertain', detail);
            return { status: 'uncertain', deliveryId, detail };
          } else if (!anyClickRecorded) {
            const legacyClickAt = this.now();
            this.db
              .prepare(
                `UPDATE proactive_deliveries
                 SET clicked_at = COALESCE(clicked_at, ?),
                     updated_at = ?
                 WHERE id = ?`,
              )
              .run(legacyClickAt, legacyClickAt, deliveryId);
          }
        }

        const deliveredItems = [
          ...(normalized.parts.length > 0 ? [`${normalized.parts.length} segment(s)`] : []),
          ...(imagePath ? ['1 image'] : []),
          ...(stickerId ? ['1 sticker'] : []),
        ];
        const detail = `Delivered ${deliveredItems.join(' and ')} to ${session}`;
        this.updateDeliveryStatus(deliveryId, 'sent', detail);
        return {
          status: 'sent',
          deliveryId,
          detail,
          ...(effectiveReceiptOrigin ? { receiptOrigin: effectiveReceiptOrigin } : {}),
        };
      } finally {
        this.activeDeliveryId = null;
      }
    }).finally(() => {
      if (this.inFlightDeliveries.get(idempotencyKey)?.promise === taskPromise) {
        this.inFlightDeliveries.delete(idempotencyKey);
      }
    });
    this.inFlightDeliveries.set(idempotencyKey, { session, promise: taskPromise });
    return taskPromise;
  }

  private upsertDelivery(params: {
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
  }): void {
    this.db
      .prepare(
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
      )
      .run(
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

  private updateDeliveryStatus(id: string, status: string, detail: string): void {
    this.db
      .prepare('UPDATE proactive_deliveries SET status = ?, detail = ?, updated_at = ? WHERE id = ?')
      .run(status, detail, this.now(), id);
  }

  private enqueueSerialized<T>(task: () => Promise<T>): Promise<T> {
    this.queueDepth += 1;
    const run = this.queueTail.then(async () => {
      try {
        return await task();
      } finally {
        this.queueDepth = Math.max(0, this.queueDepth - 1);
      }
    });
    this.queueTail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const parsedUrl = new URL(req.url || '/', DEFAULT_FALLBACK_ORIGIN);
    const pathname = parsedUrl.pathname;
    if (!pathname.startsWith('/wxarc/bridge/')) {
      return false;
    }

    if (!this.allowLanHost) {
      const host = extractHostname(req.headers.host);
      if (host && !LOOPBACK_HOSTS.has(host)) {
        sendJson(res, 403, { error: 'Forbidden: loopback host required' });
        return true;
      }
    }

    const expectedToken = this.resolveToken();
    if (!expectedToken) {
      sendJson(res, 503, { error: 'Bridge Bearer token not configured' });
      return true;
    }

    const authHeader = String(req.headers.authorization || '');
    const prefix = 'Bearer ';
    if (!authHeader.startsWith(prefix)) {
      sendJson(res, 401, { error: 'Unauthorized: missing Bearer token' });
      return true;
    }
    const providedToken = authHeader.slice(prefix.length).trim();
    if (!providedToken || !constantTimeTokenMatch(expectedToken, providedToken)) {
      sendJson(res, 401, { error: 'Unauthorized: invalid Bearer token' });
      return true;
    }

    try {
      if (pathname === '/wxarc/bridge/status' && req.method === 'GET') {
        sendJson(res, 200, this.status());
        return true;
      }

      if (pathname === '/wxarc/bridge/recent' && (req.method === 'GET' || req.method === 'POST')) {
        let chatId = '';
        let limit: number | undefined;
        let sinceTs: number | undefined;

        if (req.method === 'GET') {
          chatId =
            parsedUrl.searchParams.get('chatId') || parsedUrl.searchParams.get('session') || '';
          const limitParam = parsedUrl.searchParams.get('limit');
          const sinceParam = parsedUrl.searchParams.get('sinceTs');
          if (limitParam !== null && limitParam !== '') limit = Number(limitParam);
          if (sinceParam !== null && sinceParam !== '') sinceTs = Number(sinceParam);
        } else {
          const body = await readJsonBody(req);
          chatId = String(body.chatId || body.session || '');
          if (body.limit !== undefined) limit = Number(body.limit);
          if (body.sinceTs !== undefined) sinceTs = Number(body.sinceTs);
        }

        if (!chatId.trim()) {
          sendJson(res, 400, { error: 'Missing chatId' });
          return true;
        }
        const result = await this.recentMessages({ chatId, limit, sinceTs });
        sendJson(res, 200, result);
        return true;
      }

      if (pathname === '/wxarc/bridge/memo-nudge' && req.method === 'POST') {
        const input = parseMemoNudgeBody(await readJsonBody(req));
        const result = await this.automation?.queueMemoNudge?.(input);
        sendJson(res, 200, result ?? { status: 'failed', detail: 'wxarc native agent bridge unavailable' });
        return true;
      }

      if (
        pathname === '/wxarc/bridge/memo-status' &&
        (req.method === 'GET' || req.method === 'POST')
      ) {
        let query: WechatMemoJobStatusQuery;
        if (req.method === 'GET') {
          const jobIdParam = parsedUrl.searchParams.get('jobId');
          const parsedJobId =
            jobIdParam !== null && jobIdParam !== '' && Number.isFinite(Number(jobIdParam))
              ? Math.trunc(Number(jobIdParam))
              : null;
          query = {
            jobId: parsedJobId,
            sourceKey: parsedUrl.searchParams.get('sourceKey'),
            memoId: parsedUrl.searchParams.get('memoId'),
            idempotencyKey: parsedUrl.searchParams.get('idempotencyKey'),
          };
        } else {
          const body = await readJsonBody(req);
          query = {
            jobId:
              typeof body.jobId === 'number' && Number.isFinite(body.jobId)
                ? Math.trunc(body.jobId)
                : null,
            sourceKey: typeof body.sourceKey === 'string' ? body.sourceKey : null,
            memoId: typeof body.memoId === 'string' ? body.memoId : null,
            idempotencyKey: typeof body.idempotencyKey === 'string' ? body.idempotencyKey : null,
          };
        }
        sendJson(res, 200, this.queryMemoJobStatus(query));
        return true;
      }

      if (pathname === '/wxarc/bridge/send' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const result = await this.send({
          chatId: String(body.chatId || body.session || ''),
          text: body.text as string | string[],
          imagePath: typeof body.imagePath === 'string' ? body.imagePath : undefined,
          stickerId: typeof body.stickerId === 'string' ? body.stickerId : undefined,
          ...(body.mentions !== undefined ? { mentions: body.mentions as string[] } : {}),
          idempotencyKey: String(body.idempotencyKey || ''),
          mode: body.mode === 'draft' ? 'draft' : 'send',
          reason: typeof body.reason === 'string' ? body.reason : undefined,
          expectedOwnId:
            typeof body.expectedOwnId === 'string' ? body.expectedOwnId : undefined,
          ...(body.memoRef !== undefined ? { memoRef: body.memoRef as WechatSendMemoRef } : {}),
          ...(typeof body.requireOwnerId === 'string' && body.requireOwnerId.trim()
            ? { requireOwnerId: body.requireOwnerId.trim() }
            : {}),
          ...(typeof body.ownerRevision === 'number' && Number.isFinite(body.ownerRevision)
            ? { ownerRevision: Math.trunc(body.ownerRevision) }
            : {}),
          ...(normalizeWechatReceiptOrigin(body.receiptOrigin)
            ? { receiptOrigin: normalizeWechatReceiptOrigin(body.receiptOrigin)! }
            : {}),
        });
        sendJson(res, 200, result);
        return true;
      }

      sendJson(res, 404, { error: 'Not found' });
      return true;
    } catch (err) {
      const statusCode =
        err instanceof Error && 'statusCode' in err && typeof err.statusCode === 'number'
          ? err.statusCode
          : 500;
      sendJson(res, statusCode, { error: formatError(err) });
      return true;
    }
  }

  asHttpListener(): (req: IncomingMessage, res: ServerResponse) => void {
    return (req, res) => {
      void this.handleHttpRequest(req, res).then((handled) => {
        if (!handled && !res.writableEnded) {
          sendJson(res, 404, { error: 'Not found' });
        }
      });
    };
  }
}

export function createWxarcHostBridge(options: HostBridgeOptions): WxarcHostBridge {
  return new WxarcHostBridge(options);
}

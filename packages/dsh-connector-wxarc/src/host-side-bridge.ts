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
  normalizeProactiveMentions,
  normalizeProactiveParts,
  verifyExpectedOwnId,
} from './automation.js';
import type { MemoNudgeQueueInput, MemoNudgeQueueResult } from './automation.js';
import {
  handleBridgeHttpRequest,
  resolveBridgeToken,
  sendJson,
  type BridgeSendSharedFields,
  type BridgeStatusSharedFields,
} from './bridge.js';
import { loadLocalImage } from './outgoing-image.js';
import {
  checkProactiveDeliveryReplay,
  checkStagedDraftReplay,
  ensureProactiveDeliveryTable,
  getProactiveDeliveryByKey,
  getProactiveDeliveryStatusByKey,
  normalizeProactiveMemoRef,
  normalizeRecentSessionQuery,
  parseStoredProactiveMemoRef,
  queryProactiveMemoDeliveryStatus,
  readRecentSessionMessages,
  recoverInterruptedProactiveDeliveries,
  resolveProactiveReceiptOrigin,
  stageProactiveDraft,
  updateProactiveDeliveryStatus,
  upsertProactiveDelivery,
  type ProactiveDeliveryRow,
} from './proactive-delivery-store.js';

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

export interface HostBridgeSendRequest extends BridgeSendSharedFields {
  chatId: string;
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

export interface HostBridgeStatusResponse extends BridgeStatusSharedFields {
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

export function ensureHostBridgeTables(db: DatabaseSync): void {
  ensureProactiveDeliveryTable(db);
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
  const storedMemoRef = parseStoredProactiveMemoRef(existing?.memo_ref_json);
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
    recoverInterruptedProactiveDeliveries(this.db, this.now());
  }

  private resolveToken(): string {
    return resolveBridgeToken(this.tokenProvider);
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
    boundOwnId: string;
    memoRef: WechatSendMemoRef | null;
    requireOwnerId: string | null;
    expectedOwnerRevision: number | null;
    alreadyClicked?: boolean;
    partIndex?: number;
    totalSteps?: number;
    skipEligibilityCheck?: boolean;
  }): HostBridgeSendResponse | null {
    const {
      deliveryId,
      session,
      boundOwnId,
      memoRef,
      requireOwnerId,
      expectedOwnerRevision,
      alreadyClicked = false,
      partIndex,
      totalSteps,
      skipEligibilityCheck = false,
    } = params;
    const rejectGuard = (
      reasonCode: string,
      mode: 'failed' | 'transient' | 'skipped',
    ): HostBridgeSendResponse => {
      if (alreadyClicked) {
        const partLabel =
          typeof partIndex === 'number' && typeof totalSteps === 'number'
            ? `before part ${partIndex + 1}/${totalSteps}`
            : 'mid-delivery';
        const detail = `Partial delivery aborted ${partLabel} (${reasonCode}); marked uncertain`;
        this.updateDeliveryStatus(deliveryId, 'uncertain', detail);
        return { status: 'uncertain', deliveryId, detail };
      }
      if (mode === 'skipped') {
        this.updateDeliveryStatus(deliveryId, 'skipped', reasonCode);
        return { status: 'skipped', deliveryId, detail: reasonCode };
      }
      const detail = mode === 'transient' ? `Pre-send prepare failed: ${reasonCode}` : reasonCode;
      this.updateDeliveryStatus(deliveryId, 'failed', detail);
      return { status: 'failed', deliveryId, detail };
    };
    const ownCheck = verifyExpectedOwnId(boundOwnId, this.getOwnId(), { rejectNewlyBound: true });
    if (!ownCheck.ok) {
      return rejectGuard(ownCheck.detail, 'failed');
    }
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
        return rejectGuard('owner_changed', 'skipped');
      }
    }
    if (skipEligibilityCheck || !memoRef) {
      return null;
    }
    const isOwnerChat = Boolean(liveOwnerId && session === liveOwnerId);
    if (!isOwnerChat && this.isChatPaused(session)) {
      return rejectGuard('chat_paused', 'skipped');
    }
    const nowMs = this.now();
    if (typeof memoRef.expiresAt === 'string' && memoRef.expiresAt.trim()) {
      const expiresMs = Date.parse(memoRef.expiresAt);
      if (Number.isFinite(expiresMs) && nowMs >= expiresMs) {
        return rejectGuard('memo_expired', 'skipped');
      }
    }
    const isNonOwnerGroup = Boolean(
      session && session.endsWith('@chatroom') && (!liveOwnerId || session !== liveOwnerId),
    );
    if (isNonOwnerGroup && isShanghaiQuietHours(nowMs)) {
      return rejectGuard('quiet_hours', 'skipped');
    }
    const checker = this.resolveEligibilityChecker();
    if (!checker) {
      return rejectGuard('eligibility_checker_unavailable', 'transient');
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
      return rejectGuard('eligibility_check_error', 'transient');
    }
    if (!result || typeof result.eligible !== 'boolean') {
      return rejectGuard('eligibility_check_error', 'transient');
    }
    if (!result.eligible) {
      const reasonCode = result.reasonCode || 'memo_ineligible';
      return rejectGuard(
        reasonCode,
        HOST_TRANSIENT_ELIGIBILITY_REASONS.has(reasonCode) ? 'transient' : 'skipped',
      );
    }
    return null;
  }

  queryMemoJobStatus(input: WechatMemoJobStatusQuery): WechatMemoJobStatusResult {
    if (typeof this.automation?.queryMemoJobStatus === 'function') {
      return this.automation.queryMemoJobStatus(input);
    }
    return queryProactiveMemoDeliveryStatus(
      this.db,
      input,
      (updatedAt) => updatedAt || this.now(),
    );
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
    const { limit, sinceTsMs } = normalizeRecentSessionQuery(params);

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
    const recent = readRecentSessionMessages(this.db, {
      chatId,
      limit,
      sinceTsMs,
      ownId,
      now: () => this.now(),
      skipIfMissingTable: true,
    });

    return {
      chatId,
      healthy,
      paused,
      ownId: ownId || undefined,
      ...recent,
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

    const entryOwnCheck = verifyExpectedOwnId(input.expectedOwnId, this.getOwnId());
    if (!entryOwnCheck.ok) {
      return {
        status: 'failed',
        detail: entryOwnCheck.detail,
      };
    }
    const boundOwnId = entryOwnCheck.expectedOwnId || entryOwnCheck.currentOwnId;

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

    const existing = getProactiveDeliveryByKey(this.db, idempotencyKey);
    const existingReplay = checkProactiveDeliveryReplay(existing, session);
    if (existingReplay) {
      return existingReplay;
    }

    const resolvedProtection = resolveProtectedDeliveryFields(existing, session, input);
    if (!resolvedProtection.ok) {
      return {
        status: 'failed',
        ...(existing?.id ? { deliveryId: existing.id } : {}),
        detail: resolvedProtection.detail,
      };
    }

    const stagedReplay = checkStagedDraftReplay(existing, mode);
    if (stagedReplay) {
      return stagedReplay;
    }

    const nowMs = this.now();
    const deliveryId = existing?.id ?? `wxp_${randomUUID()}`;
    const storedParts = [
      ...normalized.parts,
      ...(imagePath ? [`[image:${imagePath}]`] : []),
      ...(stickerId ? [`[sticker:${stickerId}]`] : []),
    ];
    const { effectiveReceiptOrigin, originMetaJson } = resolveProactiveReceiptOrigin(
      existing,
      storedParts,
      input.receiptOrigin,
    );
    const normalizedMemoRef = resolvedProtection.memoRef;
    const memoRefJson = normalizedMemoRef ? JSON.stringify(normalizedMemoRef) : null;
    const requireOwnerId = resolvedProtection.requireOwnerId;
    const expectedOwnerRevision = resolvedProtection.ownerRevision;
    const deliveryRecord = {
      id: deliveryId,
      idempotencyKey,
      session,
      parts: storedParts,
      mode,
      reason,
      clickedAt: null,
      nowMs,
      memoRefJson,
      requireOwnerId,
      ownerRevision: expectedOwnerRevision,
      originMetaJson,
    };

    if (mode === 'draft') {
      return stageProactiveDraft(this.db, deliveryRecord, {
        textPartCount: normalized.parts.length,
        hasImage: Boolean(imagePath),
        hasSticker: Boolean(stickerId),
        receiptOrigin: effectiveReceiptOrigin,
      });
    }

    upsertProactiveDelivery(this.db, {
      ...deliveryRecord,
      status: 'queued',
      detail: 'Queued for serialized GUI delivery',
    });

    const taskPromise: Promise<HostBridgeSendResponse> = this.enqueueSerialized<HostBridgeSendResponse>(
      async (): Promise<HostBridgeSendResponse> => {
      this.activeDeliveryId = deliveryId;
      try {
        const currentRow = getProactiveDeliveryStatusByKey(this.db, idempotencyKey);
        const currentReplay = checkProactiveDeliveryReplay(
          currentRow,
          session,
          effectiveReceiptOrigin,
        );
        if (currentReplay) {
          return currentReplay;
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

        const guardInput = {
          deliveryId,
          session,
          boundOwnId,
          memoRef: normalizedMemoRef,
          requireOwnerId,
          expectedOwnerRevision,
        };
        const preQueueGuardFailure = this.checkHostPreClickGuards(guardInput);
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
            ...guardInput,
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
          const postVerifyGuardFailure = this.checkHostPreClickGuards({
            ...guardInput,
            skipEligibilityCheck: true,
          });
          if (postVerifyGuardFailure) {
            return postVerifyGuardFailure;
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
          const preClickGuardFailure = this.checkHostPreClickGuards(guardInput);
          if (preClickGuardFailure) {
            return preClickGuardFailure;
          }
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
        this.updateDeliveryStatus(deliveryId, 'sent', detail, boundOwnId);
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

  private updateDeliveryStatus(
    id: string,
    status: string,
    detail: string,
    ownId?: string,
  ): void {
    updateProactiveDeliveryStatus(this.db, id, status, detail, this.now(), ownId);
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
    return handleBridgeHttpRequest(req, res, {
      allowLanHost: this.allowLanHost,
      resolveToken: () => this.resolveToken(),
      status: () => this.status(),
      recentMessages: (params) => this.recentMessages(params),
      send: (base, body) =>
        this.send({
          ...base,
          ...(body.memoRef !== undefined ? { memoRef: body.memoRef as WechatSendMemoRef } : {}),
        }),
      memoNudge: async (input) => {
        const result = await this.automation?.queueMemoNudge?.(input);
        return result ?? { status: 'failed', detail: 'wxarc native agent bridge unavailable' };
      },
      queryMemoJobStatus: (query) => this.queryMemoJobStatus(query),
    });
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

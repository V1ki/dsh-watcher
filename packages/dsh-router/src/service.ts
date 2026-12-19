import { createHash, randomUUID } from 'node:crypto';
import { PUBLIC_TAINT_WARNING_TEXT } from '@local/dsh-hub';
import type {
  AdminWechatHandleResult,
  AdminWechatMessage,
  HubOwnerAlertInput,
  HubService,
  IngestResult,
  NormalizedEvent,
  SessionVaultTier,
  ThreadLifecycleEvent,
  ThreadSubscription,
  ToolExecutionContext,
  TrustLevel,
  VaultVisibility,
  WechatReceiptOrigin,
  WechatSendResult,
} from '@local/dsh-hub/contracts';
import {
  RouterApprovals,
  type RouterApprovalExecutionLike,
  type RouterApprovalRequestLike,
} from './approvals.js';
import type {
  AttentionDecision,
  AttentionPolicy,
  AttentionPreviewInput,
  NotifyChannel,
  RouterDecisionRecord,
  RouterNotificationRecord,
  RouterStatsView,
  RouterStatusView,
  WorkerReportInput,
} from './contracts.js';
import type { ListDecisionsFilter, ListNotificationsFilter, RouterDb } from './db.js';
import {
  OwnerSessionBridge,
  extractShortId,
  formatOutboundReceiptLine,
  formatPushReceiptLine,
  type OwnerActiveTaskSummary,
  type OwnerReceiptBindingOptions,
  type OwnerSessionContextLike,
} from './owner-session.js';
import {
  DEFAULT_ATTENTION_POLICY,
  isWebActive,
  normalizeAttentionPolicy,
  resolveAttentionDestination,
} from './policy.js';
import {
  hasMutatingCuaCommand,
  isEscalatedSandboxRequest,
  isReadOnlyBash,
  needsOperationConfirmation,
  taskReusable,
  withinWorkspace,
} from './task-permissions.js';
import { triageEvent, type TriageLlmLike, type TriageLoggerLike } from './triage.js';
import {
  ROUTER_OWNER_PRESET_ID,
  ROUTER_WORKER_ACT_PRESET_ID,
  ROUTER_WORKER_READONLY_PRESET_ID,
  dispatchWorker,
  ensureSessionAgentPreset,
  registerRouterTools,
  resolveWorkerPrincipalSpec,
  runWithoutInitiator,
  sendWorkerFollowup,
  unwrapResolvedAgent,
  type AgentPresetsServiceLike,
  type RouterSendToTaskToolInput,
  type RouterTasksToolInput,
  type SessionControllerLike,
} from './worker-dispatcher.js';

const POLICY_META_KEY = 'attention_policy';
const OWNER_TURN_OVERRIDE_TTL_MS = 15 * 60_000;
const BATCH_SUMMARY_THRESHOLD = 3;
const WECHAT_INITIAL_RETRY_MS = 2 * 60_000;
const WECHAT_TICK_RETRY_BACKOFF_MS = 5 * 60_000;
const EXPIRED_TIME_NUDGE_MS = 2 * 60 * 60_000;
const DEFAULT_OWNER_ALERT_DEDUPE_WINDOW_MS = 30 * 60_000;
const DEFAULT_OWNER_ALERT_BURST_WINDOW_MS = 5 * 60_000;
const DEFAULT_OWNER_ALERT_BURST_LIMIT = 5;

const LIST_COMMANDS = new Set(['列表', '还有啥', '在忙啥', '任务', 'list']);
const ACTIVE_STATUS_COMMANDS = new Set(['进度', '怎么样了']);

function formatElapsedChinese(elapsedMs: number): string {
  const totalSec = Math.max(1, Math.round(elapsedMs / 1000));
  if (totalSec < 60) {
    return `${totalSec} 秒`;
  }
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (secs < 10 || mins >= 5) {
    return `${mins} 分钟`;
  }
  return `${mins} 分 ${secs} 秒`;
}

function formatActiveOwnerTaskLine(summary: OwnerActiveTaskSummary): string {
  const elapsed = formatElapsedChinese(summary.elapsedMs);
  const stepPart = summary.step !== null ? `第 ${summary.step} 步，` : '';
  if (summary.waitingApproval) {
    return `正在处理你的私聊任务（${stepPart}等待你的操作确认，已用 ${elapsed}）。`;
  }
  if (summary.activeToolCategory) {
    return `正在处理你的私聊任务（${stepPart}${summary.activeToolCategory}，已用 ${elapsed}）。`;
  }
  return `正在处理你的私聊任务（${stepPart}已用 ${elapsed}）。`;
}

const OWNER_SAFE_READ_TOOLS = new Set([
  'read',
  'read_file',
  'read_image',
  'grep',
  'glob',
  'find',
  'ls',
  'list_dir',
  'vault_search',
  'vault_context',
  'router_tasks',
  'router_send_to_task',
  'watch_list',
  'watch_update',
  'watch_cancel',
  'watch_stage_draft',
  'gh_stage_reply',
  'gh_stage_review',
  'wxarc_status',
  'wxarc_messages',
  'wxarc_targets',
  'wxarc_nas_search',
  'wxarc_read_media',
  'wxarc_sticker_search',
  'wxarc_sticker_library',
  'watcher_memo_add',
  'watcher_memo_list',
  'web_search',
  'ask_user_question',
  'job_output',
  'todoread',
  'todowrite',
  'skill',
]);

const OWNER_MEMO_WRITE_TOOLS = new Set([
  'watcher_memo_cancel',
  'watcher_memo_record_done',
  'watcher_memo_plan_update',
]);

function extractExecRunId(exec: unknown): string | undefined {
  if (!exec || typeof exec !== 'object') return undefined;
  const record = exec as Record<string, unknown>;
  for (const key of ['runId', 'turnId', 'requestId']) {
    const val = record[key];
    if (typeof val === 'string' && val.trim()) {
      return val.trim();
    }
  }
  return undefined;
}

function extractExecTurnNumber(exec: unknown): number | undefined {
  if (!exec || typeof exec !== 'object') return undefined;
  const raw = (exec as Record<string, unknown>).turn;
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : undefined;
}

function normalizeMemoRoomKey(raw: string | null | undefined): string {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed) return '';
  if (trimmed.toLowerCase().startsWith('wxarc:')) {
    return `wechat:${trimmed.slice('wxarc:'.length)}`;
  }
  return trimmed.includes(':') ? trimmed : `wechat:${trimmed}`;
}

function shortLine(text: string, maxLen = 68): string {
  const compact = text.replace(/\s+/g, ' ').trim();
  if (compact.length <= maxLen) return compact;
  return `${compact.slice(0, Math.max(1, maxLen - 1))}…`;
}

function normalizeAdminCommand(text: string): string {
  return text.trim().toLowerCase().replace(/[?？!！。.\s]+$/g, '');
}

function parsePrefixTaskRef(rawText: string): { ref: string; rest: string } | null {
  const bracketMatch = /^\[#([a-zA-Z0-9_-]{1,36})\](?:[\s:：,，]*([\s\S]*))?$/.exec(rawText);
  if (bracketMatch) {
    return { ref: bracketMatch[1], rest: (bracketMatch[2] ?? '').trim() };
  }
  const hashNumMatch = /^#(\d+)(?:[\s:：,，]+([\s\S]*))?$/.exec(rawText);
  if (hashNumMatch) {
    return { ref: hashNumMatch[1], rest: (hashNumMatch[2] ?? '').trim() };
  }
  const hashIdMatch = /^#([a-zA-Z0-9_-]{4,36})(?:[\s:：,，]+([\s\S]*))?$/.exec(rawText);
  if (hashIdMatch) {
    return { ref: hashIdMatch[1], rest: (hashIdMatch[2] ?? '').trim() };
  }
  return null;
}

function parseQuotedTaskRef(quotedText?: string): string | null {
  if (!quotedText?.trim()) return null;
  const match = /\[#([a-zA-Z0-9_-]{1,36})\]/.exec(quotedText);
  return match ? match[1] : null;
}

export interface RouterServiceContext extends OwnerSessionContextLike {
  llm?: TriageLlmLike;
  logger?: TriageLoggerLike;
}

export interface RouterRuntimeOptions {
  hub: HubService;
  db: RouterDb;
  ctx?: RouterServiceContext;
  llm?: TriageLlmLike | null;
  now?: () => Date;
  homeDir?: string;
  ownerDebounceMs?: number;
  ownerMediaCaptionDebounceMs?: number;
  pendingMediaHoldMaxMs?: number;
  ownerPromptTimeoutMs?: number;
  ownerTurnWatchdogMs?: number;
  ownerMemoTurnTimeoutMs?: number;
  ownerLivenessPollMs?: number;
  ownerLongTurnPollMs?: number;
  ownerLongTurnWarnMs?: number;
  ownerIdleRecheckMs?: number;
  ownerStateQueryTimeoutMs?: number;
  ownerNoEventReconcileMs?: number;
  ownerProgressFirstDelayMs?: number;
  ownerProgressRepeatDelayMs?: number;
  ownerProgressFollowupDelayMs?: number;
  ownerMaxProgressNotices?: number;
  ownerSteerAckToolMinMs?: number;
  ownerMaxMessageRetries?: number;
  ownerMessageRetryDelayMs?: number;
  ownerDeferredReceiptRetryBaseMs?: number;
  ownerAlertDedupeWindowMs?: number;
  ownerAlertBurstWindowMs?: number;
  ownerAlertBurstLimit?: number;
  approvalTtlMs?: number;
  initialPolicy?: Partial<AttentionPolicy>;
}

export interface SimulateEventInput {
  source?: string;
  type?: string;
  threadKey?: string;
  actor?: string;
  isBot?: boolean;
  trustLevel?: TrustLevel;
  summary?: string;
  urgent?: boolean;
  rawUrl?: string;
  payload?: Record<string, unknown>;
}

export interface SimulateEventResult {
  result: IngestResult;
  decision: RouterDecisionRecord | null;
}

interface RouteDeliveryOutcome {
  attention: AttentionDecision;
  notification: RouterNotificationRecord | null;
  deferred: boolean;
}

export class RouterRuntime {
  readonly hub: HubService;
  readonly db: RouterDb;
  readonly approvals: RouterApprovals;
  readonly ownerSession: OwnerSessionBridge;
  private readonly ctx?: RouterServiceContext;
  private readonly llmOverride?: TriageLlmLike | null;
  private readonly nowFn: () => Date;
  private readonly homeDir?: string;
  private readonly disposers: Array<() => void> = [];
  private readonly ownerAlertDedupe = new Map<string, number>();
  private readonly ownerAlertFallbackDedupe = new Map<string, number>();
  private readonly ownerAlertInFlight = new Set<string>();
  private readonly ownerAlertWindowSlots: Array<{ ts: number }> = [];
  private readonly ownerAlertDedupeWindowMs: number;
  private readonly ownerAlertBurstWindowMs: number;
  private readonly ownerAlertBurstLimit: number;
  private policy: AttentionPolicy;
  private disposed = false;

  constructor(options: RouterRuntimeOptions) {
    this.hub = options.hub;
    this.db = options.db;
    this.ctx = options.ctx;
    this.llmOverride = options.llm;
    this.nowFn = options.now ?? (() => new Date());
    this.homeDir = options.homeDir;
    this.ownerAlertDedupeWindowMs =
      typeof options.ownerAlertDedupeWindowMs === 'number' &&
      Number.isFinite(options.ownerAlertDedupeWindowMs) &&
      options.ownerAlertDedupeWindowMs > 0
        ? options.ownerAlertDedupeWindowMs
        : DEFAULT_OWNER_ALERT_DEDUPE_WINDOW_MS;
    this.ownerAlertBurstWindowMs =
      typeof options.ownerAlertBurstWindowMs === 'number' &&
      Number.isFinite(options.ownerAlertBurstWindowMs) &&
      options.ownerAlertBurstWindowMs > 0
        ? options.ownerAlertBurstWindowMs
        : DEFAULT_OWNER_ALERT_BURST_WINDOW_MS;
    this.ownerAlertBurstLimit =
      typeof options.ownerAlertBurstLimit === 'number' &&
      Number.isFinite(options.ownerAlertBurstLimit) &&
      options.ownerAlertBurstLimit > 0
        ? Math.floor(options.ownerAlertBurstLimit)
        : DEFAULT_OWNER_ALERT_BURST_LIMIT;
    this.policy = this.loadInitialPolicy(options.initialPolicy);

    this.approvals = new RouterApprovals({
      db: this.db,
      hub: this.hub,
      resolveOwnerId: () => this.resolveApprovalOwnerId(),
      resolveOwnerState: () => this.resolveApprovalOwnerState(),
      getOwnerSessionId: () => this.ownerSession.getSessionId(),
      pinApprovalReceiptBinding: (key, binding) =>
        this.ownerSession.captureAndPinReceiptBinding(key, binding),
      releaseApprovalReceiptCapture: (captureToken) =>
        this.ownerSession.releaseReceiptCapture(captureToken),
      injectApprovalReceipt: async (chatId, text, key, binding) => {
        if (!chatId || chatId.endsWith('@chatroom')) {
          return false;
        }
        return this.ownerSession.injectOutboundReceipt(text, key, {
          expectedOwnerId: binding.expectedOwnerId,
          expectedOwnerRevision: binding.expectedOwnerRevision,
          expectedSessionId: binding.expectedSessionId,
          requireExistingSession: binding.requireExistingSession,
          ...(binding.idempotentReplay ? { idempotentReplay: true } : {}),
          ...(binding.ledgerExistedBeforeCapture !== undefined
            ? { ledgerExistedBeforeCapture: binding.ledgerExistedBeforeCapture }
            : {}),
          ...(binding.captureToken ? { captureToken: binding.captureToken } : {}),
          ...(binding.receiptOrigin ? { receiptOrigin: binding.receiptOrigin } : {}),
        });
      },
      isRunActive: (runId) => this.ownerSession.getActiveRunId() === runId,
      now: () => this.nowFn().getTime(),
      ttlMs: options.approvalTtlMs,
    });

    this.ownerSession = new OwnerSessionBridge({
      hub: this.hub,
      db: this.db,
      ctx: this.ctx,
      homeDir: this.homeDir,
      debounceMs: options.ownerDebounceMs,
      mediaCaptionDebounceMs: options.ownerMediaCaptionDebounceMs,
      pendingMediaHoldMaxMs: options.pendingMediaHoldMaxMs,
      promptTimeoutMs: options.ownerPromptTimeoutMs,
      turnWatchdogMs: options.ownerTurnWatchdogMs,
      memoTurnTimeoutMs: options.ownerMemoTurnTimeoutMs,
      livenessPollMs: options.ownerLivenessPollMs,
      longTurnPollMs: options.ownerLongTurnPollMs,
      longTurnWarnMs: options.ownerLongTurnWarnMs,
      idleRecheckMs: options.ownerIdleRecheckMs,
      stateQueryTimeoutMs: options.ownerStateQueryTimeoutMs,
      noEventReconcileMs: options.ownerNoEventReconcileMs,
      progressFirstDelayMs: options.ownerProgressFirstDelayMs,
      progressRepeatDelayMs: options.ownerProgressRepeatDelayMs,
      progressFollowupDelayMs: options.ownerProgressFollowupDelayMs,
      maxProgressNotices: options.ownerMaxProgressNotices,
      steerAckToolMinMs: options.ownerSteerAckToolMinMs,
      maxMessageRetries: options.ownerMaxMessageRetries,
      messageRetryDelayMs: options.ownerMessageRetryDelayMs,
      deferredReceiptRetryBaseMs: options.ownerDeferredReceiptRetryBaseMs,
      resolveOwnerTarget: () => this.resolveApprovalOwnerId(),
      resolveOwnerState: () => this.resolveApprovalOwnerState(),
      hasPendingApproval: (runId) => this.approvals.hasPendingForRun(runId),
      onTurnEnded: ({ runId }) => {
        this.approvals.revoke(runId);
      },
    });

    this.warmupWorkerPrincipalsSync();
    void this.warmupWorkerPrincipalsAsync();

    const offUnclaimed = this.hub.onUnclaimedEvent((event, meta) =>
      this.handleUnclaimedEvent(event, meta),
    );
    this.disposers.push(offUnclaimed);

    if (typeof this.hub.onThreadLifecycle === 'function') {
      const offLifecycle = this.hub.onThreadLifecycle((lifecycle) =>
        this.handleThreadLifecycle(lifecycle),
      );
      this.disposers.push(offLifecycle);
    }

    if (typeof this.hub.guard?.registerGuard === 'function') {
      const offTurnResetGuard = this.hub.guard.registerGuard({
        name: 'router-turn-override-reset',
        beforeEnterRoom: (guardCtx) => {
          const incoming = guardCtx.event;
          if (incoming && incoming.trustLevel !== 'owner') {
            const sub = this.hub.resolveSubscription(incoming.source, incoming.threadKey);
            if (sub?.sessionId) {
              this.hub.clearSessionTurnOverride?.(sub.sessionId);
            }
          }
          return { allow: true };
        },
      });
      this.disposers.push(offTurnResetGuard);
    }

    if (typeof this.hub.registerConnector === 'function') {
      const offConnector = this.hub.registerConnector({
        id: 'router',
        label: 'Router 大脑',
        kind: 'trigger',
        panelId: 'dsh-router-panel',
        panelLabel: 'Router',
        health: () => {
          const st = this.getStatus();
          return {
            ok: true,
            detail: st.enabled
              ? `${st.currentSlot} -> ${st.currentDestination} (subs=${st.activeSubscriptions})`
              : 'disabled',
          };
        },
      });
      this.disposers.push(offConnector);
    }

    const offTools = registerRouterTools(this.ctx, {
      hub: this.hub,
      submitWorkerReport: (report) => this.submitWorkerReport(report),
      listTasks: (input) => this.handleListTasksTool(input),
      sendToTask: (input) => this.handleSendToTaskTool(input),
    });
    this.disposers.push(offTools);

    this.mountExecutionGuards();

    if (typeof this.hub.registerAdminWechatHandler === 'function') {
      const offAdminWechat = this.hub.registerAdminWechatHandler((msg) =>
        this.handleAdminWechatMessage(msg),
      );
      this.disposers.push(offAdminWechat);
    }

    if (this.hub.registerOwnerWechatHooks) {
      this.disposers.push(this.hub.registerOwnerWechatHooks({
        memo: (input, controllerId, signal) => this.ownerSession.enqueueMemo(input, controllerId, signal),
        captureReceiptContext: (idempotencyKey, hints) =>
          this.ownerSession.captureAndPinReceiptBinding(idempotencyKey, hints),
        releaseReceiptCapture: (captureToken) =>
          this.ownerSession.releaseReceiptCapture(captureToken),
        receipt: async (chatId, text, key, context) => {
          const hasExplicitPreSendBinding = Boolean(
            context?.captureToken || context?.expectedSessionId !== undefined,
          );
          const rawSessionId =
            context && context.expectedSessionId !== undefined
              ? context.expectedSessionId
              : this.ownerSession.getSessionId();
          const rawRequireExisting =
            context && context.requireExistingSession !== undefined
              ? context.requireExistingSession
              : Boolean(rawSessionId);
          const rawOwnerRevision =
            context && context.expectedOwnerRevision !== undefined
              ? context.expectedOwnerRevision
              : undefined;
          const ownBinding = {
            ...(context?.expectedOwnerId !== undefined
              ? { expectedOwnerId: context.expectedOwnerId }
              : chatId && !chatId.endsWith('@chatroom')
                ? { expectedOwnerId: chatId }
                : {}),
            ...(rawOwnerRevision !== undefined ? { expectedOwnerRevision: rawOwnerRevision } : {}),
            expectedSessionId: rawSessionId,
            requireExistingSession: rawRequireExisting,
          };
          const receiptLine = formatOutboundReceiptLine(text);
          const receiptGate = this.ownerSession.prepareReceiptEntry(key, {
            idempotentReplay: context?.idempotentReplay,
            ledgerExistedBeforeCapture: context?.ledgerExistedBeforeCapture,
            captureToken: context?.captureToken,
            ...(hasExplicitPreSendBinding ? { ownBinding } : {}),
            ...(context?.receiptOrigin ? { receiptOrigin: context.receiptOrigin } : {}),
            ...(receiptLine ? { originalLines: [receiptLine] } : {}),
          });
          if (receiptGate === 'rejected') {
            return false;
          }
          if (receiptGate === 'already_injected') {
            if (!this.ownerSession.needsAlreadyInjectedRecoveryCheck(key)) {
              return true;
            }
            return this.ownerSession.injectOutboundReceipt(text, key, {
              ...(context ?? {}),
              ...(chatId && !chatId.endsWith('@chatroom') && context?.expectedOwnerId === undefined
                ? { expectedOwnerId: chatId }
                : {}),
              idempotentReplay: true,
            });
          }
          const pinned = this.ownerSession.pinOutboundReceiptBinding(
            key,
            ownBinding,
            context?.idempotentReplay !== true,
            context?.captureToken,
            hasExplicitPreSendBinding,
            context?.receiptOrigin,
            receiptLine ? [receiptLine] : undefined,
          );
          const preLookupSessionId =
            pinned.expectedSessionId !== undefined ? pinned.expectedSessionId : rawSessionId;
          const requireExistingSession =
            pinned.requireExistingSession !== undefined
              ? pinned.requireExistingSession
              : rawRequireExisting;
          const pinnedOwnerId =
            typeof pinned.expectedOwnerId === 'string' && pinned.expectedOwnerId.trim()
              ? pinned.expectedOwnerId.trim()
              : chatId;
          const pinnedOwnerRevision =
            pinned.expectedOwnerRevision !== undefined
              ? pinned.expectedOwnerRevision
              : rawOwnerRevision;
          const ownerState = await this.resolveApprovalOwnerState();
          if (ownerState.unavailable || ownerState.lookupError) {
            return false;
          }
          if (
            !chatId ||
            chatId !== ownerState.ownerId ||
            chatId !== pinnedOwnerId ||
            chatId.endsWith('@chatroom')
          ) {
            this.ownerSession.rejectOutboundReceiptKey(key);
            return false;
          }
          if (
            pinnedOwnerRevision !== undefined &&
            pinnedOwnerRevision !== null &&
            ownerState.ownerRevision !== pinnedOwnerRevision
          ) {
            this.ownerSession.rejectOutboundReceiptKey(key);
            return false;
          }
          return this.ownerSession.injectOutboundReceipt(text, key, {
            expectedOwnerId: pinnedOwnerId,
            expectedOwnerRevision:
              pinnedOwnerRevision !== undefined && pinnedOwnerRevision !== null
                ? pinnedOwnerRevision
                : ownerState.ownerRevision,
            expectedSessionId: preLookupSessionId,
            requireExistingSession,
            ...(context?.idempotentReplay ? { idempotentReplay: true } : {}),
            ...(context?.ledgerExistedBeforeCapture !== undefined
              ? { ledgerExistedBeforeCapture: context.ledgerExistedBeforeCapture }
              : {}),
            ...(context?.captureToken ? { captureToken: context.captureToken } : {}),
            ...(context?.receiptOrigin ? { receiptOrigin: context.receiptOrigin } : {}),
          });
        },
      }));
    }

    if (typeof this.hub.onAdminMediaPending === 'function') {
      const offAdminMediaPending = this.hub.onAdminMediaPending((id, pending) => {
        if (pending) {
          this.ownerSession.holdPendingMedia(id);
        } else {
          this.ownerSession.releasePendingMedia(id);
        }
      });
      this.disposers.push(offAdminMediaPending);
    }

    if (typeof this.hub.registerOwnerAlertHandler === 'function') {
      const offOwnerAlert = this.hub.registerOwnerAlertHandler((alert) =>
        this.handleOwnerAlert(alert),
      );
      this.disposers.push(offOwnerAlert);
    }
  }

  private loadInitialPolicy(override?: Partial<AttentionPolicy>): AttentionPolicy {
    const raw = this.db.getMeta(POLICY_META_KEY);
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as Partial<AttentionPolicy>;
        const migrated = normalizeAttentionPolicy({ ...DEFAULT_ATTENTION_POLICY, ...parsed });
        if (!override) {
          const serialized = JSON.stringify(migrated);
          if (serialized !== raw) {
            this.db.setMeta(POLICY_META_KEY, serialized);
          }
          return migrated;
        }
        return normalizeAttentionPolicy({ ...migrated, ...override });
      } catch {
      }
    }
    const normalized = normalizeAttentionPolicy({ ...DEFAULT_ATTENTION_POLICY, ...(override ?? {}) });
    this.db.setMeta(POLICY_META_KEY, JSON.stringify(normalized));
    return normalized;
  }

  private savePolicy(next: AttentionPolicy): AttentionPolicy {
    this.policy = normalizeAttentionPolicy(next);
    this.db.setMeta(POLICY_META_KEY, JSON.stringify(this.policy));
    return this.getPolicy();
  }

  private resolveLlm(): TriageLlmLike | null {
    if (this.llmOverride !== undefined) return this.llmOverride;
    if (!this.ctx) return null;
    if (typeof this.ctx.get === 'function') {
      return (this.ctx.get('llm') as TriageLlmLike | undefined) ?? null;
    }
    return this.ctx.llm ?? null;
  }

  private resolveLogger(): TriageLoggerLike | null {
    if (!this.ctx) return null;
    if (typeof this.ctx.get === 'function') {
      const fromGet = this.ctx.get('logger') as TriageLoggerLike | undefined;
      if (fromGet) return fromGet;
    }
    return this.ctx.logger ?? null;
  }

  private async resolveApprovalOwnerState(): Promise<{
    ownerId: string;
    ownerRevision: number | null;
    unavailable?: boolean;
    lookupError?: boolean;
  }> {
    try {
      const transport = this.hub.getWechatTransport?.();
      if (!transport || typeof transport.status !== 'function') {
        return { ownerId: '', ownerRevision: null, unavailable: true };
      }
      const status = await transport.status();
      if (!status || status.ok === false) {
        return { ownerId: '', ownerRevision: null, unavailable: true, lookupError: true };
      }
      const controllerId = status.controllerId?.trim() ?? '';
      const ownerRevision =
        typeof status.ownerRevision === 'number' && Number.isFinite(status.ownerRevision)
          ? status.ownerRevision
          : null;
      if (!controllerId || controllerId === 'filehelper' || controllerId.endsWith('@chatroom')) {
        return { ownerId: '', ownerRevision };
      }
      return { ownerId: controllerId, ownerRevision };
    } catch {
      return { ownerId: '', ownerRevision: null, unavailable: true, lookupError: true };
    }
  }

  private async resolveApprovalOwnerId(): Promise<string> {
    const state = await this.resolveApprovalOwnerState();
    return state.ownerId;
  }

  private async resolveWechatTargetBinding(): Promise<{
    target: string;
    dynamicOwner: boolean;
    ownerRevision: number | null;
  }> {
    const configured = this.policy.wechatTarget?.trim() ?? '';
    if (configured && configured !== 'filehelper') {
      return {
        target: configured,
        dynamicOwner: false,
        ownerRevision: null,
      };
    }
    try {
      const status = await this.hub.getWechatTransport?.()?.status();
      const controllerId = status?.controllerId?.trim() ?? '';
      const ownerRevision =
        typeof status?.ownerRevision === 'number' && Number.isFinite(status.ownerRevision)
          ? status.ownerRevision
          : null;
      if (controllerId && controllerId !== 'filehelper' && !controllerId.endsWith('@chatroom')) {
        return {
          target: controllerId,
          dynamicOwner: true,
          ownerRevision,
        };
      }
      if (controllerId) {
        return {
          target: controllerId,
          dynamicOwner: false,
          ownerRevision: null,
        };
      }
    } catch {
    }
    return {
      target: configured || 'filehelper',
      dynamicOwner: false,
      ownerRevision: null,
    };
  }

  private async capturePreSendReceiptBinding(
    targetBinding: {
      target: string;
      dynamicOwner: boolean;
      ownerRevision: number | null;
    },
    preLookupSessionId: string | null = this.ownerSession.getSessionId(),
    idempotencyKey?: string,
    originalLines?: string[],
  ): Promise<OwnerReceiptBindingOptions | null> {
    let base: OwnerReceiptBindingOptions;
    if (targetBinding.dynamicOwner) {
      base = {
        expectedOwnerId: targetBinding.target,
        expectedOwnerRevision: targetBinding.ownerRevision,
        expectedSessionId: preLookupSessionId,
        requireExistingSession: Boolean(preLookupSessionId),
      };
    } else {
      const ownerState = await this.resolveApprovalOwnerState();
      if (
        ownerState.unavailable ||
        ownerState.lookupError ||
        !ownerState.ownerId ||
        targetBinding.target !== ownerState.ownerId
      ) {
        return null;
      }
      base = {
        expectedOwnerId: ownerState.ownerId,
        expectedOwnerRevision: ownerState.ownerRevision,
        expectedSessionId: preLookupSessionId,
        requireExistingSession: Boolean(preLookupSessionId),
      };
    }
    const normalizedKey = typeof idempotencyKey === 'string' ? idempotencyKey.trim() : '';
    if (!normalizedKey) {
      return {
        ...base,
        ...(originalLines && originalLines.length > 0 ? { originalLines } : {}),
      };
    }
    const pinned = this.ownerSession.captureAndPinReceiptBinding(normalizedKey, {
      ...base,
      ...(originalLines && originalLines.length > 0 ? { originalLines } : {}),
    });
    return {
      expectedOwnerId:
        pinned.expectedOwnerId !== undefined ? pinned.expectedOwnerId : base.expectedOwnerId,
      expectedOwnerRevision:
        pinned.expectedOwnerRevision !== undefined
          ? pinned.expectedOwnerRevision
          : base.expectedOwnerRevision,
      expectedSessionId:
        pinned.expectedSessionId !== undefined
          ? pinned.expectedSessionId
          : base.expectedSessionId,
      requireExistingSession:
        pinned.requireExistingSession !== undefined
          ? Boolean(pinned.requireExistingSession)
          : base.requireExistingSession,
      dedupeKey: normalizedKey,
      ...(pinned.ledgerExistedBeforeCapture !== undefined
        ? { ledgerExistedBeforeCapture: pinned.ledgerExistedBeforeCapture }
        : {}),
      ...(pinned.captureToken ? { captureToken: pinned.captureToken } : {}),
      ...(pinned.originalLines && pinned.originalLines.length > 0
        ? { originalLines: pinned.originalLines }
        : originalLines && originalLines.length > 0
          ? { originalLines }
          : {}),
    };
  }

  private buildReceiptOriginFromBinding(
    binding: OwnerReceiptBindingOptions | null | undefined,
    fallbackLines?: string[],
  ): WechatReceiptOrigin | undefined {
    if (!binding) return undefined;
    const lines =
      Array.isArray(binding.originalLines) && binding.originalLines.length > 0
        ? binding.originalLines
        : fallbackLines && fallbackLines.length > 0
          ? fallbackLines
          : undefined;
    const ownerId =
      typeof binding.expectedOwnerId === 'string' && binding.expectedOwnerId.trim()
        ? binding.expectedOwnerId.trim()
        : undefined;
    const ownerRevision =
      binding.expectedOwnerRevision !== undefined ? binding.expectedOwnerRevision : undefined;
    const sessionId =
      binding.expectedSessionId !== undefined ? binding.expectedSessionId : undefined;
    if (
      ownerId === undefined &&
      ownerRevision === undefined &&
      sessionId === undefined &&
      !lines
    ) {
      return undefined;
    }
    return {
      ...(ownerId !== undefined ? { ownerId } : {}),
      ...(ownerRevision !== undefined ? { ownerRevision } : {}),
      ...(sessionId !== undefined ? { sessionId } : {}),
      ...(lines ? { lines } : {}),
    };
  }

  private async resolveWechatTarget(): Promise<string> {
    const binding = await this.resolveWechatTargetBinding();
    return binding.target;
  }

  private inferHistoricalPrincipal(decision: RouterDecisionRecord): {
    tier: SessionVaultTier;
    trustLevel: TrustLevel;
    targetCircle: VaultVisibility;
    repoName: string | null;
  } {
    const sourceLower = decision.source.trim().toLowerCase();
    const normalizedThreadKey =
      sourceLower === 'github'
        ? decision.threadKey.trim().replace(/^github:/i, '')
        : decision.threadKey.trim();
    const hashIdx = normalizedThreadKey.indexOf('#');
    const repoCandidate =
      hashIdx > 0 ? normalizedThreadKey.slice(0, hashIdx) : normalizedThreadKey;
    const repoName =
      sourceLower === 'github' && /^[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+$/.test(repoCandidate)
        ? repoCandidate
        : null;
    const isWorkSource =
      sourceLower === 'dingtalk' ||
      sourceLower.startsWith('dingtalk') ||
      sourceLower === 'feishu' ||
      sourceLower === 'lark' ||
      sourceLower === 'jira' ||
      sourceLower === 'linear' ||
      sourceLower === 'slack' ||
      sourceLower === 'work';
    const targetCircle: VaultVisibility =
      decision.targetCircle ?? (sourceLower === 'github' ? 'external' : isWorkSource ? 'work' : 'external');
    const trustLevel: TrustLevel = decision.trustLevel ?? 'triage';
    const tier: SessionVaultTier =
      trustLevel === 'owner' ? 3 : targetCircle === 'work' || isWorkSource ? 2 : 1;
    return { tier, trustLevel, targetCircle, repoName };
  }

  private warmupWorkerPrincipalsSync(): void {
    if (typeof this.hub.registerSessionPrincipal !== 'function') return;
    const rows = this.db.listDecisionsWithWorkerSession();
    const seen = new Set<string>();
    for (const decision of rows) {
      const sid = decision.workerSessionId?.trim();
      if (!sid || seen.has(sid)) continue;
      seen.add(sid);
      const spec = this.inferHistoricalPrincipal(decision);
      this.hub.registerSessionPrincipal({
        sessionId: sid,
        role: 'worker',
        tier: spec.tier,
        trustLevel: spec.trustLevel,
        boundSource: decision.source,
        boundThreadKey: decision.threadKey,
        boundDecisionId: decision.id,
        boundRepo: spec.repoName,
        targetCircle: spec.targetCircle,
      });
    }
  }

  private async warmupWorkerPrincipalsAsync(): Promise<void> {
    if (this.disposed || typeof this.hub.registerSessionPrincipal !== 'function') return;
    const rows = this.db.listDecisionsWithWorkerSession();
    const seen = new Set<string>();
    for (const decision of rows) {
      if (this.disposed) return;
      const sid = decision.workerSessionId?.trim();
      if (!sid || seen.has(sid)) continue;
      seen.add(sid);
      try {
        const spec = await resolveWorkerPrincipalSpec(this.hub, {
          source: decision.source,
          threadKey: decision.threadKey,
          actor: decision.actor,
          trustLevel: decision.trustLevel ?? undefined,
          targetCircleHint: decision.targetCircle ?? undefined,
        });
        this.hub.registerSessionPrincipal({
          sessionId: sid,
          role: 'worker',
          tier: spec.tier,
          trustLevel: spec.trustLevel,
          boundSource: decision.source,
          boundThreadKey: decision.threadKey,
          boundDecisionId: decision.id,
          boundRepo: spec.repoName,
          targetCircle: spec.targetCircle,
        });
      } catch {
      }
    }

    const presets = (
      typeof this.ctx?.get === 'function' ? this.ctx.get('agentPresets') : this.ctx?.agentPresets
    ) as AgentPresetsServiceLike | undefined;
    const controller = (
      typeof this.ctx?.get === 'function'
        ? this.ctx.get('sessionController')
        : this.ctx?.sessionController
    ) as SessionControllerLike | undefined;
    if (!presets?.resolve || !controller?.resolveAgent) return;

    await new Promise((r) => setTimeout(r, 0));
    if (this.disposed) return;

    await this.ownerSession.refreshOwnerChatId();

    const savedOwnerId = this.ownerSession.getSessionId();
    if (savedOwnerId) {
      try {
        const ownerAgent = unwrapResolvedAgent(
          await runWithoutInitiator(this.ctx, () => controller.resolveAgent!(savedOwnerId)),
        );
        if (ownerAgent) {
          await ensureSessionAgentPreset(this.ctx, ownerAgent, ROUTER_OWNER_PRESET_ID);
        }
      } catch {
      }
    }

    const activeSubs = this.hub.listSubscriptions({ status: 'active' });
    for (const sub of activeSubs) {
      if (this.disposed) return;
      if (sub.owner !== 'router' || !sub.sessionId) continue;
      const decision = rows.find((d) => d.workerSessionId === sub.sessionId);
      const targetPreset =
        decision?.level === 'act' ? ROUTER_WORKER_ACT_PRESET_ID : ROUTER_WORKER_READONLY_PRESET_ID;
      try {
        const workerAgent = unwrapResolvedAgent(
          await runWithoutInitiator(this.ctx, () => controller.resolveAgent!(sub.sessionId)),
        );
        if (workerAgent) {
          await ensureSessionAgentPreset(this.ctx, workerAgent, targetPreset);
        }
      } catch {
      }
    }
  }

  private handleThreadLifecycle(lifecycle: ThreadLifecycleEvent): void {
    if (this.disposed) return;
    if (
      lifecycle.state !== 'closed' &&
      lifecycle.state !== 'merged' &&
      lifecycle.state !== 'ended'
    ) {
      return;
    }
    const nowIso = this.nowFn().toISOString();
    const result = this.db.resolveDecisionsByThread(
      lifecycle.source,
      lifecycle.threadKey,
      nowIso,
    );
    for (const workerSid of result.workerSessionIds) {
      this.hub.clearSessionTurnOverride?.(workerSid);
    }
    if (lifecycle.subscription?.sessionId) {
      this.hub.clearSessionTurnOverride?.(lifecycle.subscription.sessionId);
    }
  }

  private mountExecutionGuards(): void {
    if (typeof this.ctx?.on !== 'function') return;

    const offPre = this.ctx.on(
      'tools/pre-execute',
      async (
        exec: RouterApprovalExecutionLike & ToolExecutionContext,
        next: () => Promise<{ kind: string; reason?: string }>,
      ) => this.handlePreExecuteTool(exec, next),
      { prepend: true },
    );
    if (typeof offPre === 'function') this.disposers.push(offPre as () => void);

    const offResult = this.ctx.on(
      'tools/result',
      (exec: RouterApprovalExecutionLike) => {
        this.approvals.release(exec);
      },
    );
    if (typeof offResult === 'function') this.disposers.push(offResult as () => void);

    const offApproval = this.ctx.on(
      'approval/request',
      (req: RouterApprovalRequestLike, next: () => Promise<string>) => {
        if (!req?.agent?.id || !req.callId?.trim()) return next();
        const principal = this.hub.resolveSessionPrincipal?.({ agent: req.agent });
        if (!principal || principal.role !== 'owner_session') {
          return next();
        }
        const rootId = principal.rootSessionId ?? principal.sessionId ?? req.agent.id;
        const activeRunId = this.ownerSession.getActiveRunId();
        const runId = activeRunId ?? `owner:${rootId}:call:${req.callId.trim()}`;
        return this.approvals.request(req, next, {
          id: runId,
          allowTaskGrant: Boolean(activeRunId),
        });
      },
      { prepend: true },
    );
    if (typeof offApproval === 'function') this.disposers.push(offApproval as () => void);

    const offInbox = this.ctx.on(
      'agent/inbox/inserted',
      (payloadArg: Record<string, unknown> | undefined) => {
        const payload = payloadArg ?? {};
        const agentObj = payload.agent as { id?: string } | undefined;
        const sessionId =
          agentObj?.id ?? (typeof payload.sessionId === 'string' ? payload.sessionId : '');
        if (!sessionId) return;
        const principal = this.hub.getSessionPrincipal?.(sessionId);
        if (!principal || principal.role !== 'worker') return;
        const message = (payload.message ?? payload.item) as Record<string, unknown> | undefined;
        const source = message?.source as { kind?: string; source?: string; trust?: string } | undefined;
        const isOwnerInitiated =
          (source?.kind === 'dsh-router:worker' &&
            (source.source === 'wechat-admin' || source.source === 'owner-bridge')) ||
          source?.trust === 'owner';
        if (!isOwnerInitiated) {
          this.hub.clearSessionTurnOverride?.(sessionId);
        }
      },
    );
    if (typeof offInbox === 'function') this.disposers.push(offInbox as () => void);
  }

  private readCtxService<T>(key: 'permissionPresets' | 'sandboxPolicy' | 'approval' | 'agents'): T | undefined {
    if (!this.ctx) return undefined;
    if (typeof this.ctx.get === 'function') {
      const fromGet = this.ctx.get(key) as T | undefined;
      if (fromGet !== undefined) return fromGet;
    }
    return (this.ctx as Record<string, unknown>)[key] as T | undefined;
  }

  private resolveLiveSession(
    exec: RouterApprovalExecutionLike & ToolExecutionContext,
  ): unknown {
    if (exec.agent?.session) {
      return exec.agent.session;
    }
    const agentId = exec.agent?.id?.trim();
    if (!agentId) return undefined;
    const agents = this.readCtxService<RouterServiceContext['agents']>('agents');
    return agents?.get?.(agentId)?.session;
  }

  private isExplicitTopLevelDangerFullAccess(
    principal: { role: string; isSubagent?: boolean; delegationDepth: number },
    exec: RouterApprovalExecutionLike & ToolExecutionContext,
  ): boolean {
    if (
      principal.role !== 'owner_session' ||
      principal.isSubagent ||
      principal.delegationDepth !== 0
    ) {
      return false;
    }
    const session = this.resolveLiveSession(exec);
    if (!session) {
      return false;
    }
    const permissionPresets =
      this.readCtxService<RouterServiceContext['permissionPresets']>('permissionPresets');
    const sandboxPolicy =
      this.readCtxService<RouterServiceContext['sandboxPolicy']>('sandboxPolicy');

    let presetConfirmed = false;
    if (typeof permissionPresets?.current === 'function') {
      try {
        if (permissionPresets.current(session) !== 'danger-full-access') {
          return false;
        }
        presetConfirmed = true;
      } catch {
        return false;
      }
    } else if (typeof permissionPresets?.permissionState === 'function') {
      try {
        const state = permissionPresets.permissionState(session);
        if (!state || typeof state !== 'object' || state.preset !== 'danger-full-access') {
          return false;
        }
        presetConfirmed = true;
      } catch {
        return false;
      }
    }
    if (!presetConfirmed) {
      return false;
    }

    let sandboxCheckerPresent = false;
    let sandboxConfirmed = false;
    if (typeof sandboxPolicy?.overrideOf === 'function') {
      sandboxCheckerPresent = true;
      try {
        const override = sandboxPolicy.overrideOf(session);
        if (override === 'danger-full-access') {
          sandboxConfirmed = true;
        } else if (override !== undefined && override !== null) {
          return false;
        }
      } catch {
        return false;
      }
    }
    if (typeof sandboxPolicy?.resolve === 'function') {
      sandboxCheckerPresent = true;
      try {
        const resolved = sandboxPolicy.resolve({ session });
        if (resolved?.mode === 'danger-full-access') {
          sandboxConfirmed = true;
        } else if (resolved?.mode !== undefined) {
          return false;
        }
      } catch {
        return false;
      }
    }
    if (!sandboxConfirmed && typeof permissionPresets?.permissionState === 'function') {
      sandboxCheckerPresent = true;
      try {
        const state = permissionPresets.permissionState(session);
        if (state && typeof state === 'object' && state.sandbox === 'danger-full-access') {
          sandboxConfirmed = true;
        } else if (state && typeof state === 'object' && state.sandbox !== undefined) {
          return false;
        }
      } catch {
        return false;
      }
    }
    if (sandboxCheckerPresent && !sandboxConfirmed) {
      return false;
    }

    return true;
  }

  private isEffectiveApprovalNever(
    exec: RouterApprovalExecutionLike & ToolExecutionContext,
  ): boolean {
    const session = this.resolveLiveSession(exec);
    if (!session) {
      return false;
    }
    const approval = this.readCtxService<RouterServiceContext['approval']>('approval');
    if (typeof approval?.effectivePolicy === 'function') {
      try {
        const policy = approval.effectivePolicy(session);
        if (typeof policy === 'string' && policy.trim() !== '') {
          return policy === 'never';
        }
      } catch {
      }
    }
    if (typeof approval?.overrideOf === 'function') {
      try {
        const override = approval.overrideOf(session);
        if (typeof override === 'string' && override.trim() !== '') {
          return override === 'never';
        }
      } catch {
      }
    }
    if (approval?.config?.policy === 'never') {
      return true;
    }
    const permissionPresets =
      this.readCtxService<RouterServiceContext['permissionPresets']>('permissionPresets');
    if (typeof permissionPresets?.permissionState === 'function') {
      try {
        const state = permissionPresets.permissionState(session);
        if (state && typeof state === 'object') {
          if (typeof state.approval === 'string' && state.approval.trim() !== '') {
            return state.approval === 'never';
          }
        }
      } catch {
      }
    }
    if (typeof permissionPresets?.current === 'function') {
      try {
        if (permissionPresets.current(session) === 'danger-full-access') {
          return true;
        }
      } catch {
      }
    }
    return false;
  }

  private async handlePreExecuteTool(
    exec: RouterApprovalExecutionLike & ToolExecutionContext,
    next: () => Promise<{ kind: string; reason?: string }>,
  ): Promise<{ kind: string; reason?: string }> {
    const principal = this.hub.resolveSessionPrincipal?.(exec);
    if (!principal) {
      return next();
    }
    const rootId = principal.rootSessionId ?? principal.sessionId ?? '';

    const execRunId = extractExecRunId(exec);
    const execTurn = extractExecTurnNumber(exec);
    if (
      rootId === this.ownerSession.getSessionId() &&
      this.ownerSession.isMemoTurn(execRunId, execTurn)
    ) {
      return { kind: 'deny', reason: '便签提醒只生成私聊正文，本轮不调用工具。' };
    }

    if (exec.name === 'wxarc_proactive_send') {
      if (
        (principal.role === 'owner_session' || principal.role === 'interactive') &&
        principal.tier === 3 &&
        !principal.isSubagent &&
        principal.delegationDepth === 0
      ) {
        return { kind: 'allow' };
      }
      return {
        kind: 'deny',
        reason: '只有顶层主人会话可以直接主动发送微信消息。',
      };
    }

    if (principal.role !== 'owner_session' && principal.role !== 'worker') {
      return next();
    }

    if (principal.role === 'worker') {
      const isTainted =
        principal.tainted || (rootId ? this.hub.isSessionTainted?.(rootId) === true : false);
      if (isTainted) {
        if (exec.name === 'web_fetch' || exec.name === 'web_search') {
          return {
            kind: 'deny',
            reason: '后台任务会话已读取内部/私人记录（tainted），禁止调用外部联网工具（web_fetch / web_search）。',
          };
        }
        if (isEscalatedSandboxRequest(exec.arguments)) {
          return {
            kind: 'deny',
            reason: '后台任务会话已读取内部/私人记录（tainted），禁止申请沙箱提权（sandbox_permissions）。',
          };
        }
      }
      return next();
    }

    const activeRunId = this.ownerSession.getActiveRunId();
    const hasActiveRun = Boolean(activeRunId);
    const run = activeRunId ? { id: activeRunId } : null;
    this.approvals.capture(exec, activeRunId ?? undefined);

    if (exec.name === 'web_fetch') {
      const turnPrivateRead =
        principal.turnPrivateRead || (rootId ? this.hub.isTurnPrivateRead?.(rootId) === true : false);
      if (turnPrivateRead) {
        this.approvals.eligible(exec, false);
        if (this.isEffectiveApprovalNever(exec)) {
          return {
            kind: 'deny',
            reason: '本轮已读取内部/私人记录，当前会话处于免审批模式，已直接拦截外部 web_fetch 以防信息外泄。',
          };
        }
        return {
          kind: 'ask',
          reason: '本轮已读取内部/私人记录，调用 web_fetch 访问外部链接需要主人微信确认码。',
        };
      }
      const base = await next();
      if (base.kind === 'allow') {
        return base;
      }
      if (base.kind === 'ask') {
        const reusable = hasActiveRun && taskReusable(exec);
        this.approvals.eligible(exec, reusable);
        if (reusable && run && this.approvals.hasGrant(run.id)) {
          await this.approvals.syncCurrentOwner();
          if (this.approvals.allows(exec, run)) {
            return { kind: 'allow' };
          }
        }
      }
      return base;
    }

    if (exec.name === 'bash') {
      const command = exec.arguments?.command;
      if (principal.role === 'owner_session' && hasMutatingCuaCommand(command)) {
        return {
          kind: 'deny',
          reason: '禁止在主人会话的终端中执行会操作界面的 cua 命令；发送微信消息请使用 wxarc_proactive_send。',
        };
      }
      if (this.isExplicitTopLevelDangerFullAccess(principal, exec)) {
        return { kind: 'allow' };
      }
      if (
        needsOperationConfirmation(exec) ||
        isEscalatedSandboxRequest(exec.arguments)
      ) {
        this.approvals.eligible(exec, false);
        return {
          kind: 'ask',
          reason: '涉及删除、安装、提权或系统变更的终端命令需要主人微信确认码。',
        };
      }
      if (isReadOnlyBash(command, exec.arguments)) {
        return { kind: 'allow' };
      }
      const base = await next();
      if (base.kind === 'allow') {
        return base;
      }
      if (base.kind === 'ask') {
        const reusable = hasActiveRun && taskReusable(exec);
        this.approvals.eligible(exec, reusable);
        if (reusable && run && this.approvals.hasGrant(run.id)) {
          await this.approvals.syncCurrentOwner();
          if (this.approvals.allows(exec, run)) {
            return { kind: 'allow' };
          }
        }
      }
      return base;
    }

    if (exec.name === 'write' || exec.name === 'edit') {
      const targetPath =
        exec.arguments?.file_path ?? exec.arguments?.path ?? exec.arguments?.target_file;
      if (
        withinWorkspace(this.ownerSession.workspacePath, targetPath) ||
        this.isExplicitTopLevelDangerFullAccess(principal, exec)
      ) {
        return { kind: 'allow' };
      }
      this.approvals.eligible(exec, false);
      return {
        kind: 'ask',
        reason: '写入或编辑个人工作区外的文件需要主人微信确认码。',
      };
    }

    if (OWNER_SAFE_READ_TOOLS.has(exec.name)) {
      return { kind: 'allow' };
    }

    if (OWNER_MEMO_WRITE_TOOLS.has(exec.name)) {
      return this.evaluateOwnerMemoWriteApproval(principal, exec, next);
    }

    const baseDecision = await next();
    if (baseDecision.kind === 'ask') {
      this.approvals.eligible(exec, false);
    }
    return baseDecision;
  }

  private async isCrossRoomMemoWrite(
    boundRoomKey: string | null | undefined,
    args?: Record<string, unknown>,
  ): Promise<boolean> {
    const ownerRoom = normalizeMemoRoomKey(boundRoomKey);
    if (!ownerRoom) {
      return true;
    }
    const requestedRoomKey = normalizeMemoRoomKey(
      typeof args?.roomKey === 'string' ? args.roomKey : '',
    );
    const memoId = typeof args?.memoId === 'string' ? args.memoId.trim() : '';
    const planId = typeof args?.planId === 'string' ? args.planId.trim() : '';
    const engine = this.hub.getMemoEngine?.();
    const resolvedRooms: string[] = [];
    let hasUnresolvedId = false;

    if (memoId) {
      if (typeof engine?.getMemo === 'function') {
        try {
          const memo = await engine.getMemo(memoId);
          const memoRoom = normalizeMemoRoomKey(memo?.roomKey);
          if (memoRoom) {
            resolvedRooms.push(memoRoom);
          } else {
            hasUnresolvedId = true;
          }
        } catch {
          hasUnresolvedId = true;
        }
      } else {
        hasUnresolvedId = true;
      }
    }

    if (planId) {
      if (typeof engine?.getPlan === 'function') {
        try {
          const plan = await engine.getPlan(planId);
          const planRoom = normalizeMemoRoomKey(plan?.roomKey);
          if (planRoom) {
            resolvedRooms.push(planRoom);
          } else {
            hasUnresolvedId = true;
          }
        } catch {
          hasUnresolvedId = true;
        }
      } else {
        hasUnresolvedId = true;
      }
    }

    if (requestedRoomKey) {
      if (requestedRoomKey !== ownerRoom) {
        return true;
      }
      return resolvedRooms.some((room) => room !== ownerRoom);
    }

    if (resolvedRooms.length === 0 || hasUnresolvedId) {
      return true;
    }
    return resolvedRooms.some((room) => room !== ownerRoom);
  }

  private async evaluateOwnerMemoWriteApproval(
    principal: {
      role: string;
      boundRoomKey?: string | null;
      isSubagent?: boolean;
      delegationDepth: number;
    },
    exec: RouterApprovalExecutionLike & ToolExecutionContext,
    next: () => Promise<{ kind: string; reason?: string }>,
  ): Promise<{ kind: string; reason?: string }> {
    const baseDecision = await next();
    if (baseDecision.kind === 'deny') {
      return baseDecision;
    }
    const args = exec.arguments;
    const action = typeof args?.action === 'string' ? args.action.trim().toLowerCase() : '';
    const scope = typeof args?.scope === 'string' ? args.scope.trim().toLowerCase() : '';
    const isDestructive =
      (exec.name === 'watcher_memo_plan_update' && action === 'cancel_series') ||
      (exec.name === 'watcher_memo_cancel' && scope === 'series');
    const isCrossRoom = await this.isCrossRoomMemoWrite(principal.boundRoomKey, args);

    if (principal.isSubagent || principal.delegationDepth !== 0) {
      if (isDestructive || isCrossRoom) {
        this.approvals.eligible(exec, false);
        return {
          kind: 'ask',
          reason: isDestructive
            ? '取消整个周期提醒系列需要主人微信确认码。'
            : '跨房间操作其他会话的提醒需要主人微信确认码。',
        };
      }
      if (baseDecision.kind === 'ask') {
        this.approvals.eligible(exec, false);
      }
      return baseDecision;
    }

    if (!isDestructive && !isCrossRoom) {
      return { kind: 'allow' };
    }
    if (this.isExplicitTopLevelDangerFullAccess(principal, exec)) {
      return { kind: 'allow' };
    }
    this.approvals.eligible(exec, false);
    return {
      kind: 'ask',
      reason: isDestructive
        ? '取消整个周期提醒系列需要主人微信确认码。'
        : '跨房间操作其他会话的提醒需要主人微信确认码。',
    };
  }

  private listActiveDecisions(limit = 20): RouterDecisionRecord[] {
    const all = this.db.listDecisions({ limit: Math.max(limit * 3, 60) });
    return all
      .filter((d) => d.status !== 'resolved' && d.status !== 'filtered')
      .slice(0, limit);
  }

  private listQueuedDecisions(excludeId?: string, limit = 5): RouterDecisionRecord[] {
    const seen = new Set<string>();
    if (excludeId) seen.add(excludeId);
    const queued: RouterDecisionRecord[] = [];

    const deferredNotifs = this.db.listNotifications({ status: 'deferred', limit: 200, order: 'asc' });
    for (const notif of deferredNotifs) {
      if (!notif.decisionId || seen.has(notif.decisionId)) continue;
      const decision = this.db.getDecision(notif.decisionId);
      if (!decision || decision.status === 'resolved' || decision.status === 'filtered') continue;
      seen.add(decision.id);
      queued.push(decision);
      if (queued.length >= limit) return queued;
    }

    const deferredDecisions = this.db.listDecisions({ status: 'deferred', limit: 50, order: 'asc' });
    for (const decision of deferredDecisions) {
      if (seen.has(decision.id)) continue;
      seen.add(decision.id);
      queued.push(decision);
      if (queued.length >= limit) return queued;
    }

    return queued;
  }

  private handleListTasksTool(input: RouterTasksToolInput): Record<string, unknown> {
    const limit = input.limit ?? 20;
    const decisions =
      input.status === 'all'
        ? this.db.listDecisions({ limit })
        : this.listActiveDecisions(limit);
    const deferredNotifs = this.db.listNotifications({ status: 'deferred', limit: 100, order: 'asc' });
    const pendingDrafts = this.hub.listDrafts({ status: 'pending_approval' });
    const pendingApprovals = this.approvals.listPending();

    return {
      ok: true,
      tasks: decisions.map((d) => ({
        shortId: extractShortId(d),
        id: d.id,
        source: d.source,
        threadKey: d.threadKey,
        status: d.status,
        level: d.level,
        summary: d.summary,
        question: d.question,
        options: d.options,
        draftText: d.draftText ?? null,
        hasWorker: Boolean(d.workerSessionId),
        workerSessionId: d.workerSessionId,
        tainted: Boolean(d.workerSessionId && this.hub.isSessionTainted?.(d.workerSessionId)),
        rawUrl: d.rawUrl,
        updatedAt: d.updatedAt,
      })),
      deferredCount: deferredNotifs.length,
      pendingDrafts: pendingDrafts.map((dr) => ({
        id: dr.id,
        sinkId: dr.sinkId,
        action: dr.action,
        previewText: dr.previewText,
        createdAt: dr.createdAt,
      })),
      pendingApprovals: pendingApprovals.map((ap) => ({
        code: ap.code,
        tool: ap.tool,
        expiresAt: new Date(ap.expires_at).toISOString(),
      })),
    };
  }

  private async handleSendToTaskTool(
    input: RouterSendToTaskToolInput,
  ): Promise<Record<string, unknown>> {
    const action = input.action ?? 'message';
    if (action === 'approve_draft') {
      if (!input.draftId) {
        throw new Error('router_send_to_task requires draftId for approve_draft');
      }
      const res = await this.hub.approveDraft(input.draftId);
      return { ok: true, action, draftId: input.draftId, result: res };
    }
    if (action === 'discard_draft') {
      if (!input.draftId) {
        throw new Error('router_send_to_task requires draftId for discard_draft');
      }
      await this.hub.discardDraft(input.draftId, input.reason);
      return { ok: true, action, draftId: input.draftId, discarded: true };
    }

    const cleanRef = (input.taskRef ?? '').replace(/^\[?#?/, '').replace(/\]$/, '').trim();
    if (!cleanRef) {
      throw new Error('router_send_to_task requires taskRef');
    }
    const target = this.findDecisionByRef(cleanRef);
    if (!target) {
      throw new Error(`decision_not_found:${cleanRef}`);
    }

    if (action === 'resolve') {
      const nowIso = this.nowFn().toISOString();
      this.db.upsertDecision({ ...target, status: 'resolved', updatedAt: nowIso });
      this.markDecisionDeferredNotifications(target.id, 'read', nowIso);
      if (target.workerSessionId) {
        this.hub.clearSessionTurnOverride?.(target.workerSessionId);
      }
      return { ok: true, action, decisionId: target.id, shortId: extractShortId(target) };
    }

    if (!input.message?.trim()) {
      throw new Error('router_send_to_task requires non-empty message');
    }
    if (!target.workerSessionId) {
      return {
        ok: false,
        decisionId: target.id,
        shortId: extractShortId(target),
        error: 'no_worker_session',
      };
    }

    this.hub.setSessionTurnOverride?.(target.workerSessionId, 3, OWNER_TURN_OVERRIDE_TTL_MS);
    const shortId = extractShortId(target);
    const text = [
      `[主人个人会话转达][#${shortId}]`,
      `decisionId: ${target.id}`,
      `threadKey: ${target.threadKey}`,
      `主人指示: ${input.message.trim()}`,
      '',
      '请按主人指示处理，完成后调用 `router_report_result` 回报精炼结论。',
    ].join('\n');
    const delivered = await sendWorkerFollowup(this.ctx, target.workerSessionId, text, {
      decisionId: target.id,
      source: 'owner-bridge',
      trust: 'owner',
    });
    return {
      ok: delivered,
      action,
      decisionId: target.id,
      shortId,
      workerSessionId: target.workerSessionId,
      delivered,
    };
  }

  private shouldShowPublicTaintWarning(decision: RouterDecisionRecord): boolean {
    if (!decision.draftText?.trim()) return false;
    const workerSessionId = decision.workerSessionId?.trim();
    if (!workerSessionId) return false;
    if (this.hub.isSessionTainted?.(workerSessionId) !== true) return false;
    const principalCircle = this.hub.getSessionPrincipal?.(workerSessionId)?.targetCircle ?? null;
    const effectiveCircle =
      principalCircle ??
      decision.targetCircle ??
      (decision.source.trim().toLowerCase() === 'github' ? 'external' : null);
    return effectiveCircle === 'external';
  }

  private findDecisionByRef(ref: string): RouterDecisionRecord | null {
    const lowerRef = ref.trim().toLowerCase();
    if (!lowerRef) return null;
    const decisions = this.db.listDecisions({ limit: 200 });
    let exactFallback: RouterDecisionRecord | null = null;
    let prefixActive: RouterDecisionRecord | null = null;
    let prefixFallback: RouterDecisionRecord | null = null;
    for (const decision of decisions) {
      const shortId = extractShortId(decision).toLowerCase();
      const isActive = decision.status !== 'resolved' && decision.status !== 'filtered';
      if (shortId === lowerRef) {
        if (isActive) return decision;
        if (!exactFallback) exactFallback = decision;
        continue;
      }
      if (decision.id.toLowerCase().startsWith(lowerRef)) {
        if (isActive && !prefixActive) {
          prefixActive = decision;
        } else if (!isActive && !prefixFallback) {
          prefixFallback = decision;
        }
      }
    }
    return exactFallback ?? prefixActive ?? prefixFallback;
  }

  private markDecisionDeferredNotifications(
    decisionId: string,
    status: RouterNotificationRecord['status'],
    nowIso: string,
    channel?: NotifyChannel,
    target?: string,
  ): void {
    const notifs = this.db.listNotifications({ decisionId, status: 'deferred', limit: 50 });
    for (const notif of notifs) {
      this.db.upsertNotification({
        ...notif,
        channel: channel ?? notif.channel,
        target: target ?? notif.target,
        status,
        dueAt: status === 'deferred' ? notif.dueAt : null,
        updatedAt: nowIso,
      });
    }
  }

  private async forwardAdminReplyToWorker(
    target: RouterDecisionRecord,
    userText: string,
    msg: AdminWechatMessage,
  ): Promise<AdminWechatHandleResult> {
    const tag = `[#${extractShortId(target)}]`;
    if (!target.workerSessionId) {
      return {
        handled: true,
        replyText: `${tag} 这条目前没有后台处理会话，可以去网页端点一下派发再继续。`,
      };
    }

    const lines: string[] = [
      `[微信回复]${tag}`,
      `decisionId: ${target.id}`,
      `threadKey: ${target.threadKey}`,
    ];
    if (msg.quotedText?.trim()) {
      lines.push(`引用上下文: ${msg.quotedText.trim()}`);
    }
    lines.push(
      `管理员原话: ${userText}`,
      '',
      '管理员在微信里回复了你，请用大白话接着聊/改：',
      '- `conclusion` 严格控制在 200 字以内，只说结论、风险和需要管理员拍板的点，不要背函数名和代码流水账；',
      '- 若需拟发 GitHub 评论填 `draftText`，像真人维护者一样 3–6 句话说完（一般不超过 500–600 字符），只给判断和需要改的点，不要逐行复述作者代码，不要写带小标题的评审长文；',
      '- 注意：`router_report_result(draftText)` 仅用于给管理员在微信审阅确认，不会自动发到 GitHub；若管理员已明确同意对外发送，请直接调用 GitHub 写入工具发送后再汇报结果；',
      '- 改界面请截一张实际运行图填 `imagePath`；处理完调用 `router_report_result` 回他微信。',
    );

    this.hub.setSessionTurnOverride?.(target.workerSessionId, 3, OWNER_TURN_OVERRIDE_TTL_MS);
    const ok = await sendWorkerFollowup(this.ctx, target.workerSessionId, lines.join('\n'), {
      decisionId: target.id,
      source: 'wechat-admin',
      trust: 'owner',
      senderId: msg.senderId,
      session: msg.session,
    });
    if (!ok) {
      return {
        handled: true,
        replyText: `${tag} 刚才没连上这条任务的处理会话，稍后再试一下或者去网页端看看。`,
      };
    }
    return { handled: true };
  }

  async handleAdminWechatMessage(msg: AdminWechatMessage): Promise<AdminWechatHandleResult> {
    this.ownerSession.noteOwnerChatId(msg.session);
    const rawText = (msg.text ?? '').trim();
    const hasMultimodal = Boolean(
      msg.imagePath?.trim() ||
        msg.voiceTranscript?.trim() ||
        msg.articleSummary?.trim() ||
        (Array.isArray(msg.mediaPaths) && msg.mediaPaths.some((p) => p.trim())),
    );
    if (!rawText && !hasMultimodal) {
      return { handled: false };
    }

    if (rawText) {
      if (this.approvals.hasPending()) {
        await this.approvals.syncCurrentOwner();
      }
      const approvalRes = this.approvals.consume(msg);
      if (approvalRes.matched) {
        return {
          handled: true,
          ...(approvalRes.replyText ? { replyText: approvalRes.replyText } : {}),
        };
      }

      const cmd = normalizeAdminCommand(rawText);
      if (LIST_COMMANDS.has(cmd)) {
        const activeOwnerTask = this.ownerSession.getActiveTaskSummary();
        const active = this.listActiveDecisions(8);
        const queued = this.listQueuedDecisions(undefined, 8);
        const pendingDrafts = this.hub.listDrafts({ status: 'pending_approval' });
        const pendingApprovals = this.approvals.listPending();

        const seenIds = new Set<string>();
        const ordered: RouterDecisionRecord[] = [];
        for (const item of [...queued, ...active]) {
          if (seenIds.has(item.id)) continue;
          seenIds.add(item.id);
          ordered.push(item);
        }

        const hasBackgroundItems =
          ordered.length > 0 || pendingDrafts.length > 0 || pendingApprovals.length > 0;
        if (!activeOwnerTask?.running && !hasBackgroundItems) {
          return {
            handled: true,
            replyText: '现在没有待处理任务或草稿，队列是空的。',
          };
        }
        const lines: string[] = [];
        if (activeOwnerTask?.running) {
          lines.push(formatActiveOwnerTaskLine(activeOwnerTask));
        }
        if (ordered.length > 0) {
          lines.push('待处理任务：');
          for (const item of ordered.slice(0, 8)) {
            lines.push(`[#${extractShortId(item)}] ${shortLine(item.summary)}`);
          }
        }
        if (pendingDrafts.length > 0) {
          lines.push(`待审草稿：${pendingDrafts.length} 条`);
        }
        if (pendingApprovals.length > 0) {
          lines.push(
            `待确认操作：${pendingApprovals.map((a) => `${a.code}(${a.tool})`).join('、')}`,
          );
        }
        if (hasBackgroundItems) {
          lines.push('引用对应卡片或回 #编号 可直接继续处理。');
        }
        return {
          handled: true,
          replyText: lines.join('\n'),
        };
      }

      if (ACTIVE_STATUS_COMMANDS.has(cmd) && !hasMultimodal && !msg.quotedText?.trim()) {
        const activeOwnerTask = this.ownerSession.getActiveTaskSummary();
        if (activeOwnerTask?.running) {
          return {
            handled: true,
            replyText: formatActiveOwnerTaskLine(activeOwnerTask),
          };
        }
      }

      const prefixRef = parsePrefixTaskRef(rawText);
      if (prefixRef) {
        const target = this.findDecisionByRef(prefixRef.ref);
        if (target) {
          const nowIso = this.nowFn().toISOString();
          const wechatTarget = await this.resolveWechatTarget();
          let current = target;
          if (!prefixRef.rest) {
            if (target.status === 'deferred') {
              current = this.db.upsertDecision({
                ...target,
                destination: 'wechat',
                status: 'notified',
                updatedAt: nowIso,
              });
            }
            if (target.status !== 'resolved' && target.status !== 'filtered') {
              this.markDecisionDeferredNotifications(current.id, 'delivered', nowIso, 'wechat', wechatTarget);
            }
            return {
              handled: true,
              replyText: this.formatNotificationText(current),
              ...(current.imagePath?.trim() ? { imagePath: current.imagePath.trim() } : {}),
            };
          }
          return this.reopenAndForwardAdminReply(target, prefixRef.rest, msg, nowIso, wechatTarget);
        }
      }

      const quotedRef = parseQuotedTaskRef(msg.quotedText);
      if (quotedRef) {
        const target = this.findDecisionByRef(quotedRef);
        if (target) {
          const nowIso = this.nowFn().toISOString();
          const wechatTarget = await this.resolveWechatTarget();
          return this.reopenAndForwardAdminReply(target, rawText, msg, nowIso, wechatTarget);
        }
      }
    }

    const ownerState = await this.resolveApprovalOwnerState();
    this.ownerSession.enqueueMessage(msg, ownerState);
    return { handled: true };
  }

  private reopenAndForwardAdminReply(
    target: RouterDecisionRecord,
    replyText: string,
    msg: AdminWechatMessage,
    nowIso: string,
    wechatTarget: string | undefined,
  ): Promise<AdminWechatHandleResult> {
    let current = target;
    const canReopen =
      target.status === 'deferred' ||
      target.status === 'filtered' ||
      (target.status === 'resolved' && Boolean(target.workerSessionId));
    if (canReopen) {
      current = this.db.upsertDecision({
        ...target,
        destination: 'wechat',
        status: 'notified',
        updatedAt: nowIso,
      });
    }
    if (target.status !== 'resolved' || Boolean(target.workerSessionId)) {
      this.markDecisionDeferredNotifications(current.id, 'delivered', nowIso, 'wechat', wechatTarget);
    }
    return this.forwardAdminReplyToWorker(current, replyText, msg);
  }

  private formatNotificationText(decision: RouterDecisionRecord): string {
    const tag = `[#${extractShortId(decision)}]`;
    const lines: string[] = [];
    if (this.shouldShowPublicTaintWarning(decision)) {
      lines.push(PUBLIC_TAINT_WARNING_TEXT);
    }
    lines.push(`${tag} ${decision.summary}`);
    if (decision.draftText?.trim()) {
      lines.push(`拟发草稿：\n${decision.draftText.trim()}`);
    }
    if (decision.blindspot?.trim()) {
      lines.push(`还没验证：${decision.blindspot.trim()}`);
    }
    if (decision.question?.trim()) {
      lines.push(`想确认下：${decision.question.trim()}`);
    }
    if (decision.options.length > 0) {
      const formatted = decision.options.map((opt, idx) => {
        const hasRecTag = /[（(]\s*推荐\s*[）)]/.test(opt);
        if (idx === decision.recommendedIndex && !hasRecTag) {
          return `${idx + 1}. ${opt}（推荐）`;
        }
        return `${idx + 1}. ${opt}`;
      });
      lines.push(`可选：${formatted.join(' / ')}`);
    }
    if (decision.rawUrl) {
      lines.push(decision.rawUrl);
    }
    lines.push(`引用本条或回 #${extractShortId(decision)} 接着聊`);
    return lines.join('\n');
  }

  private upsertDeferredNotification(input: {
    decision: RouterDecisionRecord;
    channel: NotifyChannel;
    target: string;
    title: string;
    summary: string;
    reason: string;
    dueAt: string | null;
    nowIso: string;
  }): RouterNotificationRecord {
    const existing = this.db.listNotifications({
      decisionId: input.decision.id,
      status: 'deferred',
      limit: 50,
      order: 'asc',
    });
    if (existing.length > 0) {
      const [primary, ...duplicates] = existing;
      for (const dup of duplicates) {
        this.db.upsertNotification({
          ...dup,
          status: 'read',
          dueAt: null,
          updatedAt: input.nowIso,
        });
      }
      return this.db.upsertNotification({
        ...primary,
        channel: input.channel,
        target: input.target,
        title: input.title,
        summary: input.summary,
        reason: input.reason,
        rawUrl: input.decision.rawUrl,
        status: 'deferred',
        dueAt: input.dueAt,
        updatedAt: input.nowIso,
      });
    }
    return this.db.upsertNotification({
      id: randomUUID(),
      decisionId: input.decision.id,
      channel: input.channel,
      target: input.target,
      title: input.title,
      summary: input.summary,
      reason: input.reason,
      rawUrl: input.decision.rawUrl,
      status: 'deferred',
      dueAt: input.dueAt,
      createdAt: input.nowIso,
      updatedAt: input.nowIso,
    });
  }

  private async handleOwnerAlert(alert: HubOwnerAlertInput): Promise<boolean> {
    if (this.disposed) return false;
    const title = typeof alert.title === 'string' ? alert.title.trim() : '';
    const message = typeof alert.message === 'string' ? alert.message.trim() : '';
    if (!title && !message) return false;

    const nowMs = this.nowFn().getTime();
    for (const [key, ts] of this.ownerAlertDedupe.entries()) {
      if (nowMs - ts >= this.ownerAlertDedupeWindowMs) {
        this.ownerAlertDedupe.delete(key);
      }
    }
    while (
      this.ownerAlertWindowSlots.length > 0 &&
      nowMs - this.ownerAlertWindowSlots[0]!.ts >= this.ownerAlertBurstWindowMs
    ) {
      this.ownerAlertWindowSlots.shift();
    }

    const dedupeKey =
      (typeof alert.dedupeKey === 'string' && alert.dedupeKey.trim()) ||
      [alert.source, alert.code ?? '', alert.memoId ?? '', alert.planId ?? '', title]
        .filter(Boolean)
        .join(':') ||
      message.slice(0, 80);

    if (this.ownerAlertDedupe.has(dedupeKey) || this.ownerAlertInFlight.has(dedupeKey)) {
      return false;
    }
    if (this.ownerAlertWindowSlots.length >= this.ownerAlertBurstLimit) {
      this.resolveLogger()?.warn?.(
        `[dsh-router] owner alert throttled (burst=${this.ownerAlertBurstLimit}): ${dedupeKey}`,
      );
      return false;
    }

    const bucket = Math.floor(nowMs / this.ownerAlertDedupeWindowMs);

    const transport = this.hub.getWechatTransport?.();
    if (!transport) {
      this.resolveLogger()?.warn?.(
        `[dsh-router] owner alert skipped (wechat transport unavailable): ${dedupeKey}`,
      );
      this.persistOwnerAlertFallback(
        alert,
        dedupeKey,
        title,
        message,
        nowMs,
        bucket,
        '微信私聊发送失败（微信通道未连接），已回落到网页提醒。',
      );
      return false;
    }

    const burstSlot = { ts: nowMs };
    this.ownerAlertInFlight.add(dedupeKey);
    this.ownerAlertWindowSlots.push(burstSlot);
    let delivered = false;

    try {
      const preLookupSessionId = this.ownerSession.getSessionId();
      const { ownerId: verifiedOwnerId, ownerRevision } = await this.resolveApprovalOwnerState();
      if (
        !verifiedOwnerId ||
        verifiedOwnerId === 'filehelper' ||
        verifiedOwnerId.endsWith('@chatroom')
      ) {
        this.resolveLogger()?.warn?.(
          `[dsh-router] owner alert kept local (verified controllerId unavailable): ${dedupeKey}`,
        );
        this.persistOwnerAlertFallback(
          alert,
          dedupeKey,
          title,
          message,
          nowMs,
          bucket,
          '微信私聊发送失败（未配置有效主人账号），已回落到网页提醒。',
        );
        return false;
      }

      const prefix = alert.severity === 'info' ? 'ℹ️ ' : '⚠️ ';
      const lines = [
        title ? `${prefix}${title}` : `${prefix}系统提醒`,
        message && message !== title ? message : '',
      ].filter(Boolean);
      const text = lines.join('\n');
      const idempotencyKey = `router-owner-alert:${dedupeKey}:${bucket}`;
      const alertReceiptLine = formatOutboundReceiptLine(text);
      const alertReceiptLines = alertReceiptLine ? [alertReceiptLine] : undefined;
      const pinnedAlertBinding = this.ownerSession.captureAndPinReceiptBinding(idempotencyKey, {
        expectedOwnerId: verifiedOwnerId,
        expectedOwnerRevision: ownerRevision,
        expectedSessionId: preLookupSessionId,
        requireExistingSession: Boolean(preLookupSessionId),
        ...(alertReceiptLines ? { originalLines: alertReceiptLines } : {}),
      });
      const alertReceiptOrigin = this.buildReceiptOriginFromBinding(
        {
          expectedOwnerId:
            pinnedAlertBinding.expectedOwnerId !== undefined
              ? pinnedAlertBinding.expectedOwnerId
              : verifiedOwnerId,
          expectedOwnerRevision:
            pinnedAlertBinding.expectedOwnerRevision !== undefined
              ? pinnedAlertBinding.expectedOwnerRevision
              : ownerRevision,
          expectedSessionId:
            pinnedAlertBinding.expectedSessionId !== undefined
              ? pinnedAlertBinding.expectedSessionId
              : preLookupSessionId,
          ...(pinnedAlertBinding.originalLines
            ? { originalLines: pinnedAlertBinding.originalLines }
            : {}),
        },
        alertReceiptLines,
      );

      try {
        const sent = await transport.send({
          chatId: verifiedOwnerId,
          text,
          idempotencyKey,
          mode: 'send',
          reason: alert.code ? `owner_alert:${alert.code}` : 'owner_alert',
          requireOwnerId: verifiedOwnerId,
          ownerRevision,
          ...(alertReceiptOrigin ? { receiptOrigin: alertReceiptOrigin } : {}),
        });
        if (sent.status === 'sent') {
          delivered = true;
          this.ownerAlertDedupe.set(dedupeKey, nowMs);
          this.resolveOwnerAlertFallback(dedupeKey, bucket, nowMs);
          const replay =
            sent.idempotentReplay === true ||
            (typeof sent.detail === 'string' &&
              sent.detail.includes('Idempotent replay: already sent'));
          await this.ownerSession
            .injectOutboundReceipt(text, idempotencyKey, {
              expectedOwnerId:
                pinnedAlertBinding.expectedOwnerId !== undefined
                  ? pinnedAlertBinding.expectedOwnerId
                  : verifiedOwnerId,
              expectedOwnerRevision:
                pinnedAlertBinding.expectedOwnerRevision !== undefined
                  ? pinnedAlertBinding.expectedOwnerRevision
                  : ownerRevision,
              expectedSessionId:
                pinnedAlertBinding.expectedSessionId !== undefined
                  ? pinnedAlertBinding.expectedSessionId
                  : preLookupSessionId,
              requireExistingSession:
                pinnedAlertBinding.requireExistingSession !== undefined
                  ? Boolean(pinnedAlertBinding.requireExistingSession)
                  : Boolean(preLookupSessionId),
              ...(replay ? { idempotentReplay: true } : {}),
              ...(pinnedAlertBinding.ledgerExistedBeforeCapture !== undefined
                ? { ledgerExistedBeforeCapture: pinnedAlertBinding.ledgerExistedBeforeCapture }
                : {}),
              ...(pinnedAlertBinding.captureToken
                ? { captureToken: pinnedAlertBinding.captureToken }
                : {}),
              ...(sent.receiptOrigin ? { receiptOrigin: sent.receiptOrigin } : {}),
            })
            .catch(() => false);
          return true;
        }
        this.resolveLogger()?.warn?.(
          `[dsh-router] owner alert not confirmed sent (status=${sent.status}): ${dedupeKey}`,
        );
        if (sent.status !== 'staged') {
          const statusLabel =
            sent.status === 'failed'
              ? '发送失败'
              : sent.status === 'skipped'
                ? '已跳过'
                : sent.status === 'uncertain'
                  ? '结果不确定'
                  : sent.status;
          const safeDetail =
            typeof sent.detail === 'string' && sent.detail.trim()
              ? sent.detail.replace(/[\r\n]+/g, ' ').trim().slice(0, 120)
              : statusLabel;
          this.persistOwnerAlertFallback(
            alert,
            dedupeKey,
            title,
            message,
            nowMs,
            bucket,
            `微信私聊发送失败（${safeDetail}），已回落到网页提醒。`,
          );
        }
        return false;
      } finally {
        this.ownerSession.releaseReceiptCapture(pinnedAlertBinding.captureToken);
      }
    } catch (err) {
      this.resolveLogger()?.warn?.(
        `[dsh-router] owner alert send failed (${dedupeKey}): ${err instanceof Error ? err.message : String(err)}`,
      );
      this.persistOwnerAlertFallback(
        alert,
        dedupeKey,
        title,
        message,
        nowMs,
        bucket,
        '微信私聊发送异常，已回落到网页提醒。',
      );
      return false;
    } finally {
      this.ownerAlertInFlight.delete(dedupeKey);
      if (!delivered) {
        const idx = this.ownerAlertWindowSlots.indexOf(burstSlot);
        if (idx >= 0) {
          this.ownerAlertWindowSlots.splice(idx, 1);
        }
      }
    }
  }

  private resolveOwnerAlertFallback(dedupeKey: string, bucket: number, nowMs: number): void {
    const hash = createHash('sha256').update(dedupeKey).digest('hex').slice(0, 16);
    const id = `owner-alert:${hash}:${bucket}`;
    const existing = this.db.getNotification(id);
    if (!existing || existing.status !== 'failed') {
      return;
    }
    try {
      this.db.upsertNotification({
        ...existing,
        status: 'read',
        reason: '微信私聊重试已送达。',
        updatedAt: new Date(nowMs).toISOString(),
      });
      this.ownerAlertFallbackDedupe.delete(dedupeKey);
    } catch (err) {
      this.resolveLogger()?.warn?.(
        `[dsh-router] owner alert fallback resolve failed (${dedupeKey}): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private persistOwnerAlertFallback(
    alert: HubOwnerAlertInput,
    dedupeKey: string,
    title: string,
    message: string,
    nowMs: number,
    bucket: number,
    reason: string,
  ): void {
    for (const [key, ts] of this.ownerAlertFallbackDedupe.entries()) {
      if (nowMs - ts >= this.ownerAlertDedupeWindowMs) {
        this.ownerAlertFallbackDedupe.delete(key);
      }
    }
    if (this.ownerAlertFallbackDedupe.has(dedupeKey)) {
      return;
    }
    const hash = createHash('sha256').update(dedupeKey).digest('hex').slice(0, 16);
    const id = `owner-alert:${hash}:${bucket}`;
    const existing = this.db.getNotification(id);
    if (existing) {
      this.ownerAlertFallbackDedupe.set(dedupeKey, nowMs);
      return;
    }
    const nowIso = new Date(nowMs).toISOString();
    const source = (alert.source || 'system').trim() || 'system';
    const displayTitle = title || '系统提醒';
    const summary = message && message !== displayTitle ? message : displayTitle;
    try {
      this.db.upsertNotification({
        id,
        decisionId: null,
        channel: 'web',
        target: 'web',
        title: `[${source}] ${displayTitle}`,
        summary,
        reason,
        rawUrl: null,
        status: 'failed',
        dueAt: null,
        createdAt: nowIso,
        updatedAt: nowIso,
      });
      this.ownerAlertFallbackDedupe.set(dedupeKey, nowMs);
    } catch (err) {
      this.resolveLogger()?.warn?.(
        `[dsh-router] owner alert fallback persist failed (${dedupeKey}): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private async deliverToWechat(
    decision: RouterDecisionRecord,
    targetBinding: {
      target: string;
      dynamicOwner: boolean;
      ownerRevision: number | null;
    },
    text: string,
    reason: string,
    idempotencySuffix?: string,
    imagePath?: string,
    receiptOrigin?: WechatReceiptOrigin,
  ): Promise<{
    delivered: boolean;
    status?: WechatSendResult['status'];
    idempotentReplay?: boolean;
    receiptOrigin?: WechatReceiptOrigin;
  }> {
    const transport = this.hub.getWechatTransport?.();
    if (!transport) return { delivered: false };
    try {
      const key = idempotencySuffix
        ? `router-notify:${decision.id}:${idempotencySuffix}`
        : `router-notify:${decision.id}`;
      const trimmedImage = imagePath?.trim();
      const res = await transport.send({
        chatId: targetBinding.target,
        text,
        idempotencyKey: key,
        mode: 'send',
        reason,
        ...(trimmedImage ? { imagePath: trimmedImage } : {}),
        ...(targetBinding.dynamicOwner
          ? {
              requireOwnerId: targetBinding.target,
              ownerRevision: targetBinding.ownerRevision,
            }
          : {}),
        ...(receiptOrigin ? { receiptOrigin } : {}),
      });
      const delivered = res.status === 'sent' || res.status === 'staged';
      const idempotentReplay =
        res.idempotentReplay === true ||
        (typeof res.detail === 'string' &&
          res.detail.includes('Idempotent replay: already sent'));
      return {
        delivered,
        status: res.status,
        ...(idempotentReplay ? { idempotentReplay: true } : {}),
        ...(res.receiptOrigin ? { receiptOrigin: res.receiptOrigin } : {}),
      };
    } catch {
      return { delivered: false };
    }
  }

  private async deliverBatchSummaryToWechat(
    targetBinding: {
      target: string;
      dynamicOwner: boolean;
      ownerRevision: number | null;
    },
    decisions: RouterDecisionRecord[],
    idempotencyKey: string,
    receiptOrigin?: WechatReceiptOrigin,
  ): Promise<{
    delivered: boolean;
    status?: WechatSendResult['status'];
    idempotentReplay?: boolean;
    receiptOrigin?: WechatReceiptOrigin;
  }> {
    const transport = this.hub.getWechatTransport?.();
    if (!transport) return { delivered: false };
    const lines: string[] = [`你有 ${decisions.length} 条待处理更新：`];
    for (const decision of decisions) {
      const prefix = this.shouldShowPublicTaintWarning(decision) ? '⚠️ ' : '';
      lines.push(`${prefix}[#${extractShortId(decision)}] ${shortLine(decision.summary, 80)}`);
    }
    lines.push('引用或回 #编号 可直接处理对应任务');
    try {
      const res = await transport.send({
        chatId: targetBinding.target,
        text: lines.join('\n'),
        idempotencyKey,
        mode: 'send',
        reason: 'deferred_batch_summary',
        ...(targetBinding.dynamicOwner
          ? {
              requireOwnerId: targetBinding.target,
              ownerRevision: targetBinding.ownerRevision,
            }
          : {}),
        ...(receiptOrigin ? { receiptOrigin } : {}),
      });
      const delivered = res.status === 'sent' || res.status === 'staged';
      const idempotentReplay =
        res.idempotentReplay === true ||
        (typeof res.detail === 'string' &&
          res.detail.includes('Idempotent replay: already sent'));
      return {
        delivered,
        status: res.status,
        ...(idempotentReplay ? { idempotentReplay: true } : {}),
        ...(res.receiptOrigin ? { receiptOrigin: res.receiptOrigin } : {}),
      };
    } catch {
      return { delivered: false };
    }
  }

  private async routeNotification(
    decision: RouterDecisionRecord,
    options: {
      urgent?: boolean;
      title?: string;
      summary?: string;
      reason?: string;
      idempotencySuffix?: string;
      suppressWechat?: boolean;
      suppressReason?: string;
      imagePath?: string;
    } = {},
  ): Promise<RouteDeliveryOutcome> {
    const now = this.nowFn();
    const nowIso = now.toISOString();
    const rawAttention = resolveAttentionDestination(this.policy, {
      now,
      urgent: options.urgent,
    });
    const downgradedToWeb = rawAttention.destination === 'wechat' && Boolean(options.suppressWechat);
    const attention: AttentionDecision = downgradedToWeb
      ? {
          ...rawAttention,
          destination: 'web',
          reason: options.suppressReason
            ? `${rawAttention.reason};${options.suppressReason}`
            : rawAttention.reason,
        }
      : rawAttention;

    const title = options.title ?? `[${decision.source}] ${decision.threadKey}`;
    const summary = options.summary ?? decision.summary;
    const reason = options.reason ?? `${decision.reason} (${attention.reason})`;

    if (attention.destination === 'none') {
      return { attention, notification: null, deferred: false };
    }

    if (attention.destination === 'web') {
      if (!options.suppressWechat) {
        this.markDecisionDeferredNotifications(decision.id, 'read', nowIso);
      }
      const notif = this.db.upsertNotification({
        id: randomUUID(),
        decisionId: decision.id,
        channel: 'web',
        target: 'web',
        title,
        summary,
        reason,
        rawUrl: decision.rawUrl,
        status: 'delivered',
        dueAt: null,
        createdAt: nowIso,
        updatedAt: nowIso,
      });
      return { attention, notification: notif, deferred: false };
    }

    if (attention.destination === 'wechat') {
      const preLookupSessionId = this.ownerSession.getSessionId();
      const targetBinding = await this.resolveWechatTargetBinding();
      const target = targetBinding.target;
      const notifyKey = options.idempotencySuffix
        ? `router-notify:${decision.id}:${options.idempotencySuffix}`
        : `router-notify:${decision.id}`;
      const pushReceiptLines = [formatPushReceiptLine(decision)];
      const receiptBinding = await this.capturePreSendReceiptBinding(
        targetBinding,
        preLookupSessionId,
        notifyKey,
        pushReceiptLines,
      );
      const receiptOrigin = this.buildReceiptOriginFromBinding(receiptBinding, pushReceiptLines);
      const text = this.formatNotificationText(decision);
      const imagePath = options.imagePath ?? decision.imagePath ?? undefined;
      try {
        const delivery = await this.deliverToWechat(
          decision,
          targetBinding,
          text,
          reason,
          options.idempotencySuffix,
          imagePath,
          receiptOrigin,
        );
        if (delivery.delivered) {
          this.markDecisionDeferredNotifications(decision.id, 'read', nowIso);
          const notif = this.db.upsertNotification({
            id: randomUUID(),
            decisionId: decision.id,
            channel: 'wechat',
            target,
            title,
            summary,
            reason,
            rawUrl: decision.rawUrl,
            status: 'delivered',
            dueAt: null,
            createdAt: nowIso,
            updatedAt: nowIso,
          });
          if (receiptBinding) {
            await this.ownerSession.injectPushReceipt(decision, {
              ...receiptBinding,
              ...(delivery.idempotentReplay ? { idempotentReplay: true } : {}),
              ...(delivery.receiptOrigin ? { receiptOrigin: delivery.receiptOrigin } : {}),
            });
          }
          return { attention, notification: notif, deferred: false };
        }
        const fallbackDue = new Date(now.getTime() + WECHAT_INITIAL_RETRY_MS).toISOString();
        const notif = this.upsertDeferredNotification({
          decision,
          channel: 'wechat',
          target,
          title,
          summary,
          reason: `${reason};wechat_unavailable_deferred`,
          dueAt: fallbackDue,
          nowIso,
        });
        return { attention, notification: notif, deferred: true };
      } finally {
        this.ownerSession.releaseReceiptCapture(receiptBinding?.captureToken);
      }
    }

    const notif = this.upsertDeferredNotification({
      decision,
      channel: 'defer',
      target: 'web',
      title,
      summary,
      reason,
      dueAt: attention.dueAt,
      nowIso,
    });
    return { attention, notification: notif, deferred: true };
  }

  async handleUnclaimedEvent(
    event: NormalizedEvent,
    meta: { inboxId: string },
  ): Promise<{ handled: boolean; subscription?: ThreadSubscription }> {
    if (!this.policy.enabled) {
      return { handled: false };
    }

    const now = this.nowFn();
    const nowIso = now.toISOString();
    const sevenDaysAgo = new Date(now.getTime() - 7 * 86_400_000).toISOString();
    const recentDecisions = this.db.listRecentDecisionsForSource(event.source, sevenDaysAgo, 6);

    const triage = await triageEvent({
      event,
      policy: this.policy,
      recentDecisions,
      llm: this.resolveLlm(),
      logger: this.resolveLogger(),
    });

    const actor = event.actor.login ?? event.actor.displayName ?? event.actor.id;
    const baseDecision: RouterDecisionRecord = {
      id: randomUUID(),
      inboxId: meta.inboxId,
      eventId: event.id,
      source: event.source,
      threadKey: event.threadKey,
      actor,
      eventType: event.type,
      eventOccurredAt: event.occurredAt,
      level: triage.level,
      summary: triage.summary,
      reason: triage.reason,
      question: triage.question,
      options: triage.options,
      recommendedIndex: triage.recommendedIndex,
      answeredOption: null,
      status: 'notified',
      destination: 'none',
      workerSessionId: null,
      subscriptionId: null,
      triageRestored: false,
      rawUrl: event.rawRef?.url ?? null,
      trustLevel: event.trustLevel,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    if (triage.level === 'ignore') {
      this.db.upsertDecision({
        ...baseDecision,
        status: 'filtered',
        destination: 'none',
      });
      return { handled: true };
    }

    if ((triage.level === 'prepare' || triage.level === 'act') && triage.shouldDispatchWorker) {
      const saved = this.db.upsertDecision({
        ...baseDecision,
        status: 'dispatched',
      });
      const dispatched = await dispatchWorker({
        hub: this.hub,
        ctx: this.ctx,
        event,
        decision: saved,
        personaId: triage.personaId,
        homeDir: this.homeDir,
      });
      const linked: RouterDecisionRecord = {
        ...saved,
        workerSessionId: dispatched.sessionId,
        subscriptionId: dispatched.subscription.id,
        targetCircle: dispatched.targetCircle,
        updatedAt: this.nowFn().toISOString(),
      };
      const routed = await this.routeNotification(linked, {
        urgent: triage.urgent,
        suppressWechat: true,
        suppressReason: 'worker_pending_report',
      });
      this.db.upsertDecision({
        ...linked,
        destination: routed.attention.destination,
        updatedAt: this.nowFn().toISOString(),
      });
      return { handled: true, subscription: dispatched.subscription };
    }

    const saved = this.db.upsertDecision(baseDecision);
    const isOrdinaryInform = saved.level === 'inform' && !triage.urgent;
    const routed = await this.routeNotification(saved, {
      urgent: triage.urgent,
      suppressWechat: isOrdinaryInform,
      suppressReason: isOrdinaryInform ? 'inform_web_only' : undefined,
    });
    this.db.upsertDecision({
      ...saved,
      destination: routed.attention.destination,
      status: routed.deferred ? 'deferred' : 'notified',
      updatedAt: this.nowFn().toISOString(),
    });
    return { handled: true };
  }

  getPolicy(): AttentionPolicy {
    return { ...this.policy };
  }

  updatePolicy(patch: Partial<AttentionPolicy>): AttentionPolicy {
    const updated = this.savePolicy({
      ...this.policy,
      ...patch,
    });
    if (patch.wechatTarget !== undefined) {
      void this.ownerSession.refreshOwnerChatId();
    }
    return updated;
  }

  touchWebPresence(at?: Date): AttentionPolicy {
    const timestamp = (at ?? this.nowFn()).toISOString();
    return this.savePolicy({
      ...this.policy,
      lastWebActiveAt: timestamp,
    });
  }

  getStatus(): RouterStatusView {
    const now = this.nowFn();
    const webActive = isWebActive(this.policy.lastWebActiveAt, now);
    const current = resolveAttentionDestination(this.policy, { now, webActive });
    const activeSubscriptions = this.hub.listSubscriptions({ status: 'active' }).length;
    return {
      ok: true,
      enabled: this.policy.enabled,
      presenceMode: this.policy.presenceMode,
      webActive,
      currentSlot: current.slot,
      currentDestination: current.destination,
      unreadNotifications: this.db.countUnreadNotifications(),
      pendingDecisions: this.db.countPendingDecisions(),
      activeSubscriptions,
      policy: this.getPolicy(),
    };
  }

  previewRoute(input: AttentionPreviewInput = {}): AttentionDecision {
    const merged = normalizeAttentionPolicy({
      ...this.policy,
      ...(input.policyOverride ?? {}),
      ...(input.presenceMode ? { presenceMode: input.presenceMode } : {}),
    });
    const parsedTime = input.isoTime ? Date.parse(input.isoTime) : NaN;
    const now = Number.isNaN(parsedTime) ? this.nowFn() : new Date(parsedTime);
    return resolveAttentionDestination(merged, {
      now,
      urgent: Boolean(input.urgent),
    });
  }

  listDecisions(filter?: ListDecisionsFilter): RouterDecisionRecord[] {
    return this.db.listDecisions(filter);
  }

  async restoreDecision(id: string): Promise<RouterDecisionRecord> {
    const existing = this.db.getDecision(id);
    if (!existing) {
      throw new Error(`decision_not_found:${id}`);
    }
    const nowIso = this.nowFn().toISOString();
    const upgraded: RouterDecisionRecord = {
      ...existing,
      level: existing.level === 'ignore' ? 'inform' : existing.level,
      triageRestored: true,
      status: 'restored',
      updatedAt: nowIso,
    };
    this.db.upsertDecision(upgraded);
    const routed = await this.routeNotification(upgraded, {
      urgent: true,
      idempotencySuffix: 'restore',
    });
    return this.db.upsertDecision({
      ...upgraded,
      destination: routed.attention.destination,
      status: 'restored',
      updatedAt: this.nowFn().toISOString(),
    });
  }

  async dispatchManual(id: string): Promise<RouterDecisionRecord> {
    const existing = this.db.getDecision(id);
    if (!existing) {
      throw new Error(`decision_not_found:${id}`);
    }
    const nowIso = this.nowFn().toISOString();
    const syntheticEvent: NormalizedEvent = {
      id: existing.eventId,
      source: existing.source,
      type: `${existing.source}.manual_dispatch`,
      dedupeKey: `manual:${existing.id}`,
      threadKey: existing.threadKey,
      actor: { id: existing.actor, login: existing.actor },
      trustLevel: 'owner',
      occurredAt: existing.createdAt,
      summary: existing.summary,
      payload: { manualDispatch: true },
      rawRef: existing.rawUrl ? { url: existing.rawUrl } : undefined,
    };
    const prepared: RouterDecisionRecord = {
      ...existing,
      level: existing.level === 'ignore' || existing.level === 'inform' ? 'prepare' : existing.level,
      status: 'dispatched',
      updatedAt: nowIso,
    };
    const dispatched = await dispatchWorker({
      hub: this.hub,
      ctx: this.ctx,
      event: syntheticEvent,
      decision: prepared,
      homeDir: this.homeDir,
    });
    return this.db.upsertDecision({
      ...prepared,
      workerSessionId: dispatched.sessionId,
      subscriptionId: dispatched.subscription.id,
      trustLevel: 'owner',
      targetCircle: dispatched.targetCircle,
      updatedAt: this.nowFn().toISOString(),
    });
  }

  async answerDecision(id: string, optionIndex: number): Promise<RouterDecisionRecord> {
    const existing = this.db.getDecision(id);
    if (!existing) {
      throw new Error(`decision_not_found:${id}`);
    }
    if (!Number.isInteger(optionIndex) || optionIndex < 0 || optionIndex >= existing.options.length) {
      throw new Error(`invalid_option_index:${optionIndex}`);
    }
    const chosen = existing.options[optionIndex];
    const nowIso = this.nowFn().toISOString();
    const updated = this.db.upsertDecision({
      ...existing,
      answeredOption: chosen,
      status: 'resolved',
      updatedAt: nowIso,
    });
    this.markDecisionDeferredNotifications(updated.id, 'read', nowIso);

    if (updated.workerSessionId) {
      this.hub.setSessionTurnOverride?.(updated.workerSessionId, 3, OWNER_TURN_OVERRIDE_TTL_MS);
      const followupText = [
        '[DSH Router Owner Decision]',
        `decisionId: ${updated.id}`,
        `selectedIndex: ${optionIndex}`,
        `selectedOption: ${chosen}`,
        '请按该选项继续执行，并用简洁清晰的简体中文汇报结果（对外发布的英文回复草稿可保留英文）。',
      ].join('\n');
      await sendWorkerFollowup(this.ctx, updated.workerSessionId, followupText, {
        decisionId: updated.id,
        selectedOption: chosen,
        source: 'wechat-admin',
        trust: 'owner',
      });
    }

    return updated;
  }

  async submitWorkerReport(input: WorkerReportInput): Promise<RouterDecisionRecord> {
    const existing = this.db.getDecision(input.decisionId);
    if (!existing) {
      throw new Error(`decision_not_found:${input.decisionId}`);
    }
    const options = Array.isArray(input.options)
      ? input.options.map((item) => String(item).trim()).filter(Boolean)
      : [];
    const recIdx =
      options.length > 0 &&
      typeof input.recommendedIndex === 'number' &&
      Number.isInteger(input.recommendedIndex) &&
      input.recommendedIndex >= 0 &&
      input.recommendedIndex < options.length
        ? input.recommendedIndex
        : null;
    const summaryText = input.conclusion.trim();

    const imagePath = input.imagePath?.trim() || null;
    const draftText = input.draftText?.trim() || null;
    const blindspot = input.blindspot?.trim() || null;
    const reportMode = input.mode ?? null;
    const question = input.question?.trim() || null;

    const updatedBase: RouterDecisionRecord = {
      ...existing,
      summary: summaryText,
      question,
      options,
      recommendedIndex: recIdx,
      imagePath,
      draftText,
      blindspot,
      reportMode,
      status: 'notified',
      updatedAt: this.nowFn().toISOString(),
    };

    const idempotencySuffix = `report:${this.nowFn().getTime()}:${randomUUID().slice(0, 6)}`;
    const routed = await this.routeNotification(updatedBase, {
      urgent: Boolean(input.urgent),
      summary: summaryText,
      idempotencySuffix,
      imagePath: imagePath ?? undefined,
    });

    if (existing.workerSessionId) {
      this.hub.clearSessionTurnOverride?.(existing.workerSessionId);
    }

    return this.db.upsertDecision({
      ...updatedBase,
      destination: routed.attention.destination,
      status: routed.deferred ? 'deferred' : 'notified',
      updatedAt: this.nowFn().toISOString(),
    });
  }

  listNotifications(filter?: ListNotificationsFilter): RouterNotificationRecord[] {
    return this.db.listNotifications(filter);
  }

  markNotificationRead(id: string): RouterNotificationRecord {
    const existing = this.db.getNotification(id);
    if (!existing) {
      throw new Error(`notification_not_found:${id}`);
    }
    return this.db.upsertNotification({
      ...existing,
      status: 'read',
      updatedAt: this.nowFn().toISOString(),
    });
  }

  private checkThreadTerminalState(source: string, threadKey: string): string | null {
    if (typeof this.hub.getThreadTerminalState !== 'function') {
      return null;
    }
    try {
      return this.hub.getThreadTerminalState(source, threadKey) ?? null;
    } catch {
      return null;
    }
  }

  private resolveTerminalThread(
    source: string,
    threadKey: string,
    nowIso: string,
  ): { resolvedDecisions: number; clearedNotifications: number } {
    const res = this.db.resolveDecisionsByThread(source, threadKey, nowIso);
    for (const workerSid of res.workerSessionIds) {
      this.hub.clearSessionTurnOverride?.(workerSid);
    }
    this.hub.removeSubscription?.(source, threadKey);
    return {
      resolvedDecisions: res.resolvedDecisions,
      clearedNotifications: res.clearedNotifications,
    };
  }

  reconcileTerminalDecisions(): { resolvedDecisions: number; clearedNotifications: number } {
    const nowIso = this.nowFn().toISOString();
    const active = this.listActiveDecisions(200);
    const checkedThreads = new Set<string>();
    let resolvedDecisions = 0;
    let clearedNotifications = 0;
    for (const decision of active) {
      const key = `${decision.source}\0${decision.threadKey}`;
      if (checkedThreads.has(key)) continue;
      checkedThreads.add(key);
      if (!this.checkThreadTerminalState(decision.source, decision.threadKey)) continue;
      const res = this.resolveTerminalThread(decision.source, decision.threadKey, nowIso);
      resolvedDecisions += res.resolvedDecisions;
      clearedNotifications += res.clearedNotifications;
    }
    return { resolvedDecisions, clearedNotifications };
  }

  private isExpiredTimeNudge(decision: RouterDecisionRecord, nowMs: number): boolean {
    if (decision.eventType !== 'memo.time_nudge.due') return false;
    const anchorIso = decision.eventOccurredAt ?? decision.createdAt;
    const anchorMs = Date.parse(anchorIso);
    return Number.isFinite(anchorMs) && nowMs - anchorMs >= EXPIRED_TIME_NUDGE_MS;
  }

  async tickDeferred(): Promise<{ processed: number; delivered: number }> {
    this.reconcileTerminalDecisions();
    const now = this.nowFn();
    const nowMs = now.getTime();
    const nowIso = now.toISOString();
    const deferredList = this.db.listNotifications({ status: 'deferred', limit: 200, order: 'asc' });
    if (deferredList.length === 0) {
      return { processed: 0, delivered: 0 };
    }

    const attention = resolveAttentionDestination(this.policy, { now });
    let processed = 0;
    let delivered = 0;

    const webItems: Array<{ notif: RouterNotificationRecord; decision: RouterDecisionRecord }> = [];
    const wechatGroupMap = new Map<
      string,
      { decision: RouterDecisionRecord; notifs: RouterNotificationRecord[] }
    >();

    for (const notif of deferredList) {
      const decision = notif.decisionId ? this.db.getDecision(notif.decisionId) : null;
      if (!decision || decision.status === 'resolved' || decision.status === 'filtered') {
        this.db.upsertNotification({
          ...notif,
          status: 'read',
          dueAt: null,
          updatedAt: nowIso,
        });
        continue;
      }

      if (this.checkThreadTerminalState(decision.source, decision.threadKey)) {
        this.resolveTerminalThread(decision.source, decision.threadKey, nowIso);
        continue;
      }

      if (this.isExpiredTimeNudge(decision, nowMs)) {
        this.db.upsertDecision({
          ...decision,
          status: 'resolved',
          updatedAt: nowIso,
        });
        this.markDecisionDeferredNotifications(decision.id, 'read', nowIso);
        continue;
      }

      const dueReached = notif.dueAt === null || Date.parse(notif.dueAt) <= nowMs;
      const dueForWechat = notif.channel === 'defer' || dueReached;
      const canDeliver =
        attention.destination === 'web' ||
        (attention.destination === 'wechat' && dueForWechat);
      if (!canDeliver) {
        continue;
      }

      let nextChannel: NotifyChannel = attention.destination;
      const isOrdinaryInform =
        nextChannel === 'wechat' &&
        decision.level === 'inform' &&
        !decision.triageRestored &&
        !notif.reason.includes('urgent');
      if (isOrdinaryInform) {
        nextChannel = 'web';
      }

      if (nextChannel === 'web') {
        webItems.push({ notif, decision });
      } else if (nextChannel === 'wechat') {
        const existingGroup = wechatGroupMap.get(decision.id);
        if (existingGroup) {
          existingGroup.notifs.push(notif);
        } else {
          wechatGroupMap.set(decision.id, { decision, notifs: [notif] });
        }
      }
    }

    for (const { notif, decision } of webItems) {
      processed += 1;
      delivered += 1;
      this.db.upsertNotification({
        ...notif,
        channel: 'web',
        target: 'web',
        status: 'delivered',
        dueAt: null,
        updatedAt: nowIso,
      });
      if (decision.status === 'deferred') {
        this.db.upsertDecision({
          ...decision,
          destination: 'web',
          status: 'notified',
          updatedAt: nowIso,
        });
      }
    }

    const wechatGroups = [...wechatGroupMap.values()];
    if (wechatGroups.length > 0) {
      const preLookupSessionId = this.ownerSession.getSessionId();
      const targetBinding = await this.resolveWechatTargetBinding();
      const target = targetBinding.target;
      const retryDueIso = new Date(nowMs + WECHAT_TICK_RETRY_BACKOFF_MS).toISOString();

      if (wechatGroups.length >= BATCH_SUMMARY_THRESHOLD) {
        const batchDecisions = wechatGroups.map((g) => g.decision);
        const allNotifs = wechatGroups.flatMap((g) => g.notifs);
        processed += allNotifs.length;
        const batchKey = `router-batch:${allNotifs.map((n) => n.id.slice(0, 6)).join(',')}:${nowMs}`;
        const batchReceiptLines = batchDecisions.map(
          (d) => `[已推送给主人] [#${extractShortId(d)}] ${shortLine(d.summary, 120)}`,
        );
        const batchReceiptBinding = await this.capturePreSendReceiptBinding(
          targetBinding,
          preLookupSessionId,
          batchKey,
          batchReceiptLines,
        );
        const batchReceiptOrigin = this.buildReceiptOriginFromBinding(
          batchReceiptBinding,
          batchReceiptLines,
        );
        try {
          const delivery = await this.deliverBatchSummaryToWechat(
            targetBinding,
            batchDecisions,
            batchKey,
            batchReceiptOrigin,
          );
          if (delivery.delivered) {
            delivered += batchDecisions.length;
            for (const group of wechatGroups) {
              for (const notif of group.notifs) {
                this.db.upsertNotification({
                  ...notif,
                  channel: 'wechat',
                  target,
                  status: 'delivered',
                  dueAt: null,
                  updatedAt: nowIso,
                });
              }
              if (group.decision.status === 'deferred') {
                this.db.upsertDecision({
                  ...group.decision,
                  destination: 'wechat',
                  status: 'notified',
                  updatedAt: nowIso,
                });
              }
            }
            if (batchReceiptBinding) {
              await this.ownerSession.injectReceiptLines(batchReceiptLines, {
                ...batchReceiptBinding,
                ...(delivery.idempotentReplay ? { idempotentReplay: true } : {}),
                ...(delivery.receiptOrigin ? { receiptOrigin: delivery.receiptOrigin } : {}),
              });
            }
          } else {
            this.deferFailedWechatNotifications(allNotifs, target, retryDueIso, nowIso);
          }
        } finally {
          this.ownerSession.releaseReceiptCapture(batchReceiptBinding?.captureToken);
        }
      } else {
        for (const group of wechatGroups) {
          const primary = group.notifs[0]!;
          processed += group.notifs.length;
          const deferredSuffix = `deferred:${primary.id}`;
          const pushReceiptLines = [formatPushReceiptLine(group.decision)];
          const pushReceiptBinding = await this.capturePreSendReceiptBinding(
            targetBinding,
            preLookupSessionId,
            `router-notify:${group.decision.id}:${deferredSuffix}`,
            pushReceiptLines,
          );
          const pushReceiptOrigin = this.buildReceiptOriginFromBinding(
            pushReceiptBinding,
            pushReceiptLines,
          );
          const text = this.formatNotificationText(group.decision);
          try {
            const delivery = await this.deliverToWechat(
              group.decision,
              targetBinding,
              text,
              primary.reason,
              `deferred:${primary.id}`,
              group.decision.imagePath ?? undefined,
              pushReceiptOrigin,
            );
            if (delivery.delivered) {
              delivered += 1;
              for (const notif of group.notifs) {
                this.db.upsertNotification({
                  ...notif,
                  channel: 'wechat',
                  target,
                  status: 'delivered',
                  dueAt: null,
                  updatedAt: nowIso,
                });
              }
              if (group.decision.status === 'deferred') {
                this.db.upsertDecision({
                  ...group.decision,
                  destination: 'wechat',
                  status: 'notified',
                  updatedAt: nowIso,
                });
              }
              if (pushReceiptBinding) {
                await this.ownerSession.injectPushReceipt(group.decision, {
                  ...pushReceiptBinding,
                  ...(delivery.idempotentReplay ? { idempotentReplay: true } : {}),
                  ...(delivery.receiptOrigin ? { receiptOrigin: delivery.receiptOrigin } : {}),
                });
              }
            } else {
              this.deferFailedWechatNotifications(group.notifs, target, retryDueIso, nowIso);
            }
          } finally {
            this.ownerSession.releaseReceiptCapture(pushReceiptBinding?.captureToken);
          }
        }
      }
    }

    return { processed, delivered };
  }

  private deferFailedWechatNotifications(
    notifs: RouterNotificationRecord[],
    target: string,
    retryDueIso: string,
    nowIso: string,
  ): void {
    for (const notif of notifs) {
      const failReason = notif.reason.includes('wechat_delivery_failed')
        ? notif.reason
        : `${notif.reason};wechat_delivery_failed`;
      this.db.upsertNotification({
        ...notif,
        channel: 'wechat',
        target,
        reason: failReason,
        status: 'deferred',
        dueAt: retryDueIso,
        updatedAt: nowIso,
      });
    }
  }

  getStats(days = 7): RouterStatsView {
    const activeSubscriptions = this.hub.listSubscriptions({ status: 'active' }).length;
    return this.db.getStats(days, activeSubscriptions, this.nowFn());
  }

  async simulateEvent(input: SimulateEventInput = {}): Promise<SimulateEventResult> {
    const nowIso = this.nowFn().toISOString();
    const source = input.source?.trim() || 'github';
    const threadKey = input.threadKey?.trim() || 'demo/repo#1';
    const type = input.type?.trim() || (source === 'github' ? 'github.pr_review_requested' : `${source}.event`);
    const actor = input.actor?.trim() || 'octocat';
    const event: NormalizedEvent = {
      id: randomUUID(),
      source,
      type,
      dedupeKey: `sim:${source}:${threadKey}:${randomUUID()}`,
      threadKey,
      actor: {
        id: actor,
        login: actor,
        isBot: Boolean(input.isBot),
      },
      trustLevel: input.trustLevel ?? 'triage',
      occurredAt: nowIso,
      summary: input.summary?.trim() || `Simulated ${type} on ${threadKey}`,
      payload: {
        ...(input.payload ?? {}),
        urgent: Boolean(input.urgent),
        simulated: true,
      },
      rawRef: input.rawUrl?.trim() ? { url: input.rawUrl.trim() } : undefined,
    };

    const result = await this.hub.ingest(event);
    const decision = this.db.findDecisionByEventId(event.id);
    return { result, decision };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.ownerAlertDedupe.clear();
    this.ownerAlertFallbackDedupe.clear();
    this.ownerAlertInFlight.clear();
    this.ownerAlertWindowSlots.length = 0;
    this.ownerSession.dispose();
    this.approvals.close();
    while (this.disposers.length > 0) {
      try {
        this.disposers.pop()?.();
      } catch {
      }
    }
  }
}

export function createRouterRuntime(options: RouterRuntimeOptions): RouterRuntime {
  return new RouterRuntime(options);
}

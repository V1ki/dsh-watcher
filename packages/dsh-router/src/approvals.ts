import { randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type {
  AdminWechatMessage,
  HubService,
  OwnerReceiptContext,
  WechatReceiptOrigin,
} from '@local/dsh-hub/contracts';
import type { RouterDb } from './db.js';

export interface RouterApprovalAgentLike {
  id: string;
}

export interface RouterApprovalExecutionLike {
  agent?: RouterApprovalAgentLike;
  callId?: string;
  name: string;
  arguments?: Record<string, unknown>;
}

export interface RouterApprovalRunLike {
  id: string;
  preview?: boolean;
  manual?: boolean;
  allowTaskGrant?: boolean;
}

export interface RouterApprovalRequestLike {
  agent?: RouterApprovalAgentLike;
  callId?: string;
  toolName?: string;
  arguments?: Record<string, unknown>;
  signal?: AbortSignal;
  [key: string]: unknown;
}

export interface RouterApprovalRow {
  code: string;
  run_id: string;
  session_id: string;
  call_id: string;
  tool: string;
  args: string;
  owner_id: string;
  status: string;
  notice_status: string;
  created_at: number;
  expires_at: number;
  decision_source: string | null;
  decision_fingerprint?: string | null;
  detail: string;
  notified_at: number | null;
  task_eligible: number;
  scope: string;
}

export interface RouterTaskGrant {
  code: string;
  owner: string;
  ownerEpoch: number;
  session: string;
  expires: number;
}

export interface RouterApprovalConsumeResult {
  matched: boolean;
  decided?: boolean;
  code?: string;
  outcome?: 'allowed-once' | 'allowed-task' | 'rejected';
  replyText?: string;
}

export interface RouterApprovalOwnerState {
  ownerId: string;
  ownerRevision?: number | null;
}

export interface RouterApprovalReceiptBinding {
  expectedOwnerId: string;
  expectedOwnerRevision: number | null;
  expectedSessionId: string | null;
  requireExistingSession: boolean;
  idempotentReplay?: boolean;
  ledgerExistedBeforeCapture?: boolean;
  captureToken?: string;
  originalLines?: string[];
  receiptOrigin?: WechatReceiptOrigin;
}

export interface RouterApprovalsOptions {
  db: RouterDb;
  hub: HubService;
  resolveOwnerId: () => Promise<string>;
  resolveOwnerState?: () => Promise<RouterApprovalOwnerState>;
  getCurrentOwnerId?: () => string | null | undefined;
  getOwnerSessionId?: () => string | null;
  pinApprovalReceiptBinding?: (
    key: string,
    binding: RouterApprovalReceiptBinding,
  ) => OwnerReceiptContext | null;
  releaseApprovalReceiptCapture?: (captureToken: string) => void;
  injectApprovalReceipt?: (
    chatId: string,
    text: string,
    key: string,
    binding: RouterApprovalReceiptBinding,
  ) => Promise<boolean>;
  isRunActive?: (runId: string) => boolean;
  now?: () => number;
  ttlMs?: number;
  taskGrantTtlMs?: number;
}

interface CapturedOperation {
  name: string;
  args: Record<string, unknown> | undefined;
  taskEligible?: boolean;
  capturedRun?: string;
  approvedRun?: string;
  approvedTool?: string;
  approvedArgs?: string;
  approvedOwner?: string;
  approvedEpoch?: number;
  pendingRun?: string;
  pendingTool?: string;
  pendingArgs?: string;
  pendingOwner?: string;
  pendingEpoch?: number;
  pending?: Promise<string>;
  cancel?: () => void;
}

interface LivePendingApproval {
  finish: (outcome: string) => void;
  signal?: AbortSignal;
  ownerEpoch: number;
}

const APPROVAL_COMMAND_RE = /^(确认|拒绝|批准本轮任务)(?:\s+([A-Fa-f0-9]{8}))?[。.!！]?$/;
const SENSITIVE_ARG_RE =
  /api[_-]?key|authorization|bearer|password|passwd|secret|credential|cookie|\btoken\b/i;

function sanitizePreviewValue(value: unknown): unknown {
  if (typeof value === 'string') {
    if (SENSITIVE_ARG_RE.test(value)) {
      return '[已脱敏]';
    }
    return value.length > 320 ? `${value.slice(0, 320)}…` : value;
  }
  if (Array.isArray(value)) {
    return value.slice(0, 12).map((item) => sanitizePreviewValue(item));
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = SENSITIVE_ARG_RE.test(k) ? '[已脱敏]' : sanitizePreviewValue(v);
    }
    return out;
  }
  return value;
}

function formatOperationPreview(tool: string, rawArgs: string): { operation: string; reason: string } {
  let parsed: Record<string, unknown> = {};
  try {
    const candidate = JSON.parse(rawArgs);
    if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
      parsed = candidate as Record<string, unknown>;
    }
  } catch {
  }
  const sanitized = sanitizePreviewValue(parsed) as Record<string, unknown>;
  let operation =
    tool === 'bash' && typeof sanitized.command === 'string'
      ? sanitized.command
      : JSON.stringify(sanitized);
  if (operation.length > 480) {
    operation = `${operation.slice(0, 480)}…`;
  }
  const reason =
    typeof sanitized.justification === 'string' && sanitized.justification.trim()
      ? `\n原因：${sanitized.justification.trim()}`
      : '';
  return { operation, reason };
}

function parseMessageTimestampMs(msg: AdminWechatMessage): number | null {
  const legacyTs = (msg as AdminWechatMessage & { ts?: unknown }).ts;
  const raw =
    typeof msg.timestamp === 'number'
      ? msg.timestamp
      : typeof legacyTs === 'number'
        ? legacyTs
        : undefined;
  if (raw === undefined || !Number.isFinite(raw)) {
    return null;
  }
  return Math.abs(raw) < 1e11 ? raw * 1000 : raw;
}

function normalizeApprovalOwner(owner: string | null | undefined): string {
  const trimmed = owner?.trim() ?? '';
  if (!trimmed || trimmed === 'filehelper' || trimmed.endsWith('@chatroom')) {
    return '';
  }
  return trimmed;
}

function normalizeOwnerRevision(rev: number | null | undefined): number | null {
  return typeof rev === 'number' && Number.isFinite(rev) ? rev : null;
}

export class RouterApprovals {
  private readonly routerDb: RouterDb;
  private readonly hub: HubService;
  private readonly resolveOwnerId: () => Promise<string>;
  private readonly resolveOwnerState?: () => Promise<RouterApprovalOwnerState>;
  private readonly getCurrentOwnerId?: () => string | null | undefined;
  private readonly getOwnerSessionId?: () => string | null;
  private readonly pinApprovalReceiptBinding?: (
    key: string,
    binding: RouterApprovalReceiptBinding,
  ) => OwnerReceiptContext | null;
  private readonly releaseApprovalReceiptCapture?: (captureToken: string) => void;
  private readonly injectApprovalReceipt?: (
    chatId: string,
    text: string,
    key: string,
    binding: RouterApprovalReceiptBinding,
  ) => Promise<boolean>;
  private readonly isRunActive?: (runId: string) => boolean;
  private readonly nowFn: () => number;
  private readonly ttlMs: number;
  private readonly taskGrantTtlMs: number;
  private readonly live = new Map<string, LivePendingApproval>();
  private readonly executions = new Map<string, CapturedOperation>();
  private readonly grants = new Map<string, RouterTaskGrant>();
  private readonly revokedRuns = new Set<string>();
  private ownerLookupSeq = 0;
  private latestAppliedOwnerSeq = 0;
  private ownerEpoch = 0;
  private currentOwner: string | null = null;
  private currentOwnerRevision: number | null = null;

  constructor(options: RouterApprovalsOptions) {
    this.routerDb = options.db;
    this.hub = options.hub;
    this.resolveOwnerId = options.resolveOwnerId;
    this.resolveOwnerState = options.resolveOwnerState;
    this.getCurrentOwnerId = options.getCurrentOwnerId;
    this.getOwnerSessionId = options.getOwnerSessionId;
    this.pinApprovalReceiptBinding = options.pinApprovalReceiptBinding;
    this.releaseApprovalReceiptCapture = options.releaseApprovalReceiptCapture;
    this.injectApprovalReceipt = options.injectApprovalReceipt;
    this.isRunActive = options.isRunActive;
    this.nowFn = options.now ?? (() => Date.now());
    this.ttlMs = options.ttlMs ?? 15 * 60_000;
    this.taskGrantTtlMs = options.taskGrantTtlMs ?? 30 * 60_000;
  }

  private isRunAllowed(run: RouterApprovalRunLike): boolean {
    if (this.revokedRuns.has(run.id)) {
      return false;
    }
    if (run.allowTaskGrant !== false && this.isRunActive && !this.isRunActive(run.id)) {
      return false;
    }
    return true;
  }

  private invalidateMismatchedOwnerState(validOwner: string | null): void {
    for (const [runId, grant] of this.grants.entries()) {
      if (!validOwner || grant.owner !== validOwner || grant.ownerEpoch !== this.ownerEpoch) {
        this.grants.delete(runId);
      }
    }
    for (const [key, op] of [...this.executions.entries()]) {
      if (
        op.approvedOwner &&
        (!validOwner || op.approvedOwner !== validOwner || op.approvedEpoch !== this.ownerEpoch)
      ) {
        delete op.approvedRun;
        delete op.approvedTool;
        delete op.approvedArgs;
        delete op.approvedOwner;
        delete op.approvedEpoch;
        if (!op.pending) {
          this.executions.delete(key);
        }
      }
    }
    for (const [code, pending] of [...this.live.entries()]) {
      if (!validOwner || pending.ownerEpoch !== this.ownerEpoch) {
        pending.finish('cancelled');
      } else {
        const row = this.routerDb.db
          .prepare('SELECT owner_id FROM router_approvals WHERE code = ?')
          .get(code) as { owner_id?: string } | undefined;
        if (row && row.owner_id !== validOwner) {
          pending.finish('cancelled');
        }
      }
    }
    const staleRows = validOwner
      ? (this.routerDb.db
          .prepare("SELECT code FROM router_approvals WHERE status = 'pending' AND owner_id != ?")
          .all(validOwner) as Array<{ code: string }>)
      : (this.routerDb.db
          .prepare("SELECT code FROM router_approvals WHERE status = 'pending'")
          .all() as Array<{ code: string }>);
    for (const row of staleRows) {
      const pending = this.live.get(row.code);
      if (pending) {
        pending.finish('cancelled');
      } else {
        this.routerDb.db
          .prepare(
            "UPDATE router_approvals SET status = 'cancelled', detail = '审批人已变更，旧确认码已失效' WHERE code = ? AND status = 'pending'",
          )
          .run(row.code);
      }
    }
  }

  private updateCurrentOwner(
    owner: string | null | undefined,
    revision?: number | null,
  ): string | null {
    const normalized = normalizeApprovalOwner(owner) || null;
    const nextRevision =
      revision === undefined ? this.currentOwnerRevision : normalizeOwnerRevision(revision);
    const ownerChanged = this.currentOwner !== normalized;
    const revisionChanged = revision !== undefined && this.currentOwnerRevision !== nextRevision;
    if (ownerChanged || revisionChanged) {
      const shouldInvalidate =
        ownerChanged ||
        this.currentOwnerRevision !== null ||
        (this.currentOwner !== null && nextRevision !== null);
      this.currentOwner = normalized;
      if (revision !== undefined) {
        this.currentOwnerRevision = nextRevision;
      }
      if (shouldInvalidate) {
        this.ownerEpoch += 1;
        this.invalidateMismatchedOwnerState(normalized);
      }
    }
    return this.currentOwner;
  }

  private readLiveOwner(): string | null {
    if (this.getCurrentOwnerId) {
      const direct = this.getCurrentOwnerId();
      if (direct !== undefined) {
        const normalized = normalizeApprovalOwner(direct) || null;
        if (normalized !== this.currentOwner) {
          this.latestAppliedOwnerSeq = ++this.ownerLookupSeq;
        }
        return this.updateCurrentOwner(direct);
      }
    }
    return this.currentOwner;
  }

  private async syncOwnerWithFreshness(): Promise<{ owner: string; stale: boolean }> {
    const seq = ++this.ownerLookupSeq;
    let rawOwner = '';
    let rawRevision: number | null | undefined = undefined;
    try {
      if (this.resolveOwnerState) {
        const state = await this.resolveOwnerState();
        rawOwner = state?.ownerId ?? '';
        rawRevision = normalizeOwnerRevision(state?.ownerRevision);
      } else {
        rawOwner = await this.resolveOwnerId();
      }
    } catch {
      rawOwner = '';
      rawRevision = this.resolveOwnerState ? null : undefined;
    }
    const resolved = normalizeApprovalOwner(rawOwner);
    if (seq < this.latestAppliedOwnerSeq) {
      const current = this.currentOwner ?? '';
      const revisionDiffers =
        rawRevision !== undefined && rawRevision !== this.currentOwnerRevision;
      return { owner: current, stale: resolved !== current || revisionDiffers };
    }
    this.latestAppliedOwnerSeq = seq;
    this.updateCurrentOwner(resolved || null, rawRevision);
    return { owner: resolved, stale: false };
  }

  async syncCurrentOwner(): Promise<string> {
    const { owner } = await this.syncOwnerWithFreshness();
    return owner;
  }

  hasGrant(runId: string): boolean {
    return this.grants.has(runId);
  }

  hasPending(runId?: string): boolean {
    const now = this.nowFn();
    if (runId) {
      return Boolean(
        this.routerDb.db
          .prepare(
            "SELECT 1 FROM router_approvals WHERE run_id = ? AND status = 'pending' AND expires_at > ? LIMIT 1",
          )
          .get(runId, now),
      );
    }
    return Boolean(
      this.routerDb.db
        .prepare("SELECT 1 FROM router_approvals WHERE status = 'pending' AND expires_at > ? LIMIT 1")
        .get(now),
    );
  }

  hasPendingForRun(runId: string): boolean {
    const normalized = runId.trim();
    if (!normalized) return false;
    return this.hasPending(normalized);
  }

  capture(exec: RouterApprovalExecutionLike, runId?: string): void {
    const agentId = exec.agent?.id?.trim();
    const callId = exec.callId?.trim();
    if (!agentId || !callId) return;
    const key = `${agentId}:${callId}`;
    const old = this.executions.get(key);
    const nextArgs = exec.arguments === undefined ? {} : structuredClone(exec.arguments);
    if (
      old &&
      old.name === exec.name &&
      JSON.stringify(old.args) === JSON.stringify(nextArgs)
    ) {
      if (runId) {
        old.capturedRun = runId;
      }
      return;
    }
    old?.cancel?.();
    this.executions.set(key, {
      name: exec.name,
      args: nextArgs,
      ...(runId ? { capturedRun: runId } : {}),
    });
  }

  eligible(exec: RouterApprovalExecutionLike, value: boolean): void {
    const agentId = exec.agent?.id?.trim();
    const callId = exec.callId?.trim();
    if (!agentId || !callId) return;
    const op = this.executions.get(`${agentId}:${callId}`);
    if (op) {
      op.taskEligible = value;
    }
  }

  release(exec: RouterApprovalExecutionLike): void {
    const agentId = exec.agent?.id?.trim();
    const callId = exec.callId?.trim();
    if (!agentId || !callId) return;
    const key = `${agentId}:${callId}`;
    this.executions.get(key)?.cancel?.();
    this.executions.delete(key);
  }

  allows(exec: RouterApprovalExecutionLike, run: RouterApprovalRunLike): boolean {
    const agentId = exec.agent?.id?.trim();
    const callId = exec.callId?.trim();
    if (!agentId || !callId) return false;
    const grant = this.grants.get(run.id);
    if (!grant) {
      return false;
    }
    const now = this.nowFn();
    const liveOwner = this.readLiveOwner();
    if (
      !this.isRunAllowed(run) ||
      !liveOwner ||
      grant.expires <= now ||
      grant.owner !== liveOwner ||
      grant.ownerEpoch !== this.ownerEpoch
    ) {
      this.grants.delete(run.id);
      return false;
    }
    const op = this.executions.get(`${agentId}:${callId}`);
    if (
      !op?.taskEligible ||
      run.manual ||
      run.preview ||
      run.allowTaskGrant === false ||
      grant.session !== agentId
    ) {
      return false;
    }
    this.routerDb.db
      .prepare('INSERT OR IGNORE INTO router_task_uses VALUES (?, ?, ?, ?, ?, ?)')
      .run(run.id, callId, agentId, exec.name, grant.code, now);
    return true;
  }

  revoke(runId: string): void {
    this.revokedRuns.add(runId);
    if (this.revokedRuns.size > 2000) {
      const oldest = this.revokedRuns.values().next().value;
      if (oldest !== undefined) {
        this.revokedRuns.delete(oldest);
      }
    }
    this.grants.delete(runId);
    for (const [key, op] of [...this.executions.entries()]) {
      if (op.approvedRun === runId || op.pendingRun === runId || op.capturedRun === runId) {
        op.cancel?.();
        delete op.capturedRun;
        delete op.approvedRun;
        delete op.approvedTool;
        delete op.approvedArgs;
        delete op.approvedOwner;
        delete op.approvedEpoch;
        delete op.pendingRun;
        delete op.pendingTool;
        delete op.pendingArgs;
        delete op.pendingOwner;
        delete op.pendingEpoch;
        this.executions.delete(key);
      }
    }
    const rows = this.routerDb.db
      .prepare("SELECT code FROM router_approvals WHERE run_id = ? AND status = 'pending'")
      .all(runId) as Array<{ code: string }>;
    for (const row of rows) {
      const pending = this.live.get(row.code);
      if (pending) {
        pending.finish('cancelled');
      } else {
        this.routerDb.db
          .prepare(
            "UPDATE router_approvals SET status = 'cancelled', detail = '任务已结束，确认码已失效' WHERE code = ? AND status = 'pending'",
          )
          .run(row.code);
      }
    }
  }

  message(row: RouterApprovalRow): string {
    const { operation, reason } = formatOperationPreview(row.tool, row.args);
    const task = row.task_eligible
      ? '\n也可回复“批准本轮任务”，本轮后续常规操作沿用授权；危险操作仍逐项确认。'
      : '';
    return [
      'DSH 有一项操作需要你确认：',
      `工具：${row.tool}`,
      `具体操作：${operation}${reason}`,
      '',
      `回复“确认”只允许这一项，回复“拒绝”则不执行。${task}`,
      `有多项待确认时，请在回复末尾加确认码 ${row.code}；15 分钟内有效。`,
    ].join('\n');
  }

  listPending(ownerId?: string): RouterApprovalRow[] {
    const now = this.nowFn();
    if (ownerId) {
      return this.routerDb.db
        .prepare(
          "SELECT * FROM router_approvals WHERE owner_id = ? AND status = 'pending' AND expires_at > ? ORDER BY created_at ASC",
        )
        .all(ownerId, now) as unknown as RouterApprovalRow[];
    }
    return this.routerDb.db
      .prepare(
        "SELECT * FROM router_approvals WHERE status = 'pending' AND expires_at > ? ORDER BY created_at ASC",
      )
      .all(now) as unknown as RouterApprovalRow[];
  }

  listRecent(limit = 50): RouterApprovalRow[] {
    const safeLimit = Math.max(1, Math.min(200, Math.floor(limit) || 50));
    return this.routerDb.db
      .prepare('SELECT * FROM router_approvals ORDER BY created_at DESC LIMIT ?')
      .all(safeLimit) as unknown as RouterApprovalRow[];
  }

  async request(
    req: RouterApprovalRequestLike,
    next: () => Promise<string> | string,
    run?: RouterApprovalRunLike | null,
  ): Promise<string> {
    const agentId = req.agent?.id?.trim();
    const callId = req.callId?.trim();
    if (!agentId || !callId || !run || run.preview || run.manual) {
      return next();
    }
    const initialHasToolNameProp = Object.hasOwn(req, 'toolName');
    const initialRawToolName = req.toolName;
    const reqToolName =
      typeof initialRawToolName === 'string' ? initialRawToolName.trim() || undefined : undefined;
    const initialHasArgsProp = Object.hasOwn(req, 'arguments');
    const initialHasArgs = req.arguments !== undefined;
    let initialArgsSnapshot: Record<string, unknown> | undefined;
    let reqArgsClone: Record<string, unknown> | undefined;
    let reqArgsRaw: string | undefined;
    if (initialHasArgsProp) {
      try {
        initialArgsSnapshot = structuredClone(req.arguments);
        if (initialHasArgs) {
          reqArgsClone = structuredClone(initialArgsSnapshot);
          reqArgsRaw = JSON.stringify(reqArgsClone);
        }
      } catch {
        return 'cancelled';
      }
    }
    const isLiveRequestUnchanged = (): boolean => {
      if (Object.hasOwn(req, 'toolName') !== initialHasToolNameProp) {
        return false;
      }
      if (initialHasToolNameProp && !Object.is(req.toolName, initialRawToolName)) {
        return false;
      }
      if (Object.hasOwn(req, 'arguments') !== initialHasArgsProp) {
        return false;
      }
      if (initialHasArgsProp && !isDeepStrictEqual(req.arguments, initialArgsSnapshot)) {
        return false;
      }
      return true;
    };
    if (!this.isRunAllowed(run) || req.signal?.aborted) {
      return 'cancelled';
    }

    const { owner, stale } = await this.syncOwnerWithFreshness();
    if (!this.isRunAllowed(run) || stale || req.signal?.aborted || !isLiveRequestUnchanged()) {
      return 'cancelled';
    }
    if (!owner) {
      const fallbackOutcome = await next();
      if (!this.isRunAllowed(run) || req.signal?.aborted || !isLiveRequestUnchanged()) {
        return 'cancelled';
      }
      return fallbackOutcome;
    }
    const requestOwnerEpoch = this.ownerEpoch;

    const opKey = `${agentId}:${callId}`;

    let operation = this.executions.get(opKey);
    if (operation) {
      const toolChanged = Boolean(reqToolName && reqToolName !== operation.name);
      const argsChanged = Boolean(
        reqArgsRaw !== undefined && reqArgsRaw !== JSON.stringify(operation.args ?? {}),
      );
      const pendingOwnerMismatch = Boolean(
        operation.pending &&
          (operation.pendingOwner !== owner || operation.pendingEpoch !== requestOwnerEpoch),
      );
      if (toolChanged || argsChanged || pendingOwnerMismatch) {
        operation.cancel?.();
        operation = {
          name: reqToolName || operation.name,
          args: initialHasArgs ? reqArgsClone : structuredClone(operation.args ?? {}),
          taskEligible: false,
          capturedRun: run.id,
        };
        this.executions.set(opKey, operation);
      }
    } else {
      operation = {
        name: reqToolName || 'unknown',
        args: initialHasArgs ? reqArgsClone : {},
        taskEligible: false,
        capturedRun: run.id,
      };
      this.executions.set(opKey, operation);
    }

    const expectedTool = operation.name;
    const raw = JSON.stringify(operation.args ?? {});
    const isOperationStillValid = (): boolean => {
      if (
        req.signal?.aborted ||
        this.executions.get(opKey) !== operation ||
        operation.name !== expectedTool ||
        JSON.stringify(operation.args ?? {}) !== raw
      ) {
        return false;
      }
      return isLiveRequestUnchanged();
    };
    if (!isOperationStillValid()) {
      return 'cancelled';
    }
    if (
      operation.approvedRun === run.id &&
      operation.approvedTool === expectedTool &&
      operation.approvedArgs === raw &&
      operation.approvedOwner === owner &&
      operation.approvedEpoch === requestOwnerEpoch
    ) {
      const liveNow = await this.syncCurrentOwner();
      if (
        !this.isRunAllowed(run) ||
        liveNow !== owner ||
        this.ownerEpoch !== requestOwnerEpoch ||
        operation.approvedEpoch !== this.ownerEpoch ||
        !isOperationStillValid()
      ) {
        return 'cancelled';
      }
      return 'allowed-once';
    }
    if (
      operation.pending &&
      operation.pendingRun === run.id &&
      operation.pendingTool === expectedTool &&
      operation.pendingArgs === raw &&
      operation.pendingOwner === owner &&
      operation.pendingEpoch === requestOwnerEpoch
    ) {
      const cancel = (): void => {
        operation?.cancel?.();
      };
      req.signal?.addEventListener('abort', cancel, { once: true });
      try {
        const joinedOutcome = await operation.pending;
        if (joinedOutcome === 'allowed-once' || joinedOutcome === 'allowed-task') {
          const liveNow = await this.syncCurrentOwner();
          if (
            !this.isRunAllowed(run) ||
            liveNow !== owner ||
            this.ownerEpoch !== requestOwnerEpoch ||
            !isOperationStillValid()
          ) {
            return 'cancelled';
          }
        }
        return joinedOutcome;
      } finally {
        req.signal?.removeEventListener('abort', cancel);
      }
    }

    const code = randomBytes(4).toString('hex').toUpperCase();
    const created = this.nowFn();
    const expires = created + this.ttlMs;
    const effectiveTaskEligible = Boolean(operation.taskEligible && run.allowTaskGrant !== false);
    const taskEligibleInt = effectiveTaskEligible ? 1 : 0;

    this.routerDb.db
      .prepare(
        `INSERT INTO router_approvals (
           code, run_id, session_id, call_id, tool, args, owner_id, status,
           notice_status, created_at, expires_at, decision_source, detail, notified_at,
           task_eligible, scope
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 'queued', ?, ?, NULL, '', NULL, ?, 'once')`,
      )
      .run(
        code,
        run.id,
        agentId,
        callId,
        operation.name,
        raw,
        owner,
        created,
        expires,
        taskEligibleInt,
      );

    const insertedRow = this.routerDb.db
      .prepare('SELECT * FROM router_approvals WHERE code = ?')
      .get(code) as unknown as RouterApprovalRow;

    operation.pendingRun = run.id;
    operation.pendingTool = operation.name;
    operation.pendingArgs = raw;
    operation.pendingOwner = owner;
    operation.pendingEpoch = requestOwnerEpoch;

    let isSettled = false;
    const rawPending = new Promise<string>((resolvePromise) => {
      const finish = (initialOutcome: string): void => {
        if (isSettled) return;
        isSettled = true;
        let outcome = initialOutcome;
        const liveOwner = this.readLiveOwner();
        if (
          (outcome === 'allowed-once' || outcome === 'allowed-task') &&
          (!liveOwner ||
            liveOwner !== owner ||
            this.ownerEpoch !== requestOwnerEpoch ||
            !this.isRunAllowed(run))
        ) {
          outcome = 'cancelled';
        }
        if (outcome === 'allowed-task' && !effectiveTaskEligible) {
          outcome = 'cancelled';
        }
        clearTimeout(timer);
        req.signal?.removeEventListener('abort', onAbort);
        this.live.delete(code);
        if (outcome !== 'allowed-once' && outcome !== 'allowed-task') {
          this.routerDb.db
            .prepare("UPDATE router_approvals SET status = ?, detail = ? WHERE code = ? AND status = 'pending'")
            .run(outcome, '此次操作未获批准', code);
          if (outcome === 'rejected' || outcome === 'cancelled') {
            this.grants.delete(run.id);
          }
        }
        resolvePromise(outcome);
      };

      const onAbort = (): void => finish('cancelled');
      const timer = setTimeout(() => finish('cancelled'), this.ttlMs);
      timer.unref?.();
      operation!.cancel = (): void => finish('cancelled');
      this.live.set(code, { finish, signal: req.signal, ownerEpoch: requestOwnerEpoch });
      req.signal?.addEventListener('abort', onAbort, { once: true });
      if (req.signal?.aborted) {
        onAbort();
        return;
      }

      Promise.resolve()
        .then(() => next())
        .then(
          async (outcome) => {
            if (typeof outcome === 'string' && outcome !== 'unavailable') {
              if (outcome === 'allowed-once' || outcome === 'allowed-task') {
                await this.syncCurrentOwner();
              }
              finish(outcome);
            }
          },
          () => {},
        );
    });

    const noticeDone =
      !isSettled &&
      this.isRunAllowed(run) &&
      this.readLiveOwner() === owner &&
      this.ownerEpoch === requestOwnerEpoch
        ? this.dispatchWechatNotice(insertedRow)
        : Promise.resolve();

    const committedPending = (async (): Promise<string> => {
      const result = await rawPending;
      if (result === 'allowed-once' || result === 'allowed-task') {
        await noticeDone;
        const liveNow = await this.syncCurrentOwner();
        if (
          !this.isRunAllowed(run) ||
          liveNow !== owner ||
          this.ownerEpoch !== requestOwnerEpoch ||
          !isOperationStillValid()
        ) {
          this.grants.delete(run.id);
          this.routerDb.db
            .prepare(
              "UPDATE router_approvals SET status = 'cancelled', detail = '任务已结束或审批人已变更' WHERE code = ?",
            )
            .run(code);
          return 'cancelled';
        }
        if (result === 'allowed-task') {
          this.grants.set(run.id, {
            code,
            owner,
            ownerEpoch: requestOwnerEpoch,
            session: agentId,
            expires: this.nowFn() + this.taskGrantTtlMs,
          });
        }
        Object.assign(operation!, {
          approvedRun: run.id,
          approvedTool: expectedTool,
          approvedArgs: raw,
          approvedOwner: owner,
          approvedEpoch: requestOwnerEpoch,
        });
        this.routerDb.db
          .prepare("UPDATE router_approvals SET status = ?, detail = ? WHERE code = ? AND status = 'pending'")
          .run(
            result,
            result === 'allowed-task'
              ? '已批准本轮常规操作，危险操作仍逐项确认'
              : '已批准此单次调用',
            code,
          );
        return 'allowed-once';
      }
      return result;
    })();

    operation.pending = committedPending;

    try {
      return await committedPending;
    } finally {
      if (operation.pending === committedPending) {
        delete operation.pending;
        delete operation.cancel;
      }
    }
  }

  private async dispatchWechatNotice(row: RouterApprovalRow): Promise<void> {
    const transport = this.hub.getWechatTransport?.();
    if (!transport) {
      this.updateNoticeStatus(row.code, 'failed', 'wechat_transport_unavailable');
      return;
    }
    const preSendSessionId = this.getOwnerSessionId?.() ?? null;
    const preSendOwnerRevision = this.currentOwnerRevision;
    const receiptKey = `router-approval:${row.code}`;
    const receiptText = '已发送操作确认请求。';
    const receiptLines = [`[微信已发出] ${receiptText}`];
    const initialBinding: RouterApprovalReceiptBinding = {
      expectedOwnerId: row.owner_id,
      expectedOwnerRevision: preSendOwnerRevision,
      expectedSessionId: preSendSessionId,
      requireExistingSession: Boolean(preSendSessionId),
      originalLines: receiptLines,
    };
    const pinnedContext =
      this.pinApprovalReceiptBinding?.(receiptKey, initialBinding) ??
      this.hub.captureOwnerReceiptContext?.(receiptKey, initialBinding) ??
      null;
    const effectiveBinding: RouterApprovalReceiptBinding = {
      expectedOwnerId:
        typeof pinnedContext?.expectedOwnerId === 'string' && pinnedContext.expectedOwnerId.trim()
          ? pinnedContext.expectedOwnerId.trim()
          : initialBinding.expectedOwnerId,
      expectedOwnerRevision:
        pinnedContext?.expectedOwnerRevision !== undefined
          ? pinnedContext.expectedOwnerRevision
          : initialBinding.expectedOwnerRevision,
      expectedSessionId:
        pinnedContext?.expectedSessionId !== undefined
          ? pinnedContext.expectedSessionId
          : initialBinding.expectedSessionId,
      requireExistingSession:
        pinnedContext?.requireExistingSession !== undefined
          ? Boolean(pinnedContext.requireExistingSession)
          : initialBinding.requireExistingSession,
      ...(pinnedContext?.ledgerExistedBeforeCapture !== undefined
        ? { ledgerExistedBeforeCapture: pinnedContext.ledgerExistedBeforeCapture }
        : {}),
      ...(pinnedContext?.captureToken ? { captureToken: pinnedContext.captureToken } : {}),
    };
    const approvalReceiptOrigin: WechatReceiptOrigin = {
      ownerId: effectiveBinding.expectedOwnerId,
      ownerRevision: effectiveBinding.expectedOwnerRevision,
      sessionId: effectiveBinding.expectedSessionId,
      lines: receiptLines,
    };
    try {
      const res = await transport.send({
        chatId: row.owner_id,
        text: this.message(row),
        idempotencyKey: receiptKey,
        mode: 'send',
        reason: 'router_approval_request',
        requireOwnerId: row.owner_id,
        ownerRevision: preSendOwnerRevision,
        receiptOrigin: approvalReceiptOrigin,
      });
      if (res.status === 'sent') {
        this.updateNoticeStatus(row.code, 'sent', '');
        const replay =
          res.idempotentReplay === true ||
          (typeof res.detail === 'string' &&
            res.detail.includes('Idempotent replay: already sent'));
        const finalBinding: RouterApprovalReceiptBinding = {
          ...effectiveBinding,
          ...(replay ? { idempotentReplay: true } : {}),
          ...(res.receiptOrigin ? { receiptOrigin: res.receiptOrigin } : {}),
        };
        if (this.injectApprovalReceipt) {
          await this.injectApprovalReceipt(row.owner_id, receiptText, receiptKey, finalBinding).catch(
            () => false,
          );
        } else {
          await this.hub
            .injectOwnerReceipt?.(row.owner_id, receiptText, receiptKey, finalBinding)
            .catch(() => false);
        }
      } else if (res.status === 'staged') {
        this.updateNoticeStatus(row.code, 'staged', res.detail ?? 'staged');
      } else {
        this.updateNoticeStatus(row.code, 'failed', res.detail ?? res.status);
      }
    } catch (err) {
      this.updateNoticeStatus(row.code, 'failed', err instanceof Error ? err.message : String(err));
    } finally {
      if (pinnedContext?.captureToken) {
        if (this.releaseApprovalReceiptCapture) {
          this.releaseApprovalReceiptCapture(pinnedContext.captureToken);
        } else {
          this.hub.releaseOwnerReceiptCapture?.(pinnedContext.captureToken);
        }
      }
    }
  }

  private updateNoticeStatus(code: string, state: string, detail: string): void {
    this.routerDb.db
      .prepare(
        "UPDATE router_approvals SET notice_status = ?, detail = CASE WHEN ? != '' THEN ? ELSE detail END, notified_at = CASE WHEN ? = 'sent' THEN ? ELSE notified_at END WHERE code = ?",
      )
      .run(state, detail, detail, state, this.nowFn(), code);
  }

  decide(
    code: string,
    outcome: 'allowed-once' | 'allowed-task' | 'rejected',
    source = 'wechat',
    fingerprint?: string,
  ): void {
    const normalizedCode = code.trim().toUpperCase();
    const row = this.routerDb.db
      .prepare('SELECT * FROM router_approvals WHERE code = ?')
      .get(normalizedCode) as unknown as RouterApprovalRow | undefined;
    const liveOwner = this.readLiveOwner();
    const rowOwner = normalizeApprovalOwner(row?.owner_id);
    const pending = this.live.get(normalizedCode);
    if (
      row &&
      (!rowOwner ||
        !liveOwner ||
        rowOwner !== liveOwner ||
        (pending && pending.ownerEpoch !== this.ownerEpoch))
    ) {
      throw new Error('审批人已改变');
    }
    if (
      !row ||
      row.status !== 'pending' ||
      row.expires_at <= this.nowFn() ||
      !pending ||
      pending.signal?.aborted
    ) {
      throw new Error('此次操作确认已失效');
    }
    if (outcome === 'allowed-task' && !row.task_eligible) {
      throw new Error('此操作必须单次确认，不能批准整轮');
    }
    this.routerDb.db
      .prepare(
        'UPDATE router_approvals SET decision_source = ?, decision_fingerprint = ?, scope = ? WHERE code = ?',
      )
      .run(source, fingerprint || null, outcome === 'allowed-task' ? 'task' : 'once', normalizedCode);
    pending.finish(outcome);
  }

  consume(msg: AdminWechatMessage): RouterApprovalConsumeResult {
    const legacyLocalType = (msg as AdminWechatMessage & { local_type?: unknown }).local_type;
    const rawLocalType =
      typeof msg.localType === 'number'
        ? msg.localType
        : typeof legacyLocalType === 'number'
          ? legacyLocalType
          : undefined;
    if (
      rawLocalType === undefined ||
      !Number.isInteger(rawLocalType) ||
      ((rawLocalType % 4294967296) + 4294967296) % 4294967296 !== 1
    ) {
      return { matched: false };
    }

    const text = (msg.text ?? '').trim();
    const match = APPROVAL_COMMAND_RE.exec(text);
    if (!match) {
      return { matched: false };
    }

    const actionWord = match[1];
    const explicitCode = match[2]?.toUpperCase();
    const now = this.nowFn();
    const senderId = (msg.senderId ?? '').trim();
    const session = (msg.session ?? '').trim();
    const msgTsMs = parseMessageTimestampMs(msg);
    const explicitSourceKey = msg.sourceKey?.trim() || '';
    const syntheticFingerprint =
      msgTsMs !== null ? `synthetic:${senderId}:${session}:${msgTsMs}:${text}` : '';

    if (
      (explicitSourceKey &&
        this.routerDb.db
          .prepare(
            'SELECT 1 FROM router_approvals WHERE decision_source = ? OR decision_fingerprint = ?',
          )
          .get(explicitSourceKey, explicitSourceKey)) ||
      (syntheticFingerprint &&
        this.routerDb.db
          .prepare(
            'SELECT 1 FROM router_approvals WHERE decision_fingerprint = ? OR decision_source = ?',
          )
          .get(syntheticFingerprint, syntheticFingerprint))
    ) {
      return { matched: true, decided: false };
    }

    const liveOwner = this.readLiveOwner();

    let code = explicitCode;
    if (!code) {
      const normalizedSender = normalizeApprovalOwner(senderId);
      const normalizedSession = normalizeApprovalOwner(session);
      if (
        !normalizedSender ||
        !normalizedSession ||
        normalizedSender !== normalizedSession ||
        !liveOwner ||
        normalizedSender !== liveOwner
      ) {
        return { matched: false };
      }
      const pendingRows = (
        this.routerDb.db
          .prepare(
            "SELECT code, tool FROM router_approvals WHERE owner_id = ? AND status = 'pending' AND notice_status = 'sent' AND notified_at IS NOT NULL AND expires_at > ? ORDER BY created_at ASC",
          )
          .all(liveOwner, now) as Array<{ code: string; tool: string }>
      ).filter((r) => {
        const liveEntry = this.live.get(r.code);
        return Boolean(liveEntry && !liveEntry.signal?.aborted);
      });
      if (pendingRows.length === 0) {
        return { matched: false };
      }
      if (pendingRows.length > 1) {
        const list = pendingRows.map((r) => `- ${r.code} (${r.tool})`).join('\n');
        return {
          matched: true,
          decided: false,
          replyText: `当前有 ${pendingRows.length} 项待确认操作，请附带 8 位确认码回复（例如：确认 ${pendingRows[0]!.code}）：\n${list}`,
        };
      }
      code = pendingRows[0]!.code;
    }

    const row = this.routerDb.db
      .prepare('SELECT * FROM router_approvals WHERE code = ?')
      .get(code) as unknown as RouterApprovalRow | undefined;
    const pending = this.live.get(code);

    if (
      !row ||
      row.status !== 'pending' ||
      row.expires_at <= now ||
      !pending ||
      pending.signal?.aborted
    ) {
      return {
        matched: true,
        decided: false,
        code,
        replyText: `确认码 ${code} 已失效或不存在。`,
      };
    }

    if (row.notice_status !== 'sent' || row.notified_at === null) {
      return {
        matched: true,
        decided: false,
        code,
        replyText: `确认码 ${code} 的通知尚未送达，暂不能确认。`,
      };
    }

    const rowOwner = normalizeApprovalOwner(row.owner_id);
    if (!rowOwner || !liveOwner || rowOwner !== liveOwner || pending.ownerEpoch !== this.ownerEpoch) {
      return {
        matched: true,
        decided: false,
        code,
        replyText: `确认码 ${code} 对应的审批人已变更，请重新发起确认。`,
      };
    }

    if (
      !senderId ||
      !session ||
      session.endsWith('@chatroom') ||
      senderId !== rowOwner ||
      session !== rowOwner
    ) {
      return {
        matched: true,
        decided: false,
        code,
        replyText: `确认码 ${code} 与当前审批人不匹配。`,
      };
    }

    if (msgTsMs === null) {
      return {
        matched: true,
        decided: false,
        code,
        replyText: '确认消息缺少有效时间戳，未生效。',
      };
    }
    if (msgTsMs > now) {
      return {
        matched: true,
        decided: false,
        code,
        replyText: '确认消息时间戳异常，未生效。',
      };
    }
    if (msgTsMs < row.notified_at) {
      return {
        matched: true,
        decided: false,
        code,
        replyText: '确认消息时间早于审批通知，未生效。',
      };
    }

    const outcome: 'allowed-once' | 'allowed-task' | 'rejected' =
      actionWord === '批准本轮任务'
        ? 'allowed-task'
        : actionWord === '确认'
          ? 'allowed-once'
          : 'rejected';

    if (outcome === 'allowed-task' && !row.task_eligible) {
      return {
        matched: true,
        decided: false,
        code,
        replyText: `操作 ${code}（${row.tool}）必须单次确认，不能批准整轮；请回复“确认 ${code}”或“拒绝 ${code}”。`,
      };
    }

    this.decide(code, outcome, explicitSourceKey || syntheticFingerprint, syntheticFingerprint);
    const label =
      outcome === 'allowed-task'
        ? `已批准本轮常规操作（${code}）。`
        : outcome === 'allowed-once'
          ? `已确认执行（${code} · ${row.tool}）。`
          : `已拒绝该操作（${code} · ${row.tool}）。`;

    return {
      matched: true,
      decided: true,
      code,
      outcome,
      replyText: label,
    };
  }

  close(): void {
    for (const pending of [...this.live.values()]) {
      pending.finish('cancelled');
    }
    this.live.clear();
    this.executions.clear();
    this.grants.clear();
    this.revokedRuns.clear();
  }
}

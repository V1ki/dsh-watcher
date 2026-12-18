import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import type {
  ActionSink,
  ActionTier,
  AdminWechatHandleResult,
  AdminWechatHandler,
  AdminWechatMessage,
  ConnectorDescriptor,
  ConnectorSummary,
  DoorGuard,
  EntityResolver,
  GitHubAdminAdapter,
  HubMemoEngineLike,
  HubOwnerAlertInput,
  HubService,
  InboxItem,
  IngestResult,
  MemoDeliveryOutcomeInput,
  MemoEligibilityResult,
  MemoPlanStatus,
  MemoStatus,
  NormalizedEvent,
  OwnerAlertHandler,
  OwnerReceiptContext,
  OwnerWechatHooks,
  PersonaWardrobe,
  RegisterSubscriptionInput,
  ResolvedSessionPrincipal,
  RoutingRule,
  SessionPrincipal,
  SessionVaultTier,
  SinkInvokeInput,
  SinkInvokeResult,
  StagedDraft,
  TargetDirectoryEntry,
  TargetDirectoryListOptions,
  TargetDirectoryProvider,
  TargetDirectoryQuery,
  TargetDirectoryResolution,
  ThreadLifecycleEvent,
  ThreadLifecycleHandler,
  ThreadLifecycleState,
  ThreadSubscription,
  ToolExecutionContext,
  UnclaimedEventHandler,
  VaultProvider,
  WatchSource,
  WatchStatus,
  WatcherDb,
  WechatTransport,
  WechatTransportStatus,
  WorkstreamRecord,
} from './contracts.js';
import { buildFastPathPrompt, buildWakeupPrompt, matchRoutingRule, resolveEffectiveTier } from './posterior.js';
import type { SessionBridge } from './session-bridge.js';
import { createVaultService, resolveAllowedVaultCircles, type VaultRuntime } from './vault.js';

interface AgentLookupLike {
  id?: string;
  session?: {
    id?: string;
    header?: {
      parentSession?: string;
      parentSessionId?: string;
      rootSessionId?: string;
      delegationDepth?: number;
      origin?: string;
    };
  };
}

export interface HubContextLike {
  effect?: (callback: () => (() => void) | void) => void;
  get?: (name: string) => unknown;
  personaWardrobe?: PersonaWardrobe;
  logger?:
    | ((name: string) => {
        info?: (...args: unknown[]) => void;
        warn?: (...args: unknown[]) => void;
        error?: (...args: unknown[]) => void;
      })
    | {
        info?: (...args: unknown[]) => void;
        warn?: (...args: unknown[]) => void;
        error?: (...args: unknown[]) => void;
      };
  agents?: {
    get?: (sessionId: string) => unknown;
    withoutInitiator?: <T>(fn: () => Promise<T> | T) => Promise<T> | T;
  };
}

export type WatcherContextLike = HubContextLike;

export interface HubServiceDeps {
  db: WatcherDb;
  guard: DoorGuard;
  wardrobe?: PersonaWardrobe | null;
  getWardrobe?: () => PersonaWardrobe | null;
  sessionBridge?: SessionBridge | null;
  defaultTtlHours?: number;
  maxAutoSessionsPerHour?: number;
}

export type WatcherServiceDeps = HubServiceDeps;

type SqlRow = Record<string, unknown>;

const nowIso = (): string => new Date().toISOString();

function formatLocalDateKey(date: Date, timeZone = 'Asia/Shanghai'): string {
  const tz = typeof timeZone === 'string' && timeZone.trim() ? timeZone.trim() : 'Asia/Shanghai';
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
  } catch {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
  }
  const parts = formatter.formatToParts(date);
  let year = '';
  let month = '';
  let day = '';
  for (const part of parts) {
    if (part.type === 'year') year = part.value;
    else if (part.type === 'month') month = part.value;
    else if (part.type === 'day') day = part.value;
  }
  return `${year.padStart(4, '0')}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
}

function isFactActive(expiresAt: string | null, nowMs: number, nowIsoStr: string): boolean {
  if (expiresAt === null || expiresAt === undefined) return true;
  const trimmed = expiresAt.trim();
  if (!trimmed) return true;
  const expMs = Date.parse(trimmed);
  if (Number.isFinite(expMs)) return expMs > nowMs;
  return trimmed > nowIsoStr;
}

function parseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function previewOf(action: string, payload: Record<string, unknown>): string {
  const mentionsPrefix =
    Array.isArray(payload.mentions) && payload.mentions.length > 0
      ? `${payload.mentions.map((m) => `@${String(m).replace(/^@+/, '')}`).join(' ')} `
      : '';
  const mediaTags: string[] = [];
  if (typeof payload.imagePath === 'string' && payload.imagePath.trim()) {
    mediaTags.push(`[图片: ${basename(payload.imagePath.trim())}]`);
  }
  if (typeof payload.stickerId === 'string' && payload.stickerId.trim()) {
    mediaTags.push(`[表情包: ${payload.stickerId.trim()}]`);
  }
  const mediaTag = mediaTags.join(' ');
  const candidate = payload.text ?? payload.body ?? payload.summary ?? payload.message;
  if (typeof candidate === 'string' && candidate.trim()) {
    const body = `${mentionsPrefix}${candidate}`;
    return (mediaTag ? `${body}\n${mediaTag}` : body).slice(0, 400);
  }
  if (Array.isArray(candidate)) {
    const joined = candidate.map(String).join('\n');
    if (joined.trim() || !mediaTag) {
      const body = `${mentionsPrefix}${joined}`;
      return (mediaTag ? `${body}\n${mediaTag}` : body).slice(0, 400);
    }
  }
  if (mediaTag) {
    return `${mentionsPrefix}${mediaTag}`.slice(0, 400);
  }
  return `${action}: ${JSON.stringify(payload).slice(0, 320)}`;
}

const VALID_ACTION_TIERS = new Set<ActionTier>(['inbox-only', 'triage', 'review', 'autonomous']);

function parsePositiveInt(value: unknown): number | null {
  if (typeof value === 'number' && Number.isInteger(value) && value > 0) return value;
  if (typeof value === 'string' && /^[1-9]\d*$/.test(value.trim())) return Number(value.trim());
  return null;
}

function extractGitHubRepo(event: NormalizedEvent): string | null {
  if (typeof event.rawRef?.repo === 'string' && event.rawRef.repo.trim()) {
    return event.rawRef.repo.trim();
  }
  const payloadRepo = event.payload?.repo;
  if (typeof payloadRepo === 'string' && payloadRepo.trim()) {
    return payloadRepo.trim();
  }
  const match = /^github:([^#\s]+)#\d+$/.exec(event.threadKey);
  return match?.[1]?.trim() || null;
}

function extractLinkedIssueNumbers(payload: Record<string, unknown> | undefined): number[] {
  if (!payload) return [];
  const nums: number[] = [];
  const seen = new Set<number>();
  const add = (value: unknown): void => {
    const parsed = parsePositiveInt(value);
    if (parsed !== null && !seen.has(parsed)) {
      seen.add(parsed);
      nums.push(parsed);
    }
  };
  if (Array.isArray(payload.linkedIssues)) {
    for (const item of payload.linkedIssues) add(item);
  }
  add(payload.linkedFromIssue);
  return nums;
}

function detectThreadLifecycle(
  event: NormalizedEvent,
): { state: ThreadLifecycleState; lifecycleOnly: boolean } | null {
  const typeLower = typeof event.type === 'string' ? event.type.trim().toLowerCase() : '';
  const payload = event.payload ?? {};
  const payloadState = typeof payload.state === 'string' ? payload.state.trim().toLowerCase() : '';
  const isMerged = typeLower.endsWith('.merged') || payload.merged === true;
  const isClosed = typeLower.endsWith('.closed') || payloadState === 'closed';
  const lifecycleOnly = payload.lifecycleOnly === true;
  if (!isMerged && !isClosed && !lifecycleOnly) {
    return null;
  }
  const state: ThreadLifecycleState = isMerged ? 'merged' : isClosed ? 'closed' : 'ended';
  return { state, lifecycleOnly };
}

function readAgentParentId(agent: AgentLookupLike | undefined): string | null {
  const header = agent?.session?.header;
  if (!header) return null;
  if (typeof header.parentSessionId === 'string' && header.parentSessionId.trim()) {
    return header.parentSessionId.trim();
  }
  if (typeof header.parentSession === 'string' && header.parentSession.trim()) {
    return header.parentSession.trim();
  }
  return null;
}

export class HubRuntime implements HubService {
  readonly db: WatcherDb;
  readonly guard: DoorGuard;
  readonly vault: VaultRuntime;
  private readonly ctx?: HubContextLike;
  private readonly wardrobeOverride: PersonaWardrobe | null;
  private readonly getWardrobeFn?: () => PersonaWardrobe | null;
  private readonly sessionBridge: SessionBridge | null;
  private readonly defaultTtlHours: number;
  private readonly maxAutoSessionsPerHour: number;
  private readonly connectors = new Map<string, ConnectorDescriptor>();
  private readonly unclaimedHandlers = new Set<UnclaimedEventHandler>();
  private readonly threadLifecycleHandlers = new Set<ThreadLifecycleHandler>();
  private ownerWechatHooks?: OwnerWechatHooks;
  private readonly adminWechatHandlers = new Set<AdminWechatHandler>();
  private readonly adminMediaPendingListeners = new Set<(id: string, pending: boolean) => void>();
  private readonly sources = new Map<string, WatchSource>();
  private readonly resolvers = new Map<string, EntityResolver>();
  private readonly sinks = new Map<string, ActionSink>();
  private readonly rules = new Map<string, RoutingRule>();
  private readonly sessionPrincipals = new Map<string, SessionPrincipal>();
  private readonly revokedSessions = new Set<string>();
  private pendingRevokedSessionPersist = false;
  private readonly taintedSessions = new Set<string>();
  private readonly sessionTurnOverrides = new Map<string, { tier: SessionVaultTier; expiresAt?: number }>();
  private readonly turnPrivateRead = new Set<string>();
  private readonly targetDirectories = new Map<string, TargetDirectoryProvider>();
  private readonly sessionDeliveryLocks = new Map<string, Promise<unknown>>();
  private readonly downgradedSessions = new Set<string>();
  private readonly restrictedSessionCaps = new Map<string, { maxTier: 0 | 1; boundRepo: string | null }>();
  private inFlightAutoSessions = 0;
  private targetDirectorySeq = 0;
  private wechatTransport: WechatTransport | null = null;
  private memoEngineRef: HubMemoEngineLike | null = null;
  private readonly ownerAlertHandlers = new Set<OwnerAlertHandler>();
  private githubAdminRef: GitHubAdminAdapter | null = null;
  private transportMode: WechatTransportStatus['mode'] = 'unavailable';

  constructor(ctx: HubContextLike | undefined, deps: HubServiceDeps) {
    this.ctx = ctx;
    this.db = deps.db;
    this.guard = deps.guard;
    this.wardrobeOverride = deps.wardrobe ?? null;
    this.getWardrobeFn = deps.getWardrobe;
    this.sessionBridge = deps.sessionBridge ?? null;
    this.defaultTtlHours = deps.defaultTtlHours ?? 72;
    this.maxAutoSessionsPerHour = deps.maxAutoSessionsPerHour ?? 12;
    this.vault = createVaultService({
      resolveSessionPrincipal: (exec) => this.resolveSessionPrincipal(exec),
      markSessionTainted: (sessionId, reason) => this.markSessionTainted(sessionId, reason),
      isSessionTainted: (sessionId) => this.isSessionTainted(sessionId),
      markTurnPrivateRead: (sessionId) => this.markTurnPrivateRead(sessionId),
      bindCleanup: (cleanup) => this.bindCleanup(cleanup),
    });
    this.guard.setSessionTaintChecker?.((sessionId) => this.isSessionTainted(sessionId));
    this.guard.setSessionTargetCircleResolver?.(
      (sessionId) => this.getSessionPrincipal(sessionId)?.targetCircle ?? null,
    );
    this.recoverOrphanedSinks();
    this.loadRevokedSessions();
    this.rehydrateRestrictedWorkstreamPrincipals();
  }

  get wardrobe(): PersonaWardrobe | null {
    return this.getWardrobe();
  }

  getWardrobe(): PersonaWardrobe | null {
    if (this.getWardrobeFn) {
      const fromFn = this.getWardrobeFn();
      if (fromFn) return fromFn;
    }
    if (typeof this.ctx?.get === 'function') {
      const fromCtx = this.ctx.get('personaWardrobe') as PersonaWardrobe | undefined;
      if (fromCtx) return fromCtx;
    } else if (this.ctx?.personaWardrobe) {
      return this.ctx.personaWardrobe;
    }
    return this.wardrobeOverride;
  }

  get configRevision(): number {
    return Number(this.db.getMeta('config_revision', '1') ?? '1') || 1;
  }

  get memoEngine(): HubMemoEngineLike | undefined {
    return this.memoEngineRef ?? undefined;
  }

  getMemoEngine(): HubMemoEngineLike | null {
    return this.memoEngineRef;
  }

  private bindCleanup(cleanup: () => void): () => void {
    let done = false;
    const dispose = (): void => {
      if (done) return;
      done = true;
      cleanup();
    };
    this.ctx?.effect?.(() => dispose);
    return dispose;
  }

  registerConnector(desc: ConnectorDescriptor): () => void {
    this.connectors.set(desc.id, desc);
    return this.bindCleanup(() => {
      if (this.connectors.get(desc.id) === desc) this.connectors.delete(desc.id);
    });
  }

  listConnectors(): ConnectorSummary[] {
    return [...this.connectors.values()].map((c) => ({
      id: c.id,
      label: c.label,
      kind: c.kind,
      panelId: c.panelId,
      panelLabel: c.panelLabel,
      health: c.health?.(),
    }));
  }

  registerSubscription(input: RegisterSubscriptionInput): ThreadSubscription {
    const now = nowIso();
    const id = randomUUID();
    const owner = input.owner?.trim() || 'manual';
    const status = input.status?.trim() || 'active';
    const metadataJson = JSON.stringify(input.metadata ?? {});
    this.db.db
      .prepare(
        `INSERT INTO thread_subscriptions (
           id, source, thread_key, workstream_id, session_id, persona_id,
           owner, status, metadata_json, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(source, thread_key) DO UPDATE SET
           workstream_id = excluded.workstream_id,
           session_id = excluded.session_id,
           persona_id = excluded.persona_id,
           owner = excluded.owner,
           status = excluded.status,
           metadata_json = excluded.metadata_json,
           updated_at = excluded.updated_at`,
      )
      .run(
        id,
        input.source,
        input.threadKey,
        input.workstreamId ?? null,
        input.sessionId,
        input.personaId ?? null,
        owner,
        status,
        metadataJson,
        now,
        now,
      );
    const row = this.db.db
      .prepare('SELECT * FROM thread_subscriptions WHERE source = ? AND thread_key = ?')
      .get(input.source, input.threadKey) as SqlRow;
    return this.mapSubscription(row);
  }

  resolveSubscription(source: string, threadKey: string): ThreadSubscription | null {
    const row = this.db.db
      .prepare("SELECT * FROM thread_subscriptions WHERE source = ? AND thread_key = ? AND status = 'active'")
      .get(source, threadKey) as SqlRow | undefined;
    return row ? this.mapSubscription(row) : null;
  }

  removeSubscription(source: string, threadKey: string): boolean {
    const res = this.db.db
      .prepare('DELETE FROM thread_subscriptions WHERE source = ? AND thread_key = ?')
      .run(source, threadKey);
    return Number(res.changes ?? 0) > 0;
  }

  listSubscriptions(filter?: { source?: string; status?: string }): ThreadSubscription[] {
    const clauses: string[] = [];
    const params: string[] = [];
    if (filter?.source) {
      clauses.push('source = ?');
      params.push(filter.source);
    }
    if (filter?.status) {
      clauses.push('status = ?');
      params.push(filter.status);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db.db
      .prepare(`SELECT * FROM thread_subscriptions ${where} ORDER BY updated_at DESC`)
      .all(...params) as SqlRow[];
    return rows.map((r) => this.mapSubscription(r));
  }

  onUnclaimedEvent(handler: UnclaimedEventHandler): () => void {
    this.unclaimedHandlers.add(handler);
    return this.bindCleanup(() => {
      this.unclaimedHandlers.delete(handler);
    });
  }

  onThreadLifecycle(handler: ThreadLifecycleHandler): () => void {
    this.threadLifecycleHandlers.add(handler);
    return this.bindCleanup(() => {
      this.threadLifecycleHandlers.delete(handler);
    });
  }

  registerVaultProvider(provider: VaultProvider): () => void {
    return this.vault.registerProvider(provider);
  }

  registerSessionPrincipal(principal: SessionPrincipal): () => void {
    this.flushPendingRevokedSessions();
    const sessionId = typeof principal?.sessionId === 'string' ? principal.sessionId.trim() : '';
    if (!sessionId) {
      throw new TypeError('SessionPrincipal must specify a non-empty sessionId');
    }
    if (this.isSessionOrAncestorRevoked(sessionId)) {
      return () => {};
    }
    const cap = this.restrictedSessionCaps.get(sessionId);
    const clampedTier: SessionVaultTier =
      cap && principal.tier > cap.maxTier ? cap.maxTier : principal.tier;
    const clampedTrustLevel =
      cap && principal.tier > cap.maxTier ? 'untrusted' : principal.trustLevel;
    const normalized: SessionPrincipal = {
      ...principal,
      sessionId,
      tier: clampedTier,
      trustLevel: clampedTrustLevel,
      boundRepo: principal.boundRepo ?? cap?.boundRepo ?? principal.boundRepo,
    };
    this.sessionPrincipals.set(sessionId, normalized);
    return this.bindCleanup(() => {
      if (this.sessionPrincipals.get(sessionId) === normalized) {
        this.sessionPrincipals.delete(sessionId);
      }
    });
  }

  revokeSessionPrincipal(sessionId: string): void {
    const key = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (!key) {
      this.flushPendingRevokedSessions();
      return;
    }
    this.revokedSessions.add(key);
    this.sessionPrincipals.delete(key);
    this.sessionTurnOverrides.delete(key);
    this.turnPrivateRead.delete(key);
    this.persistRevokedSessions();
  }

  isSessionRevoked(sessionId: string): boolean {
    this.flushPendingRevokedSessions();
    const key = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (!key) return false;
    return this.revokedSessions.has(key);
  }

  getSessionPrincipal(sessionId: string): SessionPrincipal | null {
    this.flushPendingRevokedSessions();
    const key = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (!key) return null;
    if (this.revokedSessions.has(key)) return null;
    return this.sessionPrincipals.get(key) ?? null;
  }

  setSessionTurnOverride(sessionId: string, tier: SessionVaultTier, ttlMs?: number): void {
    this.flushPendingRevokedSessions();
    const key = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (!key) return;
    if (this.isSessionOrAncestorRevoked(key)) return;
    if (ttlMs !== undefined) {
      if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
        this.sessionTurnOverrides.delete(key);
        return;
      }
      this.sessionTurnOverrides.set(key, { tier, expiresAt: Date.now() + ttlMs });
      return;
    }
    this.sessionTurnOverrides.set(key, { tier });
  }

  clearSessionTurnOverride(sessionId: string): void {
    this.flushPendingRevokedSessions();
    const key = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (!key) return;
    this.sessionTurnOverrides.delete(key);
  }

  private getActiveTurnOverride(sessionId: string): SessionVaultTier | null {
    const entry = this.sessionTurnOverrides.get(sessionId);
    if (!entry) return null;
    if (entry.expiresAt !== undefined && Date.now() >= entry.expiresAt) {
      this.sessionTurnOverrides.delete(sessionId);
      return null;
    }
    return entry.tier;
  }

  markSessionTainted(sessionId: string, _reason?: string): void {
    this.flushPendingRevokedSessions();
    const key = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (!key) return;
    this.taintedSessions.add(key);
  }

  isSessionTainted(sessionId: string): boolean {
    const key = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (!key) return false;
    return this.taintedSessions.has(key);
  }

  markTurnPrivateRead(sessionId: string): void {
    this.flushPendingRevokedSessions();
    const key = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (!key || this.isSessionOrAncestorRevoked(key)) return;
    this.turnPrivateRead.add(key);
  }

  private isSessionOrAncestorRevoked(sessionId: string): boolean {
    const key = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (!key) return false;
    if (this.revokedSessions.has(key)) return true;
    const agentsSvc = this.getAgentsService();
    const selfAgent = agentsSvc?.get?.(key) as AgentLookupLike | undefined;
    if (!selfAgent) return false;
    const visited = new Set<string>([key]);
    const selfRoot =
      typeof selfAgent.session?.header?.rootSessionId === 'string'
        ? selfAgent.session.header.rootSessionId.trim()
        : '';
    if (selfRoot && this.revokedSessions.has(selfRoot)) {
      return true;
    }
    let cursor = readAgentParentId(selfAgent);
    for (let hop = 0; cursor && hop < 12; hop += 1) {
      if (this.revokedSessions.has(cursor)) {
        return true;
      }
      if (visited.has(cursor)) {
        break;
      }
      visited.add(cursor);
      const parentAgent = agentsSvc?.get?.(cursor) as AgentLookupLike | undefined;
      if (!parentAgent) {
        break;
      }
      const parentRoot =
        typeof parentAgent.session?.header?.rootSessionId === 'string'
          ? parentAgent.session.header.rootSessionId.trim()
          : '';
      if (parentRoot && this.revokedSessions.has(parentRoot)) {
        return true;
      }
      cursor = readAgentParentId(parentAgent);
    }
    return false;
  }

  clearTurnPrivateRead(sessionId: string): void {
    const key = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (!key) return;
    this.turnPrivateRead.delete(key);
  }

  isTurnPrivateRead(sessionId: string): boolean {
    const key = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (!key) return false;
    return this.turnPrivateRead.has(key);
  }

  private getAgentsService(): HubContextLike['agents'] | undefined {
    if (typeof this.ctx?.get === 'function') {
      try {
        return this.ctx.get('agents') as HubContextLike['agents'] | undefined;
      } catch {
        return undefined;
      }
    }
    try {
      return this.ctx?.agents;
    } catch {
      return undefined;
    }
  }

  resolveSessionPrincipal(exec?: ToolExecutionContext): ResolvedSessionPrincipal {
    this.flushPendingRevokedSessions();
    const rawSessionId = typeof exec?.agent?.id === 'string' ? exec.agent.id.trim() : '';
    if (!rawSessionId) {
      return {
        sessionId: null,
        rootSessionId: null,
        role: 'unknown',
        tier: 0,
        trustLevel: 'untrusted',
        delegationDepth: 0,
        isSubagent: false,
        tainted: false,
        turnPrivateRead: false,
        allowedCircles: [],
      };
    }

    const header = exec?.agent?.session?.header;
    const rawHeaderDepth = header?.delegationDepth;
    if (
      rawHeaderDepth !== undefined &&
      (typeof rawHeaderDepth !== 'number' || !Number.isInteger(rawHeaderDepth) || rawHeaderDepth < 0)
    ) {
      return {
        sessionId: rawSessionId,
        rootSessionId: null,
        role: 'unknown',
        tier: 0,
        trustLevel: 'untrusted',
        delegationDepth: 0,
        isSubagent: header?.origin === 'subagent',
        tainted: this.isSessionTainted(rawSessionId),
        turnPrivateRead: this.isTurnPrivateRead(rawSessionId),
        allowedCircles: [],
      };
    }
    const rawDepth = rawHeaderDepth ?? 0;
    const isSubagent = rawDepth > 0 || header?.origin === 'subagent';
    const delegationDepth = isSubagent ? Math.max(1, rawDepth) : 0;

    if (isSubagent) {
      const ancestorChain: string[] = [];
      const visited = new Set<string>([rawSessionId]);
      const pushCandidate = (candidate: string | null | undefined): void => {
        const trimmed = typeof candidate === 'string' ? candidate.trim() : '';
        if (trimmed && !visited.has(trimmed)) {
          visited.add(trimmed);
          ancestorChain.push(trimmed);
        }
      };

      let ancestryBroken = false;
      const directParent =
        (typeof header?.parentSessionId === 'string' && header.parentSessionId.trim()) ||
        (typeof header?.parentSession === 'string' && header.parentSession.trim()) ||
        null;
      const explicitRoot =
        typeof header?.rootSessionId === 'string' && header.rootSessionId.trim()
          ? header.rootSessionId.trim()
          : null;

      if (directParent) {
        if (directParent === rawSessionId) {
          ancestryBroken = true;
        } else {
          pushCandidate(directParent);
          const agentsSvc = this.getAgentsService();
          let cursor: string | null = directParent;
          for (let hop = 0; cursor && hop < 12; hop += 1) {
            const parentAgent = agentsSvc?.get?.(cursor) as AgentLookupLike | undefined;
            if (!parentAgent) {
              if (explicitRoot && explicitRoot !== cursor) {
                ancestryBroken = true;
              } else if (!this.sessionPrincipals.has(cursor)) {
                ancestryBroken = true;
              }
              cursor = null;
              break;
            }
            const nextParent = readAgentParentId(parentAgent);
            if (!nextParent) {
              if (explicitRoot && explicitRoot !== cursor) {
                ancestryBroken = true;
              }
              cursor = null;
              break;
            }
            if (visited.has(nextParent)) {
              ancestryBroken = true;
              cursor = null;
              break;
            }
            pushCandidate(nextParent);
            cursor = nextParent;
          }
          if (cursor) {
            ancestryBroken = true;
          }
        }
      } else if (explicitRoot) {
        if (explicitRoot === rawSessionId || delegationDepth > 1) {
          ancestryBroken = true;
        } else {
          pushCandidate(explicitRoot);
        }
      } else {
        ancestryBroken = true;
      }

      if (delegationDepth > 1 && ancestorChain.length < delegationDepth) {
        ancestryBroken = true;
      }

      const matchedAncestors: SessionPrincipal[] = [];
      let ancestorRevoked = this.revokedSessions.has(rawSessionId);
      for (const candidateId of ancestorChain) {
        if (this.revokedSessions.has(candidateId)) {
          ancestorRevoked = true;
          break;
        }
        const principal = this.sessionPrincipals.get(candidateId);
        if (principal) {
          matchedAncestors.push(principal);
        }
      }

      if (ancestryBroken || ancestorRevoked || matchedAncestors.length === 0) {
        const fallbackRoot = explicitRoot ?? ancestorChain[ancestorChain.length - 1] ?? null;
        return {
          sessionId: rawSessionId,
          rootSessionId: fallbackRoot,
          role: 'unknown',
          tier: 0,
          trustLevel: 'untrusted',
          delegationDepth,
          isSubagent: true,
          tainted:
            this.isSessionTainted(rawSessionId) ||
            (fallbackRoot ? this.isSessionTainted(fallbackRoot) : false),
          turnPrivateRead:
            this.isTurnPrivateRead(rawSessionId) ||
            (fallbackRoot ? this.isTurnPrivateRead(fallbackRoot) : false),
          allowedCircles: [],
        };
      }

      const rootPrincipal = matchedAncestors[matchedAncestors.length - 1]!;
      const rootSessionId = rootPrincipal.sessionId;
      const rootOverride = this.getActiveTurnOverride(rootSessionId);
      let effectiveTier: SessionVaultTier = rootOverride ?? rootPrincipal.tier;

      for (const ancestor of matchedAncestors) {
        if (ancestor.sessionId === rootSessionId) continue;
        const ancOverride = this.getActiveTurnOverride(ancestor.sessionId);
        const ancTier = ancOverride ?? ancestor.tier;
        if (ancTier < effectiveTier) {
          effectiveTier = ancTier;
        }
      }

      const selfPrincipal = this.sessionPrincipals.get(rawSessionId);
      if (selfPrincipal && selfPrincipal.tier < effectiveTier) {
        effectiveTier = selfPrincipal.tier;
      }
      let inheritedBoundRepo: string | null | undefined = rootPrincipal.boundRepo;
      for (const candidateId of [...ancestorChain, rawSessionId]) {
        const cap = this.restrictedSessionCaps.get(candidateId);
        if (cap) {
          if (cap.maxTier < effectiveTier) {
            effectiveTier = cap.maxTier;
          }
          if (!inheritedBoundRepo && cap.boundRepo) {
            inheritedBoundRepo = cap.boundRepo;
          }
        }
      }

      return {
        sessionId: rawSessionId,
        rootSessionId,
        role: rootPrincipal.role,
        tier: effectiveTier,
        trustLevel: rootPrincipal.trustLevel,
        delegationDepth,
        isSubagent: true,
        tainted: this.isSessionTainted(rootSessionId) || this.isSessionTainted(rawSessionId),
        turnPrivateRead:
          this.isTurnPrivateRead(rootSessionId) || this.isTurnPrivateRead(rawSessionId),
        allowedCircles: resolveAllowedVaultCircles(effectiveTier),
        boundSource: rootPrincipal.boundSource,
        boundThreadKey: rootPrincipal.boundThreadKey,
        boundDecisionId: rootPrincipal.boundDecisionId,
        boundRepo: inheritedBoundRepo ?? null,
        boundRoomKey: rootPrincipal.boundRoomKey,
        targetCircle: rootPrincipal.targetCircle,
      };
    }

    if (this.revokedSessions.has(rawSessionId)) {
      return {
        sessionId: rawSessionId,
        rootSessionId: rawSessionId,
        role: 'unknown',
        tier: 0,
        trustLevel: 'untrusted',
        delegationDepth: 0,
        isSubagent: false,
        tainted: this.isSessionTainted(rawSessionId),
        turnPrivateRead: false,
        allowedCircles: [],
        boundRoomKey: undefined,
      };
    }

    const registered = this.sessionPrincipals.get(rawSessionId);
    const overrideTier = this.getActiveTurnOverride(rawSessionId);
    const selfCap = this.restrictedSessionCaps.get(rawSessionId);
    if (registered) {
      let effectiveTier: SessionVaultTier = overrideTier ?? registered.tier;
      if (selfCap && selfCap.maxTier < effectiveTier) {
        effectiveTier = selfCap.maxTier;
      }
      return {
        sessionId: rawSessionId,
        rootSessionId: rawSessionId,
        role: registered.role,
        tier: effectiveTier,
        trustLevel: registered.trustLevel,
        delegationDepth: 0,
        isSubagent: false,
        tainted: this.isSessionTainted(rawSessionId),
        turnPrivateRead: this.isTurnPrivateRead(rawSessionId),
        allowedCircles: resolveAllowedVaultCircles(effectiveTier),
        boundSource: registered.boundSource,
        boundThreadKey: registered.boundThreadKey,
        boundDecisionId: registered.boundDecisionId,
        boundRepo: registered.boundRepo ?? selfCap?.boundRepo ?? null,
        boundRoomKey: registered.boundRoomKey,
        targetCircle: registered.targetCircle,
      };
    }

    if (selfCap) {
      const effectiveTier: SessionVaultTier =
        overrideTier !== null && overrideTier < selfCap.maxTier ? overrideTier : selfCap.maxTier;
      return {
        sessionId: rawSessionId,
        rootSessionId: rawSessionId,
        role: selfCap.maxTier === 0 ? 'external_chat' : 'worker',
        tier: effectiveTier,
        trustLevel: 'untrusted',
        delegationDepth: 0,
        isSubagent: false,
        tainted: this.isSessionTainted(rawSessionId),
        turnPrivateRead: this.isTurnPrivateRead(rawSessionId),
        allowedCircles: resolveAllowedVaultCircles(effectiveTier),
        boundRepo: selfCap.boundRepo,
        boundRoomKey: null,
      };
    }

    const interactiveTier: SessionVaultTier = overrideTier ?? 3;
    return {
      sessionId: rawSessionId,
      rootSessionId: rawSessionId,
      role: 'interactive',
      tier: interactiveTier,
      trustLevel: 'owner',
      delegationDepth: 0,
      isSubagent: false,
      tainted: this.isSessionTainted(rawSessionId),
      turnPrivateRead: this.isTurnPrivateRead(rawSessionId),
      allowedCircles: resolveAllowedVaultCircles(interactiveTier),
    };
  }

  registerTargetDirectory(provider: TargetDirectoryProvider): () => void {
    if (!provider || typeof provider !== 'object') {
      throw new TypeError('TargetDirectoryProvider must be an object with resolveTarget and listTargets');
    }
    if (typeof provider.resolveTarget !== 'function' || typeof provider.listTargets !== 'function') {
      throw new TypeError('TargetDirectoryProvider must provide resolveTarget(query) and listTargets(opts?)');
    }
    const key =
      (typeof provider.id === 'string' && provider.id.trim()) ||
      (typeof provider.source === 'string' && provider.source.trim()) ||
      `target-dir-${++this.targetDirectorySeq}`;
    this.targetDirectories.set(key, provider);
    return this.bindCleanup(() => {
      if (this.targetDirectories.get(key) === provider) {
        this.targetDirectories.delete(key);
      }
    });
  }

  private selectTargetDirectories(source?: string): TargetDirectoryProvider[] {
    const requested = typeof source === 'string' ? source.trim() : '';
    const all = [...this.targetDirectories.entries()];
    if (!requested) return all.map(([, provider]) => provider);
    return all
      .filter(
        ([key, provider]) =>
          provider.source === requested ||
          provider.id === requested ||
          key === requested ||
          (!provider.source && !provider.id),
      )
      .map(([, provider]) => provider);
  }

  async resolveTarget(query: TargetDirectoryQuery): Promise<TargetDirectoryResolution> {
    const providers = this.selectTargetDirectories(query?.source);
    const ambiguousCandidates: TargetDirectoryEntry[] = [];
    for (const provider of providers) {
      try {
        const res = await provider.resolveTarget(query);
        if (!res) continue;
        if (res.status === 'matched' && res.target) {
          return res;
        }
        if (res.status === 'ambiguous' && Array.isArray(res.candidates)) {
          ambiguousCandidates.push(...res.candidates);
        }
      } catch {
        void 0;
      }
    }
    if (ambiguousCandidates.length > 0) {
      return {
        status: 'ambiguous',
        candidates: ambiguousCandidates,
        detail: 'multiple_targets_matched',
      };
    }
    return { status: 'not_found' };
  }

  async listTargets(opts?: TargetDirectoryListOptions): Promise<TargetDirectoryEntry[]> {
    const providers = this.selectTargetDirectories(opts?.source);
    const seen = new Set<string>();
    const results: TargetDirectoryEntry[] = [];
    for (const provider of providers) {
      try {
        const items = await provider.listTargets(opts);
        if (!Array.isArray(items)) continue;
        for (const item of items) {
          if (!item || typeof item !== 'object') continue;
          const dedupeKey = `${item.source}:${item.roomKey || item.targetId}`;
          if (seen.has(dedupeKey)) continue;
          seen.add(dedupeKey);
          results.push(item);
        }
      } catch {
        void 0;
      }
    }
    const limit =
      typeof opts?.limit === 'number' && Number.isFinite(opts.limit) && opts.limit > 0
        ? Math.floor(opts.limit)
        : undefined;
    return limit !== undefined ? results.slice(0, limit) : results;
  }

  private async dispatchThreadLifecycle(lifecycle: ThreadLifecycleEvent): Promise<void> {
    for (const handler of [...this.threadLifecycleHandlers]) {
      try {
        await handler(lifecycle);
      } catch {
        void 0;
      }
    }
  }

  getThreadTerminalState(source: string, threadKey: string): ThreadLifecycleState | null {
    const watchSource = this.sources.get(source);
    if (!watchSource || typeof watchSource.getThreadTerminalState !== 'function') {
      return null;
    }
    try {
      const state = watchSource.getThreadTerminalState(threadKey);
      if (state === 'closed' || state === 'merged' || state === 'ended') {
        return state;
      }
      return null;
    } catch {
      return null;
    }
  }

  private reconcileTerminalSubscriptions(source: WatchSource): void {
    if (typeof source.getThreadTerminalState !== 'function') return;
    let activeSubs: ThreadSubscription[];
    try {
      activeSubs = this.listSubscriptions({ source: source.id, status: 'active' });
    } catch {
      return;
    }
    for (const sub of activeSubs) {
      let terminalState: ThreadLifecycleState | null = null;
      try {
        const state = source.getThreadTerminalState(sub.threadKey);
        if (state === 'closed' || state === 'merged' || state === 'ended') {
          terminalState = state;
        }
      } catch {
        continue;
      }
      if (!terminalState) continue;
      const occurredAt = nowIso();
      const eventId = `reconcile:${sub.source}:${sub.threadKey}:${terminalState}`;
      const syntheticEvent: NormalizedEvent = {
        id: eventId,
        source: sub.source,
        type: `${sub.source}.thread.${terminalState}`,
        dedupeKey: eventId,
        threadKey: sub.threadKey,
        entityKey: sub.threadKey,
        actor: { id: 'system', displayName: 'system', isBot: true },
        trustLevel: 'system',
        occurredAt,
        summary: `Thread reconciled as ${terminalState}: ${sub.threadKey}`,
        payload: {
          state: terminalState === 'merged' ? 'closed' : terminalState,
          merged: terminalState === 'merged',
          lifecycleOnly: true,
          reconciled: true,
        },
      };
      const lifecycle: ThreadLifecycleEvent = {
        source: sub.source,
        threadKey: sub.threadKey,
        entityKey: sub.threadKey,
        state: terminalState,
        lifecycleOnly: true,
        inboxId: eventId,
        event: syntheticEvent,
        subscription: sub,
        occurredAt,
      };
      const dispatchPromise = this.dispatchThreadLifecycle(lifecycle);
      this.removeSubscription(sub.source, sub.threadKey);
      void dispatchPromise.catch(() => {});
    }
  }

  registerSource(source: WatchSource): () => void {
    this.sources.set(source.id, source);
    if (typeof source.getThreadTerminalState === 'function') {
      this.reconcileTerminalSubscriptions(source);
    }
    return this.bindCleanup(() => {
      if (this.sources.get(source.id) === source) this.sources.delete(source.id);
      void source.dispose?.();
    });
  }

  registerResolver(resolver: EntityResolver): () => void {
    this.resolvers.set(resolver.id, resolver);
    return this.bindCleanup(() => {
      if (this.resolvers.get(resolver.id) === resolver) this.resolvers.delete(resolver.id);
    });
  }

  registerSink(sink: ActionSink): () => void {
    this.sinks.set(sink.id, sink);
    return this.bindCleanup(() => {
      if (this.sinks.get(sink.id) === sink) this.sinks.delete(sink.id);
    });
  }

  registerRule(rule: RoutingRule): () => void {
    this.rules.set(rule.id, rule);
    return this.bindCleanup(() => {
      if (this.rules.get(rule.id) === rule) this.rules.delete(rule.id);
    });
  }

  registerWechatTransport(transport: WechatTransport): () => void {
    this.wechatTransport = transport;
    this.transportMode = 'cordis';
    void transport.status().then((st) => {
      if (this.wechatTransport === transport) this.transportMode = st.mode;
    }).catch(() => {});
    return this.bindCleanup(() => {
      if (this.wechatTransport === transport) {
        this.wechatTransport = null;
        this.transportMode = 'unavailable';
      }
    });
  }

  getWechatTransport(): WechatTransport | null {
    return this.wechatTransport;
  }

  registerOwnerWechatHooks(hooks: OwnerWechatHooks): () => void {
    this.ownerWechatHooks = hooks;
    return this.bindCleanup(() => {
      if (this.ownerWechatHooks === hooks) this.ownerWechatHooks = undefined;
    });
  }

  async dispatchOwnerMemoNudge(...args: Parameters<OwnerWechatHooks['memo']>) {
    return this.ownerWechatHooks?.memo(...args) ?? null;
  }

  async injectOwnerReceipt(...args: Parameters<OwnerWechatHooks['receipt']>) {
    return this.ownerWechatHooks?.receipt(...args) ?? false;
  }

  captureOwnerReceiptContext(
    idempotencyKey?: string,
    hints?: Pick<
      OwnerReceiptContext,
      | 'expectedOwnerId'
      | 'expectedOwnerRevision'
      | 'expectedSessionId'
      | 'requireExistingSession'
      | 'originalLines'
    >,
  ): OwnerReceiptContext | null {
    return this.ownerWechatHooks?.captureReceiptContext?.(idempotencyKey, hints) ?? null;
  }

  releaseOwnerReceiptCapture(captureToken: string): void {
    this.ownerWechatHooks?.releaseReceiptCapture?.(captureToken);
  }

  registerAdminWechatHandler(handler: AdminWechatHandler): () => void {
    this.adminWechatHandlers.add(handler);
    return this.bindCleanup(() => {
      this.adminWechatHandlers.delete(handler);
    });
  }

  async dispatchAdminWechatMessage(message: AdminWechatMessage): Promise<AdminWechatHandleResult> {
    for (const handler of [...this.adminWechatHandlers]) {
      try {
        const res = await handler(message);
        if (res?.handled === true) {
          return res;
        }
      } catch {}
    }
    return { handled: false };
  }

  onAdminMediaPending(listener: (id: string, pending: boolean) => void): () => void {
    this.adminMediaPendingListeners.add(listener);
    return this.bindCleanup(() => {
      this.adminMediaPendingListeners.delete(listener);
    });
  }

  notifyAdminMediaPending(id: string, pending: boolean): void {
    const key = typeof id === 'string' ? id.trim() : '';
    if (!key) return;
    for (const listener of [...this.adminMediaPendingListeners]) {
      try {
        listener(key, Boolean(pending));
      } catch {}
    }
  }

  registerMemoEngine(engine: HubMemoEngineLike): () => void {
    this.memoEngineRef = engine;
    return this.bindCleanup(() => {
      if (this.memoEngineRef === engine) this.memoEngineRef = null;
    });
  }

  async reportMemoDeliveryOutcome(input: MemoDeliveryOutcomeInput): Promise<void> {
    if (!this.memoEngineRef?.handleDeliveryOutcome) {
      throw new Error('memo_engine_unavailable');
    }
    await this.memoEngineRef.handleDeliveryOutcome(input);
  }

  checkMemoDeliveryEligibility(
    memoId: string,
    planId?: string | null,
    planRevision?: number | null,
  ): MemoEligibilityResult {
    if (this.memoEngineRef?.checkDeliveryEligibility) {
      return this.memoEngineRef.checkDeliveryEligibility(memoId, planId, planRevision);
    }
    const trimmedMemoId = typeof memoId === 'string' ? memoId.trim() : '';
    if (!trimmedMemoId) {
      return {
        eligible: false,
        reasonCode: 'memo_not_found',
        detail: 'memo id is required',
        memoStatus: null,
      };
    }
    try {
      const memoRow = this.db.db
        .prepare(
          'SELECT kind, status, plan_id, plan_revision, window_end, expires_at, delivery_status FROM memos WHERE id = ?',
        )
        .get(trimmedMemoId) as
        | {
            kind: string;
            status: MemoStatus;
            plan_id: string | null;
            plan_revision: number | null;
            window_end: string | null;
            expires_at: string | null;
            delivery_status: string | null;
          }
        | undefined;
      if (!memoRow) {
        return {
          eligible: false,
          reasonCode: 'memo_not_found',
          detail: 'memo not found',
          memoStatus: null,
        };
      }
      if (memoRow.status !== 'active') {
        return {
          eligible: false,
          reasonCode: `memo_${memoRow.status}`,
          detail: `memo status is ${memoRow.status}`,
          memoStatus: memoRow.status,
        };
      }
      if (
        memoRow.delivery_status === 'sent' ||
        memoRow.delivery_status === 'ignored' ||
        memoRow.delivery_status === 'skipped' ||
        memoRow.delivery_status === 'uncertain' ||
        memoRow.delivery_status === 'cancelled'
      ) {
        return {
          eligible: false,
          reasonCode: 'memo_already_settled',
          detail: `delivery status is ${memoRow.delivery_status}`,
          memoStatus: memoRow.status,
        };
      }
      const nowDate = new Date();
      const nowMs = nowDate.getTime();
      const nowIsoStr = nowDate.toISOString();
      const expiryIso =
        (typeof memoRow.expires_at === 'string' && memoRow.expires_at.trim()
          ? memoRow.expires_at.trim()
          : null) ??
        (memoRow.kind === 'time_nudge' &&
        typeof memoRow.window_end === 'string' &&
        memoRow.window_end.trim()
          ? memoRow.window_end.trim()
          : null);
      if (expiryIso) {
        const expiresMs = Date.parse(expiryIso);
        if (Number.isFinite(expiresMs) && expiresMs <= nowMs) {
          return {
            eligible: false,
            reasonCode: 'memo_expired',
            detail: 'memo expired before delivery',
            memoStatus: memoRow.status,
          };
        }
      }
      const memoPlanId =
        typeof memoRow.plan_id === 'string' && memoRow.plan_id.trim()
          ? memoRow.plan_id.trim()
          : null;
      const requestedPlanId =
        typeof planId === 'string' && planId.trim() ? planId.trim() : null;
      if (planId !== undefined && requestedPlanId !== memoPlanId) {
        return {
          eligible: false,
          reasonCode: 'plan_id_mismatch',
          detail: `memo belongs to plan ${memoPlanId ?? 'none'}, not ${requestedPlanId ?? 'none'}`,
          memoStatus: memoRow.status,
        };
      }
      const effectivePlanId = memoPlanId;
      if (effectivePlanId) {
        const planRow = this.db.db
          .prepare(
            'SELECT status, revision, paused_until, schedule_kind, timezone, rule_json FROM memo_plans WHERE id = ?',
          )
          .get(effectivePlanId) as
          | {
              status: MemoPlanStatus;
              revision: number;
              paused_until: string | null;
              schedule_kind: string;
              timezone: string | null;
              rule_json: string | null;
            }
          | undefined;
        if (!planRow) {
          return {
            eligible: false,
            reasonCode: 'plan_not_found',
            detail: 'memo plan not found',
            memoStatus: memoRow.status,
            planStatus: null,
          };
        }
        if (planRow.status !== 'active') {
          return {
            eligible: false,
            reasonCode: `plan_${planRow.status}`,
            detail: `plan status is ${planRow.status}`,
            memoStatus: memoRow.status,
            planStatus: planRow.status,
            currentPlanRevision: planRow.revision,
          };
        }
        if (typeof planRow.paused_until === 'string' && planRow.paused_until.trim()) {
          const pausedUntilMs = Date.parse(planRow.paused_until);
          if (Number.isFinite(pausedUntilMs) && pausedUntilMs > nowMs) {
            return {
              eligible: false,
              reasonCode: 'plan_paused',
              detail: 'plan is temporarily paused',
              memoStatus: memoRow.status,
              planStatus: planRow.status,
              currentPlanRevision: planRow.revision,
            };
          }
        }
        if (
          typeof planRevision === 'number' &&
          Number.isFinite(planRevision) &&
          planRow.revision !== planRevision
        ) {
          return {
            eligible: false,
            reasonCode: 'plan_revision_mismatch',
            detail: `expected revision ${planRevision}, current ${planRow.revision}`,
            memoStatus: memoRow.status,
            planStatus: planRow.status,
            currentPlanRevision: planRow.revision,
          };
        }
        if (
          typeof memoRow.plan_revision === 'number' &&
          Number.isFinite(memoRow.plan_revision) &&
          planRow.revision !== memoRow.plan_revision
        ) {
          return {
            eligible: false,
            reasonCode: 'plan_revision_mismatch',
            detail: `memo revision ${memoRow.plan_revision}, current ${planRow.revision}`,
            memoStatus: memoRow.status,
            planStatus: planRow.status,
            currentPlanRevision: planRow.revision,
          };
        }
        const planRule = parseJson<Record<string, unknown>>(planRow.rule_json, {});
        const allowDoneBlock =
          (planRow.schedule_kind === 'daily' || planRow.schedule_kind === 'weekly') &&
          planRule.skipIfDone !== false;
        const localToday = formatLocalDateKey(nowDate, planRow.timezone || 'Asia/Shanghai');
        const factRows = this.db.db
          .prepare(
            `SELECT fact_kind, note, expires_at FROM memo_facts
             WHERE plan_id = ? AND fact_date = ?
             ORDER BY CASE fact_kind WHEN 'skip' THEN 0 ELSE 1 END, created_at DESC`,
          )
          .all(effectivePlanId, localToday) as Array<{
          fact_kind: 'done' | 'skip';
          note: string | null;
          expires_at: string | null;
        }>;
        for (const factRow of factRows) {
          if (!isFactActive(factRow.expires_at, nowMs, nowIsoStr)) continue;
          if (factRow.fact_kind === 'skip') {
            return {
              eligible: false,
              reasonCode: 'fact_skip',
              detail: factRow.note ?? 'already skipped today',
              memoStatus: memoRow.status,
              planStatus: planRow.status,
              currentPlanRevision: planRow.revision,
            };
          }
          if (factRow.fact_kind === 'done' && allowDoneBlock) {
            return {
              eligible: false,
              reasonCode: 'fact_done',
              detail: factRow.note ?? 'already completed today',
              memoStatus: memoRow.status,
              planStatus: planRow.status,
              currentPlanRevision: planRow.revision,
            };
          }
        }
        return {
          eligible: true,
          memoStatus: memoRow.status,
          planStatus: planRow.status,
          currentPlanRevision: planRow.revision,
        };
      }
      return {
        eligible: true,
        memoStatus: memoRow.status,
        planStatus: null,
        currentPlanRevision: null,
      };
    } catch (err) {
      return {
        eligible: false,
        reasonCode: 'eligibility_check_failed',
        detail: err instanceof Error ? err.message : String(err),
        memoStatus: null,
      };
    }
  }

  registerOwnerAlertHandler(handler: OwnerAlertHandler): () => void {
    this.ownerAlertHandlers.add(handler);
    return this.bindCleanup(() => {
      this.ownerAlertHandlers.delete(handler);
    });
  }

  async emitOwnerAlert(alert: HubOwnerAlertInput): Promise<boolean> {
    for (const handler of [...this.ownerAlertHandlers]) {
      try {
        const delivered = await handler(alert);
        if (delivered === true) {
          return true;
        }
      } catch {}
    }
    return false;
  }

  registerGitHubAdmin(admin: GitHubAdminAdapter): () => void {
    this.githubAdminRef = admin;
    return this.bindCleanup(() => {
      if (this.githubAdminRef === admin) this.githubAdminRef = null;
    });
  }

  getGitHubAdmin(): GitHubAdminAdapter | null {
    return this.githubAdminRef;
  }

  recoverOrphanedSinks(): number {
    const res = this.db.db
      .prepare(`UPDATE staged_drafts SET status = 'uncertain', updated_at = ? WHERE status = 'executing'`)
      .run(nowIso());
    return Number(res.changes ?? 0);
  }

  tick = async (): Promise<{ expiredWorkstreams: number }> => {
    this.db.touchLeaseHeartbeat();
    const now = nowIso();
    const res = this.db.db
      .prepare(
        `UPDATE workstreams SET status = 'ended', end_reason = 'ttl_expired', updated_at = ?
         WHERE status IN ('active', 'awaiting_agent') AND ttl_expires_at <= ?`,
      )
      .run(now, now);
    return { expiredWorkstreams: Number(res.changes ?? 0) };
  };

  async pollSourceNow(sourceId: string): Promise<{ polled: number; events: number }> {
    const source = this.sources.get(sourceId);
    if (!source?.pollNow) return { polled: 0, events: 0 };
    return source.pollNow();
  }

  cancelWorkstream(id: string, reason = 'cancelled'): boolean {
    const res = this.db.db
      .prepare(`UPDATE workstreams SET status = 'ended', end_reason = ?, updated_at = ? WHERE id = ? AND status != 'ended'`)
      .run(reason, nowIso(), id);
    return Number(res.changes ?? 0) > 0;
  }

  async ingest(event: NormalizedEvent): Promise<IngestResult> {
    const existing = this.db.db
      .prepare('SELECT id FROM inbox_items WHERE dedupe_key = ? OR event_id = ?')
      .get(event.dedupeKey, event.id) as { id?: string } | undefined;
    if (existing?.id) return { accepted: false, deduped: true, inboxId: existing.id };

    const gate = await this.guard.beforeEnterRoom({
      hook: 'beforeEnterRoom',
      source: event.source,
      roomKey: event.threadKey,
      event,
    });
    if (!gate.allow) return { accepted: false };

    const now = nowIso();
    const inboxId = randomUUID();
    const actorLabel = event.actor.login ?? event.actor.displayName ?? event.actor.id;
    const lifecycle = detectThreadLifecycle(event);

    const emitLifecycle = async (subscription: ThreadSubscription | null): Promise<void> => {
      if (!lifecycle) return;
      await this.dispatchThreadLifecycle({
        source: event.source,
        threadKey: event.threadKey,
        entityKey: event.entityKey ?? null,
        state: lifecycle.state,
        lifecycleOnly: lifecycle.lifecycleOnly,
        inboxId,
        event,
        subscription,
        occurredAt: event.occurredAt,
      });
      this.removeSubscription(event.source, event.threadKey);
    };

    if (event.payload?.handledByWechatSession === true) {
      const handledSessionId =
        typeof event.payload.handledSessionId === 'string' && event.payload.handledSessionId.trim()
          ? event.payload.handledSessionId.trim()
          : typeof event.payload.targetSessionId === 'string' && event.payload.targetSessionId.trim()
            ? event.payload.targetSessionId.trim()
            : null;
      this.db.db
        .prepare(
          `INSERT INTO inbox_items (
             id, event_id, dedupe_key, thread_key, source, type, entity_key,
             workstream_id, session_id, actor, actor_is_bot, trust_level, summary,
             payload_json, tier, pre_gate_tags, status, raw_url, occurred_at, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, 'inbox-only', '[]', 'resolved', ?, ?, ?, ?)`,
        )
        .run(
          inboxId,
          event.id,
          event.dedupeKey,
          event.threadKey,
          event.source,
          event.type,
          event.entityKey ?? null,
          handledSessionId,
          actorLabel,
          event.actor.isBot ? 1 : 0,
          event.trustLevel,
          event.summary,
          JSON.stringify(event.payload ?? {}),
          event.rawRef?.url ?? null,
          event.occurredAt,
          now,
          now,
        );
      await emitLifecycle(null);
      return { accepted: true, inboxId, routedVia: 'inbox' };
    }

    if (lifecycle?.lifecycleOnly === true) {
      const existingSub = this.resolveSubscription(event.source, event.threadKey);
      this.db.db
        .prepare(
          `INSERT INTO inbox_items (
             id, event_id, dedupe_key, thread_key, source, type, entity_key,
             workstream_id, session_id, actor, actor_is_bot, trust_level, summary,
             payload_json, tier, pre_gate_tags, status, raw_url, occurred_at, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'inbox-only', '[]', 'resolved', ?, ?, ?, ?)`,
        )
        .run(
          inboxId,
          event.id,
          event.dedupeKey,
          event.threadKey,
          event.source,
          event.type,
          event.entityKey ?? null,
          existingSub?.workstreamId ?? null,
          existingSub?.sessionId ?? null,
          actorLabel,
          event.actor.isBot ? 1 : 0,
          event.trustLevel,
          event.summary,
          JSON.stringify(event.payload ?? {}),
          event.rawRef?.url ?? null,
          event.occurredAt,
          now,
          now,
        );
      await emitLifecycle(existingSub);
      return { accepted: true, inboxId, routedVia: 'lifecycle' };
    }

    let subscription = this.resolveSubscription(event.source, event.threadKey);
    if (!subscription && event.source === 'github') {
      subscription = this.inheritGitHubLinkedSubscription(event);
    }
    if (subscription) {
      const metaTier = subscription.metadata?.tier;
      const rawTier: ActionTier =
        typeof metaTier === 'string' && VALID_ACTION_TIERS.has(metaTier as ActionTier)
          ? (metaTier as ActionTier)
          : 'triage';
      const subSessionId = subscription.sessionId;
      const subOutcome = await this.withSessionLock(subSessionId, async () => {
        const sharedDowngraded = this.isSessionOrWorkstreamDowngraded({
          workstreamId: subscription.workstreamId,
          workstreamKey: subscription.threadKey,
          sessionId: subSessionId,
          subscriptionId: subscription.id,
        });
        const tier: ActionTier =
          subscription.owner === 'router'
            ? sharedDowngraded
              ? 'triage'
              : rawTier
            : rawTier === 'autonomous' && (event.trustLevel !== 'owner' || sharedDowngraded)
              ? 'triage'
              : rawTier;
        const requireReadOnly =
          subscription.owner === 'router' ? sharedDowngraded : tier !== 'autonomous';
        if (requireReadOnly) {
          this.markSessionWorkstreamsDowngraded({
            workstreamId: subscription.workstreamId,
            workstreamKey: subscription.threadKey,
            sessionId: subSessionId,
            subscriptionId: subscription.id,
          });
          this.registerRestrictedWorkstreamPrincipal(subSessionId, {
            source: subscription.source,
            primaryEntityKey: subscription.threadKey,
            workstreamKey: subscription.threadKey,
          });
        }
        this.db.db
          .prepare(
            `INSERT INTO inbox_items (
               id, event_id, dedupe_key, thread_key, source, type, entity_key,
               workstream_id, session_id, actor, actor_is_bot, trust_level, summary,
               payload_json, tier, pre_gate_tags, status, raw_url, occurred_at, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', 'unread', ?, ?, ?, ?)`,
          )
          .run(
            inboxId,
            event.id,
            event.dedupeKey,
            event.threadKey,
            event.source,
            event.type,
            event.entityKey ?? null,
            subscription.workstreamId,
            subSessionId,
            actorLabel,
            event.actor.isBot ? 1 : 0,
            event.trustLevel,
            event.summary,
            JSON.stringify(event.payload ?? {}),
            tier,
            event.rawRef?.url ?? null,
            event.occurredAt,
            now,
            now,
          );

        if (subSessionId && this.sessionBridge) {
          const scopeKey = subscription.workstreamId ?? `${subscription.source}:${subscription.threadKey}`;
          const personaCard = subscription.personaId
            ? (this.getWardrobe()?.getDynamicCard({
                personaId: subscription.personaId,
                scope: scopeKey,
                channel: event.source,
              }) ?? null)
            : null;
          const prompt = buildFastPathPrompt({ subscription, event, tier, personaCard });
          const delivered = await this.sessionBridge.deliverToSession(subSessionId, {
            text: prompt,
            workstreamId: subscription.workstreamId ?? undefined,
            workstreamKey: `${subscription.source}:${subscription.threadKey}`,
            source: event.source,
            eventIds: [event.id],
            tier,
            trust: event.trustLevel,
            requireReadOnly,
            shouldRequireReadOnly: () =>
              requireReadOnly ||
              this.isSessionOrWorkstreamDowngraded({
                workstreamId: subscription.workstreamId,
                workstreamKey: subscription.threadKey,
                sessionId: subSessionId,
                subscriptionId: subscription.id,
              }),
            personaId: subscription.personaId ?? null,
            scope: scopeKey,
          });
          if (
            (requireReadOnly || delivered.reason === 'read_only_enforcement_failed') &&
            !delivered.ok
          ) {
            return 'inbox' as const;
          }
          if (delivered.ok && subscription.workstreamId) {
            this.db.db
              .prepare('UPDATE workstreams SET last_wakeup_at = ?, updated_at = ? WHERE id = ?')
              .run(nowIso(), nowIso(), subscription.workstreamId);
          }
        }
        return 'subscription' as const;
      });

      await emitLifecycle(subscription);
      return { accepted: true, inboxId, routedVia: subOutcome };
    }

    let inboxInserted = false;
    if (this.unclaimedHandlers.size > 0) {
      this.db.db
        .prepare(
          `INSERT INTO inbox_items (
             id, event_id, dedupe_key, thread_key, source, type, entity_key,
             actor, actor_is_bot, trust_level, summary, payload_json, tier,
             pre_gate_tags, status, raw_url, occurred_at, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'inbox-only', '[]', 'unread', ?, ?, ?, ?)`,
        )
        .run(
          inboxId,
          event.id,
          event.dedupeKey,
          event.threadKey,
          event.source,
          event.type,
          event.entityKey ?? null,
          actorLabel,
          event.actor.isBot ? 1 : 0,
          event.trustLevel,
          event.summary,
          JSON.stringify(event.payload ?? {}),
          event.rawRef?.url ?? null,
          event.occurredAt,
          now,
          now,
        );
      inboxInserted = true;

      for (const handler of [...this.unclaimedHandlers]) {
        const res = await handler(event, { inboxId });
        if (res?.handled) {
          const claimed = res.subscription ?? this.resolveSubscription(event.source, event.threadKey);
          if (claimed) {
            this.db.db
              .prepare(
                `UPDATE inbox_items SET workstream_id = ?, session_id = ?, tier = 'triage', updated_at = ? WHERE id = ?`,
              )
              .run(claimed.workstreamId, claimed.sessionId, nowIso(), inboxId);
          }
          await emitLifecycle(claimed);
          return { accepted: true, inboxId, routedVia: 'router' };
        }
      }
    }

    const rule = matchRoutingRule(event, [...this.rules.values()]);
    const resolver = rule.handler.resolver
      ? this.resolvers.get(rule.handler.resolver)
      : [...this.resolvers.values()].find((r) => r.sources.includes(event.source) || r.sources.includes('*'));
    const resolved = resolver ? await resolver.resolve(event) : null;
    const { tier } = resolveEffectiveTier(rule.handler, event, resolved);

    const entityKey = event.entityKey ?? resolved?.workstreamKey ?? null;
    if (inboxInserted) {
      this.db.db
        .prepare('UPDATE inbox_items SET entity_key = ?, tier = ?, pre_gate_tags = ?, updated_at = ? WHERE id = ?')
        .run(entityKey, tier, JSON.stringify(resolved?.preGateTags ?? []), nowIso(), inboxId);
    } else {
      this.db.db
        .prepare(
          `INSERT INTO inbox_items (
             id, event_id, dedupe_key, thread_key, source, type, entity_key,
             actor, actor_is_bot, trust_level, summary, payload_json, tier,
             pre_gate_tags, status, raw_url, occurred_at, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'unread', ?, ?, ?, ?)`,
        )
        .run(
          inboxId,
          event.id,
          event.dedupeKey,
          event.threadKey,
          event.source,
          event.type,
          entityKey,
          actorLabel,
          event.actor.isBot ? 1 : 0,
          event.trustLevel,
          event.summary,
          JSON.stringify(event.payload ?? {}),
          tier,
          JSON.stringify(resolved?.preGateTags ?? []),
          event.rawRef?.url ?? null,
          event.occurredAt,
          now,
          now,
        );
    }

    if (tier === 'inbox-only' || rule.handler.sessionPolicy === 'none' || !resolved?.workspacePath) {
      await emitLifecycle(null);
      return { accepted: true, inboxId, routedVia: 'inbox' };
    }

    const preExistingWorkstream = this.db.db
      .prepare('SELECT session_id FROM workstreams WHERE workstream_key = ?')
      .get(resolved.workstreamKey) as { session_id?: string | null } | undefined;
    const preLockSessionId = preExistingWorkstream?.session_id ?? resolved.targetSessionId ?? null;

    const executeRuleDelivery = async (alreadyLockedSessionId: string | null): Promise<'inbox' | 'rule'> => {
      const workstream = this.upsertWorkstream(event, resolved, tier, rule.handler.maxWakeups ?? 3);
      const workstreamSessionDowngraded = this.isSessionOrWorkstreamDowngraded({
        workstreamId: workstream.id,
        workstreamKey: workstream.workstreamKey,
        sessionId: workstream.sessionId,
      });
      const effectiveTier: ActionTier =
        tier === 'autonomous' && (workstream.trustMode !== 'autonomous' || workstreamSessionDowngraded)
          ? 'triage'
          : tier;
      const { sessionId, readOnlyBlocked } = await this.resolveOrSpawnSession(
        workstream,
        resolved,
        rule.handler,
        effectiveTier,
      );
      if (readOnlyBlocked) {
        this.db.db
          .prepare('UPDATE inbox_items SET workstream_id = ?, tier = ?, updated_at = ? WHERE id = ?')
          .run(workstream.id, effectiveTier, nowIso(), inboxId);
        return 'inbox';
      }
      this.db.db
        .prepare('UPDATE inbox_items SET workstream_id = ?, session_id = ?, tier = ?, updated_at = ? WHERE id = ?')
        .run(workstream.id, sessionId, effectiveTier, nowIso(), inboxId);

      if (!sessionId || !this.sessionBridge) {
        return 'rule';
      }

      const deliverLocked = async (): Promise<'inbox' | 'rule'> => {
        const downgradedNow = this.isSessionOrWorkstreamDowngraded({
          workstreamId: workstream.id,
          workstreamKey: workstream.workstreamKey,
          sessionId,
        });
        const finalTier: ActionTier =
          effectiveTier === 'autonomous' && downgradedNow ? 'triage' : effectiveTier;
        const requireReadOnly = finalTier !== 'autonomous';
        if (requireReadOnly) {
          this.markSessionWorkstreamsDowngraded({
            workstreamId: workstream.id,
            workstreamKey: workstream.workstreamKey,
            sessionId,
          });
          this.registerRestrictedWorkstreamPrincipal(sessionId, {
            source: workstream.source,
            primaryEntityKey: workstream.primaryEntityKey,
            workstreamKey: workstream.workstreamKey,
          });
        }
        if (finalTier !== effectiveTier) {
          this.db.db
            .prepare('UPDATE inbox_items SET tier = ?, updated_at = ? WHERE id = ?')
            .run(finalTier, nowIso(), inboxId);
        }
        const personaCard = rule.handler.persona
          ? (this.getWardrobe()?.getDynamicCard({
              personaId: rule.handler.persona,
              scope: workstream.workstreamKey,
              channel: event.source,
            }) ?? null)
          : null;
        const prompt = buildWakeupPrompt({
          workstream,
          events: [event],
          resolvedEntity: resolved,
          handler: rule.handler,
          tier: finalTier,
          personaCard,
        });
        const delivered = await this.sessionBridge!.deliverToSession(sessionId, {
          text: prompt,
          workstreamId: workstream.id,
          workstreamKey: workstream.workstreamKey,
          source: event.source,
          eventIds: [event.id],
          tier: finalTier,
          trust: event.trustLevel,
          requireReadOnly,
          shouldRequireReadOnly: () =>
            finalTier !== 'autonomous' ||
            this.isSessionOrWorkstreamDowngraded({
              workstreamId: workstream.id,
              workstreamKey: workstream.workstreamKey,
              sessionId,
            }),
          allowedTools: rule.handler.allowedTools,
          deliveryMode: rule.handler.deliveryMode,
          personaId: rule.handler.persona ?? null,
          scope: workstream.workstreamKey,
        });
        if ((requireReadOnly || delivered.reason === 'read_only_enforcement_failed') && !delivered.ok) {
          this.db.db
            .prepare('UPDATE inbox_items SET session_id = NULL, updated_at = ? WHERE id = ?')
            .run(nowIso(), inboxId);
          return 'inbox';
        }
        if (delivered.ok) {
          this.db.db
            .prepare('UPDATE workstreams SET last_wakeup_at = ?, updated_at = ? WHERE id = ?')
            .run(nowIso(), nowIso(), workstream.id);
        }
        return 'rule';
      };

      if (alreadyLockedSessionId && alreadyLockedSessionId === sessionId) {
        return deliverLocked();
      }
      return this.withSessionLock(sessionId, deliverLocked);
    };

    const ruleOutcome = preLockSessionId
      ? await this.withSessionLock(preLockSessionId, () => executeRuleDelivery(preLockSessionId))
      : await executeRuleDelivery(null);

    await emitLifecycle(null);
    return { accepted: true, inboxId, routedVia: ruleOutcome };
  }

  private inheritGitHubLinkedSubscription(event: NormalizedEvent): ThreadSubscription | null {
    const linkedIssues = extractLinkedIssueNumbers(event.payload);
    if (linkedIssues.length === 0) return null;
    const repo = extractGitHubRepo(event);
    if (!repo) return null;
    for (const issueNum of linkedIssues) {
      const parentThreadKey = `github:${repo}#${issueNum}`;
      if (parentThreadKey === event.threadKey) continue;
      const parentSub = this.resolveSubscription('github', parentThreadKey);
      if (parentSub) {
        return this.registerSubscription({
          source: event.source,
          threadKey: event.threadKey,
          workstreamId: parentSub.workstreamId,
          sessionId: parentSub.sessionId,
          personaId: parentSub.personaId,
          owner: parentSub.owner,
          metadata: {
            ...parentSub.metadata,
            linkedFromThreadKey: parentSub.threadKey,
          },
        });
      }
    }
    return null;
  }

  private upsertWorkstream(
    event: NormalizedEvent,
    resolved: NonNullable<Awaited<ReturnType<EntityResolver['resolve']>>>,
    tier: InboxItem['tier'],
    maxWakeups: number,
  ): WorkstreamRecord {
    const now = nowIso();
    const existing = this.db.db
      .prepare('SELECT * FROM workstreams WHERE workstream_key = ?')
      .get(resolved.workstreamKey) as SqlRow | undefined;
    const entityKey = event.entityKey ?? resolved.workstreamKey;
    if (existing) {
      const keys = Array.from(new Set([...parseJson<string[]>(existing.entity_keys_json, []), entityKey]));
      const sessionId = (existing.session_id as string | null) ?? resolved.targetSessionId ?? null;
      const existingTrustMode = existing.trust_mode === 'autonomous' ? 'autonomous' : 'triage';
      const nextTrustMode = tier === 'autonomous' ? existingTrustMode : 'triage';
      this.db.db
        .prepare('UPDATE workstreams SET entity_keys_json = ?, session_id = ?, trust_mode = ?, updated_at = ? WHERE id = ?')
        .run(JSON.stringify(keys), sessionId, nextTrustMode, now, String(existing.id));
      return this.mapWorkstream({
        ...existing,
        entity_keys_json: JSON.stringify(keys),
        session_id: sessionId,
        trust_mode: nextTrustMode,
        updated_at: now,
      });
    }

    const id = randomUUID();
    const ttl = new Date(Date.now() + this.defaultTtlHours * 3600_000).toISOString();
    const trustMode = tier === 'autonomous' ? 'autonomous' : 'triage';
    this.db.db
      .prepare(
        `INSERT INTO workstreams (
           id, source, workstream_key, primary_entity_key, entity_keys_json,
           workspace_path, session_id, status, mode, trust_mode,
           delivery_count, max_wakeups, ttl_expires_at, config_revision, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', 'repeat', ?, 0, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        event.source,
        resolved.workstreamKey,
        entityKey,
        JSON.stringify([entityKey]),
        resolved.workspacePath ?? '',
        resolved.targetSessionId ?? null,
        trustMode,
        maxWakeups,
        ttl,
        this.configRevision,
        now,
        now,
      );
    const row = this.db.db.prepare('SELECT * FROM workstreams WHERE id = ?').get(id) as SqlRow;
    return this.mapWorkstream(row);
  }

  private async withSessionLock<T>(sessionId: string | null | undefined, fn: () => Promise<T>): Promise<T> {
    const key = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (!key) return fn();
    const prev = this.sessionDeliveryLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.then(() => current);
    this.sessionDeliveryLocks.set(key, chained);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.sessionDeliveryLocks.get(key) === chained) {
        this.sessionDeliveryLocks.delete(key);
      }
    }
  }

  private isSessionOrWorkstreamDowngraded(input: {
    workstreamId?: string | null;
    workstreamKey?: string | null;
    sessionId?: string | null;
    subscriptionId?: string | null;
  }): boolean {
    const workstreamId = input.workstreamId ?? null;
    const workstreamKey = input.workstreamKey ?? null;
    const sessionId = input.sessionId ?? null;
    const subscriptionId = input.subscriptionId ?? null;
    if (sessionId && this.downgradedSessions.has(sessionId)) {
      return true;
    }
    const row = this.db.db
      .prepare(
        `SELECT 1 AS downgraded FROM workstreams
         WHERE trust_mode != 'autonomous'
           AND (
             (? IS NOT NULL AND id = ?)
             OR (? IS NOT NULL AND workstream_key = ?)
             OR (? IS NOT NULL AND session_id = ?)
           )
         LIMIT 1`,
      )
      .get(workstreamId, workstreamId, workstreamKey, workstreamKey, sessionId, sessionId) as
      | { downgraded?: number }
      | undefined;
    if (row?.downgraded) return true;
    if (subscriptionId || sessionId) {
      const subRows = this.db.db
        .prepare(
          `SELECT metadata_json FROM thread_subscriptions
           WHERE status = 'active'
             AND (
               (? IS NOT NULL AND id = ?)
               OR (? IS NOT NULL AND session_id = ?)
             )`,
        )
        .all(subscriptionId, subscriptionId, sessionId, sessionId) as Array<{
        metadata_json?: string;
      }>;
      for (const subRow of subRows) {
        const meta = parseJson<Record<string, unknown>>(subRow.metadata_json, {});
        if (meta.downgraded === true) return true;
      }
    }
    return false;
  }

  private markSessionWorkstreamsDowngraded(input: {
    workstreamId?: string | null;
    workstreamKey?: string | null;
    sessionId?: string | null;
    subscriptionId?: string | null;
  }): void {
    const workstreamId = input.workstreamId ?? null;
    const workstreamKey = input.workstreamKey ?? null;
    const sessionId = input.sessionId ?? null;
    const subscriptionId = input.subscriptionId ?? null;
    const now = nowIso();
    if (sessionId) {
      this.downgradedSessions.add(sessionId);
    }
    this.db.db
      .prepare(
        `UPDATE workstreams SET trust_mode = 'triage', updated_at = ?
         WHERE trust_mode != 'triage'
           AND (
             (? IS NOT NULL AND id = ?)
             OR (? IS NOT NULL AND workstream_key = ?)
             OR (? IS NOT NULL AND session_id = ?)
           )`,
      )
      .run(now, workstreamId, workstreamId, workstreamKey, workstreamKey, sessionId, sessionId);
    if (subscriptionId || sessionId) {
      const subRows = this.db.db
        .prepare(
          `SELECT id, metadata_json FROM thread_subscriptions
           WHERE status = 'active'
             AND (
               (? IS NOT NULL AND id = ?)
               OR (? IS NOT NULL AND session_id = ?)
             )`,
        )
        .all(subscriptionId, subscriptionId, sessionId, sessionId) as Array<{
        id?: string;
        metadata_json?: string;
      }>;
      for (const subRow of subRows) {
        if (!subRow.id) continue;
        const meta = parseJson<Record<string, unknown>>(subRow.metadata_json, {});
        if (meta.tier !== 'triage' || meta.downgraded !== true) {
          const nextMeta = { ...meta, tier: 'triage', downgraded: true };
          this.db.db
            .prepare('UPDATE thread_subscriptions SET metadata_json = ?, updated_at = ? WHERE id = ?')
            .run(JSON.stringify(nextMeta), now, subRow.id);
        }
      }
    }
  }

  private loadRevokedSessions(): void {
    if (typeof this.db?.getMeta !== 'function') return;
    const raw = this.db.getMeta('hub_revoked_sessions', '[]');
    const parsed = parseJson<unknown>(raw, []);
    if (!Array.isArray(parsed)) return;
    for (const item of parsed) {
      const key = typeof item === 'string' ? item.trim() : '';
      if (key) {
        this.revokedSessions.add(key);
      }
    }
  }

  private logError(message: string, err?: unknown): void {
    const rawLogger = this.ctx?.logger;
    const resolved = typeof rawLogger === 'function' ? rawLogger('hub') : rawLogger;
    if (typeof resolved?.error === 'function') {
      resolved.error(message, err);
      return;
    }
    if (typeof resolved?.warn === 'function') {
      resolved.warn(message, err);
      return;
    }
    console.error(message, err);
  }

  private persistRevokedSessions(): void {
    if (typeof this.db?.setMeta !== 'function') return;
    try {
      this.db.setMeta('hub_revoked_sessions', JSON.stringify([...this.revokedSessions]));
      this.pendingRevokedSessionPersist = false;
    } catch (err) {
      this.pendingRevokedSessionPersist = true;
      this.logError('[dsh-hub] failed to persist revoked session principals', err);
      throw err;
    }
  }

  private flushPendingRevokedSessions(): void {
    if (!this.pendingRevokedSessionPersist || typeof this.db?.setMeta !== 'function') return;
    try {
      this.db.setMeta('hub_revoked_sessions', JSON.stringify([...this.revokedSessions]));
      this.pendingRevokedSessionPersist = false;
    } catch {
    }
  }

  private loadRestrictedSessionCaps(): void {
    const raw = this.db.getMeta('restricted_session_caps', '{}');
    const parsed = parseJson<Record<string, { maxTier?: unknown; boundRepo?: unknown }>>(raw, {});
    for (const [sessionId, entry] of Object.entries(parsed)) {
      const key = typeof sessionId === 'string' ? sessionId.trim() : '';
      if (!key || !entry || typeof entry !== 'object') continue;
      const maxTier: 0 | 1 = entry.maxTier === 0 ? 0 : 1;
      const boundRepo =
        typeof entry.boundRepo === 'string' && entry.boundRepo.trim() ? entry.boundRepo.trim() : null;
      this.restrictedSessionCaps.set(key, { maxTier, boundRepo });
    }
  }

  private persistRestrictedSessionCap(
    sessionId: string,
    maxTier: 0 | 1,
    boundRepo: string | null,
  ): { maxTier: 0 | 1; boundRepo: string | null } {
    const existing = this.restrictedSessionCaps.get(sessionId);
    const nextMaxTier: 0 | 1 = existing && existing.maxTier < maxTier ? existing.maxTier : maxTier;
    const nextBoundRepo = existing?.boundRepo ?? boundRepo;
    const next = { maxTier: nextMaxTier, boundRepo: nextBoundRepo };
    this.restrictedSessionCaps.set(sessionId, next);
    const serialized: Record<string, { maxTier: 0 | 1; boundRepo: string | null }> = {};
    for (const [k, v] of this.restrictedSessionCaps) {
      serialized[k] = v;
    }
    this.db.setMeta('restricted_session_caps', JSON.stringify(serialized));
    return next;
  }

  private registerRestrictedWorkstreamPrincipal(
    sessionId: string | null | undefined,
    meta: {
      source?: string | null;
      primaryEntityKey?: string | null;
      workstreamKey?: string | null;
    },
    maxTier: 0 | 1 = 1,
  ): void {
    const key = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (!key) return;
    this.downgradedSessions.add(key);
    const source = meta.source ?? null;
    const primaryKey = meta.primaryEntityKey ?? meta.workstreamKey ?? null;
    const ghMatch =
      source === 'github'
        ? ((primaryKey ? /^github:([^#\s]+)#\d+$/.exec(primaryKey) : null) ??
          (meta.workstreamKey ? /^github:([^#\s]+)#\d+$/.exec(meta.workstreamKey) : null))
        : null;
    const parsedRepo = ghMatch?.[1]?.trim() || null;
    const cap = this.persistRestrictedSessionCap(key, maxTier, parsedRepo);
    const existing = this.getSessionPrincipal(key);
    if (existing && existing.tier <= cap.maxTier) {
      return;
    }
    if (existing) {
      this.registerSessionPrincipal({
        ...existing,
        sessionId: key,
        role: cap.maxTier === 0 ? 'external_chat' : 'worker',
        tier: cap.maxTier,
        trustLevel: 'untrusted',
        boundRepo: existing.boundRepo ?? cap.boundRepo,
      });
      return;
    }
    this.registerSessionPrincipal({
      sessionId: key,
      role: cap.maxTier === 0 ? 'external_chat' : 'worker',
      tier: cap.maxTier,
      trustLevel: 'untrusted',
      boundSource: source,
      boundThreadKey: primaryKey,
      boundRepo: cap.boundRepo,
      boundRoomKey: null,
    });
  }

  private rehydrateRestrictedWorkstreamPrincipals(): void {
    this.loadRestrictedSessionCaps();
    for (const [sessionId, cap] of this.restrictedSessionCaps) {
      this.downgradedSessions.add(sessionId);
      const existing = this.getSessionPrincipal(sessionId);
      if (!existing || existing.tier > cap.maxTier) {
        this.registerSessionPrincipal({
          sessionId,
          role: cap.maxTier === 0 ? 'external_chat' : 'worker',
          tier: cap.maxTier,
          trustLevel: 'untrusted',
          boundRepo: existing?.boundRepo ?? cap.boundRepo,
          boundRoomKey: null,
        });
      }
    }
    const rows = this.db.db
      .prepare(
        `SELECT session_id, source, primary_entity_key, workstream_key
         FROM workstreams
         WHERE trust_mode != 'autonomous' AND session_id IS NOT NULL`,
      )
      .all() as Array<{
      session_id?: string | null;
      source?: string | null;
      primary_entity_key?: string | null;
      workstream_key?: string | null;
    }>;
    for (const row of rows) {
      if (!row.session_id) continue;
      this.registerRestrictedWorkstreamPrincipal(row.session_id, {
        source: row.source,
        primaryEntityKey: row.primary_entity_key,
        workstreamKey: row.workstream_key,
      });
    }
    const subRows = this.db.db
      .prepare(
        `SELECT session_id, source, thread_key, metadata_json
         FROM thread_subscriptions
         WHERE status = 'active' AND session_id IS NOT NULL`,
      )
      .all() as Array<{
      session_id?: string | null;
      source?: string | null;
      thread_key?: string | null;
      metadata_json?: string;
    }>;
    for (const sub of subRows) {
      if (!sub.session_id) continue;
      const meta = parseJson<Record<string, unknown>>(sub.metadata_json, {});
      if (meta.downgraded === true) {
        this.registerRestrictedWorkstreamPrincipal(sub.session_id, {
          source: sub.source,
          primaryEntityKey: sub.thread_key,
          workstreamKey: sub.thread_key,
        });
      }
    }
    const receiptRows = this.db.db
      .prepare(
        `SELECT DISTINCT r.session_id, w.source, w.primary_entity_key, w.workstream_key
         FROM delivery_receipts r
         LEFT JOIN workstreams w ON w.id = r.workstream_id
         WHERE r.trust_mode != 'autonomous' AND r.session_id IS NOT NULL`,
      )
      .all() as Array<{
      session_id?: string | null;
      source?: string | null;
      primary_entity_key?: string | null;
      workstream_key?: string | null;
    }>;
    for (const row of receiptRows) {
      if (!row.session_id) continue;
      this.registerRestrictedWorkstreamPrincipal(row.session_id, {
        source: row.source,
        primaryEntityKey: row.primary_entity_key,
        workstreamKey: row.workstream_key,
      });
    }
  }

  private async resolveOrSpawnSession(
    workstream: WorkstreamRecord,
    resolved: NonNullable<Awaited<ReturnType<EntityResolver['resolve']>>>,
    handler: RoutingRule['handler'],
    effectiveTier: ActionTier,
  ): Promise<{ sessionId: string | null; readOnlyBlocked: boolean }> {
    const shouldEnforceReadOnly = effectiveTier !== 'autonomous' || workstream.trustMode !== 'autonomous';
    if (
      (handler.sessionPolicy !== 'ephemeral-review' && workstream.sessionId) ||
      handler.sessionPolicy === 'reuse-only' ||
      !this.sessionBridge ||
      !resolved.workspacePath ||
      this.countAutoSessionsThisHour() + this.inFlightAutoSessions >= this.maxAutoSessionsPerHour
    ) {
      if (shouldEnforceReadOnly && workstream.sessionId) {
        this.registerRestrictedWorkstreamPrincipal(workstream.sessionId, {
          source: workstream.source,
          primaryEntityKey: workstream.primaryEntityKey,
          workstreamKey: workstream.workstreamKey,
        });
      }
      return { sessionId: workstream.sessionId, readOnlyBlocked: false };
    }

    this.inFlightAutoSessions += 1;
    let inFlightReleased = false;
    const releaseInFlight = (): void => {
      if (inFlightReleased) return;
      inFlightReleased = true;
      this.inFlightAutoSessions = Math.max(0, this.inFlightAutoSessions - 1);
    };
    let spawnedSessionId: string | null = null;
    let created: { sessionId: string; agent: unknown };
    try {
      created = await this.sessionBridge.createRootSession(
        resolved.workspacePath,
        resolved.suggestedTitle ?? workstream.primaryEntityKey,
        {
          agentPreset: handler.agentPreset,
          unattendedReadOnly: shouldEnforceReadOnly,
          onSessionCreated: (createdSessionId) => {
            spawnedSessionId = createdSessionId;
            this.db.db
              .prepare(`INSERT INTO circuit_breaker_log (bucket, ref_key, created_at) VALUES ('auto_session', ?, ?)`)
              .run(createdSessionId, nowIso());
            if (shouldEnforceReadOnly) {
              this.registerRestrictedWorkstreamPrincipal(createdSessionId, {
                source: workstream.source,
                primaryEntityKey: workstream.primaryEntityKey,
                workstreamKey: workstream.workstreamKey,
              });
            }
            releaseInFlight();
          },
          personaId: handler.persona ?? null,
          scope: workstream.workstreamKey,
        },
      );
    } catch (err) {
      if (shouldEnforceReadOnly) {
        if (spawnedSessionId) {
          this.registerRestrictedWorkstreamPrincipal(
            spawnedSessionId,
            {
              source: workstream.source,
              primaryEntityKey: workstream.primaryEntityKey,
              workstreamKey: workstream.workstreamKey,
            },
            0,
          );
        }
        return { sessionId: null, readOnlyBlocked: true };
      }
      throw err;
    } finally {
      releaseInFlight();
    }
    if (shouldEnforceReadOnly) {
      this.registerRestrictedWorkstreamPrincipal(created.sessionId, {
        source: workstream.source,
        primaryEntityKey: workstream.primaryEntityKey,
        workstreamKey: workstream.workstreamKey,
      });
    }
    if (handler.sessionPolicy !== 'ephemeral-review') {
      this.db.db
        .prepare('UPDATE workstreams SET session_id = ?, updated_at = ? WHERE id = ?')
        .run(created.sessionId, nowIso(), workstream.id);
    }
    return { sessionId: created.sessionId, readOnlyBlocked: false };
  }

  async invokeSink(sinkId: string, input: SinkInvokeInput, signal?: AbortSignal): Promise<SinkInvokeResult> {
    const sink = this.sinks.get(sinkId);
    if (!sink) return { status: 'failed', detail: `sink_not_found:${sinkId}` };

    const principal = input.sessionId ? this.getSessionPrincipal(input.sessionId) : null;
    const effectiveTargetCircle = input.targetCircle ?? principal?.targetCircle ?? undefined;
    const gate = await this.guard.beforeSendOut({
      hook: 'beforeSendOut',
      sinkId,
      action: input.action,
      sessionId: input.sessionId ?? null,
      targetCircle: effectiveTargetCircle,
      target: input.target,
      payload: input.payload,
    });
    if (!gate.allow) return { status: 'skipped', detail: gate.reason ?? 'blocked_by_guard' };

    if (input.sessionId && this.sessionBridge?.isTakenOver(input.sessionId)) {
      return { status: 'skipped', detail: 'suppressed_takeover' };
    }

    const existing = this.db.db
      .prepare('SELECT id, status, target_json FROM staged_drafts WHERE idempotency_key = ?')
      .get(input.idempotencyKey) as
      | { id?: string; status?: StagedDraft['status']; target_json?: string }
      | undefined;
    if (existing?.id) {
      let existingChatId = '';
      if (typeof existing.target_json === 'string' && existing.target_json.trim()) {
        try {
          const parsedTarget = JSON.parse(existing.target_json) as Record<string, unknown>;
          existingChatId = String(parsedTarget?.chatId ?? parsedTarget?.session ?? '').trim();
        } catch {
          existingChatId = '';
        }
      }
      const incomingTarget = input.target as Record<string, unknown> | undefined;
      const incomingChatId = String(incomingTarget?.chatId ?? incomingTarget?.session ?? '').trim();
      if (existingChatId && incomingChatId && existingChatId !== incomingChatId) {
        return { status: 'failed', detail: 'idempotency_key_target_mismatch' };
      }
      if (existing.status === 'pending_approval') {
        return {
          status: 'staged',
          draftId: existing.id,
          ...(gate.publicTaintWarning
            ? { publicTaintWarning: true, warningText: gate.warningText }
            : {}),
        };
      }
      if (existing.status === 'executed') return { status: 'skipped', draftId: existing.id, detail: 'duplicate_idempotency_key' };
      return { status: 'uncertain', draftId: existing.id, detail: `existing_status:${existing.status}` };
    }

    const now = nowIso();
    const draftId = randomUUID();
    const forceStageByTaint = gate.stageOnly === true && input.approved !== true;
    const shouldStage =
      sink.kind === 'staged-draft' ||
      (Boolean(sink.requiresApproval) && input.approved !== true) ||
      Boolean(input.stageOnly) ||
      forceStageByTaint;
    const initialStatus: StagedDraft['status'] = shouldStage ? 'pending_approval' : 'executing';
    const rawPreview =
      typeof input.previewText === 'string' && input.previewText.trim()
        ? input.previewText.trim().slice(0, 400)
        : previewOf(input.action, input.payload);
    const previewText =
      shouldStage && gate.publicTaintWarning && gate.warningText
        ? `${gate.warningText}\n\n${rawPreview}`
        : rawPreview;
    this.db.db
      .prepare(
        `INSERT INTO staged_drafts (
           id, sink_id, sink_kind, action, session_id, target_json, payload_json,
           preview_text, idempotency_key, status, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        draftId,
        sinkId,
        sink.kind,
        input.action,
        input.sessionId ?? null,
        JSON.stringify(input.target ?? {}),
        JSON.stringify(input.payload ?? {}),
        previewText,
        input.idempotencyKey,
        initialStatus,
        now,
        now,
      );

    if (shouldStage) {
      return {
        status: 'staged',
        draftId,
        ...(forceStageByTaint ? { stageOnlyForced: true } : {}),
        ...(gate.publicTaintWarning
          ? {
              publicTaintWarning: true,
              warningText: gate.warningText,
              detail: gate.warningText,
            }
          : {}),
      };
    }
    return this.executeDraftRecord(draftId, sink, input, signal);
  }

  private async executeDraftRecord(
    draftId: string,
    sink: ActionSink,
    input: SinkInvokeInput,
    signal?: AbortSignal,
  ): Promise<SinkInvokeResult> {
    try {
      const result = await sink.invoke(input, signal);
      const nextStatus: StagedDraft['status'] =
        result.status === 'executed'
          ? 'executed'
          : result.status === 'staged'
            ? 'pending_approval'
            : result.status === 'uncertain'
              ? 'uncertain'
              : 'rejected';
      this.db.db
        .prepare('UPDATE staged_drafts SET status = ?, receipt_json = ?, updated_at = ? WHERE id = ?')
        .run(nextStatus, JSON.stringify(result), nowIso(), draftId);
      return { ...result, draftId };
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      this.db.db
        .prepare(`UPDATE staged_drafts SET status = 'rejected', receipt_json = ?, updated_at = ? WHERE id = ?`)
        .run(JSON.stringify({ status: 'failed', detail }), nowIso(), draftId);
      return { status: 'failed', draftId, detail };
    }
  }

  async approveDraft(draftId: string): Promise<SinkInvokeResult> {
    const row = this.db.db.prepare('SELECT * FROM staged_drafts WHERE id = ?').get(draftId) as SqlRow | undefined;
    if (!row) return { status: 'failed', detail: 'draft_not_found' };
    if (row.status !== 'pending_approval' && row.status !== 'approved') {
      return { status: 'skipped', draftId, detail: `invalid_status:${String(row.status)}` };
    }
    const sink = this.sinks.get(String(row.sink_id));
    if (!sink) return { status: 'failed', draftId, detail: `sink_not_found:${String(row.sink_id)}` };

    const input: SinkInvokeInput = {
      action: String(row.action),
      target: parseJson<Record<string, unknown>>(row.target_json, {}),
      payload: parseJson<Record<string, unknown>>(row.payload_json, {}),
      idempotencyKey: String(row.idempotency_key),
      sessionId: typeof row.session_id === 'string' ? row.session_id : undefined,
      approved: true,
    };
    const gate = await this.guard.beforeSendOut({
      hook: 'beforeSendOut',
      sinkId: sink.id,
      action: input.action,
      sessionId: input.sessionId ?? null,
      target: input.target,
      payload: input.payload,
    });
    if (!gate.allow) return { status: 'skipped', draftId, detail: gate.reason ?? 'blocked_by_guard' };

    this.db.db
      .prepare(`UPDATE staged_drafts SET status = 'executing', updated_at = ? WHERE id = ?`)
      .run(nowIso(), draftId);
    return this.executeDraftRecord(draftId, sink, input);
  }

  async discardDraft(draftId: string, reason?: string): Promise<void> {
    this.db.db
      .prepare(`UPDATE staged_drafts SET status = 'rejected', receipt_json = ?, updated_at = ? WHERE id = ?`)
      .run(JSON.stringify({ discarded: true, reason: reason ?? 'discarded' }), nowIso(), draftId);
  }

  listInbox(filter?: { source?: string; status?: InboxItem['status']; limit?: number }): InboxItem[] {
    const clauses: string[] = [];
    const params: (string | number)[] = [];
    if (filter?.source) {
      clauses.push('source = ?');
      params.push(filter.source);
    }
    if (filter?.status) {
      clauses.push('status = ?');
      params.push(filter.status);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.max(1, Math.min(500, filter?.limit ?? 100));
    const rows = this.db.db
      .prepare(`SELECT * FROM inbox_items ${where} ORDER BY created_at DESC LIMIT ?`)
      .all(...params, limit) as SqlRow[];
    return rows.map((r) => ({
      id: String(r.id),
      eventId: String(r.event_id),
      source: String(r.source),
      type: String(r.type),
      entityKey: typeof r.entity_key === 'string' ? r.entity_key : null,
      workstreamId: typeof r.workstream_id === 'string' ? r.workstream_id : null,
      sessionId: typeof r.session_id === 'string' ? r.session_id : null,
      actor: String(r.actor),
      summary: String(r.summary),
      tier: r.tier as InboxItem['tier'],
      verdict: typeof r.verdict === 'string' ? (r.verdict as InboxItem['verdict']) : undefined,
      preGateTags: parseJson<string[]>(r.pre_gate_tags, []),
      status: r.status as InboxItem['status'],
      rawUrl: typeof r.raw_url === 'string' ? r.raw_url : undefined,
      occurredAt: typeof r.occurred_at === 'string' ? r.occurred_at : String(r.created_at),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    }));
  }

  listWorkstreams(filter?: { sessionId?: string; status?: WatchStatus }): WorkstreamRecord[] {
    const clauses: string[] = [];
    const params: string[] = [];
    if (filter?.sessionId) {
      clauses.push('session_id = ?');
      params.push(filter.sessionId);
    }
    if (filter?.status) {
      clauses.push('status = ?');
      params.push(filter.status);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db.db
      .prepare(`SELECT * FROM workstreams ${where} ORDER BY updated_at DESC`)
      .all(...params) as SqlRow[];
    return rows.map((r) => this.mapWorkstream(r));
  }

  listDrafts(filter?: { status?: StagedDraft['status'] }): StagedDraft[] {
    const where = filter?.status ? 'WHERE status = ?' : '';
    const rows = (
      filter?.status
        ? this.db.db.prepare(`SELECT * FROM staged_drafts ${where} ORDER BY created_at DESC`).all(filter.status)
        : this.db.db.prepare('SELECT * FROM staged_drafts ORDER BY created_at DESC').all()
    ) as SqlRow[];
    return rows.map((r) => ({
      id: String(r.id),
      sinkId: String(r.sink_id),
      action: String(r.action),
      workstreamId: typeof r.workstream_id === 'string' ? r.workstream_id : null,
      sessionId: typeof r.session_id === 'string' ? r.session_id : null,
      target: parseJson<Record<string, unknown>>(r.target_json, {}),
      payload: parseJson<Record<string, unknown>>(r.payload_json, {}),
      previewText: String(r.preview_text),
      idempotencyKey: String(r.idempotency_key),
      status: r.status as StagedDraft['status'],
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    }));
  }

  getStatus(): ReturnType<HubService['getStatus']> {
    const activeRow = this.db.db
      .prepare(`SELECT COUNT(*) AS cnt FROM workstreams WHERE status IN ('active', 'awaiting_agent')`)
      .get() as { cnt?: number };
    const subRow = this.db.db
      .prepare(`SELECT COUNT(*) AS cnt FROM thread_subscriptions WHERE status = 'active'`)
      .get() as { cnt?: number };
    const unreadRow = this.db.db
      .prepare(`SELECT COUNT(*) AS cnt FROM inbox_items WHERE status = 'unread'`)
      .get() as { cnt?: number };
    const draftRow = this.db.db
      .prepare(`SELECT COUNT(*) AS cnt FROM staged_drafts WHERE status = 'pending_approval'`)
      .get() as { cnt?: number };
    const transportWithMode = this.wechatTransport as
      | (WechatTransport & { getActiveMode?: () => 'cordis' | 'http' | 'unavailable' })
      | null;
    const liveTransportMode = transportWithMode?.getActiveMode?.() ?? this.transportMode;
    this.transportMode = liveTransportMode;
    return {
      sources: [...this.sources.values()].map((s) => ({ id: s.id, label: s.label, health: s.health?.() })),
      connectors: this.listConnectors(),
      sinks: [...this.sinks.values()].map((s) => ({ id: s.id, label: s.label, kind: s.kind })),
      wechatTransportMode: liveTransportMode,
      activeWorkstreams: Number(activeRow?.cnt ?? 0),
      activeSubscriptions: Number(subRow?.cnt ?? 0),
      unreadInbox: Number(unreadRow?.cnt ?? 0),
      pendingDrafts: Number(draftRow?.cnt ?? 0),
      autoSessionsThisHour: this.countAutoSessionsThisHour(),
      configRevision: this.configRevision,
      vaultProviders: this.vault.listProviders().length,
    };
  }

  private countAutoSessionsThisHour(): number {
    const cutoff = new Date(Date.now() - 3600_000).toISOString();
    const row = this.db.db
      .prepare(`SELECT COUNT(*) AS cnt FROM circuit_breaker_log WHERE bucket = 'auto_session' AND created_at >= ?`)
      .get(cutoff) as { cnt?: number };
    return Number(row?.cnt ?? 0);
  }

  private mapSubscription(r: SqlRow): ThreadSubscription {
    return {
      id: String(r.id),
      source: String(r.source),
      threadKey: String(r.thread_key),
      workstreamId: typeof r.workstream_id === 'string' ? r.workstream_id : null,
      sessionId: String(r.session_id),
      personaId: typeof r.persona_id === 'string' ? r.persona_id : null,
      owner: String(r.owner),
      status: String(r.status),
      metadata: parseJson<Record<string, unknown>>(r.metadata_json, {}),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  private mapWorkstream(r: SqlRow): WorkstreamRecord {
    return {
      id: String(r.id),
      source: String(r.source),
      workstreamKey: String(r.workstream_key),
      primaryEntityKey: String(r.primary_entity_key),
      entityKeys: parseJson<string[]>(r.entity_keys_json, []),
      workspacePath: String(r.workspace_path),
      sessionId: typeof r.session_id === 'string' ? r.session_id : null,
      supersededBy: typeof r.superseded_by === 'string' ? r.superseded_by : null,
      status: r.status as WatchStatus,
      mode: r.mode as WorkstreamRecord['mode'],
      trustMode: r.trust_mode as WorkstreamRecord['trustMode'],
      deliveryCount: Number(r.delivery_count ?? 0),
      maxWakeups: Number(r.max_wakeups ?? 1),
      ttlExpiresAt: String(r.ttl_expires_at),
      lastWakeupAt: typeof r.last_wakeup_at === 'string' ? r.last_wakeup_at : null,
      configRevision: Number(r.config_revision ?? 1),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }
}

export const WatcherRuntime = HubRuntime;

export function createHubService(
  ctx: HubContextLike | undefined,
  deps: HubServiceDeps,
): HubRuntime {
  return new HubRuntime(ctx, deps);
}

export const createWatcherService = createHubService;

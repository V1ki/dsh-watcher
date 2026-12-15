import { randomUUID } from 'node:crypto';
import type {
  ActionTier,
  DeliveryMode,
  DeliveryState,
  PersonaWardrobe,
  TrustLevel,
  WatcherDb,
} from './contracts.js';

export const WATCHER_MESSAGE_SOURCE_PREFIX = 'dsh-watcher';
export const HUB_MESSAGE_SOURCE_PREFIX = 'dsh-hub';
export const ROUTER_MESSAGE_SOURCE_PREFIX = 'dsh-router';

export interface DshAgentState {
  running?: boolean;
  pendingInput?: unknown[];
  queue?: Array<{ placement?: string }>;
}

export interface DshSessionHandle {
  id?: string;
  metadata?: Record<string, unknown>;
}

export interface DshAgent {
  id?: string;
  status?: 'idle' | 'running' | string;
  session?: DshSessionHandle;
  state?: DshAgentState;
  getState?: () => DshAgentState | undefined;
  inbox?: {
    nextTurn?: Array<{ id?: string; [key: string]: unknown }>;
    remove?: (messageId: string) => Promise<boolean | void> | boolean | void;
  };
  followup?: (message: unknown) => void;
  steer?: (message: unknown) => void;
  inject?: (message: unknown) => void;
  whenIdle?: () => Promise<void> | void;
}

export interface SessionBridgeContext {
  get?: (name: string) => unknown;
  on?: (event: string, listener: (...args: unknown[]) => void) => (() => void) | void;
  logger?:
    | ((name: string) => { info?: (...args: unknown[]) => void; warn?: (...args: unknown[]) => void })
    | { info?: (...args: unknown[]) => void; warn?: (...args: unknown[]) => void };
  agents?: {
    get?: (sessionId: string) => unknown;
    withoutInitiator?: <T>(fn: () => Promise<T> | T) => Promise<T> | T;
  };
  workspaceRegistry?: {
    archivedSessionIds?: Set<string> | string[];
    resolveByPath?: (workspacePath: string) => Promise<{ id: string } | null | undefined>;
    create?: (workspacePath: string) => Promise<{ id: string }>;
  };
  sessionController?: {
    create?: (input: { workspaceId: string; agentPreset?: string }) => Promise<{ sessionId: string }>;
    resolveAgent?: (sessionId: string) => Promise<{ agent?: DshAgent; error?: { code?: string; message?: string } } | DshAgent>;
  };
  sessions?: {
    flush?: (session: unknown) => Promise<boolean>;
  };
  systemPrompt?: {
    context?: (provider: (agent?: DshAgent | null) => string) => (() => void) | void;
  };
  permissionPresets?: {
    set?: (session: unknown, mode: string) => Promise<boolean | void> | boolean | void;
    permissionState?: (
      session: unknown,
    ) =>
      | Promise<{ sandbox?: string; mode?: string; approval?: string } | string | null | undefined>
      | { sandbox?: string; mode?: string; approval?: string }
      | string
      | null
      | undefined;
  };
  sandboxPolicy?: {
    overrideOf?: (
      session: unknown,
    ) =>
      | Promise<{ mode?: string } | string | null | undefined>
      | { mode?: string }
      | string
      | null
      | undefined;
  };
  approval?: {
    setPolicy?: (agent: DshAgent, policy: string) => Promise<boolean | void> | boolean | void;
    effectivePolicy?: (
      session: unknown,
    ) => Promise<string | null | undefined> | string | null | undefined;
  };
  forgeSession?: { track?: (session: unknown, prUrl: string) => Promise<void> | void };
  sessionTitle?: { rename?: (session: unknown, title: string) => Promise<void> | void };
  worktrees?: { create?: (agent: DshAgent, spec: unknown) => Promise<void> | void };
  personaWardrobe?: PersonaWardrobe;
}

export interface SessionBridgeDeps {
  db?: WatcherDb | null;
  wardrobe?: PersonaWardrobe | null;
  logger?: { info?: (...args: unknown[]) => void; warn?: (...args: unknown[]) => void };
  onTakeover?: (info: { sessionId: string; receiptId: string; messageId: string; workstreamId?: string; incomingId: string }) => void;
  onWorkstreamEnded?: (workstreamId: string, reason: string) => void;
  onTurnSettled?: (info: { sessionId: string; receiptId: string; messageId: string; workstreamId?: string; takenOver: boolean }) => void;
}

export interface CreateRootSessionMetadata {
  agentPreset?: string;
  unattendedReadOnly?: boolean;
  onSessionCreated?: (sessionId: string) => void;
  worktree?: unknown;
  forgePrUrl?: string | null;
  personaId?: string | null;
  scope?: string | null;
  learningEnabled?: boolean;
  preview?: boolean;
}

export interface WakeupPayload {
  text: string;
  workstreamId?: string;
  workstreamKey?: string;
  source?: string;
  eventIds?: string[];
  tier?: ActionTier;
  trust?: TrustLevel;
  requireReadOnly?: boolean;
  shouldRequireReadOnly?: () => boolean;
  allowedTools?: string[];
  deliveryMode?: DeliveryMode;
  personaId?: string | null;
  scope?: string | null;
  preview?: boolean;
  learningEnabled?: boolean;
  sender?: string;
  memories?: Array<{ note: string; quote: string; category?: string }>;
  preferenceExtractor?: (ctx: {
    agent: DshAgent;
    sessionId: string;
    receiptId: string;
    text: string;
  }) => Promise<{ memories: Array<{ note: string; quote: string; category?: string }>; sender?: string; eventSeq?: number } | false | null>;
}

export interface SessionDeliveryResult {
  ok: boolean;
  reason?: string;
  retryable?: boolean;
  receiptId?: string;
  messageId?: string;
  wasBusy?: boolean;
  settlement?: Promise<void>;
}

interface ActiveDelivery {
  receiptId: string;
  messageId: string;
  workstreamId?: string;
  takenOver: boolean;
}

interface PersonaBinding {
  personaId: string;
  scope: string;
  learningEnabled: boolean;
  preview: boolean;
}

interface WorkstreamRow {
  id: string;
  primary_entity_key: string;
  mode: string;
  trust_mode: string;
  delivery_count: number;
  max_wakeups: number;
  ttl_expires_at: string;
}

interface OpenReceiptRow {
  id: string;
  workstream_id: string;
  session_id: string;
  message_id: string;
  trust_mode: string;
}

export function isAdmissionBusy(agent?: DshAgent | null): boolean {
  if (agent?.status === 'running') return true;
  const state = agent?.state ?? agent?.getState?.();
  if (!state) return false;
  if (state.running) return true;
  if (Array.isArray(state.pendingInput) && state.pendingInput.length > 0) return true;
  if (Array.isArray(state.queue) && state.queue.some((item) => item?.placement !== 'context')) {
    return true;
  }
  return false;
}

function createWatcherMessage(text: string, payload: WakeupPayload): { id: string; role: 'user'; content: Array<{ type: 'text'; text: string }>; source: Record<string, unknown> } {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: {
      kind: `${WATCHER_MESSAGE_SOURCE_PREFIX}:${payload.source ?? 'core'}`,
      workstreamId: payload.workstreamId ?? null,
      tier: payload.tier ?? 'triage',
      trust: payload.trust ?? 'triage',
      allowedTools: [...(payload.allowedTools ?? [])],
      personaId: payload.personaId ?? null,
      scope: payload.scope ?? null,
    },
  };
}

function readService<T>(ctx: SessionBridgeContext, key: keyof SessionBridgeContext): T | undefined {
  if (typeof ctx.get === 'function') {
    return ctx.get(String(key)) as T | undefined;
  }
  return ctx[key] as T | undefined;
}

export class SessionBridge {
  private readonly ctx: SessionBridgeContext;
  private readonly db: WatcherDb | null;
  private wardrobeOverride: PersonaWardrobe | null;
  private readonly logger: { info?: (...args: unknown[]) => void; warn?: (...args: unknown[]) => void };
  private readonly onTakeover: NonNullable<SessionBridgeDeps['onTakeover']>;
  private readonly onWorkstreamEnded: NonNullable<SessionBridgeDeps['onWorkstreamEnded']>;
  private readonly onTurnSettled: NonNullable<SessionBridgeDeps['onTurnSettled']>;
  private readonly activeDeliveries = new Map<string, Map<string, ActiveDelivery>>();
  private readonly takenOverSessions = new Set<string>();
  private readonly applyingPolicySessions = new Map<string, number>();
  private readonly internalPolicyMessageIds = new Map<string, Set<string>>();
  private readonly recoveringSessions = new Map<string, number>();
  private readonly recoveringDispatchIds = new Map<string, Set<string>>();
  private readonly quarantinedSessions = new Set<string>();
  private readonly recoveredReceiptIds = new Set<string>();
  private activeRecoveryPromise: Promise<{ recovered: number; markedUncertain: number }> | null = null;
  private readonly bridgeSessionLocks = new Map<string, Promise<unknown>>();
  private readonly sessionPersonas = new Map<string, PersonaBinding>();
  private readonly disposers: Array<() => void> = [];

  constructor(ctx: SessionBridgeContext, deps: SessionBridgeDeps = {}) {
    this.ctx = ctx ?? {};
    this.db = deps.db ?? null;
    this.wardrobeOverride = deps.wardrobe ?? null;
    this.logger =
      deps.logger ??
      (typeof this.ctx.logger === 'function' ? this.ctx.logger('hub:session-bridge') : this.ctx.logger) ??
      console;
    this.onTakeover = deps.onTakeover ?? (() => {});
    this.onWorkstreamEnded = deps.onWorkstreamEnded ?? (() => {});
    this.onTurnSettled = deps.onTurnSettled ?? (() => {});
  }

  getWardrobe(): PersonaWardrobe | null {
    return this.wardrobeOverride ?? readService<PersonaWardrobe>(this.ctx, 'personaWardrobe') ?? null;
  }

  setWardrobe(wardrobe: PersonaWardrobe | null): void {
    this.wardrobeOverride = wardrobe;
  }

  bindSessionPersona(sessionId: string, binding: { personaId: string; scope?: string; learningEnabled?: boolean; preview?: boolean }): void {
    if (!sessionId || !binding.personaId) return;
    this.sessionPersonas.set(sessionId, {
      personaId: binding.personaId,
      scope: binding.scope || 'global',
      learningEnabled: binding.learningEnabled !== false,
      preview: Boolean(binding.preview),
    });
  }

  unbindSessionPersona(sessionId: string): void {
    this.sessionPersonas.delete(sessionId);
  }

  isTakenOver(sessionId: string): boolean {
    if (this.takenOverSessions.has(sessionId)) return true;
    const live = this.activeDeliveries.get(sessionId);
    if (!live) return false;
    for (const entry of live.values()) {
      if (entry.takenOver) return true;
    }
    return false;
  }

  clearTakeover(sessionId: string): void {
    this.takenOverSessions.delete(sessionId);
  }

  mount(): void {
    if (typeof this.ctx.on === 'function') {
      const offActivity = this.ctx.on('workspace/session-activity', (sessionIdArg, activitiesArg) => {
        const sessionId = typeof sessionIdArg === 'string' ? sessionIdArg : '';
        const activities = Array.isArray(activitiesArg) ? activitiesArg : null;
        if (!sessionId || !activities) return;
        for (const ws of this.listActiveWorkstreams(sessionId)) {
          activities.push({
            kind: WATCHER_MESSAGE_SOURCE_PREFIX,
            id: ws.id,
            label: `Watching ${ws.primary_entity_key} (${ws.delivery_count}/${ws.max_wakeups})`,
          });
        }
      });
      if (typeof offActivity === 'function') this.disposers.push(offActivity);

      const offStop = this.ctx.on('workspace/session-stop', (sessionIdArg) => {
        const sessionId = typeof sessionIdArg === 'string' ? sessionIdArg : '';
        if (!sessionId) return;
        this.sessionPersonas.delete(sessionId);
        this.takenOverSessions.delete(sessionId);
        this.internalPolicyMessageIds.delete(sessionId);
        for (const wsId of this.endWorkstreamsBySession(sessionId, 'session_archived')) {
          this.onWorkstreamEnded(wsId, 'session_archived');
        }
      });
      if (typeof offStop === 'function') this.disposers.push(offStop);

      const offInbox = this.ctx.on('agent/inbox/inserted', (payloadArg) => {
        const payload = (payloadArg ?? {}) as Record<string, unknown>;
        const agentObj = payload.agent as { id?: string } | undefined;
        const sessionId = agentObj?.id ?? (typeof payload.sessionId === 'string' ? payload.sessionId : '');
        if (!sessionId) return;

        const item = (payload.message ?? payload.item) as Record<string, unknown> | undefined;
        const isUserInput = item?.role === 'user' || payload.type === 'user/message';
        if (!isUserInput) return;

        const incomingId = typeof item?.id === 'string'
          ? item.id
          : (typeof payload.rpcId === 'string' ? payload.rpcId : '');
        const source = item?.source as { kind?: string } | undefined;
        if (source?.kind === 'user-approval' && (this.applyingPolicySessions.get(sessionId) ?? 0) > 0) {
          if (incomingId) {
            this.recordInternalPolicyMessageId(sessionId, incomingId);
          }
          return;
        }
        const isAutomatedSource =
          typeof source?.kind === 'string' &&
          (source.kind.startsWith(WATCHER_MESSAGE_SOURCE_PREFIX) ||
            source.kind.startsWith(HUB_MESSAGE_SOURCE_PREFIX) ||
            source.kind.startsWith(ROUTER_MESSAGE_SOURCE_PREFIX));
        const isRecoveringDispatch =
          Boolean(incomingId) && Boolean(this.recoveringDispatchIds.get(sessionId)?.has(incomingId));
        if (isRecoveringDispatch) {
          return;
        }
        const liveDeliveries = this.activeDeliveries.get(sessionId);

        if (liveDeliveries && liveDeliveries.size > 0) {
          if (incomingId && !isAutomatedSource) {
            let matchesLive = false;
            for (const entry of liveDeliveries.values()) {
              if (entry.messageId === incomingId) {
                matchesLive = true;
                break;
              }
            }
            if (!matchesLive) {
              this.takenOverSessions.add(sessionId);
              for (const entry of liveDeliveries.values()) {
                if (!entry.takenOver) {
                  entry.takenOver = true;
                  this.markReceiptTakeover(entry.receiptId);
                  this.onTakeover({
                    sessionId,
                    receiptId: entry.receiptId,
                    messageId: entry.messageId,
                    workstreamId: entry.workstreamId,
                    incomingId,
                  });
                }
              }
            }
          }
        } else if (!isAutomatedSource && ((this.recoveringSessions.get(sessionId) ?? 0) > 0 || this.listActiveWorkstreams(sessionId).length > 0)) {
          this.takenOverSessions.add(sessionId);
        }
      });
      if (typeof offInbox === 'function') this.disposers.push(offInbox);
    }

    const systemPrompt = readService<SessionBridgeContext['systemPrompt']>(this.ctx, 'systemPrompt');
    if (typeof systemPrompt?.context === 'function') {
      try {
        const disposePrompt = systemPrompt.context((agent) => this.buildDynamicContext(agent));
        if (typeof disposePrompt === 'function') this.disposers.push(disposePrompt);
      } catch {
        void 0;
      }
    }
  }

  dispose(): void {
    while (this.disposers.length > 0) {
      try {
        this.disposers.pop()?.();
      } catch (err) {
        this.logger.warn?.('[bridge] dispose hook error', err);
      }
    }
    this.activeDeliveries.clear();
    this.takenOverSessions.clear();
    this.sessionPersonas.clear();
  }

  buildDynamicContext(agent?: DshAgent | null): string {
    const sessionId = agent?.session?.id ?? agent?.id;
    if (!sessionId) return '';

    const blocks: string[] = [];
    const active = this.listActiveWorkstreams(sessionId);
    if (active.length > 0) {
      const lines = active.map(
        (w) => `- [watch=${w.id}] ${w.primary_entity_key} | mode=${w.mode} | trust=${w.trust_mode} | wakes=${w.delivery_count}/${w.max_wakeups} | expires=${w.ttl_expires_at}`,
      );
      blocks.push(`Active dsh-watcher bindings owned by THIS session (${sessionId}):\n${lines.join('\n')}`);
    }

    const meta = agent?.session?.metadata;
    const metaPersona = typeof meta?.personaId === 'string' ? meta.personaId : null;
    const metaScope = typeof meta?.personaScope === 'string' ? meta.personaScope : `session:${sessionId}`;
    const binding = this.sessionPersonas.get(sessionId) ?? (metaPersona ? { personaId: metaPersona, scope: metaScope, learningEnabled: true, preview: false } : null);

    const wardrobe = this.getWardrobe();
    if (binding && wardrobe) {
      const card = wardrobe.getDynamicCard({ personaId: binding.personaId, scope: binding.scope });
      const text = card?.promptBlock?.trim() || card?.cardMarkdown?.trim() || '';
      if (text) blocks.push(text);
    }

    return blocks.join('\n\n');
  }

  async runIsolated<T>(fn: () => Promise<T> | T): Promise<T> {
    const agents = readService<SessionBridgeContext['agents']>(this.ctx, 'agents');
    if (typeof agents?.withoutInitiator === 'function') {
      return await agents.withoutInitiator(fn);
    }
    return await fn();
  }

  isArchived(sessionId: string): boolean {
    const registry = readService<SessionBridgeContext['workspaceRegistry']>(this.ctx, 'workspaceRegistry');
    const archived = registry?.archivedSessionIds;
    if (!archived) return false;
    return archived instanceof Set ? archived.has(sessionId) : archived.includes(sessionId);
  }

  async resolveAgent(sessionId: string): Promise<{ agent?: DshAgent; error?: { code?: string; message?: string } }> {
    const controller = readService<SessionBridgeContext['sessionController']>(this.ctx, 'sessionController');
    if (!controller?.resolveAgent) {
      return { error: { code: 'session/controller-unavailable', message: 'sessionController.resolveAgent unavailable' } };
    }
    const raw = await controller.resolveAgent(sessionId);
    if (raw && typeof raw === 'object' && ('error' in raw || 'agent' in raw)) {
      return raw as { agent?: DshAgent; error?: { code?: string; message?: string } };
    }
    return { agent: raw as DshAgent };
  }

  async createRootSession(
    workspacePath: string,
    title?: string,
    metadata: CreateRootSessionMetadata = {},
  ): Promise<{ sessionId: string; agent: DshAgent }> {
    return this.runIsolated(async () => {
      const registry = readService<SessionBridgeContext['workspaceRegistry']>(this.ctx, 'workspaceRegistry');
      const controller = readService<SessionBridgeContext['sessionController']>(this.ctx, 'sessionController');
      if (!registry?.resolveByPath || !registry?.create || !controller?.create) {
        throw new Error('DSH workspaceRegistry/sessionController unavailable');
      }

      const ws = (await registry.resolveByPath(workspacePath)) ?? (await registry.create(workspacePath));
      const { sessionId } = await controller.create({
        workspaceId: ws.id,
        agentPreset: metadata.agentPreset ?? 'standard',
      });
      metadata.onSessionCreated?.(sessionId);

      const resolved = await this.resolveAgent(sessionId);
      if (resolved.error || !resolved.agent) {
        throw new Error(`resolveAgent failed after create: ${resolved.error?.code ?? resolved.error?.message ?? 'unknown'}`);
      }
      const agent = resolved.agent;

      const worktrees = readService<SessionBridgeContext['worktrees']>(this.ctx, 'worktrees');
      if (metadata.worktree && worktrees?.create) {
        await worktrees.create(agent, metadata.worktree);
      }

      const sessionTitle = readService<SessionBridgeContext['sessionTitle']>(this.ctx, 'sessionTitle');
      if (title && sessionTitle?.rename) {
        await sessionTitle.rename(agent.session, title.slice(0, 80));
      }

      if (metadata.unattendedReadOnly !== false) {
        const enforced = await this.applyReadOnlyPolicies(agent);
        if (!enforced) {
          throw new Error('read_only_enforcement_failed');
        }
      }

      const forgeSession = readService<SessionBridgeContext['forgeSession']>(this.ctx, 'forgeSession');
      if (metadata.forgePrUrl && forgeSession?.track) {
        await forgeSession.track(agent.session, metadata.forgePrUrl);
      }

      if (metadata.personaId) {
        this.bindSessionPersona(sessionId, {
          personaId: metadata.personaId,
          scope: metadata.scope ?? `session:${sessionId}`,
          learningEnabled: metadata.learningEnabled !== false,
          preview: Boolean(metadata.preview),
        });
      }

      return { sessionId, agent };
    });
  }

  private evaluateReadOnlyReadback(
    hasStateFn: boolean,
    state: { sandbox?: string; mode?: string; approval?: string } | string | null | undefined,
    hasOverrideFn: boolean,
    override: { mode?: string } | string | null | undefined,
    hasEffectivePolicyFn: boolean,
    effectivePolicy: string | null | undefined,
  ): boolean {
    let sandboxVerified = false;
    let approvalVerified = false;

    if (hasStateFn) {
      const mode = typeof state === 'string' ? state : (state?.sandbox ?? state?.mode);
      if (mode !== 'read-only') {
        this.logger.warn?.('[dsh-hub] permissionPresets.permissionState did not confirm read-only', state);
        return false;
      }
      sandboxVerified = true;
      if (state && typeof state === 'object' && 'approval' in state && state.approval !== undefined) {
        if (state.approval !== 'never') {
          this.logger.warn?.('[dsh-hub] permissionPresets.permissionState did not confirm never approval', state);
          return false;
        }
        approvalVerified = true;
      }
    }

    if (hasOverrideFn) {
      const mode = typeof override === 'string' ? override : override?.mode;
      if (mode !== 'read-only') {
        this.logger.warn?.('[dsh-hub] sandboxPolicy.overrideOf did not confirm read-only', override);
        return false;
      }
      sandboxVerified = true;
    }

    if (hasEffectivePolicyFn) {
      if (effectivePolicy !== 'never') {
        this.logger.warn?.('[dsh-hub] approval.effectivePolicy did not confirm never', effectivePolicy);
        return false;
      }
      approvalVerified = true;
    }

    if (!sandboxVerified || !approvalVerified) {
      this.logger.warn?.(
        '[dsh-hub] read-only verification unavailable: missing sandbox or approval read-back verifier',
      );
      return false;
    }
    return true;
  }

  private verifyReadOnlyStateSync(agent: DshAgent): boolean {
    if (!agent?.session) return false;
    try {
      const permissionPresets = readService<SessionBridgeContext['permissionPresets']>(
        this.ctx,
        'permissionPresets',
      );
      const sandboxPolicy = readService<SessionBridgeContext['sandboxPolicy']>(
        this.ctx,
        'sandboxPolicy',
      );
      const approval = readService<SessionBridgeContext['approval']>(this.ctx, 'approval');

      const hasStateFn = typeof permissionPresets?.permissionState === 'function';
      const hasOverrideFn = typeof sandboxPolicy?.overrideOf === 'function';
      const hasEffectivePolicyFn = typeof approval?.effectivePolicy === 'function';
      if ((!hasStateFn && !hasOverrideFn) || (!hasEffectivePolicyFn && !hasStateFn)) {
        this.logger.warn?.(
          '[dsh-hub] read-only verification unavailable: missing sandbox or approval read-back verifier',
        );
        return false;
      }

      const suppressAsyncRejection = (value: unknown): boolean => {
        if (
          value !== null &&
          (typeof value === 'object' || typeof value === 'function') &&
          typeof (value as { then?: unknown }).then === 'function'
        ) {
          (value as PromiseLike<unknown>).then(undefined, () => {});
          return true;
        }
        return false;
      };

      let state: unknown;
      let override: unknown;
      let effective: unknown;
      let anyAsync = false;
      if (hasStateFn) {
        state = permissionPresets!.permissionState!(agent.session);
        if (suppressAsyncRejection(state)) anyAsync = true;
      }
      if (hasOverrideFn) {
        override = sandboxPolicy!.overrideOf!(agent.session);
        if (suppressAsyncRejection(override)) anyAsync = true;
      }
      if (hasEffectivePolicyFn) {
        effective = approval!.effectivePolicy!(agent.session);
        if (suppressAsyncRejection(effective)) anyAsync = true;
      }
      if (anyAsync) {
        this.logger.warn?.(
          '[dsh-hub] read-only verification requires synchronous read-back verifiers',
        );
        return false;
      }
      return this.evaluateReadOnlyReadback(
        hasStateFn,
        state as { sandbox?: string; mode?: string; approval?: string } | string | null | undefined,
        hasOverrideFn,
        override as { mode?: string } | string | null | undefined,
        hasEffectivePolicyFn,
        effective as string | null | undefined,
      );
    } catch (err) {
      this.logger.warn?.('[dsh-hub] read-only verification failed', err);
      return false;
    }
  }

  private async applyReadOnlyPolicies(agent: DshAgent): Promise<boolean> {
    if (!agent?.session) return false;
    const policyKeys = Array.from(
      new Set(
        [agent.id, agent.session?.id].filter(
          (value): value is string => typeof value === 'string' && value.length > 0,
        ),
      ),
    );
    const existingIds = new Set<string>();
    try {
      for (const item of agent.inbox?.nextTurn ?? []) {
        if (typeof item?.id === 'string' && item.id) existingIds.add(item.id);
      }
    } catch {
      void 0;
    }
    for (const key of policyKeys) {
      this.applyingPolicySessions.set(key, (this.applyingPolicySessions.get(key) ?? 0) + 1);
    }
    try {
      const permissionPresets = readService<SessionBridgeContext['permissionPresets']>(
        this.ctx,
        'permissionPresets',
      );
      const approval = readService<SessionBridgeContext['approval']>(this.ctx, 'approval');

      if (typeof permissionPresets?.set !== 'function' || typeof approval?.setPolicy !== 'function') {
        this.logger.warn?.(
          '[dsh-hub] read-only enforcement unavailable: missing permissionPresets.set or approval.setPolicy',
        );
        return false;
      }

      const presetResult = await permissionPresets.set(agent.session, 'read-only');
      if (presetResult === false) {
        this.logger.warn?.('[dsh-hub] permissionPresets.set returned false');
        return false;
      }
      const approvalResult = await approval.setPolicy(agent, 'never');
      try {
        for (const item of agent.inbox?.nextTurn ?? []) {
          const id = typeof item?.id === 'string' ? item.id : '';
          const src = item?.source as { kind?: string } | undefined;
          if (id && !existingIds.has(id) && src?.kind === 'user-approval') {
            for (const key of policyKeys) {
              this.recordInternalPolicyMessageId(key, id);
            }
          }
        }
      } catch {
        void 0;
      }
      if (approvalResult === false) {
        this.logger.warn?.('[dsh-hub] approval.setPolicy returned false');
        return false;
      }
      return this.verifyReadOnlyStateSync(agent);
    } catch (err) {
      this.logger.warn?.('[dsh-hub] read-only enforcement failed', err);
      return false;
    } finally {
      for (const key of policyKeys) {
        const next = (this.applyingPolicySessions.get(key) ?? 1) - 1;
        if (next <= 0) {
          this.applyingPolicySessions.delete(key);
        } else {
          this.applyingPolicySessions.set(key, next);
        }
      }
    }
  }

  async enforceReadOnlySession(sessionId: string): Promise<boolean> {
    return this.runIsolated(async () => {
      if (!sessionId || this.isArchived(sessionId)) return false;
      const resolved = await this.resolveAgent(sessionId);
      if (resolved.error || !resolved.agent) return false;
      return this.applyReadOnlyPolicies(resolved.agent);
    });
  }

  async deliverToSession(sessionId: string, payload: WakeupPayload): Promise<SessionDeliveryResult> {
    return this.withBridgeSessionLock(sessionId, () =>
      this.runIsolated(async () => {
        if (this.isArchived(sessionId)) {
          if (payload.workstreamId) this.endWorkstream(payload.workstreamId, 'session_archived');
          return { ok: false, reason: 'session_archived' };
        }
        if (this.isSessionQuarantined(sessionId)) {
          return { ok: false, reason: 'session_quarantined_orphan_isolation' };
        }

        const resolved = await this.resolveAgent(sessionId);
        if (resolved.error || !resolved.agent) {
          const code = resolved.error?.code ?? 'unknown';
          if (payload.workstreamId && (code === 'session/not-found' || code === 'session/agent-busy')) {
            this.endWorkstream(payload.workstreamId, 'session_missing');
          }
          return { ok: false, reason: code, retryable: code === 'session/writer-held' };
        }

        const agent = resolved.agent;
        let requireReadOnly = Boolean(payload.requireReadOnly || payload.shouldRequireReadOnly?.());
        if (requireReadOnly) {
          const enforced = await this.applyReadOnlyPolicies(agent);
          if (!enforced) {
            return { ok: false, reason: 'read_only_enforcement_failed' };
          }
        }
        const wasBusy = isAdmissionBusy(agent);
        const existingPersona = this.sessionPersonas.get(sessionId);
        const personaId = payload.personaId ?? existingPersona?.personaId ?? null;
        const scope = payload.scope ?? existingPersona?.scope ?? payload.workstreamKey ?? `session:${sessionId}`;
        const preview = Boolean(payload.preview || existingPersona?.preview);
        const learningEnabled = payload.learningEnabled !== false && existingPersona?.learningEnabled !== false;

        if (personaId) {
          this.bindSessionPersona(sessionId, { personaId, scope, learningEnabled, preview });
        }

        if (this.isSessionQuarantined(sessionId)) {
          return { ok: false, reason: 'session_quarantined_orphan_isolation' };
        }
        if (payload.shouldRequireReadOnly?.()) {
          requireReadOnly = true;
        }
        if (requireReadOnly && !this.verifyReadOnlyStateSync(agent)) {
          return { ok: false, reason: 'read_only_enforcement_failed' };
        }

        const effectivePayload: WakeupPayload = requireReadOnly
          ? {
              ...payload,
              requireReadOnly: true,
              tier: payload.tier === 'autonomous' ? 'triage' : payload.tier,
            }
          : payload;
        const message = createWatcherMessage(effectivePayload.text, { ...effectivePayload, personaId, scope });
        const receiptId = this.insertReceipt(effectivePayload, sessionId, message.id);
        const activeEntry: ActiveDelivery = {
          receiptId,
          messageId: message.id,
          workstreamId: effectivePayload.workstreamId,
          takenOver: false,
        };
        this.addActiveDelivery(sessionId, activeEntry);

        const mode: DeliveryMode = effectivePayload.trust === 'owner'
          ? (effectivePayload.deliveryMode ?? 'followup')
          : (effectivePayload.deliveryMode === 'inject' ? 'inject' : 'followup');

        if (mode === 'inject' && typeof agent.inject === 'function') {
          agent.inject(message);
        } else if (mode === 'steer' && typeof agent.steer === 'function') {
          agent.steer(message);
        } else {
          agent.followup?.(message);
        }

        const idlePromise = typeof agent.whenIdle === 'function' ? Promise.resolve(agent.whenIdle()) : Promise.resolve();
        const sessions = readService<SessionBridgeContext['sessions']>(this.ctx, 'sessions');
        const flushed = sessions?.flush ? await sessions.flush(agent.session) : true;
        if (!flushed) {
          this.removeActiveDelivery(sessionId, receiptId);
          this.updateReceiptState(receiptId, 'uncertain', 'sessions.flush returned false', true);
          return { ok: false, reason: 'flush_failed', receiptId };
        }

        this.updateReceiptState(receiptId, 'in_flight', undefined, true);

        const settlement = idlePromise
          .then(async () => {
            this.removeActiveDelivery(sessionId, receiptId);
            if (!activeEntry.takenOver) {
              const updated = this.updateReceiptState(receiptId, 'delivered', undefined, true);
              if (updated && payload.workstreamId) this.markWorkstreamTurnSettled(payload.workstreamId);
              if (updated) {
                await this.recordPostTurnPreference(agent, sessionId, receiptId, payload, personaId, scope, preview, learningEnabled);
              }
            }
            this.onTurnSettled({
              sessionId,
              receiptId,
              messageId: message.id,
              workstreamId: payload.workstreamId,
              takenOver: activeEntry.takenOver,
            });
          })
          .catch((err: unknown) => {
            this.removeActiveDelivery(sessionId, receiptId);
            const msg = err instanceof Error ? err.message : String(err);
            this.updateReceiptState(receiptId, 'failed', msg, true);
          });

        return { ok: true, receiptId, messageId: message.id, wasBusy, settlement };
      }),
    );
  }

  recoverOutstandingDeliveries(): Promise<{ recovered: number; markedUncertain: number }> {
    if (this.activeRecoveryPromise) {
      return this.activeRecoveryPromise;
    }
    const run = this.executeRecoverOutstandingDeliveries().finally(() => {
      if (this.activeRecoveryPromise === run) {
        this.activeRecoveryPromise = null;
      }
    });
    this.activeRecoveryPromise = run;
    return run;
  }

  private async executeRecoverOutstandingDeliveries(): Promise<{ recovered: number; markedUncertain: number }> {
    const open = this.listOpenReceipts();
    if (open.length === 0) return { recovered: 0, markedUncertain: 0 };

    const grouped = new Map<string, OpenReceiptRow[]>();
    for (const receipt of open) {
      const list = grouped.get(receipt.session_id) ?? [];
      list.push(receipt);
      grouped.set(receipt.session_id, list);
    }

    let recovered = 0;
    let markedUncertain = 0;

    const groupedEntries = Array.from(grouped.entries());
    for (const [sessionId] of groupedEntries) {
      this.recoveringSessions.set(sessionId, (this.recoveringSessions.get(sessionId) ?? 0) + 1);
    }

    const results = await Promise.allSettled(
      groupedEntries.map(([sessionId, batch]) => {
        let activeBatch = batch;
        let resolvedAgent: DshAgent | null = null;
        const dispatchedMessageIds = new Set<string>();
        const dispatchedReceiptIds = new Set<string>();
        let lastDispatchedReceiptId: string | undefined;

        return this.withBridgeSessionLock(
          sessionId,
          async () => {
            try {
              await this.runIsolated(async () => {
                activeBatch = this.filterStillOpenReceipts(batch);
                if (activeBatch.length === 0) return;

                if (this.isArchived(sessionId)) {
                  for (const receipt of activeBatch) {
                    this.updateReceiptState(receipt.id, 'failed', 'session_archived_during_restart');
                  }
                  return;
                }
                if (this.isSessionQuarantined(sessionId)) {
                  for (const receipt of activeBatch) {
                    this.updateReceiptState(receipt.id, 'uncertain', 'orphan_isolation_session_quarantined');
                    markedUncertain += 1;
                  }
                  return;
                }
                let resolved: { agent?: DshAgent; error?: { code?: string; message?: string } };
                try {
                  resolved = await this.resolveAgent(sessionId);
                } catch {
                  resolved = { error: { code: 'resolve_threw' } };
                }
                if (resolved.error || !resolved.agent) {
                  const code = resolved.error?.code ?? 'resolve_failed';
                  const shouldQuarantine = code !== 'session/not-found';
                  if (shouldQuarantine) {
                    this.quarantineSession(sessionId, activeBatch[0]?.id);
                  }
                  const reason = shouldQuarantine ? `orphan_isolation_resolve_failed:${code}` : code;
                  for (const receipt of activeBatch) {
                    this.updateReceiptState(receipt.id, 'uncertain', reason);
                    markedUncertain += 1;
                  }
                  return;
                }
                const agent = resolved.agent;
                resolvedAgent = agent;
                const orphanEntries: Array<{ receipt: OpenReceiptRow; orphan: { id?: string; [key: string]: unknown } }> = [];
                for (const receipt of activeBatch) {
                  const orphan = agent.inbox?.nextTurn?.find((item) => item?.id === receipt.message_id);
                  if (orphan) {
                    orphanEntries.push({ receipt, orphan });
                  } else {
                    this.updateReceiptState(receipt.id, 'uncertain', 'process_restarted_mid_flight');
                    markedUncertain += 1;
                  }
                }
                if (orphanEntries.length === 0) return;

                if (this.isTakenOver(sessionId) || isAdmissionBusy(agent)) {
                  const reason = this.isTakenOver(sessionId)
                    ? 'orphan_isolation_session_taken_over'
                    : 'orphan_isolation_session_busy';
                  this.quarantineSession(sessionId, orphanEntries[0]?.receipt.id);
                  for (const entry of orphanEntries) {
                    this.updateReceiptState(entry.receipt.id, 'uncertain', reason);
                    markedUncertain += 1;
                  }
                  return;
                }

                const sessions = readService<SessionBridgeContext['sessions']>(this.ctx, 'sessions');
                if (typeof agent.inbox?.remove !== 'function' || typeof sessions?.flush !== 'function') {
                  this.quarantineSession(sessionId, orphanEntries[0]?.receipt.id);
                  for (const entry of orphanEntries) {
                    this.updateReceiptState(entry.receipt.id, 'uncertain', 'orphan_isolation_unavailable');
                    markedUncertain += 1;
                  }
                  return;
                }

                for (const entry of orphanEntries) {
                  let removed = false;
                  try {
                    const removeResult = await agent.inbox.remove(entry.receipt.message_id);
                    const stillPresent = Boolean(
                      agent.inbox.nextTurn?.some((item) => item?.id === entry.receipt.message_id),
                    );
                    removed = removeResult !== false && !stillPresent;
                  } catch {
                    removed = false;
                  }
                  if (!removed) {
                    this.quarantineSession(sessionId, entry.receipt.id);
                    for (const other of orphanEntries) {
                      const reason =
                        other.receipt.id === entry.receipt.id
                          ? 'orphan_isolation_remove_unconfirmed'
                          : 'orphan_isolation_session_quarantined';
                      this.updateReceiptState(other.receipt.id, 'uncertain', reason);
                      markedUncertain += 1;
                    }
                    return;
                  }
                }

                let flushed = false;
                try {
                  flushed = Boolean(await sessions.flush(agent.session));
                } catch {
                  flushed = false;
                }
                if (!flushed) {
                  this.quarantineSession(sessionId, orphanEntries[0]?.receipt.id);
                  for (const entry of orphanEntries) {
                    this.updateReceiptState(entry.receipt.id, 'uncertain', 'orphan_isolation_flush_failed');
                    markedUncertain += 1;
                  }
                  return;
                }

                let batchRequiresReadOnly = orphanEntries.some((entry) =>
                  this.isReceiptReadOnlyRequired(entry.receipt),
                );
                let readOnlyApplied = false;
                if (batchRequiresReadOnly) {
                  const enforced = await this.applyReadOnlyPolicies(agent);
                  if (!enforced || !this.verifyReadOnlyStateSync(agent)) {
                    this.quarantineSession(sessionId, orphanEntries[0]?.receipt.id);
                    for (const entry of orphanEntries) {
                      this.updateReceiptState(entry.receipt.id, 'failed', 'read_only_enforcement_failed');
                    }
                    return;
                  }
                  readOnlyApplied = true;
                }

                if (this.isSessionQuarantined(sessionId) || this.isTakenOver(sessionId) || isAdmissionBusy(agent)) {
                  const reason = this.isSessionQuarantined(sessionId)
                    ? 'orphan_isolation_session_quarantined'
                    : this.isTakenOver(sessionId)
                      ? 'orphan_isolation_session_taken_over'
                      : 'orphan_isolation_session_busy';
                  this.quarantineSession(sessionId, orphanEntries[0]?.receipt.id);
                  for (const entry of orphanEntries) {
                    this.updateReceiptState(entry.receipt.id, 'uncertain', reason);
                    markedUncertain += 1;
                  }
                  return;
                }

                if (typeof agent.followup !== 'function') {
                  this.quarantineSession(sessionId, orphanEntries[0]?.receipt.id);
                  for (const entry of orphanEntries) {
                    this.updateReceiptState(entry.receipt.id, 'uncertain', 'orphan_isolation_followup_unavailable');
                    markedUncertain += 1;
                  }
                  return;
                }

                for (let idx = 0; idx < orphanEntries.length; idx += 1) {
                  const { receipt, orphan } = orphanEntries[idx]!;
                  if (this.isSessionQuarantined(sessionId)) {
                    for (let rem = idx; rem < orphanEntries.length; rem += 1) {
                      this.updateReceiptState(
                        orphanEntries[rem]!.receipt.id,
                        'uncertain',
                        'orphan_isolation_session_quarantined',
                      );
                      markedUncertain += 1;
                    }
                    return;
                  }
                  const itemNeedsReadOnly = batchRequiresReadOnly || this.isReceiptReadOnlyRequired(receipt);
                  if (itemNeedsReadOnly) {
                    batchRequiresReadOnly = true;
                    if (!readOnlyApplied) {
                      const enforced = await this.applyReadOnlyPolicies(agent);
                      if (!enforced || !this.verifyReadOnlyStateSync(agent)) {
                        this.quarantineSession(sessionId, receipt.id);
                        for (let rem = idx; rem < orphanEntries.length; rem += 1) {
                          this.updateReceiptState(
                            orphanEntries[rem]!.receipt.id,
                            'failed',
                            'read_only_enforcement_failed',
                          );
                        }
                        return;
                      }
                      if (this.isSessionQuarantined(sessionId)) {
                        for (let rem = idx; rem < orphanEntries.length; rem += 1) {
                          this.updateReceiptState(
                            orphanEntries[rem]!.receipt.id,
                            'uncertain',
                            'orphan_isolation_session_quarantined',
                          );
                          markedUncertain += 1;
                        }
                        return;
                      }
                      readOnlyApplied = true;
                    } else if (!this.verifyReadOnlyStateSync(agent)) {
                      this.quarantineSession(sessionId, receipt.id);
                      for (let rem = idx; rem < orphanEntries.length; rem += 1) {
                        this.updateReceiptState(
                          orphanEntries[rem]!.receipt.id,
                          'failed',
                          'read_only_enforcement_failed',
                        );
                      }
                      return;
                    }
                  }
                  const hasForeignNextTurn = this.hasForeignInboxMessage(
                    sessionId,
                    agent.inbox?.nextTurn,
                    dispatchedMessageIds,
                  );
                  if (
                    this.isTakenOver(sessionId) ||
                    hasForeignNextTurn ||
                    (dispatchedMessageIds.size === 0 && isAdmissionBusy(agent))
                  ) {
                    const busyReason =
                      this.isTakenOver(sessionId) || hasForeignNextTurn
                        ? 'orphan_isolation_session_taken_over'
                        : 'orphan_isolation_session_busy';
                    this.quarantineSession(sessionId, receipt.id);
                    for (let rem = idx; rem < orphanEntries.length; rem += 1) {
                      this.updateReceiptState(orphanEntries[rem]!.receipt.id, 'uncertain', busyReason);
                      markedUncertain += 1;
                    }
                    return;
                  }
                  try {
                    let recIds = this.recoveringDispatchIds.get(sessionId);
                    if (!recIds) {
                      recIds = new Set<string>();
                      this.recoveringDispatchIds.set(sessionId, recIds);
                    }
                    recIds.add(receipt.message_id);
                    const res: unknown = agent.followup(orphan);
                    if (
                      res &&
                      (typeof res === 'object' || typeof res === 'function') &&
                      typeof (res as PromiseLike<unknown>).then === 'function'
                    ) {
                      await res;
                    }
                    dispatchedMessageIds.add(receipt.message_id);
                  } catch {
                    this.recoveringDispatchIds.get(sessionId)?.delete(receipt.message_id);
                    this.quarantineSession(sessionId, receipt.id);
                    for (let rem = idx; rem < orphanEntries.length; rem += 1) {
                      this.updateReceiptState(
                        orphanEntries[rem]!.receipt.id,
                        'uncertain',
                        'orphan_isolation_followup_failed',
                      );
                      markedUncertain += 1;
                    }
                    return;
                  }
                  let postFlushed = false;
                  try {
                    postFlushed = Boolean(await sessions.flush(agent.session));
                  } catch {
                    postFlushed = false;
                  }
                  if (!postFlushed) {
                    this.quarantineSession(sessionId, receipt.id);
                    for (let rem = idx; rem < orphanEntries.length; rem += 1) {
                      this.updateReceiptState(
                        orphanEntries[rem]!.receipt.id,
                        'uncertain',
                        'orphan_isolation_post_flush_failed',
                      );
                      markedUncertain += 1;
                    }
                    return;
                  }
                  dispatchedReceiptIds.add(receipt.id);
                  this.recoveredReceiptIds.add(receipt.id);
                  lastDispatchedReceiptId = receipt.id;
                  recovered += 1;
                }
              });
            } catch (err) {
              this.logger.warn?.('[dsh-hub] recovery failed unexpectedly; quarantining session', err);
              const remainingOpen = this.filterStillOpenReceipts(activeBatch).filter(
                (receipt) => !dispatchedReceiptIds.has(receipt.id),
              );
              this.quarantineSession(sessionId, remainingOpen[0]?.id ?? lastDispatchedReceiptId ?? activeBatch[0]?.id);
              for (const receipt of remainingOpen) {
                this.updateReceiptState(receipt.id, 'uncertain', 'orphan_isolation_recovery_error');
                markedUncertain += 1;
              }
            }
          },
          () => {
            const fallbackId = lastDispatchedReceiptId ?? activeBatch[0]?.id;
            if (this.isTakenOver(sessionId)) {
              this.quarantineSession(sessionId, fallbackId);
              return;
            }
            if (dispatchedMessageIds.size > 0) {
              let hasForeign = false;
              try {
                hasForeign = this.hasForeignInboxMessage(
                  sessionId,
                  resolvedAgent?.inbox?.nextTurn,
                  dispatchedMessageIds,
                );
              } catch (err) {
                this.quarantineSession(sessionId, fallbackId);
                throw err;
              }
              if (hasForeign) {
                this.quarantineSession(sessionId, fallbackId);
              }
            }
          },
        ).finally(() => {
          const remaining = (this.recoveringSessions.get(sessionId) ?? 1) - 1;
          if (remaining <= 0) {
            this.recoveringSessions.delete(sessionId);
            this.recoveringDispatchIds.delete(sessionId);
          } else {
            this.recoveringSessions.set(sessionId, remaining);
          }
        });
      }),
    );

    const firstRejected = results.find(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    );
    if (firstRejected) {
      throw firstRejected.reason;
    }

    return { recovered, markedUncertain };
  }

  private async recordPostTurnPreference(
    agent: DshAgent,
    sessionId: string,
    receiptId: string,
    payload: WakeupPayload,
    personaId: string | null,
    scope: string,
    preview: boolean,
    learningEnabled: boolean,
  ): Promise<void> {
    const wardrobe = this.getWardrobe();
    if (preview || !learningEnabled || !personaId || !wardrobe) return;
    try {
      const persona = wardrobe.get(personaId);
      if (persona && !persona.learning) return;
    } catch {
      return;
    }

    try {
      const extracted = payload.preferenceExtractor
        ? await payload.preferenceExtractor({ agent, sessionId, receiptId, text: payload.text })
        : null;
      if (extracted === false) return;
      const memories = extracted?.memories ?? payload.memories ?? [];
      if (memories.length === 0) return;

      wardrobe.recordTurnPreference({
        personaId,
        scope,
        eventSeq: extracted?.eventSeq ?? Date.now(),
        sender: extracted?.sender ?? payload.sender ?? payload.source ?? 'hub',
        sourceText: payload.text,
        memories,
      });
    } catch (err) {
      this.logger.warn?.('[bridge] post-turn wardrobe learning failed', err);
    }
  }

  private listActiveWorkstreams(sessionId: string): WorkstreamRow[] {
    if (!this.db) return [];
    return this.db.db
      .prepare(
        `SELECT id, primary_entity_key, mode, trust_mode, delivery_count, max_wakeups, ttl_expires_at
         FROM workstreams WHERE session_id = ? AND status IN ('active', 'awaiting_agent')`,
      )
      .all(sessionId) as unknown as WorkstreamRow[];
  }

  private endWorkstream(workstreamId: string, reason: string): void {
    if (!this.db) return;
    const now = new Date().toISOString();
    this.db.db
      .prepare("UPDATE workstreams SET status = 'ended', end_reason = ?, updated_at = ? WHERE id = ?")
      .run(reason, now, workstreamId);
  }

  private endWorkstreamsBySession(sessionId: string, reason: string): string[] {
    if (!this.db) return [];
    const rows = this.db.db
      .prepare("SELECT id FROM workstreams WHERE session_id = ? AND status != 'ended'")
      .all(sessionId) as unknown as Array<{ id: string }>;
    if (rows.length === 0) return [];
    const now = new Date().toISOString();
    this.db.db
      .prepare("UPDATE workstreams SET status = 'ended', end_reason = ?, updated_at = ? WHERE session_id = ? AND status != 'ended'")
      .run(reason, now, sessionId);
    return rows.map((r) => r.id);
  }

  private insertReceipt(payload: WakeupPayload, sessionId: string, messageId: string): string {
    const id = randomUUID();
    if (!this.db || !payload.workstreamId) return id;
    const now = new Date().toISOString();
    const trustMode = payload.tier === 'autonomous' && !payload.requireReadOnly ? 'autonomous' : 'triage';
    this.db.db
      .prepare(
        `INSERT INTO delivery_receipts
         (id, workstream_id, session_id, message_id, event_ids_json, trust_mode, state, delivered_at)
         VALUES (?, ?, ?, ?, ?, ?, 'queued', ?)`,
      )
      .run(id, payload.workstreamId, sessionId, messageId, JSON.stringify(payload.eventIds ?? []), trustMode, now);
    return id;
  }

  private updateReceiptState(
    receiptId: string,
    state: DeliveryState,
    error?: string,
    onlyIfOpen = false,
  ): boolean {
    if (!this.db) return true;
    const settledAt = state === 'delivered' || state === 'failed' || state === 'uncertain' || state === 'suppressed_takeover'
      ? new Date().toISOString()
      : null;
    const sql = onlyIfOpen
      ? "UPDATE delivery_receipts SET state = ?, error = COALESCE(?, error), settled_at = COALESCE(?, settled_at) WHERE id = ? AND state IN ('queued', 'in_flight')"
      : 'UPDATE delivery_receipts SET state = ?, error = COALESCE(?, error), settled_at = COALESCE(?, settled_at) WHERE id = ?';
    const res = this.db.db.prepare(sql).run(state, error ?? null, settledAt, receiptId);
    return Number(res.changes) > 0;
  }

  private markReceiptTakeover(receiptId: string): void {
    if (!this.db) return;
    const now = new Date().toISOString();
    this.db.db
      .prepare("UPDATE delivery_receipts SET manual_takeover = 1, state = 'suppressed_takeover', settled_at = ? WHERE id = ? AND state IN ('queued', 'in_flight')")
      .run(now, receiptId);
  }

  private markWorkstreamTurnSettled(workstreamId: string): void {
    if (!this.db) return;
    const now = new Date().toISOString();
    this.db.db
      .prepare(
        `UPDATE workstreams
         SET delivery_count = delivery_count + 1,
             last_wakeup_at = ?,
             status = CASE WHEN mode = 'once' OR delivery_count + 1 >= max_wakeups THEN 'ended' ELSE 'active' END,
             updated_at = ?
         WHERE id = ?`,
      )
      .run(now, now, workstreamId);
  }

  private async withBridgeSessionLock<T>(
    sessionId: string,
    fn: () => Promise<T>,
    onBeforeUnlock?: () => void,
  ): Promise<T> {
    const key = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (!key) {
      try {
        return await fn();
      } finally {
        onBeforeUnlock?.();
      }
    }
    const prev = this.bridgeSessionLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.then(() => current);
    this.bridgeSessionLocks.set(key, chained);
    await prev;
    try {
      return await fn();
    } finally {
      try {
        onBeforeUnlock?.();
      } finally {
        release();
        if (this.bridgeSessionLocks.get(key) === chained) {
          this.bridgeSessionLocks.delete(key);
        }
      }
    }
  }

  private quarantineSession(sessionId: string, fallbackReceiptId?: string): void {
    if (!sessionId) return;
    this.quarantinedSessions.add(sessionId);
    if (!this.db) return;
    try {
      const raw = this.db.getMeta('quarantined_sessions', '{}');
      const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      const map = parsed && typeof parsed === 'object' ? { ...parsed } : {};
      if (map[sessionId] !== true) {
        map[sessionId] = true;
        this.db.setMeta('quarantined_sessions', JSON.stringify(map));
      }
      return;
    } catch (metaErr) {
      let targetReceiptId = fallbackReceiptId;
      try {
        if (!targetReceiptId) {
          const latest = this.db.db
            .prepare(
              `SELECT id FROM delivery_receipts
               WHERE session_id = ?
               ORDER BY delivered_at DESC, rowid DESC
               LIMIT 1`,
            )
            .get(sessionId) as { id?: string } | undefined;
          targetReceiptId = latest?.id;
        }
        if (targetReceiptId) {
          const now = new Date().toISOString();
          const res = this.db.db
            .prepare(
              `UPDATE delivery_receipts
               SET state = 'uncertain',
                   error = 'orphan_isolation_quarantine_persist_failed',
                   settled_at = COALESCE(settled_at, ?)
               WHERE id = ?`,
            )
            .run(now, targetReceiptId);
          if (Number(res.changes) > 0) {
            return;
          }
        }
      } catch {
        throw metaErr;
      }
      throw metaErr;
    }
  }

  private isSessionQuarantined(sessionId: string): boolean {
    if (!sessionId) return false;
    if (this.quarantinedSessions.has(sessionId)) return true;
    if (!this.db) return false;
    try {
      const raw = this.db.getMeta('quarantined_sessions', '{}');
      const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      if (
        parsed &&
        typeof parsed === 'object' &&
        Object.prototype.hasOwnProperty.call(parsed, sessionId) &&
        parsed[sessionId] === true
      ) {
        this.quarantinedSessions.add(sessionId);
        return true;
      }
    } catch {
      void 0;
    }
    const row = this.db.db
      .prepare(
        `SELECT 1 AS q FROM delivery_receipts
         WHERE session_id = ?
           AND (
             (state = 'uncertain' AND error LIKE 'orphan_isolation%')
             OR (state = 'failed' AND error = 'read_only_enforcement_failed')
           )
         LIMIT 1`,
      )
      .get(sessionId) as { q?: number } | undefined;
    if (row?.q) {
      this.quarantinedSessions.add(sessionId);
      return true;
    }
    return false;
  }

  private isReceiptReadOnlyRequired(receipt: OpenReceiptRow): boolean {
    if (receipt.trust_mode !== 'autonomous') return true;
    if (!this.db) return true;
    const wsRow = this.db.db
      .prepare(
        `SELECT 1 AS downgraded FROM workstreams
         WHERE trust_mode != 'autonomous'
           AND (id = ? OR session_id = ?)
         LIMIT 1`,
      )
      .get(receipt.workstream_id, receipt.session_id) as { downgraded?: number } | undefined;
    if (wsRow?.downgraded) return true;
    const subRows = this.db.db
      .prepare(
        `SELECT metadata_json FROM thread_subscriptions
         WHERE status = 'active' AND session_id = ?`,
      )
      .all(receipt.session_id) as Array<{ metadata_json?: string }>;
    for (const subRow of subRows) {
      try {
        const meta = subRow.metadata_json
          ? (JSON.parse(subRow.metadata_json) as Record<string, unknown>)
          : {};
        if (meta.downgraded === true) return true;
      } catch {
        continue;
      }
    }
    try {
      const rawCaps = this.db.getMeta('restricted_session_caps', '{}');
      const caps = rawCaps ? (JSON.parse(rawCaps) as Record<string, unknown>) : {};
      if (caps && typeof caps === 'object' && Object.prototype.hasOwnProperty.call(caps, receipt.session_id)) {
        return true;
      }
    } catch {
      return true;
    }
    return false;
  }

  private addActiveDelivery(sessionId: string, entry: ActiveDelivery): void {
    let map = this.activeDeliveries.get(sessionId);
    if (!map) {
      map = new Map<string, ActiveDelivery>();
      this.activeDeliveries.set(sessionId, map);
    }
    map.set(entry.receiptId, entry);
  }

  private removeActiveDelivery(sessionId: string, receiptId: string): void {
    const map = this.activeDeliveries.get(sessionId);
    if (!map) return;
    map.delete(receiptId);
    if (map.size === 0) {
      this.activeDeliveries.delete(sessionId);
    }
  }

  private recordInternalPolicyMessageId(sessionId: string, messageId: string): void {
    if (!sessionId || !messageId) return;
    let ids = this.internalPolicyMessageIds.get(sessionId);
    if (!ids) {
      ids = new Set<string>();
      this.internalPolicyMessageIds.set(sessionId, ids);
    }
    ids.add(messageId);
  }

  private hasForeignInboxMessage(
    sessionId: string,
    nextTurn: Array<{ id?: string; [key: string]: unknown }> | undefined,
    dispatchedMessageIds: Set<string>,
  ): boolean {
    const internalIds = this.internalPolicyMessageIds.get(sessionId);
    return (nextTurn ?? []).some((m) => {
      const id = m?.id ? String(m.id) : '';
      if (!id) return true;
      return !dispatchedMessageIds.has(id) && !internalIds?.has(id);
    });
  }

  private isActiveDeliveryReceipt(receiptId: string): boolean {
    for (const sessionMap of this.activeDeliveries.values()) {
      if (sessionMap.has(receiptId)) return true;
    }
    return false;
  }

  private filterStillOpenReceipts(batch: OpenReceiptRow[]): OpenReceiptRow[] {
    if (!this.db || batch.length === 0) {
      return batch.filter(
        (receipt) =>
          !this.recoveredReceiptIds.has(receipt.id) && !this.isActiveDeliveryReceipt(receipt.id),
      );
    }
    const stmt = this.db.db.prepare(
      "SELECT 1 AS open FROM delivery_receipts WHERE id = ? AND state IN ('queued', 'in_flight') LIMIT 1",
    );
    return batch.filter(
      (receipt) =>
        !this.recoveredReceiptIds.has(receipt.id) &&
        !this.isActiveDeliveryReceipt(receipt.id) &&
        Boolean((stmt.get(receipt.id) as { open?: number } | undefined)?.open),
    );
  }

  private listOpenReceipts(): OpenReceiptRow[] {
    if (!this.db) return [];
    const rows = this.db.db
      .prepare(
        "SELECT id, workstream_id, session_id, message_id, trust_mode FROM delivery_receipts WHERE state IN ('queued', 'in_flight')",
      )
      .all() as unknown as OpenReceiptRow[];
    return rows.filter(
      (receipt) =>
        !this.recoveredReceiptIds.has(receipt.id) && !this.isActiveDeliveryReceipt(receipt.id),
    );
  }
}

export function createSessionBridge(
  ctx: SessionBridgeContext,
  db?: WatcherDb | null,
  wardrobe?: PersonaWardrobe | null,
  deps?: Omit<SessionBridgeDeps, 'db' | 'wardrobe'>,
): SessionBridge {
  return new SessionBridge(ctx, { ...deps, db, wardrobe });
}

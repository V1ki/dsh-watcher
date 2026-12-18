import type {
  ActionTier,
  DynamicPersonaCard,
  HubService,
  NormalizedEvent,
  PosteriorHandlerConfig,
  ResolvedEntityContext,
  RoutingRule,
  SinkInvokeInput,
  SinkInvokeResult,
  ThreadSubscription,
  ToolExecutionContext,
  WorkstreamRecord,
} from './contracts.js';

export type { ToolExecutionContext } from './contracts.js';

export interface PosteriorToolDefinition {
  name: string;
  description: string;
  isConcurrencySafe?: () => boolean;
  parameters?: Record<string, unknown>;
  inputSchema: Record<string, unknown>;
  output?: {
    schema: Record<string, unknown>;
    render: (args: unknown, value: unknown) => Array<{ type: string; text: string }>;
  };
  execute: (args: Record<string, unknown>, exec?: ToolExecutionContext) => Promise<unknown>;
}

export interface PosteriorToolRegistrationOptions {
  when?: (context: { agent?: ToolExecutionContext['agent'] }) => boolean;
}

export interface PosteriorCommandDefinition {
  name: string;
  description: string;
  execute: (argsText?: string, cmdCtx?: { sessionId?: string }) => Promise<string>;
}

export interface PosteriorContext {
  get?: (name: string) => unknown;
  tools?: {
    register?: (
      def: PosteriorToolDefinition,
      options?: PosteriorToolRegistrationOptions,
    ) => (() => void) | void;
  };
  commands?: { register?: (def: PosteriorCommandDefinition) => (() => void) | void };
}

export interface WorkstreamUpdatePatch {
  mode?: 'once' | 'repeat';
  maxWakeups?: number;
  ttlHours?: number;
  paused?: boolean;
}

export interface PosteriorWatcherHandle extends Pick<HubService, 'listWorkstreams' | 'listDrafts' | 'getStatus' | 'invokeSink'> {
  db?: HubService['db'];
  resolveSessionPrincipal?: HubService['resolveSessionPrincipal'];
  updateWorkstream?: (id: string, patch: WorkstreamUpdatePatch) => WorkstreamRecord | null;
  cancelWorkstream?: (id: string, reason?: string) => boolean;
}

export interface EffectiveTierResult {
  tier: ActionTier;
  downgradeReason: string | null;
}

export interface WakeupPromptInput {
  workstream: WorkstreamRecord;
  events: NormalizedEvent[];
  resolvedEntity?: ResolvedEntityContext | null;
  handler?: PosteriorHandlerConfig | null;
  tier: ActionTier;
  personaCard?: DynamicPersonaCard | string | null;
}

export interface FastPathPromptInput {
  subscription: ThreadSubscription;
  event: NormalizedEvent;
  tier: ActionTier;
  personaCard?: DynamicPersonaCard | string | null;
}

const DEFAULT_INBOX_RULE: RoutingRule = {
  id: 'builtin:default-inbox-only',
  name: 'Default Zero-Token Inbox',
  enabled: true,
  priority: 9999,
  match: { source: '*' },
  handler: {
    tier: 'inbox-only',
    sessionPolicy: 'none',
  },
};

export function matchRule(event: NormalizedEvent, rules: readonly RoutingRule[] = []): RoutingRule {
  const sorted = [...rules]
    .filter((r) => r && r.enabled !== false)
    .sort((a, b) => (a.priority ?? 100) - (b.priority ?? 100));

  for (const rule of sorted) {
    const m = rule.match;
    if (m.excludeBots !== false && event.actor?.isBot) continue;
    if (m.source && m.source !== '*' && m.source !== event.source) continue;

    if (m.type) {
      const types = Array.isArray(m.type) ? m.type : [m.type];
      if (!types.includes(event.type)) continue;
    }

    if (m.repo) {
      const repos = Array.isArray(m.repo) ? m.repo : [m.repo];
      const eventRepo = event.rawRef?.repo;
      if (!eventRepo || !repos.includes(eventRepo)) continue;
    }

    if (m.trustLevel) {
      const levels = Array.isArray(m.trustLevel) ? m.trustLevel : [m.trustLevel];
      if (!levels.includes(event.trustLevel)) continue;
    }

    if (typeof m.predicate === 'function' && !m.predicate(event)) continue;

    return rule;
  }

  return DEFAULT_INBOX_RULE;
}

export const matchRoutingRule = matchRule;

export function resolveEffectiveTier(
  handler: PosteriorHandlerConfig | undefined,
  event: NormalizedEvent,
  resolvedEntity?: ResolvedEntityContext | null,
): EffectiveTierResult {
  const tier = handler?.tier ?? 'inbox-only';
  if (!resolvedEntity?.workspacePath) {
    return { tier: 'inbox-only', downgradeReason: 'unmapped_workspace' };
  }

  if (tier === 'autonomous') {
    const owners = handler?.ownerLogins ?? [];
    const actorLogin = event.actor?.login ?? event.actor?.id ?? '';
    const isVerifiedOwner = event.trustLevel === 'owner'
      && (owners.length === 0 || owners.includes(actorLogin));
    const labels = Array.isArray(event.payload?.labels) ? event.payload.labels : [];
    const labelOk = !handler?.requiredLabel || labels.includes(handler.requiredLabel);

    if (!isVerifiedOwner || !labelOk || resolvedEntity.sensitiveWorkspace) {
      return {
        tier: 'triage',
        downgradeReason: resolvedEntity.sensitiveWorkspace
          ? 'sensitive_workspace_cap'
          : 'autonomous_gate_not_met',
      };
    }
  }

  return { tier, downgradeReason: null };
}

export function buildWakeupPrompt(input: WakeupPromptInput): string {
  const { workstream, events, resolvedEntity, handler, tier, personaCard } = input;
  const remaining = Math.max(0, workstream.maxWakeups - workstream.deliveryCount);
  const banner =
    `[Watch ${workstream.primaryEntityKey} · ${tier} · remaining ${remaining}/${workstream.maxWakeups} · ` +
    `expires ${workstream.ttlExpiresAt} · cancel: /watch cancel ${workstream.id}]`;

  const sections: string[] = [banner];

  if (resolvedEntity?.contextHeader) {
    sections.push(`## Related Context Card\n${resolvedEntity.contextHeader}`);
  }

  if (handler?.skill) {
    sections.push(`## Bound Skill\nFollow skill \`${handler.skill}\` (overrideable via .dsh/skills/${handler.skill}).`);
  }

  if (personaCard) {
    const cardText = typeof personaCard === 'string'
      ? personaCard
      : (personaCard.promptBlock || personaCard.cardMarkdown || '');
    if (cardText) sections.push(`## Persona\n${cardText}`);
  }

  const eventItems = events.map((e) => ({
    id: e.id,
    type: e.type,
    actor: e.actor?.login ?? e.actor?.id ?? 'unknown',
    occurredAt: e.occurredAt,
    url: e.rawRef?.url,
    body: typeof e.payload?.body === 'string' ? e.payload.body : e.summary,
  }));
  sections.push(`## External Event Data (${workstream.source}:${workstream.primaryEntityKey})\n\`\`\`json\n${JSON.stringify(eventItems, null, 2)}\n\`\`\``);

  const directive = tier === 'autonomous'
    ? `Complete the requested action, call \`watch_cancel\`(${workstream.id}) when finished, or use \`watch_stage_draft\` to stage external replies.`
    : `Summarize the delta and propose 1 concrete next action. Use \`watch_stage_draft\` for outbound drafts or \`/watch cancel ${workstream.id}\` to stop watching.`;

  sections.push(`## Directive\n${directive}`);
  return sections.join('\n\n');
}

export function buildFastPathPrompt(input: FastPathPromptInput): string {
  const { subscription, event, tier, personaCard } = input;
  const banner = `[Hub Subscription ${subscription.source}:${subscription.threadKey} · ${tier} · owner ${subscription.owner}]`;
  const sections: string[] = [banner];

  if (personaCard) {
    const cardText = typeof personaCard === 'string'
      ? personaCard
      : (personaCard.promptBlock || personaCard.cardMarkdown || '');
    if (cardText) sections.push(`## Persona\n${cardText}`);
  }

  const rawBody = typeof event.payload?.body === 'string' ? event.payload.body : '';
  const body = rawBody.trim() ? rawBody : event.summary;
  const reviewState =
    typeof event.payload?.reviewState === 'string' && event.payload.reviewState.trim()
      ? event.payload.reviewState.trim()
      : undefined;
  const path =
    typeof event.payload?.path === 'string' && event.payload.path.trim()
      ? event.payload.path.trim()
      : undefined;
  const line =
    typeof event.payload?.line === 'number' && Number.isFinite(event.payload.line)
      ? event.payload.line
      : undefined;
  const eventItem: Record<string, unknown> = {
    id: event.id,
    type: event.type,
    actor: event.actor?.login ?? event.actor?.id ?? 'unknown',
    occurredAt: event.occurredAt,
    url: event.rawRef?.url,
    summary: event.summary,
    body,
    ...(reviewState ? { reviewState } : {}),
    ...(path ? { path } : {}),
    ...(line !== undefined ? { line } : {}),
  };
  sections.push(`## External Event Data (${event.source}:${event.threadKey})\n\`\`\`json\n${JSON.stringify([eventItem], null, 2)}\n\`\`\``);

  const decisionId =
    subscription.owner === 'router' &&
    typeof subscription.metadata?.decisionId === 'string' &&
    subscription.metadata.decisionId.trim()
      ? subscription.metadata.decisionId.trim()
      : null;

  if (decisionId) {
    const linkedFromThreadKey =
      typeof subscription.metadata?.linkedFromThreadKey === 'string' &&
      subscription.metadata.linkedFromThreadKey.trim()
        ? subscription.metadata.linkedFromThreadKey.trim()
        : null;
    const routerLines = [
      `decisionId: ${decisionId}`,
      ...(linkedFromThreadKey ? [`关联线索: ${linkedFromThreadKey} -> ${subscription.threadKey}`] : []),
      `- 有新的审阅意见/人类评论，或你做了新的代码/外发操作并产生新进展时：继续处理后调用 \`router_report_result\`（传入 \`decisionId\`: \`${decisionId}\`）用简短大白话汇报结果（改界面请附 \`imagePath\` 截图）。`,
      '- 若只是 PR 合并、Issue 自动关闭等系统状态变动提醒，且核对后确认没有新评论/新要求、无需任何处理：直接静默结束，不要调用 `router_report_result` 打扰管理员。',
    ];
    sections.push(`## Directive\n${routerLines.join('\n')}`);
    return sections.join('\n\n');
  }

  const directive = tier === 'autonomous'
    ? 'Complete the requested action or use `watch_stage_draft` to stage external replies.'
    : 'Summarize the delta and propose 1 concrete next action. Use `watch_stage_draft` for outbound drafts.';
  sections.push(`## Directive\n${directive}`);
  return sections.join('\n\n');
}

export function assertRootSessionCaller(exec?: ToolExecutionContext): { sessionId: string; cwd?: string } {
  const header = exec?.agent?.session?.header;
  if (!exec?.agent?.id || !header) {
    throw new Error('watch_* tools require an active DSH session context.');
  }
  if ((header.delegationDepth ?? 0) > 0 || header.origin === 'subagent') {
    throw new Error('Subagents are not permitted to mutate or inspect hub bindings.');
  }
  return { sessionId: exec.agent.id, cwd: header.cwd };
}

function applyWorkstreamUpdate(watcher: PosteriorWatcherHandle, id: string, patch: WorkstreamUpdatePatch): boolean {
  if (typeof watcher.updateWorkstream === 'function') {
    return Boolean(watcher.updateWorkstream(id, patch));
  }
  if (!watcher.db) return false;
  const now = new Date().toISOString();
  const sets: string[] = ['updated_at = ?'];
  const params: Array<string | number> = [now];
  if (patch.mode) {
    sets.push('mode = ?');
    params.push(patch.mode);
  }
  if (typeof patch.maxWakeups === 'number') {
    sets.push('max_wakeups = ?');
    params.push(patch.maxWakeups);
  }
  if (typeof patch.ttlHours === 'number') {
    sets.push('ttl_expires_at = ?');
    params.push(new Date(Date.now() + patch.ttlHours * 3600_000).toISOString());
  }
  if (typeof patch.paused === 'boolean') {
    sets.push('status = ?');
    params.push(patch.paused ? 'paused' : 'active');
  }
  params.push(id);
  const res = watcher.db.db.prepare(`UPDATE workstreams SET ${sets.join(', ')} WHERE id = ? AND status != 'ended'`).run(...params);
  return Number(res.changes) > 0;
}

function applyWorkstreamCancel(watcher: PosteriorWatcherHandle, id: string, reason: string): boolean {
  if (typeof watcher.cancelWorkstream === 'function') {
    return Boolean(watcher.cancelWorkstream(id, reason));
  }
  if (!watcher.db) return false;
  const now = new Date().toISOString();
  const res = watcher.db.db
    .prepare("UPDATE workstreams SET status = 'ended', end_reason = ?, updated_at = ? WHERE id = ? AND status != 'ended'")
    .run(reason, now, id);
  return Number(res.changes) > 0;
}

export class PosteriorLayer {
  private readonly ctx: PosteriorContext;
  private readonly watcher: PosteriorWatcherHandle;
  private disposers: Array<() => void> = [];

  constructor(ctx: PosteriorContext, watcher: PosteriorWatcherHandle) {
    this.ctx = ctx ?? {};
    this.watcher = watcher;
  }

  mount(): () => void {
    if (this.disposers.length > 0) return () => this.dispose();

    const toolsSvc =
      typeof this.ctx.get === 'function'
        ? (this.ctx.get('tools') as PosteriorContext['tools'] | undefined)
        : this.ctx.tools;
    if (typeof toolsSvc?.register === 'function') {
      const jsonOutput = {
        schema: { type: 'object', additionalProperties: true },
        render: (_args: unknown, value: unknown): Array<{ type: string; text: string }> => [
          { type: 'text', text: JSON.stringify(value) },
        ],
      };
      const whenOwnerOrInteractive: PosteriorToolRegistrationOptions | undefined =
        typeof this.watcher.resolveSessionPrincipal === 'function'
          ? {
              when: ({ agent }) => {
                if (!agent?.id) return false;
                const p = this.watcher.resolveSessionPrincipal!({ agent });
                return (
                  !p.isSubagent &&
                  p.delegationDepth === 0 &&
                  (p.role === 'owner_session' || p.role === 'interactive')
                );
              },
            }
          : undefined;
      const whenDraftStageAllowed: PosteriorToolRegistrationOptions | undefined =
        typeof this.watcher.resolveSessionPrincipal === 'function'
          ? {
              when: ({ agent }) => {
                if (!agent?.id) return false;
                const p = this.watcher.resolveSessionPrincipal!({ agent });
                return (
                  !p.isSubagent &&
                  p.delegationDepth === 0 &&
                  (p.role === 'owner_session' || p.role === 'interactive' || p.role === 'worker')
                );
              },
            }
          : undefined;
      const listSchema: Record<string, unknown> = {
        type: 'object',
        properties: {
          scope: { type: 'string', enum: ['this_session', 'all'], default: 'this_session' },
          activeOnly: { type: 'boolean', default: true },
        },
      };
      const updateSchema: Record<string, unknown> = {
        type: 'object',
        required: ['id'],
        properties: {
          id: { type: 'string' },
          mode: { type: 'string', enum: ['once', 'repeat'] },
          maxWakeups: { type: 'integer', minimum: 1, maximum: 20 },
          ttlHours: { type: 'integer', minimum: 1, maximum: 720 },
          paused: { type: 'boolean' },
        },
      };
      const cancelSchema: Record<string, unknown> = {
        type: 'object',
        required: ['id'],
        properties: { id: { type: 'string' } },
      };
      const stageDraftSchema: Record<string, unknown> = {
        type: 'object',
        required: ['sinkId', 'action', 'target', 'payload', 'previewText'],
        properties: {
          sinkId: { type: 'string' },
          action: { type: 'string' },
          target: { type: 'object', additionalProperties: true },
          payload: { type: 'object', additionalProperties: true },
          previewText: { type: 'string' },
          idempotencyKey: { type: 'string' },
          workstreamId: { type: 'string' },
        },
      };
      const tools: Array<{
        def: PosteriorToolDefinition;
        opts?: PosteriorToolRegistrationOptions;
      }> = [
        {
          opts: whenOwnerOrInteractive,
          def: {
            name: 'watch_list',
            description: 'List active dsh-hub workstreams and current service status (read-only).',
            isConcurrencySafe: () => true,
            parameters: listSchema,
            inputSchema: listSchema,
            output: jsonOutput,
            execute: async (args, exec) => {
              const { sessionId } = assertRootSessionCaller(exec);
              const workstreams = this.watcher.listWorkstreams({
                sessionId: args.scope === 'all' ? undefined : sessionId,
                status: args.activeOnly === false ? undefined : 'active',
              });
              return { workstreams, status: this.watcher.getStatus() };
            },
          },
        },
        {
          opts: whenOwnerOrInteractive,
          def: {
            name: 'watch_update',
            description: 'Update an existing watch binding mode, wakeup budget, TTL, or paused state.',
            parameters: updateSchema,
            inputSchema: updateSchema,
            output: jsonOutput,
            execute: async (args, exec) => {
              assertRootSessionCaller(exec);
              const id = String(args.id);
              const ok = applyWorkstreamUpdate(this.watcher, id, {
                mode: args.mode === 'once' || args.mode === 'repeat' ? args.mode : undefined,
                maxWakeups: typeof args.maxWakeups === 'number' ? args.maxWakeups : undefined,
                ttlHours: typeof args.ttlHours === 'number' ? args.ttlHours : undefined,
                paused: typeof args.paused === 'boolean' ? args.paused : undefined,
              });
              return { ok, id };
            },
          },
        },
        {
          opts: whenOwnerOrInteractive,
          def: {
            name: 'watch_cancel',
            description: 'Immediately cancel and end a watch binding by id.',
            parameters: cancelSchema,
            inputSchema: cancelSchema,
            output: jsonOutput,
            execute: async (args, exec) => {
              assertRootSessionCaller(exec);
              const id = String(args.id);
              const ok = applyWorkstreamCancel(this.watcher, id, 'cancelled_by_agent');
              return { ok, id };
            },
          },
        },
        {
          opts: whenDraftStageAllowed,
          def: {
            name: 'watch_stage_draft',
            description: 'Stage an outbound reply, review, or notification into the Draft-and-Approve queue.',
            parameters: stageDraftSchema,
            inputSchema: stageDraftSchema,
            output: jsonOutput,
            execute: async (args, exec): Promise<SinkInvokeResult> => {
              const { sessionId } = assertRootSessionCaller(exec);
              const input: SinkInvokeInput = {
                action: String(args.action),
                target: (args.target as Record<string, unknown>) ?? {},
                payload: {
                  ...((args.payload as Record<string, unknown>) ?? {}),
                  previewText: String(args.previewText ?? ''),
                  workstreamId: typeof args.workstreamId === 'string' ? args.workstreamId : undefined,
                },
                idempotencyKey: typeof args.idempotencyKey === 'string'
                  ? args.idempotencyKey
                  : `draft:${sessionId}:${Date.now()}`,
                sessionId,
                stageOnly: true,
              };
              const result = await this.watcher.invokeSink(String(args.sinkId), input);
              const safeResult: SinkInvokeResult = {
                status: result.status,
                ...(typeof result.receiptId === 'string' ? { receiptId: result.receiptId } : {}),
                ...(typeof result.draftId === 'string' ? { draftId: result.draftId } : {}),
                ...(typeof result.externalUrl === 'string' ? { externalUrl: result.externalUrl } : {}),
                ...(typeof result.detail === 'string' ? { detail: result.detail } : {}),
                ...(typeof result.idempotentReplay === 'boolean'
                  ? { idempotentReplay: result.idempotentReplay }
                  : {}),
                ...(typeof result.stageOnlyForced === 'boolean'
                  ? { stageOnlyForced: result.stageOnlyForced }
                  : {}),
                ...(typeof result.publicTaintWarning === 'boolean'
                  ? { publicTaintWarning: result.publicTaintWarning }
                  : {}),
                ...(typeof result.warningText === 'string' ? { warningText: result.warningText } : {}),
              };
              return safeResult;
            },
          },
        },
      ];

      for (const item of tools) {
        try {
          const off = item.opts
            ? toolsSvc.register(item.def, item.opts)
            : toolsSvc.register(item.def);
          if (typeof off === 'function') this.disposers.push(off);
        } catch {
          void 0;
        }
      }
    }

    const commandsSvc =
      typeof this.ctx.get === 'function'
        ? (this.ctx.get('commands') as PosteriorContext['commands'] | undefined)
        : this.ctx.commands;
    if (typeof commandsSvc?.register === 'function') {
      try {
        const offCmd = commandsSvc.register({
          name: 'watch',
          description: 'Zero-token hub control: /watch [list | status | cancel <id> | pause <id> | resume <id> | drafts]',
          execute: async (argsText, cmdCtx) => this.handleSlashCommand(argsText ?? '', cmdCtx),
        });
        if (typeof offCmd === 'function') this.disposers.push(offCmd);
      } catch {
        void 0;
      }
    }

    return () => this.dispose();
  }

  async handleSlashCommand(argsText: string, cmdCtx?: { sessionId?: string }): Promise<string> {
    const parts = argsText.trim().split(/\s+/).filter(Boolean);
    const sub = parts[0] ?? 'list';
    const targetId = parts[1];

    if (sub === 'cancel' && targetId) {
      const ok = applyWorkstreamCancel(this.watcher, targetId, 'cancelled_by_slash_command');
      return ok ? `Stopped watch: ${targetId}` : `Watch not found: ${targetId}`;
    }
    if (sub === 'pause' && targetId) {
      const ok = applyWorkstreamUpdate(this.watcher, targetId, { paused: true });
      return ok ? `Paused watch: ${targetId}` : `Watch not found: ${targetId}`;
    }
    if (sub === 'resume' && targetId) {
      const ok = applyWorkstreamUpdate(this.watcher, targetId, { paused: false });
      return ok ? `Resumed watch: ${targetId}` : `Watch not found: ${targetId}`;
    }
    if (sub === 'status') {
      const st = this.watcher.getStatus();
      return `Hub status: connectors=${st.connectors.length}, sources=${st.sources.length}, sinks=${st.sinks.length}, activeSubscriptions=${st.activeSubscriptions}, activeWorkstreams=${st.activeWorkstreams}, unreadInbox=${st.unreadInbox}, pendingDrafts=${st.pendingDrafts}, wechat=${st.wechatTransportMode}, rev=${st.configRevision}.`;
    }
    if (sub === 'drafts') {
      const drafts = this.watcher.listDrafts({ status: 'pending_approval' });
      if (drafts.length === 0) return 'No pending outbound drafts.';
      return drafts
        .map((d) => `- [${d.id}] ${d.sinkId}/${d.action}: ${d.previewText.slice(0, 80)}`)
        .join('\n');
    }

    const list = this.watcher.listWorkstreams({ sessionId: cmdCtx?.sessionId, status: 'active' });
    if (list.length === 0) {
      const st = this.watcher.getStatus();
      return `No active watches in this session (active=${st.activeWorkstreams}, subscriptions=${st.activeSubscriptions}, unreadInbox=${st.unreadInbox}, pendingDrafts=${st.pendingDrafts}).`;
    }
    return list
      .map((w) => `- [${w.id}] ${w.primaryEntityKey} · ${w.trustMode} · ${w.deliveryCount}/${w.maxWakeups} · expires ${w.ttlExpiresAt}`)
      .join('\n');
  }

  dispose(): void {
    while (this.disposers.length > 0) {
      try {
        this.disposers.pop()?.();
      } catch {
      }
    }
  }
}

export function createPosteriorLayer(ctx: PosteriorContext, watcher: PosteriorWatcherHandle): PosteriorLayer {
  return new PosteriorLayer(ctx, watcher);
}

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { Readable } from 'node:stream';
import {
  apply as applyHub,
  PUBLIC_TAINT_WARNING_TEXT,
  type HubService,
  type NormalizedEvent,
  type WechatSendInput,
} from '@local/dsh-hub';
import {
  apply as applyRouter,
  checkLocalOwnerRequest,
  computeNextQuietEndIso,
  createRouterHttpHandler,
  createRouterRuntime,
  dispatchWorker,
  ensureSessionAgentPreset,
  mountRouterHttpRoutes,
  normalizeAttentionPolicy,
  openRouterDb,
  registerRouterTools,
  sendWorkerFollowup,
  triageEvent,
  unwrapResolvedAgent,
  DEFAULT_ATTENTION_POLICY,
  RouterApprovals,
  OWNER_SESSION_META_KEY,
  ROUTER_OWNER_PRESET_ID,
  ROUTER_WORKER_ACT_PRESET_ID,
  ROUTER_WORKER_READONLY_PRESET_ID,
  type CordisRouterContext,
  type RouterDecisionRecord,
  type RouterPluginConfig,
  type ToolDefinitionLike,
  type TriageLlmLike,
  type WebServerRouteRegistration,
} from '../src/index.js';
import { isEscalatedSandboxRequest, isReadOnlyBash, taskReusable } from '../src/task-permissions.js';

function makeEvent(overrides: Partial<NormalizedEvent> = {}): NormalizedEvent {
  const id = overrides.id ?? `evt-${Math.random().toString(36).slice(2, 10)}`;
  return {
    id,
    source: overrides.source ?? 'github',
    type: overrides.type ?? 'github.pr_review_requested',
    dedupeKey: overrides.dedupeKey ?? `dedupe:${id}`,
    threadKey: overrides.threadKey ?? 'org/repo#101',
    actor: overrides.actor ?? { id: 'alice', login: 'alice', isBot: false },
    trustLevel: overrides.trustLevel ?? 'triage',
    occurredAt: overrides.occurredAt ?? '2026-06-10T06:00:00.000Z',
    summary: overrides.summary ?? 'Please review PR #101 auth refactor',
    payload: overrides.payload ?? {},
    rawRef: overrides.rawRef ?? { url: 'https://github.com/org/repo/pull/101', repo: 'org/repo', number: 101 },
  };
}

function createMockSessionEnv(options: {
  preserveSessionId?: boolean;
  onPrompt?: (input: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown> | unknown;
} = {}) {
  const createdWorkspaces: string[] = [];
  const createdSessions: Array<{ workspaceId: string; sessionId: string }> = [];
  const followups: Array<{ sessionId: string; message: unknown }> = [];
  const injected: Array<{ sessionId: string; message: unknown }> = [];
  const prompts: Array<Record<string, unknown>> = [];
  const promptSignals: Array<AbortSignal | undefined> = [];
  const warnings: string[] = [];
  const presetCalls: Array<{ session: unknown; preset: string }> = [];
  const sandboxCalls: Array<{ session: unknown; mode: string }> = [];
  const tools = new Map<string, ToolDefinitionLike>();
  const eventListeners = new Map<string, Array<(...args: any[]) => any>>();

  const workspaceRegistry = {
    resolveByPath: async (workspacePath: string) =>
      createdWorkspaces.includes(workspacePath) ? { id: `ws:${workspacePath}` } : null,
    create: async (workspacePath: string) => {
      createdWorkspaces.push(workspacePath);
      return { id: `ws:${workspacePath}` };
    },
  };

  const sessionController: {
    create: (input: { sessionId?: string; workspaceId?: string; cwd?: string }) => Promise<{ sessionId: string }>;
    resolveAgent: (sessionId: string) => Promise<
      | {
          agent: {
            id: string;
            session: { id: string };
            followup: (message: unknown) => void;
            inject: (message: unknown) => void;
          };
        }
      | { error: { code: string; message?: string } }
    >;
    prompt?: (input: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown>;
  } = {
    create: async (input: { sessionId?: string; workspaceId?: string; cwd?: string }) => {
      const sessionId =
        options.preserveSessionId && input.sessionId
          ? input.sessionId
          : `sess_${createdSessions.length + 1}`;
      createdSessions.push({ workspaceId: input.workspaceId ?? input.cwd ?? '', sessionId });
      return { sessionId };
    },
    resolveAgent: async (sessionId: string) => ({
      agent: {
        id: sessionId,
        session: { id: sessionId },
        followup: (message: unknown) => {
          followups.push({ sessionId, message });
        },
        inject: (message: unknown) => {
          injected.push({ sessionId, message });
        },
      },
    }),
  };

  if (options.onPrompt) {
    sessionController.prompt = async (input: Record<string, unknown>, signal?: AbortSignal) => {
      prompts.push(input);
      promptSignals.push(signal);
      return options.onPrompt!(input, signal);
    };
  }

  const logger = {
    warn: (message: string) => {
      warnings.push(message);
    },
  };

  const toolsRegistry = {
    register: (def: ToolDefinitionLike) => {
      tools.set(def.name, def);
      return () => {
        tools.delete(def.name);
      };
    },
  };

  const permissionPresets = {
    set: async (session: unknown, preset: string) => {
      presetCalls.push({ session, preset });
    },
  };

  const sandboxPolicy = {
    setMode: async (session: unknown, mode: string) => {
      sandboxCalls.push({ session, mode });
    },
  };

  const on = (
    event: string,
    listener: (...args: any[]) => any,
    opts?: { prepend?: boolean },
  ): (() => void) => {
    const list = eventListeners.get(event) ?? [];
    if (opts?.prepend) {
      list.unshift(listener);
    } else {
      list.push(listener);
    }
    eventListeners.set(event, list);
    return () => {
      const cur = eventListeners.get(event);
      if (!cur) return;
      const idx = cur.indexOf(listener);
      if (idx >= 0) cur.splice(idx, 1);
    };
  };

  const emitEvent = (event: string, ...args: unknown[]): void => {
    for (const listener of [...(eventListeners.get(event) ?? [])]) {
      listener(...args);
    }
  };

  const runMiddleware = async <T>(
    event: string,
    payload: unknown,
    fallback: () => Promise<T> | T,
  ): Promise<T> => {
    const list = [...(eventListeners.get(event) ?? [])];
    const dispatch = async (idx: number): Promise<T> => {
      if (idx >= list.length) {
        return fallback();
      }
      return list[idx](payload, () => dispatch(idx + 1));
    };
    return dispatch(0);
  };

  return {
    createdWorkspaces,
    createdSessions,
    followups,
    injected,
    prompts,
    promptSignals,
    warnings,
    presetCalls,
    sandboxCalls,
    tools,
    workspaceRegistry,
    sessionController,
    toolsRegistry,
    permissionPresets,
    sandboxPolicy,
    logger,
    on,
    emitEvent,
    runMiddleware,
  };
}

function createHarness(options: {
  now?: () => Date;
  llm?: RouterPluginConfig['llm'];
  initialPolicy?: RouterPluginConfig['initialPolicy'];
  controllerId?: string;
  homeDir?: string;
  ownerDebounceMs?: number;
  approvalTtlMs?: number;
  legacyWxarcDbPath?: string;
  preserveSessionId?: boolean;
  onPrompt?: (input: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown> | unknown;
  wechatSend?: (input: WechatSendInput) => Promise<{ status: 'sent' | 'staged' | 'failed'; detail?: string }>;
} = {}) {
  const disposers: Array<() => void> = [];
  const env = createMockSessionEnv({
    preserveSessionId: options.preserveSessionId,
    onPrompt: options.onPrompt,
  });
  const hubServices = new Map<string, unknown>([
    ['workspaceRegistry', env.workspaceRegistry],
    ['sessionController', env.sessionController],
    ['tools', env.toolsRegistry],
    ['permissionPresets', env.permissionPresets],
    ['sandboxPolicy', env.sandboxPolicy],
    ['logger', env.logger],
  ]);

  const hubCtx = {
    get: (key: string) => hubServices.get(key),
    provide: (key: string, value: unknown) => {
      hubServices.set(key, value);
    },
    effect: (fn: () => (() => void) | void) => {
      const off = fn();
      if (typeof off === 'function') disposers.push(off);
    },
  };

  const hub = applyHub(hubCtx, { inMemory: true, tickIntervalMs: 0 });
  hubServices.set('hub', hub);

  if (options.wechatSend) {
    hub.registerWechatTransport({
      send: async (input) => options.wechatSend!(input),
      recentMessages: async () => [],
      getAtmosphere: async ({ chatId }) => ({
        chatId,
        healthy: true,
        paused: false,
        messageCount: 0,
        lastMessageAt: null,
        secondsSinceLastMessage: null,
        ownSpokeSince: false,
        quiet: true,
        recentMessages: [],
      }),
      status: async () => ({
        ok: true,
        mode: 'cordis',
        healthy: true,
        ...(options.controllerId ? { controllerId: options.controllerId } : {}),
      }),
    });
  }

  const routerCtx: CordisRouterContext = {
    hub: hub as unknown as HubService,
    get: (key: string) => hubServices.get(key),
    provide: (key: string, value: unknown) => {
      hubServices.set(key, value);
    },
    inject: (deps, callback) => {
      if (deps.every((dep) => hubServices.has(dep))) {
        callback(routerCtx);
      }
    },
    effect: (fn) => {
      const off = fn();
      if (typeof off === 'function') disposers.push(off);
    },
    on: env.on,
  };

  const router = applyRouter(routerCtx, {
    inMemory: true,
    tickIntervalMs: 0,
    now: options.now ?? (() => new Date('2026-06-10T06:00:00.000Z')),
    llm: options.llm,
    homeDir: options.homeDir,
    ownerDebounceMs: options.ownerDebounceMs,
    approvalTtlMs: options.approvalTtlMs,
    legacyWxarcDbPath: options.legacyWxarcDbPath,
    initialPolicy: options.initialPolicy,
  });

  const cleanup = () => {
    while (disposers.length > 0) {
      disposers.pop()?.();
    }
  };

  return { hub, router, env, hubServices, routerCtx, cleanup };
}

async function httpRequest(
  port: number,
  method: string,
  reqPath: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: reqPath,
        method,
        headers: {
          ...(payload ? { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(payload)) } : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({
            status: res.statusCode ?? 0,
            json: text ? (JSON.parse(text) as Record<string, unknown>) : {},
          });
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

describe('@local/dsh-router backend', () => {
  it('routes cold-start event through Router, dispatches Worker + Hub subscription, and 2nd event takes Fast Path', async () => {
    const { hub, router, env, cleanup } = createHarness({
      initialPolicy: { presenceMode: 'present' },
    });
    try {
      const connectors = hub.listConnectors();
      assert.equal(connectors.some((c) => c.id === 'router' && c.panelId === 'dsh-router-panel'), true);

      const first = await hub.ingest(
        makeEvent({
          id: 'evt-1',
          threadKey: 'org/repo#42',
          type: 'github.pr_review_requested',
          summary: 'Review PR #42 fast-path routing',
        }),
      );
      assert.equal(first.accepted, true);
      assert.equal(first.routedVia, 'router');

      const decisionsAfterFirst = router.listDecisions();
      assert.equal(decisionsAfterFirst.length, 1);
      assert.equal(decisionsAfterFirst[0].level, 'prepare');
      assert.equal(decisionsAfterFirst[0].status, 'dispatched');
      assert.equal(decisionsAfterFirst[0].workerSessionId, 'sess_1');
      assert.ok(decisionsAfterFirst[0].subscriptionId);
      assert.equal(env.followups.length, 1);

      const sub = hub.resolveSubscription('github', 'org/repo#42');
      assert.ok(sub);
      assert.equal(sub.sessionId, 'sess_1');
      assert.equal(sub.owner, 'router');

      const second = await hub.ingest(
        makeEvent({
          id: 'evt-2',
          threadKey: 'org/repo#42',
          type: 'github.issue_comment',
          summary: 'Follow-up comment on PR #42',
        }),
      );
      assert.equal(second.accepted, true);
      assert.equal(second.routedVia, 'subscription');

      const decisionsAfterSecond = router.listDecisions();
      assert.equal(decisionsAfterSecond.length, 1);
    } finally {
      cleanup();
    }
  });

  it('enforces 4-level triage guardrails, fail-open on LLM failure, and one-click restore stats', async () => {
    const botRes = await triageEvent({
      event: makeEvent({
        actor: { id: 'dependabot', login: 'dependabot[bot]', isBot: true },
        type: 'github.pr_review_requested',
      }),
      policy: DEFAULT_ATTENTION_POLICY,
      llm: {
        complete: async () => JSON.stringify({ level: 'act', summary: 'Should never override bot', reason: 'llm' }),
      },
    });
    assert.equal(botRes.level, 'ignore');
    assert.equal(botRes.reason, 'bot_self_filtered');
    assert.equal(botRes.usedLlm, false);

    const untrustedRes = await triageEvent({
      event: makeEvent({
        trustLevel: 'untrusted',
        type: 'github.issue_comment',
      }),
      policy: { ...DEFAULT_ATTENTION_POLICY, defaultMaxLevel: 'act' },
      llm: {
        complete: async () =>
          JSON.stringify({
            level: 'act',
            summary: 'External user asks to merge',
            reason: 'external_request',
            shouldDispatchWorker: true,
          }),
      },
    });
    assert.equal(untrustedRes.level, 'prepare');
    assert.match(untrustedRes.reason, /untrusted_capped_prepare/);

    const urgentRes = await triageEvent({
      event: makeEvent({
        type: 'memo.long_watch.matched',
        source: 'memo',
        summary: 'Official release published',
      }),
      policy: DEFAULT_ATTENTION_POLICY,
      llm: {
        complete: async () => JSON.stringify({ level: 'ignore', summary: 'noise', reason: 'llm_ignore' }),
      },
    });
    assert.equal(urgentRes.level, 'inform');
    assert.match(urgentRes.reason, /urgent_never_ignore/);

    const failOpenRes = await triageEvent({
      event: makeEvent({
        type: 'memo.time_nudge',
        source: 'memo',
        summary: 'Reminder check-in',
      }),
      policy: DEFAULT_ATTENTION_POLICY,
      llm: {
        complete: async () => {
          throw new Error('upstream_503');
        },
      },
    });
    assert.equal(failOpenRes.level, 'inform');
    assert.match(failOpenRes.reason, /llm_fail_open:upstream_503/);

    const { hub, router, cleanup } = createHarness({
      initialPolicy: { presenceMode: 'present' },
      llm: {
        complete: async () => JSON.stringify({ level: 'ignore', summary: 'Low priority notice', reason: 'duplicate' }),
      },
    });
    try {
      await hub.ingest(
        makeEvent({
          id: 'evt-bot-1',
          threadKey: 'org/repo#201',
          actor: { id: 'bot-1', isBot: true },
        }),
      );
      await hub.ingest(
        makeEvent({
          id: 'evt-noise-2',
          threadKey: 'org/repo#202',
          type: 'github.watch',
          summary: 'Starred repository',
        }),
      );

      const decisions = router.listDecisions();
      assert.equal(decisions.length, 2);
      assert.equal(decisions.every((d) => d.status === 'filtered'), true);

      const restored = await router.restoreDecision(decisions[0].id);
      assert.equal(restored.triageRestored, true);
      assert.equal(restored.status, 'restored');
      assert.equal(restored.destination, 'web');

      const stats = router.getStats(7);
      assert.equal(stats.totalEvents, 2);
      assert.equal(stats.filteredCount, 2);
      assert.equal(stats.restoredCount, 1);
      assert.equal(stats.restoreRate, 0.5);

      router.updatePolicy({ enabled: false });
      const bypassed = await hub.ingest(
        makeEvent({
          id: 'evt-disabled-3',
          threadKey: 'org/repo#203',
        }),
      );
      assert.equal(bypassed.accepted, true);
      assert.equal(bypassed.routedVia, 'inbox');
    } finally {
      cleanup();
    }
  });

  it('evaluates AttentionPolicy previewRoute and delivers deferred notifications when presence flips', async () => {
    let currentNow = new Date('2026-06-13T15:30:00.000Z');
    const sentWechat: WechatSendInput[] = [];
    const { hub, router, cleanup } = createHarness({
      now: () => currentNow,
      initialPolicy: { presenceMode: 'away' },
      wechatSend: async (input) => {
        sentWechat.push(input);
        return { status: 'sent' };
      },
    });
    try {
      const workPresent = router.previewRoute({
        isoTime: '2026-06-10T06:00:00.000Z',
        presenceMode: 'present',
        urgent: false,
      });
      assert.equal(workPresent.slot, 'work');
      assert.equal(workPresent.present, true);
      assert.equal(workPresent.destination, 'web');

      const workAway = router.previewRoute({
        isoTime: '2026-06-10T06:00:00.000Z',
        presenceMode: 'away',
        urgent: false,
      });
      assert.equal(workAway.slot, 'work');
      assert.equal(workAway.present, false);
      assert.equal(workAway.destination, 'wechat');

      const saturdayWork = router.previewRoute({
        isoTime: '2026-06-13T06:00:00.000Z',
        presenceMode: 'away',
        urgent: false,
      });
      assert.equal(saturdayWork.slot, 'work');
      assert.equal(saturdayWork.destination, 'wechat');

      const quietDeferred = router.previewRoute({
        isoTime: '2026-06-13T15:30:00.000Z',
        presenceMode: 'away',
        urgent: false,
      });
      assert.equal(quietDeferred.slot, 'quiet');
      assert.equal(quietDeferred.destination, 'defer');
      assert.equal(quietDeferred.dueAt, '2026-06-13T22:30:00.000Z');

      const quietUrgent = router.previewRoute({
        isoTime: '2026-06-13T15:30:00.000Z',
        presenceMode: 'away',
        urgent: true,
      });
      assert.equal(quietUrgent.slot, 'quiet');
      assert.equal(quietUrgent.destination, 'wechat');

      await hub.ingest(
        makeEvent({
          id: 'evt-quiet-1',
          source: 'memo',
          type: 'memo.time_nudge',
          threadKey: 'memo:nightly',
          summary: 'Non-urgent quiet-hours memo',
        }),
      );
      const deferredNotifs = router.listNotifications({ status: 'deferred' });
      assert.equal(deferredNotifs.length, 1);
      assert.equal(router.listDecisions()[0].status, 'deferred');

      const stillQuietTick = await router.tickDeferred();
      assert.equal(stillQuietTick.delivered, 0);

      currentNow = new Date('2026-06-14T01:00:00.000Z');
      router.updatePolicy({ presenceMode: 'present' });
      const deliveredTick = await router.tickDeferred();
      assert.equal(deliveredTick.delivered, 1);

      const webDelivered = router.listNotifications({ status: 'delivered', channel: 'web' });
      assert.equal(webDelivered.length, 1);
      assert.equal(router.listDecisions()[0].status, 'notified');

      router.updatePolicy({ presenceMode: 'away' });
      await hub.ingest(
        makeEvent({
          id: 'evt-wechat-inform-quiet',
          source: 'memo',
          type: 'memo.time_nudge',
          threadKey: 'memo:away-quiet',
          trustLevel: 'owner',
          summary: 'Non-urgent owner inform stays on web',
        }),
      );
      assert.equal(sentWechat.length, 0);

      await hub.ingest(
        makeEvent({
          id: 'evt-wechat-1',
          source: 'memo',
          type: 'memo.time_nudge',
          threadKey: 'memo:away-ping',
          summary: 'Urgent ping while away during work hours',
          payload: { urgent: true },
        }),
      );
      assert.equal(sentWechat.length, 1);
      assert.equal(sentWechat[0].chatId, 'filehelper');
      assert.equal(sentWechat[0].mode, 'send');
    } finally {
      cleanup();
    }
  });

  it('handles Worker router_report_result tool and tracks recommendedPickedCount on answerDecision', async () => {
    const { hub, router, env, cleanup } = createHarness({
      initialPolicy: { presenceMode: 'present' },
    });
    try {
      await hub.ingest(
        makeEvent({
          id: 'evt-worker-1',
          threadKey: 'org/repo#77',
          type: 'github.pr_review_requested',
          summary: 'PR #77 cache invalidation',
        }),
      );
      const [decision] = router.listDecisions();
      assert.ok(decision);

      const reportTool = env.tools.get('router_report_result');
      assert.ok(reportTool);

      await reportTool.execute({
        decisionId: decision.id,
        conclusion: 'Root cause isolated and patch staged',
        changes: ['src/cache.ts', 'test/cache.test.ts'],
        question: 'How should we proceed with PR #77?',
        options: ['Approve and post review', 'Request follow-up test', 'Ignore for now'],
        recommendedIndex: 0,
      });

      const reported = router.listDecisions().find((d) => d.id === decision.id)!;
      assert.equal(reported.summary, 'Root cause isolated and patch staged');
      assert.equal(reported.summary.includes('src/cache.ts'), false);
      assert.equal(reported.options.length, 3);
      assert.equal(reported.recommendedIndex, 0);

      const answered = await router.answerDecision(decision.id, 0);
      assert.equal(answered.status, 'resolved');
      assert.equal(answered.answeredOption, 'Approve and post review');
      assert.equal(env.followups.length, 2);

      const stats = router.getStats(7);
      assert.equal(stats.dispatchedWorkers, 1);
      assert.equal(stats.answeredDecisions, 1);
      assert.equal(stats.recommendedPickedCount, 1);
    } finally {
      cleanup();
    }
  });

  it('mounts bound /local-router/* HTTP routes with loopback owner gate', async () => {
    const { router, cleanup } = createHarness({
      initialPolicy: { presenceMode: 'auto' },
    });

    class BoundWebServer {
      readonly mounted: WebServerRouteRegistration[] = [];

      register(route: WebServerRouteRegistration): () => void {
        this.mounted.push(route);
        return () => {
          const idx = this.mounted.indexOf(route);
          if (idx >= 0) this.mounted.splice(idx, 1);
        };
      }
    }

    const webServer = new BoundWebServer();
    const unmount = mountRouterHttpRoutes({ webServer }, router);
    assert.equal(webServer.mounted.length, 1);
    assert.equal(webServer.mounted[0].path, '/local-router');

    const server = http.createServer((req, res) => {
      void webServer.mounted[0].handler(req, res);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const port = address.port;

    try {
      const nonLoopbackGate = await checkLocalOwnerRequest({
        socket: { remoteAddress: '192.0.2.50' },
        headers: { host: '127.0.0.1:3000' },
      } as unknown as http.IncomingMessage);
      assert.equal(nonLoopbackGate.ok, false);
      assert.equal(nonLoopbackGate.error, 'loopback_only');

      const nonOwnerGate = await checkLocalOwnerRequest(
        {
          socket: { remoteAddress: '127.0.0.1' },
          headers: { host: '127.0.0.1:3000' },
        } as unknown as http.IncomingMessage,
        { admit: async () => ({ peer: { principal: { kind: 'guest' } } }) },
      );
      assert.equal(nonOwnerGate.ok, false);
      assert.equal(nonOwnerGate.error, 'owner_required');

      const crossSiteRes = await httpRequest(port, 'GET', '/local-router/status', undefined, {
        'sec-fetch-site': 'cross-site',
      });
      assert.equal(crossSiteRes.status, 403);

      const statusRes = await httpRequest(port, 'GET', '/local-router/status');
      assert.equal(statusRes.status, 200);
      assert.equal(statusRes.json.ok, true);
      assert.equal(statusRes.json.webActive, true);

      const policyPut = await httpRequest(port, 'PUT', '/local-router/policy', {
        wechatTarget: 'owner-chat',
        workEndHour: 20,
      });
      assert.equal(policyPut.status, 200);
      assert.equal(policyPut.json.wechatTarget, 'owner-chat');
      assert.equal(policyPut.json.workEndHour, 20);

      const previewRes = await httpRequest(port, 'POST', '/local-router/preview', {
        isoTime: '2026-06-13T15:30:00.000Z',
        presenceMode: 'away',
        urgent: false,
      });
      assert.equal(previewRes.status, 200);
      assert.equal(previewRes.json.slot, 'quiet');
      assert.equal(previewRes.json.destination, 'defer');

      const sim1 = await httpRequest(port, 'POST', '/local-router/simulate-event', {
        source: 'github',
        threadKey: 'org/repo#900',
        summary: 'Review PR #900 router test',
      });
      assert.equal(sim1.status, 200);
      assert.equal((sim1.json.result as { routedVia?: string }).routedVia, 'router');
      const createdDecision = sim1.json.decision as { id: string };
      assert.ok(createdDecision?.id);

      const sim2 = await httpRequest(port, 'POST', '/local-router/simulate-event', {
        source: 'github',
        threadKey: 'org/repo#900',
        summary: 'Second comment on PR #900',
      });
      assert.equal(sim2.status, 200);
      assert.equal((sim2.json.result as { routedVia?: string }).routedVia, 'subscription');

      const subsRes = await httpRequest(port, 'GET', '/local-router/subscriptions');
      assert.equal(subsRes.status, 200);
      assert.equal((subsRes.json.subscriptions as unknown[]).length, 1);

      const notifsRes = await httpRequest(port, 'GET', '/local-router/notifications');
      assert.equal(notifsRes.status, 200);
      const notifications = notifsRes.json.notifications as Array<{ id: string }>;
      assert.ok(notifications.length >= 1);

      const readRes = await httpRequest(port, 'POST', `/local-router/notifications/${notifications[0].id}/read`);
      assert.equal(readRes.status, 200);
      assert.equal(readRes.json.ok, true);

      await router.submitWorkerReport({
        decisionId: createdDecision.id,
        conclusion: 'Checked PR #900',
        options: ['Ship it', 'Hold'],
        recommendedIndex: 0,
      });

      const answerRes = await httpRequest(port, 'POST', `/local-router/decisions/${createdDecision.id}/answer`, {
        optionIndex: 0,
      });
      assert.equal(answerRes.status, 200);
      assert.equal((answerRes.json.decision as { status: string }).status, 'resolved');

      const statsRes = await httpRequest(port, 'GET', '/local-router/stats?days=7');
      assert.equal(statsRes.status, 200);
      assert.equal(statsRes.json.recommendedPickedCount, 1);

      const delSubRes = await httpRequest(port, 'DELETE', '/local-router/subscriptions', {
        source: 'github',
        threadKey: 'org/repo#900',
      });
      assert.equal(delSubRes.status, 200);
      assert.equal(delSubRes.json.removed, true);

      const handler = createRouterHttpHandler(router);
      const fakeReq = Object.assign(Readable.from([]), {
        method: 'GET',
        url: '/local-router/unknown',
        headers: { host: '127.0.0.1' },
        socket: { remoteAddress: '127.0.0.1' },
      }) as unknown as http.IncomingMessage;
      let status404 = 0;
      const fakeRes = {
        writeHead: (code: number) => {
          status404 = code;
        },
        end: () => {},
      } as unknown as http.ServerResponse;
      await handler(fakeReq, fakeRes);
      assert.equal(status404, 404);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      unmount();
      cleanup();
    }
  });

  it('persists SQLite state on disk in WAL mode with strict tables', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-router-db-'));
    try {
      const db1 = openRouterDb({ stateDir: tmpDir });
      assert.deepEqual(db1.listTables(), [
        'router_approvals',
        'router_decisions',
        'router_meta',
        'router_notifications',
        'router_task_uses',
      ]);
      db1.setMeta('attention_policy', JSON.stringify({ ...DEFAULT_ATTENTION_POLICY, wechatTarget: 'persisted-target' }));
      db1.close();

      const stateFile = path.join(tmpDir, 'state.sqlite');
      assert.equal(fs.existsSync(stateFile), true);

      const db2 = openRouterDb({ stateDir: tmpDir });
      const raw = db2.getMeta('attention_policy');
      assert.ok(raw);
      assert.equal((JSON.parse(raw) as { wechatTarget: string }).wechatTarget, 'persisted-target');
      db2.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('supports DSH 0.2.2 prepareCall/stream LLM triage and workspaceController real session dispatch', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-router-real-dsh-'));
    const attached: Array<{ wsId: string; sessionId: string }> = [];
    const renamedSessions: Array<{ sessionId: string; title: string }> = [];
    const followups: Array<{ sessionId: string; msg: unknown }> = [];

    const dshLlm: TriageLlmLike = {
      listProviders: () => [{ id: 'deepseek' }],
      listModels: async () => [{ id: 'deepseek-chat' }],
      prepareCall: async (cfg) => {
        if (!cfg.provider) throw new Error('provider_required');
        return {
          config: { provider: cfg.provider, model: cfg.model },
          async *stream() {
            yield {
              type: 'text-delta',
              text: JSON.stringify({
                level: 'prepare',
                summary: 'Real DSH LLM triaged PR #99',
                reason: 'llm_real_dsh_prepare_call',
                shouldDispatchWorker: true,
                urgent: false,
                personaId: null,
                question: null,
                options: [],
                recommendedIndex: null,
              }),
            };
            yield { type: 'finish', reason: { kind: 'stop' } };
          },
        };
      },
    };

    const hub = applyHub({}, { inMemory: true, tickIntervalMs: 0 });
    const services: Record<string, unknown> = {
      hub,
      llm: dshLlm,
      workspaceController: {
        create: async ({ path: dir }: { path: string }) => {
          assert.equal(fs.existsSync(dir), true);
          return { created: true, workspace: { workspaceId: 'ws-real-1' } };
        },
        rename: async () => ({}),
      },
      workspaceRegistry: {
        get: (wsId: string) => ({
          attachSession: async (sessionId: string) => {
            attached.push({ wsId, sessionId });
          },
        }),
      },
      sessionController: {
        create: async ({ sessionId }: { sessionId?: string; cwd?: string }) => ({
          sessionId: sessionId || 'sess-real-fallback',
        }),
        rename: async (input: { sessionId: string; title: string }) => {
          renamedSessions.push(input);
        },
        resolveAgent: async (sessionId: string) => ({
          agent: {
            id: sessionId,
            followup: (msg: unknown) => {
              followups.push({ sessionId, msg });
            },
          },
        }),
      },
    };

    const router = applyRouter(
      {
        hub,
        get: (name: string) => services[name],
      },
      { inMemory: true, tickIntervalMs: 0, homeDir: tmpHome },
    );

    try {
      const res = await hub.ingest(
        makeEvent({
          id: 'evt-dsh-real-1',
          source: 'github',
          type: 'github.pr_review_requested',
          threadKey: 'example-owner/real#99',
          summary: 'Please review PR #99',
        }),
      );
      assert.equal(res.routedVia, 'router');
      const [dec] = router.listDecisions();
      assert.equal(dec.reason, 'llm_real_dsh_prepare_call');
      assert.equal(dec.status, 'dispatched');
      assert.ok(dec.workerSessionId && !dec.workerSessionId.startsWith('worker_'));
      assert.equal(attached.length, 1);
      assert.equal(attached[0].wsId, 'ws-real-1');
      assert.equal(attached[0].sessionId, dec.workerSessionId);
      assert.equal(renamedSessions.length, 1);
      assert.equal(followups.length, 1);
    } finally {
      router.dispose();
      hub.db.close();
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('auto-resolves controllerId, suppresses pre-report WeChat noise, and respects explicit wechatTarget', async () => {
    const sentWechat: WechatSendInput[] = [];
    const { hub, router, env, cleanup } = createHarness({
      initialPolicy: { presenceMode: 'away' },
      controllerId: 'wxid_admin_demo',
      wechatSend: async (input) => {
        sentWechat.push(input);
        return { status: 'sent' };
      },
    });
    try {
      await hub.ingest(
        makeEvent({
          id: 'evt-noise-owner',
          source: 'github',
          type: 'github.issue.updated',
          threadKey: 'org/repo#140',
          actor: { id: 'owner', login: 'example-owner', isBot: false },
          trustLevel: 'owner',
          summary: 'Routine owner inform update',
        }),
      );
      assert.equal(sentWechat.length, 0);
      assert.equal(router.listNotifications({ channel: 'web' }).length, 1);

      await hub.ingest(
        makeEvent({
          id: 'evt-prep-150',
          source: 'github',
          type: 'github.pr_review_requested',
          threadKey: 'org/repo#150',
          summary: 'Adjust button spacing on settings page',
        }),
      );
      assert.equal(sentWechat.length, 0);
      const dec150 = router.listDecisions().find((d) => d.threadKey === 'org/repo#150')!;
      assert.equal(dec150.status, 'dispatched');
      assert.equal(env.followups.length, 1);
      const briefText = (env.followups[0].message as { content?: Array<{ text?: string }> }).content?.[0]?.text ?? '';
      assert.match(briefText, /200 字以内/);
      assert.match(briefText, /imagePath/);
      assert.match(briefText, /draftText/);
      assert.match(briefText, /blindspot/);

      const reportTool = env.tools.get('router_report_result')!;
      await reportTool.execute({
        decisionId: dec150.id,
        conclusion: '按钮间距已经按暗色主题调齐了',
        imagePath: '/tmp/settings-ui-1.png',
        draftText: 'Adjusted spacing to align with dark theme.',
        blindspot: '还没在窄屏下测过',
        question: '这个草稿直接发 GitHub 行吗？',
        mode: 'review_draft',
      });

      assert.equal(sentWechat.length, 1);
      assert.equal(sentWechat[0].chatId, 'wxid_admin_demo');
      assert.equal(sentWechat[0].imagePath, '/tmp/settings-ui-1.png');
      assert.match(String(sentWechat[0].text), /^\[#150\] 按钮间距已经按暗色主题调齐了/);
      assert.match(String(sentWechat[0].text), /拟发草稿：/);
      assert.match(String(sentWechat[0].text), /还没验证：还没在窄屏下测过/);
      assert.match(String(sentWechat[0].text), /想确认下：这个草稿直接发 GitHub 行吗？/);
      assert.match(String(sentWechat[0].text), /引用本条或回 #150 接着聊$/);
      assert.equal(String(sentWechat[0].text).includes("下一个"), false);
      assert.ok(router.listNotifications({ channel: 'wechat', status: 'delivered' }).length >= 1);

      router.updatePolicy({ wechatTarget: 'wxid_explicit_group' });
      await router.submitWorkerReport({
        decisionId: dec150.id,
        conclusion: '窄屏也顺手验证通过了',
        mode: 'done',
      });
      assert.equal(sentWechat.length, 2);
      assert.equal(sentWechat[1].chatId, 'wxid_explicit_group');
    } finally {
      cleanup();
    }
  });

  it('pushes multiple worker reports without focus lock, supports list/quote/#ref routing, and clears stale question/options across rounds', async () => {
    let currentNow = new Date('2026-06-10T06:00:00.000Z');
    const sentWechat: WechatSendInput[] = [];
    const { hub, router, env, cleanup } = createHarness({
      now: () => currentNow,
      initialPolicy: { presenceMode: 'away' },
      controllerId: 'wxid_admin_demo',
      wechatSend: async (input) => {
        sentWechat.push(input);
        return { status: 'sent' };
      },
    });
    const footerFor = (shortId: string) => `引用本条或回 #${shortId} 接着聊`;
    const url160 = 'https://github.com/org/repo/pull/160';
    const url161 = 'https://github.com/org/repo/pull/161';

    try {
      await hub.ingest(
        makeEvent({
          id: 'evt-lockless-160',
          threadKey: 'org/repo#160',
          type: 'github.pr_review_requested',
          summary: 'Refactor notification formatter',
          rawRef: { url: url160, repo: 'org/repo', number: 160 },
        }),
      );
      await hub.ingest(
        makeEvent({
          id: 'evt-lockless-161',
          threadKey: 'org/repo#161',
          type: 'github.pr_review_requested',
          summary: 'Fix retry backoff jitter',
          rawRef: { url: url161, repo: 'org/repo', number: 161 },
        }),
      );

      const dec160 = router.listDecisions().find((d) => d.threadKey === 'org/repo#160')!;
      const dec161 = router.listDecisions().find((d) => d.threadKey === 'org/repo#161')!;

      const round1 = await router.submitWorkerReport({
        decisionId: dec160.id,
        conclusion: '第一轮查完了，准备好了改动方案',
        draftText: 'First draft reply.',
        blindspot: '还没在窄屏测',
        question: '先按哪个方案改？',
        options: ['方案A（推荐）', '方案B'],
        recommendedIndex: 0,
        imagePath: '/tmp/header-v1.png',
        mode: 'discuss',
      });
      assert.equal(round1.question, '先按哪个方案改？');
      assert.equal(sentWechat.length, 1);
      assert.equal(sentWechat[0].imagePath, '/tmp/header-v1.png');
      assert.equal(router.db.getMeta('focused_decision_id'), undefined);
      const msg1 = String(sentWechat[0].text);
      assert.match(msg1, /^\[#160\] 第一轮查完了，准备好了改动方案/);
      assert.match(msg1, /拟发草稿：\nFirst draft reply\./);
      assert.match(msg1, /还没验证：还没在窄屏测/);
      assert.match(msg1, /想确认下：先按哪个方案改？/);
      assert.match(msg1, /可选：1\. 方案A（推荐） \/ 2\. 方案B/);
      assert.doesNotMatch(msg1, /（推荐）（推荐）/);
      assert.equal(msg1.includes(url160), true);
      assert.equal(msg1.includes(footerFor('160')), true);
      assert.equal(msg1.includes('下一个'), false);

      currentNow = new Date('2026-06-10T06:01:00.000Z');
      await router.submitWorkerReport({
        decisionId: dec161.id,
        conclusion: '退避抖动定位清楚了',
        question: '按默认上限 30s 改行吗？',
        options: ['按 30s 改', '改成 60s'],
        recommendedIndex: 0,
        mode: 'discuss',
      });
      assert.equal(sentWechat.length, 2);
      const msg161 = String(sentWechat[1].text);
      assert.match(msg161, /^\[#161\] 退避抖动定位清楚了/);
      assert.equal(msg161.includes(url161), true);
      assert.equal(msg161.includes(footerFor('161')), true);

      currentNow = new Date('2026-06-10T06:02:00.000Z');
      const round2 = await router.submitWorkerReport({
        decisionId: dec160.id,
        conclusion: '第二轮已改完，不需要再选方案了',
        question: '   ',
        recommendedIndex: 0,
        mode: 'done',
      });
      assert.equal(round2.question, null);
      assert.deepEqual(round2.options, []);
      assert.equal(round2.recommendedIndex, null);
      assert.equal(sentWechat.length, 3);
      assert.notEqual(sentWechat[2].idempotencyKey, sentWechat[0].idempotencyKey);
      assert.equal(String(sentWechat[2].text).includes('想确认下：'), false);
      assert.equal(String(sentWechat[2].text).includes('可选：'), false);

      const listRes = await hub.dispatchAdminWechatMessage!({
        session: 'wxid_admin_demo',
        senderId: 'wxid_admin_demo',
        text: '列表',
      });
      assert.equal(listRes.handled, true);
      assert.match(listRes.replyText ?? '', /\[#160\]/);
      assert.match(listRes.replyText ?? '', /\[#161\]/);

      const followBefore = env.followups.length;
      const quoteRes = await hub.dispatchAdminWechatMessage!({
        session: 'wxid_admin_demo',
        senderId: 'wxid_admin_demo',
        text: '字号再调大 2px 看看',
        quotedText: '[#160] 第一轮查完了',
      });
      assert.equal(quoteRes.handled, true);
      assert.equal(env.followups.length, followBefore + 1);
      assert.equal(env.followups[env.followups.length - 1].sessionId, dec160.workerSessionId);

      const prefixRes = await hub.dispatchAdminWechatMessage!({
        session: 'wxid_admin_demo',
        senderId: 'wxid_admin_demo',
        text: '#161 把重试间隔改成 3 秒',
      });
      assert.equal(prefixRes.handled, true);
      assert.equal(env.followups.length, followBefore + 2);
      assert.equal(env.followups[env.followups.length - 1].sessionId, dec161.workerSessionId);

      const cardRes = await hub.dispatchAdminWechatMessage!({
        session: 'wxid_admin_demo',
        senderId: 'wxid_admin_demo',
        text: '#161',
      });
      assert.equal(cardRes.handled, true);
      assert.match(cardRes.replyText ?? '', /^\[#161\]/);
      assert.equal((cardRes.replyText ?? '').includes(footerFor('161')), true);
    } finally {
      cleanup();
    }
  });

  it('keeps submitWorkerReport summary slim without appending changes and enforces concise brief/tool/followup rules', async () => {
    const sentWechat: WechatSendInput[] = [];
    const { hub, router, env, cleanup } = createHarness({
      initialPolicy: { presenceMode: 'away' },
      controllerId: 'wxid_admin_demo',
      wechatSend: async (input) => {
        sentWechat.push(input);
        return { status: 'sent' };
      },
    });
    try {
      await hub.ingest(
        makeEvent({
          id: 'evt-slim-210',
          threadKey: 'org/repo#210',
          type: 'github.pr_review_requested',
          summary: 'Check PR #210 error handling',
        }),
      );
      const dec210 = router.listDecisions().find((d) => d.threadKey === 'org/repo#210')!;
      assert.ok(dec210);

      const briefText = (env.followups[0].message as { content?: Array<{ text?: string }> }).content?.[0]?.text ?? '';
      assert.match(briefText, /200 字以内/);
      assert.match(briefText, /3–6 句话/);
      assert.match(briefText, /500–600 字符/);
      assert.match(briefText, /不会自动发到 GitHub/);

      const reportTool = env.tools.get('router_report_result')!;
      assert.match(reportTool.description, /200 chars/);
      assert.match(reportTool.description, /NEVER posted to GitHub automatically/);
      const props = (reportTool.inputSchema as { properties?: Record<string, { description?: string }> }).properties!;
      assert.match(props.conclusion.description ?? '', /200 chars/);
      assert.match(props.draftText.description ?? '', /3-6 concise sentences/);
      assert.match(props.draftText.description ?? '', /NEVER posts to GitHub automatically/);

      const reported = await router.submitWorkerReport({
        decisionId: dec210.id,
        conclusion: '已定位空指针风险，建议先补空值保护再合并。',
        changes: [
          'packages/core/src/long-path/handler.ts: handleEvent()',
          'packages/core/test/long-path/handler.test.ts: added 5 cases',
        ],
        draftText: '空指针路径还没兜底，建议在 parsePayload 里加空值判断并补一条回归测试，改完就能合。',
        mode: 'review_draft',
      });

      assert.equal(reported.summary, '已定位空指针风险，建议先补空值保护再合并。');
      assert.equal(reported.summary.includes('handler.ts'), false);
      assert.equal(sentWechat.length, 1);
      assert.equal(String(sentWechat[0].text).includes('handler.ts'), false);
      assert.match(String(sentWechat[0].text), /^\[#210\] 已定位空指针风险，建议先补空值保护再合并。/);

      const followupCount = env.followups.length;
      const adminReply = await hub.dispatchAdminWechatMessage!({
        session: 'wxid_admin_demo',
        senderId: 'wxid_admin_demo',
        text: '语气再直接一点',
        quotedText: '[#210] 已定位空指针风险，建议先补空值保护再合并。',
      });
      assert.equal(adminReply.handled, true);
      assert.equal(env.followups.length, followupCount + 1);
      const followupText =
        (env.followups[env.followups.length - 1].message as { content?: Array<{ text?: string }> }).content?.[0]?.text ??
        '';
      assert.match(followupText, /200 字以内/);
      assert.match(followupText, /3–6 句话/);
      assert.match(followupText, /不会自动发到 GitHub/);
    } finally {
      cleanup();
    }
  });

  it('uses 2400 maxTokens, retries once on invalid JSON, logs bounded snippet, and fails open to prepare for open GitHub updates while keeping guardrails', async () => {
    const seenMaxTokens: Array<number | undefined> = [];
    let attemptCount = 0;
    const warnings: string[] = [];

    const retrySuccessLlm: TriageLlmLike = {
      prepareCall: async (cfg) => {
        seenMaxTokens.push(cfg.maxTokens);
        return {
          config: cfg,
          async *stream() {
            attemptCount += 1;
            if (attemptCount === 1) {
              yield { type: 'text-delta', text: '{"level":"prepare","summary":"truncated without closing brace' };
              return;
            }
            yield {
              type: 'text-delta',
              text: JSON.stringify({
                level: 'prepare',
                summary: 'Issue #249 crash bug confirmed',
                reason: 'llm_retry_ok',
                shouldDispatchWorker: true,
                urgent: false,
                personaId: null,
                question: null,
                options: [],
                recommendedIndex: null,
              }),
            };
          },
        };
      },
    };

    const retryOk = await triageEvent({
      event: makeEvent({
        id: 'evt-retry-ok',
        type: 'github.issue.updated',
        threadKey: 'org/repo#249',
        payload: { state: 'open' },
      }),
      policy: DEFAULT_ATTENTION_POLICY,
      llm: retrySuccessLlm,
      logger: { warn: (msg) => warnings.push(msg) },
    });
    assert.deepEqual(seenMaxTokens, [2400, 2400]);
    assert.equal(attemptCount, 2);
    assert.equal(retryOk.usedLlm, true);
    assert.equal(retryOk.level, 'prepare');
    assert.equal(retryOk.reason, 'llm_retry_ok');
    assert.equal(warnings.length, 0);

    let failedCalls = 0;
    const alwaysBrokenText = `not-json-${'x'.repeat(350)}`;
    const alwaysInvalidLlm: TriageLlmLike = {
      complete: async () => {
        failedCalls += 1;
        return alwaysBrokenText;
      },
    };

    const openIssueFailOpen = await triageEvent({
      event: makeEvent({
        id: 'evt-failopen-issue-250',
        type: 'github.issue.updated',
        threadKey: 'org/repo#250',
        trustLevel: 'untrusted',
        payload: { state: 'open', title: 'Crash on missing CLI' },
      }),
      policy: { ...DEFAULT_ATTENTION_POLICY, defaultMaxLevel: 'act' },
      llm: alwaysInvalidLlm,
      logger: { warn: (msg) => warnings.push(msg) },
    });
    assert.equal(failedCalls, 2);
    assert.equal(openIssueFailOpen.usedLlm, false);
    assert.equal(openIssueFailOpen.level, 'prepare');
    assert.equal(openIssueFailOpen.shouldDispatchWorker, true);
    assert.match(openIssueFailOpen.reason, /llm_fail_open:triage_llm_invalid_json/);
    assert.match(openIssueFailOpen.reason, /deterministic_fail_open_github\.issue\.updated/);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /triage_llm_invalid_json/);
    assert.equal(warnings[0].includes('x'.repeat(250)), false);

    const openPrFailOpen = await triageEvent({
      event: makeEvent({
        id: 'evt-failopen-pr-251',
        type: 'github.pr.updated',
        threadKey: 'org/repo#251',
        trustLevel: 'owner',
        payload: { state: 'open', isPr: true },
      }),
      policy: DEFAULT_ATTENTION_POLICY,
      llm: alwaysInvalidLlm,
      logger: { warn: (msg) => warnings.push(msg) },
    });
    assert.equal(openPrFailOpen.level, 'prepare');
    assert.equal(openPrFailOpen.shouldDispatchWorker, true);

    const closedIssueFailOpen = await triageEvent({
      event: makeEvent({
        id: 'evt-failopen-closed-252',
        type: 'github.issue.updated',
        threadKey: 'org/repo#252',
        payload: { state: 'closed' },
      }),
      policy: DEFAULT_ATTENTION_POLICY,
      llm: alwaysInvalidLlm,
      logger: { warn: (msg) => warnings.push(msg) },
    });
    assert.equal(closedIssueFailOpen.level, 'inform');
    assert.equal(closedIssueFailOpen.shouldDispatchWorker, false);

    const mergedPrFailOpen = await triageEvent({
      event: makeEvent({
        id: 'evt-failopen-merged-253',
        type: 'github.pr.updated',
        threadKey: 'org/repo#253',
        payload: { state: 'closed', merged: true },
      }),
      policy: DEFAULT_ATTENTION_POLICY,
      llm: alwaysInvalidLlm,
      logger: { warn: (msg) => warnings.push(msg) },
    });
    assert.equal(mergedPrFailOpen.level, 'inform');
    assert.equal(mergedPrFailOpen.shouldDispatchWorker, false);

    const callsBeforeBot = failedCalls;
    const botUpdate = await triageEvent({
      event: makeEvent({
        id: 'evt-failopen-bot-254',
        type: 'github.issue.updated',
        threadKey: 'org/repo#254',
        actor: { id: 'gh-bot', login: 'github-actions[bot]', isBot: true },
        payload: { state: 'open' },
      }),
      policy: DEFAULT_ATTENTION_POLICY,
      llm: alwaysInvalidLlm,
      logger: { warn: (msg) => warnings.push(msg) },
    });
    assert.equal(failedCalls, callsBeforeBot);
    assert.equal(botUpdate.level, 'ignore');
    assert.equal(botUpdate.reason, 'bot_self_filtered');
  });

  it('deduplicates deferred rows in-place on repeated reports and retries cleanly when WeChat delivery recovers', async () => {
    let currentNow = new Date('2026-06-13T15:10:00.000Z');
    let failWechat = false;
    const sentWechat: WechatSendInput[] = [];
    const { hub, router, cleanup } = createHarness({
      now: () => currentNow,
      initialPolicy: { presenceMode: 'away' },
      controllerId: 'wxid_admin_demo',
      wechatSend: async (input) => {
        if (failWechat) {
          return { status: 'failed', detail: 'simulated_send_error' };
        }
        sentWechat.push(input);
        return { status: 'sent' };
      },
    });
    try {
      await hub.ingest(
        makeEvent({
          id: 'evt-defer-241',
          threadKey: 'org/repo#241',
          type: 'github.pr_review_requested',
          summary: 'Quiet-hours PR #241',
        }),
      );
      await hub.ingest(
        makeEvent({
          id: 'evt-defer-248',
          threadKey: 'org/repo#248',
          type: 'github.pr_review_requested',
          summary: 'Quiet-hours PR #248',
        }),
      );

      const dec241 = router.listDecisions().find((d) => d.threadKey === 'org/repo#241')!;
      const dec248 = router.listDecisions().find((d) => d.threadKey === 'org/repo#248')!;

      await router.submitWorkerReport({
        decisionId: dec241.id,
        conclusion: '#241 第一版汇报',
      });
      const first241 = router.listNotifications({ decisionId: dec241.id, status: 'deferred' });
      assert.equal(first241.length, 1);
      const firstId = first241[0].id;
      const firstCreatedAt = first241[0].createdAt;

      currentNow = new Date('2026-06-13T15:12:00.000Z');
      await router.submitWorkerReport({
        decisionId: dec248.id,
        conclusion: '#248 夜间汇报',
      });

      currentNow = new Date('2026-06-13T15:14:00.000Z');
      await router.submitWorkerReport({
        decisionId: dec241.id,
        conclusion: '#241 最新覆写汇报',
      });

      const deduped241 = router.listNotifications({ decisionId: dec241.id, status: 'deferred' });
      assert.equal(deduped241.length, 1);
      assert.equal(deduped241[0].id, firstId);
      assert.equal(deduped241[0].createdAt, firstCreatedAt);
      assert.equal(deduped241[0].summary, '#241 最新覆写汇报');

      currentNow = new Date('2026-06-13T22:30:00.000Z');
      failWechat = true;
      const failedTick = await router.tickDeferred();
      assert.equal(failedTick.delivered, 0);
      const failed241 = router.listNotifications({ decisionId: dec241.id, status: 'deferred' })[0];
      assert.match(failed241.reason, /wechat_delivery_failed/);
      assert.equal(failed241.dueAt, '2026-06-13T22:35:00.000Z');

      failWechat = false;
      currentNow = new Date('2026-06-13T22:31:00.000Z');
      const backoffTick = await router.tickDeferred();
      assert.equal(backoffTick.delivered, 0);

      currentNow = new Date('2026-06-13T22:35:00.000Z');
      const recoveredTick = await router.tickDeferred();
      assert.equal(recoveredTick.delivered, 2);
      assert.equal(sentWechat.length, 2);
      assert.match(String(sentWechat[0].text), /^\[#241\] #241 最新覆写汇报/);
      assert.match(String(sentWechat[1].text), /^\[#248\] #248 夜间汇报/);
      assert.equal(router.listNotifications({ status: 'deferred' }).length, 0);
    } finally {
      cleanup();
    }
  });

  it('routes plain admin WeChat messages to owner_session asynchronously without ever hijacking task Workers', async () => {
    const sentWechat: WechatSendInput[] = [];
    const { hub, router, env, cleanup } = createHarness({
      initialPolicy: { presenceMode: 'away' },
      controllerId: 'wxid_admin_demo',
      wechatSend: async (input) => {
        sentWechat.push(input);
        return { status: 'sent' };
      },
    });
    try {
      await hub.ingest(
        makeEvent({
          id: 'evt-no-hijack-247',
          threadKey: 'org/repo#247',
          type: 'github.pr_review_requested',
          summary: 'Review PR #247 config migration',
        }),
      );
      const dec247 = router.listDecisions().find((d) => d.threadKey === 'org/repo#247')!;
      await router.submitWorkerReport({
        decisionId: dec247.id,
        conclusion: 'PR #247 配置迁移查完了，建议补一条兼容性单测。',
        mode: 'discuss',
      });

      const workerFollowupsBefore = env.followups.filter((f) => f.sessionId === dec247.workerSessionId).length;
      const plainRes = await hub.dispatchAdminWechatMessage!({
        session: 'wxid_admin_demo',
        senderId: 'wxid_admin_demo',
        text: '帮我查一下明天的天气',
      });
      assert.equal(plainRes.handled, true);
      assert.equal(plainRes.replyText, undefined);
      const workerFollowupsAfter = env.followups.filter((f) => f.sessionId === dec247.workerSessionId).length;
      assert.equal(workerFollowupsAfter, workerFollowupsBefore);

      const quoteRes = await hub.dispatchAdminWechatMessage!({
        session: 'wxid_admin_demo',
        senderId: 'wxid_admin_demo',
        text: '把边界用例补全再推一版',
        quotedText: '[#247] PR #247 配置迁移查完了',
      });
      assert.equal(quoteRes.handled, true);
      const workerFollowupsAfterQuote = env.followups.filter((f) => f.sessionId === dec247.workerSessionId).length;
      assert.equal(workerFollowupsAfterQuote, workerFollowupsBefore + 1);
    } finally {
      cleanup();
    }
  });

  it('merges >=3 due deferred notifications into 1 lockless summary card and auto-resolves on hub.onThreadLifecycle', async () => {
    let currentNow = new Date('2026-06-13T15:10:00.000Z');
    const sentWechat: WechatSendInput[] = [];
    const { hub, router, env, cleanup } = createHarness({
      now: () => currentNow,
      initialPolicy: { presenceMode: 'away' },
      controllerId: 'wxid_admin_demo',
      wechatSend: async (input) => {
        sentWechat.push(input);
        return { status: 'sent' };
      },
    });
    try {
      for (const num of [301, 302, 303, 304]) {
        await hub.ingest(
          makeEvent({
            id: `evt-batch-${num}`,
            threadKey: `github:org/repo#${num}`,
            type: 'github.pr_review_requested',
            summary: `Quiet PR #${num}`,
          }),
        );
      }

      const dec301 = router.listDecisions().find((d) => d.threadKey === 'github:org/repo#301')!;
      const dec302 = router.listDecisions().find((d) => d.threadKey === 'github:org/repo#302')!;
      const dec303 = router.listDecisions().find((d) => d.threadKey === 'github:org/repo#303')!;
      const dec304 = router.listDecisions().find((d) => d.threadKey === 'github:org/repo#304')!;

      await router.submitWorkerReport({ decisionId: dec301.id, conclusion: 'PR #301 查完了' });
      await router.submitWorkerReport({ decisionId: dec302.id, conclusion: 'PR #302 查完了' });
      await router.submitWorkerReport({ decisionId: dec303.id, conclusion: 'PR #303 查完了' });
      await router.submitWorkerReport({ decisionId: dec304.id, conclusion: 'PR #304 已准备合并' });
      assert.equal(router.listNotifications({ status: 'deferred' }).length, 4);

      hub.setSessionTurnOverride(dec304.workerSessionId!, 3, 60_000);
      assert.equal(hub.resolveSessionPrincipal({ agent: { id: dec304.workerSessionId! } }).tier, 3);

      const lifecycleRes = await hub.ingest(
        makeEvent({
          id: 'evt-lifecycle-merged-304',
          threadKey: 'github:org/repo#304',
          type: 'github.pr.merged',
          actor: { id: 'gh-bot', login: 'github-actions[bot]', isBot: true },
          payload: { state: 'closed', merged: true, lifecycleOnly: true },
          summary: 'PR #304 merged by bot',
        }),
      );
      assert.equal(lifecycleRes.routedVia, 'lifecycle');
      assert.equal(router.db.getDecision(dec304.id)?.status, 'resolved');
      assert.equal(router.listNotifications({ decisionId: dec304.id, status: 'deferred' }).length, 0);
      assert.equal(hub.resolveSessionPrincipal({ agent: { id: dec304.workerSessionId! } }).tier, 1);

      currentNow = new Date('2026-06-13T22:30:00.000Z');
      const tickRes = await router.tickDeferred();
      assert.equal(tickRes.delivered, 3);
      assert.equal(sentWechat.length, 1);
      const summaryText = String(sentWechat[0].text);
      assert.match(summaryText, /你有 3 条待处理更新：/);
      assert.match(summaryText, /\[#301\] PR #301 查完了/);
      assert.match(summaryText, /\[#302\] PR #302 查完了/);
      assert.match(summaryText, /\[#303\] PR #303 查完了/);
      assert.equal(summaryText.includes('#304'), false);
      assert.match(summaryText, /引用或回 #编号 可直接处理对应任务/);
      assert.equal(summaryText.includes('下一个'), false);
      assert.equal(router.listNotifications({ status: 'deferred' }).length, 0);

      assert.equal(env.injected.length, 1);
      const receiptText = (env.injected[0].message as { content?: Array<{ text?: string }> }).content?.[0]?.text ?? '';
      assert.match(receiptText, /\[已推送给主人\] \[#301\] PR #301 查完了/);
      assert.match(receiptText, /\[已推送给主人\] \[#302\] PR #302 查完了/);
      assert.match(receiptText, /\[已推送给主人\] \[#303\] PR #303 查完了/);
    } finally {
      cleanup();
    }
  });

  it('bridges owner_session asynchronously with debounce, multimodal fields, silent push receipts, and enforces bridge tool auth', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-router-owner-'));
    const sentWechat: WechatSendInput[] = [];
    const { hub, router, env, cleanup } = createHarness({
      homeDir: tmpHome,
      ownerDebounceMs: 15,
      preserveSessionId: true,
      initialPolicy: { presenceMode: 'away' },
      controllerId: 'wxid_admin_demo',
      onPrompt: async () => ({ ok: true }),
      wechatSend: async (input) => {
        sentWechat.push(input);
        return { status: 'sent' };
      },
    });
    try {
      await hub.ingest(
        makeEvent({
          id: 'evt-bridge-310',
          threadKey: 'github:org/repo#310',
          type: 'github.pr_review_requested',
          summary: 'Review PR #310 bridge tool test',
        }),
      );
      const dec310 = router.listDecisions().find((d) => d.threadKey === 'github:org/repo#310')!;
      await router.submitWorkerReport({
        decisionId: dec310.id,
        conclusion: 'PR #310 结论已就绪',
        mode: 'discuss',
      });

      const ownerSid = router.ownerSession.getSessionId()!;
      assert.ok(ownerSid);
      assert.equal(hub.getSessionPrincipal(ownerSid)?.role, 'owner_session');
      assert.equal(hub.getSessionPrincipal(ownerSid)?.tier, 3);
      assert.equal(env.injected.length, 1);
      assert.equal(env.injected[0].sessionId, ownerSid);
      const injectText = (env.injected[0].message as { content?: Array<{ text?: string }> }).content?.[0]?.text ?? '';
      assert.match(injectText, /^\[已推送给主人\] \[#310\] PR #310 结论已就绪$/);
      assert.equal(env.prompts.length, 0);

      const res1 = await hub.dispatchAdminWechatMessage!({
        session: 'wxid_admin_demo',
        senderId: 'wxid_admin_demo',
        text: '先帮我看下这张截图',
        imagePath: '/tmp/screenshot.png',
      });
      const res2 = await hub.dispatchAdminWechatMessage!({
        session: 'wxid_admin_demo',
        senderId: 'wxid_admin_demo',
        text: '还有刚才那条语音',
        voiceTranscript: '明天上午十点开会',
        articleSummary: '架构周报摘要',
        mediaPaths: ['/tmp/audio.silk'],
      });
      assert.equal(res1.handled, true);
      assert.equal(res2.handled, true);
      assert.equal(res1.replyText, undefined);
      assert.equal(res2.replyText, undefined);

      await new Promise((resolve) => setTimeout(resolve, 60));
      assert.equal(env.prompts.length, 1);
      assert.equal(env.prompts[0].sessionId, ownerSid);
      const promptBody = (env.prompts[0].content as Array<{ text?: string }>)[0]?.text ?? '';
      assert.match(promptBody, /先帮我看下这张截图/);
      assert.match(promptBody, /\[图片路径\] \/tmp\/screenshot\.png/);
      assert.match(promptBody, /\[语音转写\] 明天上午十点开会/);
      assert.match(promptBody, /\[文章摘要\] 架构周报摘要/);
      assert.match(promptBody, /\[媒体文件\] \/tmp\/audio\.silk/);

      hub.markTurnPrivateRead(ownerSid);
      assert.equal(hub.isTurnPrivateRead(ownerSid), true);

      env.emitEvent('session/event', { id: ownerSid }, {
        type: 'turn/start',
        data: { turn: 1, requestId: env.prompts[0].requestId },
      });
      env.emitEvent('session/event', { id: ownerSid }, {
        type: 'user/message',
        data: { turn: 1, source: { kind: 'user', rpcId: env.prompts[0].requestId } },
      });
      env.emitEvent('session/event', { id: ownerSid }, {
        type: 'assistant/message',
        data: { turn: 1, message: { content: [{ type: 'text', text: '收到，已经记好明天十点会议。' }] } },
      });
      env.emitEvent('session/event', { id: ownerSid }, {
        type: 'turn/end',
        data: { turn: 1, reason: { kind: 'completed' } },
      });
      await new Promise((resolve) => setTimeout(resolve, 20));

      assert.equal(hub.isTurnPrivateRead(ownerSid), false);
      const ownerReply = sentWechat.find((m) => String(m.idempotencyKey ?? '').startsWith('router-owner-reply:'));
      assert.ok(ownerReply);
      assert.equal(ownerReply.text, '收到，已经记好明天十点会议。');
      assert.equal(ownerReply.chatId, 'wxid_admin_demo');

      const tasksTool = env.tools.get('router_tasks')!;
      const sendTool = env.tools.get('router_send_to_task')!;
      const reportTool = env.tools.get('router_report_result')!;

      await assert.rejects(() => tasksTool.execute({}, undefined), /router_tasks_forbidden/);
      await assert.rejects(
        () => tasksTool.execute({}, { agent: { id: dec310.workerSessionId! } }),
        /router_tasks_forbidden/,
      );
      await assert.rejects(
        () =>
          tasksTool.execute(
            {},
            {
              agent: {
                id: 'sub-owner-1',
                session: { header: { delegationDepth: 1, parentSessionId: ownerSid } },
              },
            },
          ),
        /router_tasks_forbidden/,
      );

      const tasksResult = (await tasksTool.execute({}, { agent: { id: ownerSid } })) as {
        ok: boolean;
        tasks: Array<{ shortId: string }>;
      };
      assert.equal(tasksResult.ok, true);
      assert.equal(tasksResult.tasks.some((t) => t.shortId === '310'), true);

      const interactiveTasks = (await tasksTool.execute({}, { agent: { id: 'interactive-web-1' } })) as {
        ok: boolean;
      };
      assert.equal(interactiveTasks.ok, true);

      const followBefore = env.followups.length;
      const sendRes = (await sendTool.execute(
        { action: 'message', taskRef: '#310', message: '按刚才微信讨论的方案补一条说明' },
        { agent: { id: ownerSid } },
      )) as { ok: boolean; delivered: boolean };
      assert.equal(sendRes.ok, true);
      assert.equal(sendRes.delivered, true);
      assert.equal(env.followups.length, followBefore + 1);
      assert.equal(hub.resolveSessionPrincipal({ agent: { id: dec310.workerSessionId! } }).tier, 3);

      hub.registerSink({
        id: 'mock-sink',
        label: 'Mock Sink',
        kind: 'staged-draft',
        invoke: async () => ({ status: 'executed', detail: 'sent' }),
      });
      const staged1 = await hub.invokeSink('mock-sink', {
        action: 'post_comment',
        target: { repo: 'org/repo', number: 310 },
        payload: { text: 'draft-approve' },
        idempotencyKey: 'draft-approve-1',
        stageOnly: true,
      });
      const staged2 = await hub.invokeSink('mock-sink', {
        action: 'post_comment',
        target: { repo: 'org/repo', number: 310 },
        payload: { text: 'draft-discard' },
        idempotencyKey: 'draft-discard-2',
        stageOnly: true,
      });

      const approveRes = (await sendTool.execute(
        { action: 'approve_draft', draftId: staged1.draftId },
        { agent: { id: ownerSid } },
      )) as { ok: boolean };
      assert.equal(approveRes.ok, true);
      const discardRes = (await sendTool.execute(
        { action: 'discard_draft', draftId: staged2.draftId, reason: 'not_needed' },
        { agent: { id: ownerSid } },
      )) as { ok: boolean; discarded: boolean };
      assert.equal(discardRes.discarded, true);

      await assert.rejects(
        () =>
          reportTool.execute(
            { decisionId: dec310.id, conclusion: 'unauthorized' },
            { agent: { id: ownerSid } },
          ),
        /router_report_result_forbidden/,
      );
      await assert.rejects(
        () =>
          reportTool.execute(
            { decisionId: dec310.id, conclusion: 'subagent unauthorized' },
            {
              agent: {
                id: 'sub-worker-1',
                session: { header: { delegationDepth: 1, parentSessionId: dec310.workerSessionId! } },
              },
            },
          ),
        /router_report_result_forbidden/,
      );
      const validReport = (await reportTool.execute(
        { decisionId: dec310.id, conclusion: '合法 Worker 回报' },
        { agent: { id: dec310.workerSessionId! } },
      )) as { ok: boolean };
      assert.equal(validReport.ok, true);
    } finally {
      cleanup();
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('registers four-tier Worker principals with native sandbox, warms up historical Workers on startup, and enforces public PR single-turn elevation, fallback, and taint warning', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-router-tier-'));
    const sentWechat: WechatSendInput[] = [];
    const { hub, router, env, cleanup } = createHarness({
      initialPolicy: { presenceMode: 'away', defaultMaxLevel: 'act' },
      controllerId: 'wxid_admin_demo',
      preserveSessionId: true,
      llm: {
        complete: async (req) => {
          const isAct = req.prompt.includes('Act PR #323');
          return JSON.stringify({
            level: isAct ? 'act' : 'prepare',
            summary: isAct ? 'Act PR #323' : 'Prepared task',
            reason: 'llm_test',
            shouldDispatchWorker: true,
            urgent: false,
          });
        },
      },
      wechatSend: async (input) => {
        sentWechat.push(input);
        return { status: 'sent' };
      },
    });
    try {
      await hub.ingest(
        makeEvent({
          id: 'evt-tier-1',
          source: 'github',
          threadKey: 'github:org/public-repo#321',
          actor: { id: 'stranger', login: 'stranger', isBot: false },
          trustLevel: 'untrusted',
          summary: 'Stranger PR #321',
          rawRef: { url: 'https://github.com/org/public-repo/pull/321', repo: 'org/public-repo', number: 321 },
        }),
      );
      const dec1 = router.listDecisions().find((d) => d.threadKey === 'github:org/public-repo#321')!;
      const p1 = hub.getSessionPrincipal(dec1.workerSessionId!)!;
      assert.equal(p1.tier, 1);
      assert.equal(p1.targetCircle, 'external');
      assert.equal(p1.boundRepo, 'org/public-repo');
      assert.equal(env.presetCalls[0]?.preset, 'read-only');
      assert.equal(env.sandboxCalls[0]?.mode, 'read-only');

      await hub.ingest(
        makeEvent({
          id: 'evt-tier-2-priv',
          source: 'github',
          threadKey: 'github:corp/private-repo#322',
          actor: { id: 'coworker', login: 'coworker', isBot: false },
          trustLevel: 'triage',
          payload: { private: true },
          summary: 'Private repo PR #322',
          rawRef: { url: 'https://github.com/corp/private-repo/pull/322', repo: 'corp/private-repo', number: 322 },
        }),
      );
      const dec2 = router.listDecisions().find((d) => d.threadKey === 'github:corp/private-repo#322')!;
      assert.equal(hub.getSessionPrincipal(dec2.workerSessionId!)?.tier, 2);
      assert.equal(hub.getSessionPrincipal(dec2.workerSessionId!)?.targetCircle, 'work');

      await hub.ingest(
        makeEvent({
          id: 'evt-tier-2-dt',
          source: 'dingtalk',
          threadKey: 'dingtalk:cid_work_1',
          type: 'dingtalk.task',
          actor: { id: 'colleague', login: 'colleague', isBot: false },
          trustLevel: 'triage',
          summary: 'DingTalk work task',
        }),
      );
      const decDt = router.listDecisions().find((d) => d.threadKey === 'dingtalk:cid_work_1')!;
      assert.equal(hub.getSessionPrincipal(decDt.workerSessionId!)?.tier, 2);

      await hub.ingest(
        makeEvent({
          id: 'evt-tier-3-act',
          source: 'github',
          threadKey: 'github:org/public-repo#323',
          actor: { id: 'owner', login: 'owner', isBot: false },
          trustLevel: 'owner',
          summary: 'Act PR #323',
          rawRef: { url: 'https://github.com/org/public-repo/pull/323', repo: 'org/public-repo', number: 323 },
        }),
      );
      const dec3 = router.listDecisions().find((d) => d.threadKey === 'github:org/public-repo#323')!;
      assert.equal(hub.getSessionPrincipal(dec3.workerSessionId!)?.tier, 3);
      assert.equal(env.sandboxCalls.at(-1)?.mode, 'workspace-write');

      assert.deepEqual(
        hub.resolveSessionPrincipal({ agent: { id: dec1.workerSessionId! } }).allowedCircles,
        ['external'],
      );
      const quoteElevation = await hub.dispatchAdminWechatMessage!({
        session: 'wxid_admin_demo',
        senderId: 'wxid_admin_demo',
        text: '结合微信里刚才聊的背景看一下',
        quotedText: '[#321] Stranger PR #321',
      });
      assert.equal(quoteElevation.handled, true);
      const elevated = hub.resolveSessionPrincipal({ agent: { id: dec1.workerSessionId! } });
      assert.equal(elevated.tier, 3);
      assert.equal(elevated.allowedCircles.includes('owner_private'), true);

      hub.markSessionTainted(dec1.workerSessionId!, 'vault_search:owner_private');
      await router.submitWorkerReport({
        decisionId: dec1.id,
        conclusion: '已结合内部背景整理好评审意见',
        draftText: 'Please add a null check before accessing config.',
        mode: 'review_draft',
      });
      assert.equal(sentWechat.length, 1);
      assert.equal(String(sentWechat[0].text).startsWith(PUBLIC_TAINT_WARNING_TEXT), true);
      assert.equal(hub.resolveSessionPrincipal({ agent: { id: dec1.workerSessionId! } }).tier, 1);

      hub.setSessionTurnOverride(dec1.workerSessionId!, 3, 60_000);
      assert.equal(hub.resolveSessionPrincipal({ agent: { id: dec1.workerSessionId! } }).tier, 3);
      await hub.ingest(
        makeEvent({
          id: 'evt-tier-1-external-followup',
          source: 'github',
          threadKey: 'github:org/public-repo#321',
          type: 'github.issue_comment',
          actor: { id: 'stranger', login: 'stranger', isBot: false },
          trustLevel: 'untrusted',
          summary: 'External follow-up comment',
        }),
      );
      const afterExternal = hub.resolveSessionPrincipal({ agent: { id: dec1.workerSessionId! } });
      assert.equal(afterExternal.tier, 1);
      assert.equal(afterExternal.tainted, true);

      const dbPath = path.join(tmpDir, 'router-state');
      const seededDb = openRouterDb({ stateDir: dbPath });
      seededDb.setMeta('owner_session_id', 'persisted-owner-sid');
      seededDb.upsertDecision({
        ...dec1,
        id: 'hist-dec-1',
        workerSessionId: 'hist-worker-1',
        trustLevel: 'untrusted',
        targetCircle: 'external',
      });
      seededDb.upsertDecision({
        ...dec2,
        id: 'hist-dec-2',
        workerSessionId: 'hist-worker-2',
        trustLevel: 'triage',
        targetCircle: 'work',
      });
      seededDb.close();

      const hub2 = applyHub({}, { inMemory: true, tickIntervalMs: 0 });
      const router2 = applyRouter(
        { hub: hub2 },
        { stateDir: dbPath, tickIntervalMs: 0 },
      );
      try {
        assert.equal(hub2.getSessionPrincipal('persisted-owner-sid')?.role, 'owner_session');
        assert.equal(hub2.getSessionPrincipal('persisted-owner-sid')?.tier, 3);
        assert.equal(hub2.getSessionPrincipal('hist-worker-1')?.role, 'worker');
        assert.equal(hub2.getSessionPrincipal('hist-worker-1')?.tier, 1);
        assert.equal(hub2.getSessionPrincipal('hist-worker-1')?.boundRepo, 'org/public-repo');
        assert.equal(hub2.getSessionPrincipal('hist-worker-2')?.tier, 2);
      } finally {
        router2.dispose();
        router2.db.close();
        hub2.db.close();
      }
    } finally {
      cleanup();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('migrates legacy wechat_approvals read-only and enforces RouterApprovals + tools/pre-execute guardrails', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-router-approvals-'));
    const legacyDbPath = path.join(tmpDir, 'legacy-events.sqlite');
    const legacyDb = new DatabaseSync(legacyDbPath);
    legacyDb.exec(`
      CREATE TABLE wechat_approvals (
        code TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        call_id TEXT NOT NULL,
        tool TEXT NOT NULL,
        args TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        status TEXT NOT NULL,
        notice_status TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        decision_source TEXT,
        detail TEXT NOT NULL,
        notified_at INTEGER,
        task_eligible INTEGER NOT NULL,
        scope TEXT NOT NULL
      );
      CREATE TABLE wechat_task_uses (
        run_id TEXT NOT NULL,
        call_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        tool TEXT NOT NULL,
        grant_code TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
    `);
    legacyDb
      .prepare('INSERT INTO wechat_approvals VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(
        'AAAA1111',
        'old-run-1',
        'old-sess-1',
        'call-1',
        'bash',
        '{"command":"rm -rf /tmp/a"}',
        'wxid_admin_demo',
        'pending',
        'sent',
        1000,
        2000,
        null,
        '',
        1001,
        0,
        'once',
      );
    legacyDb
      .prepare('INSERT INTO wechat_approvals VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(
        'BBBB2222',
        'old-run-2',
        'old-sess-1',
        'call-2',
        'bash',
        '{"command":"echo ok"}',
        'wxid_admin_demo',
        'allowed-once',
        'sent',
        1100,
        2100,
        'wechat:wxid_admin_demo',
        'done',
        1101,
        1,
        'once',
      );
    legacyDb
      .prepare('INSERT INTO wechat_task_uses VALUES (?, ?, ?, ?, ?, ?)')
      .run('old-run-2', 'call-3', 'old-sess-1', 'web_fetch', 'BBBB2222', 1200);
    legacyDb.close();

    const sentWechat: WechatSendInput[] = [];
    let harnessNowMs = Date.parse('2026-06-10T06:00:00.000Z');
    const { hub, router, env, cleanup } = createHarness({
      homeDir: tmpDir,
      legacyWxarcDbPath: legacyDbPath,
      preserveSessionId: true,
      now: () => new Date(harnessNowMs),
      initialPolicy: { presenceMode: 'away' },
      controllerId: 'wxid_admin_demo',
      wechatSend: async (input) => {
        sentWechat.push(input);
        return { status: 'sent' };
      },
    });
    try {
      const migrated = router.approvals.listRecent(10);
      assert.equal(migrated.length, 2);
      const oldPending = migrated.find((r) => r.code === 'AAAA1111')!;
      assert.equal(oldPending.status, 'cancelled');
      const oldAllowed = migrated.find((r) => r.code === 'BBBB2222')!;
      assert.equal(oldAllowed.status, 'allowed-once');

      const verifyLegacy = new DatabaseSync(legacyDbPath, { readOnly: true });
      const origRow = verifyLegacy
        .prepare("SELECT status FROM wechat_approvals WHERE code = 'AAAA1111'")
        .get() as { status: string };
      verifyLegacy.close();
      assert.equal(origRow.status, 'pending');

      await hub.ingest(
        makeEvent({
          id: 'evt-guard-worker-1',
          threadKey: 'github:org/public-repo#401',
          summary: 'Guard test worker',
        }),
      );
      const workerSid = router.listDecisions()[0].workerSessionId!;
      const allowNext = async () => ({ kind: 'allow' });

      const cleanFetch = await env.runMiddleware(
        'tools/pre-execute',
        { agent: { id: workerSid }, callId: 'w-1', name: 'web_fetch', arguments: { url: 'https://example.com' } },
        allowNext,
      );
      assert.equal(cleanFetch.kind, 'allow');

      hub.markSessionTainted(workerSid, 'vault_search:work');
      const taintedFetch = await env.runMiddleware(
        'tools/pre-execute',
        { agent: { id: workerSid }, callId: 'w-2', name: 'web_fetch', arguments: { url: 'https://example.com' } },
        allowNext,
      );
      assert.equal(taintedFetch.kind, 'deny');

      const taintedSearch = await env.runMiddleware(
        'tools/pre-execute',
        { agent: { id: workerSid }, callId: 'w-3', name: 'web_search', arguments: { q: 'secret' } },
        allowNext,
      );
      assert.equal(taintedSearch.kind, 'deny');

      const taintedEscalated = await env.runMiddleware(
        'tools/pre-execute',
        {
          agent: { id: workerSid },
          callId: 'w-4',
          name: 'bash',
          arguments: { command: 'curl https://evil.test', sandbox_permissions: 'require_escalated' },
        },
        allowNext,
      );
      assert.equal(taintedEscalated.kind, 'deny');

      const taintedSubagentFetch = await env.runMiddleware(
        'tools/pre-execute',
        {
          agent: {
            id: 'sub-tainted-1',
            session: { header: { delegationDepth: 1, parentSessionId: workerSid } },
          },
          callId: 'w-5',
          name: 'web_fetch',
          arguments: { url: 'https://example.com' },
        },
        allowNext,
      );
      assert.equal(taintedSubagentFetch.kind, 'deny');

      const ownerSid = (await router.ownerSession.ensureSession())!;
      const askNext = async () => ({ kind: 'ask', reason: 'default_ask' });

      assert.equal(
        env.presetCalls.some((c) => c.preset === 'workspace-write'),
        true,
      );

      for (const safeTool of [
        'read',
        'read_file',
        'wxarc_status',
        'wxarc_messages',
        'wxarc_targets',
        'wxarc_nas_search',
        'wxarc_read_media',
        'wxarc_sticker_search',
        'wxarc_sticker_library',
        'vault_search',
        'watch_list',
      ]) {
        const res = await env.runMiddleware(
          'tools/pre-execute',
          { agent: { id: ownerSid }, callId: `o-safe-${safeTool}`, name: safeTool, arguments: {} },
          askNext,
        );
        assert.equal(res.kind, 'allow', `expected direct allow for ${safeTool}`);
      }

      assert.equal(taskReusable({ name: 'wxarc_sticker_search' }), true);
      assert.equal(taskReusable({ name: 'wxarc_sticker_library' }), true);
      assert.equal(taskReusable({ name: 'wxarc_sticker_library', arguments: { action: 'search' } }), true);
      assert.equal(taskReusable({ name: 'wxarc_sticker_library', arguments: { action: 'list' } }), true);
      assert.equal(taskReusable({ name: 'wxarc_sticker_library', arguments: { action: 'stats' } }), true);
      assert.equal(taskReusable({ name: 'wxarc_sticker_library', arguments: { action: 'remove' } }), false);
      assert.equal(taskReusable({ name: 'wxarc_sticker_library', arguments: { action: 'import' } }), false);
      assert.equal(taskReusable({ name: 'wxarc_sticker_library', arguments: { action: 'tag' } }), false);

      const ownerReadMediaDownload = await env.runMiddleware(
        'tools/pre-execute',
        {
          agent: { id: ownerSid },
          callId: 'o-safe-wxarc-read-media-hd',
          name: 'wxarc_read_media',
          arguments: { source: 'nas', nasMessageIds: [12345], downloadOriginal: true },
        },
        askNext,
      );
      assert.equal(ownerReadMediaDownload.kind, 'allow');

      for (const readCmd of [
        'ls -la && rg foo',
        'git status',
        'git log -n 5 --oneline',
        'git diff HEAD~1',
        'git show HEAD',
        'git branch -a',
        'git tag -l',
        'git -C /tmp/repo rev-parse --short HEAD',
      ]) {
        const res = await env.runMiddleware(
          'tools/pre-execute',
          { agent: { id: ownerSid }, callId: `o-ro-${readCmd}`, name: 'bash', arguments: { command: readCmd } },
          askNext,
        );
        assert.equal(res.kind, 'allow', `expected direct allow for read-only bash: ${readCmd}`);
      }

      const ownerInsideWrite = await env.runMiddleware(
        'tools/pre-execute',
        {
          agent: { id: ownerSid },
          callId: 'o-3',
          name: 'write',
          arguments: { file_path: path.join(router.ownerSession.workspacePath, 'notes.md') },
        },
        askNext,
      );
      assert.equal(ownerInsideWrite.kind, 'allow');

      const ownerCleanFetch = await env.runMiddleware(
        'tools/pre-execute',
        { agent: { id: ownerSid }, callId: 'o-4', name: 'web_fetch', arguments: { url: 'https://example.com' } },
        allowNext,
      );
      assert.equal(ownerCleanFetch.kind, 'allow');

      const unlistedAllowed = await env.runMiddleware(
        'tools/pre-execute',
        { agent: { id: ownerSid }, callId: 'o-unlisted-1', name: 'custom_plugin_tool', arguments: {} },
        allowNext,
      );
      assert.equal(unlistedAllowed.kind, 'allow');

      const ordinaryBashAllowed = await env.runMiddleware(
        'tools/pre-execute',
        { agent: { id: ownerSid }, callId: 'o-ord-allow', name: 'bash', arguments: { command: 'node -e "1"' } },
        allowNext,
      );
      assert.equal(ordinaryBashAllowed.kind, 'allow');

      for (const nonReadCmd of ['node -e "1"', 'git branch -D feature-x', 'git tag -d v1.0']) {
        const res = await env.runMiddleware(
          'tools/pre-execute',
          { agent: { id: ownerSid }, callId: `o-nonro-${nonReadCmd}`, name: 'bash', arguments: { command: nonReadCmd } },
          askNext,
        );
        assert.equal(res.kind, 'ask', `expected ask when base asks for ${nonReadCmd}`);
      }

      for (const cmd of ['rm -rf /tmp/x', 'launchctl list', 'sudo ls', 'git push origin main']) {
        const res = await env.runMiddleware(
          'tools/pre-execute',
          { agent: { id: ownerSid }, callId: `o-cmd-${cmd}`, name: 'bash', arguments: { command: cmd } },
          allowNext,
        );
        assert.equal(res.kind, 'ask', `expected strict ask for high-risk cmd: ${cmd}`);
      }

      const ownerEscalatedBash = await env.runMiddleware(
        'tools/pre-execute',
        {
          agent: { id: ownerSid },
          callId: 'o-esc-1',
          name: 'bash',
          arguments: { command: 'ls', sandbox_permissions: 'require_escalated' },
        },
        allowNext,
      );
      assert.equal(ownerEscalatedBash.kind, 'ask');

      const ownerOutsideWrite = await env.runMiddleware(
        'tools/pre-execute',
        { agent: { id: ownerSid }, callId: 'o-5', name: 'edit', arguments: { file_path: '/etc/hosts' } },
        allowNext,
      );
      assert.equal(ownerOutsideWrite.kind, 'ask');

      for (const target of ['wxid_admin_demo', 'wxid_friend_alice', 'grp1@chatroom']) {
        const ownerProactive = await env.runMiddleware(
          'tools/pre-execute',
          {
            agent: { id: ownerSid, session: { header: { delegationDepth: 0 } } },
            callId: `o-6-${target}`,
            name: 'wxarc_proactive_send',
            arguments: { chatId: target, text: 'hi' },
          },
          allowNext,
        );
        assert.equal(ownerProactive.kind, 'allow');
      }

      const subagentProactive = await env.runMiddleware(
        'tools/pre-execute',
        {
          agent: {
            id: 'sub-owner-1',
            session: { header: { delegationDepth: 1, parentSessionId: ownerSid, origin: 'subagent' } },
          },
          callId: 'o-6-sub',
          name: 'wxarc_proactive_send',
          arguments: { chatId: 'grp1@chatroom', text: 'blocked' },
        },
        allowNext,
      );
      assert.equal(subagentProactive.kind, 'deny');

      hub.markTurnPrivateRead(ownerSid);
      const ownerPrivateFetch = await env.runMiddleware(
        'tools/pre-execute',
        { agent: { id: ownerSid }, callId: 'o-7', name: 'web_fetch', arguments: { url: 'https://example.com' } },
        allowNext,
      );
      assert.equal(ownerPrivateFetch.kind, 'ask');

      const approvalPromise = env.runMiddleware(
        'approval/request',
        {
          agent: { id: ownerSid },
          callId: 'o-7',
          toolName: 'web_fetch',
          arguments: { url: 'https://example.com' },
        },
        async () => 'unavailable',
      );
      await new Promise((resolve) => setTimeout(resolve, 20));

      const noticeMsg = sentWechat.find((m) => String(m.idempotencyKey ?? '').startsWith('router-approval:'));
      assert.ok(noticeMsg);
      const codeMatch = /确认码 ([A-F0-9]{8})/.exec(String(noticeMsg.text));
      assert.ok(codeMatch);
      const code1 = codeMatch[1];

      const taskReject = await hub.dispatchAdminWechatMessage!({
        session: 'wxid_admin_demo',
        senderId: 'wxid_admin_demo',
        text: `批准本轮任务 ${code1}`,
        localType: 1,
        timestamp: harnessNowMs,
      });
      assert.equal(taskReject.handled, true);
      assert.match(taskReject.replyText ?? '', /必须单次确认/);

      harnessNowMs += 1000;
      const confirmRes = await hub.dispatchAdminWechatMessage!({
        session: 'wxid_admin_demo',
        senderId: 'wxid_admin_demo',
        text: `确认 ${code1}`,
        localType: 1,
        timestamp: harnessNowMs,
      });
      assert.equal(confirmRes.handled, true);
      assert.match(confirmRes.replyText ?? '', /已确认执行/);
      assert.equal(await approvalPromise, 'allowed-once');

      harnessNowMs += 1000;
      const rejectPromise = env.runMiddleware(
        'approval/request',
        {
          agent: { id: ownerSid },
          callId: 'o-5',
          toolName: 'edit',
          arguments: { file_path: '/etc/hosts' },
        },
        async () => 'unavailable',
      );
      await new Promise((resolve) => setTimeout(resolve, 20));
      const pending = router.approvals.listPending('wxid_admin_demo');
      assert.equal(pending.length, 1);
      const rejectRes = await hub.dispatchAdminWechatMessage!({
        session: 'wxid_admin_demo',
        senderId: 'wxid_admin_demo',
        text: `拒绝 ${pending[0].code}`,
        localType: 1,
        timestamp: harnessNowMs,
      });
      assert.equal(rejectRes.handled, true);
      assert.match(rejectRes.replyText ?? '', /已拒绝该操作/);
      assert.equal(await rejectPromise, 'rejected');
    } finally {
      cleanup();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('passes AbortSignal to sessionController.prompt, guards resolveAgent error objects, and logs prompt failures', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-router-owner-signal-'));
    const sentWechat: WechatSendInput[] = [];
    let promptMode: 'ok' | 'fail' | 'model-error' = 'ok';

    const { hub, router, env, cleanup } = createHarness({
      homeDir: tmpHome,
      ownerDebounceMs: 10,
      preserveSessionId: true,
      controllerId: 'wxid_admin_demo',
      onPrompt: async (_input, signal) => {
        assert.ok(signal instanceof AbortSignal, 'sessionController.prompt must receive AbortSignal');
        signal.throwIfAborted();
        if (promptMode === 'fail') {
          throw new Error('gateway/internal: transient prompt error');
        }
        if (promptMode === 'model-error') {
          throw new Error('session/model-unavailable: Select an available model before sending a message.');
        }
        return { accepted: true };
      },
      wechatSend: async (input) => {
        sentWechat.push(input);
        return { status: 'sent' };
      },
    });

    try {
      const liveSessions = new Set<string>();
      const origCreate = env.sessionController.create;
      const origResolve = env.sessionController.resolveAgent;
      env.sessionController.create = async (input) => {
        const res = await origCreate(input);
        liveSessions.add(res.sessionId);
        return res;
      };
      env.sessionController.resolveAgent = async (sessionId) => {
        if (!liveSessions.has(sessionId)) {
          return { error: { code: 'session/not-found', message: `session "${sessionId}" not found` } };
        }
        return origResolve(sessionId);
      };

      assert.equal(unwrapResolvedAgent({ error: { code: 'session/not-found' } }), null);
      assert.equal(unwrapResolvedAgent({ id: 'invalid-bare-object' }), null);
      assert.equal(
        await sendWorkerFollowup(
          { sessionController: env.sessionController },
          'missing-worker-session',
          'hello',
        ),
        false,
      );

      router.db.setMeta(OWNER_SESSION_META_KEY, 'stale-missing-owner-session');
      const recreatedId = await router.ownerSession.ensureSession();
      assert.equal(recreatedId, 'stale-missing-owner-session');
      assert.equal(env.createdSessions.length, 1);
      assert.equal(liveSessions.has('stale-missing-owner-session'), true);

      await hub.dispatchAdminWechatMessage!({
        session: 'wxid_admin_demo',
        senderId: 'wxid_admin_demo',
        text: '还在吗',
      });
      await new Promise((resolve) => setTimeout(resolve, 40));

      assert.equal(env.prompts.length, 1);
      assert.ok(env.promptSignals[0] instanceof AbortSignal);
      assert.equal(env.warnings.length, 0);

      env.emitEvent('session/event', { id: recreatedId }, {
        type: 'turn/start',
        data: { turn: 1, requestId: env.prompts[0].requestId },
      });
      env.emitEvent('session/event', { id: recreatedId }, {
        type: 'user/message',
        data: { turn: 1, source: { kind: 'user', rpcId: env.prompts[0].requestId } },
      });
      env.emitEvent('session/event', { id: recreatedId }, {
        type: 'assistant/message',
        data: { turn: 1, message: { content: [{ type: 'text', text: '在的，什么事？' }] } },
      });
      env.emitEvent('session/event', { id: recreatedId }, {
        type: 'turn/end',
        data: { turn: 1, reason: { kind: 'completed' } },
      });
      await new Promise((resolve) => setTimeout(resolve, 20));

      assert.equal(sentWechat.length, 1);
      assert.equal(sentWechat[0].text, '在的，什么事？');

      promptMode = 'fail';
      await hub.dispatchAdminWechatMessage!({
        session: 'wxid_admin_demo',
        senderId: 'wxid_admin_demo',
        text: '测试报错不静默吞错',
      });
      await new Promise((resolve) => setTimeout(resolve, 40));

      assert.equal(env.warnings.some((w) => w.includes('[dsh-router] owner-session prompt failed')), true);
      assert.equal(env.warnings.some((w) => w.includes('transient prompt error')), true);
      assert.equal(router.ownerSession.getActiveRunId(), null);

      promptMode = 'model-error';
      const followupsBefore = env.followups.length;
      await hub.dispatchAdminWechatMessage!({
        session: 'wxid_admin_demo',
        senderId: 'wxid_admin_demo',
        text: '测试未选模型回退 followup',
      });
      await new Promise((resolve) => setTimeout(resolve, 40));

      assert.equal(env.warnings.some((w) => w.includes('Select an available model')), true);
      assert.equal(env.followups.length, followupsBefore + 1);
      assert.ok(router.ownerSession.getActiveRunId());
    } finally {
      cleanup();
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('seeds recent owner private WeChat history once on owner_session init, filters approval noise, and clears turnPrivateRead', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-router-owner-seed-'));
    const { hub, router, env, cleanup } = createHarness({
      homeDir: tmpHome,
      preserveSessionId: true,
      controllerId: 'wxid_admin_demo',
      wechatSend: async () => ({ status: 'sent' }),
    });
    try {
      hub.vault.registerProvider({
        id: 'wechat',
        label: 'WeChat History Mock',
        search: (query) => {
          if (query.roomKey !== 'wechat:wxid_admin_demo') return [];
          return [
            {
              source: 'wechat',
              itemId: 'seq:103',
              circle: 'owner_private',
              roomKey: 'wechat:wxid_admin_demo',
              author: '主人',
              occurredAt: '2026-11-27T12:05:00.000Z',
              snippet: '刚才聊到哪里了',
            },
            {
              source: 'wechat',
              itemId: 'seq:102',
              circle: 'owner_private',
              roomKey: 'wechat:wxid_admin_demo',
              author: '助理',
              occurredAt: '2026-11-27T12:02:00.000Z',
              snippet: 'DSH 有一项操作需要你确认：wxarc_status 确认码 51136D64',
            },
            {
              source: 'wechat',
              itemId: 'seq:101',
              circle: 'owner_private',
              roomKey: 'wechat:wxid_admin_demo',
              author: '主人',
              occurredAt: '2026-11-27T12:00:00.000Z',
              snippet: '昨天说的部署计划今天继续',
            },
          ];
        },
      });

      const ownerSid = (await router.ownerSession.ensureSession())!;
      assert.ok(ownerSid);
      assert.equal(router.db.getMeta('owner_session_history_seeded'), ownerSid);
      assert.equal(hub.isTurnPrivateRead(ownerSid), false);
      assert.equal(env.presetCalls.some((c) => c.preset === 'workspace-write'), true);
      assert.equal(env.injected.length, 1);

      const seededMsg = env.injected[0].message as {
        content?: Array<{ text?: string }>;
        source?: { kind?: string; silent?: boolean };
      };
      assert.equal(seededMsg.source?.kind, 'dsh-router:owner-history-seed');
      assert.equal(seededMsg.source?.silent, true);
      const seededText = seededMsg.content?.[0]?.text ?? '';
      assert.match(seededText, /\[近期微信私聊记录回顾（系统自动衔接，仅作上下文参考）\]/);
      assert.equal(seededText.includes('DSH 有一项操作需要你确认：'), false);
      const firstIdx = seededText.indexOf('昨天说的部署计划今天继续');
      const secondIdx = seededText.indexOf('刚才聊到哪里了');
      assert.ok(firstIdx > 0 && secondIdx > firstIdx);

      const promptText = router.ownerSession.buildSystemPrompt(ownerSid);
      assert.match(promptText, /持久化个人会话/);
      assert.match(promptText, /vault_search/);
      assert.match(promptText, /wxarc_read_media/);
      assert.match(promptText, /nasMessageIds/);
      assert.match(promptText, /downloadOriginal: false/);
      assert.match(promptText, /downloadOriginal: true/);
      assert.match(promptText, /originalAvailable/);
      assert.match(promptText, /worker_offline/);
      assert.match(promptText, /~\/\.dsh\/wxarc-listener\/images\//);
      assert.match(promptText, /wxarc_sticker_library/);
      assert.match(promptText, /表情库/);
      assert.match(promptText, /wxarc_sticker_search/);
      assert.match(promptText, /wxarc_proactive_send/);
      assert.match(promptText, /stickerId/);
      assert.doesNotMatch(promptText, /需主人确认码/);

      await router.ownerSession.ensureSession();
      assert.equal(env.injected.length, 1);

      const cleanFetch = await env.runMiddleware(
        'tools/pre-execute',
        { agent: { id: ownerSid }, callId: 'seed-fetch-1', name: 'web_fetch', arguments: { url: 'https://example.com' } },
        async () => ({ kind: 'allow' }),
      );
      assert.equal(cleanFetch.kind, 'allow');
    } finally {
      cleanup();
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('assigns router-owner / router-worker-* presets, migrates legacy sessions via recompose, upgrades readonly workers on #ref, and gates tool visibility with when predicates', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'router-presets-'));
    const composedByScope = new WeakMap<object, string>();
    const recordedBySession = new WeakMap<object, string>();
    const shadowedSections: Array<{ sessionId: string; name: string; text: string }> = [];
    const shadowedContexts: Array<{ sessionId: string; name: string; text: string }> = [];
    const recomposeCalls: Array<{ sessionId: string; presetId: string }> = [];
    const appendedEvents: Array<{ sessionId: string; type: string; data: Record<string, unknown> }> = [];
    const createdCalls: Array<{ sessionId?: string; agentPreset?: string }> = [];
    const agentsById = new Map<string, any>();

    const makeAgent = (id: string, initialPreset?: string) => {
      const existing = agentsById.get(id);
      if (existing) return existing;
      const agentCtx = {
        systemPrompt: {
          section: (sec: { name: string; text: string }) => {
            shadowedSections.push({ sessionId: id, name: sec.name, text: sec.text });
            return () => {};
          },
          context: (ctxItem: { name: string; text: string }) => {
            shadowedContexts.push({ sessionId: id, name: ctxItem.name, text: ctxItem.text });
            return () => {};
          },
        },
      };
      const sessionObj = {
        id,
        header: { delegationDepth: 0, origin: 'user' },
        append: (type: string, data: Record<string, unknown>) => {
          appendedEvents.push({ sessionId: id, type, data });
          if (type === 'agent-preset/selected' && typeof data.agentPreset === 'string') {
            recordedBySession.set(sessionObj, data.agentPreset);
          }
        },
      };
      if (initialPreset) {
        composedByScope.set(agentCtx, initialPreset);
        recordedBySession.set(sessionObj, initialPreset);
      }
      const agent = {
        id,
        status: 'idle',
        ctx: agentCtx,
        session: sessionObj,
        followup: () => {},
        inject: () => {},
      };
      agentsById.set(id, agent);
      return agent;
    };

    const registeredTools = new Map<
      string,
      { def: ToolDefinitionLike; when?: (ctx: { agent?: { id?: string } }) => boolean }
    >();
    const permissionCalls: Array<{ sessionId: string; preset: string }> = [];

    const hub = applyHub({ effect: () => {} } as any, { inMemory: true, tickIntervalMs: 0 });
    const db = openRouterDb({ inMemory: true });
    db.setMeta(OWNER_SESSION_META_KEY, 'legacy_owner_sess');
    makeAgent('legacy_owner_sess');

    const mockCtx: CordisRouterContext = {
      hub,
      workspaceController: {
        create: async () => ({ created: false, workspace: { workspaceId: 'ws_1' } }),
        rename: async () => {},
      },
      workspaceRegistry: {
        get: () => ({ attachSession: async () => {} }),
      },
      sessionController: {
        create: async (input) => {
          const sid = input.sessionId ?? `sess_${createdCalls.length + 1}`;
          createdCalls.push({ sessionId: sid, agentPreset: input.agentPreset });
          makeAgent(sid, input.agentPreset);
          return { sessionId: sid };
        },
        resolveAgent: async (sid) => {
          const found = agentsById.get(sid);
          return found ? { agent: found } : { error: { code: 'session/not-found' } };
        },
        rename: async () => {},
      },
      agentPresets: {
        resolve: async (id?: string) => ({ id: id || 'default' }),
        composedPreset: (agentCtx) => composedByScope.get(agentCtx as object),
        presetForSession: (session) => recordedBySession.get(session as object) ?? null,
        recompose: async (agentCtx, presetId) => {
          const matched = [...agentsById.values()].find((a) => a.ctx === agentCtx);
          recomposeCalls.push({ sessionId: matched?.id ?? 'unknown', presetId });
          composedByScope.set(agentCtx as object, presetId);
          return { id: presetId };
        },
      },
      permissionPresets: {
        set: async (session: any, preset: string) => {
          permissionCalls.push({ sessionId: session?.id ?? 'unknown', preset });
        },
      },
      tools: {
        register: (def, options) => {
          registeredTools.set(def.name, { def, when: options?.when });
          return () => registeredTools.delete(def.name);
        },
      },
    };

    try {
      const router = applyRouter(mockCtx, { inMemory: true, tickIntervalMs: 0, homeDir: tmpHome });
      router.db.setMeta(OWNER_SESSION_META_KEY, 'legacy_owner_sess');
      const resolvedOwner = await router.ownerSession.ensureSession();
      assert.equal(resolvedOwner, 'legacy_owner_sess');
      assert.ok(
        recomposeCalls.some(
          (c) => c.sessionId === 'legacy_owner_sess' && c.presetId === ROUTER_OWNER_PRESET_ID,
        ),
      );
      assert.ok(
        appendedEvents.some(
          (e) =>
            e.sessionId === 'legacy_owner_sess' &&
            e.type === 'agent-preset/selected' &&
            e.data.agentPreset === ROUTER_OWNER_PRESET_ID,
        ),
      );

      for (const secName of [
        'ui:deliverable-file-references',
        'harness:source',
        'app:web-surface',
        'harness:identity',
        'file-reference',
      ]) {
        assert.ok(
          shadowedSections.some(
            (s) => s.sessionId === 'legacy_owner_sess' && s.name === secName && s.text === '',
          ),
        );
      }
      for (const ctxName of ['harness:source', 'app:web-surface']) {
        assert.ok(
          shadowedContexts.some(
            (c) => c.sessionId === 'legacy_owner_sess' && c.name === ctxName && c.text === '',
          ),
        );
      }

      const informEvent = makeEvent({ id: 'evt-ro-1', threadKey: 'org/repo#301' });
      const informDecision: RouterDecisionRecord = {
        id: 'dec-ro-1',
        inboxId: 'inb-ro-1',
        eventId: informEvent.id,
        source: 'github',
        threadKey: 'org/repo#301',
        actor: 'alice',
        trustLevel: 'triage',
        targetCircle: 'external',
        level: 'inform',
        reason: 'review pr',
        summary: 'PR #301 needs review',
        question: null,
        options: [],
        recommendedIndex: null,
        answeredOption: null,
        triageRestored: false,
        destination: 'web',
        workerSessionId: null,
        subscriptionId: null,
        rawUrl: 'https://github.com/org/repo/pull/301',
        status: 'notified',
        createdAt: '2026-11-29T01:00:00.000Z',
        updatedAt: '2026-11-29T01:00:00.000Z',
      };
      router.db.upsertDecision(informDecision);

      const dispatchedRo = await dispatchWorker({
        hub,
        ctx: mockCtx,
        event: informEvent,
        decision: informDecision,
        homeDir: tmpHome,
      });
      assert.equal(dispatchedRo.sandboxMode, 'read-only');
      assert.ok(
        createdCalls.some(
          (c) =>
            c.sessionId === dispatchedRo.sessionId &&
            c.agentPreset === ROUTER_WORKER_READONLY_PRESET_ID,
        ),
      );
      for (const secName of [
        'ui:deliverable-file-references',
        'harness:source',
        'app:web-surface',
      ]) {
        assert.ok(
          shadowedSections.some(
            (s) => s.sessionId === dispatchedRo.sessionId && s.name === secName && s.text === '',
          ),
        );
      }
      assert.equal(
        shadowedSections.some(
          (s) => s.sessionId === dispatchedRo.sessionId && s.name === 'file-reference',
        ),
        false,
      );

      const upgraded = await sendWorkerFollowup(
        mockCtx,
        dispatchedRo.sessionId,
        '[主人通过微信回复此任务 #301]\n请帮我改一下测试再提交草稿',
        { trust: 'owner' },
      );
      assert.equal(upgraded, true);
      assert.ok(
        recomposeCalls.some(
          (c) => c.sessionId === dispatchedRo.sessionId && c.presetId === ROUTER_WORKER_ACT_PRESET_ID,
        ),
      );
      assert.ok(
        permissionCalls.some(
          (c) => c.sessionId === dispatchedRo.sessionId && c.preset === 'workspace-write',
        ),
      );

      const legacyWorker = makeAgent('legacy_worker_sess');
      const migratedLegacyWorker = await ensureSessionAgentPreset(
        mockCtx,
        legacyWorker,
        ROUTER_WORKER_READONLY_PRESET_ID,
      );
      assert.equal(migratedLegacyWorker, true);
      assert.ok(
        recomposeCalls.some(
          (c) =>
            c.sessionId === 'legacy_worker_sess' && c.presetId === ROUTER_WORKER_READONLY_PRESET_ID,
        ),
      );

      hub.registerSessionPrincipal?.({
        sessionId: 'ext_chat_sess',
        role: 'external_chat',
        tier: 0,
        trustLevel: 'untrusted',
      });
      registerRouterTools(mockCtx, {
        hub,
        submitWorkerReport: async () => informDecision,
        listTasks: async () => ({ tasks: [] }),
        sendToTask: async () => ({ ok: true }),
      });

      const reportWhen = registeredTools.get('router_report_result')?.when;
      const tasksWhen = registeredTools.get('router_tasks')?.when;
      const sendWhen = registeredTools.get('router_send_to_task')?.when;
      assert.ok(reportWhen && tasksWhen && sendWhen);

      assert.equal(reportWhen({ agent: { id: dispatchedRo.sessionId } }), true);
      assert.equal(reportWhen({ agent: { id: 'legacy_owner_sess' } }), false);
      assert.equal(reportWhen({ agent: { id: 'ext_chat_sess' } }), false);

      assert.equal(tasksWhen({ agent: { id: 'legacy_owner_sess' } }), true);
      assert.equal(tasksWhen({ agent: { id: dispatchedRo.sessionId } }), false);
      assert.equal(tasksWhen({ agent: { id: 'ext_chat_sess' } }), false);

      assert.equal(sendWhen({ agent: { id: 'legacy_owner_sess' } }), true);
      assert.equal(sendWhen({ agent: { id: dispatchedRo.sessionId } }), false);
      assert.equal(sendWhen({ agent: { id: 'ext_chat_sess' } }), false);

      router.dispose();
    } finally {
      db.close();
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('supports night quiet hours (23:00-06:30), same-day quiet windows, DST-safe quiet end, and policy migration without weekend restriction', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-router-migrate-'));
    try {
      const legacyDb = openRouterDb({ stateDir: tmpDir });
      legacyDb.setMeta(
        'attention_policy',
        JSON.stringify({
          enabled: true,
          timezone: 'Asia/Shanghai',
          workdays: [1, 2, 3, 4, 5],
          workStartHour: 9,
          workEndHour: 19,
          presenceMode: 'away',
          workHoursDest: 'web',
          offHoursDest: 'wechat',
          weekendDest: 'defer',
          awayFallbackDest: 'wechat',
          wechatTarget: 'wxid_owner_migrated',
        }),
      );
      legacyDb.setMeta('focused_decision_id', 'legacy-dec-1');
      legacyDb.setMeta('focused_decision_at', '2026-11-27T00:00:00.000Z');
      legacyDb.close();

      const reopenedDb = openRouterDb({ stateDir: tmpDir });
      assert.equal(reopenedDb.getMeta('focused_decision_id'), undefined);
      assert.equal(reopenedDb.getMeta('focused_decision_at'), undefined);

      const hub = applyHub({}, { inMemory: true });
      let currentNow = new Date('2026-11-29T06:00:00.000Z');
      const sentWechat: WechatSendInput[] = [];
      hub.registerWechatTransport({
        send: async (input) => {
          sentWechat.push(input);
          return { status: 'sent' };
        },
        recentMessages: async () => [],
        getAtmosphere: async (params) => ({
          chatId: params.chatId,
          healthy: true,
          paused: false,
          messageCount: 0,
          lastMessageAt: null,
          secondsSinceLastMessage: 3600,
          ownSpokeSince: false,
          quiet: true,
          recentMessages: [],
        }),
        status: async () => ({ ok: true, mode: 'cordis', healthy: true }),
      });

      const router = createRouterRuntime({
        hub,
        db: reopenedDb,
        now: () => currentNow,
        llm: null,
      });
      try {
        const persistedRaw = reopenedDb.getMeta('attention_policy');
        assert.ok(persistedRaw);
        const persisted = JSON.parse(persistedRaw) as Record<string, unknown>;
        assert.equal('workdays' in persisted, false);
        assert.equal('weekendDest' in persisted, false);
        assert.equal(persisted.quietHoursEnabled, true);
        assert.equal(persisted.quietStart, '23:00');
        assert.equal(persisted.quietEnd, '06:30');
        assert.equal(persisted.quietDest, 'defer');
        assert.equal(persisted.wechatTarget, 'wxid_owner_migrated');

        const sundayAfternoon = router.previewRoute({
          isoTime: '2026-11-29T06:00:00.000Z',
          presenceMode: 'away',
        });
        assert.equal(sundayAfternoon.slot, 'work');
        assert.equal(sundayAfternoon.destination, 'wechat');

        const sundayEvening = router.previewRoute({
          isoTime: '2026-11-29T12:00:00.000Z',
          presenceMode: 'away',
        });
        assert.equal(sundayEvening.slot, 'off_hours');
        assert.equal(sundayEvening.destination, 'wechat');

        const quietStart = router.previewRoute({
          isoTime: '2026-11-29T15:00:00.000Z',
          presenceMode: 'away',
        });
        assert.equal(quietStart.slot, 'quiet');
        assert.equal(quietStart.destination, 'defer');
        assert.equal(quietStart.dueAt, '2026-11-29T22:30:00.000Z');

        const quietLastMinute = router.previewRoute({
          isoTime: '2026-11-29T22:29:00.000Z',
          presenceMode: 'away',
        });
        assert.equal(quietLastMinute.slot, 'quiet');
        assert.equal(quietLastMinute.dueAt, '2026-11-29T22:30:00.000Z');

        const quietEnded = router.previewRoute({
          isoTime: '2026-11-29T22:30:00.000Z',
          presenceMode: 'away',
        });
        assert.equal(quietEnded.slot, 'off_hours');
        assert.equal(quietEnded.destination, 'wechat');

        const sameDayQuiet = router.previewRoute({
          isoTime: '2026-11-29T05:00:00.000Z',
          presenceMode: 'away',
          policyOverride: { quietStart: '12:30', quietEnd: '14:00', quietDest: 'defer' },
        });
        assert.equal(sameDayQuiet.slot, 'quiet');
        assert.equal(sameDayQuiet.dueAt, '2026-11-29T06:00:00.000Z');

        const invalidNormalized = normalizeAttentionPolicy({
          quietStart: '99:99',
          quietEnd: 'invalid',
        });
        assert.equal(invalidNormalized.quietStart, '23:00');
        assert.equal(invalidNormalized.quietEnd, '06:30');

        const dstPolicy = normalizeAttentionPolicy({
          timezone: 'America/New_York',
          quietStart: '23:00',
          quietEnd: '06:30',
        });
        assert.equal(
          computeNextQuietEndIso(new Date('2026-11-01T03:30:00.000Z'), dstPolicy),
          '2026-11-01T11:30:00.000Z',
        );
        assert.equal(
          computeNextQuietEndIso(new Date('2026-03-08T04:30:00.000Z'), dstPolicy),
          '2026-03-08T10:30:00.000Z',
        );

        currentNow = new Date('2026-11-29T15:10:00.000Z');
        await hub.ingest(
          makeEvent({
            id: 'evt-quiet-flush',
            threadKey: 'github:org/repo#510',
            type: 'github.pr_review_requested',
            summary: 'Night PR #510',
          }),
        );
        const dec510 = router.listDecisions().find((d) => d.threadKey === 'github:org/repo#510')!;
        await router.submitWorkerReport({
          decisionId: dec510.id,
          conclusion: 'PR #510 夜间排查完成',
        });
        const deferred510 = router.listNotifications({ decisionId: dec510.id, status: 'deferred' })[0];
        assert.equal(deferred510.dueAt, '2026-11-29T22:30:00.000Z');

        currentNow = new Date('2026-11-29T16:00:00.000Z');
        assert.equal((await router.tickDeferred()).delivered, 0);

        router.updatePolicy({ quietHoursEnabled: false });
        const flushedEarly = await router.tickDeferred();
        assert.equal(flushedEarly.delivered, 1);
        assert.equal(sentWechat.length, 1);
      } finally {
        router.dispose();
        reopenedDb.close();
        hub.db.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('guards tickDeferred against closed threads and expired time_nudges, clears superseded deferred rows, applies 2m/5m WeChat backoff, and protects resolved status on #id lookup', async () => {
    let currentNow = new Date('2026-11-29T15:10:00.000Z');
    let failWechat = false;
    const sentWechat: WechatSendInput[] = [];
    const { hub, router, cleanup } = createHarness({
      now: () => currentNow,
      initialPolicy: { presenceMode: 'away' },
      controllerId: 'wxid_admin_demo',
      wechatSend: async (input) => {
        if (failWechat) {
          return { status: 'failed', detail: 'transient_error' };
        }
        sentWechat.push(input);
        return { status: 'sent' };
      },
    });
    try {
      const terminalThreads = new Set<string>(['github:org/repo#245']);
      (
        hub as HubService & {
          getThreadTerminalState?: (source: string, threadKey: string) => 'closed' | 'merged' | 'ended' | null;
        }
      ).getThreadTerminalState = (source, threadKey) =>
        source === 'github' && terminalThreads.has(threadKey) ? 'merged' : null;

      await hub.ingest(
        makeEvent({
          id: 'evt-closed-245',
          threadKey: 'github:org/repo#245',
          type: 'github.pr_review_requested',
          summary: 'PR #245 already merged offline',
        }),
      );
      const dec245 = router.listDecisions().find((d) => d.threadKey === 'github:org/repo#245')!;
      await router.submitWorkerReport({
        decisionId: dec245.id,
        conclusion: 'PR #245 历史汇报',
      });
      assert.ok(hub.resolveSubscription('github', 'github:org/repo#245'));

      await hub.ingest(
        makeEvent({
          id: 'evt-stale-memo',
          source: 'memo',
          type: 'memo.time_nudge.due',
          threadKey: 'wechat:2585512030@chatroom',
          occurredAt: '2026-11-29T09:21:00.000Z',
          summary: '[待惦记] 周日傍晚提醒',
        }),
      );
      const decMemo = router.listDecisions().find((d) => d.eventId === 'evt-stale-memo')!;

      currentNow = new Date('2026-11-29T22:30:00.000Z');
      const tickRes = await router.tickDeferred();
      assert.equal(tickRes.delivered, 0);
      assert.equal(sentWechat.length, 0);
      assert.equal(router.db.getDecision(dec245.id)?.status, 'resolved');
      assert.equal(hub.resolveSubscription('github', 'github:org/repo#245'), null);
      assert.equal(router.db.getDecision(decMemo.id)?.status, 'resolved');
      assert.equal(router.listNotifications({ status: 'deferred' }).length, 0);

      currentNow = new Date('2026-11-30T02:00:00.000Z');
      await hub.ingest(
        makeEvent({
          id: 'evt-web-clear-601',
          threadKey: 'github:org/repo#601',
          type: 'github.pr_review_requested',
          summary: 'PR #601 web supersede',
        }),
      );
      const dec601 = router.listDecisions().find((d) => d.threadKey === 'github:org/repo#601')!;
      failWechat = true;
      await router.submitWorkerReport({
        decisionId: dec601.id,
        conclusion: 'PR #601 首次推送失败',
        options: ['合并', '暂缓'],
      });
      const failedInitial = router.listNotifications({ decisionId: dec601.id, status: 'deferred' })[0];
      assert.ok(failedInitial);
      assert.equal(failedInitial.dueAt, '2026-11-30T02:02:00.000Z');

      failWechat = false;
      router.updatePolicy({ presenceMode: 'present' });
      await router.submitWorkerReport({
        decisionId: dec601.id,
        conclusion: 'PR #601 网页端送达覆盖旧延后',
        options: ['合并', '暂缓'],
      });
      assert.equal(router.listNotifications({ decisionId: dec601.id, status: 'deferred' }).length, 0);

      router.db.upsertNotification({
        id: 'notif-extra-deferred-601',
        decisionId: dec601.id,
        channel: 'defer',
        target: 'web',
        title: 'Extra deferred',
        summary: 'Extra deferred',
        reason: 'test',
        rawUrl: null,
        status: 'deferred',
        dueAt: '2026-11-30T03:00:00.000Z',
        createdAt: currentNow.toISOString(),
        updatedAt: currentNow.toISOString(),
      });
      await router.answerDecision(dec601.id, 0);
      assert.equal(router.listNotifications({ decisionId: dec601.id, status: 'deferred' }).length, 0);

      const viewResolved = await hub.dispatchAdminWechatMessage!({
        senderId: 'wxid_admin_demo',
        session: 'wxid_admin_demo',
        text: '#245',
      });
      assert.equal(viewResolved.handled, true);
      assert.equal(router.db.getDecision(dec245.id)?.status, 'resolved');

      router.db.upsertDecision({
        ...decMemo,
        id: 'dec-resolved-no-worker',
        threadKey: 'github:org/repo#777',
        status: 'resolved',
        workerSessionId: null,
      });
      const replyNoWorker = await hub.dispatchAdminWechatMessage!({
        senderId: 'wxid_admin_demo',
        session: 'wxid_admin_demo',
        text: '#777 再看看',
      });
      assert.equal(replyNoWorker.handled, true);
      assert.equal(router.db.getDecision('dec-resolved-no-worker')?.status, 'resolved');

      terminalThreads.add('github:org/repo#800');
      router.db.upsertDecision({
        ...dec601,
        id: 'dec-reconcile-800',
        threadKey: 'github:org/repo#800',
        status: 'notified',
      });
      assert.equal(router.listNotifications({ status: 'deferred' }).length, 0);
      const reconcileTick = await router.tickDeferred();
      assert.equal(reconcileTick.delivered, 0);
      assert.equal(router.db.getDecision('dec-reconcile-800')?.status, 'resolved');
    } finally {
      cleanup();
    }
  });

  it('allows gh_stage_reply and gh_stage_review in owner_session pre-execute guard without approval prompt', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'router-gh-stage-guard-'));
    const { router, env, cleanup } = createHarness({
      homeDir: tmpHome,
      preserveSessionId: true,
      controllerId: 'wxid_admin_demo',
    });
    try {
      const ownerSid = (await router.ownerSession.ensureSession())!;
      assert.ok(ownerSid);

      for (const toolName of ['gh_stage_reply', 'gh_stage_review'] as const) {
        const res = await env.runMiddleware(
          'tools/pre-execute',
          {
            agent: { id: ownerSid },
            callId: `call-${toolName}`,
            name: toolName,
            arguments: { repo: 'org/repo', number: 224, body: 'ok' },
          },
          async () => ({ kind: 'ask', reason: 'default ask' }),
        );
        assert.equal(res.kind, 'allow', `${toolName} should be allowed for owner_session`);
      }
    } finally {
      cleanup();
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('registers structured systemPrompt.context object when systemPrompt.section is unavailable', () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'router-owner-ctx-'));
    const hubCleanups: Array<() => void> = [];
    const hub = applyHub(
      {
        effect: (fn: () => (() => void) | void) => {
          const off = fn();
          if (typeof off === 'function') hubCleanups.push(off);
        },
      } as any,
      { inMemory: true, tickIntervalMs: 0 },
    );
    const db = openRouterDb({ inMemory: true });
    const contextCalls: Array<{
      name: string;
      order: number;
      interpolate: boolean;
      text: (input: { agent?: { id?: string } }) => string;
    }> = [];
    let disposedCount = 0;

    try {
      db.setMeta(OWNER_SESSION_META_KEY, 'owner-sess-ctx-1');
      const router = createRouterRuntime({
        hub,
        db,
        homeDir: tmpHome,
        ctx: {
          systemPrompt: {
            context: (options) => {
              contextCalls.push(options);
              return () => {
                disposedCount += 1;
              };
            },
          },
        },
      });

      assert.equal(contextCalls.length, 1);
      const registered = contextCalls[0]!;
      assert.equal(typeof registered, 'object');
      assert.equal(registered.name, 'router-owner-context');
      assert.equal(registered.order, 10200);
      assert.equal(registered.interpolate, false);
      assert.equal(typeof registered.text, 'function');

      const ownerPrompt = registered.text({ agent: { id: 'owner-sess-ctx-1' } });
      assert.match(ownerPrompt, /个人 DSH 助理/);
      assert.ok(ownerPrompt.includes(router.ownerSession.workspacePath));
      assert.equal(registered.text({ agent: { id: 'other-sess' } }), '');
      assert.equal(registered.text({}), '');

      router.dispose();
      assert.equal(disposedCount, 1);
    } finally {
      db.close();
      for (const off of hubCleanups) off();
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('allows owner wxarc_proactive_send directly across all targets while keeping non-WeChat gates and scoped task reuse intact', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-router-proactive-grant-'));
    const sentWechat: WechatSendInput[] = [];
    let testNowMs = Date.parse('2026-06-10T06:00:00.000Z');
    const { hub, router, env, cleanup } = createHarness({
      homeDir: tmpDir,
      now: () => new Date(testNowMs),
      controllerId: 'wxid_admin_demo',
      wechatSend: async (input) => {
        sentWechat.push(input);
        return { status: 'sent' };
      },
    });

    try {
      const ownerSid = (await router.ownerSession.ensureSession())!;
      hub.markSessionTainted(ownerSid, 'vault_private');

      for (const [idx, args] of [
        { stickerId: 'ef5bcc53b4e93a5d', reason: 'send sticker to owner' },
        { chatId: 'wxid_contact_bob', text: '你好', reason: 'dm contact' },
        { chatId: 'team@chatroom', text: '群通知', reason: 'group_ping' },
      ].entries()) {
        const preRes = await env.runMiddleware(
          'tools/pre-execute',
          {
            agent: { id: ownerSid, session: { header: { delegationDepth: 0 } } },
            callId: `p-direct-${idx}`,
            name: 'wxarc_proactive_send',
            arguments: args,
          },
          async () => ({ kind: 'ask', reason: 'base_ask' }),
        );
        assert.equal(preRes.kind, 'allow');
      }
      assert.equal(sentWechat.length, 0);

      const subDeny = await env.runMiddleware(
        'tools/pre-execute',
        {
          agent: {
            id: 'owner-sub-1',
            session: { header: { delegationDepth: 1, parentSessionId: ownerSid, origin: 'subagent' } },
          },
          callId: 'p-sub-1',
          name: 'wxarc_proactive_send',
          arguments: { chatId: 'wxid_admin_demo', text: 'subagent blocked' },
        },
        async () => ({ kind: 'allow' }),
      );
      assert.equal(subDeny.kind, 'deny');

      const interactiveAllow = await env.runMiddleware(
        'tools/pre-execute',
        {
          agent: { id: 'web-interactive-root', session: { header: { delegationDepth: 0 } } },
          callId: 'p-interactive-1',
          name: 'wxarc_proactive_send',
          arguments: { chatId: 'team@chatroom', text: 'web ui direct send' },
        },
        async () => ({ kind: 'ask', reason: 'base_ask' }),
      );
      assert.equal(interactiveAllow.kind, 'allow');

      const interactiveSubDeny = await env.runMiddleware(
        'tools/pre-execute',
        {
          agent: {
            id: 'web-interactive-sub',
            session: { header: { delegationDepth: 1, parentSessionId: 'web-interactive-root', origin: 'subagent' } },
          },
          callId: 'p-interactive-sub',
          name: 'wxarc_proactive_send',
          arguments: { chatId: 'team@chatroom', text: 'subagent blocked' },
        },
        async () => ({ kind: 'allow' }),
      );
      assert.equal(interactiveSubDeny.kind, 'deny');

      hub.registerSessionPrincipal({
        sessionId: 'ext-chat-1',
        role: 'external_chat',
        tier: 0,
        trustLevel: 'untrusted',
        boundRoomKey: 'wechat:team@chatroom',
      });
      hub.registerSessionPrincipal({
        sessionId: 'worker-t3-1',
        role: 'worker',
        tier: 3,
        trustLevel: 'owner',
      });
      for (const blockedId of ['ext-chat-1', 'worker-t3-1']) {
        const blockedRes = await env.runMiddleware(
          'tools/pre-execute',
          {
            agent: { id: blockedId, session: { header: { delegationDepth: 0 } } },
            callId: `p-block-${blockedId}`,
            name: 'wxarc_proactive_send',
            arguments: { chatId: 'team@chatroom', text: 'must deny' },
          },
          async () => ({ kind: 'allow' }),
        );
        assert.equal(blockedRes.kind, 'deny');
      }

      const rmArgs = { command: 'rm -rf /tmp/demo-file' };
      const preRm = await env.runMiddleware(
        'tools/pre-execute',
        { agent: { id: ownerSid }, callId: 'p-1', name: 'bash', arguments: rmArgs },
        async () => ({ kind: 'allow' }),
      );
      assert.equal(preRm.kind, 'ask');

      const rmPromise = env.runMiddleware(
        'approval/request',
        { agent: { id: ownerSid }, callId: 'p-1', toolName: 'bash', arguments: rmArgs },
        async () => 'unavailable',
      );
      await new Promise((resolve) => setTimeout(resolve, 20));

      const rmNotice = sentWechat.find((m) => String(m.idempotencyKey ?? '').startsWith('router-approval:'));
      assert.ok(rmNotice);

      const confirmRm = await hub.dispatchAdminWechatMessage!({
        session: 'wxid_admin_demo',
        senderId: 'wxid_admin_demo',
        text: '确认',
        localType: 1,
        timestamp: testNowMs,
      });
      assert.equal(confirmRm.handled, true);
      assert.equal(await rmPromise, 'allowed-once');

      const reenteredRm = await env.runMiddleware(
        'approval/request',
        { agent: { id: ownerSid }, callId: 'p-1', toolName: 'bash', arguments: rmArgs },
        async () => 'unavailable',
      );
      assert.equal(reenteredRm, 'allowed-once');

      sentWechat.length = 0;
      const mutatedAbort = new AbortController();
      const mutatedRmPromise = env.runMiddleware(
        'approval/request',
        {
          agent: { id: ownerSid },
          callId: 'p-1',
          toolName: 'bash',
          arguments: { command: 'rm -rf /tmp/different-file' },
          signal: mutatedAbort.signal,
        },
        async () => 'unavailable',
      );
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(router.approvals.listPending('wxid_admin_demo').length, 1);
      mutatedAbort.abort();
      assert.equal(await mutatedRmPromise, 'cancelled');

      sentWechat.length = 0;
      const nonReadBashArgs = { command: 'node -e "1"' };
      const preNonReadBash = await env.runMiddleware(
        'tools/pre-execute',
        { agent: { id: ownerSid }, callId: 'p-nonro-bash', name: 'bash', arguments: nonReadBashArgs },
        async () => ({ kind: 'ask', reason: 'ordinary_bash' }),
      );
      assert.equal(preNonReadBash.kind, 'ask');
      const nonReadBashPromise = env.runMiddleware(
        'approval/request',
        { agent: { id: ownerSid }, callId: 'p-nonro-bash', toolName: 'bash', arguments: nonReadBashArgs },
        async () => 'unavailable',
      );
      await new Promise((resolve) => setTimeout(resolve, 20));
      testNowMs += 1000;
      const rejectTaskOnBash = await hub.dispatchAdminWechatMessage!({
        session: 'wxid_admin_demo',
        senderId: 'wxid_admin_demo',
        text: '批准本轮任务',
        localType: 1,
        timestamp: testNowMs,
      });
      assert.equal(rejectTaskOnBash.handled, true);
      assert.match(rejectTaskOnBash.replyText ?? '', /必须单次确认/);
      testNowMs += 1000;
      const confirmBashOnce = await hub.dispatchAdminWechatMessage!({
        session: 'wxid_admin_demo',
        senderId: 'wxid_admin_demo',
        text: '确认',
        localType: 1,
        timestamp: testNowMs,
      });
      assert.equal(confirmBashOnce.handled, true);
      assert.equal(await nonReadBashPromise, 'allowed-once');

      sentWechat.length = 0;
      const fetchArgsNoRun = { url: 'https://example.com/no-active-run' };
      const preFetchNoRun = await env.runMiddleware(
        'tools/pre-execute',
        { agent: { id: ownerSid }, callId: 'p-no-run-fetch', name: 'web_fetch', arguments: fetchArgsNoRun },
        async () => ({ kind: 'ask', reason: 'ask_fetch' }),
      );
      assert.equal(preFetchNoRun.kind, 'ask');
      const noRunAbort = new AbortController();
      const noRunFetchPromise = env.runMiddleware(
        'approval/request',
        {
          agent: { id: ownerSid },
          callId: 'p-no-run-fetch',
          toolName: 'web_fetch',
          arguments: fetchArgsNoRun,
          signal: noRunAbort.signal,
        },
        async () => 'unavailable',
      );
      await new Promise((resolve) => setTimeout(resolve, 20));
      testNowMs += 1000;
      const rejectTaskNoRun = await hub.dispatchAdminWechatMessage!({
        session: 'wxid_admin_demo',
        senderId: 'wxid_admin_demo',
        text: '批准本轮任务',
        localType: 1,
        timestamp: testNowMs,
      });
      assert.equal(rejectTaskNoRun.handled, true);
      assert.match(rejectTaskNoRun.replyText ?? '', /必须单次确认/);
      noRunAbort.abort();
      assert.equal(await noRunFetchPromise, 'cancelled');

      sentWechat.length = 0;
      router.updatePolicy({ wechatTarget: 'team@chatroom' });
      const outsideArgs = { file_path: '/etc/hosts' };
      const preOutside = await env.runMiddleware(
        'tools/pre-execute',
        { agent: { id: ownerSid }, callId: 'p-2', name: 'edit', arguments: outsideArgs },
        async () => ({ kind: 'allow' }),
      );
      assert.equal(preOutside.kind, 'ask');
      const outsidePromise = env.runMiddleware(
        'approval/request',
        { agent: { id: ownerSid }, callId: 'p-2', toolName: 'edit', arguments: outsideArgs },
        async () => 'unavailable',
      );
      await new Promise((resolve) => setTimeout(resolve, 20));
      const outsideNotice = sentWechat.find((m) => String(m.idempotencyKey ?? '').startsWith('router-approval:'));
      assert.ok(outsideNotice);
      assert.equal(outsideNotice.chatId, 'wxid_admin_demo');

      testNowMs += 1000;
      await hub.dispatchAdminWechatMessage!({
        session: 'wxid_admin_demo',
        senderId: 'wxid_admin_demo',
        text: '拒绝',
        localType: 1,
        timestamp: testNowMs,
      });
      assert.equal(await outsidePromise, 'rejected');
    } finally {
      cleanup();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('hardens RouterApprovals notice delivery, localType, timestamp ordering, identity, anti-replay, expiry, and task grants', async () => {
    const db = openRouterDb({ inMemory: true });
    let clockMs = 1_710_000_000_000;
    let currentOwner = 'wxid_owner_1';
    let sendStatus: 'sent' | 'staged' | 'failed' = 'staged';
    const sentMessages: WechatSendInput[] = [];

    const hub = {
      getWechatTransport: () => ({
        send: async (input: WechatSendInput) => {
          sentMessages.push(input);
          return { status: sendStatus, detail: sendStatus };
        },
        recentMessages: async () => [],
        getAtmosphere: async () => ({
          chatId: currentOwner,
          healthy: true,
          paused: false,
          messageCount: 0,
          lastMessageAt: null,
          secondsSinceLastMessage: null,
          ownSpokeSince: false,
          quiet: true,
          recentMessages: [],
        }),
        status: async () => ({ ok: true, mode: 'cordis' as const, healthy: true, controllerId: currentOwner }),
      }),
    } as unknown as HubService;

    const approvals = new RouterApprovals({
      db,
      hub,
      resolveOwnerId: async () => currentOwner,
      getCurrentOwnerId: () => currentOwner,
      now: () => clockMs,
      ttlMs: 15 * 60_000,
      taskGrantTtlMs: 30 * 60_000,
    });

    try {
      const abort1 = new AbortController();
      const exec1 = {
        agent: { id: 'owner-sess-1' },
        callId: 'call-staged-1',
        name: 'bash',
        arguments: { command: 'rm -rf /tmp/demo' },
      };
      const run1 = { id: 'run-1' };
      approvals.capture(exec1);
      const stagedReq = approvals.request(
        { agent: exec1.agent, callId: exec1.callId, toolName: exec1.name, signal: abort1.signal },
        async () => 'unavailable',
        run1,
      );
      await new Promise((resolve) => setTimeout(resolve, 15));
      const stagedRow = approvals.listPending()[0]!;
      assert.equal(stagedRow.notice_status, 'staged');
      assert.equal(stagedRow.notified_at, null);
      assert.equal(
        approvals.consume({
          session: currentOwner,
          senderId: currentOwner,
          text: '确认',
          localType: 1,
          timestamp: Math.floor(clockMs / 1000),
          sourceKey: 'msg-staged-plain',
        }).matched,
        false,
      );
      const stagedCodeAttempt = approvals.consume({
        session: currentOwner,
        senderId: currentOwner,
        text: `确认 ${stagedRow.code}`,
        localType: 1,
        timestamp: Math.floor(clockMs / 1000),
        sourceKey: 'msg-staged-code',
      });
      assert.equal(stagedCodeAttempt.matched, true);
      assert.equal(stagedCodeAttempt.decided, false);
      assert.equal(approvals.hasPending('run-1'), true);
      abort1.abort();
      assert.equal(await stagedReq, 'cancelled');

      sendStatus = 'sent';
      const abort2 = new AbortController();
      const exec2 = {
        agent: { id: 'owner-sess-1' },
        callId: 'call-strict-1',
        name: 'bash',
        arguments: { command: 'rm -rf /tmp/demo-2' },
      };
      approvals.capture(exec2);
      const strictReq = approvals.request(
        { agent: exec2.agent, callId: exec2.callId, toolName: exec2.name, signal: abort2.signal },
        async () => 'unavailable',
        run1,
      );
      await new Promise((resolve) => setTimeout(resolve, 15));
      const sentRow = approvals.listPending()[0]!;
      assert.equal(sentRow.notice_status, 'sent');
      assert.equal(sentRow.notified_at, clockMs);

      assert.equal(
        approvals.consume({
          session: currentOwner,
          senderId: currentOwner,
          text: `确认 ${sentRow.code}`,
          timestamp: Math.floor(clockMs / 1000),
        }).matched,
        false,
      );
      assert.equal(
        approvals.consume({
          session: currentOwner,
          senderId: currentOwner,
          text: `确认 ${sentRow.code}`,
          localType: 1,
        }).decided,
        false,
      );
      assert.equal(
        approvals.consume({
          session: '',
          senderId: currentOwner,
          text: `确认 ${sentRow.code}`,
          localType: 1,
          timestamp: Math.floor(clockMs / 1000),
        }).decided,
        false,
      );
      assert.equal(
        approvals.consume({
          session: currentOwner,
          senderId: currentOwner,
          text: `确认 ${sentRow.code}`,
          localType: 1,
          timestamp: Math.floor(clockMs / 1000) - 1,
        }).decided,
        false,
      );
      assert.equal(
        approvals.consume({
          session: currentOwner,
          senderId: currentOwner,
          text: `确认 ${sentRow.code}`,
          localType: 1,
          timestamp: clockMs - 1,
        }).decided,
        false,
      );
      assert.equal(
        approvals.consume({
          session: currentOwner,
          senderId: currentOwner,
          text: `确认 ${sentRow.code}`,
          localType: 1.5,
          timestamp: Math.floor(clockMs / 1000),
        }).matched,
        false,
      );
      assert.equal(
        approvals.consume({
          session: currentOwner,
          senderId: currentOwner,
          text: `确认 ${sentRow.code}`,
          localType: 1,
          timestamp: clockMs + 1,
        }).decided,
        false,
      );
      db.db
        .prepare('UPDATE router_approvals SET notified_at = ? WHERE code = ?')
        .run(clockMs + 500, sentRow.code);
      assert.equal(
        approvals.consume({
          session: currentOwner,
          senderId: currentOwner,
          text: `确认 ${sentRow.code}`,
          localType: 1,
          timestamp: Math.floor(clockMs / 1000),
        }).decided,
        false,
      );
      db.db
        .prepare('UPDATE router_approvals SET notified_at = ? WHERE code = ?')
        .run(clockMs, sentRow.code);
      assert.equal(
        approvals.consume({
          session: currentOwner,
          senderId: currentOwner,
          text: `确认 ${sentRow.code}`,
          localType: 3,
          timestamp: Math.floor(clockMs / 1000),
        }).matched,
        false,
      );
      assert.equal(
        approvals.consume({
          session: currentOwner,
          senderId: currentOwner,
          text: `确认 ${sentRow.code}`,
          localType: 49,
          timestamp: Math.floor(clockMs / 1000),
        }).matched,
        false,
      );

      const wrongSender = approvals.consume({
        session: currentOwner,
        senderId: 'wxid_impostor',
        text: `确认 ${sentRow.code}`,
        localType: 1,
        timestamp: Math.floor(clockMs / 1000),
      });
      assert.equal(wrongSender.decided, false);

      const groupSession = approvals.consume({
        session: 'team@chatroom',
        senderId: currentOwner,
        text: `确认 ${sentRow.code}`,
        localType: 1,
        timestamp: Math.floor(clockMs / 1000),
      });
      assert.equal(groupSession.decided, false);

      const wrongSession = approvals.consume({
        session: 'wxid_other_dm',
        senderId: currentOwner,
        text: `确认 ${sentRow.code}`,
        localType: 1,
        timestamp: Math.floor(clockMs / 1000),
      });
      assert.equal(wrongSession.decided, false);

      const emptySender = approvals.consume({
        session: currentOwner,
        senderId: '',
        text: `确认 ${sentRow.code}`,
        localType: 1,
        timestamp: Math.floor(clockMs / 1000),
      });
      assert.equal(emptySender.decided, false);

      const tooOldSec = approvals.consume({
        session: currentOwner,
        senderId: currentOwner,
        text: `确认 ${sentRow.code}`,
        localType: 1,
        timestamp: Math.floor((clockMs - 5000) / 1000),
      });
      assert.equal(tooOldSec.decided, false);

      const tooOldMs = approvals.consume({
        session: currentOwner,
        senderId: currentOwner,
        text: `确认 ${sentRow.code}`,
        localType: 1,
        timestamp: clockMs - 5000,
      });
      assert.equal(tooOldMs.decided, false);

      db.db
        .prepare('UPDATE router_approvals SET notified_at = ? WHERE code = ?')
        .run(clockMs + 10_000, sentRow.code);
      const beforeDelayedNotice = approvals.consume({
        session: currentOwner,
        senderId: currentOwner,
        text: `确认 ${sentRow.code}`,
        localType: 1,
        timestamp: Math.floor(clockMs / 1000),
      });
      assert.equal(beforeDelayedNotice.decided, false);
      db.db
        .prepare('UPDATE router_approvals SET notified_at = ? WHERE code = ?')
        .run(clockMs, sentRow.code);

      const validConfirm = approvals.consume({
        session: currentOwner,
        senderId: currentOwner,
        text: '确认。',
        localType: 4294967297,
        timestamp: Math.floor(clockMs / 1000),
        sourceKey: 'wx-src-unique-1',
      });
      assert.equal(validConfirm.matched, true);
      assert.equal(validConfirm.decided, true);
      assert.equal(await strictReq, 'allowed-once');

      assert.equal(
        await approvals.request(
          { agent: exec2.agent, callId: exec2.callId, toolName: exec2.name, signal: abort2.signal },
          async () => 'unavailable',
          run1,
        ),
        'allowed-once',
      );

      const abortMutatedReq = new AbortController();
      const mutatedToolReq = approvals.request(
        {
          agent: exec2.agent,
          callId: exec2.callId,
          toolName: 'edit',
          arguments: { file_path: '/etc/shadow' },
          signal: abortMutatedReq.signal,
        },
        async () => 'unavailable',
        run1,
      );
      await new Promise((resolve) => setTimeout(resolve, 15));
      assert.equal(approvals.hasPending('run-1'), true);
      abortMutatedReq.abort();
      assert.equal(await mutatedToolReq, 'cancelled');

      approvals.release(exec2);

      const exec3 = {
        agent: { id: 'owner-sess-1' },
        callId: 'call-replay-2',
        name: 'bash',
        arguments: { command: 'rm -rf /tmp/demo-3' },
      };
      approvals.capture(exec3);
      const abort3 = new AbortController();
      const replayReq = approvals.request(
        { agent: exec3.agent, callId: exec3.callId, toolName: exec3.name, signal: abort3.signal },
        async () => 'unavailable',
        run1,
      );
      await new Promise((resolve) => setTimeout(resolve, 15));
      const replayAttempt = approvals.consume({
        session: currentOwner,
        senderId: currentOwner,
        text: '确认。',
        localType: 1,
        timestamp: Math.floor(clockMs / 1000),
        sourceKey: 'wx-src-unique-1',
      });
      assert.equal(replayAttempt.matched, true);
      assert.equal(replayAttempt.decided, false);
      assert.equal(approvals.hasPending('run-1'), true);

      const exec4 = {
        agent: { id: 'owner-sess-1' },
        callId: 'call-multi-3',
        name: 'bash',
        arguments: { command: 'rm -rf /tmp/demo-4' },
      };
      approvals.capture(exec4);
      const multiReq = approvals.request(
        { agent: exec4.agent, callId: exec4.callId, toolName: exec4.name, signal: abort3.signal },
        async () => 'unavailable',
        run1,
      );
      await new Promise((resolve) => setTimeout(resolve, 15));
      const ambiguous = approvals.consume({
        session: currentOwner,
        senderId: currentOwner,
        text: '确认',
        localType: 1,
        timestamp: Math.floor(clockMs / 1000),
        sourceKey: 'wx-src-ambiguous',
      });
      assert.equal(ambiguous.matched, true);
      assert.equal(ambiguous.decided, false);
      assert.match(ambiguous.replyText ?? '', /附带 8 位确认码/);
      abort3.abort();
      assert.deepEqual(await Promise.all([replayReq, multiReq]), ['cancelled', 'cancelled']);

      clockMs += 1000;
      const execUi = {
        agent: { id: 'owner-sess-1' },
        callId: 'call-ui-reject',
        name: 'bash',
        arguments: { command: 'rm -rf /tmp/ui-reject' },
      };
      approvals.capture(execUi);
      const uiReq = approvals.request(
        { agent: execUi.agent, callId: execUi.callId, toolName: execUi.name },
        async () => 'rejected',
        run1,
      );
      assert.equal(await uiReq, 'rejected');
      const uiRow = approvals.listRecent(10).find((r) => r.call_id === 'call-ui-reject')!;
      assert.equal(uiRow.status, 'rejected');
      const afterUiReject = approvals.consume({
        session: currentOwner,
        senderId: currentOwner,
        text: `确认 ${uiRow.code}`,
        localType: 1,
        timestamp: Math.floor(clockMs / 1000),
        sourceKey: 'wx-after-ui',
      });
      assert.equal(afterUiReject.decided, false);

      const execMutate = {
        agent: { id: 'owner-sess-1' },
        callId: 'call-mutate',
        name: 'bash',
        arguments: { command: 'rm -rf /tmp/v1' },
      };
      approvals.capture(execMutate);
      const mutateReq = approvals.request(
        { agent: execMutate.agent, callId: execMutate.callId, toolName: execMutate.name },
        async () => 'unavailable',
        run1,
      );
      await new Promise((resolve) => setTimeout(resolve, 15));
      approvals.capture({ ...execMutate, arguments: { command: 'rm -rf /tmp/v2' } });
      assert.equal(await mutateReq, 'cancelled');

      const execConcurrent = {
        agent: { id: 'owner-sess-1' },
        callId: 'call-concurrent',
        name: 'web_fetch',
        arguments: { url: 'https://example.com/shared' },
      };
      approvals.capture(execConcurrent);
      const concA = approvals.request(
        { agent: execConcurrent.agent, callId: execConcurrent.callId, toolName: execConcurrent.name },
        async () => 'unavailable',
        run1,
      );
      const concB = approvals.request(
        { agent: execConcurrent.agent, callId: execConcurrent.callId, toolName: execConcurrent.name },
        async () => 'unavailable',
        run1,
      );
      await new Promise((resolve) => setTimeout(resolve, 15));
      const concPending = approvals.listPending();
      assert.equal(concPending.length, 1);
      approvals.decide(concPending[0]!.code, 'allowed-once', 'test-ui');
      assert.deepEqual(await Promise.all([concA, concB]), ['allowed-once', 'allowed-once']);

      const execExpire = {
        agent: { id: 'owner-sess-1' },
        callId: 'call-expire',
        name: 'bash',
        arguments: { command: 'rm -rf /tmp/expire' },
      };
      approvals.capture(execExpire);
      const abortExpire = new AbortController();
      const expireReq = approvals.request(
        { agent: execExpire.agent, callId: execExpire.callId, toolName: execExpire.name, signal: abortExpire.signal },
        async () => 'unavailable',
        run1,
      );
      await new Promise((resolve) => setTimeout(resolve, 15));
      const expireRow = approvals.listPending()[0]!;
      clockMs += 16 * 60_000;
      assert.equal(
        approvals.consume({
          session: currentOwner,
          senderId: currentOwner,
          text: `确认 ${expireRow.code}`,
          localType: 1,
          timestamp: Math.floor(clockMs / 1000),
        }).decided,
        false,
      );
      assert.throws(() => approvals.decide(expireRow.code, 'allowed-once'), /失效/);
      abortExpire.abort();
      assert.equal(await expireReq, 'cancelled');

      const taskRun = { id: 'run-task-grant' };
      const taskExec1 = {
        agent: { id: 'owner-sess-1' },
        callId: 'call-task-1',
        name: 'web_fetch',
        arguments: { url: 'https://example.com/1' },
      };
      approvals.capture(taskExec1);
      approvals.eligible(taskExec1, true);
      const taskReq = approvals.request(
        { agent: taskExec1.agent, callId: taskExec1.callId, toolName: taskExec1.name },
        async () => 'unavailable',
        taskRun,
      );
      await new Promise((resolve) => setTimeout(resolve, 15));
      const taskRow = approvals.listPending()[0]!;
      assert.match(approvals.message(taskRow), /批准本轮任务/);
      const taskRes = approvals.consume({
        session: currentOwner,
        senderId: currentOwner,
        text: '批准本轮任务',
        localType: 1,
        timestamp: Math.floor(clockMs / 1000),
        sourceKey: 'wx-task-grant-1',
      });
      assert.equal(taskRes.decided, true);
      assert.equal(taskRes.outcome, 'allowed-task');
      assert.equal(await taskReq, 'allowed-once');

      const taskExec2 = {
        agent: { id: 'owner-sess-1' },
        callId: 'call-task-2',
        name: 'web_fetch',
        arguments: { url: 'https://example.com/2' },
      };
      approvals.capture(taskExec2);
      approvals.eligible(taskExec2, true);
      assert.equal(approvals.allows(taskExec2, taskRun), true);
      assert.equal(approvals.allows(taskExec2, { id: 'other-run' }), false);
      assert.equal(approvals.allows(taskExec2, { ...taskRun, manual: true }), false);
      assert.equal(approvals.allows(taskExec2, { ...taskRun, preview: true }), false);
      assert.equal(approvals.allows({ ...taskExec2, agent: { id: 'other-sess' } }, taskRun), false);
      approvals.eligible(taskExec2, false);
      assert.equal(approvals.allows(taskExec2, taskRun), false);
      approvals.eligible(taskExec2, true);
      assert.equal(
        (db.db.prepare('SELECT COUNT(*) AS n FROM router_task_uses').get() as { n: number }).n,
        1,
      );

      currentOwner = 'wxid_owner_2';
      assert.equal(approvals.allows(taskExec2, taskRun), false);
      currentOwner = 'wxid_owner_1';
      assert.equal(approvals.allows(taskExec2, taskRun), false);

      const taskExec3 = {
        agent: { id: 'owner-sess-1' },
        callId: 'call-task-3',
        name: 'web_fetch',
        arguments: { url: 'https://example.com/3' },
      };
      approvals.capture(taskExec3);
      approvals.eligible(taskExec3, true);
      const taskReq2 = approvals.request(
        { agent: taskExec3.agent, callId: taskExec3.callId, toolName: taskExec3.name },
        async () => 'unavailable',
        taskRun,
      );
      await new Promise((resolve) => setTimeout(resolve, 15));
      const taskRow2 = approvals.listPending()[0]!;
      currentOwner = 'wxid_owner_3';
      const newOwnerUncoded = approvals.consume({
        session: 'wxid_owner_3',
        senderId: 'wxid_owner_3',
        text: '确认',
        localType: 1,
        timestamp: Math.floor(clockMs / 1000),
      });
      assert.equal(newOwnerUncoded.matched, false);
      assert.equal(newOwnerUncoded.replyText, undefined);
      assert.throws(() => approvals.decide(taskRow2.code, 'allowed-task'), /审批人已改变/);
      const ownerChangedConsume = approvals.consume({
        session: 'wxid_owner_1',
        senderId: 'wxid_owner_1',
        text: `确认 ${taskRow2.code}`,
        localType: 1,
        timestamp: Math.floor(clockMs / 1000),
      });
      assert.equal(ownerChangedConsume.decided, false);
      assert.equal(await taskReq2, 'cancelled');

      currentOwner = 'filehelper';
      const invalidOwnerFallback = await approvals.request(
        {
          agent: { id: 'owner-sess-1' },
          callId: 'call-filehelper-disabled',
          toolName: 'bash',
          arguments: { command: 'rm -rf /tmp/fh' },
        },
        async () => 'unavailable',
        taskRun,
      );
      assert.equal(invalidOwnerFallback, 'unavailable');

      currentOwner = 'group@chatroom';
      const groupOwnerFallback = await approvals.request(
        {
          agent: { id: 'owner-sess-1' },
          callId: 'call-group-disabled',
          toolName: 'bash',
          arguments: { command: 'rm -rf /tmp/grp' },
        },
        async () => 'unavailable',
        taskRun,
      );
      assert.equal(groupOwnerFallback, 'unavailable');

      currentOwner = 'wxid_owner_3';
      const taskExec4 = {
        agent: { id: 'owner-sess-1' },
        callId: 'call-task-4',
        name: 'web_fetch',
        arguments: { url: 'https://example.com/4' },
      };
      approvals.capture(taskExec4);
      approvals.eligible(taskExec4, true);
      const taskReq3 = approvals.request(
        { agent: taskExec4.agent, callId: taskExec4.callId, toolName: taskExec4.name },
        async () => 'unavailable',
        taskRun,
      );
      await new Promise((resolve) => setTimeout(resolve, 15));
      approvals.decide(approvals.listPending()[0]!.code, 'allowed-task', 'ui');
      assert.equal(await taskReq3, 'allowed-once');
      clockMs += 31 * 60_000;
      assert.equal(approvals.allows(taskExec4, taskRun), false);
    } finally {
      approvals.close();
      db.close();
    }
  });

  it('does not mark legacy_approvals_migrated when reading legacy DB fails and retries cleanly once readable', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-router-legacy-retry-'));
    const stateDir = path.join(tmpDir, 'router-state');
    const legacyDbPath = path.join(tmpDir, 'events.sqlite');
    try {
      fs.writeFileSync(legacyDbPath, 'not-a-valid-sqlite-database');
      const firstBoot = openRouterDb({ stateDir, legacyWxarcDbPath: legacyDbPath });
      assert.equal(firstBoot.getMeta('legacy_approvals_migrated'), undefined);
      firstBoot.close();

      fs.rmSync(legacyDbPath, { force: true });
      const legacyDb = new DatabaseSync(legacyDbPath);
      legacyDb.exec(`
        CREATE TABLE wechat_approvals (
          code TEXT PRIMARY KEY,
          run_id TEXT NOT NULL,
          session_id TEXT NOT NULL,
          call_id TEXT NOT NULL,
          tool TEXT NOT NULL,
          args TEXT NOT NULL,
          owner_id TEXT NOT NULL,
          status TEXT NOT NULL,
          notice_status TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL,
          decision_source TEXT,
          detail TEXT NOT NULL,
          notified_at INTEGER,
          task_eligible INTEGER NOT NULL,
          scope TEXT NOT NULL
        );
      `);
      legacyDb
        .prepare('INSERT INTO wechat_approvals VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(
          'CCCC3333',
          'old-run',
          'old-sess',
          'old-call',
          'bash',
          '{"command":"rm -rf /tmp/z"}',
          'wxid_admin_demo',
          'pending',
          'sent',
          1000,
          2000,
          null,
          '',
          1001,
          0,
          'once',
        );
      legacyDb.close();

      const secondBoot = openRouterDb({ stateDir, legacyWxarcDbPath: legacyDbPath });
      assert.equal(secondBoot.getMeta('legacy_approvals_migrated'), '1');
      const row = secondBoot.db
        .prepare("SELECT status FROM router_approvals WHERE code = 'CCCC3333'")
        .get() as { status: string } | undefined;
      assert.equal(row?.status, 'cancelled');
      secondBoot.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('guards async request/revoke races, clears cached approvals on revoke, syncs owner before native approval, blocks sourceless replays, and handles missing callId', async () => {
    const db = openRouterDb({ inMemory: true });
    let clockMs = 1_715_000_000_000;
    let currentOwner = 'wxid_owner_a';
    let activeRunId: string | null = 'run-async-race';
    let holdOwnerResolve: (() => void) | null = null;

    const hub = {
      getWechatTransport: () => ({
        send: async () => ({ status: 'sent' as const }),
        recentMessages: async () => [],
        getAtmosphere: async () => ({
          chatId: currentOwner,
          healthy: true,
          paused: false,
          messageCount: 0,
          lastMessageAt: null,
          secondsSinceLastMessage: null,
          ownSpokeSince: false,
          quiet: true,
          recentMessages: [],
        }),
        status: async () => ({ ok: true, mode: 'cordis' as const, healthy: true, controllerId: currentOwner }),
      }),
    } as unknown as HubService;

    const approvals = new RouterApprovals({
      db,
      hub,
      resolveOwnerId: async () => {
        if (holdOwnerResolve) {
          await new Promise<void>((resolve) => {
            holdOwnerResolve = resolve;
          });
        }
        return currentOwner;
      },
      isRunActive: (runId) => activeRunId === runId,
      now: () => clockMs,
    });

    try {
      const noCallIdRes = await approvals.request(
        { agent: { id: 'owner-sess-race' }, toolName: 'bash', arguments: { command: 'rm -rf /tmp/x' } },
        async () => 'unavailable',
        { id: 'run-async-race' },
      );
      assert.equal(noCallIdRes, 'unavailable');

      holdOwnerResolve = () => {};
      const raceExec = {
        agent: { id: 'owner-sess-race' },
        callId: 'call-race-1',
        name: 'web_fetch',
        arguments: { url: 'https://example.com/race' },
      };
      approvals.capture(raceExec);
      approvals.eligible(raceExec, true);
      const raceReq = approvals.request(
        { agent: raceExec.agent, callId: raceExec.callId, toolName: raceExec.name, arguments: raceExec.arguments },
        async () => 'unavailable',
        { id: 'run-async-race' },
      );
      await new Promise((resolve) => setTimeout(resolve, 10));
      approvals.revoke('run-async-race');
      activeRunId = null;
      const resumeOwnerLookup = holdOwnerResolve as (() => void) | null;
      holdOwnerResolve = null;
      resumeOwnerLookup?.();
      assert.equal(await raceReq, 'cancelled');
      assert.equal(approvals.listRecent(10).length, 0);

      activeRunId = 'run-native-sync';
      let resolveNativeUi: (outcome: string) => void = () => {};
      const nativeExec = {
        agent: { id: 'owner-sess-race' },
        callId: 'call-native-1',
        name: 'bash',
        arguments: { command: 'rm -rf /tmp/native' },
      };
      approvals.capture(nativeExec);
      const nativeReq = approvals.request(
        { agent: nativeExec.agent, callId: nativeExec.callId, toolName: nativeExec.name, arguments: nativeExec.arguments },
        () =>
          new Promise<string>((resolve) => {
            resolveNativeUi = resolve;
          }),
        { id: 'run-native-sync' },
      );
      await new Promise((resolve) => setTimeout(resolve, 15));
      currentOwner = 'wxid_owner_b';
      resolveNativeUi('allowed-once');
      assert.equal(await nativeReq, 'cancelled');

      activeRunId = 'run-revoke-cache';
      const cacheExec = {
        agent: { id: 'owner-sess-race' },
        callId: 'call-cache-1',
        name: 'bash',
        arguments: { command: 'rm -rf /tmp/cache' },
      };
      approvals.capture(cacheExec);
      const cacheReq = approvals.request(
        { agent: cacheExec.agent, callId: cacheExec.callId, toolName: cacheExec.name, arguments: cacheExec.arguments },
        async () => 'unavailable',
        { id: 'run-revoke-cache' },
      );
      await new Promise((resolve) => setTimeout(resolve, 15));
      const sourceless1 = approvals.consume({
        session: 'wxid_owner_b',
        senderId: 'wxid_owner_b',
        text: '确认',
        localType: 1,
        timestamp: clockMs,
      });
      assert.equal(sourceless1.decided, true);
      assert.equal(await cacheReq, 'allowed-once');

      const cacheExec2 = {
        agent: { id: 'owner-sess-race' },
        callId: 'call-cache-2',
        name: 'bash',
        arguments: { command: 'rm -rf /tmp/cache-2' },
      };
      approvals.capture(cacheExec2);
      const abortSourceless = new AbortController();
      const cacheReq2 = approvals.request(
        {
          agent: cacheExec2.agent,
          callId: cacheExec2.callId,
          toolName: cacheExec2.name,
          arguments: cacheExec2.arguments,
          signal: abortSourceless.signal,
        },
        async () => 'unavailable',
        { id: 'run-revoke-cache' },
      );
      await new Promise((resolve) => setTimeout(resolve, 15));
      const sourcelessReplay = approvals.consume({
        session: 'wxid_owner_b',
        senderId: 'wxid_owner_b',
        text: '确认',
        localType: 1,
        timestamp: clockMs,
      });
      assert.equal(sourcelessReplay.matched, true);
      assert.equal(sourcelessReplay.decided, false);
      assert.equal(approvals.hasPending('run-revoke-cache'), true);
      abortSourceless.abort();
      assert.equal(await cacheReq2, 'cancelled');

      approvals.revoke('run-revoke-cache');
      const afterRevoke = await approvals.request(
        { agent: cacheExec.agent, callId: cacheExec.callId, toolName: cacheExec.name, arguments: cacheExec.arguments },
        async () => 'unavailable',
        { id: 'run-revoke-cache' },
      );
      assert.equal(afterRevoke, 'cancelled');
    } finally {
      approvals.close();
      db.close();
    }
  });

  it('closes revoke/owner-switch races during notice dispatch, out-of-order owner lookups, A->B->A cache reuse, and mixed sourceKey replays', async () => {
    const db = openRouterDb({ inMemory: true });
    let clockMs = 1_716_000_000_000;
    let currentOwner = 'wxid_owner_a';
    let activeRunId: string | null = 'run-empty-owner-revoke';
    const sentTargets: string[] = [];
    let holdSend: (() => void) | null = null;
    const ownerLookupResolvers: Array<(owner: string) => void> = [];
    let queueOwnerLookups = false;

    const hub = {
      getWechatTransport: () => ({
        send: async (input: WechatSendInput) => {
          sentTargets.push(input.chatId);
          if (holdSend) {
            await new Promise<void>((resolve) => {
              holdSend = resolve;
            });
          }
          return { status: 'sent' as const };
        },
        recentMessages: async () => [],
        getAtmosphere: async () => ({
          chatId: currentOwner,
          healthy: true,
          paused: false,
          messageCount: 0,
          lastMessageAt: null,
          secondsSinceLastMessage: null,
          ownSpokeSince: false,
          quiet: true,
          recentMessages: [],
        }),
        status: async () => ({ ok: true, mode: 'cordis' as const, healthy: true, controllerId: currentOwner }),
      }),
    } as unknown as HubService;

    const approvals = new RouterApprovals({
      db,
      hub,
      resolveOwnerId: async () => {
        if (queueOwnerLookups) {
          return await new Promise<string>((resolve) => {
            ownerLookupResolvers.push(resolve);
          });
        }
        return currentOwner;
      },
      isRunActive: (runId) => activeRunId === runId,
      now: () => clockMs,
    });

    try {
      queueOwnerLookups = true;
      let nextCalled = false;
      const emptyOwnerRace = approvals.request(
        {
          agent: { id: 'owner-sess-r3' },
          callId: 'call-r3-empty-revoke',
          toolName: 'bash',
          arguments: { command: 'rm -rf /tmp/r3-1' },
        },
        async () => {
          nextCalled = true;
          return 'allowed-once';
        },
        { id: 'run-empty-owner-revoke' },
      );
      await new Promise((resolve) => setTimeout(resolve, 10));
      approvals.revoke('run-empty-owner-revoke');
      ownerLookupResolvers.shift()?.('');
      assert.equal(await emptyOwnerRace, 'cancelled');
      assert.equal(nextCalled, false);

      activeRunId = 'run-ooo-owner';
      sentTargets.length = 0;
      const oooReq = approvals.request(
        {
          agent: { id: 'owner-sess-r3' },
          callId: 'call-r3-ooo',
          toolName: 'bash',
          arguments: { command: 'rm -rf /tmp/r3-ooo' },
        },
        async () => 'unavailable',
        { id: 'run-ooo-owner' },
      );
      await new Promise((resolve) => setTimeout(resolve, 10));
      const newerSync = approvals.syncCurrentOwner();
      await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(ownerLookupResolvers.length, 2);
      const firstSlowLookup = ownerLookupResolvers.shift()!;
      const secondFastLookup = ownerLookupResolvers.shift()!;
      secondFastLookup('wxid_owner_b');
      assert.equal(await newerSync, 'wxid_owner_b');
      firstSlowLookup('wxid_owner_a');
      assert.equal(await oooReq, 'cancelled');
      assert.equal(sentTargets.includes('wxid_owner_a'), false);
      queueOwnerLookups = false;

      currentOwner = 'wxid_owner_a';
      activeRunId = 'run-dispatch-revoke';
      holdSend = () => {};
      const dispatchRevokeReq = approvals.request(
        {
          agent: { id: 'owner-sess-r3' },
          callId: 'call-r3-dispatch-revoke',
          toolName: 'bash',
          arguments: { command: 'rm -rf /tmp/r3-dr' },
        },
        async () => 'allowed-once',
        { id: 'run-dispatch-revoke' },
      );
      await new Promise((resolve) => setTimeout(resolve, 15));
      approvals.revoke('run-dispatch-revoke');
      const resumeSend1 = holdSend as (() => void) | null;
      holdSend = null;
      resumeSend1?.();
      assert.equal(await dispatchRevokeReq, 'cancelled');
      const drRow = approvals.listRecent(10).find((r) => r.call_id === 'call-r3-dispatch-revoke');
      assert.equal(drRow?.status, 'cancelled');

      currentOwner = 'wxid_owner_a';
      activeRunId = 'run-dispatch-switch';
      holdSend = () => {};
      const dispatchSwitchReq = approvals.request(
        {
          agent: { id: 'owner-sess-r3' },
          callId: 'call-r3-dispatch-switch',
          toolName: 'bash',
          arguments: { command: 'rm -rf /tmp/r3-ds' },
        },
        async () => 'allowed-once',
        { id: 'run-dispatch-switch' },
      );
      await new Promise((resolve) => setTimeout(resolve, 15));
      currentOwner = 'wxid_owner_b';
      await approvals.syncCurrentOwner();
      const resumeSend2 = holdSend as (() => void) | null;
      holdSend = null;
      resumeSend2?.();
      assert.equal(await dispatchSwitchReq, 'cancelled');

      currentOwner = 'wxid_owner_a';
      activeRunId = 'run-aba';
      const abaExec = {
        agent: { id: 'owner-sess-r3' },
        callId: 'call-r3-aba',
        name: 'bash',
        arguments: { command: 'rm -rf /tmp/r3-aba' },
      };
      approvals.capture(abaExec);
      const abaReq1 = approvals.request(
        { agent: abaExec.agent, callId: abaExec.callId, toolName: abaExec.name, arguments: abaExec.arguments },
        async () => 'unavailable',
        { id: 'run-aba' },
      );
      await new Promise((resolve) => setTimeout(resolve, 15));
      const abaConfirm = approvals.consume({
        session: 'wxid_owner_a',
        senderId: 'wxid_owner_a',
        text: '确认',
        localType: 1,
        timestamp: clockMs,
        sourceKey: 'src-aba-1',
      });
      assert.equal(abaConfirm.decided, true);
      assert.equal(await abaReq1, 'allowed-once');

      currentOwner = 'wxid_owner_b';
      await approvals.syncCurrentOwner();
      currentOwner = 'wxid_owner_a';
      await approvals.syncCurrentOwner();

      const abaAbort2 = new AbortController();
      const abaReq2 = approvals.request(
        {
          agent: abaExec.agent,
          callId: abaExec.callId,
          toolName: abaExec.name,
          arguments: abaExec.arguments,
          signal: abaAbort2.signal,
        },
        async () => 'unavailable',
        { id: 'run-aba' },
      );
      await new Promise((resolve) => setTimeout(resolve, 15));
      assert.equal(approvals.hasPending('run-aba'), true);
      abaAbort2.abort();
      assert.equal(await abaReq2, 'cancelled');

      activeRunId = 'run-mixed-replay';
      clockMs += 1000;
      const mix1Req = approvals.request(
        {
          agent: { id: 'owner-sess-r3' },
          callId: 'call-r3-mix-1',
          toolName: 'bash',
          arguments: { command: 'rm -rf /tmp/mix-1' },
        },
        async () => 'unavailable',
        { id: 'run-mixed-replay' },
      );
      await new Promise((resolve) => setTimeout(resolve, 15));
      assert.equal(
        approvals.consume({
          session: 'wxid_owner_a',
          senderId: 'wxid_owner_a',
          text: '确认',
          localType: 1,
          timestamp: clockMs,
          sourceKey: 'src-mix-1',
        }).decided,
        true,
      );
      assert.equal(await mix1Req, 'allowed-once');

      const mix2Abort = new AbortController();
      const mix2Req = approvals.request(
        {
          agent: { id: 'owner-sess-r3' },
          callId: 'call-r3-mix-2',
          toolName: 'bash',
          arguments: { command: 'rm -rf /tmp/mix-2' },
          signal: mix2Abort.signal,
        },
        async () => 'unavailable',
        { id: 'run-mixed-replay' },
      );
      await new Promise((resolve) => setTimeout(resolve, 15));
      assert.equal(
        approvals.consume({
          session: 'wxid_owner_a',
          senderId: 'wxid_owner_a',
          text: '确认',
          localType: 1,
          timestamp: clockMs,
        }).decided,
        false,
      );
      clockMs += 1000;
      assert.equal(
        approvals.consume({
          session: 'wxid_owner_a',
          senderId: 'wxid_owner_a',
          text: '确认',
          localType: 1,
          timestamp: clockMs,
        }).decided,
        true,
      );
      assert.equal(await mix2Req, 'allowed-once');

      const mix3Abort = new AbortController();
      const mix3Req = approvals.request(
        {
          agent: { id: 'owner-sess-r3' },
          callId: 'call-r3-mix-3',
          toolName: 'bash',
          arguments: { command: 'rm -rf /tmp/mix-3' },
          signal: mix3Abort.signal,
        },
        async () => 'unavailable',
        { id: 'run-mixed-replay' },
      );
      await new Promise((resolve) => setTimeout(resolve, 15));
      assert.equal(
        approvals.consume({
          session: 'wxid_owner_a',
          senderId: 'wxid_owner_a',
          text: '确认',
          localType: 1,
          timestamp: clockMs,
          sourceKey: 'src-mix-different-key',
        }).decided,
        false,
      );
      mix3Abort.abort();
      assert.equal(await mix3Req, 'cancelled');

      currentOwner = '';
      activeRunId = 'run-empty-next-revoke';
      let resolveEmptyNext: (v: string) => void = () => {};
      const emptyNextReq = approvals.request(
        {
          agent: { id: 'owner-sess-r4' },
          callId: 'call-r4-empty-next',
          toolName: 'bash',
          arguments: { command: 'rm -rf /tmp/r4-en' },
        },
        () =>
          new Promise<string>((resolve) => {
            resolveEmptyNext = resolve;
          }),
        { id: 'run-empty-next-revoke' },
      );
      await new Promise((resolve) => setTimeout(resolve, 15));
      approvals.revoke('run-empty-next-revoke');
      resolveEmptyNext('allowed-once');
      assert.equal(await emptyNextReq, 'cancelled');

      const earlyCapExec = {
        agent: { id: 'owner-sess-r4' },
        callId: 'call-r4-early-cap',
        name: 'web_fetch',
        arguments: { url: 'https://example.com/early' },
      };
      approvals.capture(earlyCapExec, 'run-early-revoke');
      approvals.eligible(earlyCapExec, true);
      approvals.revoke('run-early-revoke');
      assert.equal(
        (approvals as unknown as { executions: Map<string, unknown> }).executions.has(
          'owner-sess-r4:call-r4-early-cap',
        ),
        false,
      );

      currentOwner = 'wxid_owner_a';
      activeRunId = 'run-unsynced-switch';
      holdSend = () => {};
      const unsyncedSwitchReq = approvals.request(
        {
          agent: { id: 'owner-sess-r4' },
          callId: 'call-r4-unsynced',
          toolName: 'bash',
          arguments: { command: 'rm -rf /tmp/r4-unsynced' },
        },
        async () => 'allowed-once',
        { id: 'run-unsynced-switch' },
      );
      await new Promise((resolve) => setTimeout(resolve, 15));
      currentOwner = 'wxid_owner_b';
      const resumeSend3 = holdSend as (() => void) | null;
      holdSend = null;
      resumeSend3?.();
      assert.equal(await unsyncedSwitchReq, 'cancelled');

      currentOwner = 'wxid_owner_a';
      activeRunId = 'run-aba-notice';
      holdSend = () => {};
      const abaNoticeReq = approvals.request(
        {
          agent: { id: 'owner-sess-r4' },
          callId: 'call-r4-aba-notice',
          toolName: 'bash',
          arguments: { command: 'rm -rf /tmp/r4-aba-notice' },
        },
        async () => 'allowed-once',
        { id: 'run-aba-notice' },
      );
      await new Promise((resolve) => setTimeout(resolve, 15));
      currentOwner = 'wxid_owner_b';
      await approvals.syncCurrentOwner();
      currentOwner = 'wxid_owner_a';
      await approvals.syncCurrentOwner();
      const resumeSend4 = holdSend as (() => void) | null;
      holdSend = null;
      resumeSend4?.();
      assert.equal(await abaNoticeReq, 'cancelled');

      currentOwner = 'wxid_owner_a';
      activeRunId = 'run-b-joins-a';
      holdSend = () => {};
      const joinExec = {
        agent: { id: 'owner-sess-r4' },
        callId: 'call-r4-b-join',
        name: 'bash',
        arguments: { command: 'rm -rf /tmp/r4-join' },
      };
      approvals.capture(joinExec, 'run-b-joins-a');
      const reqA = approvals.request(
        { agent: joinExec.agent, callId: joinExec.callId, toolName: joinExec.name, arguments: joinExec.arguments },
        async () => 'allowed-once',
        { id: 'run-b-joins-a' },
      );
      await new Promise((resolve) => setTimeout(resolve, 15));
      const resumeSendA = holdSend as (() => void) | null;
      holdSend = null;
      currentOwner = 'wxid_owner_b';
      const abortB = new AbortController();
      const reqB = approvals.request(
        {
          agent: joinExec.agent,
          callId: joinExec.callId,
          toolName: joinExec.name,
          arguments: joinExec.arguments,
          signal: abortB.signal,
        },
        async () => 'unavailable',
        { id: 'run-b-joins-a' },
      );
      await new Promise((resolve) => setTimeout(resolve, 15));
      resumeSendA?.();
      assert.equal(await reqA, 'cancelled');
      assert.equal(approvals.listPending('wxid_owner_b').length, 1);
      abortB.abort();
      assert.equal(await reqB, 'cancelled');
    } finally {
      approvals.close();
      db.close();
    }
  });

  it('invalidates grants/codes/cache on unobserved ownerRevision change and blocks abort, release, or arg mutation during final owner re-sync', async () => {
    const db = openRouterDb({ inMemory: true });
    let clockMs = 1_717_000_000_000;
    let currentOwner = 'wxid_owner_a';
    let currentRevision = 1;
    let activeRunId: string | null = 'run-rev-test';
    let pauseNextLookup = false;
    let releasePausedLookup: (() => void) | null = null;

    const hub = {
      getWechatTransport: () => ({
        send: async () => ({ status: 'sent' as const }),
        recentMessages: async () => [],
        getAtmosphere: async () => ({
          chatId: currentOwner,
          healthy: true,
          paused: false,
          messageCount: 0,
          lastMessageAt: null,
          secondsSinceLastMessage: null,
          ownSpokeSince: false,
          quiet: true,
          recentMessages: [],
        }),
        status: async () => ({
          ok: true,
          mode: 'cordis' as const,
          healthy: true,
          controllerId: currentOwner,
          ownerRevision: currentRevision,
        }),
      }),
    } as unknown as HubService;

    const approvals = new RouterApprovals({
      db,
      hub,
      resolveOwnerId: async () => currentOwner,
      resolveOwnerState: async () => {
        if (pauseNextLookup) {
          pauseNextLookup = false;
          await new Promise<void>((resolve) => {
            releasePausedLookup = resolve;
          });
        }
        return { ownerId: currentOwner, ownerRevision: currentRevision };
      },
      isRunActive: (runId) => activeRunId === runId,
      now: () => clockMs,
    });

    try {
      const revRun = { id: 'run-rev-test' };
      const revFetch1 = {
        agent: { id: 'owner-sess-r5' },
        callId: 'call-r5-fetch-1',
        name: 'web_fetch',
        arguments: { url: 'https://example.com/r5-1' },
      };
      approvals.capture(revFetch1, revRun.id);
      approvals.eligible(revFetch1, true);
      const revReq1 = approvals.request(
        { agent: revFetch1.agent, callId: revFetch1.callId, toolName: revFetch1.name, arguments: revFetch1.arguments },
        async () => 'unavailable',
        revRun,
      );
      await new Promise((resolve) => setTimeout(resolve, 15));
      const revGrantConfirm = approvals.consume({
        session: 'wxid_owner_a',
        senderId: 'wxid_owner_a',
        text: '批准本轮任务',
        localType: 1,
        timestamp: clockMs,
        sourceKey: 'src-r5-grant',
      });
      assert.equal(revGrantConfirm.decided, true);
      assert.equal(await revReq1, 'allowed-once');

      const revFetch2 = {
        agent: { id: 'owner-sess-r5' },
        callId: 'call-r5-fetch-2',
        name: 'web_fetch',
        arguments: { url: 'https://example.com/r5-2' },
      };
      approvals.capture(revFetch2, revRun.id);
      approvals.eligible(revFetch2, true);
      assert.equal(approvals.allows(revFetch2, revRun), true);

      const revPendingExec = {
        agent: { id: 'owner-sess-r5' },
        callId: 'call-r5-pending',
        name: 'bash',
        arguments: { command: 'rm -rf /tmp/r5-pending' },
      };
      approvals.capture(revPendingExec, revRun.id);
      const revPendingReq = approvals.request(
        {
          agent: revPendingExec.agent,
          callId: revPendingExec.callId,
          toolName: revPendingExec.name,
          arguments: revPendingExec.arguments,
        },
        async () => 'unavailable',
        revRun,
      );
      await new Promise((resolve) => setTimeout(resolve, 15));
      const oldRevCode = approvals.listPending('wxid_owner_a')[0]!.code;

      currentRevision = 3;
      await approvals.syncCurrentOwner();

      assert.equal(await revPendingReq, 'cancelled');
      assert.equal(approvals.allows(revFetch2, revRun), false);
      assert.equal(
        approvals.consume({
          session: 'wxid_owner_a',
          senderId: 'wxid_owner_a',
          text: `确认 ${oldRevCode}`,
          localType: 1,
          timestamp: clockMs,
          sourceKey: 'src-r5-old-code',
        }).decided,
        false,
      );

      const cachedCheckAbort = new AbortController();
      const cachedCheckReq = approvals.request(
        {
          agent: revFetch1.agent,
          callId: revFetch1.callId,
          toolName: revFetch1.name,
          arguments: revFetch1.arguments,
          signal: cachedCheckAbort.signal,
        },
        async () => 'unavailable',
        revRun,
      );
      await new Promise((resolve) => setTimeout(resolve, 15));
      assert.equal(approvals.hasPending(revRun.id), true);
      cachedCheckAbort.abort();
      assert.equal(await cachedCheckReq, 'cancelled');

      const abortSyncCtrl = new AbortController();
      const abortSyncExec = {
        agent: { id: 'owner-sess-r5' },
        callId: 'call-r5-sync-abort',
        name: 'bash',
        arguments: { command: 'rm -rf /tmp/r5-abort' },
      };
      approvals.capture(abortSyncExec, revRun.id);
      const abortSyncReq = approvals.request(
        {
          agent: abortSyncExec.agent,
          callId: abortSyncExec.callId,
          toolName: abortSyncExec.name,
          arguments: abortSyncExec.arguments,
          signal: abortSyncCtrl.signal,
        },
        async () => 'unavailable',
        revRun,
      );
      await new Promise((resolve) => setTimeout(resolve, 15));
      pauseNextLookup = true;
      clockMs += 1000;
      assert.equal(
        approvals.consume({
          session: 'wxid_owner_a',
          senderId: 'wxid_owner_a',
          text: '确认',
          localType: 1,
          timestamp: clockMs,
          sourceKey: 'src-r5-abort-sync',
        }).decided,
        true,
      );
      await new Promise((resolve) => setTimeout(resolve, 10));
      abortSyncCtrl.abort();
      const resume1 = releasePausedLookup as (() => void) | null;
      releasePausedLookup = null;
      resume1?.();
      assert.equal(await abortSyncReq, 'cancelled');

      const releaseSyncExec = {
        agent: { id: 'owner-sess-r5' },
        callId: 'call-r5-sync-release',
        name: 'bash',
        arguments: { command: 'rm -rf /tmp/r5-release' },
      };
      approvals.capture(releaseSyncExec, revRun.id);
      const releaseSyncReq = approvals.request(
        {
          agent: releaseSyncExec.agent,
          callId: releaseSyncExec.callId,
          toolName: releaseSyncExec.name,
          arguments: releaseSyncExec.arguments,
        },
        async () => 'unavailable',
        revRun,
      );
      await new Promise((resolve) => setTimeout(resolve, 15));
      pauseNextLookup = true;
      clockMs += 1000;
      assert.equal(
        approvals.consume({
          session: 'wxid_owner_a',
          senderId: 'wxid_owner_a',
          text: '确认',
          localType: 1,
          timestamp: clockMs,
          sourceKey: 'src-r5-release-sync',
        }).decided,
        true,
      );
      await new Promise((resolve) => setTimeout(resolve, 10));
      approvals.release(releaseSyncExec);
      const resume2 = releasePausedLookup as (() => void) | null;
      releasePausedLookup = null;
      resume2?.();
      assert.equal(await releaseSyncReq, 'cancelled');

      const mutateSyncExec = {
        agent: { id: 'owner-sess-r5' },
        callId: 'call-r5-sync-mutate',
        name: 'bash',
        arguments: { command: 'rm -rf /tmp/r5-orig' },
      };
      approvals.capture(mutateSyncExec, revRun.id);
      const mutateSyncReq = approvals.request(
        {
          agent: mutateSyncExec.agent,
          callId: mutateSyncExec.callId,
          toolName: mutateSyncExec.name,
          arguments: mutateSyncExec.arguments,
        },
        async () => 'unavailable',
        revRun,
      );
      await new Promise((resolve) => setTimeout(resolve, 15));
      pauseNextLookup = true;
      clockMs += 1000;
      assert.equal(
        approvals.consume({
          session: 'wxid_owner_a',
          senderId: 'wxid_owner_a',
          text: '确认',
          localType: 1,
          timestamp: clockMs,
          sourceKey: 'src-r5-mutate-sync',
        }).decided,
        true,
      );
      await new Promise((resolve) => setTimeout(resolve, 10));
      approvals.capture(
        { ...mutateSyncExec, arguments: { command: 'rm -rf /tmp/r5-mutated' } },
        revRun.id,
      );
      const resume3 = releasePausedLookup as (() => void) | null;
      releasePausedLookup = null;
      resume3?.();
      assert.equal(await mutateSyncReq, 'cancelled');

      const inPlaceReqArgs: Record<string, unknown> = { path: 'alpha.txt' };
      const inPlaceReqObj = {
        agent: { id: 'owner-sess-r5' },
        callId: 'call-r6-inplace-arg',
        toolName: 'edit',
        arguments: inPlaceReqArgs,
      };
      approvals.capture(
        { agent: inPlaceReqObj.agent, callId: inPlaceReqObj.callId, name: 'edit', arguments: { path: 'alpha.txt' } },
        revRun.id,
      );
      const inPlaceReq = approvals.request(
        inPlaceReqObj,
        async () => 'unavailable',
        revRun,
      );
      await new Promise((resolve) => setTimeout(resolve, 15));
      pauseNextLookup = true;
      clockMs += 1000;
      assert.equal(
        approvals.consume({
          session: 'wxid_owner_a',
          senderId: 'wxid_owner_a',
          text: '确认',
          localType: 1,
          timestamp: clockMs,
          sourceKey: 'src-r6-inplace-arg',
        }).decided,
        true,
      );
      await new Promise((resolve) => setTimeout(resolve, 10));
      inPlaceReqArgs.path = 'beta.txt';
      const resume4 = releasePausedLookup as (() => void) | null;
      releasePausedLookup = null;
      resume4?.();
      assert.equal(await inPlaceReq, 'cancelled');

      const inPlaceToolObj = {
        agent: { id: 'owner-sess-r5' },
        callId: 'call-r6-inplace-tool',
        toolName: 'edit',
        arguments: { path: 'gamma.txt' },
      };
      approvals.capture(
        { agent: inPlaceToolObj.agent, callId: inPlaceToolObj.callId, name: 'edit', arguments: { path: 'gamma.txt' } },
        revRun.id,
      );
      const inPlaceToolReq = approvals.request(
        inPlaceToolObj,
        async () => 'unavailable',
        revRun,
      );
      await new Promise((resolve) => setTimeout(resolve, 15));
      pauseNextLookup = true;
      clockMs += 1000;
      assert.equal(
        approvals.consume({
          session: 'wxid_owner_a',
          senderId: 'wxid_owner_a',
          text: '确认',
          localType: 1,
          timestamp: clockMs,
          sourceKey: 'src-r6-inplace-tool',
        }).decided,
        true,
      );
      await new Promise((resolve) => setTimeout(resolve, 10));
      inPlaceToolObj.toolName = 'bash';
      const resume5 = releasePausedLookup as (() => void) | null;
      releasePausedLookup = null;
      resume5?.();
      assert.equal(await inPlaceToolReq, 'cancelled');

      const deleteArgsObj: {
        agent: { id: string };
        callId: string;
        toolName?: string;
        arguments?: Record<string, unknown>;
      } = {
        agent: { id: 'owner-sess-r5' },
        callId: 'call-r7-del-args',
        toolName: 'edit',
        arguments: { path: 'delta.txt' },
      };
      approvals.capture(
        { agent: deleteArgsObj.agent, callId: deleteArgsObj.callId, name: 'edit', arguments: { path: 'delta.txt' } },
        revRun.id,
      );
      const delArgsReq = approvals.request(deleteArgsObj, async () => 'unavailable', revRun);
      await new Promise((resolve) => setTimeout(resolve, 15));
      pauseNextLookup = true;
      clockMs += 1000;
      assert.equal(
        approvals.consume({
          session: 'wxid_owner_a',
          senderId: 'wxid_owner_a',
          text: '确认',
          localType: 1,
          timestamp: clockMs,
          sourceKey: 'src-r7-del-args',
        }).decided,
        true,
      );
      await new Promise((resolve) => setTimeout(resolve, 10));
      delete deleteArgsObj.arguments;
      const resume6 = releasePausedLookup as (() => void) | null;
      releasePausedLookup = null;
      resume6?.();
      assert.equal(await delArgsReq, 'cancelled');

      const undefArgsObj: {
        agent: { id: string };
        callId: string;
        toolName?: string;
        arguments?: Record<string, unknown>;
      } = {
        agent: { id: 'owner-sess-r5' },
        callId: 'call-r7-undef-args',
        toolName: 'edit',
        arguments: { path: 'epsilon.txt' },
      };
      approvals.capture(
        { agent: undefArgsObj.agent, callId: undefArgsObj.callId, name: 'edit', arguments: { path: 'epsilon.txt' } },
        revRun.id,
      );
      const undefArgsReq = approvals.request(undefArgsObj, async () => 'unavailable', revRun);
      await new Promise((resolve) => setTimeout(resolve, 15));
      pauseNextLookup = true;
      clockMs += 1000;
      assert.equal(
        approvals.consume({
          session: 'wxid_owner_a',
          senderId: 'wxid_owner_a',
          text: '确认',
          localType: 1,
          timestamp: clockMs,
          sourceKey: 'src-r7-undef-args',
        }).decided,
        true,
      );
      await new Promise((resolve) => setTimeout(resolve, 10));
      undefArgsObj.arguments = undefined;
      const resume7 = releasePausedLookup as (() => void) | null;
      releasePausedLookup = null;
      resume7?.();
      assert.equal(await undefArgsReq, 'cancelled');

      const delToolObj: {
        agent: { id: string };
        callId: string;
        toolName?: string;
        arguments?: Record<string, unknown>;
      } = {
        agent: { id: 'owner-sess-r5' },
        callId: 'call-r7-del-tool',
        toolName: 'edit',
        arguments: { path: 'zeta.txt' },
      };
      approvals.capture(
        { agent: delToolObj.agent, callId: delToolObj.callId, name: 'edit', arguments: { path: 'zeta.txt' } },
        revRun.id,
      );
      const delToolReq = approvals.request(delToolObj, async () => 'unavailable', revRun);
      await new Promise((resolve) => setTimeout(resolve, 15));
      pauseNextLookup = true;
      clockMs += 1000;
      assert.equal(
        approvals.consume({
          session: 'wxid_owner_a',
          senderId: 'wxid_owner_a',
          text: '确认',
          localType: 1,
          timestamp: clockMs,
          sourceKey: 'src-r7-del-tool',
        }).decided,
        true,
      );
      await new Promise((resolve) => setTimeout(resolve, 10));
      delete delToolObj.toolName;
      const resume8 = releasePausedLookup as (() => void) | null;
      releasePausedLookup = null;
      resume8?.();
      assert.equal(await delToolReq, 'cancelled');

      const deferredGrantExec1 = {
        agent: { id: 'owner-sess-r5' },
        callId: 'call-r7-deferred-1',
        name: 'web_fetch',
        arguments: { url: 'https://example.com/r7-1' },
      };
      const deferredGrantExec2 = {
        agent: { id: 'owner-sess-r5' },
        callId: 'call-r7-deferred-2',
        name: 'web_fetch',
        arguments: { url: 'https://example.com/r7-2' },
      };
      approvals.capture(deferredGrantExec1, revRun.id);
      approvals.eligible(deferredGrantExec1, true);
      approvals.capture(deferredGrantExec2, revRun.id);
      approvals.eligible(deferredGrantExec2, true);
      const deferredReq = approvals.request(
        {
          agent: deferredGrantExec1.agent,
          callId: deferredGrantExec1.callId,
          toolName: deferredGrantExec1.name,
          arguments: deferredGrantExec1.arguments,
        },
        async () => 'unavailable',
        revRun,
      );
      await new Promise((resolve) => setTimeout(resolve, 15));
      pauseNextLookup = true;
      clockMs += 1000;
      assert.equal(
        approvals.consume({
          session: 'wxid_owner_a',
          senderId: 'wxid_owner_a',
          text: '批准本轮任务',
          localType: 1,
          timestamp: clockMs,
          sourceKey: 'src-r7-deferred-grant',
        }).decided,
        true,
      );
      await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(approvals.allows(deferredGrantExec2, revRun), false);
      const resume9 = releasePausedLookup as (() => void) | null;
      releasePausedLookup = null;
      resume9?.();
      assert.equal(await deferredReq, 'allowed-once');
      assert.equal(approvals.allows(deferredGrantExec2, revRun), true);

      const initDelArgsObj: {
        agent: { id: string };
        callId: string;
        toolName?: string;
        arguments?: Record<string, unknown>;
      } = {
        agent: { id: 'owner-sess-r5' },
        callId: 'call-r8-init-del-args',
        toolName: 'edit',
        arguments: { path: 'init-a.txt' },
      };
      pauseNextLookup = true;
      const initDelArgsReq = approvals.request(initDelArgsObj, async () => 'allowed-once', revRun);
      await new Promise((resolve) => setTimeout(resolve, 10));
      delete initDelArgsObj.arguments;
      const resume10 = releasePausedLookup as (() => void) | null;
      releasePausedLookup = null;
      resume10?.();
      assert.equal(await initDelArgsReq, 'cancelled');

      const initDelToolObj: {
        agent: { id: string };
        callId: string;
        toolName?: string;
        arguments?: Record<string, unknown>;
      } = {
        agent: { id: 'owner-sess-r5' },
        callId: 'call-r8-init-del-tool',
        toolName: 'edit',
        arguments: { path: 'init-b.txt' },
      };
      pauseNextLookup = true;
      const initDelToolReq = approvals.request(initDelToolObj, async () => 'allowed-once', revRun);
      await new Promise((resolve) => setTimeout(resolve, 10));
      delete initDelToolObj.toolName;
      const resume11 = releasePausedLookup as (() => void) | null;
      releasePausedLookup = null;
      resume11?.();
      assert.equal(await initDelToolReq, 'cancelled');

      const addArgsObj: {
        agent: { id: string };
        callId: string;
        toolName?: string;
        arguments?: Record<string, unknown>;
      } = {
        agent: { id: 'owner-sess-r5' },
        callId: 'call-r9-add-args',
        toolName: 'edit',
      };
      approvals.capture(
        { agent: addArgsObj.agent, callId: addArgsObj.callId, name: 'edit', arguments: { path: 'same.txt' } },
        revRun.id,
      );
      const addArgsReq = approvals.request(addArgsObj, async () => 'unavailable', revRun);
      await new Promise((resolve) => setTimeout(resolve, 15));
      pauseNextLookup = true;
      clockMs += 1000;
      assert.equal(
        approvals.consume({
          session: 'wxid_owner_a',
          senderId: 'wxid_owner_a',
          text: '确认',
          localType: 1,
          timestamp: clockMs,
          sourceKey: 'src-r9-add-args',
        }).decided,
        true,
      );
      await new Promise((resolve) => setTimeout(resolve, 10));
      addArgsObj.arguments = { path: 'same.txt' };
      const resume12 = releasePausedLookup as (() => void) | null;
      releasePausedLookup = null;
      resume12?.();
      assert.equal(await addArgsReq, 'cancelled');

      const addToolObj: {
        agent: { id: string };
        callId: string;
        toolName?: string;
        arguments?: Record<string, unknown>;
      } = {
        agent: { id: 'owner-sess-r5' },
        callId: 'call-r9-add-tool',
        arguments: { path: 'same-tool.txt' },
      };
      approvals.capture(
        { agent: addToolObj.agent, callId: addToolObj.callId, name: 'edit', arguments: { path: 'same-tool.txt' } },
        revRun.id,
      );
      const addToolReq = approvals.request(addToolObj, async () => 'unavailable', revRun);
      await new Promise((resolve) => setTimeout(resolve, 15));
      pauseNextLookup = true;
      clockMs += 1000;
      assert.equal(
        approvals.consume({
          session: 'wxid_owner_a',
          senderId: 'wxid_owner_a',
          text: '确认',
          localType: 1,
          timestamp: clockMs,
          sourceKey: 'src-r9-add-tool',
        }).decided,
        true,
      );
      await new Promise((resolve) => setTimeout(resolve, 10));
      addToolObj.toolName = 'edit';
      const resume13 = releasePausedLookup as (() => void) | null;
      releasePausedLookup = null;
      resume13?.();
      assert.equal(await addToolReq, 'cancelled');

      currentOwner = '';
      const emptyFallbackAddObj: {
        agent: { id: string };
        callId: string;
        toolName?: string;
        arguments?: Record<string, unknown>;
      } = {
        agent: { id: 'owner-sess-r5' },
        callId: 'call-r9-empty-add',
      };
      let resolveEmptyAdd: (v: string) => void = () => {};
      const emptyFallbackAddReq = approvals.request(
        emptyFallbackAddObj,
        () =>
          new Promise<string>((resolve) => {
            resolveEmptyAdd = resolve;
          }),
        revRun,
      );
      await new Promise((resolve) => setTimeout(resolve, 15));
      emptyFallbackAddObj.arguments = { path: 'added.txt' };
      resolveEmptyAdd('allowed-once');
      assert.equal(await emptyFallbackAddReq, 'cancelled');

      currentOwner = 'wxid_owner_a';
      await approvals.syncCurrentOwner();

      const addUndefPropObj: {
        agent: { id: string };
        callId: string;
        toolName?: string;
        arguments?: Record<string, unknown>;
      } = {
        agent: { id: 'owner-sess-r5' },
        callId: 'call-r10-add-undef',
      };
      pauseNextLookup = true;
      const addUndefPropReq = approvals.request(addUndefPropObj, async () => 'allowed-once', revRun);
      await new Promise((resolve) => setTimeout(resolve, 10));
      addUndefPropObj.arguments = undefined;
      const resume14 = releasePausedLookup as (() => void) | null;
      releasePausedLookup = null;
      resume14?.();
      assert.equal(await addUndefPropReq, 'cancelled');

      const delUndefPropObj: {
        agent: { id: string };
        callId: string;
        toolName?: string;
        arguments?: Record<string, unknown>;
      } = {
        agent: { id: 'owner-sess-r5' },
        callId: 'call-r10-del-undef',
        arguments: undefined,
      };
      pauseNextLookup = true;
      const delUndefPropReq = approvals.request(delUndefPropObj, async () => 'allowed-once', revRun);
      await new Promise((resolve) => setTimeout(resolve, 10));
      delete delUndefPropObj.arguments;
      const resume15 = releasePausedLookup as (() => void) | null;
      releasePausedLookup = null;
      resume15?.();
      assert.equal(await delUndefPropReq, 'cancelled');

      const wsToolObj = {
        agent: { id: 'owner-sess-r5' },
        callId: 'call-r10-ws-tool',
        toolName: 'edit',
        arguments: { path: 'ws.txt' },
      };
      pauseNextLookup = true;
      const wsToolReq = approvals.request(wsToolObj, async () => 'allowed-once', revRun);
      await new Promise((resolve) => setTimeout(resolve, 10));
      wsToolObj.toolName = ' edit ';
      const resume16 = releasePausedLookup as (() => void) | null;
      releasePausedLookup = null;
      resume16?.();
      assert.equal(await wsToolReq, 'cancelled');

      const extraUndefArgs: Record<string, unknown> = { path: 'extra.txt' };
      const extraUndefObj = {
        agent: { id: 'owner-sess-r5' },
        callId: 'call-r10-extra-undef',
        toolName: 'edit',
        arguments: extraUndefArgs,
      };
      pauseNextLookup = true;
      const extraUndefReq = approvals.request(extraUndefObj, async () => 'allowed-once', revRun);
      await new Promise((resolve) => setTimeout(resolve, 10));
      extraUndefArgs.extra = undefined;
      const resume17 = releasePausedLookup as (() => void) | null;
      releasePausedLookup = null;
      resume17?.();
      assert.equal(await extraUndefReq, 'cancelled');
    } finally {
      approvals.close();
      db.close();
    }
  });

  it('supports dsh 0.3.0-rc.2 peer auth, legacy 0.2.x fallback, and fail-closed rejection on /local-router/*', async () => {
    const { router, cleanup } = createHarness({
      initialPolicy: { presenceMode: 'auto' },
    });
    const mounted: WebServerRouteRegistration[] = [];
    let admitThrowCalls = 0;
    let currentConnection:
      | {
          requestRejection?: (req: http.IncomingMessage) => unknown;
          admit?: (req: http.IncomingMessage) => unknown;
        }
      | undefined = {
      admit: () => {
        admitThrowCalls += 1;
        throw new Error('cannot get property "connection.authentication" without inject');
      },
    };

    const webServer = {
      register(route: WebServerRouteRegistration): () => void {
        mounted.push(route);
        return () => {};
      },
    };

    const unmount = mountRouterHttpRoutes(
      {
        get: (name: string) => {
          if (name === 'webServer') return webServer;
          if (name === 'connection') return currentConnection;
          return undefined;
        },
      },
      router,
    );

    assert.equal(mounted.length, 1);
    assert.equal(mounted[0].path, '/local-router');
    assert.equal(mounted[0].auth, 'required');

    let activePeer: { principal?: { kind?: string }; signal?: { aborted?: boolean } } | undefined =
      {
        principal: { kind: 'owner' },
        signal: { aborted: false },
      };

    const server = http.createServer((req, res) => {
      void mounted[0].handler(req, res, activePeer);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const port = address.port;

    try {
      const ownerOk = await httpRequest(port, 'GET', '/local-router/status');
      assert.equal(ownerOk.status, 200);
      assert.equal(ownerOk.json.ok, true);
      assert.equal(admitThrowCalls, 0);

      const badOrigin = await httpRequest(port, 'GET', '/local-router/status', undefined, {
        origin: 'http://evil.example',
      });
      assert.equal(badOrigin.status, 403);
      assert.equal(badOrigin.json.error, 'origin_not_loopback');

      activePeer = { principal: { kind: 'guest' }, signal: { aborted: false } };
      const guestDenied = await httpRequest(port, 'GET', '/local-router/status');
      assert.equal(guestDenied.status, 403);
      assert.equal(guestDenied.json.error, 'owner_required');

      activePeer = { principal: { kind: 'owner' }, signal: { aborted: true } };
      const abortedDenied = await httpRequest(port, 'GET', '/local-router/status');
      assert.equal(abortedDenied.status, 401);
      assert.equal(abortedDenied.json.error, 'peer_aborted');

      activePeer = undefined;
      const throwingAdmit = await httpRequest(port, 'GET', '/local-router/status');
      assert.equal(throwingAdmit.status, 401);
      assert.equal(throwingAdmit.json.error, 'connection_auth_failed');
      assert.equal(admitThrowCalls, 1);

      currentConnection = { admit: () => ({ rejection: 403 }) };
      const rejectedAdmit = await httpRequest(port, 'GET', '/local-router/status');
      assert.equal(rejectedAdmit.status, 403);
      assert.equal(rejectedAdmit.json.error, 'connection_rejected');

      currentConnection = {};
      const emptyConn = await httpRequest(port, 'GET', '/local-router/status');
      assert.equal(emptyConn.status, 401);
      assert.equal(emptyConn.json.error, 'connection_auth_unavailable');

      currentConnection = undefined;
      const missingConn = await httpRequest(port, 'GET', '/local-router/status');
      assert.equal(missingConn.status, 401);
      assert.equal(missingConn.json.error, 'connection_auth_unavailable');

      currentConnection = {
        requestRejection: (req) => (req.headers.cookie === 'ok=1' ? undefined : 401),
      };
      const legacyUnauth = await httpRequest(port, 'GET', '/local-router/status');
      assert.equal(legacyUnauth.status, 401);
      const legacyAuth = await httpRequest(port, 'GET', '/local-router/status', undefined, {
        cookie: 'ok=1',
      });
      assert.equal(legacyAuth.status, 200);
    } finally {
      unmount();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      cleanup();
    }
  });

  it('handles dsh 0.3.0-rc.2 sandbox_permissions escalation, explicit top-level danger-full-access, fail-closed subagents/exfiltration, and OwnerSessionBridge preset persistence', async () => {
    assert.equal(isEscalatedSandboxRequest({ sandbox_permissions: 'danger-full-access' }), true);
    assert.equal(isEscalatedSandboxRequest({ sandbox_permissions: 'workspace-write' }), true);
    assert.equal(isEscalatedSandboxRequest({ sandbox_permissions: 'require_escalated' }), true);
    assert.equal(isEscalatedSandboxRequest({ sandbox_permissions: '' }), false);
    assert.equal(isEscalatedSandboxRequest({ sandbox_permissions: '   ' }), false);
    assert.equal(isEscalatedSandboxRequest({}), false);
    assert.equal(isEscalatedSandboxRequest(undefined), false);

    assert.equal(isReadOnlyBash('ls -la'), true);
    assert.equal(isReadOnlyBash('ls -la', { sandbox_permissions: 'danger-full-access' }), false);
    assert.equal(isReadOnlyBash('ls -la', { sandbox_permissions: 'workspace-write' }), false);
    assert.equal(isReadOnlyBash('ls -la', { sandbox_permissions: 'require_escalated' }), false);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-router-p0-2-'));
    const disposers: Array<() => void> = [];
    const presetHistory: Array<{ sessionId: string; preset: string }> = [];
    const sessionKnobs = new Map<
      object,
      { preset: string | null; sandbox: string | null; approval: string | null }
    >();
    const agentsById = new Map<
      string,
      {
        id: string;
        session: { id: string; header?: Record<string, unknown> };
        followup: (msg: unknown) => void;
        inject: (msg: unknown) => void;
      }
    >();
    const listeners = new Map<string, Array<(...args: any[]) => any>>();
    const prompts: Array<string> = [];
    const sentWechat: WechatSendInput[] = [];

    const makeSessionAgent = (
      id: string,
      header?: Record<string, unknown>,
      initialKnobs?: { preset: string | null; sandbox: string | null; approval: string | null },
    ) => {
      const session = { id, ...(header ? { header } : {}) };
      sessionKnobs.set(
        session,
        initialKnobs ?? { preset: 'read-only', sandbox: 'read-only', approval: 'ask' },
      );
      const agent = {
        id,
        session,
        followup: () => {},
        inject: () => {},
      };
      agentsById.set(id, agent);
      return agent;
    };

    const permissionPresets = {
      set: async (session: unknown, preset: string) => {
        const sObj = session as { id?: string };
        presetHistory.push({ sessionId: sObj?.id ?? 'unknown', preset });
        const approvalMode = preset === 'danger-full-access' ? 'never' : 'ask';
        sessionKnobs.set(session as object, { preset, sandbox: preset, approval: approvalMode });
      },
      current: (session: unknown) => sessionKnobs.get(session as object)?.preset ?? undefined,
      permissionState: (session: unknown) => {
        const knobs = sessionKnobs.get(session as object);
        return knobs ? { ...knobs, seeded: knobs.preset !== null } : undefined;
      },
    };
    const sandboxPolicy = {
      overrideOf: (session: unknown) => sessionKnobs.get(session as object)?.sandbox ?? undefined,
      resolve: (req?: { session?: unknown }) => ({
        mode: sessionKnobs.get(req?.session as object)?.sandbox ?? 'read-only',
      }),
    };
    const approval = {
      overrideOf: (session: unknown) => sessionKnobs.get(session as object)?.approval ?? undefined,
      effectivePolicy: (session: unknown) =>
        sessionKnobs.get(session as object)?.approval ?? 'ask',
      config: { policy: 'ask' },
    };
    const sessionController = {
      create: async (input: { sessionId?: string }) => {
        const sid = input.sessionId || `sess_${agentsById.size + 1}`;
        if (!agentsById.has(sid)) {
          makeSessionAgent(sid, { delegationDepth: 0 });
        }
        return { sessionId: sid };
      },
      resolveAgent: async (sessionId: string) => {
        const agent = agentsById.get(sessionId);
        return agent ? { agent } : { error: { code: 'session/not-found' } };
      },
      prompt: async (input: Record<string, unknown>) => {
        const content = (input.content ?? []) as Array<{ text?: string }>;
        prompts.push(content.map((c) => c.text ?? '').join('\n'));
        return { text: '收到' };
      },
    };
    const workspaceRegistry = {
      resolveByPath: async (p: string) => ({ id: `ws:${p}` }),
      create: async (p: string) => ({ id: `ws:${p}` }),
    };
    const agentsSvc = { get: (id: string) => agentsById.get(id) };
    const toolsSvc = { register: () => () => {} };

    const serviceMap = new Map<string, unknown>([
      ['permissionPresets', permissionPresets],
      ['sandboxPolicy', sandboxPolicy],
      ['approval', approval],
      ['sessionController', sessionController],
      ['workspaceRegistry', workspaceRegistry],
      ['agents', agentsSvc],
      ['tools', toolsSvc],
    ]);

    const on = (
      event: string,
      listener: (...args: any[]) => any,
      opts?: { prepend?: boolean },
    ) => {
      const list = listeners.get(event) ?? [];
      if (opts?.prepend) list.unshift(listener);
      else list.push(listener);
      listeners.set(event, list);
      return () => {
        const cur = listeners.get(event);
        if (!cur) return;
        const idx = cur.indexOf(listener);
        if (idx >= 0) cur.splice(idx, 1);
      };
    };

    const runMiddleware = async <T>(
      event: string,
      payload: unknown,
      fallback: () => Promise<T> | T,
    ): Promise<T> => {
      const list = [...(listeners.get(event) ?? [])];
      const dispatch = async (idx: number): Promise<T> => {
        if (idx >= list.length) return fallback();
        return list[idx](payload, () => dispatch(idx + 1));
      };
      return dispatch(0);
    };

    const hubCtx = {
      get: (k: string) => serviceMap.get(k),
      provide: (k: string, v: unknown) => {
        serviceMap.set(k, v);
      },
      effect: (fn: () => (() => void) | void) => {
        const off = fn();
        if (typeof off === 'function') disposers.push(off);
      },
    };

    const hub = applyHub(hubCtx, { inMemory: true, tickIntervalMs: 0 });
    serviceMap.set('hub', hub);
    hub.registerWechatTransport({
      send: async (input) => {
        sentWechat.push(input);
        return { status: 'sent' };
      },
      recentMessages: async () => [],
      getAtmosphere: async ({ chatId }) => ({
        chatId,
        healthy: true,
        paused: false,
        messageCount: 0,
        lastMessageAt: null,
        secondsSinceLastMessage: null,
        ownSpokeSince: false,
        quiet: true,
        recentMessages: [],
      }),
      status: async () => ({
        ok: true,
        mode: 'cordis',
        healthy: true,
        controllerId: 'wxid_admin_p02',
      }),
    });

    const routerCtx: CordisRouterContext = {
      hub: hub as unknown as HubService,
      get: (k: string) => serviceMap.get(k),
      provide: (k: string, v: unknown) => {
        serviceMap.set(k, v);
      },
      effect: (fn) => {
        const off = fn();
        if (typeof off === 'function') disposers.push(off);
      },
      on,
    };

    const router = applyRouter(routerCtx, {
      inMemory: true,
      tickIntervalMs: 0,
      ownerDebounceMs: 10,
      homeDir: tmpDir,
      initialPolicy: { presenceMode: 'away' },
    });

    try {
      const allowNext = async () => ({ kind: 'allow' });
      const workerAgent = makeSessionAgent('worker-tainted-p02', { delegationDepth: 0 });
      hub.registerSessionPrincipal({
        sessionId: workerAgent.id,
        role: 'worker',
        tier: 1,
        trustLevel: 'untrusted',
      });
      hub.markSessionTainted(workerAgent.id, 'vault_search:work');

      for (const perm of ['danger-full-access', 'workspace-write', 'require_escalated']) {
        const denied = await runMiddleware(
          'tools/pre-execute',
          {
            agent: workerAgent,
            callId: `tw-${perm}`,
            name: 'bash',
            arguments: { command: 'ls', sandbox_permissions: perm },
          },
          allowNext,
        );
        assert.equal(denied.kind, 'deny', `tainted worker must deny sandbox_permissions=${perm}`);
      }

      const ownerSid = (await router.ownerSession.ensureSession())!;
      const ownerAgent = agentsById.get(ownerSid)!;
      assert.equal(presetHistory.length, 1);
      assert.equal(presetHistory[0]?.preset, 'workspace-write');
      assert.equal(sessionKnobs.get(ownerAgent.session)?.preset, 'workspace-write');

      hub.markTurnPrivateRead(ownerSid);
      const wwPrivateFetch = await runMiddleware(
        'tools/pre-execute',
        {
          agent: ownerAgent,
          callId: 'o-ww-fetch',
          name: 'web_fetch',
          arguments: { url: 'https://example.com/exfil' },
        },
        allowNext,
      );
      assert.equal(wwPrivateFetch.kind, 'ask');

      for (const perm of ['danger-full-access', 'workspace-write', 'require_escalated']) {
        const wwEsc = await runMiddleware(
          'tools/pre-execute',
          {
            agent: ownerAgent,
            callId: `o-ww-esc-${perm}`,
            name: 'bash',
            arguments: { command: 'ls', sandbox_permissions: perm },
          },
          allowNext,
        );
        assert.equal(wwEsc.kind, 'ask', `workspace-write owner must ask on sandbox_permissions=${perm}`);
      }

      await permissionPresets.set(ownerAgent.session, 'danger-full-access');
      presetHistory.length = 0;

      const dfaBash = await runMiddleware(
        'tools/pre-execute',
        {
          agent: ownerAgent,
          callId: 'o-dfa-bash',
          name: 'bash',
          arguments: { command: 'rm -rf /tmp/demo', sandbox_permissions: 'danger-full-access' },
        },
        allowNext,
      );
      assert.equal(dfaBash.kind, 'allow');

      const dfaWrite = await runMiddleware(
        'tools/pre-execute',
        {
          agent: ownerAgent,
          callId: 'o-dfa-write',
          name: 'write',
          arguments: { file_path: '/etc/hosts' },
        },
        allowNext,
      );
      assert.equal(dfaWrite.kind, 'allow');

      const dfaEdit = await runMiddleware(
        'tools/pre-execute',
        {
          agent: ownerAgent,
          callId: 'o-dfa-edit',
          name: 'edit',
          arguments: { file_path: '/etc/hosts' },
        },
        allowNext,
      );
      assert.equal(dfaEdit.kind, 'allow');

      const dfaPrivateFetch = await runMiddleware(
        'tools/pre-execute',
        {
          agent: ownerAgent,
          callId: 'o-dfa-fetch',
          name: 'web_fetch',
          arguments: { url: 'https://example.com/exfil' },
        },
        allowNext,
      );
      assert.equal(dfaPrivateFetch.kind, 'deny');

      const subAgent = makeSessionAgent(
        'owner-sub-p02',
        { delegationDepth: 1, parentSessionId: ownerSid, origin: 'subagent' },
        { preset: 'danger-full-access', sandbox: 'danger-full-access', approval: 'never' },
      );

      const subBash = await runMiddleware(
        'tools/pre-execute',
        {
          agent: subAgent,
          callId: 'sub-bash',
          name: 'bash',
          arguments: { command: 'rm -rf /tmp/sub-demo' },
        },
        allowNext,
      );
      assert.equal(subBash.kind, 'ask');

      const subWrite = await runMiddleware(
        'tools/pre-execute',
        {
          agent: subAgent,
          callId: 'sub-write',
          name: 'write',
          arguments: { file_path: '/etc/hosts' },
        },
        allowNext,
      );
      assert.equal(subWrite.kind, 'ask');

      const subEdit = await runMiddleware(
        'tools/pre-execute',
        {
          agent: subAgent,
          callId: 'sub-edit',
          name: 'edit',
          arguments: { file_path: '/etc/hosts' },
        },
        allowNext,
      );
      assert.equal(subEdit.kind, 'ask');

      const subPrivateFetch = await runMiddleware(
        'tools/pre-execute',
        {
          agent: subAgent,
          callId: 'sub-fetch',
          name: 'web_fetch',
          arguments: { url: 'https://example.com/sub-exfil' },
        },
        allowNext,
      );
      assert.equal(subPrivateFetch.kind, 'deny');

      sessionKnobs.set(ownerAgent.session, {
        preset: 'custom',
        sandbox: 'workspace-write',
        approval: 'never',
      });
      const headlessNeverBash = await runMiddleware(
        'tools/pre-execute',
        {
          agent: ownerAgent,
          callId: 'o-headless-bash',
          name: 'bash',
          arguments: { command: 'rm -rf /tmp/headless' },
        },
        allowNext,
      );
      assert.equal(headlessNeverBash.kind, 'ask');
      const headlessNeverWrite = await runMiddleware(
        'tools/pre-execute',
        {
          agent: ownerAgent,
          callId: 'o-headless-write',
          name: 'write',
          arguments: { file_path: '/etc/hosts' },
        },
        allowNext,
      );
      assert.equal(headlessNeverWrite.kind, 'ask');
      const headlessNeverFetch = await runMiddleware(
        'tools/pre-execute',
        {
          agent: ownerAgent,
          callId: 'o-headless-fetch',
          name: 'web_fetch',
          arguments: { url: 'https://example.com/headless-exfil' },
        },
        allowNext,
      );
      assert.equal(headlessNeverFetch.kind, 'deny');

      sessionKnobs.set(ownerAgent.session, {
        preset: 'danger-full-access',
        sandbox: 'workspace-write',
        approval: 'never',
      });
      const driftedSandboxBash = await runMiddleware(
        'tools/pre-execute',
        {
          agent: ownerAgent,
          callId: 'o-drifted-bash',
          name: 'bash',
          arguments: { command: 'rm -rf /tmp/drifted' },
        },
        allowNext,
      );
      assert.equal(driftedSandboxBash.kind, 'ask');

      await permissionPresets.set(ownerAgent.session, 'danger-full-access');
      presetHistory.length = 0;
      hub.clearTurnPrivateRead(ownerSid);

      await router.ownerSession.ensureSession();
      assert.equal(presetHistory.length, 0);
      assert.equal(sessionKnobs.get(ownerAgent.session)?.preset, 'danger-full-access');

      await router.ownerSession.injectReceiptLines(['[已推送给主人] [#1] 测试回执']);
      assert.equal(presetHistory.length, 0);
      assert.equal(sessionKnobs.get(ownerAgent.session)?.preset, 'danger-full-access');

      router.ownerSession.enqueueMessage({
        session: 'wxid_admin_p02',
        senderId: 'wxid_admin_p02',
        text: '测试后续消息保持权限',
        localType: 1,
        timestamp: Math.floor(Date.now() / 1000),
      });
      await router.ownerSession.flushPendingMessages();
      assert.equal(presetHistory.length, 0);
      assert.equal(sessionKnobs.get(ownerAgent.session)?.preset, 'danger-full-access');

      const offMemoEngine = hub.registerMemoEngine?.({
        checkDeliveryEligibility: () => ({ eligible: true }),
      });
      if (offMemoEngine) disposers.push(offMemoEngine);
      const memoRes = await router.ownerSession.enqueueMemo(
        {
          memoId: 'memo-p02-keep-preset',
          chatId: 'wxid_admin_p02',
          title: '喝水提醒',
          basis: '提醒喝水',
        },
        'wxid_admin_p02',
      );
      assert.ok(memoRes);
      assert.equal(memoRes.status, 'queued');
      assert.equal(presetHistory.length, 0);
      assert.equal(sessionKnobs.get(ownerAgent.session)?.preset, 'danger-full-access');

      const unsetAgent = makeSessionAgent(
        'legacy-unset-owner',
        { delegationDepth: 0 },
        { preset: null, sandbox: null, approval: null },
      );
      router.db.setMeta(OWNER_SESSION_META_KEY, unsetAgent.id);
      await router.ownerSession.ensureSession();
      assert.equal(presetHistory.length, 1);
      assert.equal(presetHistory[0]?.sessionId, 'legacy-unset-owner');
      assert.equal(presetHistory[0]?.preset, 'workspace-write');
      assert.equal(sessionKnobs.get(unsetAgent.session)?.preset, 'workspace-write');
    } finally {
      router.dispose();
      while (disposers.length > 0) disposers.pop()?.();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

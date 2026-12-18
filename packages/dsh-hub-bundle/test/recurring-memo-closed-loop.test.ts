import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { apply as applyHub } from '@local/dsh-hub';
import type {
  HubOwnerAlertInput,
  MemoPlanRecord,
  MemoRecord,
  ToolExecutionContext,
  WechatSendInput,
} from '@local/dsh-hub/contracts';
import {
  AgentBridge,
  Automation,
  Store,
  WxarcHostBridge,
  createWechatSendSink,
  createWechatTransport,
  createWxarcBridge,
  registerWechatSendTool,
} from '@local/dsh-connector-wxarc';
import { createRouterRuntime, openRouterDb } from '@local/dsh-router';
import {
  MemoEngine,
  apply as applyMemo,
  registerMemoTools,
  type MemoLogger,
  type MemoToolDefinition,
  type WebSearchClient,
  type WebSearchResultItem,
} from '@local/dsh-trigger-memo';

const OWNER_ID = 'wxid_owner';
const BOT_ID = 'wxid_bot';

function createSilentLogger(): MemoLogger {
  return {
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
    debug: () => undefined,
  };
}

function makeExec(sessionId: string): ToolExecutionContext {
  return {
    agent: {
      id: sessionId,
      session: {
        header: {
          delegationDepth: 0,
        },
      },
    },
  };
}

interface OwnerPromptHandlerContext {
  sessionId: string;
  requestId: string;
  text: string;
  history: string[];
  toolGuard?: (
    exec: {
      agent: { id: string; session?: { header?: { delegationDepth?: number } } };
      name: string;
      callId: string;
      arguments?: Record<string, unknown>;
      runId?: string;
      turn?: number;
    },
    next: () => Promise<{ kind: string; reason?: string }>,
  ) => Promise<{ kind: string; reason?: string }>;
}

type OwnerPromptHandlerResult = string | { text?: string; turn?: number };

interface StackOptions {
  initialIso: string;
  skipMockTimers?: boolean;
  ownerPromptHandler?: (ctx: OwnerPromptHandlerContext) => Promise<OwnerPromptHandlerResult>;
  ownerPromptTimeoutMs?: number;
  web?: WebSearchClient;
}

function createClosedLoopStack(t: TestContext, options: StackOptions) {
  if (!options.skipMockTimers) {
    t.mock.timers.enable({ apis: ['Date'], now: Date.parse(options.initialIso) });
  }
  const rootDir = mkdtempSync(join(tmpdir(), 'memo-closed-loop-'));
  const wxDir = join(rootDir, 'wxarc');
  const routerHome = join(rootDir, 'router');
  const hub = applyHub({}, { inMemory: true, tickIntervalMs: 0 });
  const routerDb = openRouterDb({ inMemory: true });
  const wxStore = new Store(wxDir);

  const wxHooks: Record<string, (...args: any[]) => any> = {};
  const wxAgents = new Map<string, any>();
  let wxTurnCount = 0;
  let wxAgentPromptCalls = 0;

  const emitWxSessionEvent = (sessionId: string, type: string, data: Record<string, any>): void => {
    wxHooks['session/event']?.({ id: sessionId }, { type, data });
  };

  const wxCtx: any = {
    on: (type: string, fn: (...args: any[]) => any) => {
      wxHooks[type] = fn;
      return () => {
        delete wxHooks[type];
      };
    },
    systemPrompt: {
      section: () => () => {},
      context: () => () => {},
    },
    agents: { get: (id: string) => wxAgents.get(id) },
    approval: { setPolicy() {} },
    permissionPresets: { set() {} },
    llm: { resolveCallConfig: async () => ({}) },
    workspaceController: {
      create: async () => ({ created: false, workspace: { workspaceId: 'ws-wxarc' } }),
    },
    workspaceRegistry: { get: () => ({ attachSession: async () => {} }) },
    sessionController: {
      resolveAgent: async (id: string) =>
        wxAgents.has(id) ? { agent: wxAgents.get(id) } : { error: { code: 'session/not-found' } },
      create: async ({ sessionId, cwd }: { sessionId: string; cwd: string }) => {
        const agent = {
          id: sessionId,
          cwd,
          busy: false,
          session: { header: {} },
          inbox: { clear() {} },
          model: { select() {} },
          whenIdle: async () => {},
          cancel() {},
        };
        wxAgents.set(sessionId, agent);
        wxHooks['agent/created']?.({ agent });
        return { sessionId };
      },
      rename: async () => {},
      state: async ({ sessionId }: { sessionId: string }) => ({
        running: Boolean(wxAgents.get(sessionId)?.busy),
        queue: [],
        pendingInput: [],
      }),
      prompt: async (req: { sessionId: string; requestId: string }) => {
        wxAgentPromptCalls += 1;
        wxTurnCount += 1;
        const agent = wxAgents.get(req.sessionId);
        if (agent) agent.busy = true;
        emitWxSessionEvent(req.sessionId, 'user/message', {
          source: { kind: 'user', rpcId: req.requestId },
        });
        emitWxSessionEvent(req.sessionId, 'turn/start', { turn: wxTurnCount });
      },
    },
  };

  const personas: any = {
    context: () => ({
      id: 'p1',
      name: '小岚',
      kind: 'double',
      definition: '',
      work: '',
      character: '',
      style: '',
      learning: false,
      memory: [],
    }),
    get: () => ({ id: 'p1', name: '小岚', revision: 1 }),
    ready: () => ({ id: 'p1', name: '小岚', revision: 1 }),
    remember: () => {},
  };

  const committed: Array<{ session: string; text: string }> = [];
  const discarded: string[] = [];

  const createCommitHandle = (session: string, text: string) => {
    const fn: any = async (_signal?: AbortSignal, cb?: { onBeforeClick?: () => void }) => {
      cb?.onBeforeClick?.();
      committed.push({ session, text });
      return { confirmed: true, detail: 'ok' };
    };
    fn.supportsBeforeClickCallback = true;
    fn.discard = async () => {
      discarded.push(text);
    };
    return fn;
  };

  let prepareImpl: (job: Record<string, any>) => Promise<any> = async (job) => {
    const session = String(job.session ?? job.event?.session ?? '');
    const text = String(job.decision?.text ?? job.text ?? '');
    return createCommitHandle(session, text);
  };

  const cua = {
    prepare: async (job: Record<string, any>) => prepareImpl(job),
  };

  const auto = new Automation({
    store: wxStore as any,
    listener: { status: () => ({ healthy: true }), wechatRoot: join(rootDir, 'wxid_bot_root') },
    personas,
    cua,
    wxarcHome: wxDir,
    now: () => Date.now(),
    proactiveRetryDelaysMs: [0],
    memoEligibilityChecker: (memoId, planId, planRevision) =>
      hub.checkMemoDeliveryEligibility(memoId, planId, planRevision),
    memoDeliveryOutcomeReporter: (input) => hub.reportMemoDeliveryOutcome(input),
    resolveTarget: async (ev: Record<string, any>) => {
      const session = String(ev.session || '');
      return {
        kind: 'text',
        sourceId: session,
        title: session,
        search: session,
        wechatId: session.endsWith('@chatroom') ? '' : session,
        route: session.endsWith('@chatroom') ? 'group' : 'dm',
        uniqueTitle: true,
      };
    },
    enrich: async (ev: any) => ev,
    identify: async (ev: any) => ev,
  });

  auto.save(
    {
      ...auto.settings().policy,
      enabled: true,
      allChats: true,
      mode: 'send',
      provider: 'test',
      model: 'test',
      ownId: BOT_ID,
      instructions: '自然简短回复',
      personaId: 'p1',
      controllerId: OWNER_ID,
    },
    auto.settings().revision,
  );

  auto.ownerMemoHandler = async (input, controllerId) =>
    hub.dispatchOwnerMemoNudge(input, controllerId);

  const agentBridge = new AgentBridge(wxCtx, wxStore as any, {
    root: join(wxDir, 'work'),
    personas,
    settings: () => auto.settings(),
  });
  auto.agentBridge = agentBridge;

  const wxBridge = createWxarcBridge({
    automation: auto,
    listener: { status: () => ({ healthy: true }) },
  });

  const transport = createWechatTransport({
    hub,
    cordisBridge: wxBridge,
    config: { mode: 'cordis' },
  });
  hub.registerWechatTransport(transport);

  const ownerHistory = new Map<string, string[]>();
  const ownerSnapshots: string[][] = [];
  let ownerPromptCalls = 0;
  let ownerSilenceSettled = 0;
  let ownerToolGuard: OwnerPromptHandlerContext['toolGuard'];
  const ownerSessionEventListeners: Array<
    (session: { id?: string }, event: Record<string, any>) => void
  > = [];
  let ownerPromptHandler: (ctx: OwnerPromptHandlerContext) => Promise<OwnerPromptHandlerResult> =
    options.ownerPromptHandler ??
    (async ({ text }: OwnerPromptHandlerContext) => `提醒：${text.split('\n')[0]}`);

  const emitOwnerSessionEvent = (
    sessionId: string,
    type: string,
    data: Record<string, any>,
  ): void => {
    for (const listener of ownerSessionEventListeners) {
      listener({ id: sessionId }, { type, data });
    }
  };

  const router = createRouterRuntime({
    hub,
    db: routerDb,
    homeDir: routerHome,
    llm: null,
    ownerDebounceMs: 5,
    ownerPromptTimeoutMs: options.ownerPromptTimeoutMs,
    ctx: {
      on: (event, handler) => {
        if (event === 'tools/pre-execute') {
          ownerToolGuard = handler;
        } else if (event === 'session/event') {
          ownerSessionEventListeners.push(handler);
          return () => {
            const idx = ownerSessionEventListeners.indexOf(handler);
            if (idx >= 0) ownerSessionEventListeners.splice(idx, 1);
          };
        }
        return () => {};
      },
      sessionController: {
        create: async ({ sessionId }) => {
          assert.ok(sessionId);
          ownerHistory.set(sessionId, []);
          return { sessionId };
        },
        resolveAgent: async (sessionId) => ({
          agent: {
            id: sessionId,
            inject: (msg: unknown) => {
              const line = (msg as { content: Array<{ text: string }> }).content[0].text;
              ownerHistory.get(sessionId)?.push(line);
            },
            settleSilence: async () => {
              ownerSilenceSettled += 1;
            },
          },
        }),
        prompt: async (input: Record<string, unknown>) => {
          ownerPromptCalls += 1;
          const sessionId = String(input.sessionId);
          const requestId = String(input.requestId ?? '');
          const lines = ownerHistory.get(sessionId) ?? [];
          ownerHistory.set(sessionId, lines);
          const text = (input.content as Array<{ text: string }>).map((p) => p.text).join('\n');
          ownerSnapshots.push([...lines, text]);
          const response = await ownerPromptHandler({
            sessionId,
            requestId,
            text,
            history: [...lines],
            toolGuard: ownerToolGuard,
          });
          if (typeof response === 'string') {
            if (response.trim().toLowerCase() !== 'ignore') {
              lines.push(text, response);
            }
            return { text: response };
          }
          if (typeof response.text === 'string' && response.text.trim().toLowerCase() !== 'ignore') {
            lines.push(text, response.text);
          }
          return response;
        },
      },
    },
  });

  const engine = new MemoEngine({
    hub,
    now: () => new Date(),
    rng: () => 0.1,
    logger: createSilentLogger(),
    ...(options.web ? { web: options.web } : {}),
  });
  let offMemoEngine: (() => void) | null = hub.registerMemoEngine(engine);

  const tools = new Map<string, MemoToolDefinition>();
  const toolDisposers = registerMemoTools(
    {
      hub,
      tools: {
        register: (def) => {
          tools.set(def.name, def);
          return () => tools.delete(def.name);
        },
      },
    },
    engine,
  );

  t.after(async () => {
    for (const off of toolDisposers) off();
    offMemoEngine?.();
    offMemoEngine = null;
    engine.stop();
    router.dispose();
    await auto.close();
    await agentBridge.close();
    wxStore.close();
    routerDb.close();
    rmSync(rootDir, { recursive: true, force: true });
  });

  const completeGroupRun = (runId: string, output: string): void => {
    const run = agentBridge.run(runId);
    assert.ok(run, `expected wxarc run ${runId}`);
    emitWxSessionEvent(run.session_id, 'assistant/message', {
      turn: run.turn,
      message: { content: [{ type: 'text', text: output }] },
    });
    emitWxSessionEvent(run.session_id, 'turn/end', {
      turn: run.turn,
      reason: { kind: 'completed' },
    });
    const agent = wxAgents.get(run.session_id);
    if (agent) agent.busy = false;
  };

  let eventIdSeq = 0;
  const insertWechatEvent = (session: string, sender: string, text: string, tsMs: number): void => {
    eventIdSeq += 1;
    wxStore.db
      .prepare('INSERT INTO events (kind, event_id, payload, received_at) VALUES (?, ?, ?, ?)')
      .run(
        'text',
        eventIdSeq,
        JSON.stringify({ session, sender, text, ts: tsMs }),
        new Date(tsMs).toISOString(),
      );
  };

  const setTime = (iso: string): void => {
    t.mock.timers.setTime(Date.parse(iso));
  };

  return {
    hub,
    router,
    routerDb,
    engine,
    auto,
    agentBridge,
    wxStore,
    transport,
    tools,
    committed,
    discarded,
    ownerHistory,
    ownerSnapshots,
    getOwnerPromptCalls: () => ownerPromptCalls,
    getOwnerSilenceSettled: () => ownerSilenceSettled,
    getOwnerToolGuard: () => ownerToolGuard,
    getWxAgentPromptCalls: () => wxAgentPromptCalls,
    emitOwnerSessionEvent,
    setOwnerPromptHandler: (
      fn: (ctx: OwnerPromptHandlerContext) => Promise<OwnerPromptHandlerResult>,
    ) => {
      ownerPromptHandler = fn;
    },
    setPrepare: (fn: (job: Record<string, any>) => Promise<any>) => {
      prepareImpl = fn;
    },
    createCommitHandle,
    completeGroupRun,
    insertWechatEvent,
    setTime,
    detachMemoEngine: () => {
      offMemoEngine?.();
      offMemoEngine = null;
    },
    attachMemoEngine: () => {
      if (!offMemoEngine) {
        offMemoEngine = hub.registerMemoEngine(engine);
      }
    },
  };
}

describe('Cross-package recurring memo closed-loop E2E (Hub + MemoEngine + Router + wxarc)', () => {
  it('a. water reminder 18:05 unanswered preserves next morning & consecutive backoff resets on owner reply', async (t) => {
    const s = createClosedLoopStack(t, {
      initialIso: '2026-12-21T17:05:00+08:00',
      ownerPromptHandler: async () => '记得喝杯温水。',
    });
    const ownerSessionId = await s.router.ownerSession.ensureSession();
    assert.ok(ownerSessionId);

    const add = s.tools.get('watcher_memo_add')!;
    const eveningPlanRes = (await add.execute(
      {
        kind: 'time_nudge',
        title: '晚间喝水提醒',
        basis: '每小时提醒喝水',
        recurrence: {
          kind: 'interval',
          everyMinutes: 60,
          activeStartLocal: '09:00',
          activeEndLocal: '18:30',
        },
      },
      makeExec(ownerSessionId),
    )) as { ok: true; plan: MemoPlanRecord; memo: MemoRecord };
    assert.equal(eveningPlanRes.memo.targetAt, '2026-12-21T10:05:00.000Z');

    s.setTime('2026-12-21T18:05:00+08:00');
    const fire1805 = await s.engine.tick();
    assert.equal(fire1805.results.find((r) => r.memoId === eveningPlanRes.memo.id)?.action, 'fired');
    assert.equal(s.committed.length, 1);
    assert.equal(s.committed[0].session, OWNER_ID);

    const nextMorning = s.engine.store.getActiveOccurrenceForPlan(eveningPlanRes.plan.id);
    assert.ok(nextMorning);
    assert.equal(nextMorning.occurrenceSeq, 2);
    assert.equal(nextMorning.targetAt, '2026-12-22T01:00:00.000Z');
    assert.equal(s.engine.getPlan(eveningPlanRes.plan.id)?.status, 'active');

    s.engine.cancelPlan(eveningPlanRes.plan.id, { reason: 'switch_to_backoff_subcheck' });

    s.setTime('2026-12-22T09:05:00+08:00');
    const backoffRes = (await add.execute(
      {
        kind: 'time_nudge',
        title: '全天喝水提醒',
        basis: '每小时提醒喝水',
        recurrence: {
          kind: 'interval',
          everyMinutes: 60,
          activeStartLocal: '09:00',
          activeEndLocal: '21:30',
          maxUnanswered: 2,
          backoffMaxMinutes: 180,
        },
      },
      makeExec(ownerSessionId),
    )) as { ok: true; plan: MemoPlanRecord; memo: MemoRecord };
    assert.equal(backoffRes.memo.targetAt, '2026-12-22T02:05:00.000Z');

    s.setTime('2026-12-22T10:05:00+08:00');
    await s.engine.tick();
    assert.equal(s.engine.getPlan(backoffRes.plan.id)?.unansweredStreak, 0);
    assert.equal(
      s.engine.store.getActiveOccurrenceForPlan(backoffRes.plan.id)?.targetAt,
      '2026-12-22T03:05:00.000Z',
    );

    s.setTime('2026-12-22T11:05:00+08:00');
    await s.engine.tick();
    assert.equal(s.engine.getPlan(backoffRes.plan.id)?.unansweredStreak, 1);
    assert.equal(
      s.engine.store.getActiveOccurrenceForPlan(backoffRes.plan.id)?.targetAt,
      '2026-12-22T04:05:00.000Z',
    );

    s.setTime('2026-12-22T12:05:00+08:00');
    await s.engine.tick();
    assert.equal(s.engine.getPlan(backoffRes.plan.id)?.unansweredStreak, 2);
    assert.equal(
      s.engine.store.getActiveOccurrenceForPlan(backoffRes.plan.id)?.targetAt,
      '2026-12-22T06:05:00.000Z',
    );

    s.setTime('2026-12-22T14:05:00+08:00');
    await s.engine.tick();
    assert.equal(s.engine.getPlan(backoffRes.plan.id)?.unansweredStreak, 3);
    assert.equal(
      s.engine.store.getActiveOccurrenceForPlan(backoffRes.plan.id)?.targetAt,
      '2026-12-22T09:05:00.000Z',
    );

    s.setTime('2026-12-22T17:05:00+08:00');
    await s.engine.tick();
    assert.equal(s.engine.getPlan(backoffRes.plan.id)?.unansweredStreak, 4);
    assert.equal(
      s.engine.store.getActiveOccurrenceForPlan(backoffRes.plan.id)?.targetAt,
      '2026-12-23T01:00:00.000Z',
    );

    s.insertWechatEvent(
      OWNER_ID,
      OWNER_ID,
      '刚起床喝了一大杯',
      Date.parse('2026-12-23T08:40:00+08:00'),
    );
    s.setTime('2026-12-23T09:00:00+08:00');
    await s.engine.tick();
    assert.equal(s.engine.getPlan(backoffRes.plan.id)?.unansweredStreak, 0);
    assert.equal(
      s.engine.store.getActiveOccurrenceForPlan(backoffRes.plan.id)?.targetAt,
      '2026-12-23T02:00:00.000Z',
    );
  });

  it('b. 13:52 watcher_memo_record_done reanchors water plan without double-firing at 14:00 and resets streak', async (t) => {
    const s = createClosedLoopStack(t, {
      initialIso: '2026-12-21T13:00:00+08:00',
      ownerPromptHandler: async () => '该喝水了。',
    });
    const ownerSessionId = await s.router.ownerSession.ensureSession();
    assert.ok(ownerSessionId);

    const add = s.tools.get('watcher_memo_add')!;
    const recordDone = s.tools.get('watcher_memo_record_done')!;

    const water = (await add.execute(
      {
        kind: 'time_nudge',
        title: '喝水',
        basis: '每小时喝水',
        recurrence: {
          kind: 'interval',
          everyMinutes: 60,
          activeStartLocal: '09:00',
          activeEndLocal: '21:30',
        },
      },
      makeExec(ownerSessionId),
    )) as { ok: true; plan: MemoPlanRecord; memo: MemoRecord };
    assert.equal(water.memo.targetAt, '2026-12-21T06:00:00.000Z');

    s.hub.db.db
      .prepare('UPDATE memo_plans SET unanswered_streak = 2 WHERE id = ?')
      .run(water.plan.id);
    assert.equal(s.engine.getPlan(water.plan.id)?.unansweredStreak, 2);

    s.setTime('2026-12-21T13:52:00+08:00');
    const doneRes = (await recordDone.execute(
      { memoId: water.memo.id, note: '刚喝完一杯水' },
      makeExec(ownerSessionId),
    )) as { ok: true; plan: MemoPlanRecord; memo: MemoRecord };

    assert.equal(doneRes.ok, true);
    assert.equal(doneRes.plan.unansweredStreak, 0);
    assert.equal(doneRes.memo.targetAt, '2026-12-21T06:52:00.000Z');
    assert.equal(s.engine.store.getMemo(doneRes.memo.id)?.status, 'active');
    assert.equal(s.engine.store.listMemos({ planId: water.plan.id, status: 'active' }).length, 1);

    s.setTime('2026-12-21T14:00:00+08:00');
    const atOldTime = await s.engine.tick();
    assert.equal(atOldTime.polled, 0);
    assert.equal(s.committed.length, 0);

    s.setTime('2026-12-21T14:52:00+08:00');
    const atReanchored = await s.engine.tick();
    assert.equal(atReanchored.results.find((r) => r.memoId === doneRes.memo.id)?.action, 'fired');
    assert.equal(s.committed.length, 1);
  });

  it('c. high-sodium temporary override 45m auto-reverts to 60m next morning after expiresAt', async (t) => {
    const s = createClosedLoopStack(t, {
      initialIso: '2026-12-21T14:00:00+08:00',
      ownerPromptHandler: async () => '记得补充水分。',
    });
    const ownerSessionId = await s.router.ownerSession.ensureSession();
    assert.ok(ownerSessionId);

    const add = s.tools.get('watcher_memo_add')!;
    const planUpdate = s.tools.get('watcher_memo_plan_update')!;

    const water = (await add.execute(
      {
        kind: 'time_nudge',
        title: '日常喝水',
        basis: '每 60 分钟提醒喝水',
        recurrence: {
          kind: 'interval',
          everyMinutes: 60,
          activeStartLocal: '09:00',
          activeEndLocal: '21:30',
        },
      },
      makeExec(ownerSessionId),
    )) as { ok: true; plan: MemoPlanRecord; memo: MemoRecord };

    const overridden = (await planUpdate.execute(
      {
        planId: water.plan.id,
        action: 'temporary_override',
        everyMinutes: 45,
        expiresAt: '2026-12-21T23:59:59+08:00',
        reason: '中午吃太咸',
      },
      makeExec(ownerSessionId),
    )) as { ok: true; plan: MemoPlanRecord; memo: MemoRecord };

    assert.equal(overridden.plan.override?.everyMinutes, 45);
    assert.equal(overridden.memo.targetAt, '2026-12-21T06:45:00.000Z');

    s.setTime('2026-12-21T14:45:00+08:00');
    await s.engine.tick();
    assert.equal(
      s.engine.store.getActiveOccurrenceForPlan(water.plan.id)?.targetAt,
      '2026-12-21T07:30:00.000Z',
    );

    s.setTime('2026-12-21T20:50:00+08:00');
    const lateAnchor = (await planUpdate.execute(
      { planId: water.plan.id, action: 'reanchor' },
      makeExec(ownerSessionId),
    )) as { ok: true; plan: MemoPlanRecord; memo: MemoRecord };
    assert.equal(lateAnchor.memo.targetAt, '2026-12-22T01:00:00.000Z');

    s.insertWechatEvent(
      OWNER_ID,
      OWNER_ID,
      '早安',
      Date.parse('2026-12-22T08:45:00+08:00'),
    );
    s.setTime('2026-12-22T09:00:00+08:00');
    const morningFire = await s.engine.tick();
    assert.equal(morningFire.results.find((r) => r.memoId === lateAnchor.memo.id)?.action, 'fired');

    const revertedPlan = s.engine.getPlan(water.plan.id);
    assert.equal(revertedPlan?.override, null);
    assert.equal(
      s.engine.store.getActiveOccurrenceForPlan(water.plan.id)?.targetAt,
      '2026-12-22T02:00:00.000Z',
    );
  });

  it('d. family group 八段锦 async ignore schedules next day without consuming proactive_budget', async (t) => {
    const s = createClosedLoopStack(t, {
      initialIso: '2026-12-21T17:00:00+08:00',
    });
    const groupChat = 'family@chatroom';
    const roomKey = `wechat:${groupChat}`;

    const planRes = s.engine.createPlan({
      roomKey,
      targetChatId: groupChat,
      intent: 'ambient',
      title: '八段锦',
      basis: '每天 17:30 提醒家人群做八段锦',
      scheduleKind: 'daily',
      timeMode: 'exact',
      timezone: 'Asia/Shanghai',
      rule: { targetLocal: '17:30', skipIfDone: true },
    });
    assert.equal(planRes.occurrence?.targetAt, '2026-12-21T09:30:00.000Z');

    s.setTime('2026-12-21T17:30:00+08:00');
    const tickRes = await s.engine.tick();
    assert.equal(tickRes.results.find((r) => r.memoId === planRes.occurrence!.id)?.action, 'queued');

    const queuedMemo = s.engine.store.getMemo(planRes.occurrence!.id)!;
    assert.equal(queuedMemo.status, 'active');
    assert.equal(queuedMemo.deliveryStatus, 'queued');
    assert.ok(typeof queuedMemo.wechatJobId === 'number');
    assert.equal(s.engine.store.listProactiveBudget(roomKey).length, 0);

    await s.auto.processNative();
    const job = s.auto.job(queuedMemo.wechatJobId!);
    assert.equal(job.status, 'agent_running');

    s.completeGroupRun(
      job.event.dshRunId,
      JSON.stringify({ action: 'ignore', text: '', reason: '群里刚才已经练完八段锦了' }),
    );
    await s.auto.processNative();

    assert.equal(s.auto.job(queuedMemo.wechatJobId!).status, 'ignored');
    assert.equal(s.committed.length, 0);

    const settledToday = s.engine.store.getMemo(planRes.occurrence!.id);
    assert.equal(settledToday?.status, 'completed');
    assert.equal(settledToday?.deliveryStatus, 'ignored');
    assert.equal(s.engine.store.listProactiveBudget(roomKey).length, 0);

    const tomorrow = s.engine.store.getActiveOccurrenceForPlan(planRes.plan.id);
    assert.ok(tomorrow);
    assert.equal(tomorrow.occurrenceSeq, 2);
    assert.equal(tomorrow.targetAt, '2026-12-22T09:30:00.000Z');
  });

  it('e. same-day watcher_memo_record_done skips daily reminder without waking LLM', async (t) => {
    const s = createClosedLoopStack(t, {
      initialIso: '2026-12-21T08:00:00+08:00',
    });
    const ownerSessionId = await s.router.ownerSession.ensureSession();
    assert.ok(ownerSessionId);
    const groupChat = 'family@chatroom';
    const roomKey = `wechat:${groupChat}`;
    const recordDone = s.tools.get('watcher_memo_record_done')!;

    const weightPlan = s.engine.createPlan({
      roomKey: `wechat:${OWNER_ID}`,
      targetChatId: OWNER_ID,
      title: '称体重',
      basis: '每天 20:00 提醒记录体重',
      scheduleKind: 'daily',
      timeMode: 'exact',
      timezone: 'Asia/Shanghai',
      rule: { targetLocal: '20:00', skipIfDone: true },
    });

    s.setTime('2026-12-21T08:30:00+08:00');
    const stamped = (await recordDone.execute(
      { planId: weightPlan.plan.id, note: '早上已经称过体重' },
      makeExec(ownerSessionId),
    )) as { ok: true; memo: MemoRecord };
    assert.equal(stamped.ok, true);
    assert.equal(stamped.memo.targetAt, '2026-12-22T12:00:00.000Z');

    s.setTime('2026-12-21T20:00:00+08:00');
    const eveningTick = await s.engine.tick();
    assert.equal(eveningTick.polled, 0);
    assert.equal(s.getOwnerPromptCalls(), 0);

    s.setTime('2026-12-21T09:00:00+08:00');
    const bdjPlan = s.engine.createPlan({
      roomKey,
      targetChatId: groupChat,
      title: '八段锦',
      basis: '每天 17:30 提醒八段锦',
      scheduleKind: 'daily',
      timeMode: 'exact',
      timezone: 'Asia/Shanghai',
      rule: { targetLocal: '17:30', skipIfDone: true },
    });
    s.engine.store.recordFact({
      planId: bdjPlan.plan.id,
      roomKey,
      factDate: '2026-12-21',
      factKind: 'done',
      note: '上午提前练完',
      now: new Date(),
    });

    s.setTime('2026-12-21T17:30:00+08:00');
    const bdjTick = await s.engine.tick();
    const bdjResult = bdjTick.results.find((r) => r.memoId === bdjPlan.occurrence!.id);
    assert.equal(bdjResult?.action, 'completed');
    assert.equal(bdjResult?.reason, 'fact_done');
    assert.equal(s.auto.jobs().length, 0);
    assert.equal(s.getWxAgentPromptCalls(), 0);
    assert.equal(s.engine.store.getMemo(bdjPlan.occurrence!.id)?.deliveryStatus, 'skipped');
    assert.equal(
      s.engine.store.getActiveOccurrenceForPlan(bdjPlan.plan.id)?.targetAt,
      '2026-12-22T09:30:00.000Z',
    );
  });

  it('f. 16:00 exact hospital reminder fires cleanly on delayed 16:00:03.985 tick', async (t) => {
    const s = createClosedLoopStack(t, {
      initialIso: '2026-12-21T15:00:00+08:00',
      ownerPromptHandler: async () => '16:00 到了，准备去医院复查，记得带医保卡。',
    });
    const ownerSessionId = await s.router.ownerSession.ensureSession();
    assert.ok(ownerSessionId);

    const add = s.tools.get('watcher_memo_add')!;
    const created = (await add.execute(
      {
        kind: 'time_nudge',
        timeMode: 'exact',
        targetAt: '2026-12-21T16:00:00+08:00',
        graceMinutes: 15,
        title: '医院复查',
        basis: '下午四点去医院复查',
      },
      makeExec(ownerSessionId),
    )) as { ok: true; memo: MemoRecord };
    assert.equal(created.memo.timeMode, 'exact');
    assert.equal(created.memo.targetAt, '2026-12-21T08:00:00.000Z');
    assert.equal(created.memo.expiresAt, '2026-12-21T08:15:00.000Z');

    s.setTime('2026-12-21T16:00:03.985+08:00');
    const tickRes = await s.engine.tick();
    assert.equal(tickRes.results.find((r) => r.memoId === created.memo.id)?.action, 'fired');
    assert.equal(s.engine.store.getMemo(created.memo.id)?.status, 'fired');
    assert.equal(s.committed.length, 1);
    assert.match(s.committed[0].text, /医院复查/);
  });

  it('g. 16:30 Codex one-shot ignore stays completed and does not create a next occurrence', async (t) => {
    const s = createClosedLoopStack(t, {
      initialIso: '2026-12-21T16:00:00+08:00',
      ownerPromptHandler: async () => 'ignore',
    });
    const groupChat = 'codex@chatroom';

    const groupCodex = s.engine.createMemo({
      kind: 'time_nudge',
      timeMode: 'exact',
      roomKey: `wechat:${groupChat}`,
      targetChatId: groupChat,
      title: 'Codex 回归检查',
      basis: '16:30 提醒群里确认 Codex 任务结果',
      targetAt: '2026-12-21T16:30:00+08:00',
    });

    const ownerCodex = s.engine.createMemo({
      kind: 'time_nudge',
      timeMode: 'exact',
      roomKey: `wechat:${OWNER_ID}`,
      targetChatId: OWNER_ID,
      title: 'Codex 单次核对',
      basis: '16:30 核对 Codex 任务',
      targetAt: '2026-12-21T16:30:00+08:00',
    });

    s.setTime('2026-12-21T16:30:00+08:00');
    const tickRes = await s.engine.tick();

    assert.equal(tickRes.results.find((r) => r.memoId === ownerCodex.id)?.action, 'completed');
    assert.equal(s.engine.store.getMemo(ownerCodex.id)?.status, 'completed');
    assert.equal(s.engine.store.getMemo(ownerCodex.id)?.deliveryStatus, 'ignored');
    assert.equal(s.getOwnerSilenceSettled(), 1);
    assert.equal(s.engine.store.listMemos({ roomKey: `wechat:${OWNER_ID}`, status: 'active' }).length, 0);

    const groupQueued = s.engine.store.getMemo(groupCodex.id)!;
    assert.equal(groupQueued.deliveryStatus, 'queued');
    await s.auto.processNative();
    const job = s.auto.job(groupQueued.wechatJobId!);
    s.completeGroupRun(
      job.event.dshRunId,
      JSON.stringify({ action: 'ignore', text: '', reason: 'Codex 任务刚汇报完了' }),
    );
    await s.auto.processNative();

    assert.equal(s.engine.store.getMemo(groupCodex.id)?.status, 'completed');
    assert.equal(s.engine.store.getMemo(groupCodex.id)?.deliveryStatus, 'ignored');
    assert.equal(s.engine.store.listMemos({ roomKey: `wechat:${groupChat}`, status: 'active' }).length, 0);
    assert.equal(s.committed.length, 0);
  });

  it('h. multi-turn closed loop preserves canonical owner session visibility and serializes concurrent inbound question', async (t) => {
    const firstMemoEntered = Promise.withResolvers<void>();
    const releaseFirstMemo = Promise.withResolvers<void>();
    const seenSessions = new Set<string>();
    let holdCollisionTurn = false;

    const s = createClosedLoopStack(t, {
      initialIso: '2026-12-21T15:50:00+08:00',
      ownerPromptHandler: async ({ sessionId, text, history, toolGuard }) => {
        seenSessions.add(sessionId);
        const verdict = await toolGuard?.(
          { agent: { id: sessionId }, name: 'read', callId: 'probe-1' },
          async () => ({ kind: 'allow' }),
        );
        if (text === '哪份？') {
          assert.equal(verdict?.kind, 'allow');
          const sawReminder = history.some((line) => line.includes('蓝色病历本'));
          assert.equal(sawReminder, true);
          return '就是刚才提醒的蓝色病历本。';
        }
        if (text === '顺便看下明天天气') {
          assert.equal(verdict?.kind, 'allow');
          return '明天晴转多云，记得带外套。';
        }
        assert.equal(verdict?.kind, 'deny');
        if (holdCollisionTurn) {
          firstMemoEntered.resolve();
          await releaseFirstMemo.promise;
          return '晚间用药提醒：记得吃维生素 D。';
        }
        return '下午四点去医院复查，记得带蓝色病历本。';
      },
    });

    const reminder = s.engine.createMemo({
      kind: 'time_nudge',
      timeMode: 'exact',
      roomKey: `wechat:${OWNER_ID}`,
      targetChatId: OWNER_ID,
      title: '带蓝色病历本',
      basis: '下午四点医院复查带蓝色病历本',
      targetAt: '2026-12-21T16:00:00+08:00',
    });

    s.setTime('2026-12-21T16:00:00+08:00');
    assert.equal((await s.engine.tick()).results[0]?.action, 'fired');
    assert.equal(s.committed.at(-1)?.text, '下午四点去医院复查，记得带蓝色病历本。');

    const inbound = await s.hub.dispatchAdminWechatMessage({
      session: OWNER_ID,
      senderId: OWNER_ID,
      text: '哪份？',
      seq: 10,
    });
    assert.equal(inbound.handled, true);
    await s.router.ownerSession.flushPendingMessages();
    assert.equal(s.committed.at(-1)?.text, '就是刚才提醒的蓝色病历本。');

    holdCollisionTurn = true;
    const collidingMemo = s.engine.createMemo({
      kind: 'time_nudge',
      timeMode: 'exact',
      roomKey: `wechat:${OWNER_ID}`,
      targetChatId: OWNER_ID,
      title: '吃维生素 D',
      basis: '提醒吃维生素 D',
      targetAt: '2026-12-21T18:00:00+08:00',
    });
    s.setTime('2026-12-21T18:00:00+08:00');
    const memoTickPromise = s.engine.tick();
    await firstMemoEntered.promise;

    const concurrentInbound = await s.hub.dispatchAdminWechatMessage({
      session: OWNER_ID,
      senderId: OWNER_ID,
      text: '顺便看下明天天气',
      seq: 11,
    });
    assert.equal(concurrentInbound.handled, true);
    releaseFirstMemo.resolve();

    const tickDone = await memoTickPromise;
    assert.equal(tickDone.results.find((r) => r.memoId === collidingMemo.id)?.action, 'fired');
    await new Promise((resolve) => setTimeout(resolve, 40));
    await s.router.ownerSession.flushPendingMessages();

    assert.deepEqual(
      s.committed.map((c) => c.text),
      [
        '下午四点去医院复查，记得带蓝色病历本。',
        '就是刚才提醒的蓝色病历本。',
        '晚间用药提醒：记得吃维生素 D。',
        '明天晴转多云，记得带外套。',
      ],
    );
    assert.deepEqual([...seenSessions], [s.router.ownerSession.getSessionId()]);
  });

  it('i. late-arriving web service unblocks long_watch after backoff and delivers official announcement ping', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-21T10:00:00+08:00') });
    const hub = applyHub({}, { inMemory: true, tickIntervalMs: 0 });
    const sentPings: Array<{ chatId: string; text: string }> = [];
    hub.registerWechatTransport({
      send: async (input) => {
        const text = Array.isArray(input.text) ? input.text.join('\n') : input.text;
        sentPings.push({ chatId: input.chatId, text });
        return { status: 'sent', deliveryId: 'ping-1' };
      },
      triggerMemoNudge: async () => ({ status: 'queued' }),
      recentMessages: async () => [],
      getAtmosphere: async (params) => ({
        chatId: typeof params === 'string' ? params : params.chatId,
        healthy: true,
        paused: false,
        messageCount: 0,
        lastMessageAt: null,
        lastHumanMessageAt: null,
        secondsSinceLastMessage: 3600,
        ownSpokeSince: false,
        quiet: true,
        recentMessages: [],
      }),
      status: async () => ({ ok: true, mode: 'cordis', healthy: true, controllerId: OWNER_ID }),
    });

    type WebInjectCallback = (subCtx: {
      get?: (name: string) => unknown;
      effect?: (cb: () => (() => void) | void) => void;
    }) => void;
    let webInjectCallback: WebInjectCallback | null = null;
    const cleanups: Array<() => void> = [];
    let currentWeb: WebSearchClient | undefined;

    const applied = applyMemo(
      {
        hub,
        logger: createSilentLogger(),
        get: (key) => (key === 'web' ? currentWeb : undefined),
        inject: (deps, cb) => {
          if (deps.includes('web')) {
            webInjectCallback = cb as typeof webInjectCallback;
          }
        },
        effect: (cb) => {
          const off = cb();
          if (typeof off === 'function') cleanups.push(off);
        },
      },
      { tickIntervalMs: 60_000, defaultNotifyWechatChatId: OWNER_ID },
    );

    t.after(() => {
      for (const off of cleanups) off();
      applied.engine.stop();
    });

    const watch = applied.engine.createMemo({
      kind: 'long_watch',
      roomKey: 'github:org/product#42',
      title: 'SDK v2 正式发布',
      basis: '盯着官方发布 SDK v2 正式版',
      keywords: ['SDK', 'v2'],
      acceptCriteria: 'official release SDK v2',
      officialDomains: ['docs.example.org'],
      notifyWechatChatId: OWNER_ID,
      knownFactsUpdatedAt: '2026-12-20T00:00:00.000Z',
    });

    const firstAttempt = await applied.engine.checkNow(watch.id);
    assert.equal(firstAttempt.action, 'skipped');
    assert.equal(firstAttempt.reason, 'web_search_unavailable');
    assert.equal(applied.engine.asWatchSource().health?.().ok, false);
    assert.equal(applied.engine.store.getMemo(watch.id)?.nextCheckAt, '2026-12-21T02:30:00.000Z');
    assert.equal(sentPings.length, 0);

    const invokeWebInject = webInjectCallback as WebInjectCallback | null;
    assert.ok(invokeWebInject);
    const officialResults: WebSearchResultItem[] = [
      {
        url: 'https://docs.example.org/releases/sdk-v2',
        title: 'SDK v2 Official Release Announcement',
        snippet: 'Official release: SDK v2 is now generally available.',
        publishedAt: '2026-12-21T02:20:00.000Z',
      },
    ];
    currentWeb = {
      search: async () => ({ results: officialResults }),
    };
    invokeWebInject({
      get: (key: string) => (key === 'web' ? currentWeb : undefined),
      effect: () => undefined,
    });

    t.mock.timers.setTime(Date.parse('2026-12-21T10:30:00+08:00'));
    const secondAttempt = await applied.engine.tick();
    const hit = secondAttempt.results.find((r) => r.memoId === watch.id);
    assert.equal(hit?.action, 'completed');
    assert.equal(hit?.wechatPingSent, true);
    assert.equal(applied.engine.store.getMemo(watch.id)?.status, 'completed');
    assert.equal(sentPings.length, 1);
    assert.ok(sentPings[0].text.includes('docs.example.org/releases/sdk-v2'));
  });

  it('j. pre-send eligibility aborts cancelled in-flight series before click and blocks expired memo in 12h owner recovery queue', async (t) => {
    const s = createClosedLoopStack(t, {
      initialIso: '2026-12-21T17:50:00+08:00',
    });
    const ownerSessionId = await s.router.ownerSession.ensureSession();
    assert.ok(ownerSessionId);
    const groupChat = 'family@chatroom';
    const cancelTool = s.tools.get('watcher_memo_cancel')!;

    const series = s.engine.createPlan({
      roomKey: `wechat:${groupChat}`,
      targetChatId: groupChat,
      title: '群八段锦',
      basis: '每天 18:00 提醒做八段锦',
      scheduleKind: 'daily',
      timeMode: 'exact',
      timezone: 'Asia/Shanghai',
      rule: { targetLocal: '18:00' },
    });

    s.setTime('2026-12-21T18:00:00+08:00');
    await s.engine.tick();
    const occ = s.engine.store.getMemo(series.occurrence!.id)!;
    assert.equal(occ.deliveryStatus, 'queued');
    assert.ok(typeof occ.wechatJobId === 'number');

    await s.auto.processNative();
    const runningJob = s.auto.job(occ.wechatJobId!);
    assert.equal(runningJob.status, 'agent_running');

    s.setPrepare(async (job) => {
      const cancelled = (await cancelTool.execute(
        { memoId: occ.id, scope: 'series', reason: '主人取消整个系列' },
        makeExec(ownerSessionId),
      )) as { ok: true; plan: MemoPlanRecord };
      assert.equal(cancelled.ok, true);
      assert.equal(cancelled.plan.status, 'cancelled');
      return s.createCommitHandle(groupChat, String(job.decision?.text ?? ''));
    });

    s.completeGroupRun(
      runningJob.event.dshRunId,
      JSON.stringify({ action: 'reply', text: '18点啦，一起来做八段锦吧', reason: '提醒' }),
    );
    await s.auto.processNative();

    assert.equal(s.auto.job(occ.wechatJobId!).status, 'cancelled');
    assert.equal(s.committed.length, 0);
    assert.deepEqual(s.discarded, ['18点啦，一起来做八段锦吧']);
    assert.equal(s.engine.getPlan(series.plan.id)?.status, 'cancelled');
    assert.equal(s.engine.store.getMemo(occ.id)?.status, 'torn');

    s.setPrepare(async (job) =>
      s.createCommitHandle(
        String(job.session ?? job.event?.session ?? OWNER_ID),
        String(job.decision?.text ?? job.text ?? ''),
      ),
    );

    const expiredOwnerMemo = s.engine.createMemo({
      kind: 'time_nudge',
      timeMode: 'exact',
      roomKey: `wechat:${OWNER_ID}`,
      targetChatId: OWNER_ID,
      title: '18:10 取快递',
      basis: '18:10 下楼取快递',
      targetAt: '2026-12-21T18:10:00+08:00',
      graceMinutes: 15,
    });

    const createdMs = Date.parse('2026-12-21T18:10:00+08:00');
    const insertFailedRecoveryRow = (id: string, key: string, text: string, ts: number): void => {
      s.wxStore.db
        .prepare(
          `INSERT INTO proactive_deliveries (
             id, idempotency_key, session, parts_json, mode, status, detail, reason,
             clicked_at, created_at, updated_at
           ) VALUES (?, ?, ?, ?, 'send', 'failed', 'Pre-send prepare failed: 找不到微信聊天入口', 'owner_session_reply', NULL, ?, ?)`,
        )
        .run(id, key, OWNER_ID, JSON.stringify([text]), ts, ts);
    };

    insertFailedRecoveryRow(
      'rec_expired_memo',
      `memo-nudge:${expiredOwnerMemo.id}`,
      '过期提醒：18:10 下楼取快递',
      createdMs,
    );
    insertFailedRecoveryRow(
      'rec_normal_reply',
      'router-owner-reply:normal-42',
      '刚才你要的日志分析发你了',
      createdMs + 1000,
    );

    s.setTime('2026-12-21T19:00:00+08:00');
    const recovered = await s.auto.recoverOwnerProactiveDeliveries();
    assert.equal(recovered, 1);
    assert.deepEqual(
      s.committed.map((c) => c.text),
      ['刚才你要的日志分析发你了'],
    );

    const readDelivery = (id: string) => ({
      ...(s.wxStore.db
        .prepare('SELECT status, detail FROM proactive_deliveries WHERE id = ?')
        .get(id) as { status: string; detail: string }),
    });
    assert.deepEqual(readDelivery('rec_expired_memo'), {
      status: 'failed',
      detail: 'memo_expired_or_ineligible',
    });
    assert.equal(readDelivery('rec_normal_reply').status, 'sent');
  });

  it('k. draft-mode staged_draft waits for sendDraft before advancing plan and sync memo_expired never deadlocks inRoom', async (t) => {
    const s = createClosedLoopStack(t, {
      initialIso: '2026-12-21T11:00:00+08:00',
    });
    s.auto.save(
      {
        ...s.auto.settings().policy,
        mode: 'draft',
      },
      s.auto.settings().revision,
    );
    const groupChat = 'draft-room@chatroom';
    const roomKey = `wechat:${groupChat}`;
    const planRes = s.engine.createPlan({
      roomKey,
      targetChatId: groupChat,
      intent: 'ambient',
      title: '草稿确认提醒',
      basis: '每天 11:30 群里提醒',
      scheduleKind: 'daily',
      timeMode: 'exact',
      timezone: 'Asia/Shanghai',
      rule: { targetLocal: '11:30' },
    });

    s.setTime('2026-12-21T11:30:00+08:00');
    await s.engine.tick();
    const occ1 = s.engine.store.getMemo(planRes.occurrence!.id)!;
    assert.ok(typeof occ1.wechatJobId === 'number');

    await s.auto.processNative();
    s.completeGroupRun(
      s.auto.job(occ1.wechatJobId!).event.dshRunId,
      JSON.stringify({ action: 'reply', text: '11:30 到啦，记得核对清单', reason: '提醒' }),
    );
    await s.auto.processNative();

    assert.equal(s.auto.job(occ1.wechatJobId!).status, 'draft');
    const whileDraft = s.engine.store.getMemo(occ1.id)!;
    assert.equal(whileDraft.status, 'active');
    assert.equal(whileDraft.deliveryStatus, 'awaiting_confirmation');
    assert.equal(whileDraft.reasonCode, 'staged_draft');
    assert.equal(whileDraft.nextCheckAt, null);
    assert.equal(s.engine.store.listProactiveBudget(roomKey).length, 0);

    await s.auto.sendDraft(occ1.wechatJobId!);
    assert.equal(s.auto.job(occ1.wechatJobId!).status, 'sent');
    assert.equal(s.engine.store.getMemo(occ1.id)?.status, 'fired');
    assert.equal(s.engine.store.getMemo(occ1.id)?.deliveryStatus, 'sent');
    assert.equal(s.engine.store.listProactiveBudget(roomKey).length, 1);
    assert.equal(s.engine.store.getActiveOccurrenceForPlan(planRes.plan.id)?.occurrenceSeq, 2);

    const raceMemo = s.engine.createMemo({
      kind: 'time_nudge',
      timeMode: 'exact',
      roomKey: `wechat:${OWNER_ID}`,
      targetChatId: OWNER_ID,
      title: '临界过期同步测试',
      basis: '验证同步 memo_expired 不死锁',
      targetAt: '2026-12-21T12:00:00+08:00',
      graceMinutes: 15,
    });
    s.setOwnerPromptHandler(async () => {
      s.setTime('2026-12-21T12:20:00+08:00');
      return '超过截止时间才生成的提醒';
    });
    s.setTime('2026-12-21T12:00:00+08:00');
    const expiredRace = await s.engine.checkNow(raceMemo.id);
    assert.equal(expiredRace.action, 'skipped');
    assert.equal(expiredRace.reason, 'memo_expired');
    assert.equal(s.engine.store.getMemo(raceMemo.id)?.status, 'expired');
    assert.equal(s.committed.some((c) => c.text.includes('超过截止时间')), false);
  });

  it('l. P0-01: watcher_memo_record_done supersedes queued rev 1 into rev 2 and stale job receipt never breaks chain', async (t) => {
    const s = createClosedLoopStack(t, {
      initialIso: '2026-12-21T17:20:00+08:00',
    });
    const ownerSessionId = await s.router.ownerSession.ensureSession();
    assert.ok(ownerSessionId);
    const groupChat = 'family-p001@chatroom';
    const recordDone = s.tools.get('watcher_memo_record_done')!;

    const planRes = s.engine.createPlan({
      roomKey: `wechat:${groupChat}`,
      targetChatId: groupChat,
      title: '群八段锦',
      basis: '每天 17:30 提醒家人群做八段锦',
      scheduleKind: 'daily',
      timeMode: 'exact',
      timezone: 'Asia/Shanghai',
      rule: { targetLocal: '17:30', skipIfDone: true },
    });
    const occ1 = planRes.occurrence!;
    assert.equal(occ1.occurrenceSeq, 1);
    assert.equal(occ1.planRevision, 1);

    s.setTime('2026-12-21T17:30:00+08:00');
    await s.engine.tick();
    const queued1 = s.engine.store.getMemo(occ1.id)!;
    assert.equal(queued1.deliveryStatus, 'queued');
    assert.ok(typeof queued1.wechatJobId === 'number');

    await s.auto.processNative();
    const runningJob = s.auto.job(queued1.wechatJobId!);
    assert.equal(runningJob.status, 'agent_running');

    const doneRes = (await recordDone.execute(
      { planId: planRes.plan.id, note: '刚刚已经练完八段锦了' },
      makeExec(ownerSessionId),
    )) as { ok: true; plan: MemoPlanRecord; memo: MemoRecord };
    assert.equal(doneRes.ok, true);
    assert.equal(doneRes.plan.revision, 2);
    assert.equal(doneRes.memo.occurrenceSeq, 2);
    assert.equal(doneRes.memo.planRevision, 2);
    assert.equal(doneRes.memo.targetAt, '2026-12-22T09:30:00.000Z');

    const superseded = s.engine.store.getMemo(occ1.id)!;
    assert.equal(superseded.status, 'torn');
    assert.equal(superseded.reasonCode, 'superseded_by_update');
    assert.equal(superseded.deliveryStatus, 'cancelled');

    s.completeGroupRun(
      runningJob.event.dshRunId,
      JSON.stringify({ action: 'reply', text: '17:30 啦，大家一起来练八段锦', reason: '提醒' }),
    );
    await s.auto.processNative();

    assert.equal(s.committed.length, 0);
    assert.equal(s.auto.job(queued1.wechatJobId!).status, 'cancelled');

    await s.hub.reportMemoDeliveryOutcome({
      memoId: occ1.id,
      planId: planRes.plan.id,
      occurrenceSeq: 1,
      planRevision: 1,
      jobId: queued1.wechatJobId!,
      outcome: 'skipped',
      reasonCode: 'plan_revision_mismatch',
      detail: 'stale_rev1_receipt',
    });
    await s.hub.reportMemoDeliveryOutcome({
      memoId: doneRes.memo.id,
      planId: planRes.plan.id,
      occurrenceSeq: 2,
      planRevision: 1,
      jobId: queued1.wechatJobId!,
      outcome: 'skipped',
      reasonCode: 'plan_revision_mismatch',
      detail: 'mismatched_rev_receipt',
    });

    const activeAfter = s.engine.store.getActiveOccurrenceForPlan(planRes.plan.id);
    assert.ok(activeAfter);
    assert.equal(activeAfter.id, doneRes.memo.id);
    assert.equal(activeAfter.status, 'active');
    assert.equal(activeAfter.occurrenceSeq, 2);
    assert.equal(activeAfter.planRevision, 2);
    assert.equal(s.engine.getPlan(planRes.plan.id)?.status, 'active');

    s.setTime('2026-12-22T17:30:00+08:00');
    const nextDayTick = await s.engine.tick();
    assert.equal(nextDayTick.results.find((r) => r.memoId === doneRes.memo.id)?.action, 'queued');
  });

  it('m. P0-02: reused creation idempotencyKey sends independently after memo A and recurring add dedupes to 1 plan', async (t) => {
    const s = createClosedLoopStack(t, {
      initialIso: '2026-12-21T09:50:00+08:00',
      ownerPromptHandler: async ({ text }) =>
        text.includes('第二轮') ? '已提醒：第二轮核对。' : '已提醒：第一轮核对。',
    });
    const ownerSessionId = await s.router.ownerSession.ensureSession();
    assert.ok(ownerSessionId);
    const add = s.tools.get('watcher_memo_add')!;

    const memoA = (await add.execute(
      {
        kind: 'time_nudge',
        timeMode: 'exact',
        targetAt: '2026-12-21T10:00:00+08:00',
        title: '第一轮核对',
        basis: '第一轮发布前核对',
        idempotencyKey: 'release-check-reuse',
      },
      makeExec(ownerSessionId),
    )) as { ok: true; memo: MemoRecord };

    s.setTime('2026-12-21T10:00:00+08:00');
    assert.equal((await s.engine.tick()).results.find((r) => r.memoId === memoA.memo.id)?.action, 'fired');
    assert.equal(s.committed.length, 1);
    assert.match(s.committed[0].text, /第一轮核对/);

    const memoB = (await add.execute(
      {
        kind: 'time_nudge',
        timeMode: 'exact',
        targetAt: '2026-12-21T11:00:00+08:00',
        title: '第二轮核对',
        basis: '第二轮发布前核对',
        idempotencyKey: 'release-check-reuse',
      },
      makeExec(ownerSessionId),
    )) as { ok: true; memo: MemoRecord };
    assert.notEqual(memoB.memo.id, memoA.memo.id);

    s.setTime('2026-12-21T11:00:00+08:00');
    assert.equal((await s.engine.tick()).results.find((r) => r.memoId === memoB.memo.id)?.action, 'fired');
    assert.equal(s.committed.length, 2);
    assert.match(s.committed[1].text, /第二轮核对/);

    const groupChat = 'ops-p002@chatroom';
    const groupA = s.engine.createMemo({
      kind: 'time_nudge',
      timeMode: 'exact',
      roomKey: `wechat:${groupChat}`,
      targetChatId: groupChat,
      title: '群巡检 A',
      basis: '第一轮群巡检',
      targetAt: '2026-12-21T12:00:00+08:00',
      idempotencyKey: 'ops-check-reuse',
    });
    s.setTime('2026-12-21T12:00:00+08:00');
    await s.engine.tick();
    const jobA = s.engine.store.getMemo(groupA.id)!.wechatJobId!;
    await s.auto.processNative();
    s.completeGroupRun(
      s.auto.job(jobA).event.dshRunId,
      JSON.stringify({ action: 'reply', text: '第一轮群巡检开始', reason: '提醒' }),
    );
    await s.auto.processNative();
    assert.equal(s.engine.store.getMemo(groupA.id)?.status, 'fired');
    assert.equal(s.committed.length, 3);

    const groupB = s.engine.createMemo({
      kind: 'time_nudge',
      timeMode: 'exact',
      roomKey: `wechat:${groupChat}`,
      targetChatId: groupChat,
      title: '群巡检 B',
      basis: '第二轮群巡检',
      targetAt: '2026-12-21T13:00:00+08:00',
      idempotencyKey: 'ops-check-reuse',
    });
    assert.notEqual(groupB.id, groupA.id);
    s.setTime('2026-12-21T13:00:00+08:00');
    await s.engine.tick();
    const jobB = s.engine.store.getMemo(groupB.id)!.wechatJobId!;
    assert.notEqual(jobB, jobA);
    await s.auto.processNative();
    s.completeGroupRun(
      s.auto.job(jobB).event.dshRunId,
      JSON.stringify({ action: 'reply', text: '第二轮群巡检开始', reason: '提醒' }),
    );
    await s.auto.processNative();
    assert.equal(s.engine.store.getMemo(groupB.id)?.status, 'fired');
    assert.equal(s.committed.length, 4);

    const dupPlan1 = (await add.execute(
      {
        kind: 'time_nudge',
        title: '晚间拉伸',
        basis: '每天 19:00 拉伸',
        idempotencyKey: 'plan-dedupe-stretch',
        recurrence: { kind: 'daily', targetLocal: '19:00' },
      },
      makeExec(ownerSessionId),
    )) as { ok: true; plan: MemoPlanRecord; memo: MemoRecord };
    const dupPlan2 = (await add.execute(
      {
        kind: 'time_nudge',
        title: '晚间拉伸',
        basis: '每天 19:00 拉伸',
        idempotencyKey: 'plan-dedupe-stretch',
        recurrence: { kind: 'daily', targetLocal: '19:00' },
      },
      makeExec(ownerSessionId),
    )) as { ok: true; plan: MemoPlanRecord; memo: MemoRecord };

    assert.equal(dupPlan1.plan.id, dupPlan2.plan.id);
    assert.equal(dupPlan1.memo.id, dupPlan2.memo.id);
    assert.equal(
      s.engine.listPlans({ roomKey: `wechat:${OWNER_ID}` }).filter((p) => p.title === '晚间拉伸').length,
      1,
    );
  });

  it('n. P0-03: detached memoEligibilityChecker causes wxarc to fail closed without clicking Send', async (t) => {
    const s = createClosedLoopStack(t, {
      initialIso: '2026-12-21T15:50:00+08:00',
    });
    const groupChat = 'team-p003@chatroom';
    const memo = s.engine.createMemo({
      kind: 'time_nudge',
      timeMode: 'exact',
      roomKey: `wechat:${groupChat}`,
      targetChatId: groupChat,
      title: '同步进度',
      basis: '16:00 群里提醒同步进度',
      targetAt: '2026-12-21T16:00:00+08:00',
    });

    s.setTime('2026-12-21T16:00:00+08:00');
    await s.engine.tick();
    const jobId = s.engine.store.getMemo(memo.id)!.wechatJobId!;
    await s.auto.processNative();
    s.completeGroupRun(
      s.auto.job(jobId).event.dshRunId,
      JSON.stringify({ action: 'reply', text: '16:00 到了，同步下进度。', reason: '提醒' }),
    );

    s.auto.memoEligibilityChecker = undefined;
    await s.auto.processNative();

    assert.equal(s.committed.length, 0);
    assert.notEqual(s.auto.job(jobId).status, 'sent');

    const proactiveWhileDetached = await s.auto.sendProactive({
      idempotencyKey: `memo-nudge:${memo.id}`,
      session: OWNER_ID,
      text: '不应该在检查器缺失时发出',
      mode: 'send',
      reason: 'owner_session_reply',
      memoRef: { memoId: memo.id, expiresAt: memo.expiresAt },
    });
    assert.equal(proactiveWhileDetached.status, 'failed');
    assert.equal(s.committed.length, 0);
  });

  it('o. P0-04: Router policy.wechatTarget pointed to a project @chatroom never leaks owner alerts to group', async (t) => {
    const s = createClosedLoopStack(t, {
      initialIso: '2026-12-21T16:00:00+08:00',
    });
    const projectGroup = 'project-alpha@chatroom';
    s.router.updatePolicy({ wechatTarget: projectGroup });

    const sentToVerifiedOwner = await s.hub.emitOwnerAlert({
      source: 'trigger-memo',
      severity: 'warn',
      code: 'delivery_failed',
      title: '提醒异常：核对账单',
      message: '显式提醒未能在有效期内发出',
      dedupeKey: 'p0-04-verified-owner',
    });
    assert.equal(sentToVerifiedOwner, true);
    assert.equal(s.committed.length, 1);
    assert.equal(s.committed[0].session, OWNER_ID);
    assert.equal(s.committed.some((c) => c.session === projectGroup), false);

    s.auto.save(
      {
        ...s.auto.settings().policy,
        controllerId: projectGroup,
      },
      s.auto.settings().revision,
    );
    const leakedWhenInvalidController = await s.hub.emitOwnerAlert({
      source: 'trigger-memo',
      severity: 'warn',
      code: 'delivery_failed',
      title: '提醒异常：不可泄露',
      message: '不应泄露到项目群',
      dedupeKey: 'p0-04-invalid-controller',
    });
    assert.equal(leakedWhenInvalidController, false);
    assert.equal(s.committed.length, 1);
    assert.equal(s.committed.some((c) => c.session === projectGroup), false);
  });

  it('p. P0-05: wxarc persists outcome to memo_outcome_outbox when memoEngine is detached and settles cleanly on rebind with 0 resends', async (t) => {
    const s = createClosedLoopStack(t, {
      initialIso: '2026-12-21T17:20:00+08:00',
    });
    const groupChat = 'family-p005@chatroom';
    const planRes = s.engine.createPlan({
      roomKey: `wechat:${groupChat}`,
      targetChatId: groupChat,
      title: '傍晚八段锦',
      basis: '每天 17:30 提醒群里练八段锦',
      scheduleKind: 'daily',
      timeMode: 'exact',
      timezone: 'Asia/Shanghai',
      rule: { targetLocal: '17:30' },
    });
    const occ1 = planRes.occurrence!;

    s.setTime('2026-12-21T17:30:00+08:00');
    await s.engine.tick();
    const jobId = s.engine.store.getMemo(occ1.id)!.wechatJobId!;
    await s.auto.processNative();
    s.completeGroupRun(
      s.auto.job(jobId).event.dshRunId,
      JSON.stringify({ action: 'reply', text: '17:30 到啦，一起来做八段锦。', reason: '提醒' }),
    );

    s.detachMemoEngine();
    await s.auto.processNative();

    assert.equal(s.committed.length, 1);
    assert.equal(s.committed[0].session, groupChat);
    assert.equal(s.auto.job(jobId).status, 'sent');

    const pendingOutbox = s.wxStore.db
      .prepare('SELECT memo_id, last_error, acked_at FROM memo_outcome_outbox WHERE memo_id = ?')
      .all(occ1.id) as Array<{ memo_id: string; last_error: string | null; acked_at: number | null }>;
    assert.equal(pendingOutbox.length, 1);
    assert.equal(pendingOutbox[0].acked_at, null);
    assert.match(String(pendingOutbox[0].last_error ?? ''), /memo_engine_unavailable/);
    assert.equal(s.engine.store.getMemo(occ1.id)?.status, 'active');

    s.attachMemoEngine();
    assert.equal(await s.auto.flushMemoOutcomeOutbox(), 0);
    const flushed = await s.auto.flushMemoOutcomeOutbox({ force: true });
    assert.equal(flushed, 1);

    const ackedOutbox = s.wxStore.db
      .prepare('SELECT acked_at FROM memo_outcome_outbox WHERE memo_id = ?')
      .get(occ1.id) as { acked_at: number | null };
    assert.ok(ackedOutbox.acked_at !== null);

    const settled1 = s.engine.store.getMemo(occ1.id)!;
    assert.equal(settled1.status, 'fired');
    assert.equal(settled1.deliveryStatus, 'sent');

    const occ2 = s.engine.store.getActiveOccurrenceForPlan(planRes.plan.id);
    assert.ok(occ2);
    assert.equal(occ2.occurrenceSeq, 2);
    assert.equal(occ2.targetAt, '2026-12-22T09:30:00.000Z');
    assert.equal(s.committed.length, 1);
  });

  it('q. P0-06: structured memoRef blocks expired custom-key memo on 12h recovery while valid recurring plan memo recovers and reports sent', async (t) => {
    const s = createClosedLoopStack(t, {
      initialIso: '2026-12-21T10:00:00+08:00',
      ownerPromptHandler: async () => '11:00 到了，记得喝杯温水。',
    });

    const expiredCustomMemo = s.engine.createMemo({
      kind: 'time_nudge',
      timeMode: 'exact',
      roomKey: `wechat:${OWNER_ID}`,
      targetChatId: OWNER_ID,
      title: '吃维生素',
      basis: '10:05 提醒吃维生素',
      targetAt: '2026-12-21T10:05:00+08:00',
      graceMinutes: 10,
      idempotencyKey: 'custom-vitamin-key',
    });

    s.setPrepare(async () => {
      throw new Error('找不到微信聊天入口');
    });

    s.setTime('2026-12-21T10:05:00+08:00');
    const customFailed = await s.auto.sendProactive({
      idempotencyKey: 'custom-vitamin-delivery-key',
      session: OWNER_ID,
      text: '记得吃维生素。',
      mode: 'send',
      reason: 'owner_session_reply',
      skipPrepareRetry: true,
      memoRef: {
        memoId: expiredCustomMemo.id,
        expiresAt: expiredCustomMemo.expiresAt,
      },
    });
    assert.equal(customFailed.status, 'failed');

    const customRowBefore = s.wxStore.db
      .prepare('SELECT status, memo_ref_json FROM proactive_deliveries WHERE idempotency_key = ?')
      .get('custom-vitamin-delivery-key') as { status: string; memo_ref_json: string | null };
    assert.equal(customRowBefore.status, 'failed');
    assert.ok(customRowBefore.memo_ref_json?.includes(expiredCustomMemo.id));

    s.setPrepare(async (job) =>
      s.createCommitHandle(
        String(job.session ?? job.event?.session ?? OWNER_ID),
        String(job.decision?.text ?? job.text ?? ''),
      ),
    );
    s.setTime('2026-12-21T10:20:00+08:00');
    const blockedCount = await s.auto.recoverOwnerProactiveDeliveries();
    assert.equal(blockedCount, 0);
    assert.equal(s.committed.length, 0);
    const customRowAfter = s.wxStore.db
      .prepare('SELECT status, detail FROM proactive_deliveries WHERE idempotency_key = ?')
      .get('custom-vitamin-delivery-key') as { status: string; detail: string };
    assert.equal(customRowAfter.status, 'failed');
    assert.equal(customRowAfter.detail, 'memo_expired_or_ineligible');

    const dailyPlan = s.engine.createPlan({
      roomKey: `wechat:${OWNER_ID}`,
      targetChatId: OWNER_ID,
      title: '每日喝水',
      basis: '每天 11:00 提醒喝水',
      scheduleKind: 'daily',
      timeMode: 'exact',
      timezone: 'Asia/Shanghai',
      rule: { targetLocal: '11:00', graceMinutes: 30 },
    });
    const occ1 = dailyPlan.occurrence!;

    s.setPrepare(async () => {
      throw new Error('找不到微信聊天入口');
    });
    s.setTime('2026-12-21T11:00:00+08:00');
    const failedTick = await s.engine.tick();
    assert.equal(failedTick.results.find((r) => r.memoId === occ1.id)?.action, 'deferred');
    assert.equal(s.committed.length, 0);

    const planRowBefore = s.wxStore.db
      .prepare('SELECT id, status, memo_ref_json FROM proactive_deliveries WHERE memo_ref_json LIKE ?')
      .get(`%${occ1.id}%`) as { id: string; status: string; memo_ref_json: string } | undefined;
    assert.ok(planRowBefore);
    assert.equal(planRowBefore.status, 'failed');
    const parsedRef = JSON.parse(planRowBefore.memo_ref_json) as {
      memoId: string;
      planId?: string;
      planRevision?: number;
    };
    assert.equal(parsedRef.memoId, occ1.id);
    assert.equal(parsedRef.planId, dailyPlan.plan.id);
    assert.equal(parsedRef.planRevision, 1);

    s.setPrepare(async (job) =>
      s.createCommitHandle(
        String(job.session ?? job.event?.session ?? OWNER_ID),
        String(job.decision?.text ?? job.text ?? ''),
      ),
    );
    s.setTime('2026-12-21T11:03:00+08:00');
    const recoveredCount = await s.auto.recoverOwnerProactiveDeliveries();
    assert.equal(recoveredCount, 1);
    assert.equal(s.committed.length, 1);
    assert.match(s.committed[0].text, /温水/);

    const planRowAfter = s.wxStore.db
      .prepare('SELECT status FROM proactive_deliveries WHERE id = ?')
      .get(planRowBefore.id) as { status: string };
    assert.equal(planRowAfter.status, 'sent');

    const settledOcc1 = s.engine.store.getMemo(occ1.id)!;
    assert.equal(settledOcc1.status, 'fired');
    assert.equal(settledOcc1.deliveryStatus, 'sent');
    const occ2 = s.engine.store.getActiveOccurrenceForPlan(dailyPlan.plan.id);
    assert.ok(occ2);
    assert.equal(occ2.occurrenceSeq, 2);
    assert.equal(occ2.targetAt, '2026-12-22T03:00:00.000Z');
  });

  it('r. P1-07 & P1-08: cancelling tomorrow skips tomorrow cleanly and yesterday expired occurrence keeps today upcoming occurrence', async (t) => {
    const s = createClosedLoopStack(t, {
      initialIso: '2026-12-21T20:00:00+08:00',
    });
    const ownerSessionId = await s.router.ownerSession.ensureSession();
    assert.ok(ownerSessionId);
    const cancelTool = s.tools.get('watcher_memo_cancel')!;

    const morningPlan = s.engine.createPlan({
      roomKey: `wechat:${OWNER_ID}`,
      targetChatId: OWNER_ID,
      title: '晨间拉伸',
      basis: '每天 09:00 晨间拉伸',
      scheduleKind: 'daily',
      timeMode: 'exact',
      timezone: 'Asia/Shanghai',
      rule: { targetLocal: '09:00' },
    });
    const tomorrowOcc = morningPlan.occurrence!;
    assert.equal(tomorrowOcc.targetAt, '2026-12-22T01:00:00.000Z');

    const cancelRes = (await cancelTool.execute(
      { memoId: tomorrowOcc.id, scope: 'occurrence', reason: '明天出差跳过' },
      makeExec(ownerSessionId),
    )) as { ok: true; memo: MemoRecord };
    assert.equal(cancelRes.ok, true);
    assert.equal(s.engine.store.getMemo(tomorrowOcc.id)?.status, 'torn');

    const afterSkip = s.engine.store.getActiveOccurrenceForPlan(morningPlan.plan.id);
    assert.ok(afterSkip);
    assert.equal(afterSkip.targetAt, '2026-12-23T01:00:00.000Z');

    s.setTime('2026-12-21T17:00:00+08:00');
    const eveningPlan = s.engine.createPlan({
      roomKey: `wechat:${OWNER_ID}`,
      targetChatId: OWNER_ID,
      title: '傍晚散步',
      basis: '每天 18:00 散步',
      scheduleKind: 'daily',
      timeMode: 'exact',
      timezone: 'Asia/Shanghai',
      rule: { targetLocal: '18:00' },
    });
    const yesterdayOcc = eveningPlan.occurrence!;
    assert.equal(yesterdayOcc.targetAt, '2026-12-21T10:00:00.000Z');

    s.setTime('2026-12-22T09:00:00+08:00');
    const morningRestore = await s.engine.tick();
    assert.equal(morningRestore.results.find((r) => r.memoId === yesterdayOcc.id)?.action, 'expired');
    assert.equal(s.engine.store.getMemo(yesterdayOcc.id)?.status, 'expired');
    assert.equal(s.committed.length, 0);

    const todayOcc = s.engine.store.getActiveOccurrenceForPlan(eveningPlan.plan.id);
    assert.ok(todayOcc);
    assert.equal(todayOcc.occurrenceSeq, 2);
    assert.equal(todayOcc.targetAt, '2026-12-22T10:00:00.000Z');
  });

  it('s. P0-01A: reschedule or record_done during getAtmosphere aborts old run without sending or clobbering rev 2', async (t) => {
    const s = createClosedLoopStack(t, {
      initialIso: '2026-12-21T13:00:00+08:00',
    });
    const ownerSessionId = await s.router.ownerSession.ensureSession();
    assert.ok(ownerSessionId);
    const recordDone = s.tools.get('watcher_memo_record_done')!;
    const planUpdate = s.tools.get('watcher_memo_plan_update')!;

    const groupChat = 'family-p001a@chatroom';
    const roomKey = `wechat:${groupChat}`;
    const intervalPlan = s.engine.createPlan({
      roomKey,
      targetChatId: groupChat,
      title: '群喝水打卡',
      basis: '每 60 分钟提醒群里喝水',
      scheduleKind: 'interval',
      timeMode: 'exact',
      timezone: 'Asia/Shanghai',
      rule: {
        everyMinutes: 60,
        activeStartLocal: '09:00',
        activeEndLocal: '21:30',
      },
    });
    const occ1 = intervalPlan.occurrence!;
    assert.equal(occ1.planRevision, 1);
    assert.equal(occ1.targetAt, '2026-12-21T06:00:00.000Z');

    const atmosEntered = Promise.withResolvers<void>();
    const releaseAtmos = Promise.withResolvers<void>();
    const realGetAtmosphere = s.transport.getAtmosphere.bind(s.transport);
    let pauseNextAtmosphere = true;
    s.transport.getAtmosphere = async (params, signal) => {
      if (pauseNextAtmosphere) {
        pauseNextAtmosphere = false;
        atmosEntered.resolve();
        await releaseAtmos.promise;
      }
      return realGetAtmosphere(params, signal);
    };

    s.setTime('2026-12-21T14:00:00+08:00');
    const tickPromise = s.engine.tick();
    await atmosEntered.promise;

    s.setTime('2026-12-21T14:02:00+08:00');
    const doneRes = (await recordDone.execute(
      { planId: intervalPlan.plan.id, note: '刚刚群里已经一起喝过水了' },
      makeExec(ownerSessionId),
    )) as { ok: true; plan: MemoPlanRecord; memo: MemoRecord };
    assert.equal(doneRes.ok, true);
    assert.equal(doneRes.plan.revision, 2);
    assert.equal(doneRes.memo.planRevision, 2);
    assert.equal(doneRes.memo.targetAt, '2026-12-21T07:02:00.000Z');
    const expectedNextCheckAt = doneRes.memo.nextCheckAt;

    releaseAtmos.resolve();
    const tickRes = await tickPromise;
    const oldRunResult = tickRes.results.find((r) => r.memoId === occ1.id);
    assert.equal(oldRunResult?.action, 'skipped');
    assert.equal(oldRunResult?.reason, 'memo_mutated_mid_flight');
    assert.equal(s.committed.length, 0);
    assert.equal(s.auto.jobs().length, 0);

    const activeAfterDone = s.engine.store.getActiveOccurrenceForPlan(intervalPlan.plan.id);
    assert.ok(activeAfterDone);
    assert.equal(activeAfterDone.id, doneRes.memo.id);
    assert.equal(activeAfterDone.planRevision, 2);
    assert.equal(activeAfterDone.targetAt, '2026-12-21T07:02:00.000Z');
    assert.equal(activeAfterDone.nextCheckAt, expectedNextCheckAt);
    assert.equal(activeAfterDone.wechatJobId ?? null, null);
    assert.equal(activeAfterDone.deliveryStatus ?? null, null);
    assert.equal(activeAfterDone.attemptCount, 0);

    s.engine.cancelPlan(intervalPlan.plan.id, { reason: 'switch_to_schedule_update_subcheck' });

    const schedChat = 'sched-p001a@chatroom';
    const schedPlan = s.engine.createPlan({
      roomKey: `wechat:${schedChat}`,
      targetChatId: schedChat,
      title: '群站立活动',
      basis: '每 60 分钟提醒群里起身活动',
      scheduleKind: 'interval',
      timeMode: 'exact',
      timezone: 'Asia/Shanghai',
      rule: {
        everyMinutes: 60,
        activeStartLocal: '09:00',
        activeEndLocal: '21:30',
      },
    });
    const schedOcc1 = schedPlan.occurrence!;

    const atmosEntered2 = Promise.withResolvers<void>();
    const releaseAtmos2 = Promise.withResolvers<void>();
    s.transport.getAtmosphere = async (params, signal) => {
      if (typeof params !== 'string' && params.chatId === schedChat) {
        atmosEntered2.resolve();
        await releaseAtmos2.promise;
      }
      return realGetAtmosphere(params, signal);
    };

    s.setTime('2026-12-21T15:02:00+08:00');
    const schedTickPromise = s.engine.tick();
    await atmosEntered2.promise;

    const updatedRes = (await planUpdate.execute(
      {
        planId: schedPlan.plan.id,
        action: 'set_interval',
        everyMinutes: 90,
        reason: '改成每 90 分钟提醒一次',
      },
      makeExec(ownerSessionId),
    )) as { ok: true; plan: MemoPlanRecord; memo: MemoRecord };
    assert.equal(updatedRes.ok, true);
    assert.equal(updatedRes.plan.revision, 2);
    assert.equal(updatedRes.memo.planRevision, 2);
    assert.equal(updatedRes.memo.targetAt, '2026-12-21T08:32:00.000Z');
    const updatedNextCheckAt = updatedRes.memo.nextCheckAt;

    releaseAtmos2.resolve();
    const schedTickRes = await schedTickPromise;
    assert.equal(
      schedTickRes.results.find((r) => r.memoId === schedOcc1.id)?.reason,
      'memo_mutated_mid_flight',
    );
    assert.equal(s.committed.length, 0);
    assert.equal(s.auto.jobs().length, 0);

    const schedActiveAfter = s.engine.store.getActiveOccurrenceForPlan(schedPlan.plan.id);
    assert.ok(schedActiveAfter);
    assert.equal(schedActiveAfter.id, updatedRes.memo.id);
    assert.equal(schedActiveAfter.planRevision, 2);
    assert.equal(schedActiveAfter.nextCheckAt, updatedNextCheckAt);
    assert.equal(schedActiveAfter.wechatJobId ?? null, null);
    assert.equal(schedActiveAfter.deliveryStatus ?? null, null);
    assert.equal(schedActiveAfter.attemptCount, 0);
  });

  it('t. P0-05A/B/C + P0-A/B: engine dispose preserves outbox, unavailable query defers queued/draft past expiry, and normal owner memo writes atomic outbox', async (t) => {
    const s = createClosedLoopStack(t, {
      initialIso: '2026-12-21T15:00:00+08:00',
    });
    const groupChat = 'family-p005abc@chatroom';
    const roomKey = `wechat:${groupChat}`;
    const plan1 = s.engine.createPlan({
      roomKey,
      targetChatId: groupChat,
      intent: 'ambient',
      title: '下午拉伸提醒',
      basis: '每天 15:10 提醒群里拉伸',
      scheduleKind: 'daily',
      timeMode: 'exact',
      timezone: 'Asia/Shanghai',
      rule: { targetLocal: '15:10' },
    });
    const occ1 = plan1.occurrence!;

    s.setTime('2026-12-21T15:10:00+08:00');
    await s.engine.tick();
    const job1Id = s.engine.store.getMemo(occ1.id)!.wechatJobId!;
    await s.auto.processNative();
    s.completeGroupRun(
      s.auto.job(job1Id).event.dshRunId,
      JSON.stringify({ action: 'reply', text: '15:10 到啦，起来活动一下肩颈。', reason: '提醒' }),
    );

    const originalIngest = s.hub.ingest.bind(s.hub);
    let stopOnceInIngest = true;
    (s.hub as { ingest: typeof s.hub.ingest }).ingest = async (event) => {
      if (stopOnceInIngest && event.type === 'memo.time_nudge.due') {
        stopOnceInIngest = false;
        s.engine.stop();
      }
      return originalIngest(event);
    };

    await s.auto.processNative();

    assert.equal(s.committed.length, 1);
    assert.equal(s.committed[0].session, groupChat);
    assert.equal(s.auto.job(job1Id).status, 'sent');

    const unackedRows = s.wxStore.db
      .prepare('SELECT memo_id, last_error, acked_at FROM memo_outcome_outbox WHERE memo_id = ?')
      .all(occ1.id) as Array<{ memo_id: string; last_error: string | null; acked_at: number | null }>;
    assert.equal(unackedRows.length, 1);
    assert.equal(unackedRows[0].acked_at, null);
    assert.match(String(unackedRows[0].last_error ?? ''), /memo_engine_disposed_retryable/);

    assert.equal(s.engine.store.getMemo(occ1.id)?.status, 'active');
    assert.equal(s.engine.store.listProactiveBudget(roomKey).length, 0);
    assert.equal(s.engine.store.getActiveOccurrenceForPlan(plan1.plan.id)?.id, occ1.id);

    s.detachMemoEngine();
    const restartedEngine = new MemoEngine({
      hub: s.hub,
      now: () => new Date(),
      rng: () => 0.1,
      logger: createSilentLogger(),
    });
    const offRestarted = s.hub.registerMemoEngine(restartedEngine);
    t.after(() => {
      offRestarted();
      restartedEngine.stop();
    });

    const flushed = await s.auto.flushMemoOutcomeOutbox({ force: true });
    assert.equal(flushed, 1);

    const ackedRow = s.wxStore.db
      .prepare('SELECT acked_at FROM memo_outcome_outbox WHERE memo_id = ?')
      .get(occ1.id) as { acked_at: number | null };
    assert.ok(ackedRow.acked_at !== null);

    const settledOcc1 = restartedEngine.store.getMemo(occ1.id)!;
    assert.equal(settledOcc1.status, 'fired');
    assert.equal(settledOcc1.deliveryStatus, 'sent');
    assert.equal(restartedEngine.store.listProactiveBudget(roomKey).length, 1);

    const occ2 = restartedEngine.store.getActiveOccurrenceForPlan(plan1.plan.id);
    assert.ok(occ2);
    assert.equal(occ2.occurrenceSeq, 2);
    assert.equal(occ2.targetAt, '2026-12-22T07:10:00.000Z');
    assert.equal(s.committed.length, 1);

    assert.equal(await s.auto.flushMemoOutcomeOutbox({ force: true }), 0);
    assert.equal(restartedEngine.store.listProactiveBudget(roomKey).length, 1);
    assert.equal(restartedEngine.store.getActiveOccurrenceForPlan(plan1.plan.id)?.occurrenceSeq, 2);

    const watchdogChat = 'watchdog-p005b@chatroom';
    const watchdogRoomKey = `wechat:${watchdogChat}`;
    const plan2 = restartedEngine.createPlan({
      roomKey: watchdogRoomKey,
      targetChatId: watchdogChat,
      intent: 'ambient',
      title: '16:00 复盘提醒',
      basis: '每天 16:00 群里复盘',
      scheduleKind: 'daily',
      timeMode: 'exact',
      timezone: 'Asia/Shanghai',
      rule: { targetLocal: '16:00', graceMinutes: 5 },
    });
    const wOcc1 = plan2.occurrence!;
    assert.equal(wOcc1.expiresAt, '2026-12-21T08:05:00.000Z');

    s.setTime('2026-12-21T16:00:00+08:00');
    const queueTick = await restartedEngine.tick();
    assert.equal(queueTick.results.find((r) => r.memoId === wOcc1.id)?.action, 'queued');
    const job2Id = restartedEngine.store.getMemo(wOcc1.id)!.wechatJobId!;

    s.setTime('2026-12-21T16:01:00+08:00');
    await s.auto.processNative();
    s.completeGroupRun(
      s.auto.job(job2Id).event.dshRunId,
      JSON.stringify({ action: 'reply', text: '16:00 到了，简短复盘下今天进展。', reason: '提醒' }),
    );

    const savedReporter = s.auto.memoDeliveryOutcomeReporter;
    s.auto.memoDeliveryOutcomeReporter = async () => {
      throw new Error('simulated_hub_down_during_send');
    };
    await s.auto.processNative();
    s.auto.memoDeliveryOutcomeReporter = savedReporter;

    assert.equal(s.committed.length, 2);
    assert.equal(s.auto.job(job2Id).status, 'sent');
    assert.equal(restartedEngine.store.getMemo(wOcc1.id)?.status, 'active');
    assert.equal(restartedEngine.store.getMemo(wOcc1.id)?.deliveryStatus, 'queued');

    s.setTime('2026-12-21T16:15:00+08:00');
    const realQueryMemoJobStatus = s.transport.queryMemoJobStatus.bind(s.transport);
    s.transport.queryMemoJobStatus = async () => null;
    const unavailableQueuedTick = await restartedEngine.tick();
    const deferredQueuedResult = unavailableQueuedTick.results.find((r) => r.memoId === wOcc1.id);
    assert.equal(deferredQueuedResult?.action, 'deferred');
    assert.equal(deferredQueuedResult?.reason, 'reconciliation_pending');
    const queuedWhileUnavailable = restartedEngine.store.getMemo(wOcc1.id)!;
    assert.equal(queuedWhileUnavailable.status, 'active');
    assert.equal(queuedWhileUnavailable.deliveryStatus, 'queued');
    assert.equal(queuedWhileUnavailable.wechatJobId, job2Id);
    assert.equal(queuedWhileUnavailable.nextCheckAt, '2026-12-21T08:16:00.000Z');

    s.transport.queryMemoJobStatus = realQueryMemoJobStatus;
    s.setTime('2026-12-21T16:16:00+08:00');
    const watchdogTick = await restartedEngine.tick();
    const reconciledResult = watchdogTick.results.find((r) => r.memoId === wOcc1.id);
    assert.equal(reconciledResult?.action, 'fired');
    assert.equal(reconciledResult?.reason, 'reconciled_sent');

    const settledWOcc1 = restartedEngine.store.getMemo(wOcc1.id)!;
    assert.equal(settledWOcc1.status, 'fired');
    assert.equal(settledWOcc1.deliveryStatus, 'sent');
    assert.equal(restartedEngine.store.listProactiveBudget(watchdogRoomKey).length, 1);
    const wOcc2 = restartedEngine.store.getActiveOccurrenceForPlan(plan2.plan.id);
    assert.ok(wOcc2);
    assert.equal(wOcc2.occurrenceSeq, 2);
    assert.equal(wOcc2.targetAt, '2026-12-22T08:00:00.000Z');
    assert.equal(s.committed.length, 2);

    s.auto.save(
      {
        ...s.auto.settings().policy,
        mode: 'draft',
      },
      s.auto.settings().revision,
    );
    const draftChat = 'watchdog-draft-p0a@chatroom';
    const draftRoomKey = `wechat:${draftChat}`;
    const draftPlan = restartedEngine.createPlan({
      roomKey: draftRoomKey,
      targetChatId: draftChat,
      intent: 'ambient',
      title: '16:20 草稿对账提醒',
      basis: '每天 16:20 群里草稿确认提醒',
      scheduleKind: 'daily',
      timeMode: 'exact',
      timezone: 'Asia/Shanghai',
      rule: { targetLocal: '16:20', graceMinutes: 5 },
    });
    const draftOcc1 = draftPlan.occurrence!;
    assert.equal(draftOcc1.expiresAt, '2026-12-21T08:25:00.000Z');

    s.setTime('2026-12-21T16:20:00+08:00');
    await restartedEngine.tick();
    const draftJobId = restartedEngine.store.getMemo(draftOcc1.id)!.wechatJobId!;
    await s.auto.processNative();
    s.completeGroupRun(
      s.auto.job(draftJobId).event.dshRunId,
      JSON.stringify({ action: 'reply', text: '16:20 到啦，记得确认草稿。', reason: '提醒' }),
    );
    await s.auto.processNative();
    assert.equal(s.auto.job(draftJobId).status, 'draft');
    assert.equal(restartedEngine.store.getMemo(draftOcc1.id)?.deliveryStatus, 'awaiting_confirmation');

    s.auto.memoDeliveryOutcomeReporter = async () => {
      throw new Error('simulated_hub_down_during_send_draft');
    };
    await s.auto.sendDraft(draftJobId);
    assert.equal(s.committed.length, 3);
    assert.equal(s.auto.job(draftJobId).status, 'sent');
    assert.equal(restartedEngine.store.getMemo(draftOcc1.id)?.status, 'active');
    assert.equal(restartedEngine.store.getMemo(draftOcc1.id)?.deliveryStatus, 'awaiting_confirmation');
    assert.equal(restartedEngine.store.getMemo(draftOcc1.id)?.wechatJobId, draftJobId);

    s.setTime('2026-12-21T16:35:00+08:00');
    s.transport.queryMemoJobStatus = async () => null;
    const unavailableDraftTick = await restartedEngine.tick();
    const deferredDraftResult = unavailableDraftTick.results.find((r) => r.memoId === draftOcc1.id);
    assert.equal(deferredDraftResult?.action, 'deferred');
    assert.equal(deferredDraftResult?.reason, 'reconciliation_pending');
    const draftWhileUnavailable = restartedEngine.store.getMemo(draftOcc1.id)!;
    assert.equal(draftWhileUnavailable.status, 'active');
    assert.equal(draftWhileUnavailable.deliveryStatus, 'awaiting_confirmation');
    assert.equal(draftWhileUnavailable.wechatJobId, draftJobId);
    assert.equal(draftWhileUnavailable.nextCheckAt, '2026-12-21T08:36:00.000Z');

    s.transport.queryMemoJobStatus = realQueryMemoJobStatus;
    s.setTime('2026-12-21T16:36:00+08:00');
    const draftReconcileTick = await restartedEngine.tick();
    const draftReconciledResult = draftReconcileTick.results.find((r) => r.memoId === draftOcc1.id);
    assert.equal(draftReconciledResult?.action, 'fired');
    assert.equal(draftReconciledResult?.reason, 'reconciled_sent');
    assert.equal(restartedEngine.store.getMemo(draftOcc1.id)?.status, 'fired');
    assert.equal(restartedEngine.store.getMemo(draftOcc1.id)?.deliveryStatus, 'sent');
    assert.equal(restartedEngine.store.listProactiveBudget(draftRoomKey).length, 1);
    const draftOcc2 = restartedEngine.store.getActiveOccurrenceForPlan(draftPlan.plan.id);
    assert.ok(draftOcc2);
    assert.equal(draftOcc2.occurrenceSeq, 2);
    assert.equal(s.committed.length, 3);

    s.auto.memoDeliveryOutcomeReporter = savedReporter;
    await s.auto.flushMemoOutcomeOutbox({ force: true });
    s.auto.save(
      {
        ...s.auto.settings().policy,
        mode: 'send',
      },
      s.auto.settings().revision,
    );

    const ownerPlan = restartedEngine.createPlan({
      roomKey: `wechat:${OWNER_ID}`,
      targetChatId: OWNER_ID,
      title: '17:00 日报提醒',
      basis: '每天 17:00 提醒主人整理日报',
      scheduleKind: 'daily',
      timeMode: 'exact',
      timezone: 'Asia/Shanghai',
      rule: { targetLocal: '17:00', graceMinutes: 10 },
    });
    const ownerOcc1 = ownerPlan.occurrence!;
    s.setOwnerPromptHandler(async () => '17:00 到了，记得整理今日日报。');
    s.auto.memoDeliveryOutcomeReporter = async () => {
      throw new Error('simulated_crash_before_owner_settle');
    };
    const realTriggerMemoNudge = s.transport.triggerMemoNudge.bind(s.transport);
    let stopAfterNormalOwnerSend = true;
    s.transport.triggerMemoNudge = async (input, signal) => {
      const res = await realTriggerMemoNudge(input, signal);
      if (stopAfterNormalOwnerSend && input.memoId === ownerOcc1.id) {
        stopAfterNormalOwnerSend = false;
        restartedEngine.stop();
      }
      return res;
    };

    s.setTime('2026-12-21T17:00:00+08:00');
    await restartedEngine.tick();
    s.transport.triggerMemoNudge = realTriggerMemoNudge;
    s.auto.memoDeliveryOutcomeReporter = savedReporter;

    assert.equal(s.committed.length, 4);
    assert.equal(s.committed.at(-1)?.session, OWNER_ID);
    assert.equal(s.committed.at(-1)?.text, '17:00 到了，记得整理今日日报。');

    const normalOwnerDelivery = s.wxStore.db
      .prepare('SELECT status FROM proactive_deliveries WHERE json_extract(memo_ref_json, \'$.memoId\') = ?')
      .get(ownerOcc1.id) as { status: string } | undefined;
    assert.equal(normalOwnerDelivery?.status, 'sent');

    const ownerOutboxRows = s.wxStore.db
      .prepare('SELECT memo_id, payload_json, acked_at FROM memo_outcome_outbox WHERE memo_id = ?')
      .all(ownerOcc1.id) as Array<{ memo_id: string; payload_json: string; acked_at: number | null }>;
    assert.equal(ownerOutboxRows.length, 1);
    assert.equal(ownerOutboxRows[0].acked_at, null);
    const ownerOutboxPayload = JSON.parse(ownerOutboxRows[0].payload_json) as {
      memoId: string;
      planId: string | null;
      outcome: string;
      reasonCode: string;
    };
    assert.equal(ownerOutboxPayload.memoId, ownerOcc1.id);
    assert.equal(ownerOutboxPayload.planId, ownerPlan.plan.id);
    assert.equal(ownerOutboxPayload.outcome, 'sent');
    assert.equal(ownerOutboxPayload.reasonCode, 'owner_proactive_sent');
    assert.equal(restartedEngine.store.getMemo(ownerOcc1.id)?.status, 'active');
    assert.equal(restartedEngine.store.getActiveOccurrenceForPlan(ownerPlan.plan.id)?.id, ownerOcc1.id);

    offRestarted();
    const postCrashEngine = new MemoEngine({
      hub: s.hub,
      now: () => new Date(),
      rng: () => 0.1,
      logger: createSilentLogger(),
    });
    const offPostCrash = s.hub.registerMemoEngine(postCrashEngine);
    t.after(() => {
      offPostCrash();
      postCrashEngine.stop();
    });

    const ownerFlushed = await s.auto.flushMemoOutcomeOutbox({ force: true });
    assert.equal(ownerFlushed, 1);
    const ownerAcked = s.wxStore.db
      .prepare('SELECT acked_at FROM memo_outcome_outbox WHERE memo_id = ?')
      .get(ownerOcc1.id) as { acked_at: number | null };
    assert.ok(ownerAcked.acked_at !== null);

    const settledOwnerOcc1 = postCrashEngine.store.getMemo(ownerOcc1.id)!;
    assert.equal(settledOwnerOcc1.status, 'fired');
    assert.equal(settledOwnerOcc1.deliveryStatus, 'sent');
    const ownerOcc2 = postCrashEngine.store.getActiveOccurrenceForPlan(ownerPlan.plan.id);
    assert.ok(ownerOcc2);
    assert.equal(ownerOcc2.occurrenceSeq, 2);
    assert.equal(ownerOcc2.targetAt, '2026-12-22T09:00:00.000Z');
    assert.equal(s.committed.length, 4);

    assert.equal(await s.auto.flushMemoOutcomeOutbox({ force: true }), 0);
    assert.equal(postCrashEngine.store.getActiveOccurrenceForPlan(ownerPlan.plan.id)?.occurrenceSeq, 2);
  });

  it('u. P0-04A/06B + R-03/04 + P0-C/D/E: owner switch A->B->A, cross-channel ping pinning, real memoId cancel, unattributed turn guard, and host bridge per-part abort', async (t) => {
    const firstTurnTimeout = Promise.withResolvers<string>();
    const ordinaryEntered = Promise.withResolvers<void>();
    const releaseOrdinary = Promise.withResolvers<void>();
    let ordinaryPromptMode = false;
    let customPromptHook:
      | ((ctx: OwnerPromptHandlerContext) => Promise<OwnerPromptHandlerResult>)
      | null = null;

    const s = createClosedLoopStack(t, {
      initialIso: '2026-12-21T10:00:00+08:00',
      ownerPromptTimeoutMs: 30,
      web: {
        search: async () => ({
          results: [
            {
              url: 'https://docs.example.org/releases/v3',
              title: 'SDK v3 Official Release Announcement',
              snippet: 'Official release: SDK v3 is now generally available.',
              publishedAt: '2026-12-21T02:00:00.000Z',
            },
          ],
        }),
      },
      ownerPromptHandler: async (ctx) => {
        if (customPromptHook) {
          return customPromptHook(ctx);
        }
        const { sessionId, toolGuard } = ctx;
        if (ordinaryPromptMode) {
          assert.ok(toolGuard);
          const activeOrdinaryRunId = s.router.ownerSession.getActiveRunId();
          assert.ok(activeOrdinaryRunId);
          ordinaryEntered.resolve();

          const unknownRunVerdict = await toolGuard(
            {
              agent: { id: sessionId },
              name: 'read',
              callId: 'orphan-unknown-run',
              runId: 'late-unknown-memo-run',
            },
            async () => ({ kind: 'allow' }),
          );
          assert.equal(unknownRunVerdict.kind, 'deny');
          assert.equal(s.router.ownerSession.isMemoTurn('late-unknown-memo-run'), true);

          const unattributedVerdict = await toolGuard(
            {
              agent: { id: sessionId },
              name: 'read',
              callId: 'orphan-unattributed',
            },
            async () => ({ kind: 'allow' }),
          );
          assert.equal(unattributedVerdict.kind, 'deny');
          assert.equal(s.router.ownerSession.isMemoTurn(undefined, undefined), true);

          const genuineOrdinaryVerdict = await toolGuard(
            {
              agent: { id: sessionId },
              name: 'read',
              callId: 'ordinary-known-run',
              runId: activeOrdinaryRunId,
            },
            async () => ({ kind: 'allow' }),
          );
          assert.equal(genuineOrdinaryVerdict.kind, 'allow');
          assert.equal(s.router.ownerSession.isMemoTurn(activeOrdinaryRunId), false);

          await releaseOrdinary.promise;
          return '收到，普通私聊正常回复。';
        }
        return firstTurnTimeout.promise;
      },
    });
    const ownerSessionId = await s.router.ownerSession.ensureSession();
    assert.ok(ownerSessionId);
    const toolGuard = s.getOwnerToolGuard();
    assert.ok(toolGuard);

    const revBefore = s.auto.settings().ownerRevision;
    assert.ok(revBefore >= 1);

    let switchOwnerInPrepare = true;
    s.setPrepare(async (job) => {
      if (switchOwnerInPrepare) {
        switchOwnerInPrepare = false;
        s.auto.save(
          {
            ...s.auto.settings().policy,
            controllerId: 'wxid_new_owner',
          },
          s.auto.settings().revision,
        );
      }
      return s.createCommitHandle(
        String(job.session ?? job.event?.session ?? OWNER_ID),
        String(job.decision?.text ?? job.text ?? ''),
      );
    });

    const alertDelivered = await s.hub.emitOwnerAlert({
      source: 'trigger-memo',
      severity: 'warn',
      code: 'delivery_failed',
      title: '提醒未能发出（便签 test-owner）',
      message: '请检查提醒状态',
      dedupeKey: 'suite-u-owner-switch-alert',
    });
    assert.equal(alertDelivered, false);
    assert.equal(s.auto.settings().ownerRevision, revBefore + 1);
    assert.equal(s.committed.filter((c) => c.session === OWNER_ID).length, 0);

    const alertDeliveryRow = s.wxStore.db
      .prepare('SELECT status, detail FROM proactive_deliveries WHERE session = ? ORDER BY created_at DESC LIMIT 1')
      .get(OWNER_ID) as { status: string; detail: string } | undefined;
    assert.ok(alertDeliveryRow);
    assert.equal(alertDeliveryRow.status, 'skipped');
    assert.equal(alertDeliveryRow.detail, 'owner_changed');

    const staleOwnerMemo = s.engine.createMemo({
      kind: 'time_nudge',
      timeMode: 'exact',
      roomKey: `wechat:${OWNER_ID}`,
      targetChatId: OWNER_ID,
      title: '旧主人提醒',
      basis: '验证主人版本切换后拦截',
      targetAt: '2026-12-21T10:05:00+08:00',
    });
    const staleMemoSend = await s.auto.sendProactive({
      idempotencyKey: `memo-nudge:${staleOwnerMemo.id}`,
      session: OWNER_ID,
      text: '不应该发给旧主人',
      mode: 'send',
      reason: 'owner_session_reply',
      requireOwnerId: OWNER_ID,
      ownerRevision: revBefore,
      memoRef: {
        memoId: staleOwnerMemo.id,
        expiresAt: staleOwnerMemo.expiresAt,
        ownerRevision: revBefore,
      },
    });
    assert.equal(staleMemoSend.status, 'skipped');
    assert.equal(staleMemoSend.detail, 'owner_changed');
    assert.equal(s.committed.filter((c) => c.session === OWNER_ID).length, 0);
    s.engine.cancelMemo(staleOwnerMemo.id, 'done_owner_switch_subcheck');

    s.auto.save(
      {
        ...s.auto.settings().policy,
        controllerId: OWNER_ID,
      },
      s.auto.settings().revision,
    );
    s.setPrepare(async (job) =>
      s.createCommitHandle(
        String(job.session ?? job.event?.session ?? OWNER_ID),
        String(job.decision?.text ?? job.text ?? ''),
      ),
    );
    await s.router.ownerSession.ensureSession();

    const otherGroupPlan = s.engine.createPlan({
      roomKey: 'wechat:other-group@chatroom',
      targetChatId: 'other-group@chatroom',
      title: '其他群周会',
      basis: '每天 15:00 群里开会提醒',
      scheduleKind: 'daily',
      timeMode: 'exact',
      timezone: 'Asia/Shanghai',
      rule: { targetLocal: '15:00' },
    });
    const ownerSelfPlan = s.engine.createPlan({
      roomKey: `wechat:${OWNER_ID}`,
      targetChatId: OWNER_ID,
      title: '主人喝水',
      basis: '每天 15:00 喝水提醒',
      scheduleKind: 'daily',
      timeMode: 'exact',
      timezone: 'Asia/Shanghai',
      rule: { targetLocal: '15:00' },
    });

    const crossRoomOmittedVerdict = await toolGuard(
      {
        agent: { id: ownerSessionId, session: { header: { delegationDepth: 0 } } },
        name: 'watcher_memo_plan_update',
        callId: 'r03-cross-room-omit',
        arguments: { planId: otherGroupPlan.plan.id, action: 'pause' },
      },
      async () => ({ kind: 'allow' }),
    );
    assert.equal(crossRoomOmittedVerdict.kind, 'ask');

    const sameRoomPauseVerdict = await toolGuard(
      {
        agent: { id: ownerSessionId, session: { header: { delegationDepth: 0 } } },
        name: 'watcher_memo_plan_update',
        callId: 'r03-same-room-pause',
        arguments: { planId: ownerSelfPlan.plan.id, action: 'pause' },
      },
      async () => ({ kind: 'allow' }),
    );
    assert.equal(sameRoomPauseVerdict.kind, 'allow');

    const ownerSelfOccId = ownerSelfPlan.occurrence!.id;
    const otherGroupOccId = otherGroupPlan.occurrence!.id;
    const cancelTool = s.tools.get('watcher_memo_cancel')!;

    const crossRoomCancelVerdict = await toolGuard(
      {
        agent: { id: ownerSessionId, session: { header: { delegationDepth: 0 } } },
        name: 'watcher_memo_cancel',
        callId: 'r03-cross-room-cancel',
        arguments: { memoId: otherGroupOccId, scope: 'occurrence' },
      },
      async () => ({ kind: 'allow' }),
    );
    assert.equal(crossRoomCancelVerdict.kind, 'ask');

    const cancelSeriesVerdict = await toolGuard(
      {
        agent: { id: ownerSessionId, session: { header: { delegationDepth: 0 } } },
        name: 'watcher_memo_cancel',
        callId: 'r03-cancel-series',
        arguments: { memoId: ownerSelfOccId, scope: 'series' },
      },
      async () => ({ kind: 'allow' }),
    );
    assert.equal(cancelSeriesVerdict.kind, 'ask');

    await assert.rejects(
      () =>
        cancelTool.execute(
          { planId: ownerSelfPlan.plan.id, scope: 'series' },
          makeExec(ownerSessionId),
        ),
      /watcher_memo_cancel requires memoId/,
    );

    const executedCancelSeries = (await cancelTool.execute(
      { memoId: ownerSelfOccId, scope: 'series', reason: 'approved_series_cancel' },
      makeExec(ownerSessionId),
    )) as { ok: true; memo: MemoRecord; plan: MemoPlanRecord; scope: string };
    assert.equal(executedCancelSeries.ok, true);
    assert.equal(executedCancelSeries.scope, 'series');
    assert.equal(executedCancelSeries.plan.status, 'cancelled');
    assert.equal(s.engine.getPlan(ownerSelfPlan.plan.id)?.status, 'cancelled');
    assert.equal(s.engine.store.getMemo(ownerSelfOccId)?.status, 'torn');

    const revBeforeAbaDm = s.auto.settings().ownerRevision;
    const abaDmEntered = Promise.withResolvers<void>();
    const releaseAbaDm = Promise.withResolvers<void>();
    customPromptHook = async () => {
      abaDmEntered.resolve();
      await releaseAbaDm.promise;
      return '不应发出的旧版本私聊回复';
    };
    const abaDmInbound = await s.hub.dispatchAdminWechatMessage({
      session: OWNER_ID,
      senderId: OWNER_ID,
      text: '验证 A->B->A 切主中止私聊',
      seq: 201,
    });
    assert.equal(abaDmInbound.handled, true);
    const abaDmFlush = s.router.ownerSession.flushPendingMessages();
    await abaDmEntered.promise;
    s.auto.save(
      { ...s.auto.settings().policy, controllerId: 'wxid_owner_b' },
      s.auto.settings().revision,
    );
    s.auto.save(
      { ...s.auto.settings().policy, controllerId: OWNER_ID },
      s.auto.settings().revision,
    );
    assert.equal(s.auto.settings().ownerRevision, revBeforeAbaDm + 2);
    releaseAbaDm.resolve();
    await abaDmFlush;
    assert.equal(s.committed.some((c) => c.text.includes('旧版本私聊回复')), false);

    const revBeforeAbaMemo = s.auto.settings().ownerRevision;
    const abaMemo = s.engine.createMemo({
      kind: 'time_nudge',
      timeMode: 'exact',
      roomKey: `wechat:${OWNER_ID}`,
      targetChatId: OWNER_ID,
      title: 'A->B->A 提醒中止验证',
      basis: '验证主人版本回切后仍中止旧提醒',
      targetAt: '2026-12-21T10:06:00+08:00',
    });
    const abaMemoEntered = Promise.withResolvers<void>();
    const releaseAbaMemo = Promise.withResolvers<void>();
    customPromptHook = async () => {
      abaMemoEntered.resolve();
      await releaseAbaMemo.promise;
      return '不应发出的旧版本提醒';
    };
    const abaMemoPromise = s.transport.triggerMemoNudge({
      memoId: abaMemo.id,
      chatId: OWNER_ID,
      title: abaMemo.title,
      basis: abaMemo.basis,
      expiresAt: abaMemo.expiresAt,
    });
    await abaMemoEntered.promise;
    s.auto.save(
      { ...s.auto.settings().policy, controllerId: 'wxid_owner_b' },
      s.auto.settings().revision,
    );
    s.auto.save(
      { ...s.auto.settings().policy, controllerId: OWNER_ID },
      s.auto.settings().revision,
    );
    assert.equal(s.auto.settings().ownerRevision, revBeforeAbaMemo + 2);
    releaseAbaMemo.resolve();
    const abaMemoRes = await abaMemoPromise;
    assert.equal(abaMemoRes.status, 'skipped');
    assert.equal(abaMemoRes.detail, 'owner_changed');
    assert.equal(s.committed.some((c) => c.text.includes('旧版本提醒')), false);
    s.engine.cancelMemo(abaMemo.id, 'done_aba_memo_subcheck');
    customPromptHook = null;

    const wechatSendSink = createWechatSendSink({
      transport: s.transport,
      config: {
        allowedTargets: [OWNER_ID],
        defaultNotifyTarget: OWNER_ID,
        requireApprovalByDefault: false,
      },
      db: s.hub.db,
    });
    const offSendSink = s.hub.registerSink(wechatSendSink);
    t.after(() => offSendSink());

    const capturedPingSends: Array<{
      idempotencyKey?: string;
      chatId: string;
      requireOwnerId?: string | null;
      ownerRevision?: number | null;
    }> = [];
    const realTransportSend = s.transport.send.bind(s.transport);
    s.transport.send = async (input, signal) => {
      capturedPingSends.push({
        idempotencyKey: input.idempotencyKey,
        chatId: input.chatId,
        requireOwnerId: input.requireOwnerId,
        ownerRevision: input.ownerRevision,
      });
      return realTransportSend(input, signal);
    };

    const expectedPingRev = s.auto.settings().ownerRevision;
    const crossChannelWatch = s.engine.createMemo({
      kind: 'long_watch',
      roomKey: 'github:org/sdk#300',
      title: 'SDK v3 官方发布',
      basis: '关注官方 SDK v3 发布',
      keywords: ['SDK', 'v3'],
      acceptCriteria: 'official release SDK v3',
      officialDomains: ['docs.example.org'],
      notifyWechatChatId: OWNER_ID,
      knownFactsUpdatedAt: '2026-12-20T00:00:00.000Z',
    });
    const pingHit = await s.engine.checkNow(crossChannelWatch.id);
    assert.equal(pingHit.action, 'completed');
    assert.equal(pingHit.wechatPingSent, true);
    const matchedCrossChannelPings = capturedPingSends.filter((entry) =>
      entry.idempotencyKey?.startsWith(`memo-ping:${crossChannelWatch.id}:`),
    );
    assert.equal(matchedCrossChannelPings.length, 1);
    assert.equal(matchedCrossChannelPings[0].chatId, OWNER_ID);
    assert.equal(matchedCrossChannelPings[0].requireOwnerId, OWNER_ID);
    assert.equal(matchedCrossChannelPings[0].ownerRevision, expectedPingRev);

    let flipOwnerDuringPingPrepare = true;
    s.setPrepare(async (job) => {
      const text = String(job.decision?.text ?? job.text ?? '');
      if (flipOwnerDuringPingPrepare && text.includes('SDK v3 切主拦截验证') && text.includes('有官方动静了')) {
        flipOwnerDuringPingPrepare = false;
        s.auto.save(
          { ...s.auto.settings().policy, controllerId: 'wxid_owner_c' },
          s.auto.settings().revision,
        );
      }
      return s.createCommitHandle(
        String(job.session ?? job.event?.session ?? OWNER_ID),
        text,
      );
    });
    const abortedWatch = s.engine.createMemo({
      kind: 'long_watch',
      roomKey: 'github:org/sdk#301',
      title: 'SDK v3 切主拦截验证',
      basis: '关注官方 SDK v3 发布',
      keywords: ['SDK', 'v3'],
      acceptCriteria: 'official release SDK v3',
      officialDomains: ['docs.example.org'],
      notifyWechatChatId: OWNER_ID,
      knownFactsUpdatedAt: '2026-12-20T00:00:00.000Z',
    });
    const abortedPingHit = await s.engine.checkNow(abortedWatch.id);
    assert.equal(flipOwnerDuringPingPrepare, false);
    assert.equal(abortedPingHit.wechatPingSent, false);
    assert.equal(
      s.committed.some((c) => c.text.includes('SDK v3 切主拦截验证') && c.text.includes('有官方动静了')),
      false,
    );
    const abortedPingRow = s.wxStore.db
      .prepare('SELECT status, detail FROM proactive_deliveries WHERE idempotency_key = ?')
      .get(`memo-ping:${abortedWatch.id}:${OWNER_ID}`) as
      | { status: string; detail: string }
      | undefined;
    assert.equal(abortedPingRow?.status, 'skipped');
    assert.equal(abortedPingRow?.detail, 'owner_changed');
    s.transport.send = realTransportSend;
    s.auto.save(
      { ...s.auto.settings().policy, controllerId: OWNER_ID },
      s.auto.settings().revision,
    );
    s.setPrepare(async (job) =>
      s.createCommitHandle(
        String(job.session ?? job.event?.session ?? OWNER_ID),
        String(job.decision?.text ?? job.text ?? ''),
      ),
    );
    await s.router.ownerSession.ensureSession();

    const p0dPromptStarted = Promise.withResolvers<string>();
    const p0dStack = createClosedLoopStack(t, {
      initialIso: '2026-12-21T10:08:00+08:00',
      skipMockTimers: true,
      ownerPromptTimeoutMs: 5000,
      ownerPromptHandler: async ({ requestId }) => {
        p0dPromptStarted.resolve(requestId);
        return {};
      },
    });
    const p0dOwnerSessionId = await p0dStack.router.ownerSession.ensureSession();
    assert.ok(p0dOwnerSessionId);
    const p0dToolGuard = p0dStack.getOwnerToolGuard();
    assert.ok(p0dToolGuard);
    const p0dMemo = p0dStack.engine.createMemo({
      kind: 'time_nudge',
      timeMode: 'exact',
      roomKey: `wechat:${OWNER_ID}`,
      targetChatId: OWNER_ID,
      title: '无归属轮次隔离验证',
      basis: '验证首个无 requestId 的外部 turn/start 不会抢占提醒轮',
      targetAt: '2026-12-21T10:08:00+08:00',
    });
    const p0dNudgePromise = p0dStack.transport.triggerMemoNudge({
      memoId: p0dMemo.id,
      chatId: OWNER_ID,
      title: p0dMemo.title,
      basis: p0dMemo.basis,
      expiresAt: p0dMemo.expiresAt,
    });
    const p0dRequestId = await p0dPromptStarted.promise;
    assert.ok(p0dRequestId);
    assert.equal(p0dStack.router.ownerSession.isMemoTurn(), true);

    p0dStack.emitOwnerSessionEvent(p0dOwnerSessionId, 'turn/start', { turn: 1 });
    p0dStack.emitOwnerSessionEvent(p0dOwnerSessionId, 'assistant/message', {
      turn: 1,
      message: { content: [{ type: 'text', text: 'hijack-unattributed-reply' }] },
    });
    p0dStack.emitOwnerSessionEvent(p0dOwnerSessionId, 'turn/end', {
      turn: 1,
      reason: { kind: 'completed' },
    });
    await new Promise<void>((resolve) => setImmediate(resolve));

    assert.equal(p0dStack.committed.length, 0);
    assert.equal(p0dStack.router.ownerSession.isMemoTurn(), true);
    const stillDeniedAfterExternal = await p0dToolGuard(
      { agent: { id: p0dOwnerSessionId }, name: 'read', callId: 'p0d-still-memo' },
      async () => ({ kind: 'allow' }),
    );
    assert.equal(stillDeniedAfterExternal.kind, 'deny');

    p0dStack.emitOwnerSessionEvent(p0dOwnerSessionId, 'turn/start', {
      turn: 2,
      requestId: p0dRequestId,
    });
    p0dStack.emitOwnerSessionEvent(p0dOwnerSessionId, 'assistant/message', {
      turn: 2,
      message: { content: [{ type: 'text', text: '真正的提醒：记得核对会议纪要。' }] },
    });
    p0dStack.emitOwnerSessionEvent(p0dOwnerSessionId, 'turn/end', {
      turn: 2,
      reason: { kind: 'completed' },
    });
    const p0dResult = await p0dNudgePromise;
    assert.equal(p0dResult.status, 'queued');
    assert.equal(p0dStack.committed.length, 1);
    assert.equal(p0dStack.committed[0].text, '真正的提醒：记得核对会议纪要。');
    assert.equal(p0dStack.router.ownerSession.isMemoTurn(), false);

    const hostDb = new DatabaseSync(':memory:');
    hostDb.exec(
      'CREATE TABLE events (seq INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, payload TEXT NOT NULL); CREATE TABLE wxarc_chat_state (scope TEXT PRIMARY KEY, paused INTEGER NOT NULL DEFAULT 0);',
    );
    t.after(() => hostDb.close());
    const partMemo = s.engine.createMemo({
      kind: 'time_nudge',
      timeMode: 'exact',
      roomKey: `wechat:${OWNER_ID}`,
      targetChatId: OWNER_ID,
      title: '分段点击前取消验证',
      basis: '验证第二段点击前取消立即中止',
      targetAt: '2026-12-21T10:09:00+08:00',
    });
    const deliveredHostParts: string[] = [];
    const hostBridge = new WxarcHostBridge({
      db: hostDb,
      token: 'host-p0e-token',
      ownId: BOT_ID,
      controllerId: OWNER_ID,
      ownerRevision: 1,
      now: () => Date.now(),
      memoEligibilityChecker: (memoId, planId, planRevision) =>
        s.hub.checkMemoDeliveryEligibility(memoId, planId, planRevision),
      deliverParts: async (ctx) => {
        for (let i = 0; i < ctx.parts.length; i += 1) {
          await ctx.onBeforeClick(i);
          deliveredHostParts.push(ctx.parts[i]);
          if (i === 0) {
            s.engine.cancelMemo(partMemo.id, 'cancelled_between_parts');
          }
        }
        return { confirmed: true, sentParts: deliveredHostParts.length };
      },
    });
    const hostPartResult = await hostBridge.send({
      idempotencyKey: `host-p0e:${partMemo.id}`,
      chatId: OWNER_ID,
      text: ['第一段提醒', '第二段提醒'],
      mode: 'send',
      reason: 'owner_session_reply',
      requireOwnerId: OWNER_ID,
      ownerRevision: 1,
      memoRef: {
        memoId: partMemo.id,
        expiresAt: partMemo.expiresAt,
        ownerRevision: 1,
      },
    });
    assert.equal(hostPartResult.status, 'uncertain');
    assert.match(hostPartResult.detail ?? '', /Partial delivery aborted before part 2\/2.*memo_torn/);
    assert.deepEqual(deliveredHostParts, ['第一段提醒']);
    const hostRow = hostDb
      .prepare('SELECT status, clicked_at FROM proactive_deliveries WHERE idempotency_key = ?')
      .get(`host-p0e:${partMemo.id}`) as { status: string; clicked_at: number | null } | undefined;
    assert.equal(hostRow?.status, 'uncertain');
    assert.ok(hostRow?.clicked_at !== null);

    const timeoutMemo = s.engine.createMemo({
      kind: 'time_nudge',
      timeMode: 'exact',
      roomKey: `wechat:${OWNER_ID}`,
      targetChatId: OWNER_ID,
      title: '超时便签',
      basis: '触发主人便签超时并测试 fail-closed runId',
      targetAt: '2026-12-21T10:10:00+08:00',
    });

    s.setTime('2026-12-21T10:10:00+08:00');
    const timeoutTick = await s.engine.tick();
    assert.equal(timeoutTick.results.find((r) => r.memoId === timeoutMemo.id)?.action, 'deferred');

    const idleUnknownVerdict = await toolGuard(
      {
        agent: { id: ownerSessionId },
        name: 'read',
        callId: 'r04-idle-unknown',
        runId: 'unknown-after-timeout',
      },
      async () => ({ kind: 'allow' }),
    );
    assert.equal(idleUnknownVerdict.kind, 'deny');
    assert.equal(s.router.ownerSession.isMemoTurn('unknown-after-timeout'), true);

    ordinaryPromptMode = true;
    const inbound = await s.hub.dispatchAdminWechatMessage({
      session: OWNER_ID,
      senderId: OWNER_ID,
      text: '在吗？',
      seq: 99,
    });
    assert.equal(inbound.handled, true);
    const flushPromise = s.router.ownerSession.flushPendingMessages();
    await ordinaryEntered.promise;
    releaseOrdinary.resolve();
    await flushPromise;

    firstTurnTimeout.resolve('late_ignored_reply');
    assert.equal(s.committed.at(-1)?.text, '收到，普通私聊正常回复。');
  });

  it('v. Pass-4 P0-A/B2/C/E: untouched expired draft advances plan, owner post-crash tick before outbox reconciles sent, A->B->A cache invalidation & dynamic notify pinning, and host bridge inherited protection', async (t) => {
    const s = createClosedLoopStack(t, {
      initialIso: '2026-12-21T09:50:00+08:00',
    });
    const ownerSessionId = await s.router.ownerSession.ensureSession();
    assert.ok(ownerSessionId);

    const savedReporter = s.auto.memoDeliveryOutcomeReporter;

    s.auto.save(
      {
        ...s.auto.settings().policy,
        mode: 'draft',
      },
      s.auto.settings().revision,
    );
    const draftGroupChat = 'p0a-draft@chatroom';
    const draftRoomKey = `wechat:${draftGroupChat}`;
    const draftPlan = s.engine.createPlan({
      roomKey: draftRoomKey,
      targetChatId: draftGroupChat,
      intent: 'ambient',
      title: '十点拉伸草稿',
      basis: '每天 10:00 提醒群里拉伸',
      scheduleKind: 'daily',
      timeMode: 'exact',
      timezone: 'Asia/Shanghai',
      rule: { targetLocal: '10:00', graceMinutes: 10 },
    });
    const draftOcc1 = draftPlan.occurrence!;

    s.setTime('2026-12-21T10:00:00+08:00');
    const draftQueueTick = await s.engine.tick();
    assert.equal(draftQueueTick.results.find((r) => r.memoId === draftOcc1.id)?.action, 'queued');
    const draftJobId = s.engine.store.getMemo(draftOcc1.id)?.wechatJobId;
    assert.ok(typeof draftJobId === 'number');

    await s.auto.processNative();
    const runningDraftJob = s.auto.job(draftJobId);
    assert.equal(runningDraftJob.status, 'agent_running');
    s.completeGroupRun(
      runningDraftJob.event.dshRunId,
      JSON.stringify({ action: 'reply', text: '十点啦，记得起来拉伸一下。', reason: '到点提醒' }),
    );
    await s.auto.processNative();

    assert.equal(s.auto.job(draftJobId).status, 'draft');
    assert.equal(s.committed.length, 0);
    assert.equal(s.engine.store.getMemo(draftOcc1.id)?.status, 'active');
    assert.equal(s.engine.store.getMemo(draftOcc1.id)?.deliveryStatus, 'awaiting_confirmation');
    assert.equal(s.engine.store.listProactiveBudget(draftRoomKey).length, 0);

    s.setTime('2026-12-21T10:15:00+08:00');
    s.auto.memoDeliveryOutcomeReporter = async () => {
      throw new Error('deferred_for_tick_check');
    };
    const expiredDraftTick = await s.engine.tick();
    const expiredDraftRes = expiredDraftTick.results.find((r) => r.memoId === draftOcc1.id);
    assert.equal(expiredDraftRes?.action, 'expired');
    assert.equal(expiredDraftRes?.reason, 'draft_expired_unconfirmed');

    assert.equal(s.auto.job(draftJobId).status, 'cancelled');
    assert.equal(s.auto.job(draftJobId).detail, 'draft_expired_unconfirmed');
    const settledDraftOcc1 = s.engine.store.getMemo(draftOcc1.id)!;
    assert.equal(settledDraftOcc1.status, 'expired');
    assert.equal(settledDraftOcc1.reasonCode, 'draft_expired_unconfirmed');
    assert.equal(settledDraftOcc1.wechatJobId, null);
    assert.equal(s.engine.store.listProactiveBudget(draftRoomKey).length, 0);

    const draftOcc2 = s.engine.store.getActiveOccurrenceForPlan(draftPlan.plan.id);
    assert.ok(draftOcc2);
    assert.equal(draftOcc2.occurrenceSeq, 2);
    assert.equal(draftOcc2.targetAt, '2026-12-22T02:00:00.000Z');

    s.auto.memoDeliveryOutcomeReporter = savedReporter;
    const draftOutboxFlushed = await s.auto.flushMemoOutcomeOutbox({ force: true });
    assert.equal(draftOutboxFlushed, 1);
    assert.equal(s.engine.store.getActiveOccurrenceForPlan(draftPlan.plan.id)?.occurrenceSeq, 2);

    const draftGroupChat2 = 'p0a-draft-outbox@chatroom';
    const draftRoomKey2 = `wechat:${draftGroupChat2}`;
    const draftPlan2 = s.engine.createPlan({
      roomKey: draftRoomKey2,
      targetChatId: draftGroupChat2,
      intent: 'ambient',
      title: '十点半喝茶草稿',
      basis: '每天 10:30 提醒群里喝茶',
      scheduleKind: 'daily',
      timeMode: 'exact',
      timezone: 'Asia/Shanghai',
      rule: { targetLocal: '10:30', graceMinutes: 10 },
    });
    const draft2Occ1 = draftPlan2.occurrence!;
    s.setTime('2026-12-21T10:30:00+08:00');
    await s.engine.tick();
    const draftJobId2 = s.engine.store.getMemo(draft2Occ1.id)!.wechatJobId!;
    await s.auto.processNative();
    s.completeGroupRun(
      s.auto.job(draftJobId2).event.dshRunId,
      JSON.stringify({ action: 'reply', text: '十点半歇会儿喝口茶。', reason: '到点提醒' }),
    );
    await s.auto.processNative();
    assert.equal(s.auto.job(draftJobId2).status, 'draft');

    s.setTime('2026-12-21T10:45:00+08:00');
    assert.equal(s.auto.expireStaleMemoDrafts(), 1);
    await s.auto.flushMemoOutcomeOutbox({ force: true });
    const settledDraft2Occ1 = s.engine.store.getMemo(draft2Occ1.id)!;
    assert.equal(settledDraft2Occ1.status, 'expired');
    assert.equal(settledDraft2Occ1.reasonCode, 'draft_expired_unconfirmed');
    assert.equal(settledDraft2Occ1.wechatJobId, null);
    assert.equal(s.engine.store.listProactiveBudget(draftRoomKey2).length, 0);
    const draft2Occ2 = s.engine.store.getActiveOccurrenceForPlan(draftPlan2.plan.id);
    assert.ok(draft2Occ2);
    assert.equal(draft2Occ2.occurrenceSeq, 2);
    assert.equal(draft2Occ2.targetAt, '2026-12-22T02:30:00.000Z');
    assert.equal(s.committed.length, 0);

    s.auto.save(
      {
        ...s.auto.settings().policy,
        mode: 'send',
      },
      s.auto.settings().revision,
    );

    const ownerPlan = s.engine.createPlan({
      roomKey: `wechat:${OWNER_ID}`,
      targetChatId: OWNER_ID,
      title: '11:00 复盘提醒',
      basis: '每天 11:00 提醒主人复盘',
      scheduleKind: 'daily',
      timeMode: 'exact',
      timezone: 'Asia/Shanghai',
      rule: { targetLocal: '11:00', graceMinutes: 10 },
    });
    const ownerOcc1 = ownerPlan.occurrence!;
    s.setOwnerPromptHandler(async () => '11:00 到了，快速复盘一下上午进度。');
    s.auto.memoDeliveryOutcomeReporter = async () => {
      throw new Error('simulated_crash_before_owner_settle');
    };
    const realTriggerMemoNudge = s.transport.triggerMemoNudge.bind(s.transport);
    let stopAfterOwnerSend = true;
    s.transport.triggerMemoNudge = async (input, signal) => {
      const res = await realTriggerMemoNudge(input, signal);
      if (stopAfterOwnerSend && input.memoId === ownerOcc1.id) {
        stopAfterOwnerSend = false;
        s.engine.stop();
      }
      return res;
    };

    s.setTime('2026-12-21T11:00:00+08:00');
    await s.engine.tick();
    s.transport.triggerMemoNudge = realTriggerMemoNudge;
    s.auto.memoDeliveryOutcomeReporter = savedReporter;

    assert.equal(s.committed.length, 1);
    assert.equal(s.committed[0].session, OWNER_ID);
    assert.equal(s.committed[0].text, '11:00 到了，快速复盘一下上午进度。');
    const preCrashOwnerMemo = s.engine.store.getMemo(ownerOcc1.id)!;
    assert.equal(preCrashOwnerMemo.status, 'active');
    assert.equal(preCrashOwnerMemo.deliveryStatus, null);
    assert.equal(preCrashOwnerMemo.wechatJobId, null);
    assert.equal(preCrashOwnerMemo.attemptCount, 1);
    const preCrashOutbox = s.wxStore.db
      .prepare('SELECT acked_at FROM memo_outcome_outbox WHERE memo_id = ?')
      .get(ownerOcc1.id) as { acked_at: number | null } | undefined;
    assert.ok(preCrashOutbox);
    assert.equal(preCrashOutbox.acked_at, null);

    s.setTime('2026-12-21T11:30:00+08:00');
    s.detachMemoEngine();
    const restartedEngine = new MemoEngine({
      hub: s.hub,
      now: () => new Date(),
      rng: () => 0.1,
      logger: createSilentLogger(),
    });
    const offRestarted = s.hub.registerMemoEngine(restartedEngine);
    t.after(() => {
      offRestarted();
      restartedEngine.stop();
    });

    let queryCalls = 0;
    const realQueryMemoJobStatus = s.transport.queryMemoJobStatus!.bind(s.transport);
    s.transport.queryMemoJobStatus = async (query, signal) => {
      queryCalls += 1;
      return realQueryMemoJobStatus(query, signal);
    };

    const postCrashTick = await restartedEngine.tick();
    s.transport.queryMemoJobStatus = realQueryMemoJobStatus;
    assert.ok(queryCalls >= 1);
    const ownerReconciled = postCrashTick.results.find((r) => r.memoId === ownerOcc1.id);
    assert.equal(ownerReconciled?.action, 'fired');
    assert.equal(ownerReconciled?.reason, 'reconciled_sent');
    assert.equal(restartedEngine.store.getMemo(ownerOcc1.id)?.status, 'fired');
    assert.equal(restartedEngine.store.getMemo(ownerOcc1.id)?.deliveryStatus, 'sent');
    const ownerOcc2 = restartedEngine.store.getActiveOccurrenceForPlan(ownerPlan.plan.id);
    assert.ok(ownerOcc2);
    assert.equal(ownerOcc2.occurrenceSeq, 2);
    assert.equal(ownerOcc2.targetAt, '2026-12-22T03:00:00.000Z');
    assert.equal(s.committed.length, 1);

    const lateOwnerOutboxFlush = await s.auto.flushMemoOutcomeOutbox({ force: true });
    assert.equal(lateOwnerOutboxFlush, 1);
    assert.equal(await s.auto.flushMemoOutcomeOutbox({ force: true }), 0);
    assert.equal(restartedEngine.store.getActiveOccurrenceForPlan(ownerPlan.plan.id)?.occurrenceSeq, 2);
    assert.equal(s.committed.length, 1);

    const revBeforeAbaCache = s.auto.settings().ownerRevision;
    const cacheMemo = restartedEngine.createMemo({
      kind: 'time_nudge',
      timeMode: 'exact',
      roomKey: `wechat:${OWNER_ID}`,
      targetChatId: OWNER_ID,
      title: 'A->B->A 回复缓存失效验证',
      basis: '验证主人版本切回后重生成提醒',
      targetAt: '2026-12-21T12:00:00+08:00',
    });
    let cachePromptSeq = 0;
    s.setOwnerPromptHandler(async () => {
      cachePromptSeq += 1;
      return `rev-${s.auto.settings().ownerRevision}-reply-${cachePromptSeq}`;
    });
    s.setPrepare(async () => {
      throw new Error('gui_precheck_busy');
    });

    s.setTime('2026-12-21T12:00:00+08:00');
    const firstCacheFail = await s.transport.triggerMemoNudge({
      memoId: cacheMemo.id,
      chatId: OWNER_ID,
      title: cacheMemo.title,
      basis: cacheMemo.basis,
      expiresAt: cacheMemo.expiresAt,
    });
    assert.equal(firstCacheFail.status, 'failed');
    assert.equal(cachePromptSeq, 1);
    assert.deepEqual(
      JSON.parse(s.routerDb.getMeta(`owner_memo_reply:${cacheMemo.id}`) ?? 'null'),
      {
        text: `rev-${revBeforeAbaCache}-reply-1`,
        ownerId: OWNER_ID,
        ownerRevision: revBeforeAbaCache,
      },
    );

    const sameRevRetryFail = await s.transport.triggerMemoNudge({
      memoId: cacheMemo.id,
      chatId: OWNER_ID,
      title: cacheMemo.title,
      basis: cacheMemo.basis,
      expiresAt: cacheMemo.expiresAt,
    });
    assert.equal(sameRevRetryFail.status, 'failed');
    assert.equal(cachePromptSeq, 1);

    s.auto.save(
      { ...s.auto.settings().policy, controllerId: 'wxid_owner_b' },
      s.auto.settings().revision,
    );
    s.auto.save(
      { ...s.auto.settings().policy, controllerId: OWNER_ID },
      s.auto.settings().revision,
    );
    const revAfterAbaCache = s.auto.settings().ownerRevision;
    assert.equal(revAfterAbaCache, revBeforeAbaCache + 2);

    s.setPrepare(async (job) =>
      s.createCommitHandle(
        String(job.session ?? job.event?.session ?? OWNER_ID),
        String(job.decision?.text ?? job.text ?? ''),
      ),
    );
    const rev3CacheRetry = await s.transport.triggerMemoNudge({
      memoId: cacheMemo.id,
      chatId: OWNER_ID,
      title: cacheMemo.title,
      basis: cacheMemo.basis,
      expiresAt: cacheMemo.expiresAt,
    });
    assert.equal(rev3CacheRetry.status, 'queued');
    assert.equal(cachePromptSeq, 2);
    assert.equal(s.committed.at(-1)?.text, `rev-${revAfterAbaCache}-reply-2`);
    assert.equal(s.routerDb.getMeta(`owner_memo_reply:${cacheMemo.id}`), '');
    restartedEngine.cancelMemo(cacheMemo.id, 'done_p0c_cache_subcheck');

    s.router.updatePolicy({
      presenceMode: 'away',
      wechatTarget: '',
      quietHoursEnabled: false,
    });
    const revBeforeDynamicNotify = s.auto.settings().ownerRevision;
    let flippedDuringDynamicNotify = false;
    s.setPrepare(async (job) => {
      const text = String(job.decision?.text ?? job.text ?? '');
      if (!flippedDuringDynamicNotify && text.includes('动态主人切主拦截测试')) {
        flippedDuringDynamicNotify = true;
        s.auto.save(
          { ...s.auto.settings().policy, controllerId: 'wxid_owner_switched' },
          s.auto.settings().revision,
        );
      }
      return s.createCommitHandle(String(job.session ?? job.event?.session ?? OWNER_ID), text);
    });

    await s.hub.ingest({
      id: 'evt-p0c-dynamic-notify',
      source: 'memo',
      type: 'memo.time_nudge',
      dedupeKey: 'memo:p0c-dynamic-notify',
      threadKey: 'memo:p0c-dynamic-notify',
      actor: { id: 'memo-engine', login: 'memo-engine' },
      trustLevel: 'triage',
      occurredAt: new Date().toISOString(),
      summary: '动态主人切主拦截测试',
      payload: { urgent: true },
    });
    assert.equal(flippedDuringDynamicNotify, true);
    assert.equal(
      s.committed.some((c) => c.text.includes('动态主人切主拦截测试')),
      false,
    );
    const dynamicNotifyRow = s.wxStore.db
      .prepare(
        "SELECT status, detail, require_owner_id, owner_revision FROM proactive_deliveries WHERE session = ? AND idempotency_key LIKE 'router-notify:%' ORDER BY rowid DESC LIMIT 1",
      )
      .get(OWNER_ID) as
      | {
          status: string;
          detail: string;
          require_owner_id: string | null;
          owner_revision: number | null;
        }
      | undefined;
    assert.equal(dynamicNotifyRow?.status, 'skipped');
    assert.equal(dynamicNotifyRow?.detail, 'owner_changed');
    assert.equal(dynamicNotifyRow?.require_owner_id, OWNER_ID);
    assert.equal(dynamicNotifyRow?.owner_revision, revBeforeDynamicNotify);

    s.auto.save(
      { ...s.auto.settings().policy, controllerId: OWNER_ID },
      s.auto.settings().revision,
    );
    s.setPrepare(async (job) =>
      s.createCommitHandle(
        String(job.session ?? job.event?.session ?? OWNER_ID),
        String(job.decision?.text ?? job.text ?? ''),
      ),
    );

    const hostDb = new DatabaseSync(':memory:');
    hostDb.exec(
      'CREATE TABLE events (seq INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, payload TEXT NOT NULL); CREATE TABLE wxarc_chat_state (scope TEXT PRIMARY KEY, paused INTEGER NOT NULL DEFAULT 0);',
    );
    t.after(() => hostDb.close());

    const hostMemo = restartedEngine.createMemo({
      kind: 'time_nudge',
      timeMode: 'exact',
      roomKey: `wechat:${OWNER_ID}`,
      targetChatId: OWNER_ID,
      title: 'HostBridge 保护继承验证',
      basis: '验证同 key 再次提交继承保护与冲突拒发',
      targetAt: '2026-12-21T12:30:00+08:00',
    });
    let hostOwnerRev = 5;
    let hostDeliverCalls = 0;
    let hostConfirmedMode: 'confirmed' | 'unconfirmed' = 'unconfirmed';
    let hostCapturedBeforeClick = 0;
    const hostKey = `host-p0e-inherit:${hostMemo.id}`;

    const hostBridge = new WxarcHostBridge({
      db: hostDb,
      token: 'host-p0e-inherit-token',
      ownId: BOT_ID,
      controllerId: () => OWNER_ID,
      ownerRevision: () => hostOwnerRev,
      now: () => Date.now(),
      memoEligibilityChecker: (memoId, planId, planRevision) =>
        s.hub.checkMemoDeliveryEligibility(memoId, planId, planRevision),
      deliverParts: async (ctx) => {
        hostDeliverCalls += 1;
        if (hostConfirmedMode === 'unconfirmed') {
          return { confirmed: false, sentParts: 0 };
        }
        for (let i = 0; i < ctx.parts.length; i += 1) {
          await ctx.onBeforeClick(i);
          hostCapturedBeforeClick += 1;
        }
        return { confirmed: true, sentParts: ctx.parts.length };
      },
    });

    const stagedProtected = await hostBridge.send({
      idempotencyKey: hostKey,
      chatId: OWNER_ID,
      text: '受保护的初始草稿',
      mode: 'draft',
      reason: 'owner_session_reply',
      requireOwnerId: OWNER_ID,
      ownerRevision: 5,
      memoRef: {
        memoId: hostMemo.id,
        expiresAt: hostMemo.expiresAt,
        ownerRevision: 5,
      },
    });
    assert.equal(stagedProtected.status, 'staged');

    const conflictMemoRes = await hostBridge.send({
      idempotencyKey: hostKey,
      chatId: OWNER_ID,
      text: '冲突 memoId 提交',
      mode: 'send',
      memoRef: { memoId: 'memo_conflict_other' },
    });
    assert.equal(conflictMemoRes.status, 'failed');
    assert.equal(conflictMemoRes.detail, 'protected_delivery_conflict');

    const conflictRevRes = await hostBridge.send({
      idempotencyKey: hostKey,
      chatId: OWNER_ID,
      text: '冲突 ownerRevision 提交',
      mode: 'send',
      ownerRevision: 99,
    });
    assert.equal(conflictRevRes.status, 'failed');
    assert.equal(conflictRevRes.detail, 'protected_delivery_conflict');
    assert.equal(hostDeliverCalls, 0);

    hostOwnerRev = 6;
    const strippedOwnerMismatch = await hostBridge.send({
      idempotencyKey: hostKey,
      chatId: OWNER_ID,
      text: '剥离保护字段但主人版本已变',
      mode: 'send',
    });
    assert.equal(strippedOwnerMismatch.status, 'skipped');
    assert.equal(strippedOwnerMismatch.detail, 'owner_changed');
    assert.equal(hostDeliverCalls, 0);

    hostOwnerRev = 5;
    hostConfirmedMode = 'unconfirmed';
    const strippedUnconfirmed = await hostBridge.send({
      idempotencyKey: hostKey,
      chatId: OWNER_ID,
      text: '剥离保护字段且未确认发送',
      mode: 'send',
    });
    assert.equal(strippedUnconfirmed.status, 'failed');
    assert.equal(hostDeliverCalls, 1);

    hostConfirmedMode = 'confirmed';
    const strippedConfirmed = await hostBridge.send({
      idempotencyKey: hostKey,
      chatId: OWNER_ID,
      text: '剥离保护字段但满足全部保护后正常发出',
      mode: 'send',
    });
    assert.equal(strippedConfirmed.status, 'sent');
    assert.equal(hostDeliverCalls, 2);
    assert.equal(hostCapturedBeforeClick, 1);

    const hostCancelMemo = restartedEngine.createMemo({
      kind: 'time_nudge',
      timeMode: 'exact',
      roomKey: `wechat:${OWNER_ID}`,
      targetChatId: OWNER_ID,
      title: 'HostBridge 继承取消拦截验证',
      basis: '验证剥离字段再次提交仍拦截已取消便签',
      targetAt: '2026-12-21T12:35:00+08:00',
    });
    const hostCancelKey = `host-p0e-cancel:${hostCancelMemo.id}`;
    const stagedCancelDraft = await hostBridge.send({
      idempotencyKey: hostCancelKey,
      chatId: OWNER_ID,
      text: '待取消的受保护草稿',
      mode: 'draft',
      requireOwnerId: OWNER_ID,
      ownerRevision: 5,
      memoRef: {
        memoId: hostCancelMemo.id,
        expiresAt: hostCancelMemo.expiresAt,
        ownerRevision: 5,
      },
    });
    assert.equal(stagedCancelDraft.status, 'staged');
    restartedEngine.cancelMemo(hostCancelMemo.id, 'cancelled_before_stripped_send');
    const strippedCancelled = await hostBridge.send({
      idempotencyKey: hostCancelKey,
      chatId: OWNER_ID,
      text: '剥离字段提交已取消便签',
      mode: 'send',
    });
    assert.equal(strippedCancelled.status, 'skipped');
    assert.equal(strippedCancelled.detail, 'memo_torn');
    assert.equal(hostDeliverCalls, 2);
  });

  it('w. Pass-5 P0-B3: group memo transiently paused or retryably failed reconciles cleanly past expiry without 60s loop while rejecting unknown numeric jobIds', async (t) => {
    const s = createClosedLoopStack(t, {
      initialIso: '2026-12-21T15:50:00+08:00',
    });

    const pausedGroupChat = 'p0b3-paused@chatroom';
    const pausedRoomKey = `wechat:${pausedGroupChat}`;
    const failedGroupChat = 'p0b3-failed@chatroom';
    const failedRoomKey = `wechat:${failedGroupChat}`;
    const groupCommittedCount = () =>
      s.committed.filter((c) => c.session === pausedGroupChat || c.session === failedGroupChat)
        .length;
    const pausedPlan = s.engine.createPlan({
      roomKey: pausedRoomKey,
      targetChatId: pausedGroupChat,
      title: '家庭群下午提醒',
      basis: '每天 16:00 提醒家庭群活动',
      scheduleKind: 'daily',
      timeMode: 'exact',
      timezone: 'Asia/Shanghai',
      rule: { targetLocal: '16:00', graceMinutes: 15 },
    });
    const pausedOcc1 = pausedPlan.occurrence!;

    s.setTime('2026-12-21T16:00:00+08:00');
    const queuePausedTick = await s.engine.tick();
    assert.equal(
      queuePausedTick.results.find((r) => r.memoId === pausedOcc1.id)?.action,
      'queued',
    );
    const pausedJobId = s.engine.store.getMemo(pausedOcc1.id)?.wechatJobId;
    assert.ok(typeof pausedJobId === 'number' && pausedJobId > 0);

    s.auto.batches.set({ id: 0, kind: 'text', session: pausedGroupChat }, { paused: 1 });
    await s.auto.processNative();
    await s.auto.flushMemoOutcomeOutbox({ force: true });

    assert.equal(s.auto.job(pausedJobId).status, 'cancelled');
    const afterPausedOutcome = s.engine.store.getMemo(pausedOcc1.id)!;
    assert.equal(afterPausedOutcome.status, 'active');
    assert.equal(afterPausedOutcome.wechatJobId, null);
    assert.equal(afterPausedOutcome.reasonCode, 'chat_paused');
    assert.deepEqual(afterPausedOutcome.metadata.releasedWechatJobIds, [pausedJobId]);

    await s.engine.handleDeliveryOutcome({
      memoId: pausedOcc1.id,
      planId: pausedPlan.plan.id,
      occurrenceSeq: pausedOcc1.occurrenceSeq,
      planRevision: pausedOcc1.planRevision,
      jobId: pausedJobId + 999,
      roomKey: pausedRoomKey,
      outcome: 'sent',
      occurredAt: new Date().toISOString(),
    });
    assert.equal(s.engine.store.getMemo(pausedOcc1.id)?.status, 'active');
    assert.equal(s.engine.store.getActiveOccurrenceForPlan(pausedPlan.plan.id)?.id, pausedOcc1.id);

    s.setTime('2026-12-21T16:20:00+08:00');
    const pausedQueryResults: Array<Record<string, unknown>> = [];
    const realQueryStatus = s.transport.queryMemoJobStatus!.bind(s.transport);
    s.transport.queryMemoJobStatus = async (query, signal) => {
      const res = await realQueryStatus(query, signal);
      if (query.memoId === pausedOcc1.id && res) {
        pausedQueryResults.push(res as unknown as Record<string, unknown>);
      }
      return res;
    };

    const expiredPausedTick = await s.engine.tick();
    s.transport.queryMemoJobStatus = realQueryStatus;
    const pausedQueryResult = pausedQueryResults.at(-1);
    assert.equal(pausedQueryResult?.status, 'cancelled');
    assert.equal(pausedQueryResult?.jobId, pausedJobId);
    assert.equal(pausedQueryResult?.detail, 'chat_paused');

    const expiredPausedRes = expiredPausedTick.results.find((r) => r.memoId === pausedOcc1.id);
    assert.equal(expiredPausedRes?.action, 'expired');
    assert.equal(expiredPausedRes?.reason, 'chat_paused');

    const settledPausedOcc1 = s.engine.store.getMemo(pausedOcc1.id)!;
    assert.equal(settledPausedOcc1.status, 'expired');
    assert.equal(settledPausedOcc1.wechatJobId, null);
    assert.equal(settledPausedOcc1.reasonCode, 'chat_paused');
    assert.equal(groupCommittedCount(), 0);

    const pausedOcc2 = s.engine.store.getActiveOccurrenceForPlan(pausedPlan.plan.id);
    assert.ok(pausedOcc2);
    assert.equal(pausedOcc2.occurrenceSeq, 2);
    assert.equal(pausedOcc2.targetAt, '2026-12-22T08:00:00.000Z');
    assert.equal(pausedOcc2.metadata.releasedWechatJobIds, undefined);

    s.setTime('2026-12-21T16:22:00+08:00');
    const followUpPausedTick = await s.engine.tick();
    assert.equal(
      followUpPausedTick.results.some((r) => r.memoId === pausedOcc1.id),
      false,
    );
    assert.equal(s.engine.store.getActiveOccurrenceForPlan(pausedPlan.plan.id)?.occurrenceSeq, 2);
    assert.equal(groupCommittedCount(), 0);

    const failedPlan = s.engine.createPlan({
      roomKey: failedRoomKey,
      targetChatId: failedGroupChat,
      title: '家庭群傍晚提醒',
      basis: '每天 17:00 提醒家庭群准备晚饭',
      scheduleKind: 'daily',
      timeMode: 'exact',
      timezone: 'Asia/Shanghai',
      rule: { targetLocal: '17:00', graceMinutes: 15 },
    });
    const failedOcc1 = failedPlan.occurrence!;

    s.setTime('2026-12-21T17:00:00+08:00');
    const queueFailedTick = await s.engine.tick();
    assert.equal(
      queueFailedTick.results.find((r) => r.memoId === failedOcc1.id)?.action,
      'queued',
    );
    const failedJobId = s.engine.store.getMemo(failedOcc1.id)?.wechatJobId;
    assert.ok(typeof failedJobId === 'number' && failedJobId > 0);

    await s.auto.processNative();
    const runningFailedJob = s.auto.job(failedJobId);
    assert.equal(runningFailedJob.status, 'agent_running');
    s.completeGroupRun(
      runningFailedJob.event.dshRunId,
      JSON.stringify({ action: 'reply', text: '五点啦，准备一下晚饭吧。', reason: '到点提醒' }),
    );
    s.setPrepare(async () => {
      throw new Error('gui_window_temporarily_busy');
    });
    await s.auto.processNative();
    await s.auto.flushMemoOutcomeOutbox({ force: true });

    assert.equal(s.auto.job(failedJobId).status, 'failed');
    assert.equal(groupCommittedCount(), 0);
    const afterFailedOutcome = s.engine.store.getMemo(failedOcc1.id)!;
    assert.equal(afterFailedOutcome.status, 'active');
    assert.equal(afterFailedOutcome.deliveryStatus, 'failed');
    assert.equal(afterFailedOutcome.wechatJobId, null);
    assert.deepEqual(afterFailedOutcome.metadata.releasedWechatJobIds, [failedJobId]);

    await s.engine.handleDeliveryOutcome({
      memoId: failedOcc1.id,
      planId: failedPlan.plan.id,
      occurrenceSeq: failedOcc1.occurrenceSeq,
      planRevision: failedOcc1.planRevision,
      jobId: failedJobId + 999,
      roomKey: failedRoomKey,
      outcome: 'sent',
      occurredAt: new Date().toISOString(),
    });
    assert.equal(s.engine.store.getMemo(failedOcc1.id)?.status, 'active');

    s.setTime('2026-12-21T17:20:00+08:00');
    const expiredFailedTick = await s.engine.tick();
    const expiredFailedRes = expiredFailedTick.results.find((r) => r.memoId === failedOcc1.id);
    assert.equal(expiredFailedRes?.action, 'expired');
    assert.equal(expiredFailedRes?.reason, 'reconciled_failed');

    const settledFailedOcc1 = s.engine.store.getMemo(failedOcc1.id)!;
    assert.equal(settledFailedOcc1.status, 'expired');
    assert.equal(settledFailedOcc1.deliveryStatus, 'failed');
    assert.equal(groupCommittedCount(), 0);

    const failedOcc2 = s.engine.store.getActiveOccurrenceForPlan(failedPlan.plan.id);
    assert.ok(failedOcc2);
    assert.equal(failedOcc2.occurrenceSeq, 2);
    assert.equal(failedOcc2.targetAt, '2026-12-22T09:00:00.000Z');
    assert.equal(failedOcc2.metadata.releasedWechatJobIds, undefined);

    s.setTime('2026-12-21T17:22:00+08:00');
    const followUpFailedTick = await s.engine.tick();
    assert.equal(
      followUpFailedTick.results.some((r) => r.memoId === failedOcc1.id),
      false,
    );
    assert.equal(s.engine.store.getActiveOccurrenceForPlan(failedPlan.plan.id)?.occurrenceSeq, 2);
    assert.equal(groupCommittedCount(), 0);
  });

  it('x. Pass-6 P0-B4: real wxarc commits job before triggerMemoNudge response drops; recovery reconciles expired/sent past expiry, binds active queued job before expiry, strips forged pendingDispatch, and rejects unknown/incomplete numeric jobIds', async (t) => {
    const s = createClosedLoopStack(t, {
      initialIso: '2026-12-21T15:50:00+08:00',
    });

    const forgedMemo = s.engine.createMemo({
      kind: 'time_nudge',
      timeMode: 'exact',
      roomKey: 'wechat:p0b4-forged@chatroom',
      targetChatId: 'p0b4-forged@chatroom',
      basis: '外部不能注入 pendingDispatch',
      targetAt: '2026-12-21T19:00:00+08:00',
      metadata: {
        pendingDispatch: {
          deliveryKey: 'memo-nudge:forged',
          memoId: 'forged',
          planId: null,
          occurrenceSeq: null,
          planRevision: null,
          roomKey: 'wechat:p0b4-forged@chatroom',
        },
      },
    });
    assert.equal(forgedMemo.metadata.pendingDispatch, undefined);

    const forgedPlan = s.engine.createPlan({
      roomKey: 'wechat:p0b4-forged-plan@chatroom',
      targetChatId: 'p0b4-forged-plan@chatroom',
      title: '禁止注入 pendingDispatch',
      basis: '每天 19:00 检查',
      scheduleKind: 'daily',
      timeMode: 'exact',
      timezone: 'Asia/Shanghai',
      rule: { targetLocal: '19:00', graceMinutes: 15 },
      metadata: {
        pendingDispatch: {
          deliveryKey: 'plan:forged:occ:1:rev:1',
          memoId: 'forged',
          planId: 'forged',
          occurrenceSeq: 1,
          planRevision: 1,
          roomKey: 'wechat:p0b4-forged-plan@chatroom',
        },
      },
    });
    assert.equal(forgedPlan.plan.metadata.pendingDispatch, undefined);
    assert.equal(forgedPlan.occurrence?.metadata.pendingDispatch, undefined);

    const forgedOcc = forgedPlan.occurrence!;
    await s.engine.handleDeliveryOutcome({
      memoId: forgedOcc.id,
      planId: forgedPlan.plan.id,
      occurrenceSeq: forgedOcc.occurrenceSeq,
      planRevision: forgedOcc.planRevision,
      jobId: 9981,
      deliveryKey: `plan:${forgedPlan.plan.id}:occ:${forgedOcc.occurrenceSeq}:rev:${forgedOcc.planRevision}`,
      roomKey: forgedOcc.roomKey,
      outcome: 'sent',
      occurredAt: new Date().toISOString(),
    });
    assert.equal(s.engine.store.getMemo(forgedOcc.id)?.status, 'active');

    const expiredGroupChat = 'p0b4-expired@chatroom';
    const expiredRoomKey = `wechat:${expiredGroupChat}`;
    const expiredPlan = s.engine.createPlan({
      roomKey: expiredRoomKey,
      targetChatId: expiredGroupChat,
      title: '家庭群下午提醒',
      basis: '每天 16:00 提醒家庭群收衣服',
      scheduleKind: 'daily',
      timeMode: 'exact',
      timezone: 'Asia/Shanghai',
      rule: { targetLocal: '16:00', graceMinutes: 15 },
    });
    const expOcc1 = expiredPlan.occurrence!;
    const expDeliveryKey = `plan:${expiredPlan.plan.id}:occ:${expOcc1.occurrenceSeq}:rev:${expOcc1.planRevision}`;

    s.setTime('2026-12-21T16:00:00+08:00');
    await s.engine.tick();
    const firstExpJobId = s.engine.store.getMemo(expOcc1.id)?.wechatJobId;
    assert.ok(typeof firstExpJobId === 'number' && firstExpJobId > 0);

    s.auto.batches.set({ id: 0, kind: 'text', session: expiredGroupChat }, { paused: 1 });
    await s.auto.processNative();
    await s.auto.flushMemoOutcomeOutbox({ force: true });
    assert.equal(s.engine.store.getMemo(expOcc1.id)?.wechatJobId, null);
    assert.deepEqual(s.engine.store.getMemo(expOcc1.id)?.metadata.releasedWechatJobIds, [
      firstExpJobId,
    ]);

    s.auto.batches.set({ id: 0, kind: 'text', session: expiredGroupChat }, { paused: 0 });
    const realTriggerMemoNudge = s.transport.triggerMemoNudge!.bind(s.transport);
    let droppedExpJobId: number | null = null;
    let expTriggerCalls = 0;
    s.transport.triggerMemoNudge = async (input, signal) => {
      if (input.memoId === expOcc1.id) {
        expTriggerCalls += 1;
        const committedRes = await realTriggerMemoNudge(input, signal);
        assert.equal(committedRes.status, 'queued');
        assert.ok(typeof committedRes.jobId === 'number' && committedRes.jobId > firstExpJobId);
        droppedExpJobId = committedRes.jobId;
        throw new Error('simulated_http_drop_before_mark_memo_queued');
      }
      return realTriggerMemoNudge(input, signal);
    };

    s.setTime('2026-12-21T16:02:00+08:00');
    const dropExpTick = await s.engine.tick();
    assert.equal(
      dropExpTick.results.find((r) => r.memoId === expOcc1.id)?.reason,
      'wechat_delivery_failed',
    );
    assert.equal(expTriggerCalls, 1);
    assert.ok(typeof droppedExpJobId === 'number' && droppedExpJobId > firstExpJobId);
    assert.equal(s.auto.job(droppedExpJobId).status, 'queued');

    const afterExpDrop = s.engine.store.getMemo(expOcc1.id)!;
    assert.equal(afterExpDrop.status, 'active');
    assert.equal(afterExpDrop.wechatJobId, null);
    assert.deepEqual(afterExpDrop.metadata.releasedWechatJobIds, [firstExpJobId]);
    assert.deepEqual(afterExpDrop.metadata.pendingDispatch, {
      deliveryKey: expDeliveryKey,
      memoId: expOcc1.id,
      planId: expiredPlan.plan.id,
      occurrenceSeq: expOcc1.occurrenceSeq,
      planRevision: expOcc1.planRevision,
      roomKey: expiredRoomKey,
    });

    await s.engine.handleDeliveryOutcome({
      memoId: expOcc1.id,
      planId: expiredPlan.plan.id,
      occurrenceSeq: expOcc1.occurrenceSeq,
      planRevision: expOcc1.planRevision,
      jobId: droppedExpJobId,
      roomKey: expiredRoomKey,
      outcome: 'sent',
      occurredAt: new Date().toISOString(),
    });
    assert.equal(s.engine.store.getMemo(expOcc1.id)?.status, 'active');

    await s.engine.handleDeliveryOutcome({
      memoId: expOcc1.id,
      planId: expiredPlan.plan.id,
      occurrenceSeq: expOcc1.occurrenceSeq,
      planRevision: expOcc1.planRevision,
      jobId: droppedExpJobId,
      deliveryKey: expDeliveryKey,
      roomKey: 'wechat:wrong-room@chatroom',
      outcome: 'sent',
      occurredAt: new Date().toISOString(),
    });
    assert.equal(s.engine.store.getMemo(expOcc1.id)?.status, 'active');

    s.transport.triggerMemoNudge = async (input, signal) => {
      if (input.memoId === expOcc1.id) {
        expTriggerCalls += 1;
      }
      return realTriggerMemoNudge(input, signal);
    };

    const realReportOutcome = s.hub.reportMemoDeliveryOutcome.bind(s.hub);
    s.hub.reportMemoDeliveryOutcome = async () => {
      throw new Error('simulated_engine_offline_during_expiry');
    };
    s.setTime('2026-12-21T16:20:00+08:00');
    await s.auto.processNative();
    assert.equal(s.auto.job(droppedExpJobId).status, 'expired');
    assert.equal(s.engine.store.getMemo(expOcc1.id)?.status, 'active');
    assert.equal(s.engine.store.getMemo(expOcc1.id)?.wechatJobId, null);
    assert.ok(s.engine.store.getMemo(expOcc1.id)?.metadata.pendingDispatch);
    s.hub.reportMemoDeliveryOutcome = realReportOutcome;

    const recoverExpTick = await s.engine.tick();
    assert.equal(expTriggerCalls, 1);
    const recoverExpRes = recoverExpTick.results.find((r) => r.memoId === expOcc1.id);
    assert.equal(recoverExpRes?.action, 'expired');
    const settledExpOcc1 = s.engine.store.getMemo(expOcc1.id)!;
    assert.equal(settledExpOcc1.status, 'expired');
    assert.equal(settledExpOcc1.metadata.pendingDispatch, null);
    assert.equal(
      s.committed.filter((c) => c.session === expiredGroupChat).length,
      0,
    );
    const expOcc2 = s.engine.store.getActiveOccurrenceForPlan(expiredPlan.plan.id);
    assert.ok(expOcc2);
    assert.equal(expOcc2.occurrenceSeq, 2);
    assert.equal(expOcc2.targetAt, '2026-12-22T08:00:00.000Z');
    assert.equal(expOcc2.metadata.pendingDispatch, undefined);

    await s.auto.flushMemoOutcomeOutbox({ force: true });
    s.setTime('2026-12-21T16:22:00+08:00');
    const expFollowUpTick = await s.engine.tick();
    assert.equal(
      expFollowUpTick.results.some((r) => r.memoId === expOcc1.id),
      false,
    );
    assert.equal(s.engine.store.getActiveOccurrenceForPlan(expiredPlan.plan.id)?.occurrenceSeq, 2);

    const sentGroupChat = 'p0b4-sent@chatroom';
    const sentRoomKey = `wechat:${sentGroupChat}`;
    const sentPlan = s.engine.createPlan({
      roomKey: sentRoomKey,
      targetChatId: sentGroupChat,
      title: '家庭群傍晚喝水',
      basis: '每天 17:00 提醒群里喝水',
      scheduleKind: 'daily',
      timeMode: 'exact',
      timezone: 'Asia/Shanghai',
      rule: { targetLocal: '17:00', graceMinutes: 15 },
    });
    const sentOcc1 = sentPlan.occurrence!;
    let droppedSentJobId: number | null = null;
    let sentTriggerCalls = 0;
    s.transport.triggerMemoNudge = async (input, signal) => {
      if (input.memoId === sentOcc1.id) {
        sentTriggerCalls += 1;
        const committedRes = await realTriggerMemoNudge(input, signal);
        assert.equal(committedRes.status, 'queued');
        assert.ok(typeof committedRes.jobId === 'number' && committedRes.jobId > 0);
        droppedSentJobId = committedRes.jobId;
        throw new Error('simulated_http_drop_before_mark_memo_queued_sent');
      }
      return realTriggerMemoNudge(input, signal);
    };

    s.setTime('2026-12-21T17:00:00+08:00');
    await s.engine.tick();
    assert.equal(sentTriggerCalls, 1);
    assert.ok(typeof droppedSentJobId === 'number' && droppedSentJobId > 0);
    assert.equal(s.engine.store.getMemo(sentOcc1.id)?.wechatJobId, null);
    assert.ok(s.engine.store.getMemo(sentOcc1.id)?.metadata.pendingDispatch);

    s.transport.triggerMemoNudge = async (input, signal) => {
      if (input.memoId === sentOcc1.id) {
        sentTriggerCalls += 1;
      }
      return realTriggerMemoNudge(input, signal);
    };

    s.hub.reportMemoDeliveryOutcome = async () => {
      throw new Error('simulated_engine_offline_during_send');
    };
    await s.auto.processNative();
    const sentRunJob = s.auto.job(droppedSentJobId);
    assert.equal(sentRunJob.status, 'agent_running');
    s.completeGroupRun(
      sentRunJob.event.dshRunId,
      JSON.stringify({ action: 'reply', text: '五点啦，记得喝口水。', reason: '到点提醒' }),
    );
    await s.auto.processNative();
    assert.equal(s.auto.job(droppedSentJobId).status, 'sent');
    assert.equal(s.committed.filter((c) => c.session === sentGroupChat).length, 1);
    assert.equal(s.engine.store.getMemo(sentOcc1.id)?.status, 'active');
    assert.equal(s.engine.store.getMemo(sentOcc1.id)?.wechatJobId, null);
    assert.ok(s.engine.store.getMemo(sentOcc1.id)?.metadata.pendingDispatch);
    s.hub.reportMemoDeliveryOutcome = realReportOutcome;

    s.setTime('2026-12-21T17:20:00+08:00');
    const recoverSentTick = await s.engine.tick();
    assert.equal(sentTriggerCalls, 1);
    const recoverSentRes = recoverSentTick.results.find((r) => r.memoId === sentOcc1.id);
    assert.equal(recoverSentRes?.action, 'fired');
    const settledSentOcc1 = s.engine.store.getMemo(sentOcc1.id)!;
    assert.equal(settledSentOcc1.status, 'fired');
    assert.equal(settledSentOcc1.deliveryStatus, 'sent');
    assert.equal(settledSentOcc1.metadata.pendingDispatch, null);
    assert.equal(s.committed.filter((c) => c.session === sentGroupChat).length, 1);
    const sentOcc2 = s.engine.store.getActiveOccurrenceForPlan(sentPlan.plan.id);
    assert.ok(sentOcc2);
    assert.equal(sentOcc2.occurrenceSeq, 2);
    assert.equal(sentOcc2.targetAt, '2026-12-22T09:00:00.000Z');
    await s.auto.flushMemoOutcomeOutbox({ force: true });
    assert.equal(s.engine.store.getActiveOccurrenceForPlan(sentPlan.plan.id)?.occurrenceSeq, 2);

    const activeGroupChat = 'p0b4-active@chatroom';
    const activeRoomKey = `wechat:${activeGroupChat}`;
    const activePlan = s.engine.createPlan({
      roomKey: activeRoomKey,
      targetChatId: activeGroupChat,
      title: '家庭群晚间散步',
      basis: '每天 18:00 提醒大家出去散步',
      scheduleKind: 'daily',
      timeMode: 'exact',
      timezone: 'Asia/Shanghai',
      rule: { targetLocal: '18:00', graceMinutes: 15 },
    });
    const activeOcc1 = activePlan.occurrence!;
    let droppedActiveJobId: number | null = null;
    let activeTriggerCalls = 0;
    s.transport.triggerMemoNudge = async (input, signal) => {
      if (input.memoId === activeOcc1.id) {
        activeTriggerCalls += 1;
        const committedRes = await realTriggerMemoNudge(input, signal);
        assert.equal(committedRes.status, 'queued');
        assert.ok(typeof committedRes.jobId === 'number' && committedRes.jobId > 0);
        droppedActiveJobId = committedRes.jobId;
        throw new Error('simulated_http_drop_before_mark_memo_queued_active');
      }
      return realTriggerMemoNudge(input, signal);
    };

    s.setTime('2026-12-21T18:00:00+08:00');
    await s.engine.tick();
    assert.equal(activeTriggerCalls, 1);
    assert.ok(typeof droppedActiveJobId === 'number' && droppedActiveJobId > 0);
    assert.equal(s.auto.job(droppedActiveJobId).status, 'queued');
    assert.equal(s.engine.store.getMemo(activeOcc1.id)?.wechatJobId, null);
    assert.ok(s.engine.store.getMemo(activeOcc1.id)?.metadata.pendingDispatch);

    s.transport.triggerMemoNudge = async (input, signal) => {
      if (input.memoId === activeOcc1.id) {
        activeTriggerCalls += 1;
      }
      return realTriggerMemoNudge(input, signal);
    };

    s.setTime('2026-12-21T18:02:00+08:00');
    const bindActiveTick = await s.engine.tick();
    assert.equal(activeTriggerCalls, 1);
    assert.equal(
      bindActiveTick.results.find((r) => r.memoId === activeOcc1.id)?.action,
      'queued',
    );
    const boundActiveOcc = s.engine.store.getMemo(activeOcc1.id)!;
    assert.equal(boundActiveOcc.status, 'active');
    assert.equal(boundActiveOcc.deliveryStatus, 'queued');
    assert.equal(boundActiveOcc.wechatJobId, droppedActiveJobId);
    assert.equal(boundActiveOcc.metadata.pendingDispatch, null);

    await s.auto.processNative();
    const activeRunJob = s.auto.job(droppedActiveJobId);
    assert.equal(activeRunJob.status, 'agent_running');
    s.completeGroupRun(
      activeRunJob.event.dshRunId,
      JSON.stringify({ action: 'reply', text: '六点啦，吃完饭去散步吧。', reason: '到点提醒' }),
    );
    await s.auto.processNative();
    await s.auto.flushMemoOutcomeOutbox({ force: true });

    assert.equal(s.engine.store.getMemo(activeOcc1.id)?.status, 'fired');
    assert.equal(s.committed.filter((c) => c.session === activeGroupChat).length, 1);
    const activeOcc2 = s.engine.store.getActiveOccurrenceForPlan(activePlan.plan.id);
    assert.ok(activeOcc2);
    assert.equal(activeOcc2.occurrenceSeq, 2);
    assert.equal(activeOcc2.targetAt, '2026-12-22T10:00:00.000Z');
  });

  it('y. Pass-7 P0-B4 residual: delayed outbox receipt for released job 103 does not clear pendingDispatch for dropped job 104, allowing recovery reconciliation and send settlement with zero duplicate sends', async (t) => {
    const s = createClosedLoopStack(t, {
      initialIso: '2026-12-21T15:50:00+08:00',
    });

    const realReportOutcome = s.hub.reportMemoDeliveryOutcome.bind(s.hub);
    const realTriggerMemoNudge = s.transport.triggerMemoNudge!.bind(s.transport);

    const expGroupChat = 'p0b4-pass7-exp@chatroom';
    const expRoomKey = `wechat:${expGroupChat}`;
    const expPlan = s.engine.createPlan({
      roomKey: expRoomKey,
      targetChatId: expGroupChat,
      title: '家庭群下午收衣服',
      basis: '每天 16:00 提醒家庭群收衣服',
      scheduleKind: 'daily',
      timeMode: 'exact',
      timezone: 'Asia/Shanghai',
      rule: { targetLocal: '16:00', graceMinutes: 15 },
    });
    const expOcc1 = expPlan.occurrence!;
    const expDeliveryKey = `plan:${expPlan.plan.id}:occ:${expOcc1.occurrenceSeq}:rev:${expOcc1.planRevision}`;

    s.setTime('2026-12-21T16:00:00+08:00');
    const queue103Tick = await s.engine.tick();
    assert.equal(queue103Tick.results.find((r) => r.memoId === expOcc1.id)?.action, 'queued');
    const job103 = s.engine.store.getMemo(expOcc1.id)?.wechatJobId;
    assert.ok(typeof job103 === 'number' && job103 > 0);

    s.hub.reportMemoDeliveryOutcome = async () => {
      throw new Error('simulated_outbox_delivery_failure_for_103');
    };
    s.auto.batches.set({ id: 0, kind: 'text', session: expGroupChat }, { paused: 1 });
    await s.auto.processNative();
    assert.equal(s.auto.job(job103).status, 'cancelled');
    const unacked103Before = s.wxStore.db
      .prepare(
        'SELECT COUNT(*) AS cnt FROM memo_outcome_outbox WHERE memo_id = ? AND job_id = ? AND acked_at IS NULL',
      )
      .get(expOcc1.id, job103) as { cnt: number };
    assert.equal(unacked103Before.cnt, 1);
    assert.equal(s.engine.store.getMemo(expOcc1.id)?.wechatJobId, job103);

    s.setTime('2026-12-21T16:10:30+08:00');
    const activeReconcile103Tick = await s.engine.tick();
    assert.equal(
      activeReconcile103Tick.results.find((r) => r.memoId === expOcc1.id)?.action,
      'deferred',
    );
    const afterActiveUnbind103 = s.engine.store.getMemo(expOcc1.id)!;
    assert.equal(afterActiveUnbind103.status, 'active');
    assert.equal(afterActiveUnbind103.wechatJobId, null);
    assert.deepEqual(afterActiveUnbind103.metadata.releasedWechatJobIds, [job103]);
    assert.equal(afterActiveUnbind103.metadata.pendingDispatch, null);

    s.auto.batches.set({ id: 0, kind: 'text', session: expGroupChat }, { paused: 0 });
    let job104: number | null = null;
    let expDispatchCalls = 0;
    s.transport.triggerMemoNudge = async (input, signal) => {
      if (input.memoId === expOcc1.id) {
        expDispatchCalls += 1;
        const committedRes = await realTriggerMemoNudge(input, signal);
        assert.equal(committedRes.status, 'queued');
        assert.ok(typeof committedRes.jobId === 'number' && committedRes.jobId > job103);
        job104 = committedRes.jobId;
        throw new Error('simulated_response_drop_after_commit_104');
      }
      return realTriggerMemoNudge(input, signal);
    };

    s.setTime('2026-12-21T16:12:30+08:00');
    const drop104Tick = await s.engine.tick();
    assert.equal(
      drop104Tick.results.find((r) => r.memoId === expOcc1.id)?.reason,
      'wechat_delivery_failed',
    );
    assert.equal(expDispatchCalls, 1);
    assert.ok(typeof job104 === 'number' && job104 > job103);
    assert.equal(s.auto.job(job104).status, 'queued');

    const beforeFlush103 = s.engine.store.getMemo(expOcc1.id)!;
    const expectedExpPending = {
      deliveryKey: expDeliveryKey,
      memoId: expOcc1.id,
      planId: expPlan.plan.id,
      occurrenceSeq: expOcc1.occurrenceSeq,
      planRevision: expOcc1.planRevision,
      roomKey: expRoomKey,
    };
    assert.equal(beforeFlush103.status, 'active');
    assert.equal(beforeFlush103.wechatJobId, null);
    assert.deepEqual(beforeFlush103.metadata.releasedWechatJobIds, [job103]);
    assert.deepEqual(beforeFlush103.metadata.pendingDispatch, expectedExpPending);

    s.hub.reportMemoDeliveryOutcome = realReportOutcome;
    const acked103 = await s.auto.flushMemoOutcomeOutbox({ force: true });
    assert.ok(acked103 >= 1);
    const unacked103After = s.wxStore.db
      .prepare(
        'SELECT COUNT(*) AS cnt FROM memo_outcome_outbox WHERE memo_id = ? AND job_id = ? AND acked_at IS NULL',
      )
      .get(expOcc1.id, job103) as { cnt: number };
    assert.equal(unacked103After.cnt, 0);

    const afterFlush103 = s.engine.store.getMemo(expOcc1.id)!;
    assert.equal(afterFlush103.status, 'active');
    assert.equal(afterFlush103.wechatJobId, null);
    assert.deepEqual(afterFlush103.metadata.releasedWechatJobIds, [job103]);
    assert.deepEqual(afterFlush103.metadata.pendingDispatch, expectedExpPending);
    assert.equal(afterFlush103.nextCheckAt, beforeFlush103.nextCheckAt);
    assert.equal(afterFlush103.reasonCode, beforeFlush103.reasonCode);

    s.transport.triggerMemoNudge = async (input, signal) => {
      if (input.memoId === expOcc1.id) {
        expDispatchCalls += 1;
      }
      return realTriggerMemoNudge(input, signal);
    };
    s.hub.reportMemoDeliveryOutcome = async () => {
      throw new Error('simulated_offline_during_104_expiry');
    };
    s.setTime('2026-12-21T16:20:00+08:00');
    await s.auto.processNative();
    assert.equal(s.auto.job(job104).status, 'expired');
    assert.equal(s.engine.store.getMemo(expOcc1.id)?.status, 'active');
    assert.deepEqual(s.engine.store.getMemo(expOcc1.id)?.metadata.pendingDispatch, expectedExpPending);
    s.hub.reportMemoDeliveryOutcome = realReportOutcome;

    const recover104Tick = await s.engine.tick();
    assert.equal(expDispatchCalls, 1);
    assert.equal(recover104Tick.results.find((r) => r.memoId === expOcc1.id)?.action, 'expired');
    const settledExpOcc1 = s.engine.store.getMemo(expOcc1.id)!;
    assert.equal(settledExpOcc1.status, 'expired');
    assert.equal(settledExpOcc1.metadata.pendingDispatch, null);
    assert.equal(s.committed.filter((c) => c.session === expGroupChat).length, 0);
    const expOcc2 = s.engine.store.getActiveOccurrenceForPlan(expPlan.plan.id);
    assert.ok(expOcc2);
    assert.equal(expOcc2.occurrenceSeq, 2);
    assert.equal(expOcc2.targetAt, '2026-12-22T08:00:00.000Z');
    assert.equal(expOcc2.metadata.pendingDispatch, undefined);

    await s.auto.flushMemoOutcomeOutbox({ force: true });
    s.setTime('2026-12-21T16:22:00+08:00');
    const expFollowUpTick = await s.engine.tick();
    assert.equal(
      expFollowUpTick.results.some((r) => r.memoId === expOcc1.id),
      false,
    );
    assert.equal(s.engine.store.getActiveOccurrenceForPlan(expPlan.plan.id)?.occurrenceSeq, 2);
    assert.equal(s.committed.filter((c) => c.session === expGroupChat).length, 0);

    const sentGroupChat = 'p0b4-pass7-sent@chatroom';
    const sentRoomKey = `wechat:${sentGroupChat}`;
    const sentPlan = s.engine.createPlan({
      roomKey: sentRoomKey,
      targetChatId: sentGroupChat,
      title: '家庭群傍晚散步',
      basis: '每天 17:00 提醒家庭群散步',
      scheduleKind: 'daily',
      timeMode: 'exact',
      timezone: 'Asia/Shanghai',
      rule: { targetLocal: '17:00', graceMinutes: 15 },
    });
    const sentOcc1 = sentPlan.occurrence!;
    const sentDeliveryKey = `plan:${sentPlan.plan.id}:occ:${sentOcc1.occurrenceSeq}:rev:${sentOcc1.planRevision}`;

    s.transport.triggerMemoNudge = realTriggerMemoNudge;
    s.setTime('2026-12-21T17:00:00+08:00');
    await s.engine.tick();
    const job203 = s.engine.store.getMemo(sentOcc1.id)?.wechatJobId;
    assert.ok(typeof job203 === 'number' && job203 > 0);

    s.hub.reportMemoDeliveryOutcome = async () => {
      throw new Error('simulated_outbox_delivery_failure_for_203');
    };
    s.auto.batches.set({ id: 0, kind: 'text', session: sentGroupChat }, { paused: 1 });
    await s.auto.processNative();
    assert.equal(s.auto.job(job203).status, 'cancelled');

    s.setTime('2026-12-21T17:10:30+08:00');
    await s.engine.tick();
    assert.equal(s.engine.store.getMemo(sentOcc1.id)?.wechatJobId, null);
    assert.deepEqual(s.engine.store.getMemo(sentOcc1.id)?.metadata.releasedWechatJobIds, [job203]);

    s.auto.batches.set({ id: 0, kind: 'text', session: sentGroupChat }, { paused: 0 });
    let job204: number | null = null;
    let sentDispatchCalls = 0;
    s.transport.triggerMemoNudge = async (input, signal) => {
      if (input.memoId === sentOcc1.id) {
        sentDispatchCalls += 1;
        const committedRes = await realTriggerMemoNudge(input, signal);
        assert.equal(committedRes.status, 'queued');
        assert.ok(typeof committedRes.jobId === 'number' && committedRes.jobId > job203);
        job204 = committedRes.jobId;
        throw new Error('simulated_response_drop_after_commit_204');
      }
      return realTriggerMemoNudge(input, signal);
    };

    s.setTime('2026-12-21T17:12:30+08:00');
    await s.engine.tick();
    assert.equal(sentDispatchCalls, 1);
    assert.ok(typeof job204 === 'number' && job204 > job203);
    const expectedSentPending = {
      deliveryKey: sentDeliveryKey,
      memoId: sentOcc1.id,
      planId: sentPlan.plan.id,
      occurrenceSeq: sentOcc1.occurrenceSeq,
      planRevision: sentOcc1.planRevision,
      roomKey: sentRoomKey,
    };
    assert.deepEqual(s.engine.store.getMemo(sentOcc1.id)?.metadata.pendingDispatch, expectedSentPending);

    s.hub.reportMemoDeliveryOutcome = realReportOutcome;
    const acked203 = await s.auto.flushMemoOutcomeOutbox({ force: true });
    assert.ok(acked203 >= 1);
    assert.equal(s.engine.store.getMemo(sentOcc1.id)?.status, 'active');
    assert.deepEqual(s.engine.store.getMemo(sentOcc1.id)?.metadata.pendingDispatch, expectedSentPending);

    await s.auto.processNative();
    const run204 = s.auto.job(job204);
    assert.equal(run204.status, 'agent_running');
    s.completeGroupRun(
      run204.event.dshRunId,
      JSON.stringify({ action: 'reply', text: '五点啦，一起下楼散散步吧。', reason: '到点提醒' }),
    );
    await s.auto.processNative();
    await s.auto.flushMemoOutcomeOutbox({ force: true });

    const settledSentOcc1 = s.engine.store.getMemo(sentOcc1.id)!;
    assert.equal(settledSentOcc1.status, 'fired');
    assert.equal(settledSentOcc1.deliveryStatus, 'sent');
    assert.equal(settledSentOcc1.wechatJobId, job204);
    assert.equal(settledSentOcc1.metadata.pendingDispatch, null);
    assert.equal(s.committed.filter((c) => c.session === sentGroupChat).length, 1);
    const sentOcc2 = s.engine.store.getActiveOccurrenceForPlan(sentPlan.plan.id);
    assert.ok(sentOcc2);
    assert.equal(sentOcc2.occurrenceSeq, 2);
    assert.equal(sentOcc2.targetAt, '2026-12-22T09:00:00.000Z');
  });

  const createLongTaskClosedLoopStack = (
    t: TestContext,
    options: {
      initialIso: string;
      ownerDebounceMs?: number;
      ownerTurnWatchdogMs?: number;
      ownerLivenessPollMs?: number;
      ownerLongTurnWarnMs?: number;
      ownerLongTurnPollMs?: number;
      ownerIdleRecheckMs?: number;
      ownerNoEventReconcileMs?: number;
      ownerProgressFirstDelayMs?: number;
      ownerProgressRepeatDelayMs?: number;
      ownerProgressFollowupDelayMs?: number;
      ownerMaxProgressNotices?: number;
      ownerSteerAckToolMinMs?: number;
    },
  ) => {
    let currentNowMs = Date.parse(options.initialIso);
    const rootDir = mkdtempSync(join(tmpdir(), 'long-task-closed-loop-'));
    const wxDir = join(rootDir, 'wxarc');
    const routerHome = join(rootDir, 'router');
    const hub = applyHub({}, { inMemory: true, tickIntervalMs: 0 });
    const routerDb = openRouterDb({ inMemory: true });
    const wxStore = new Store(wxDir);

    const alerts: HubOwnerAlertInput[] = [];
    const origEmitOwnerAlert = hub.emitOwnerAlert.bind(hub);
    hub.emitOwnerAlert = async (alert: HubOwnerAlertInput) => {
      alerts.push(alert);
      return origEmitOwnerAlert(alert);
    };

    const personas: any = {
      context: () => ({
        id: 'p1',
        name: '小岚',
        kind: 'double',
        definition: '',
        work: '',
        character: '',
        style: '',
        learning: false,
        memory: [],
      }),
      get: () => ({ id: 'p1', name: '小岚', revision: 1 }),
      ready: () => ({ id: 'p1', name: '小岚', revision: 1 }),
      remember: () => {},
    };

    const committed: Array<{ session: string; text: string }> = [];
    const discarded: string[] = [];
    const ownerReceiptSinkCalls: Array<{ session: string; text: string; key?: string }> = [];
    const sentTransportInputs: WechatSendInput[] = [];

    const createCommitHandle = (session: string, text: string) => {
      const fn: any = async (_signal?: AbortSignal, cb?: { onBeforeClick?: () => void }) => {
        cb?.onBeforeClick?.();
        committed.push({ session, text });
        return { confirmed: true, detail: 'ok' };
      };
      fn.supportsBeforeClickCallback = true;
      fn.discard = async () => {
        discarded.push(text);
      };
      return fn;
    };

    let prepareImpl: (job: Record<string, any>) => Promise<any> = async (job) => {
      const session = String(job.session ?? job.event?.session ?? '');
      const text = String(job.decision?.text ?? job.text ?? '');
      return createCommitHandle(session, text);
    };

    const auto = new Automation({
      store: wxStore as any,
      listener: { status: () => ({ healthy: true }), wechatRoot: join(rootDir, 'wxid_bot_root') },
      personas,
      cua: {
        prepare: async (job: Record<string, any>) => prepareImpl(job),
      },
      wxarcHome: wxDir,
      now: () => currentNowMs,
      proactiveRetryDelaysMs: [0],
      memoEligibilityChecker: (memoId, planId, planRevision) =>
        hub.checkMemoDeliveryEligibility(memoId, planId, planRevision),
      memoDeliveryOutcomeReporter: (input) => hub.reportMemoDeliveryOutcome(input),
      resolveTarget: async (ev: Record<string, any>) => {
        const session = String(ev.session || '');
        return {
          kind: 'text',
          sourceId: session,
          title: session,
          search: session,
          wechatId: session.endsWith('@chatroom') ? '' : session,
          route: session.endsWith('@chatroom') ? 'group' : 'dm',
          uniqueTitle: true,
        };
      },
      enrich: async (ev: any) => ev,
      identify: async (ev: any) => ev,
    });

    auto.save(
      {
        ...auto.settings().policy,
        enabled: true,
        allChats: true,
        mode: 'send',
        provider: 'test',
        model: 'test',
        ownId: BOT_ID,
        instructions: '自然简短回复',
        personaId: 'p1',
        controllerId: OWNER_ID,
      },
      auto.settings().revision,
    );

    auto.ownerMemoHandler = async (input, controllerId, signal) =>
      hub.dispatchOwnerMemoNudge(input, controllerId, signal);
    auto.ownerReceiptSink = async (session, text, key) => {
      ownerReceiptSinkCalls.push({ session, text, key });
      return hub.injectOwnerReceipt(session, text, key);
    };

    const wxBridge = createWxarcBridge({
      automation: auto,
      listener: { status: () => ({ healthy: true }) },
    });

    const transport = createWechatTransport({
      hub,
      cordisBridge: wxBridge,
      config: { mode: 'cordis' },
    });
    const origSend = transport.send.bind(transport);
    transport.send = async (input, signal) => {
      sentTransportInputs.push(input);
      return origSend(input, signal);
    };
    hub.registerWechatTransport(transport);

    const ownerHistory = new Map<string, string[]>();
    const ownerInjectedTexts: string[] = [];
    const promptRecords: Array<{
      sessionId: string;
      requestId: string;
      mode: string;
      text: string;
      historySnapshot: string[];
    }> = [];
    const sessionListeners: Array<
      (session: { id?: string }, event: Record<string, unknown>) => void
    > = [];
    let dshRunning = true;
    let dshCursor = 10;
    let stateCalls = 0;
    const eventRequests: Array<{
      throughSeq?: number;
      beforeSeq?: number;
      maxMessages?: number;
    }> = [];
    let eventPages: Array<{
      records: Array<{
        type?: 'event';
        event: { seq: number; type: string; time?: number; data?: Record<string, unknown> };
      }>;
      hasMore?: boolean;
      cursor?: number;
    }> = [];

    const makeAgent = (sessionId: string) => ({
      id: sessionId,
      session: { id: sessionId },
      inject: (raw: unknown) => {
        const msg = (raw && typeof raw === 'object' ? raw : {}) as Record<string, any>;
        const text =
          (msg.content as Array<{ text?: string }>)?.map((p) => p.text ?? '').join('\n') ?? '';
        ownerInjectedTexts.push(text);
        const lines = ownerHistory.get(sessionId) ?? [];
        lines.push(text);
        ownerHistory.set(sessionId, lines);
      },
    });

    const router = createRouterRuntime({
      hub,
      db: routerDb,
      homeDir: routerHome,
      llm: null,
      ownerDebounceMs: options.ownerDebounceMs ?? 5,
      ownerTurnWatchdogMs: options.ownerTurnWatchdogMs,
      ownerLivenessPollMs: options.ownerLivenessPollMs ?? 25,
      ownerLongTurnWarnMs: options.ownerLongTurnWarnMs,
      ownerLongTurnPollMs: options.ownerLongTurnPollMs,
      ownerIdleRecheckMs: options.ownerIdleRecheckMs ?? 15,
      ownerNoEventReconcileMs: options.ownerNoEventReconcileMs,
      ownerProgressFirstDelayMs: options.ownerProgressFirstDelayMs ?? 5_000,
      ownerProgressRepeatDelayMs: options.ownerProgressRepeatDelayMs,
      ownerProgressFollowupDelayMs: options.ownerProgressFollowupDelayMs,
      ownerMaxProgressNotices: options.ownerMaxProgressNotices,
      ownerSteerAckToolMinMs: options.ownerSteerAckToolMinMs,
      ctx: {
        on: (event, handler) => {
          if (event === 'session/event') {
            sessionListeners.push(
              handler as (session: { id?: string }, event: Record<string, unknown>) => void,
            );
            return () => {
              const idx = sessionListeners.indexOf(
                handler as (session: { id?: string }, event: Record<string, unknown>) => void,
              );
              if (idx >= 0) sessionListeners.splice(idx, 1);
            };
          }
          return () => {};
        },
        workspaceController: {
          create: async () => ({ workspace: { workspaceId: 'ws-long-loop' } }),
        },
        sessionController: {
          create: async ({ sessionId }) => {
            const id = sessionId ?? 'sess-owner-long-loop';
            ownerHistory.set(id, []);
            return { sessionId: id };
          },
          resolveAgent: async (sessionId) => ({
            agent: makeAgent(sessionId),
          }),
          prompt: async (req) => {
            const sessionId = String(req.sessionId ?? '');
            const requestId = String(req.requestId ?? '');
            const mode = String(req.mode ?? '');
            const text =
              ((req.content as Array<{ text?: string }>) ?? [])
                .map((p) => p.text ?? '')
                .join('\n');
            const lines = ownerHistory.get(sessionId) ?? [];
            ownerHistory.set(sessionId, lines);
            promptRecords.push({
              sessionId,
              requestId,
              mode,
              text,
              historySnapshot: [...lines],
            });
            lines.push(text);
            return { accepted: true };
          },
          state: async () => {
            stateCalls += 1;
            return {
              cursor: dshCursor,
              active: true,
              running: dshRunning,
              queue: null,
              pendingInput: [],
            };
          },
          events: async (req) => {
            eventRequests.push({
              throughSeq: req.throughSeq,
              beforeSeq: req.beforeSeq,
              maxMessages: req.maxMessages,
            });
            if (typeof req.beforeSeq === 'number') {
              const matched = eventPages.find((page) =>
                page.records.every((rec) => rec.event.seq < req.beforeSeq!),
              );
              return matched ?? { records: [], hasMore: false, cursor: dshCursor };
            }
            return eventPages[0] ?? { records: [], hasMore: false, cursor: dshCursor };
          },
        },
        agents: {
          withoutInitiator: <T>(fn: () => T): T => fn(),
          get: (id) => makeAgent(id),
        },
      },
    });

    const engine = new MemoEngine({
      hub,
      now: () => new Date(currentNowMs),
      rng: () => 0.1,
      logger: createSilentLogger(),
    });
    const offMemoEngine = hub.registerMemoEngine(engine);

    t.after(async () => {
      offMemoEngine();
      engine.stop();
      router.dispose();
      await auto.close();
      wxStore.close();
      routerDb.close();
      rmSync(rootDir, { recursive: true, force: true });
    });

    const emitOwnerEvent = (sessionId: string, event: Record<string, unknown>): void => {
      for (const listener of sessionListeners) {
        listener({ id: sessionId }, event);
      }
    };

    return {
      hub,
      router,
      routerDb,
      engine,
      auto,
      wxStore,
      transport,
      alerts,
      committed,
      discarded,
      ownerHistory,
      ownerInjectedTexts,
      ownerReceiptSinkCalls,
      sentTransportInputs,
      promptRecords,
      emitOwnerEvent,
      createCommitHandle,
      setPrepare: (fn: (job: Record<string, any>) => Promise<any>) => {
        prepareImpl = fn;
      },
      setDshRunning: (running: boolean) => {
        dshRunning = running;
      },
      setDshCursor: (cursor: number) => {
        dshCursor = cursor;
      },
      getStateCalls: () => stateCalls,
      getEventRequests: () => eventRequests,
      setEventPages: (
        pages: Array<{
          records: Array<{
            type?: 'event';
            event: { seq: number; type: string; time?: number; data?: Record<string, unknown> };
          }>;
          hasMore?: boolean;
          cursor?: number;
        }>,
      ) => {
        eventPages = pages;
      },
      setNowIso: (iso: string) => {
        currentNowMs = Date.parse(iso);
      },
      getNowMs: () => currentNowMs,
    };
  };

  it('z1. Long single tool call + zero-pollution progress + failed progress no 12h recovery + HostBridge guard + final reply', async (t) => {
    const s = createLongTaskClosedLoopStack(t, {
      initialIso: '2026-12-21T14:00:00+08:00',
      ownerDebounceMs: 0,
      ownerTurnWatchdogMs: 40,
      ownerLivenessPollMs: 25,
      ownerLongTurnWarnMs: 120,
      ownerLongTurnPollMs: 30,
      ownerNoEventReconcileMs: 60,
      ownerProgressFirstDelayMs: 25,
      ownerProgressRepeatDelayMs: 40,
      ownerProgressFollowupDelayMs: 50,
      ownerMaxProgressNotices: 3,
    });

    let progressPrepareCalls = 0;
    let failSecondProgress = true;
    s.setPrepare(async (job) => {
      const session = String(job.session ?? job.event?.session ?? '');
      const text = String(job.decision?.text ?? job.text ?? '');
      const latestReason = s.sentTransportInputs.at(-1)?.reason ?? '';
      if (latestReason === 'owner_session_progress') {
        progressPrepareCalls += 1;
        if (failSecondProgress && progressPrepareCalls === 2) {
          failSecondProgress = false;
          throw new Error('simulated_progress_ui_busy');
        }
      }
      return s.createCommitHandle(session, text);
    });

    const ownerSessionId = await s.router.ownerSession.ensureSession();
    assert.ok(ownerSessionId);

    const inbound = await s.hub.dispatchAdminWechatMessage({
      session: OWNER_ID,
      senderId: OWNER_ID,
      text: '帮我跑个慢脚本查一下本周日志',
      seq: 1,
    });
    assert.equal(inbound.handled, true);

    for (let i = 0; i < 40 && s.promptRecords.length < 1; i += 1) {
      await delay(5);
    }
    assert.equal(s.promptRecords.length, 1);
    const req1 = s.promptRecords[0]!.requestId;

    s.setDshRunning(true);
    s.setEventPages([
      {
        records: [
          {
            type: 'event',
            event: { seq: 1, type: 'turn/start', time: 1, data: { turn: 901 } },
          },
          {
            type: 'event',
            event: {
              seq: 2,
              type: 'user/message',
              time: 2,
              data: { id: 'u-901', source: { kind: 'user', rpcId: req1 } },
            },
          },
          {
            type: 'event',
            event: { seq: 3, type: 'step/start', time: 3, data: { turn: 901, step: 1 } },
          },
          {
            type: 'event',
            event: {
              seq: 4,
              type: 'tool/call',
              time: 4,
              data: {
                turn: 901,
                step: 1,
                callId: 'call-slow-bash',
                name: 'bash',
                arguments: { command: 'rg secret_token /private/logs' },
              },
            },
          },
        ],
        hasMore: false,
        cursor: 10,
      },
    ]);
    s.emitOwnerEvent(ownerSessionId, { type: 'turn/start', data: { turn: 901 } });
    s.emitOwnerEvent(ownerSessionId, {
      type: 'user/message',
      data: { id: 'u-901', source: { kind: 'user', rpcId: req1 } },
    });
    s.emitOwnerEvent(ownerSessionId, { type: 'step/start', data: { turn: 901, step: 1 } });
    s.emitOwnerEvent(ownerSessionId, {
      type: 'tool/call',
      data: {
        turn: 901,
        step: 1,
        callId: 'call-slow-bash',
        name: 'bash',
        arguments: { command: 'rg secret_token /private/logs' },
      },
    });

    for (
      let i = 0;
      i < 80 &&
      s.sentTransportInputs.filter((m) => m.reason === 'owner_session_progress').length < 2;
      i += 1
    ) {
      await delay(10);
    }

    const progressInputs = s.sentTransportInputs.filter(
      (m) => m.reason === 'owner_session_progress',
    );
    assert.ok(progressInputs.length >= 2);
    assert.equal(s.committed.length, 1);
    assert.equal(s.committed[0]!.session, OWNER_ID);
    assert.doesNotMatch(s.committed[0]!.text, /secret_token|\/private\/logs/);
    assert.equal(progressPrepareCalls, 2);
    assert.equal(s.ownerInjectedTexts.length, 0);
    assert.equal(s.ownerReceiptSinkCalls.length, 0);
    assert.ok(s.getStateCalls() >= 1);

    s.setNowIso('2026-12-21T14:02:00+08:00');
    const recoveredCount = await s.auto.recoverOwnerProactiveDeliveries();
    assert.equal(recoveredCount, 0);
    assert.equal(s.committed.length, 1);

    const hostDb = new DatabaseSync(':memory:');
    hostDb.exec(
      'CREATE TABLE events (seq INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, payload TEXT NOT NULL); CREATE TABLE wxarc_chat_state (scope TEXT PRIMARY KEY, paused INTEGER NOT NULL DEFAULT 0);',
    );
    t.after(() => hostDb.close());
    let hostOwnerRev = 7;
    const hostDelivered: string[] = [];
    const hostBridge = new WxarcHostBridge({
      db: hostDb,
      token: 'z1-host-token',
      ownId: BOT_ID,
      controllerId: () => OWNER_ID,
      ownerRevision: () => hostOwnerRev,
      now: () => s.getNowMs(),
      deliverParts: async (ctx) => {
        for (let i = 0; i < ctx.parts.length; i += 1) {
          await ctx.onBeforeClick(i);
          hostDelivered.push(ctx.parts[i]!);
        }
        return { confirmed: true, sentParts: ctx.parts.length };
      },
    });
    const httpTransport = createWechatTransport({
      hub: s.hub,
      config: { mode: 'http', remoteBaseUrl: 'http://127.0.0.1:33080', bridgeToken: 'z1-host-token' },
      fetchImpl: async (url, init) => {
        const pathname = new URL(url).pathname;
        if (pathname.endsWith('/status')) {
          return { ok: true, status: 200, json: async () => hostBridge.status() };
        }
        if (pathname.endsWith('/send')) {
          const body = JSON.parse(String(init?.body ?? '{}'));
          const res = await hostBridge.send(body);
          return { ok: true, status: 200, json: async () => res };
        }
        throw new Error(`Unexpected path ${pathname}`);
      },
    });
    const hostProgressOk = await httpTransport.send({
      chatId: OWNER_ID,
      text: '我查一下，好了告诉你。',
      idempotencyKey: 'router-owner-progress:z1-host:1',
      mode: 'send',
      reason: 'owner_session_progress',
      requireOwnerId: OWNER_ID,
      ownerRevision: 7,
    });
    assert.equal(hostProgressOk.status, 'sent');
    assert.deepEqual(hostDelivered, ['我查一下，好了告诉你。']);
    assert.equal(s.ownerInjectedTexts.length, 0);

    hostOwnerRev = 8;
    const hostProgressStale = await httpTransport.send({
      chatId: OWNER_ID,
      text: '版本变化后不该发出的进度',
      idempotencyKey: 'router-owner-progress:z1-host:2',
      mode: 'send',
      reason: 'owner_session_progress',
      requireOwnerId: OWNER_ID,
      ownerRevision: 7,
    });
    assert.equal(hostProgressStale.status, 'skipped');
    assert.equal(hostProgressStale.detail, 'owner_changed');
    assert.equal(hostDelivered.length, 1);

    s.setDshRunning(false);
    s.emitOwnerEvent(ownerSessionId, {
      type: 'tool/result',
      data: { turn: 901, step: 1, message: { toolCallId: 'call-slow-bash' } },
    });
    s.emitOwnerEvent(ownerSessionId, {
      type: 'assistant/message',
      data: {
        turn: 901,
        step: 2,
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: '本周日志查完了，没有异常报错。' }],
        },
      },
    });
    s.emitOwnerEvent(ownerSessionId, {
      type: 'turn/end',
      data: { turn: 901, reason: { kind: 'completed' } },
    });

    for (let i = 0; i < 60 && s.committed.length < 2; i += 1) {
      await delay(10);
    }
    const finalReplies = s.sentTransportInputs.filter((m) => m.reason === 'owner_session_reply');
    assert.equal(finalReplies.length, 1);
    assert.equal(finalReplies[0]!.text, '本周日志查完了，没有异常报错。');
    assert.equal(s.committed.at(-1)?.text, '本周日志查完了，没有异常报错。');
    assert.equal(s.alerts.length, 0);
    assert.equal(s.ownerInjectedTexts.length, 0);
    assert.equal(s.router.ownerSession.getActiveRunId(), null);
  });

  it('z2. Live steer during long task and boundary handoff promotion to turn 2', async (t) => {
    const s = createLongTaskClosedLoopStack(t, {
      initialIso: '2026-12-21T14:10:00+08:00',
      ownerDebounceMs: 5,
      ownerLivenessPollMs: 5_000,
      ownerProgressFirstDelayMs: 5_000,
      ownerSteerAckToolMinMs: 20,
    });

    const ownerSessionId = await s.router.ownerSession.ensureSession();
    assert.ok(ownerSessionId);

    await s.hub.dispatchAdminWechatMessage({
      session: OWNER_ID,
      senderId: OWNER_ID,
      text: '帮我全量扫描一下这周所有群聊记录',
      seq: 1,
    });
    for (let i = 0; i < 40 && s.promptRecords.length < 1; i += 1) {
      await delay(5);
    }
    assert.equal(s.promptRecords[0]!.mode, 'queue');

    s.setEventPages([
      {
        records: [
          {
            type: 'event',
            event: { seq: 1, type: 'turn/start', time: 1, data: { turn: 920 } },
          },
          {
            type: 'event',
            event: {
              seq: 2,
              type: 'user/message',
              time: 2,
              data: { id: 'u-920', source: { kind: 'user', rpcId: s.promptRecords[0]!.requestId } },
            },
          },
        ],
        hasMore: false,
        cursor: 10,
      },
    ]);
    s.emitOwnerEvent(ownerSessionId, { type: 'turn/start', data: { turn: 920 } });
    s.emitOwnerEvent(ownerSessionId, {
      type: 'user/message',
      data: { id: 'u-920', source: { kind: 'user', rpcId: s.promptRecords[0]!.requestId } },
    });
    s.emitOwnerEvent(ownerSessionId, { type: 'step/start', data: { turn: 920, step: 1 } });
    s.emitOwnerEvent(ownerSessionId, {
      type: 'tool/call',
      data: { turn: 920, step: 1, callId: 'call-scan-1', name: 'bash' },
    });
    await delay(30);

    await s.hub.dispatchAdminWechatMessage({
      session: OWNER_ID,
      senderId: OWNER_ID,
      text: '算了吧，不做了',
      seq: 2,
    });
    for (let i = 0; i < 40 && s.promptRecords.length < 2; i += 1) {
      await delay(5);
    }
    assert.equal(s.promptRecords[1]!.mode, 'steer');
    assert.match(s.promptRecords[1]!.text, /算了吧，不做了/);
    const steerReq1 = s.promptRecords[1]!.requestId;

    for (let i = 0; i < 40 && s.committed.length < 1; i += 1) {
      await delay(5);
    }
    assert.equal(s.sentTransportInputs[0]!.reason, 'owner_session_progress');
    assert.match(s.committed[0]!.text, /结合你的新消息处理/);
    assert.equal(s.ownerInjectedTexts.length, 0);

    s.emitOwnerEvent(ownerSessionId, {
      type: 'user/message',
      data: { id: 'u-920-steer', source: { kind: 'user', rpcId: steerReq1 } },
    });

    await s.hub.dispatchAdminWechatMessage({
      session: OWNER_ID,
      senderId: OWNER_ID,
      text: '顺便告诉我刚才扫描到哪一步停的',
      seq: 3,
    });
    for (let i = 0; i < 40 && s.promptRecords.length < 3; i += 1) {
      await delay(5);
    }
    assert.equal(s.promptRecords[2]!.mode, 'steer');
    const boundarySteerReqId = s.promptRecords[2]!.requestId;

    s.emitOwnerEvent(ownerSessionId, {
      type: 'assistant/message',
      data: {
        turn: 920,
        step: 2,
        message: { role: 'assistant', content: [{ type: 'text', text: '好，已经停下来了。' }] },
      },
    });
    s.emitOwnerEvent(ownerSessionId, {
      type: 'turn/end',
      data: { turn: 920, reason: { kind: 'completed' } },
    });

    s.setDshCursor(24);
    s.setEventPages([
      {
        records: [
          {
            type: 'event',
            event: { seq: 21, type: 'turn/start', time: 1, data: { turn: 921 } },
          },
          {
            type: 'event',
            event: {
              seq: 22,
              type: 'user/message',
              time: 2,
              data: { id: 'u-921', source: { kind: 'user', rpcId: boundarySteerReqId } },
            },
          },
          {
            type: 'event',
            event: {
              seq: 23,
              type: 'assistant/message',
              time: 3,
              data: {
                turn: 921,
                step: 1,
                message: {
                  role: 'assistant',
                  content: [{ type: 'text', text: '刚才停在第一步，还没扫后面的群。' }],
                },
              },
            },
          },
          {
            type: 'event',
            event: { seq: 24, type: 'turn/end', time: 4, data: { turn: 921, reason: { kind: 'completed' } } },
          },
        ],
        hasMore: false,
        cursor: 24,
      },
    ]);
    s.emitOwnerEvent(ownerSessionId, { type: 'turn/start', data: { turn: 921 } });
    s.emitOwnerEvent(ownerSessionId, {
      type: 'user/message',
      data: { id: 'u-921', source: { kind: 'user', rpcId: boundarySteerReqId } },
    });
    s.emitOwnerEvent(ownerSessionId, {
      type: 'assistant/message',
      data: {
        turn: 921,
        step: 1,
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: '刚才停在第一步，还没扫后面的群。' }],
        },
      },
    });
    s.emitOwnerEvent(ownerSessionId, {
      type: 'turn/end',
      data: { turn: 921, reason: { kind: 'completed' } },
    });

    for (
      let i = 0;
      i < 60 &&
      s.sentTransportInputs.filter((m) => m.reason === 'owner_session_reply').length < 2;
      i += 1
    ) {
      await delay(10);
    }
    const replies = s.sentTransportInputs
      .filter((m) => m.reason === 'owner_session_reply')
      .map((m) => m.text);
    assert.deepEqual(replies, ['好，已经停下来了。', '刚才停在第一步，还没扫后面的群。']);
    assert.equal(s.committed.filter((c) => c.text === '好，已经停下来了。').length, 1);
    assert.equal(
      s.committed.filter((c) => c.text === '刚才停在第一步，还没扫后面的群。').length,
      1,
    );
    assert.equal(s.alerts.length, 0);
    assert.equal(s.router.ownerSession.getActiveRunId(), null);
  });

  it('z3. Busy exact recurring memo direct-send + deferred receipt + follow-up 喝过了 + busy window memo defer', async (t) => {
    const s = createLongTaskClosedLoopStack(t, {
      initialIso: '2026-12-21T14:55:00+08:00',
      ownerDebounceMs: 0,
      ownerLivenessPollMs: 5_000,
      ownerProgressFirstDelayMs: 5_000,
    });

    const ownerSessionId = await s.router.ownerSession.ensureSession();
    assert.ok(ownerSessionId);
    const liveOwnerRev = s.auto.settings().ownerRevision;

    const exactPlan = s.engine.createPlan({
      roomKey: `wechat:${OWNER_ID}`,
      targetChatId: OWNER_ID,
      intent: 'explicit',
      title: '喝水',
      basis: '每天 15:00 提醒主人喝水',
      scheduleKind: 'daily',
      timeMode: 'exact',
      timezone: 'Asia/Shanghai',
      rule: { targetLocal: '15:00', graceMinutes: 15 },
    });
    const exactOcc1 = exactPlan.occurrence!;

    const windowMemo = s.engine.createMemo({
      kind: 'time_nudge',
      intent: 'explicit',
      timeMode: 'window',
      roomKey: `wechat:${OWNER_ID}`,
      targetChatId: OWNER_ID,
      title: '整理桌面',
      basis: '下午有空提醒主人整理桌面',
      windowStart: '2026-12-21T15:00:00+08:00',
      windowEnd: '2026-12-21T15:30:00+08:00',
      expiresAt: '2026-12-21T15:45:00+08:00',
    });
    s.engine.store.updateMemoSchedule(windowMemo.id, {
      nextCheckAt: '2026-12-21T15:00:00+08:00',
      now: new Date(s.getNowMs()),
    });

    await s.hub.dispatchAdminWechatMessage({
      session: OWNER_ID,
      senderId: OWNER_ID,
      text: '帮我核对一下本月的账单汇总',
      seq: 1,
    });
    for (let i = 0; i < 40 && s.promptRecords.length < 1; i += 1) {
      await delay(5);
    }
    const req1 = s.promptRecords[0]!.requestId;
    s.setDshRunning(true);
    s.setEventPages([
      {
        records: [
          {
            type: 'event',
            event: { seq: 1, type: 'turn/start', time: 1, data: { turn: 930 } },
          },
          {
            type: 'event',
            event: {
              seq: 2,
              type: 'user/message',
              time: 2,
              data: { id: 'u-930', source: { kind: 'user', rpcId: req1 } },
            },
          },
        ],
        hasMore: false,
        cursor: 10,
      },
    ]);
    s.emitOwnerEvent(ownerSessionId, { type: 'turn/start', data: { turn: 930 } });
    s.emitOwnerEvent(ownerSessionId, {
      type: 'user/message',
      data: { id: 'u-930', source: { kind: 'user', rpcId: req1 } },
    });

    s.setNowIso('2026-12-21T15:00:00+08:00');
    const busyTick = await s.engine.tick();

    const exactRes = busyTick.results.find((r) => r.memoId === exactOcc1.id);
    assert.equal(exactRes?.action, 'fired');
    const settledExactOcc1 = s.engine.store.getMemo(exactOcc1.id)!;
    assert.equal(settledExactOcc1.status, 'fired');
    assert.equal(settledExactOcc1.deliveryStatus, 'sent');
    const exactOcc2 = s.engine.store.getActiveOccurrenceForPlan(exactPlan.plan.id);
    assert.ok(exactOcc2);
    assert.equal(exactOcc2.occurrenceSeq, 2);
    assert.equal(exactOcc2.targetAt, '2026-12-22T07:00:00.000Z');

    assert.equal(s.committed.length, 1);
    assert.equal(s.committed[0]!.session, OWNER_ID);
    assert.equal(s.committed[0]!.text, '到点啦，记得喝水。');
    assert.equal(s.sentTransportInputs.length, 1);
    assert.equal(s.sentTransportInputs[0]!.requireOwnerId, OWNER_ID);
    assert.equal(s.sentTransportInputs[0]!.ownerRevision, liveOwnerRev);
    assert.equal(s.sentTransportInputs[0]!.memoRef?.memoId, exactOcc1.id);
    assert.equal(s.sentTransportInputs[0]!.memoRef?.planId, exactPlan.plan.id);
    assert.equal(s.sentTransportInputs[0]!.memoRef?.occurrenceSeq, 1);
    assert.equal(s.ownerInjectedTexts.length, 0);
    assert.equal(s.ownerReceiptSinkCalls.length, 0);

    const windowRes = busyTick.results.find((r) => r.memoId === windowMemo.id);
    assert.equal(windowRes?.action, 'deferred');
    assert.equal(windowRes?.status, 'active');
    assert.equal(windowRes?.reason, 'owner_session_busy');
    const windowAfterBusy = s.engine.store.getMemo(windowMemo.id)!;
    assert.equal(windowAfterBusy.status, 'active');
    assert.equal(windowAfterBusy.reasonCode, 'owner_session_busy');
    assert.equal(s.engine.asWatchSource().health?.().consecutiveErrors, 0);

    s.setDshRunning(false);
    s.emitOwnerEvent(ownerSessionId, {
      type: 'assistant/message',
      data: {
        turn: 930,
        step: 1,
        message: { role: 'assistant', content: [{ type: 'text', text: '账单核对完了，没有漏项。' }] },
      },
    });
    s.emitOwnerEvent(ownerSessionId, {
      type: 'turn/end',
      data: { turn: 930, reason: { kind: 'completed' } },
    });

    for (let i = 0; i < 60 && (s.committed.length < 2 || s.ownerInjectedTexts.length < 1); i += 1) {
      await delay(10);
    }
    assert.equal(s.committed.length, 2);
    assert.equal(s.committed[1]!.text, '账单核对完了，没有漏项。');
    assert.equal(s.ownerInjectedTexts.length, 1);
    assert.match(s.ownerInjectedTexts[0]!, /到点啦，记得喝水。/);

    await s.hub.dispatchAdminWechatMessage({
      session: OWNER_ID,
      senderId: OWNER_ID,
      text: '喝过了',
      seq: 2,
    });
    for (let i = 0; i < 40 && s.promptRecords.length < 2; i += 1) {
      await delay(5);
    }
    const followUpPrompt = s.promptRecords[1]!;
    assert.equal(followUpPrompt.sessionId, ownerSessionId);
    assert.equal(followUpPrompt.text, '喝过了');
    assert.equal(
      followUpPrompt.historySnapshot.some((line) => line.includes('到点啦，记得喝水。')),
      true,
    );

    s.setDshCursor(12);
    s.setEventPages([
      {
        records: [
          {
            type: 'event',
            event: { seq: 11, type: 'turn/start', time: 11, data: { turn: 931 } },
          },
          {
            type: 'event',
            event: {
              seq: 12,
              type: 'user/message',
              time: 12,
              data: { id: 'u-931', source: { kind: 'user', rpcId: followUpPrompt.requestId } },
            },
          },
        ],
        hasMore: false,
        cursor: 12,
      },
    ]);
    s.emitOwnerEvent(ownerSessionId, { type: 'turn/start', data: { turn: 931 } });
    s.emitOwnerEvent(ownerSessionId, {
      type: 'user/message',
      data: { id: 'u-931', source: { kind: 'user', rpcId: followUpPrompt.requestId } },
    });
    s.emitOwnerEvent(ownerSessionId, {
      type: 'assistant/message',
      data: {
        turn: 931,
        step: 1,
        message: { role: 'assistant', content: [{ type: 'text', text: '好嘞，记下你刚喝过水了。' }] },
      },
    });
    s.emitOwnerEvent(ownerSessionId, {
      type: 'turn/end',
      data: { turn: 931, reason: { kind: 'completed' } },
    });

    for (let i = 0; i < 60 && s.committed.length < 3; i += 1) {
      await delay(10);
    }
    assert.equal(s.committed[2]!.text, '好嘞，记下你刚喝过水了。');
    assert.equal(s.engine.store.getActiveOccurrenceForPlan(exactPlan.plan.id)?.occurrenceSeq, 2);
    assert.equal(s.alerts.length, 0);
  });

  it('z4. Lost turn/end recovery via events() delivers exact completed reply once via real wxarc', async (t) => {
    const s = createLongTaskClosedLoopStack(t, {
      initialIso: '2026-12-21T15:30:00+08:00',
      ownerDebounceMs: 0,
      ownerLivenessPollMs: 25,
      ownerIdleRecheckMs: 15,
      ownerProgressFirstDelayMs: 5_000,
    });

    const ownerSessionId = await s.router.ownerSession.ensureSession();
    assert.ok(ownerSessionId);

    await s.hub.dispatchAdminWechatMessage({
      session: OWNER_ID,
      senderId: OWNER_ID,
      text: '帮我汇总一下今天的发布状态',
      seq: 1,
    });
    for (let i = 0; i < 40 && s.promptRecords.length < 1; i += 1) {
      await delay(5);
    }
    const req1 = s.promptRecords[0]!.requestId;

    s.setDshRunning(true);
    s.setEventPages([
      {
        records: [
          {
            type: 'event',
            event: {
              seq: 88,
              type: 'assistant/message',
              time: 1797838201000,
              data: {
                turn: 940,
                step: 2,
                message: {
                  role: 'assistant',
                  content: [{ type: 'text', text: '今天三个服务全部发布完成，无告警。' }],
                },
              },
            },
          },
          {
            type: 'event',
            event: {
              seq: 89,
              type: 'turn/end',
              time: 1797838202000,
              data: { turn: 940, reason: { kind: 'completed' } },
            },
          },
        ],
        hasMore: true,
        cursor: 89,
      },
      {
        records: [
          {
            type: 'event',
            event: {
              seq: 80,
              type: 'turn/start',
              time: 1797838200000,
              data: { turn: 940 },
            },
          },
          {
            type: 'event',
            event: {
              seq: 81,
              type: 'user/message',
              time: 1797838200500,
              data: { id: 'u-940', source: { kind: 'user', rpcId: req1 } },
            },
          },
        ],
        hasMore: false,
        cursor: 89,
      },
    ]);
    s.setDshCursor(89);
    s.setDshRunning(false);

    for (let i = 0; i < 80 && s.committed.length < 1; i += 1) {
      await delay(10);
    }
    assert.equal(s.committed.length, 1);
    assert.equal(s.committed[0]!.session, OWNER_ID);
    assert.equal(s.committed[0]!.text, '今天三个服务全部发布完成，无告警。');
    assert.equal(s.sentTransportInputs.length, 1);
    assert.equal(s.sentTransportInputs[0]!.reason, 'owner_session_reply');
    assert.equal(s.router.ownerSession.getActiveRunId(), null);
    assert.equal(s.alerts.length, 0);
    assert.equal(s.getEventRequests().length, 2);
    assert.equal(s.getEventRequests()[0]!.throughSeq, 89);
    assert.equal(s.getEventRequests()[0]!.beforeSeq, undefined);
    assert.equal(s.getEventRequests()[1]!.throughSeq, 89);
    assert.equal(s.getEventRequests()[1]!.beforeSeq, 88);

    await delay(80);
    assert.equal(s.committed.length, 1);
  });

  it('z5. Pass-28 P0-28-1: real wxarc transport and Automation exclude router-owner-alert: from auto-receipt so Router pre-lookup binding blocks S2 creation and stale receiptKeys', async (t) => {
    const scenarios = [
      'clear_during_lookup',
      'swap_owner_during_lookup',
      'clear_during_send',
      'first_start_no_session',
      'normal_outbound_receipt',
    ] as const;

    for (const scenario of scenarios) {
      const rootDir = mkdtempSync(join(tmpdir(), `p28-alert-${scenario}-`));
      const wxDir = join(rootDir, 'wxarc');
      const routerHome = join(rootDir, 'router');
      const hub = applyHub({}, { inMemory: true, tickIntervalMs: 0 });
      const routerDb = openRouterDb({ inMemory: true });
      const wxStore = new Store(wxDir);

      const ownerA = 'wxid_owner_a4';
      const ownerB = 'wxid_owner_b5';
      const nowMs = Date.parse('2026-12-21T16:00:00+08:00');
      const committed: Array<{ session: string; text: string }> = [];
      const ownerReceiptSinkCalls: Array<{ session: string; text: string; key: string }> = [];
      const createdSessions: string[] = [];
      const injectedSessions: Array<{ sessionId: string; text: string }> = [];
      let ensureSessionCalls = 0;
      let clearDuringSendArmed = false;

      const personas = {
        get: () => ({ id: 'p1', name: '测试人格', revision: 1 }),
        ready: () => ({ id: 'p1', name: '测试人格', revision: 1 }),
        defaultId: () => 'p1',
      } as any;

      let routerRef: ReturnType<typeof createRouterRuntime> | null = null;

      const auto = new Automation({
        store: wxStore as any,
        listener: { status: () => ({ healthy: true }), wechatRoot: join(rootDir, 'wxid_bot_root') },
        personas,
        cua: {
          prepare: async (job: Record<string, any>) => {
            const session = String(job.session ?? job.event?.session ?? '');
            const text = String(job.decision?.text ?? job.text ?? '');
            if (clearDuringSendArmed && routerRef) {
              clearDuringSendArmed = false;
              (
                routerRef.ownerSession as unknown as {
                  clearOwnerSessionBinding: (id?: string) => void;
                }
              ).clearOwnerSessionBinding('sess-p28-alert-1');
            }
            const commitFn: any = async (
              _signal?: AbortSignal,
              cb?: { onBeforeClick?: () => void },
            ) => {
              cb?.onBeforeClick?.();
              committed.push({ session, text });
              return { confirmed: true, detail: 'ok' };
            };
            commitFn.supportsBeforeClickCallback = true;
            commitFn.discard = async () => {};
            return commitFn;
          },
        },
        wxarcHome: wxDir,
        now: () => nowMs,
        proactiveRetryDelaysMs: [0],
        resolveTarget: async (ev: Record<string, any>) => {
          const session = String(ev.session || '');
          return {
            kind: 'text',
            sourceId: session,
            title: session,
            search: session,
            wechatId: session,
            route: 'dm',
            uniqueTitle: true,
          };
        },
        enrich: async (ev: any) => ev,
        identify: async (ev: any) => ev,
      });

      auto.save(
        {
          ...auto.settings().policy,
          enabled: true,
          allChats: true,
          mode: 'send',
          provider: 'test',
          model: 'test',
          ownId: BOT_ID,
          instructions: '自然简短回复',
          personaId: 'p1',
          controllerId: ownerA,
        },
        auto.settings().revision,
      );

      auto.ownerReceiptSink = async (session, text, key) => {
        ownerReceiptSinkCalls.push({ session, text, key });
        return hub.injectOwnerReceipt(session, text, key);
      };

      const wxBridge = createWxarcBridge({
        automation: auto,
        listener: { status: () => ({ healthy: true }) },
      });

      const transport = createWechatTransport({
        hub,
        cordisBridge: wxBridge,
        config: { mode: 'cordis' },
      });

      let mutateOnNextStatus = false;
      const origStatus = transport.status.bind(transport);
      transport.status = async () => {
        if (mutateOnNextStatus && routerRef) {
          mutateOnNextStatus = false;
          if (scenario === 'clear_during_lookup') {
            (
              routerRef.ownerSession as unknown as {
                clearOwnerSessionBinding: (id?: string) => void;
              }
            ).clearOwnerSessionBinding('sess-p28-alert-1');
          } else if (scenario === 'swap_owner_during_lookup') {
            auto.save(
              {
                ...auto.settings().policy,
                controllerId: ownerB,
              },
              auto.settings().revision,
            );
          }
        }
        return origStatus();
      };

      hub.registerWechatTransport(transport);

      const agentsById = new Map<string, { id: string; session: { id: string }; inject: (raw: unknown) => Promise<void> }>();
      const makeAgent = (sessionId: string) => {
        const existing = agentsById.get(sessionId);
        if (existing) return existing;
        const created = {
          id: sessionId,
          session: { id: sessionId },
          inject: async (raw: unknown) => {
            const msg = (raw && typeof raw === 'object' ? raw : {}) as Record<string, any>;
            const text =
              (msg.content as Array<{ text?: string }>)?.map((p) => p.text ?? '').join('\n') ?? '';
            injectedSessions.push({ sessionId, text });
          },
        };
        agentsById.set(sessionId, created);
        return created;
      };

      let sessionSeq = 0;
      const router = createRouterRuntime({
        hub,
        db: routerDb,
        homeDir: routerHome,
        llm: null,
        ownerDebounceMs: 0,
        ctx: {
          on: () => () => {},
          workspaceController: {
            create: async () => ({ workspace: { workspaceId: 'ws-p28-alert' } }),
          },
          sessionController: {
            create: async () => {
              sessionSeq += 1;
              const id = `sess-p28-alert-${sessionSeq}`;
              createdSessions.push(id);
              makeAgent(id);
              return { sessionId: id };
            },
            resolveAgent: async (sessionId: string) =>
              agentsById.has(sessionId)
                ? { agent: agentsById.get(sessionId) }
                : { error: { code: 'session/not-found' } },
          },
          agents: {
            withoutInitiator: <T>(fn: () => T): T => fn(),
            get: (id: string) => agentsById.get(id),
          },
        },
      });
      routerRef = router;

      try {
        if (scenario !== 'first_start_no_session') {
          const s1 = await router.ownerSession.ensureSession();
          assert.equal(s1, 'sess-p28-alert-1', scenario);
          assert.deepEqual(createdSessions, ['sess-p28-alert-1'], scenario);
        }

        const origEnsure = router.ownerSession.ensureSession.bind(router.ownerSession);
        router.ownerSession.ensureSession = async (opts) => {
          ensureSessionCalls += 1;
          return origEnsure(opts);
        };

        const receiptKeys = (
          router.ownerSession as unknown as { receiptKeys: Map<string, Promise<boolean>> }
        ).receiptKeys;

        if (scenario === 'normal_outbound_receipt') {
          const res = await transport.send({
            chatId: ownerA,
            text: '普通主动通知内容',
            idempotencyKey: 'manual-proactive:1',
            mode: 'send',
            reason: 'manual',
          });
          assert.equal(res.status, 'sent', scenario);
          assert.equal(committed.length, 1, scenario);
          assert.equal(ownerReceiptSinkCalls.length, 0, scenario);
          assert.equal(injectedSessions.length, 1, scenario);
          assert.equal(injectedSessions[0]!.sessionId, 'sess-p28-alert-1', scenario);
          assert.match(injectedSessions[0]!.text, /普通主动通知内容/, scenario);
        } else {
          if (scenario === 'clear_during_lookup' || scenario === 'swap_owner_during_lookup') {
            mutateOnNextStatus = true;
          } else if (scenario === 'clear_during_send') {
            clearDuringSendArmed = true;
          }

          await hub.emitOwnerAlert({
            source: 'router',
            severity: 'error',
            code: 'p28_alert',
            title: '系统异常告警',
            message: '排查通知',
            dedupeKey: `p28-alert-${scenario}`,
          });

          assert.equal(committed.length, 1, `${scenario} sends alert once`);
          assert.equal(
            committed[0]!.session,
            scenario === 'swap_owner_during_lookup' ? ownerB : ownerA,
            `${scenario} target owner`,
          );
          assert.equal(ownerReceiptSinkCalls.length, 0, `${scenario} wxarc auto-receipt excluded`);

          if (scenario === 'first_start_no_session') {
            assert.equal(ensureSessionCalls, 1, `${scenario} creates S1 on first start`);
            assert.deepEqual(createdSessions, ['sess-p28-alert-1'], scenario);
            assert.equal(injectedSessions.length, 1, scenario);
            assert.equal(injectedSessions[0]!.sessionId, 'sess-p28-alert-1', scenario);
            assert.equal(receiptKeys.size, 1, scenario);
          } else {
            assert.equal(ensureSessionCalls, 0, `${scenario} ensureSession must be 0`);
            assert.deepEqual(createdSessions, ['sess-p28-alert-1'], `${scenario} create S2 must be 0`);
            assert.deepEqual(injectedSessions, [], `${scenario} inject S2 must be 0`);
            assert.equal(receiptKeys.size, 0, `${scenario} stale receiptKeys must be 0`);
          }

          await hub.emitOwnerAlert({
            source: 'router',
            severity: 'error',
            code: 'p28_alert',
            title: '系统异常告警',
            message: '排查通知',
            dedupeKey: `p28-alert-${scenario}`,
          });
          assert.equal(committed.length, 1, `${scenario} alert send dedupe preserved`);
        }
      } finally {
        router.dispose();
        await auto.close();
        wxStore.close();
        routerDb.close();
        rmSync(rootDir, { recursive: true, force: true });
      }
    }
    void t;
  });

  it('z6. Pass-29 P0-29-3: single authoritative receipt owner and rejected-key tombstone block S2 creation and stale receipts for normal proactive sends and approval notices', async (t) => {
    const scenarios = [
      'normal_ok',
      'normal_clear_during_lookup',
      'normal_clear_during_send',
      'normal_flip_a_b_a_during_lookup',
      'normal_pure_revision_bump_same_s1',
      'approval_ok',
      'approval_clear_during_lookup',
      'approval_clear_during_send',
      'approval_flip_a_b_a_during_lookup',
      'approval_pure_revision_bump_same_s1',
    ] as const;

    for (const scenario of scenarios) {
      const rootDir = mkdtempSync(join(tmpdir(), `p29-receipt-${scenario}-`));
      const wxDir = join(rootDir, 'wxarc');
      const routerHome = join(rootDir, 'router');
      const hub = applyHub({}, { inMemory: true, tickIntervalMs: 0 });
      const routerDb = openRouterDb({ inMemory: true });
      const wxStore = new Store(wxDir);

      const ownerA = 'wxid_owner_p29_a';
      const ownerB = 'wxid_owner_p29_b';
      const nowMs = Date.parse('2026-12-21T18:00:00+08:00');
      const committed: Array<{ session: string; text: string }> = [];
      const ownerReceiptSinkCalls: Array<{ session: string; text: string; key: string }> = [];
      const hubReceiptCalls: Array<{ session: string; text: string; key: string }> = [];
      const createdSessions: string[] = [];
      const injectedSessions: Array<{ sessionId: string; text: string }> = [];
      let ensureSessionCalls = 0;
      let clearDuringSendArmed = false;

      const personas = {
        get: () => ({ id: 'p1', name: '测试人格', revision: 1 }),
        ready: () => ({ id: 'p1', name: '测试人格', revision: 1 }),
        defaultId: () => 'p1',
      } as any;

      let routerRef: ReturnType<typeof createRouterRuntime> | null = null;

      const auto = new Automation({
        store: wxStore as any,
        listener: { status: () => ({ healthy: true }), wechatRoot: join(rootDir, 'wxid_bot_root') },
        personas,
        cua: {
          prepare: async (job: Record<string, any>) => {
            const session = String(job.session ?? job.event?.session ?? '');
            const text = String(job.decision?.text ?? job.text ?? '');
            if (clearDuringSendArmed && routerRef) {
              clearDuringSendArmed = false;
              (
                routerRef.ownerSession as unknown as {
                  clearOwnerSessionBinding: (id?: string) => void;
                }
              ).clearOwnerSessionBinding('sess-p29-receipt-1');
            }
            const commitFn: any = async (
              _signal?: AbortSignal,
              cb?: { onBeforeClick?: () => void },
            ) => {
              cb?.onBeforeClick?.();
              committed.push({ session, text });
              return { confirmed: true, detail: 'ok' };
            };
            commitFn.supportsBeforeClickCallback = true;
            commitFn.discard = async () => {};
            return commitFn;
          },
        },
        wxarcHome: wxDir,
        now: () => nowMs,
        proactiveRetryDelaysMs: [0],
        resolveTarget: async (ev: Record<string, any>) => {
          const session = String(ev.session || '');
          return {
            kind: 'text',
            sourceId: session,
            title: session,
            search: session,
            wechatId: session,
            route: 'dm',
            uniqueTitle: true,
          };
        },
        enrich: async (ev: any) => ev,
        identify: async (ev: any) => ev,
      });

      auto.save(
        {
          ...auto.settings().policy,
          enabled: true,
          allChats: true,
          mode: 'send',
          provider: 'test',
          model: 'test',
          ownId: BOT_ID,
          instructions: '自然简短回复',
          personaId: 'p1',
          controllerId: ownerA,
        },
        auto.settings().revision,
      );

      const origInjectOwnerReceipt = hub.injectOwnerReceipt.bind(hub);
      hub.injectOwnerReceipt = async (chatId, text, key, context) => {
        hubReceiptCalls.push({ session: chatId, text, key });
        return origInjectOwnerReceipt(chatId, text, key, context);
      };

      auto.ownerReceiptSink = async (session, text, key, context) => {
        ownerReceiptSinkCalls.push({ session, text, key });
        return hub.injectOwnerReceipt(session, text, key, context);
      };
      auto.captureOwnerReceiptContext = () => hub.captureOwnerReceiptContext?.() ?? null;

      const wxBridge = createWxarcBridge({
        automation: auto,
        listener: { status: () => ({ healthy: true }) },
      });

      const transport = createWechatTransport({
        hub,
        cordisBridge: wxBridge,
        config: { mode: 'cordis' },
      });

      let mutateStatusMode: 'none' | 'clear' | 'flip_aba' | 'pure_rev_bump_same_s1' = 'none';
      const origStatus = transport.status.bind(transport);
      transport.status = async () => {
        if (mutateStatusMode === 'clear' && routerRef) {
          mutateStatusMode = 'none';
          (
            routerRef.ownerSession as unknown as {
              clearOwnerSessionBinding: (id?: string) => void;
            }
          ).clearOwnerSessionBinding('sess-p29-receipt-1');
        } else if (mutateStatusMode === 'flip_aba' && routerRef) {
          mutateStatusMode = 'none';
          auto.save(
            {
              ...auto.settings().policy,
              controllerId: ownerB,
            },
            auto.settings().revision,
          );
          (
            routerRef.ownerSession as unknown as {
              clearOwnerSessionBinding: (id?: string) => void;
            }
          ).clearOwnerSessionBinding('sess-p29-receipt-1');
          const bStatus = await origStatus();
          auto.save(
            {
              ...auto.settings().policy,
              controllerId: ownerA,
            },
            auto.settings().revision,
          );
          return bStatus;
        } else if (mutateStatusMode === 'pure_rev_bump_same_s1') {
          mutateStatusMode = 'none';
          auto.save(
            {
              ...auto.settings().policy,
              controllerId: ownerB,
            },
            auto.settings().revision,
          );
          auto.save(
            {
              ...auto.settings().policy,
              controllerId: ownerA,
            },
            auto.settings().revision,
          );
          return origStatus();
        }
        return origStatus();
      };

      hub.registerWechatTransport(transport);

      const agentsById = new Map<
        string,
        { id: string; session: { id: string }; inject: (raw: unknown) => Promise<void> }
      >();
      const makeAgent = (sessionId: string) => {
        const existing = agentsById.get(sessionId);
        if (existing) return existing;
        const created = {
          id: sessionId,
          session: { id: sessionId },
          inject: async (raw: unknown) => {
            const msg = (raw && typeof raw === 'object' ? raw : {}) as Record<string, any>;
            const text =
              (msg.content as Array<{ text?: string }>)?.map((p) => p.text ?? '').join('\n') ?? '';
            injectedSessions.push({ sessionId, text });
          },
        };
        agentsById.set(sessionId, created);
        return created;
      };

      let sessionSeq = 0;
      const router = createRouterRuntime({
        hub,
        db: routerDb,
        homeDir: routerHome,
        llm: null,
        ownerDebounceMs: 0,
        ctx: {
          on: () => () => {},
          workspaceController: {
            create: async () => ({ workspace: { workspaceId: 'ws-p29-receipt' } }),
          },
          sessionController: {
            create: async () => {
              sessionSeq += 1;
              const id = `sess-p29-receipt-${sessionSeq}`;
              createdSessions.push(id);
              makeAgent(id);
              return { sessionId: id };
            },
            resolveAgent: async (sessionId: string) =>
              agentsById.has(sessionId)
                ? { agent: agentsById.get(sessionId) }
                : { error: { code: 'session/not-found' } },
          },
          agents: {
            withoutInitiator: <T>(fn: () => T): T => fn(),
            get: (id: string) => agentsById.get(id),
          },
        },
      });
      routerRef = router;

      try {
        const s1 = await router.ownerSession.ensureSession();
        assert.equal(s1, 'sess-p29-receipt-1', scenario);
        assert.deepEqual(createdSessions, ['sess-p29-receipt-1'], scenario);

        const origEnsure = router.ownerSession.ensureSession.bind(router.ownerSession);
        router.ownerSession.ensureSession = async (opts) => {
          ensureSessionCalls += 1;
          return origEnsure(opts);
        };

        const receiptKeys = (
          router.ownerSession as unknown as { receiptKeys: Map<string, Promise<boolean>> }
        ).receiptKeys;

        if (scenario.startsWith('normal_')) {
          if (scenario === 'normal_clear_during_lookup') {
            mutateStatusMode = 'clear';
          } else if (scenario === 'normal_clear_during_send') {
            clearDuringSendArmed = true;
          } else if (scenario === 'normal_flip_a_b_a_during_lookup') {
            mutateStatusMode = 'flip_aba';
          } else if (scenario === 'normal_pure_revision_bump_same_s1') {
            mutateStatusMode = 'pure_rev_bump_same_s1';
          }
          const key = `p29-normal:${scenario}`;
          const res = await transport.send({
            chatId: ownerA,
            text: '普通主动通知测试',
            idempotencyKey: key,
            mode: 'send',
            reason: 'manual',
          });
          assert.equal(res.status, 'sent', scenario);
          assert.equal(committed.length, 1, scenario);
          assert.equal(ownerReceiptSinkCalls.length, 0, `${scenario} single owner via transport`);
          assert.equal(hubReceiptCalls.length, 1, `${scenario} exactly 1 Hub receipt call`);

          if (scenario === 'normal_ok') {
            assert.equal(injectedSessions.length, 1, scenario);
            assert.equal(injectedSessions[0]!.sessionId, 'sess-p29-receipt-1', scenario);
            assert.match(injectedSessions[0]!.text, /普通主动通知测试/, scenario);

            const directRes = await auto.sendProactive({
              session: ownerA,
              text: '直接自动化发送测试',
              idempotencyKey: 'p29-direct-auto:1',
              mode: 'send',
              reason: 'manual',
            });
            assert.equal(directRes.status, 'sent', scenario);
            assert.equal(ownerReceiptSinkCalls.length, 1, `${scenario} direct sendProactive still uses ownerReceiptSink once`);
            assert.equal(injectedSessions.length, 2, scenario);
          } else {
            assert.equal(ensureSessionCalls, 0, `${scenario} ensureSession must be 0`);
            assert.deepEqual(createdSessions, ['sess-p29-receipt-1'], `${scenario} create S2 must be 0`);
            assert.deepEqual(injectedSessions, [], `${scenario} inject S2 must be 0`);
            assert.equal(receiptKeys.size, 0, `${scenario} stale receiptKeys must be 0`);

            const secondEntryOk = await hub.injectOwnerReceipt(ownerA, '普通主动通知测试', key);
            assert.equal(secondEntryOk, false, `${scenario} tombstoned key blocks 2nd entry`);
            assert.equal(ensureSessionCalls, 0, `${scenario} 2nd entry ensureSession must be 0`);
            assert.deepEqual(createdSessions, ['sess-p29-receipt-1'], `${scenario} 2nd entry create S2 must be 0`);
            assert.deepEqual(injectedSessions, [], `${scenario} 2nd entry inject S2 must be 0`);
            assert.equal(receiptKeys.size, 0, `${scenario} 2nd entry stale receiptKeys must be 0`);
          }
        } else {
          const approvalsInternal = router.approvals as unknown as {
            syncCurrentOwner: () => Promise<string>;
            dispatchWechatNotice: (row: Record<string, unknown>) => Promise<void>;
          };
          await approvalsInternal.syncCurrentOwner();

          const code = 'ABCDEF12';
          routerDb.db
            .prepare(
              "INSERT INTO router_approvals(code, run_id, session_id, call_id, tool, args, owner_id, status, notice_status, created_at, expires_at, detail, task_eligible, scope) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 'pending', ?, ?, '', 0, 'once')",
            )
            .run(
              code,
              'run-p29-approval',
              'sess-p29-receipt-1',
              'call-p29-1',
              'bash',
              JSON.stringify({ command: 'rm -rf /tmp/demo' }),
              ownerA,
              nowMs,
              nowMs + 60_000,
            );

          if (scenario === 'approval_clear_during_lookup') {
            mutateStatusMode = 'clear';
          } else if (scenario === 'approval_clear_during_send') {
            clearDuringSendArmed = true;
          } else if (scenario === 'approval_flip_a_b_a_during_lookup') {
            mutateStatusMode = 'flip_aba';
          } else if (scenario === 'approval_pure_revision_bump_same_s1') {
            mutateStatusMode = 'pure_rev_bump_same_s1';
          }

          await approvalsInternal.dispatchWechatNotice({
            code,
            run_id: 'run-p29-approval',
            session_id: 'sess-p29-receipt-1',
            call_id: 'call-p29-1',
            tool: 'bash',
            args: JSON.stringify({ command: 'rm -rf /tmp/demo' }),
            owner_id: ownerA,
            status: 'pending',
            notice_status: 'pending',
            created_at: nowMs,
            expires_at: nowMs + 60_000,
            decision_source: null,
            detail: '',
            notified_at: null,
            task_eligible: 0,
            scope: 'once',
          });

          assert.equal(committed.length, 1, `${scenario} approval notice sent once`);
          assert.equal(ownerReceiptSinkCalls.length, 0, `${scenario} wxarc auto-receipt excluded for router_approval_request`);
          assert.equal(hubReceiptCalls.length, 0, `${scenario} RouterApprovals owns approval receipt directly`);

          if (scenario === 'approval_ok') {
            assert.equal(injectedSessions.length, 1, scenario);
            assert.equal(injectedSessions[0]!.sessionId, 'sess-p29-receipt-1', scenario);
            assert.match(injectedSessions[0]!.text, /已发送操作确认请求/, scenario);
            assert.equal(injectedSessions[0]!.text.includes(code), false, `${scenario} code redacted`);
          } else {
            assert.equal(ensureSessionCalls, 0, `${scenario} ensureSession must be 0`);
            assert.deepEqual(createdSessions, ['sess-p29-receipt-1'], `${scenario} create S2 must be 0`);
            assert.deepEqual(injectedSessions, [], `${scenario} inject S2 must be 0`);
            assert.equal(receiptKeys.size, 0, `${scenario} stale receiptKeys must be 0`);

            const secondEntryOk = await hub.injectOwnerReceipt(
              ownerA,
              '已发送操作确认请求。',
              `router-approval:${code}`,
            );
            assert.equal(secondEntryOk, false, `${scenario} tombstoned approval key blocks 2nd entry`);
            assert.equal(ensureSessionCalls, 0, `${scenario} 2nd entry ensureSession must be 0`);
            assert.deepEqual(createdSessions, ['sess-p29-receipt-1'], `${scenario} 2nd entry create S2 must be 0`);
            assert.deepEqual(injectedSessions, [], `${scenario} 2nd entry inject S2 must be 0`);
            assert.equal(receiptKeys.size, 0, `${scenario} 2nd entry stale receiptKeys must be 0`);
          }
        }
      } finally {
        router.dispose();
        await auto.close();
        wxStore.close();
        routerDb.close();
        rmSync(rootDir, { recursive: true, force: true });
      }
    }
    void t;
  });

  it('z7. Pass-30 P0-30-2: direct Automation.sendProactive(), direct WxarcBridge.send(), and HTTP fallback capture pre-send S1 binding and block S2 creation/injection on clear or revoke', async (t) => {
    const cases = [
      { entry: 'direct_automation', mutation: 'clear' },
      { entry: 'direct_bridge', mutation: 'clear' },
      { entry: 'http_no_local_hub', mutation: 'clear' },
      { entry: 'direct_automation', mutation: 'revoke_recover_s2' },
      { entry: 'direct_bridge', mutation: 'revoke_recover_s2' },
    ] as const;

    for (const tc of cases) {
      const label = `${tc.entry}:${tc.mutation}`;
      const rootDir = mkdtempSync(join(tmpdir(), `p30-2-${tc.entry}-${tc.mutation}-`));
      const wxDir = join(rootDir, 'wxarc');
      const routerHome = join(rootDir, 'router');
      const hub = applyHub({}, { inMemory: true, tickIntervalMs: 0 });
      const routerDb = openRouterDb({ inMemory: true });
      const wxStore = new Store(wxDir);
      const ownerA = 'wxid_owner_p30_2';
      const nowMs = Date.parse('2026-12-21T18:00:00+08:00');
      const createdSessions: string[] = [];
      const injectedSessions: Array<{ sessionId: string; text: string }> = [];
      let ensureSessionCalls = 0;
      let routerRef: ReturnType<typeof createRouterRuntime> | null = null;
      let armedMutation: 'none' | 'clear' | 'revoke_recover_s2' = 'none';

      const personas = {
        get: () => ({ id: 'p1', name: '测试人格', revision: 1 }),
        ready: () => ({ id: 'p1', name: '测试人格', revision: 1 }),
        defaultId: () => 'p1',
      } as any;

      const auto = new Automation({
        store: wxStore as any,
        listener: { status: () => ({ healthy: true }), wechatRoot: join(rootDir, 'wxid_bot_root') },
        personas,
        cua: {
          prepare: async () => {
            if (armedMutation === 'clear' && routerRef) {
              armedMutation = 'none';
              (
                routerRef.ownerSession as unknown as {
                  clearOwnerSessionBinding: (id?: string) => void;
                }
              ).clearOwnerSessionBinding('sess-p30-2-1');
            } else if (armedMutation === 'revoke_recover_s2' && routerRef) {
              armedMutation = 'none';
              hub.revokeSessionPrincipal!('sess-p30-2-1');
              await routerRef.ownerSession.ensureSession({ forceResolve: true });
            }
            const commitFn: any = async (
              _signal?: AbortSignal,
              cb?: { onBeforeClick?: () => void },
            ) => {
              cb?.onBeforeClick?.();
              return { confirmed: true, detail: 'ok' };
            };
            commitFn.supportsBeforeClickCallback = true;
            commitFn.discard = async () => {};
            return commitFn;
          },
        },
        wxarcHome: wxDir,
        now: () => nowMs,
        proactiveRetryDelaysMs: [0],
        resolveTarget: async (ev: Record<string, any>) => ({
          kind: 'text',
          sourceId: String(ev.session || ''),
          title: String(ev.session || ''),
          search: String(ev.session || ''),
          wechatId: String(ev.session || ''),
          route: 'dm',
          uniqueTitle: true,
        }),
        enrich: async (ev: any) => ev,
        identify: async (ev: any) => ev,
      });

      auto.save(
        {
          ...auto.settings().policy,
          enabled: true,
          allChats: true,
          mode: 'send',
          provider: 'test',
          model: 'test',
          ownId: BOT_ID,
          instructions: '自然简短回复',
          personaId: 'p1',
          controllerId: ownerA,
        },
        auto.settings().revision,
      );

      auto.ownerReceiptSink = (session, text, key, context) =>
        hub.injectOwnerReceipt!(session, text, key, context);
      auto.captureOwnerReceiptContext = () => hub.captureOwnerReceiptContext?.() ?? null;

      const wxBridge = createWxarcBridge({
        automation: auto,
        listener: { status: () => ({ healthy: true }) },
      });

      const localTransport = createWechatTransport({
        hub,
        cordisBridge: wxBridge,
        config: { mode: 'cordis' },
      });
      hub.registerWechatTransport(localTransport);

      const agentsById = new Map<
        string,
        { id: string; session: { id: string }; inject: (raw: unknown) => Promise<void> }
      >();
      let sessionSeq = 0;
      const router = createRouterRuntime({
        hub,
        db: routerDb,
        homeDir: routerHome,
        llm: null,
        ownerDebounceMs: 0,
        ctx: {
          on: () => () => {},
          workspaceController: {
            create: async () => ({ workspace: { workspaceId: 'ws-p30-2' } }),
          },
          sessionController: {
            create: async () => {
              sessionSeq += 1;
              const id = `sess-p30-2-${sessionSeq}`;
              createdSessions.push(id);
              agentsById.set(id, {
                id,
                session: { id },
                inject: async (raw: unknown) => {
                  const msg = (raw && typeof raw === 'object' ? raw : {}) as Record<string, any>;
                  const text =
                    (msg.content as Array<{ text?: string }>)
                      ?.map((p) => p.text ?? '')
                      .join('\n') ?? '';
                  injectedSessions.push({ sessionId: id, text });
                },
              });
              return { sessionId: id };
            },
            resolveAgent: async (sessionId: string) =>
              agentsById.has(sessionId)
                ? { agent: agentsById.get(sessionId) }
                : { error: { code: 'session/not-found' } },
          },
          agents: {
            withoutInitiator: <T>(fn: () => T): T => fn(),
            get: (id: string) => agentsById.get(id),
          },
        },
      });
      routerRef = router;

      try {
        const s1 = await router.ownerSession.ensureSession();
        assert.equal(s1, 'sess-p30-2-1', label);

        const origEnsure = router.ownerSession.ensureSession.bind(router.ownerSession);
        if (tc.mutation === 'clear') {
          router.ownerSession.ensureSession = async (opts) => {
            ensureSessionCalls += 1;
            return origEnsure(opts);
          };
        }

        const key = `p30-2:${label}`;
        armedMutation = tc.mutation;

        if (tc.entry === 'direct_automation') {
          const res = await auto.sendProactive({
            session: ownerA,
            text: '直发主动消息测试',
            idempotencyKey: key,
            mode: 'send',
            reason: 'manual',
          });
          assert.equal(res.status, 'sent', label);
        } else if (tc.entry === 'direct_bridge') {
          const res = await wxBridge.send({
            chatId: ownerA,
            text: 'Bridge 直发主动消息测试',
            idempotencyKey: key,
            mode: 'send',
            reason: 'manual',
          });
          assert.equal(res.status, 'sent', label);
        } else {
          const httpTransport = createWechatTransport({
            config: {
              mode: 'http',
              remoteBaseUrl: 'http://127.0.0.1:18799',
              bridgeToken: 'tok-p30-2',
            },
            fetchImpl: async (_url, init) => {
              const payload = JSON.parse(String(init?.body ?? '{}')) as Record<string, any>;
              const res = await wxBridge.send({
                chatId: String(payload.chatId || ''),
                text: payload.text as string | string[],
                idempotencyKey: String(payload.idempotencyKey || ''),
                mode: payload.mode === 'draft' ? 'draft' : 'send',
                reason: typeof payload.reason === 'string' ? payload.reason : undefined,
                skipOwnerReceipt: payload.skipOwnerReceipt === true,
              });
              return new Response(JSON.stringify(res), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              });
            },
          });
          const res = await httpTransport.send({
            chatId: ownerA,
            text: 'HTTP 无本地 Hub 直发测试',
            idempotencyKey: key,
            mode: 'send',
            reason: 'manual',
          });
          assert.equal(res.status, 'sent', label);
        }

        const receiptKeys = (
          router.ownerSession as unknown as { receiptKeys: Map<string, Promise<boolean>> }
        ).receiptKeys;

        if (tc.mutation === 'clear') {
          assert.equal(ensureSessionCalls, 0, `${label} ensureSession must be 0`);
          assert.deepEqual(createdSessions, ['sess-p30-2-1'], `${label} create S2 must be 0`);
        } else {
          assert.deepEqual(createdSessions, ['sess-p30-2-1', 'sess-p30-2-2'], label);
        }
        assert.deepEqual(injectedSessions, [], `${label} inject S2 must be 0`);
        assert.equal(receiptKeys.size, 0, `${label} stale receiptKeys must be 0`);
        assert.equal(
          router.ownerSession.isOutboundReceiptKeyRejected(key),
          true,
          `${label} rejected key tombstoned`,
        );

        const secondOk = await hub.injectOwnerReceipt!(ownerA, '重试旧回执', key);
        assert.equal(secondOk, false, `${label} 2nd entry blocked`);
        assert.deepEqual(injectedSessions, [], `${label} 2nd entry inject S2 must be 0`);
      } finally {
        router.dispose();
        await auto.close();
        wxStore.close();
        routerDb.close();
        rmSync(rootDir, { recursive: true, force: true });
      }
    }
    void t;
  });

  it('z8. Pass-30 P0-30-3: cross-channel memo pings have single authoritative receipt owner and same-key retries pin original pre-send binding across transient failures', async (t) => {
    const crossChannelScenarios = [
      'normal_sink',
      'normal_transport_fallback',
      'clear_during_pre_send_status',
      'clear_during_send_transient_lookup',
      'revoke_recover_s2_transient_lookup',
      'flip_aba_same_s1_transient_lookup',
    ] as const;

    for (const scenario of crossChannelScenarios) {
      const rootDir = mkdtempSync(join(tmpdir(), `p30-3-memo-${scenario}-`));
      const wxDir = join(rootDir, 'wxarc');
      const routerHome = join(rootDir, 'router');
      const hub = applyHub({}, { inMemory: true, tickIntervalMs: 0 });
      const routerDb = openRouterDb({ inMemory: true });
      const wxStore = new Store(wxDir);
      const ownerA = 'wxid_owner_p30_3_a';
      const ownerB = 'wxid_owner_p30_3_b';
      const nowMs = Date.parse('2026-12-21T15:00:00+08:00');
      const hubReceiptCalls: Array<{ chatId: string; key: string }> = [];
      const createdSessions: string[] = [];
      const injectedSessions: Array<{ sessionId: string; text: string }> = [];
      let routerRef: ReturnType<typeof createRouterRuntime> | null = null;
      let statusAction: 'none' | 'clear_on_pre_send' | 'fail_once_receipt' = 'none';
      let sendAction: 'none' | 'clear' | 'revoke_recover_s2' | 'flip_aba' = 'none';

      const personas = {
        get: () => ({ id: 'p1', name: '测试人格', revision: 1 }),
        ready: () => ({ id: 'p1', name: '测试人格', revision: 1 }),
        defaultId: () => 'p1',
      } as any;

      const auto = new Automation({
        store: wxStore as any,
        listener: { status: () => ({ healthy: true }), wechatRoot: join(rootDir, 'wxid_bot_root') },
        personas,
        cua: {
          prepare: async () => {
            if (sendAction === 'clear' && routerRef) {
              sendAction = 'none';
              (
                routerRef.ownerSession as unknown as {
                  clearOwnerSessionBinding: (id?: string) => void;
                }
              ).clearOwnerSessionBinding('sess-p30-3-1');
            } else if (sendAction === 'revoke_recover_s2' && routerRef) {
              sendAction = 'none';
              hub.revokeSessionPrincipal!('sess-p30-3-1');
              await routerRef.ownerSession.ensureSession({ forceResolve: true });
            }
            const commitFn: any = async (
              _signal?: AbortSignal,
              cb?: { onBeforeClick?: () => void },
            ) => {
              cb?.onBeforeClick?.();
              if (sendAction === 'flip_aba') {
                sendAction = 'none';
                auto.save(
                  { ...auto.settings().policy, controllerId: ownerB },
                  auto.settings().revision,
                );
                auto.save(
                  { ...auto.settings().policy, controllerId: ownerA },
                  auto.settings().revision,
                );
              }
              return { confirmed: true, detail: 'ok' };
            };
            commitFn.supportsBeforeClickCallback = true;
            commitFn.discard = async () => {};
            return commitFn;
          },
        },
        wxarcHome: wxDir,
        now: () => nowMs,
        proactiveRetryDelaysMs: [0],
        resolveTarget: async (ev: Record<string, any>) => ({
          kind: 'text',
          sourceId: String(ev.session || ''),
          title: String(ev.session || ''),
          search: String(ev.session || ''),
          wechatId: String(ev.session || ''),
          route: 'dm',
          uniqueTitle: true,
        }),
        enrich: async (ev: any) => ev,
        identify: async (ev: any) => ev,
      });

      auto.save(
        {
          ...auto.settings().policy,
          enabled: true,
          allChats: true,
          mode: 'send',
          provider: 'test',
          model: 'test',
          ownId: BOT_ID,
          instructions: '自然简短回复',
          personaId: 'p1',
          controllerId: ownerA,
        },
        auto.settings().revision,
      );

      const origInjectOwnerReceipt = hub.injectOwnerReceipt!.bind(hub);
      hub.injectOwnerReceipt = async (chatId, text, key, context) => {
        hubReceiptCalls.push({ chatId, key });
        return origInjectOwnerReceipt(chatId, text, key, context);
      };
      auto.ownerReceiptSink = (session, text, key, context) =>
        hub.injectOwnerReceipt!(session, text, key, context);
      auto.captureOwnerReceiptContext = () => hub.captureOwnerReceiptContext?.() ?? null;

      const wxBridge = createWxarcBridge({
        automation: auto,
        listener: { status: () => ({ healthy: true }) },
      });
      const transport = createWechatTransport({
        hub,
        cordisBridge: wxBridge,
        config: { mode: 'cordis' },
      });

      const origStatus = transport.status.bind(transport);
      let receiptLookupPhase = false;
      transport.status = async () => {
        if (statusAction === 'clear_on_pre_send' && !receiptLookupPhase && routerRef) {
          statusAction = 'none';
          (
            routerRef.ownerSession as unknown as {
              clearOwnerSessionBinding: (id?: string) => void;
            }
          ).clearOwnerSessionBinding('sess-p30-3-1');
          return origStatus();
        }
        if (statusAction === 'fail_once_receipt' && receiptLookupPhase) {
          statusAction = 'none';
          return {
            ok: false,
            mode: 'cordis',
            healthy: false,
            detail: 'transient_lookup_error',
          };
        }
        return origStatus();
      };

      hub.registerWechatTransport(transport);
      if (scenario !== 'normal_transport_fallback') {
        hub.registerSink(
          createWechatSendSink({
            db: hub.db.db,
            transport,
            config: { requireApprovalByDefault: false },
          }),
        );
      }

      const agentsById = new Map<
        string,
        { id: string; session: { id: string }; inject: (raw: unknown) => Promise<void> }
      >();
      let sessionSeq = 0;
      const router = createRouterRuntime({
        hub,
        db: routerDb,
        homeDir: routerHome,
        llm: null,
        ownerDebounceMs: 0,
        ctx: {
          on: () => () => {},
          workspaceController: {
            create: async () => ({ workspace: { workspaceId: 'ws-p30-3' } }),
          },
          sessionController: {
            create: async () => {
              sessionSeq += 1;
              const id = `sess-p30-3-${sessionSeq}`;
              createdSessions.push(id);
              agentsById.set(id, {
                id,
                session: { id },
                inject: async (raw: unknown) => {
                  const msg = (raw && typeof raw === 'object' ? raw : {}) as Record<string, any>;
                  const text =
                    (msg.content as Array<{ text?: string }>)
                      ?.map((p) => p.text ?? '')
                      .join('\n') ?? '';
                  injectedSessions.push({ sessionId: id, text });
                },
              });
              return { sessionId: id };
            },
            resolveAgent: async (sessionId: string) =>
              agentsById.has(sessionId)
                ? { agent: agentsById.get(sessionId) }
                : { error: { code: 'session/not-found' } },
          },
          agents: {
            withoutInitiator: <T>(fn: () => T): T => fn(),
            get: (id: string) => agentsById.get(id),
          },
        },
      });
      routerRef = router;

      const engine = new MemoEngine({
        watcher: hub,
        web: {
          search: async () => ({
            results: [
              {
                title: 'Official release notes published',
                url: 'https://official.example.com/release-v2',
                snippet: 'Official v2 release is now live',
                publishedAt: '2026-12-21T06:00:00.000Z',
              },
            ],
          }),
        },
        logger: createSilentLogger(),
        now: () => new Date(nowMs),
      });

      try {
        const s1 = await router.ownerSession.ensureSession();
        assert.equal(s1, 'sess-p30-3-1', scenario);

        hub.registerSubscription({
          source: 'memo',
          threadKey: 'github:acme/demo#42',
          sessionId: 'worker-gh-42',
          owner: 'worker',
        });

        const memo = engine.createMemo({
          kind: 'long_watch',
          roomKey: 'github:acme/demo#42',
          title: '版本发布盯梢',
          basis: '盯官方发布公告',
          keywords: ['Official', 'release'],
          acceptCriteria: 'official release v2',
          officialDomains: ['official.example.com'],
          notifyWechatChatId: ownerA,
          intent: 'explicit',
          knownFactsUpdatedAt: '2026-12-20T00:00:00.000Z',
        });

        const origWrappedInject = hub.injectOwnerReceipt!;
        hub.injectOwnerReceipt = async (chatId, text, key, context) => {
          receiptLookupPhase = true;
          try {
            return await origWrappedInject(chatId, text, key, context);
          } finally {
            receiptLookupPhase = false;
          }
        };

        if (scenario === 'clear_during_pre_send_status') {
          statusAction = 'clear_on_pre_send';
        } else if (scenario === 'clear_during_send_transient_lookup') {
          sendAction = 'clear';
          statusAction = 'fail_once_receipt';
        } else if (scenario === 'revoke_recover_s2_transient_lookup') {
          sendAction = 'revoke_recover_s2';
          statusAction = 'fail_once_receipt';
        } else if (scenario === 'flip_aba_same_s1_transient_lookup') {
          sendAction = 'flip_aba';
          statusAction = 'fail_once_receipt';
        }

        await engine.checkNow(memo.id);

        assert.equal(
          hubReceiptCalls.length,
          1,
          `${scenario} must have exactly 1 Hub receipt owner call`,
        );

        const pingKey = `memo-ping:${memo.id}:${ownerA}`;
        const receiptKeys = (
          router.ownerSession as unknown as { receiptKeys: Map<string, Promise<boolean>> }
        ).receiptKeys;

        if (scenario === 'normal_sink' || scenario === 'normal_transport_fallback') {
          assert.equal(injectedSessions.length, 1, scenario);
          assert.equal(injectedSessions[0]!.sessionId, 'sess-p30-3-1', scenario);
          assert.match(injectedSessions[0]!.text, /版本发布盯梢/, scenario);
        } else {
          assert.deepEqual(injectedSessions, [], `${scenario} initial inject must be 0`);
          assert.equal(receiptKeys.size, 0, `${scenario} initial stale receiptKeys must be 0`);

          const retryOk = await hub.injectOwnerReceipt!(
            ownerA,
            '重试跨渠道提醒回执',
            pingKey,
          );
          assert.equal(retryOk, false, `${scenario} retry must enforce originally pinned binding`);
          assert.deepEqual(injectedSessions, [], `${scenario} retry inject must be 0`);
          assert.equal(receiptKeys.size, 0, `${scenario} retry stale receiptKeys must be 0`);
          if (scenario !== 'revoke_recover_s2_transient_lookup') {
            assert.deepEqual(
              createdSessions,
              ['sess-p30-3-1'],
              `${scenario} must not create S2`,
            );
          }
        }
      } finally {
        engine.stop();
        router.dispose();
        await auto.close();
        wxStore.close();
        routerDb.close();
        rmSync(rootDir, { recursive: true, force: true });
      }
    }

    for (const retryMode of [
      'retry_same_s1_succeeds',
      'retry_after_clear_s1_blocked',
      'concurrent_retry_after_revoke_s1_recover_s2_blocked',
    ] as const) {
      const rootDir = mkdtempSync(join(tmpdir(), `p30-3-retry-${retryMode}-`));
      const wxDir = join(rootDir, 'wxarc');
      const routerHome = join(rootDir, 'router');
      const hub = applyHub({}, { inMemory: true, tickIntervalMs: 0 });
      const routerDb = openRouterDb({ inMemory: true });
      const wxStore = new Store(wxDir);
      const ownerA = 'wxid_owner_p30_3_retry';
      const nowMs = Date.parse('2026-12-21T16:00:00+08:00');
      let actualSendCount = 0;
      const createdSessions: string[] = [];
      const injectedSessions: Array<{ sessionId: string; text: string }> = [];

      const personas = {
        get: () => ({ id: 'p1', name: '测试人格', revision: 1 }),
        ready: () => ({ id: 'p1', name: '测试人格', revision: 1 }),
        defaultId: () => 'p1',
      } as any;

      const auto = new Automation({
        store: wxStore as any,
        listener: { status: () => ({ healthy: true }), wechatRoot: join(rootDir, 'wxid_bot_root') },
        personas,
        cua: {
          prepare: async () => {
            const commitFn: any = async (
              _signal?: AbortSignal,
              cb?: { onBeforeClick?: () => void },
            ) => {
              cb?.onBeforeClick?.();
              actualSendCount += 1;
              return { confirmed: true, detail: 'ok' };
            };
            commitFn.supportsBeforeClickCallback = true;
            commitFn.discard = async () => {};
            return commitFn;
          },
        },
        wxarcHome: wxDir,
        now: () => nowMs,
        proactiveRetryDelaysMs: [0],
        resolveTarget: async (ev: Record<string, any>) => ({
          kind: 'text',
          sourceId: String(ev.session || ''),
          title: String(ev.session || ''),
          search: String(ev.session || ''),
          wechatId: String(ev.session || ''),
          route: 'dm',
          uniqueTitle: true,
        }),
        enrich: async (ev: any) => ev,
        identify: async (ev: any) => ev,
      });

      auto.save(
        {
          ...auto.settings().policy,
          enabled: true,
          allChats: true,
          mode: 'send',
          provider: 'test',
          model: 'test',
          ownId: BOT_ID,
          instructions: '自然简短回复',
          personaId: 'p1',
          controllerId: ownerA,
        },
        auto.settings().revision,
      );

      auto.ownerReceiptSink = (session, text, key, context) =>
        hub.injectOwnerReceipt!(session, text, key, context);
      auto.captureOwnerReceiptContext = () => hub.captureOwnerReceiptContext?.() ?? null;

      const wxBridge = createWxarcBridge({
        automation: auto,
        listener: { status: () => ({ healthy: true }) },
      });
      const transport = createWechatTransport({
        hub,
        cordisBridge: wxBridge,
        config: { mode: 'cordis' },
      });

      const origStatus = transport.status.bind(transport);
      let failNextStatus = false;
      let holdNextStatus = false;
      const statusGate: { release?: () => void } = {};
      transport.status = async () => {
        if (holdNextStatus) {
          holdNextStatus = false;
          await new Promise<void>((resolve) => {
            statusGate.release = resolve;
          });
          return origStatus();
        }
        if (failNextStatus) {
          failNextStatus = false;
          return {
            ok: false,
            mode: 'cordis',
            healthy: false,
            detail: 'transient_lookup_error',
          };
        }
        return origStatus();
      };
      hub.registerWechatTransport(transport);

      const agentsById = new Map<
        string,
        { id: string; session: { id: string }; inject: (raw: unknown) => Promise<void> }
      >();
      let sessionSeq = 0;
      const router = createRouterRuntime({
        hub,
        db: routerDb,
        homeDir: routerHome,
        llm: null,
        ownerDebounceMs: 0,
        ctx: {
          on: () => () => {},
          workspaceController: {
            create: async () => ({ workspace: { workspaceId: 'ws-p30-3-retry' } }),
          },
          sessionController: {
            create: async () => {
              sessionSeq += 1;
              const id = `sess-p30-3-r${sessionSeq}`;
              createdSessions.push(id);
              agentsById.set(id, {
                id,
                session: { id },
                inject: async (raw: unknown) => {
                  const msg = (raw && typeof raw === 'object' ? raw : {}) as Record<string, any>;
                  const text =
                    (msg.content as Array<{ text?: string }>)
                      ?.map((p) => p.text ?? '')
                      .join('\n') ?? '';
                  injectedSessions.push({ sessionId: id, text });
                },
              });
              return { sessionId: id };
            },
            resolveAgent: async (sessionId: string) =>
              agentsById.has(sessionId)
                ? { agent: agentsById.get(sessionId) }
                : { error: { code: 'session/not-found' } },
          },
          agents: {
            withoutInitiator: <T>(fn: () => T): T => fn(),
            get: (id: string) => agentsById.get(id),
          },
        },
      });

      try {
        const s1 = await router.ownerSession.ensureSession();
        assert.equal(s1, 'sess-p30-3-r1', retryMode);

        const sameKey = `p30-3-same-key:${retryMode}`;
        if (retryMode === 'concurrent_retry_after_revoke_s1_recover_s2_blocked') {
          holdNextStatus = true;
          const firstPromise = transport.send({
            chatId: ownerA,
            text: '同键并发重试测试',
            idempotencyKey: sameKey,
            mode: 'send',
            reason: 'manual',
          });
          for (let i = 0; i < 60 && !statusGate.release; i += 1) {
            await delay(5);
          }
          assert.ok(statusGate.release, 'first receipt lookup held in flight');
          hub.revokeSessionPrincipal!('sess-p30-3-r1');
          const s2 = await router.ownerSession.ensureSession({ forceResolve: true });
          assert.equal(s2, 'sess-p30-3-r2', retryMode);

          const concurrentRes = await transport.send({
            chatId: ownerA,
            text: '同键并发重试测试',
            idempotencyKey: sameKey,
            mode: 'send',
            reason: 'manual',
          });
          assert.equal(concurrentRes.status, 'sent', retryMode);
          statusGate.release!();
          const firstRes = await firstPromise;
          assert.equal(firstRes.status, 'sent', retryMode);

          assert.equal(actualSendCount, 1, retryMode);
          assert.deepEqual(injectedSessions, [], `${retryMode} zero stale S2 injects`);
        } else {
          failNextStatus = true;
          const firstRes = await transport.send({
            chatId: ownerA,
            text: '同键瞬时失败重试测试',
            idempotencyKey: sameKey,
            mode: 'send',
            reason: 'manual',
          });
          assert.equal(firstRes.status, 'sent', retryMode);
          assert.equal(actualSendCount, 1, retryMode);
          assert.deepEqual(injectedSessions, [], retryMode);

          if (retryMode === 'retry_after_clear_s1_blocked') {
            (
              router.ownerSession as unknown as {
                clearOwnerSessionBinding: (id?: string) => void;
              }
            ).clearOwnerSessionBinding('sess-p30-3-r1');
          }

          const retryRes = await transport.send({
            chatId: ownerA,
            text: '同键瞬时失败重试测试',
            idempotencyKey: sameKey,
            mode: 'send',
            reason: 'manual',
          });
          assert.equal(retryRes.status, 'sent', retryMode);
          assert.equal(actualSendCount, 1, `${retryMode} idempotent replay does not resend`);

          if (retryMode === 'retry_same_s1_succeeds') {
            const entries = injectedSessions as Array<{ sessionId: string; text: string }>;
            assert.equal(entries.length, 1, retryMode);
            assert.equal(entries[0]!.sessionId, 'sess-p30-3-r1', retryMode);
          } else {
            assert.deepEqual(createdSessions, ['sess-p30-3-r1'], `${retryMode} must not create S2`);
            assert.deepEqual(injectedSessions, [], `${retryMode} zero S2 injects`);
          }
        }
      } finally {
        router.dispose();
        await auto.close();
        wxStore.close();
        routerDb.close();
        rmSync(rootDir, { recursive: true, force: true });
      }
    }
    void t;
  });

  it('z9. Pass-31 P0-31-1: pre-send pinned ledger blocks out-of-order delayed responses and cross-entrypoint concurrent replays across clear, revoke+recover S2, and A->B->A rev 1->3 while allowing normal control', async (t) => {
    const scenarios = [
      'revoke_recover_s2',
      'clear_no_recover',
      'flip_aba_rev_1_to_3',
      'normal_control',
    ] as const;

    for (const scenario of scenarios) {
      const rootDir = mkdtempSync(join(tmpdir(), `p31-1-ooo-${scenario}-`));
      const wxDir = join(rootDir, 'wxarc');
      const routerHome = join(rootDir, 'router');
      const hub = applyHub({}, { inMemory: true, tickIntervalMs: 0 });
      const routerDb = openRouterDb({ inMemory: true });
      const wxStore = new Store(wxDir);
      const ownerA = 'wxid_owner_p31_1_a';
      const ownerB = 'wxid_owner_p31_1_b';
      const nowMs = Date.parse('2026-12-21T17:00:00+08:00');
      let actualSendCount = 0;
      const createdSessions: string[] = [];
      const injectedSessions: Array<{ sessionId: string; text: string }> = [];

      const personas = {
        get: () => ({ id: 'p1', name: '测试人格', revision: 1 }),
        ready: () => ({ id: 'p1', name: '测试人格', revision: 1 }),
        defaultId: () => 'p1',
      } as any;

      const auto = new Automation({
        store: wxStore as any,
        listener: { status: () => ({ healthy: true }), wechatRoot: join(rootDir, 'wxid_bot_root') },
        cua: {
          prepare: async () => {
            const commitFn: any = async (
              _signal?: AbortSignal,
              cb?: { onBeforeClick?: () => void },
            ) => {
              cb?.onBeforeClick?.();
              actualSendCount += 1;
              return { confirmed: true, detail: 'ok' };
            };
            commitFn.supportsBeforeClickCallback = true;
            commitFn.discard = async () => {};
            return commitFn;
          },
        },
        personas,
        wxarcHome: wxDir,
        now: () => nowMs,
        proactiveRetryDelaysMs: [0],
        resolveTarget: async (ev: Record<string, any>) => ({
          kind: 'text',
          sourceId: String(ev.session || ''),
          title: String(ev.session || ''),
          search: String(ev.session || ''),
          wechatId: String(ev.session || ''),
          route: 'dm',
          uniqueTitle: true,
        }),
        enrich: async (ev: any) => ev,
        identify: async (ev: any) => ev,
        logger: createSilentLogger(),
      });
      auto.save(
        {
          ...auto.settings().policy,
          enabled: true,
          allChats: true,
          mode: 'send',
          provider: 'test',
          model: 'test',
          ownId: BOT_ID,
          instructions: '自然简短回复',
          personaId: 'p1',
          controllerId: ownerA,
        },
        auto.settings().revision,
      );

      const wxBridge = createWxarcBridge({
        automation: auto,
        listener: { status: () => ({ healthy: true }) },
      });

      let holdFirstHttpResponse = true;
      const firstHttpGate: { release: (() => void) | null } = { release: null };
      let firstHttpSentResolve: (() => void) | null = null;
      const firstHttpSent = new Promise<void>((resolve) => {
        firstHttpSentResolve = resolve;
      });

      const httpTransport = createWechatTransport({
        hub,
        config: {
          mode: 'http',
          remoteBaseUrl: 'http://127.0.0.1:18799',
          bridgeToken: 'tok-p31-1',
        },
        fetchImpl: async (url, init) => {
          const urlStr = String(url);
          if (urlStr.endsWith('/wxarc/bridge/status')) {
            const st = await wxBridge.status();
            return new Response(JSON.stringify(st), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          }
          const payload = JSON.parse(String(init?.body ?? '{}')) as Record<string, any>;
          const res = await wxBridge.send({
            chatId: String(payload.chatId || ''),
            text: payload.text as string | string[],
            idempotencyKey: String(payload.idempotencyKey || ''),
            mode: payload.mode === 'draft' ? 'draft' : 'send',
            reason: typeof payload.reason === 'string' ? payload.reason : undefined,
            skipOwnerReceipt: payload.skipOwnerReceipt === true,
          });
          if (holdFirstHttpResponse) {
            holdFirstHttpResponse = false;
            firstHttpSentResolve?.();
            await new Promise<void>((resolve) => {
              firstHttpGate.release = resolve;
            });
          }
          return new Response(JSON.stringify(res), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        },
      });
      hub.registerWechatTransport(httpTransport);
      auto.ownerReceiptSink = hub.injectOwnerReceipt?.bind(hub);
      auto.captureOwnerReceiptContext = hub.captureOwnerReceiptContext?.bind(hub);

      const agentsById = new Map<
        string,
        { id: string; session: { id: string }; inject: (raw: unknown) => Promise<void> }
      >();
      let sessionSeq = 0;
      const router = createRouterRuntime({
        hub,
        db: routerDb,
        homeDir: routerHome,
        llm: null,
        ownerDebounceMs: 0,
        ctx: {
          on: () => () => {},
          workspaceController: {
            create: async () => ({ workspace: { workspaceId: 'ws-p31-1' } }),
          },
          sessionController: {
            create: async () => {
              sessionSeq += 1;
              const id = `sess-p31-1-${sessionSeq}`;
              createdSessions.push(id);
              agentsById.set(id, {
                id,
                session: { id },
                inject: async (raw: unknown) => {
                  const msg = (raw && typeof raw === 'object' ? raw : {}) as Record<string, any>;
                  const text =
                    (msg.content as Array<{ text?: string }>)
                      ?.map((p) => p.text ?? '')
                      .join('\n') ?? '';
                  injectedSessions.push({ sessionId: id, text });
                },
              });
              return { sessionId: id };
            },
            resolveAgent: async (sessionId: string) =>
              agentsById.has(sessionId)
                ? { agent: agentsById.get(sessionId) }
                : { error: { code: 'session/not-found' } },
          },
          agents: {
            withoutInitiator: <T>(fn: () => T): T => fn(),
            get: (id: string) => agentsById.get(id),
          },
        },
      });

      try {
        const s1 = await router.ownerSession.ensureSession();
        assert.equal(s1, 'sess-p31-1-1', scenario);

        const sameKey = `p31-1-ooo:${scenario}`;
        const firstPromise = httpTransport.send({
          chatId: ownerA,
          text: '乱序延迟响应测试消息',
          idempotencyKey: sameKey,
          mode: 'send',
          reason: 'manual',
        });
        await firstHttpSent;
        assert.equal(actualSendCount, 1, scenario);

        if (scenario === 'revoke_recover_s2') {
          hub.revokeSessionPrincipal!('sess-p31-1-1');
          const s2 = await router.ownerSession.ensureSession({ forceResolve: true });
          assert.equal(s2, 'sess-p31-1-2', scenario);
        } else if (scenario === 'clear_no_recover') {
          (
            router.ownerSession as unknown as {
              clearOwnerSessionBinding: (id?: string) => void;
            }
          ).clearOwnerSessionBinding('sess-p31-1-1');
        } else if (scenario === 'flip_aba_rev_1_to_3') {
          auto.save({ ...auto.settings().policy, controllerId: ownerB }, auto.settings().revision);
          auto.save({ ...auto.settings().policy, controllerId: ownerA }, auto.settings().revision);
          assert.equal(auto.settings().ownerRevision, 3, scenario);
        }

        const retryRes = await httpTransport.send({
          chatId: ownerA,
          text: '乱序延迟响应测试消息',
          idempotencyKey: sameKey,
          mode: 'send',
          reason: 'manual',
        });
        assert.equal(retryRes.status, 'sent', scenario);
        assert.equal(retryRes.idempotentReplay, true, scenario);

        firstHttpGate.release?.();
        const firstRes = await firstPromise;
        assert.equal(firstRes.status, 'sent', scenario);
        assert.equal(actualSendCount, 1, scenario);

        if (scenario === 'normal_control') {
          assert.equal(injectedSessions.length, 1, scenario);
          assert.equal(injectedSessions[0]!.sessionId, 'sess-p31-1-1', scenario);
        } else {
          assert.deepEqual(injectedSessions, [], `${scenario} must inject 0 stale receipts`);
          if (scenario === 'clear_no_recover') {
            assert.deepEqual(
              createdSessions,
              ['sess-p31-1-1'],
              `${scenario} must not create S2`,
            );
          }
        }
      } finally {
        firstHttpGate.release?.();
        router.dispose();
        await auto.close();
        wxStore.close();
        routerDb.close();
        rmSync(rootDir, { recursive: true, force: true });
      }
    }

    const crossPairs: Array<{
      first: 'http_with_hub' | 'cordis_with_hub' | 'direct_automation';
      second: 'direct_automation' | 'direct_bridge' | 'http_no_hub' | 'cordis_with_hub' | 'http_with_hub';
    }> = [
      { first: 'http_with_hub', second: 'direct_automation' },
      { first: 'http_with_hub', second: 'http_no_hub' },
      { first: 'cordis_with_hub', second: 'direct_bridge' },
      { first: 'direct_automation', second: 'http_with_hub' },
      { first: 'direct_automation', second: 'cordis_with_hub' },
    ];

    for (const pair of crossPairs) {
      const label = `${pair.first}__vs__${pair.second}`;
      const rootDir = mkdtempSync(join(tmpdir(), `p31-1-x-${label}-`));
      const wxDir = join(rootDir, 'wxarc');
      const routerHome = join(rootDir, 'router');
      const hub = applyHub({}, { inMemory: true, tickIntervalMs: 0 });
      const routerDb = openRouterDb({ inMemory: true });
      const wxStore = new Store(wxDir);
      const ownerA = 'wxid_owner_p31_x';
      const nowMs = Date.parse('2026-12-21T17:10:00+08:00');
      let actualSendCount = 0;
      const injectedSessions: Array<{ sessionId: string; text: string }> = [];

      let holdFirstCommit = true;
      const firstCommitGate: { release: (() => void) | null } = { release: null };
      let firstCommitEnteredResolve: (() => void) | null = null;
      const firstCommitEntered = new Promise<void>((resolve) => {
        firstCommitEnteredResolve = resolve;
      });

      const personas = {
        get: () => ({ id: 'p1', name: '测试人格', revision: 1 }),
        ready: () => ({ id: 'p1', name: '测试人格', revision: 1 }),
        defaultId: () => 'p1',
      } as any;

      const auto = new Automation({
        store: wxStore as any,
        listener: { status: () => ({ healthy: true }), wechatRoot: join(rootDir, 'wxid_bot_root') },
        cua: {
          prepare: async () => {
            const commitFn: any = async (
              _signal?: AbortSignal,
              cb?: { onBeforeClick?: () => void },
            ) => {
              cb?.onBeforeClick?.();
              actualSendCount += 1;
              if (holdFirstCommit) {
                holdFirstCommit = false;
                firstCommitEnteredResolve?.();
                await new Promise<void>((resolve) => {
                  firstCommitGate.release = resolve;
                });
              }
              return { confirmed: true, detail: 'ok' };
            };
            commitFn.supportsBeforeClickCallback = true;
            commitFn.discard = async () => {};
            return commitFn;
          },
        },
        personas,
        wxarcHome: wxDir,
        now: () => nowMs,
        proactiveRetryDelaysMs: [0],
        resolveTarget: async (ev: Record<string, any>) => ({
          kind: 'text',
          sourceId: String(ev.session || ''),
          title: String(ev.session || ''),
          search: String(ev.session || ''),
          wechatId: String(ev.session || ''),
          route: 'dm',
          uniqueTitle: true,
        }),
        enrich: async (ev: any) => ev,
        identify: async (ev: any) => ev,
        logger: createSilentLogger(),
      });
      auto.save(
        {
          ...auto.settings().policy,
          enabled: true,
          allChats: true,
          mode: 'send',
          provider: 'test',
          model: 'test',
          ownId: BOT_ID,
          instructions: '自然简短回复',
          personaId: 'p1',
          controllerId: ownerA,
        },
        auto.settings().revision,
      );

      const wxBridge = createWxarcBridge({
        automation: auto,
        listener: { status: () => ({ healthy: true }) },
      });

      const makeHttpFetch = () => async (url: unknown, init?: { body?: unknown }) => {
        const urlStr = String(url);
        if (urlStr.endsWith('/wxarc/bridge/status')) {
          return new Response(JSON.stringify(await wxBridge.status()), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        const payload = JSON.parse(String(init?.body ?? '{}')) as Record<string, any>;
        const res = await wxBridge.send({
          chatId: String(payload.chatId || ''),
          text: payload.text as string | string[],
          idempotencyKey: String(payload.idempotencyKey || ''),
          mode: payload.mode === 'draft' ? 'draft' : 'send',
          reason: typeof payload.reason === 'string' ? payload.reason : undefined,
          skipOwnerReceipt: payload.skipOwnerReceipt === true,
        });
        return new Response(JSON.stringify(res), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      };

      const cordisTransport = createWechatTransport({
        hub,
        cordisBridge: wxBridge,
        config: { mode: 'cordis' },
      });
      const httpWithHub = createWechatTransport({
        hub,
        config: { mode: 'http', remoteBaseUrl: 'http://127.0.0.1:18799', bridgeToken: 'tok-x' },
        fetchImpl: makeHttpFetch() as any,
      });
      const httpNoHub = createWechatTransport({
        config: { mode: 'http', remoteBaseUrl: 'http://127.0.0.1:18799', bridgeToken: 'tok-x' },
        fetchImpl: makeHttpFetch() as any,
      });
      hub.registerWechatTransport(cordisTransport);
      auto.ownerReceiptSink = hub.injectOwnerReceipt?.bind(hub);
      auto.captureOwnerReceiptContext = hub.captureOwnerReceiptContext?.bind(hub);

      const agentsById = new Map<
        string,
        { id: string; session: { id: string }; inject: (raw: unknown) => Promise<void> }
      >();
      let sessionSeq = 0;
      const router = createRouterRuntime({
        hub,
        db: routerDb,
        homeDir: routerHome,
        llm: null,
        ownerDebounceMs: 0,
        ctx: {
          on: () => () => {},
          workspaceController: {
            create: async () => ({ workspace: { workspaceId: 'ws-p31-x' } }),
          },
          sessionController: {
            create: async () => {
              sessionSeq += 1;
              const id = `sess-p31-x-${sessionSeq}`;
              agentsById.set(id, {
                id,
                session: { id },
                inject: async (raw: unknown) => {
                  const msg = (raw && typeof raw === 'object' ? raw : {}) as Record<string, any>;
                  const text =
                    (msg.content as Array<{ text?: string }>)
                      ?.map((p) => p.text ?? '')
                      .join('\n') ?? '';
                  injectedSessions.push({ sessionId: id, text });
                },
              });
              return { sessionId: id };
            },
            resolveAgent: async (sessionId: string) =>
              agentsById.has(sessionId)
                ? { agent: agentsById.get(sessionId) }
                : { error: { code: 'session/not-found' } },
          },
          agents: {
            withoutInitiator: <T>(fn: () => T): T => fn(),
            get: (id: string) => agentsById.get(id),
          },
        },
      });

      const sendVia = (
        entry: 'direct_automation' | 'direct_bridge' | 'http_no_hub' | 'cordis_with_hub' | 'http_with_hub',
        key: string,
      ) => {
        if (entry === 'direct_automation') {
          return auto.sendProactive({
            session: ownerA,
            text: '交叉入口并发测试',
            idempotencyKey: key,
            mode: 'send',
            reason: 'manual',
          });
        }
        if (entry === 'direct_bridge') {
          return wxBridge.send({
            chatId: ownerA,
            text: '交叉入口并发测试',
            idempotencyKey: key,
            mode: 'send',
            reason: 'manual',
          });
        }
        if (entry === 'http_no_hub') {
          return httpNoHub.send({
            chatId: ownerA,
            text: '交叉入口并发测试',
            idempotencyKey: key,
            mode: 'send',
            reason: 'manual',
          });
        }
        if (entry === 'cordis_with_hub') {
          return cordisTransport.send({
            chatId: ownerA,
            text: '交叉入口并发测试',
            idempotencyKey: key,
            mode: 'send',
            reason: 'manual',
          });
        }
        return httpWithHub.send({
          chatId: ownerA,
          text: '交叉入口并发测试',
          idempotencyKey: key,
          mode: 'send',
          reason: 'manual',
        });
      };

      try {
        const s1 = await router.ownerSession.ensureSession();
        assert.equal(s1, 'sess-p31-x-1', label);
        const key = `p31-x:${label}`;
        const p1 = sendVia(pair.first, key);
        await firstCommitEntered;

        hub.revokeSessionPrincipal!('sess-p31-x-1');
        const s2 = await router.ownerSession.ensureSession({ forceResolve: true });
        assert.equal(s2, 'sess-p31-x-2', label);

        const p2 = sendVia(pair.second, key);
        firstCommitGate.release?.();
        const [r1, r2] = await Promise.all([p1, p2]);
        assert.equal(r1.status, 'sent', label);
        assert.equal(r2.status, 'sent', label);
        assert.equal(actualSendCount, 1, label);
        assert.deepEqual(injectedSessions, [], `${label} must have 0 stale S2 injects`);
      } finally {
        firstCommitGate.release?.();
        router.dispose();
        await auto.close();
        wxStore.close();
        routerDb.close();
        rmSync(rootDir, { recursive: true, force: true });
      }
    }
    void t;
  });

  it('z10. Pass-31 P0-31-2: persisted owner_receipt_ledger survives Router runtime recreation across all 9 (3 prior states x 3 entrypoints) cases and blocks cold unpinned historical sent replays', async (t) => {
    const priorStates = [
      'transient_lookup_fail',
      'explicit_reject_tombstone',
      'already_injected_s1',
    ] as const;
    const entrypoints = ['direct_automation', 'cordis_transport', 'http_transport'] as const;

    for (const priorState of priorStates) {
      for (const entrypoint of entrypoints) {
        const label = `${priorState}__${entrypoint}`;
        const rootDir = mkdtempSync(join(tmpdir(), `p31-2-recreate-${label}-`));
        const wxDir = join(rootDir, 'wxarc');
        const routerHome = join(rootDir, 'router');
        const hub = applyHub({}, { inMemory: true, tickIntervalMs: 0 });
        const routerDb = openRouterDb({ inMemory: true });
        const wxStore = new Store(wxDir);
        const ownerA = 'wxid_owner_p31_2';
        const nowMs = Date.parse('2026-12-21T18:00:00+08:00');
        let actualSendCount = 0;
        let failStatusOnce = false;
        const injectedSessions: Array<{ sessionId: string; text: string }> = [];

        const personas = {
          get: () => ({ id: 'p1', name: '测试人格', revision: 1 }),
          ready: () => ({ id: 'p1', name: '测试人格', revision: 1 }),
          defaultId: () => 'p1',
        } as any;

        const auto = new Automation({
          store: wxStore as any,
          listener: { status: () => ({ healthy: true }), wechatRoot: join(rootDir, 'wxid_bot_root') },
          cua: {
            prepare: async () => {
              const commitFn: any = async (
                _signal?: AbortSignal,
                cb?: { onBeforeClick?: () => void },
              ) => {
                cb?.onBeforeClick?.();
                actualSendCount += 1;
                return { confirmed: true, detail: 'ok' };
              };
              commitFn.supportsBeforeClickCallback = true;
              commitFn.discard = async () => {};
              return commitFn;
            },
          },
          personas,
          wxarcHome: wxDir,
          now: () => nowMs,
          proactiveRetryDelaysMs: [0],
          resolveTarget: async (ev: Record<string, any>) => ({
            kind: 'text',
            sourceId: String(ev.session || ''),
            title: String(ev.session || ''),
            search: String(ev.session || ''),
            wechatId: String(ev.session || ''),
            route: 'dm',
            uniqueTitle: true,
          }),
          enrich: async (ev: any) => ev,
          identify: async (ev: any) => ev,
          logger: createSilentLogger(),
        });
        auto.save(
          {
            ...auto.settings().policy,
            enabled: true,
            allChats: true,
            mode: 'send',
            provider: 'test',
            model: 'test',
            ownId: BOT_ID,
            instructions: '自然简短回复',
            personaId: 'p1',
            controllerId: ownerA,
          },
          auto.settings().revision,
        );

        const wxBridge = createWxarcBridge({
          automation: auto,
          listener: { status: () => ({ healthy: true }) },
        });

        const baseStatus = wxBridge.status.bind(wxBridge);
        wxBridge.status = () => {
          if (failStatusOnce) {
            failStatusOnce = false;
            throw new Error('simulated_transient_owner_lookup_fail');
          }
          return baseStatus();
        };

        const cordisTransport = createWechatTransport({
          hub,
          cordisBridge: wxBridge,
          config: { mode: 'cordis' },
        });
        const httpTransport = createWechatTransport({
          hub,
          config: {
            mode: 'http',
            remoteBaseUrl: 'http://127.0.0.1:18799',
            bridgeToken: 'tok-p31-2',
          },
          fetchImpl: async (url, init) => {
            const urlStr = String(url);
            if (urlStr.endsWith('/wxarc/bridge/status')) {
              return new Response(JSON.stringify(await wxBridge.status()), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              });
            }
            const payload = JSON.parse(String(init?.body ?? '{}')) as Record<string, any>;
            const res = await wxBridge.send({
              chatId: String(payload.chatId || ''),
              text: payload.text as string | string[],
              idempotencyKey: String(payload.idempotencyKey || ''),
              mode: payload.mode === 'draft' ? 'draft' : 'send',
              reason: typeof payload.reason === 'string' ? payload.reason : undefined,
              skipOwnerReceipt: payload.skipOwnerReceipt === true,
            });
            return new Response(JSON.stringify(res), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          },
        });
        hub.registerWechatTransport(entrypoint === 'http_transport' ? httpTransport : cordisTransport);
        auto.ownerReceiptSink = hub.injectOwnerReceipt?.bind(hub);
        auto.captureOwnerReceiptContext = hub.captureOwnerReceiptContext?.bind(hub);

        const agentsById = new Map<
          string,
          { id: string; session: { id: string }; inject: (raw: unknown) => Promise<void> }
        >();
        let sessionSeq = 0;
        const makeRouterCtx = () => ({
          on: () => () => {},
          workspaceController: {
            create: async () => ({ workspace: { workspaceId: 'ws-p31-2' } }),
          },
          sessionController: {
            create: async () => {
              sessionSeq += 1;
              const id = `sess-p31-2-${sessionSeq}`;
              agentsById.set(id, {
                id,
                session: { id },
                inject: async (raw: unknown) => {
                  const msg = (raw && typeof raw === 'object' ? raw : {}) as Record<string, any>;
                  const text =
                    (msg.content as Array<{ text?: string }>)
                      ?.map((p) => p.text ?? '')
                      .join('\n') ?? '';
                  injectedSessions.push({ sessionId: id, text });
                },
              });
              return { sessionId: id };
            },
            resolveAgent: async (sessionId: string) =>
              agentsById.has(sessionId)
                ? { agent: agentsById.get(sessionId) }
                : { error: { code: 'session/not-found' } },
          },
          agents: {
            withoutInitiator: <T>(fn: () => T): T => fn(),
            get: (id: string) => agentsById.get(id),
          },
        });

        const sendOnce = (key: string) => {
          if (entrypoint === 'direct_automation') {
            return auto.sendProactive({
              session: ownerA,
              text: 'Router 重建跨实例测试',
              idempotencyKey: key,
              mode: 'send',
              reason: 'manual',
            });
          }
          if (entrypoint === 'cordis_transport') {
            return cordisTransport.send({
              chatId: ownerA,
              text: 'Router 重建跨实例测试',
              idempotencyKey: key,
              mode: 'send',
              reason: 'manual',
            });
          }
          return httpTransport.send({
            chatId: ownerA,
            text: 'Router 重建跨实例测试',
            idempotencyKey: key,
            mode: 'send',
            reason: 'manual',
          });
        };

        let router1 = createRouterRuntime({
          hub,
          db: routerDb,
          homeDir: routerHome,
          llm: null,
          ownerDebounceMs: 0,
          ctx: makeRouterCtx(),
        });
        let router2: ReturnType<typeof createRouterRuntime> | null = null;

        try {
          const s1 = await router1.ownerSession.ensureSession();
          assert.equal(s1, 'sess-p31-2-1', label);

          const key = `p31-2:${label}`;
          if (priorState === 'transient_lookup_fail') {
            failStatusOnce = true;
            const firstRes = await sendOnce(key);
            assert.equal(firstRes.status, 'sent', label);
            assert.equal(injectedSessions.length, 0, label);
          } else if (priorState === 'explicit_reject_tombstone') {
            const origPrepare = auto.cua.prepare;
            auto.cua.prepare = async (...args: any[]) => {
              hub.revokeSessionPrincipal!('sess-p31-2-1');
              return origPrepare(...args);
            };
            const firstRes = await sendOnce(key);
            assert.equal(firstRes.status, 'sent', label);
            assert.equal(injectedSessions.length, 0, label);
            assert.equal(router1.ownerSession.isOutboundReceiptKeyRejected(key), true, label);
          } else {
            const firstRes = await sendOnce(key);
            assert.equal(firstRes.status, 'sent', label);
            assert.equal(injectedSessions.length, 1, label);
            assert.equal(injectedSessions[0]!.sessionId, 'sess-p31-2-1', label);
          }

          if (!hub.isSessionRevoked?.('sess-p31-2-1')) {
            hub.revokeSessionPrincipal!('sess-p31-2-1');
          }
          const s2BeforeRecreate = await router1.ownerSession.ensureSession({ forceResolve: true });
          assert.equal(s2BeforeRecreate, 'sess-p31-2-2', label);

          router1.dispose();
          router2 = createRouterRuntime({
            hub,
            db: routerDb,
            homeDir: routerHome,
            llm: null,
            ownerDebounceMs: 0,
            ctx: makeRouterCtx(),
          });
          auto.ownerReceiptSink = hub.injectOwnerReceipt?.bind(hub);
          auto.captureOwnerReceiptContext = hub.captureOwnerReceiptContext?.bind(hub);

          const replayRes = await sendOnce(key);
          assert.equal(replayRes.status, 'sent', label);
          assert.equal(replayRes.idempotentReplay, true, label);
          assert.equal(actualSendCount, 1, `${label} must only send once to WeChat`);

          const s2Injects = injectedSessions.filter((x) => x.sessionId === 'sess-p31-2-2');
          assert.equal(
            s2Injects.length,
            0,
            `${label} recreated Router must inject 0 stale receipts into S2`,
          );

          const coldKey = `p31-2-cold-unpinned:${label}`;
          wxStore.db
            .prepare(
              `INSERT INTO proactive_deliveries (
                id, idempotency_key, session, parts_json, mode, status, detail, reason,
                clicked_at, created_at, updated_at
              ) VALUES (?, ?, ?, ?, 'send', 'sent', 'Sent historically', 'manual', ?, ?, ?)`,
            )
            .run(`wxp_cold_${label}`, coldKey, ownerA, '["历史已发送消息"]', nowMs, nowMs, nowMs);

          const coldReplayRes = await sendOnce(coldKey);
          assert.equal(coldReplayRes.status, 'sent', `${label} cold`);
          assert.equal(coldReplayRes.idempotentReplay, true, `${label} cold`);
          const s2InjectsAfterCold = injectedSessions.filter((x) => x.sessionId === 'sess-p31-2-2');
          assert.equal(
            s2InjectsAfterCold.length,
            0,
            `${label} cold unpinned historical sent replay must inject 0 receipts into S2`,
          );
          assert.equal(
            router2.ownerSession.isOutboundReceiptKeyRejected(coldKey),
            true,
            `${label} cold unpinned replay must be tombstoned`,
          );
        } finally {
          router2?.dispose();
          router1.dispose();
          await auto.close();
          wxStore.close();
          routerDb.close();
          rmSync(rootDir, { recursive: true, force: true });
        }
      }
    }
    void t;
  });

  it('z11. Pass-32 P0-32-1: concurrent cold unpinned replays after 512-entry eviction reject 4/4 stale S2 injects while preserving positive unchanged-S1 non-replay concurrency', async (t) => {
    const pairs = [
      'http_plus_automation',
      'http_plus_bridge',
      'http_plus_cordis',
      'http_plus_http',
    ] as const;

    for (const pair of pairs) {
      const rootDir = mkdtempSync(join(tmpdir(), `p32-1-cold-${pair}-`));
      const wxDir = join(rootDir, 'wxarc');
      const routerHome = join(rootDir, 'router');
      const hub = applyHub({}, { inMemory: true, tickIntervalMs: 0 });
      const routerDb = openRouterDb({ inMemory: true });
      const wxStore = new Store(wxDir);
      const ownerA = 'wxid_owner_p32_1';
      const nowMs = Date.parse('2026-12-22T12:00:00+08:00');
      let actualSendCount = 0;
      const injectedSessions: Array<{ sessionId: string; text: string }> = [];

      const personas = {
        get: () => ({ id: 'p1', name: '测试人格', revision: 1 }),
        ready: () => ({ id: 'p1', name: '测试人格', revision: 1 }),
        defaultId: () => 'p1',
      } as any;

      const auto = new Automation({
        store: wxStore as any,
        listener: { status: () => ({ healthy: true }), wechatRoot: join(rootDir, 'wxid_bot_root') },
        cua: {
          prepare: async () => {
            const commitFn: any = async (
              _signal?: AbortSignal,
              cb?: { onBeforeClick?: () => void },
            ) => {
              cb?.onBeforeClick?.();
              actualSendCount += 1;
              return { confirmed: true, detail: 'ok' };
            };
            commitFn.supportsBeforeClickCallback = true;
            commitFn.discard = async () => {};
            return commitFn;
          },
        },
        personas,
        wxarcHome: wxDir,
        now: () => nowMs,
        proactiveRetryDelaysMs: [0],
        resolveTarget: async (ev: Record<string, any>) => ({
          kind: 'text',
          sourceId: String(ev.session || ''),
          title: String(ev.session || ''),
          search: String(ev.session || ''),
          wechatId: String(ev.session || ''),
          route: 'dm',
          uniqueTitle: true,
        }),
        enrich: async (ev: any) => ev,
        identify: async (ev: any) => ev,
        logger: createSilentLogger(),
      });
      auto.save(
        {
          ...auto.settings().policy,
          enabled: true,
          allChats: true,
          mode: 'send',
          provider: 'test',
          model: 'test',
          ownId: BOT_ID,
          instructions: '自然简短回复',
          personaId: 'p1',
          controllerId: ownerA,
        },
        auto.settings().revision,
      );

      const wxBridge = createWxarcBridge({
        automation: auto,
        listener: { status: () => ({ healthy: true }) },
      });

      let holdNextHttpResponse = false;
      const httpGate: { release: (() => void) | null } = { release: null };
      let httpSentResolve: (() => void) | null = null;
      let httpSentPromise = new Promise<void>((resolve) => {
        httpSentResolve = resolve;
      });

      const httpTransport = createWechatTransport({
        hub,
        config: {
          mode: 'http',
          remoteBaseUrl: 'http://127.0.0.1:18799',
          bridgeToken: 'tok-p32-1',
        },
        fetchImpl: async (url, init) => {
          const urlStr = String(url);
          if (urlStr.endsWith('/wxarc/bridge/status')) {
            const st = await wxBridge.status();
            return new Response(JSON.stringify(st), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          }
          const payload = JSON.parse(String(init?.body ?? '{}')) as Record<string, any>;
          const res = await wxBridge.send({
            chatId: String(payload.chatId || ''),
            text: payload.text as string | string[],
            idempotencyKey: String(payload.idempotencyKey || ''),
            mode: payload.mode === 'draft' ? 'draft' : 'send',
            reason: typeof payload.reason === 'string' ? payload.reason : undefined,
            skipOwnerReceipt: payload.skipOwnerReceipt === true,
          });
          if (holdNextHttpResponse) {
            holdNextHttpResponse = false;
            httpSentResolve?.();
            await new Promise<void>((resolve) => {
              httpGate.release = resolve;
            });
          }
          return new Response(JSON.stringify(res), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        },
      });
      const cordisTransport = createWechatTransport({
        hub,
        ctx: { get: (name: string) => (name === 'wxarcBridge' ? wxBridge : undefined) } as any,
        config: { mode: 'cordis' },
      });
      hub.registerWechatTransport(httpTransport);
      auto.ownerReceiptSink = hub.injectOwnerReceipt?.bind(hub);
      auto.captureOwnerReceiptContext = hub.captureOwnerReceiptContext?.bind(hub);

      const agentsById = new Map<
        string,
        { id: string; session: { id: string }; inject: (raw: unknown) => Promise<void> }
      >();
      let sessionSeq = 0;
      const router = createRouterRuntime({
        hub,
        db: routerDb,
        homeDir: routerHome,
        llm: null,
        ownerDebounceMs: 0,
        ctx: {
          on: () => () => {},
          workspaceController: {
            create: async () => ({ workspace: { workspaceId: 'ws-p32-1' } }),
          },
          sessionController: {
            create: async () => {
              sessionSeq += 1;
              const id = `sess-p32-1-${sessionSeq}`;
              agentsById.set(id, {
                id,
                session: { id },
                inject: async (raw: unknown) => {
                  const msg = (raw && typeof raw === 'object' ? raw : {}) as Record<string, any>;
                  const text =
                    (msg.content as Array<{ text?: string }>)
                      ?.map((p) => p.text ?? '')
                      .join('\n') ?? '';
                  injectedSessions.push({ sessionId: id, text });
                },
              });
              return { sessionId: id };
            },
            resolveAgent: async (sessionId: string) =>
              agentsById.has(sessionId)
                ? { agent: agentsById.get(sessionId) }
                : { error: { code: 'session/not-found' } },
          },
          agents: {
            withoutInitiator: <T>(fn: () => T): T => fn(),
            get: (id: string) => agentsById.get(id),
          },
        },
      });

      try {
        const s1 = await router.ownerSession.ensureSession();
        assert.equal(s1, 'sess-p32-1-1', pair);

        const key = `p32-1-cold:${pair}`;
        const firstSend = await cordisTransport.send({
          chatId: ownerA,
          text: 'S1 原始发送消息',
          idempotencyKey: key,
          mode: 'send',
          reason: 'manual',
        });
        assert.equal(firstSend.status, 'sent', pair);
        assert.equal(actualSendCount, 1, pair);
        assert.equal(injectedSessions.filter((x) => x.sessionId === 'sess-p32-1-1').length, 1, pair);

        hub.revokeSessionPrincipal!('sess-p32-1-1');
        const s2 = await router.ownerSession.ensureSession({ forceResolve: true });
        assert.equal(s2, 'sess-p32-1-2', pair);

        for (let i = 0; i < 512; i += 1) {
          router.ownerSession.captureAndPinReceiptBinding(`p32-1-evict:${pair}:${i}`);
        }
        assert.equal(router.ownerSession.hasReceiptLedgerEntry(key), false, pair);

        holdNextHttpResponse = true;
        httpSentPromise = new Promise<void>((resolve) => {
          httpSentResolve = resolve;
        });
        const firstReplayPromise = httpTransport.send({
          chatId: ownerA,
          text: 'S1 原始发送消息',
          idempotencyKey: key,
          mode: 'send',
          reason: 'manual',
        });
        await httpSentPromise;

        let secondReplayRes: { status: string; idempotentReplay?: boolean };
        if (pair === 'http_plus_automation') {
          secondReplayRes = await auto.sendProactive({
            session: ownerA,
            text: 'S1 原始发送消息',
            idempotencyKey: key,
            mode: 'send',
            reason: 'manual',
          });
        } else if (pair === 'http_plus_bridge') {
          secondReplayRes = await wxBridge.send({
            chatId: ownerA,
            text: 'S1 原始发送消息',
            idempotencyKey: key,
            mode: 'send',
            reason: 'manual',
          });
        } else if (pair === 'http_plus_cordis') {
          secondReplayRes = await cordisTransport.send({
            chatId: ownerA,
            text: 'S1 原始发送消息',
            idempotencyKey: key,
            mode: 'send',
            reason: 'manual',
          });
        } else {
          secondReplayRes = await httpTransport.send({
            chatId: ownerA,
            text: 'S1 原始发送消息',
            idempotencyKey: key,
            mode: 'send',
            reason: 'manual',
          });
        }
        assert.equal(secondReplayRes.status, 'sent', pair);
        assert.equal(secondReplayRes.idempotentReplay, true, pair);
        assert.equal(
          injectedSessions.filter((x) => x.sessionId === 'sess-p32-1-2').length,
          0,
          `${pair}: second concurrent cold replay must NOT inject into S2`,
        );

        httpGate.release?.();
        const firstReplayRes = await firstReplayPromise;
        assert.equal(firstReplayRes.status, 'sent', pair);
        assert.equal(firstReplayRes.idempotentReplay, true, pair);
        assert.equal(actualSendCount, 1, pair);
        assert.equal(
          injectedSessions.filter((x) => x.sessionId === 'sess-p32-1-2').length,
          0,
          `${pair}: delayed first cold replay must NOT inject into S2`,
        );
        assert.equal(
          router.ownerSession.isOutboundReceiptKeyRejected(key),
          true,
          `${pair}: cold key must be tombstoned after all tentative cold replays finish`,
        );

        const liveKey = `p32-1-positive-s2:${pair}`;
        holdNextHttpResponse = true;
        httpSentPromise = new Promise<void>((resolve) => {
          httpSentResolve = resolve;
        });
        const genuineHttpPromise = httpTransport.send({
          chatId: ownerA,
          text: 'S2 正常并发非重放消息',
          idempotencyKey: liveKey,
          mode: 'send',
          reason: 'manual',
        });
        await httpSentPromise;

        const concurrentReplayRes = await cordisTransport.send({
          chatId: ownerA,
          text: 'S2 正常并发非重放消息',
          idempotencyKey: liveKey,
          mode: 'send',
          reason: 'manual',
        });
        assert.equal(concurrentReplayRes.status, 'sent', `${pair} positive control`);
        assert.equal(concurrentReplayRes.idempotentReplay, true, `${pair} positive control`);
        assert.equal(
          router.ownerSession.isOutboundReceiptKeyRejected(liveKey),
          false,
          `${pair} positive control: replay must NOT tombstone in-flight genuine send`,
        );

        httpGate.release?.();
        const genuineHttpRes = await genuineHttpPromise;
        assert.equal(genuineHttpRes.status, 'sent', `${pair} positive control`);
        assert.equal(Boolean(genuineHttpRes.idempotentReplay), false, `${pair} positive control`);
        assert.equal(actualSendCount, 2, `${pair} positive control`);
        assert.equal(
          injectedSessions.filter((x) => x.sessionId === 'sess-p32-1-2').length,
          1,
          `${pair} positive control: genuine non-replay send must still inject once into unchanged S2`,
        );
        assert.equal(
          router.ownerSession.isOutboundReceiptKeyInjected(liveKey),
          true,
          `${pair} positive control`,
        );
      } finally {
        httpGate.release?.();
        router.dispose();
        await auto.close();
        wxStore.close();
        routerDb.close();
        rmSync(rootDir, { recursive: true, force: true });
      }
    }
    void t;
  });

  it('z12. Pass-32 P0-32-2 & P1-32-1: 8/8 cold notification replays reject stale S2/Owner-B injects, staged stays preserved, and 3/3 concurrent restoreDecision calls inject once', async (t) => {
    const transportModes = ['cordis', 'http'] as const;
    const notifPaths = [
      'normal_notify',
      'restore_decision',
      'deferred_single',
      'batch_3_items',
    ] as const;

    for (const mode of transportModes) {
      for (const notifPath of notifPaths) {
        const label = `${mode}:${notifPath}`;
        const rootDir = mkdtempSync(join(tmpdir(), `p32-2-${mode}-${notifPath}-`));
        const wxDir = join(rootDir, 'wxarc');
        const routerHome = join(rootDir, 'router');
        const hub = applyHub({}, { inMemory: true, tickIntervalMs: 0 });
        const routerDb = openRouterDb({ inMemory: true });
        const wxStore = new Store(wxDir);
        const ownerA = 'wxid_owner_p32_2_a';
        const ownerB = 'wxid_owner_p32_2_b';
        const baseNowMs = Date.parse('2026-12-22T14:00:00+08:00');
        let currentNowMs = baseNowMs;
        let actualSendCount = 0;
        const injectedSessions: Array<{ sessionId: string; text: string }> = [];

        const personas = {
          get: () => ({ id: 'p1', name: '测试人格', revision: 1 }),
          ready: () => ({ id: 'p1', name: '测试人格', revision: 1 }),
          defaultId: () => 'p1',
        } as any;

        const auto = new Automation({
          store: wxStore as any,
          listener: { status: () => ({ healthy: true }), wechatRoot: join(rootDir, 'wxid_bot_root') },
          cua: {
            prepare: async () => {
              const commitFn: any = async (
                _signal?: AbortSignal,
                cb?: { onBeforeClick?: () => void },
              ) => {
                cb?.onBeforeClick?.();
                actualSendCount += 1;
                return { confirmed: true, detail: 'ok' };
              };
              commitFn.supportsBeforeClickCallback = true;
              commitFn.discard = async () => {};
              return commitFn;
            },
          },
          personas,
          wxarcHome: wxDir,
          now: () => currentNowMs,
          proactiveRetryDelaysMs: [0],
          resolveTarget: async (ev: Record<string, any>) => ({
            kind: 'text',
            sourceId: String(ev.session || ''),
            title: String(ev.session || ''),
            search: String(ev.session || ''),
            wechatId: String(ev.session || ''),
            route: 'dm',
            uniqueTitle: true,
          }),
          enrich: async (ev: any) => ev,
          identify: async (ev: any) => ev,
          logger: createSilentLogger(),
        });
        auto.save(
          {
            ...auto.settings().policy,
            enabled: true,
            allChats: true,
            mode: 'send',
            provider: 'test',
            model: 'test',
            ownId: BOT_ID,
            instructions: '自然简短回复',
            personaId: 'p1',
            controllerId: ownerA,
          },
          auto.settings().revision,
        );

        const wxBridge = createWxarcBridge({
          automation: auto,
          listener: { status: () => ({ healthy: true }) },
        });
        const transport =
          mode === 'cordis'
            ? createWechatTransport({
                hub,
                ctx: { get: (name: string) => (name === 'wxarcBridge' ? wxBridge : undefined) } as any,
                config: { mode: 'cordis' },
              })
            : createWechatTransport({
                hub,
                config: {
                  mode: 'http',
                  remoteBaseUrl: 'http://127.0.0.1:18799',
                  bridgeToken: 'tok-p32-2',
                },
                fetchImpl: async (url, init) => {
                  const urlStr = String(url);
                  if (urlStr.endsWith('/wxarc/bridge/status')) {
                    const st = await wxBridge.status();
                    return new Response(JSON.stringify(st), {
                      status: 200,
                      headers: { 'content-type': 'application/json' },
                    });
                  }
                  const payload = JSON.parse(String(init?.body ?? '{}')) as Record<string, any>;
                  const res = await wxBridge.send({
                    chatId: String(payload.chatId || ''),
                    text: payload.text as string | string[],
                    idempotencyKey: String(payload.idempotencyKey || ''),
                    mode: payload.mode === 'draft' ? 'draft' : 'send',
                    reason: typeof payload.reason === 'string' ? payload.reason : undefined,
                    skipOwnerReceipt: payload.skipOwnerReceipt === true,
                    ...(typeof payload.requireOwnerId === 'string'
                      ? { requireOwnerId: payload.requireOwnerId }
                      : {}),
                    ...(typeof payload.ownerRevision === 'number'
                      ? { ownerRevision: payload.ownerRevision }
                      : {}),
                  });
                  return new Response(JSON.stringify(res), {
                    status: 200,
                    headers: { 'content-type': 'application/json' },
                  });
                },
              });

        hub.registerWechatTransport(transport);
        auto.ownerReceiptSink = hub.injectOwnerReceipt?.bind(hub);
        auto.captureOwnerReceiptContext = hub.captureOwnerReceiptContext?.bind(hub);

        const agentsById = new Map<
          string,
          { id: string; session: { id: string }; inject: (raw: unknown) => Promise<void> }
        >();
        let sessionSeq = 0;
        const router = createRouterRuntime({
          hub,
          db: routerDb,
          homeDir: routerHome,
          llm: null,
          ownerDebounceMs: 0,
          now: () => new Date(currentNowMs),
          initialPolicy: {
            enabled: true,
            presenceMode: 'away',
            workHoursDest: 'wechat',
            offHoursDest: 'wechat',
            quietHoursEnabled: false,
          },
          ctx: {
            on: () => () => {},
            workspaceController: {
              create: async () => ({ workspace: { workspaceId: 'ws-p32-2' } }),
            },
            sessionController: {
              create: async () => {
                sessionSeq += 1;
                const id = `sess-p32-2-${sessionSeq}`;
                agentsById.set(id, {
                  id,
                  session: { id },
                  inject: async (raw: unknown) => {
                    const msg = (raw && typeof raw === 'object' ? raw : {}) as Record<string, any>;
                    const text =
                      (msg.content as Array<{ text?: string }>)
                        ?.map((p) => p.text ?? '')
                        .join('\n') ?? '';
                    injectedSessions.push({ sessionId: id, text });
                  },
                });
                return { sessionId: id };
              },
              resolveAgent: async (sessionId: string) =>
                agentsById.has(sessionId)
                  ? { agent: agentsById.get(sessionId) }
                  : { error: { code: 'session/not-found' } },
            },
            agents: {
              withoutInitiator: <T>(fn: () => T): T => fn(),
              get: (id: string) => agentsById.get(id),
            },
          },
        });

        try {
          const s1 = await router.ownerSession.ensureSession();
          assert.equal(s1, 'sess-p32-2-1', label);

          const nowIso = new Date(currentNowMs).toISOString();
          const makeDecision = (id: string, threadKey: string, summary: string) =>
            routerDb.upsertDecision({
              id,
              inboxId: `inb-${id}`,
              eventId: `ev-${id}`,
              source: 'github',
              threadKey,
              actor: 'alice',
              eventType: 'github.issue.updated',
              eventOccurredAt: nowIso,
              level: 'prepare',
              summary,
              reason: 'test',
              question: null,
              options: [],
              recommendedIndex: null,
              answeredOption: null,
              status: 'deferred',
              destination: 'defer',
              workerSessionId: null,
              subscriptionId: null,
              triageRestored: false,
              rawUrl: null,
              trustLevel: 'owner',
              createdAt: nowIso,
              updatedAt: nowIso,
            });

          const seedDeferredNotif = (notifId: string, decisionId: string, summary: string) =>
            routerDb.upsertNotification({
              id: notifId,
              decisionId,
              channel: 'defer',
              target: 'web',
              title: `[github] ${decisionId}`,
              summary,
              reason: 'deferred_test',
              rawUrl: null,
              status: 'deferred',
              dueAt: new Date(currentNowMs - 1_000).toISOString(),
              createdAt: nowIso,
              updatedAt: nowIso,
            });

          let expectedColdKey = '';
          const routerInternal = router as unknown as {
            routeNotification: (
              decision: ReturnType<typeof makeDecision>,
              options?: { urgent?: boolean; idempotencySuffix?: string },
            ) => Promise<unknown>;
          };

          if (notifPath === 'normal_notify') {
            const dec = makeDecision('dec-normal-1', 'github:org/repo#101', '普通通知冷重放');
            expectedColdKey = `router-notify:${dec.id}`;
            await routerInternal.routeNotification(dec, { urgent: true });
            assert.equal(actualSendCount, 1, label);
            assert.equal(injectedSessions.filter((x) => x.sessionId === 'sess-p32-2-1').length, 1, label);
          } else if (notifPath === 'restore_decision') {
            const dec = makeDecision('dec-restore-1', 'github:org/repo#102', '恢复通知冷重放');
            expectedColdKey = `router-notify:${dec.id}:restore`;
            await router.restoreDecision(dec.id);
            assert.equal(actualSendCount, 1, label);
            assert.equal(injectedSessions.filter((x) => x.sessionId === 'sess-p32-2-1').length, 1, label);
          } else if (notifPath === 'deferred_single') {
            const dec = makeDecision('dec-def-1', 'github:org/repo#103', '延期单条通知冷重放');
            seedDeferredNotif('notif-def-1', dec.id, dec.summary);
            expectedColdKey = `router-notify:${dec.id}:deferred:notif-def-1`;
            await router.tickDeferred();
            assert.equal(actualSendCount, 1, label);
            assert.equal(injectedSessions.filter((x) => x.sessionId === 'sess-p32-2-1').length, 1, label);
          } else {
            const d1 = makeDecision('dec-batch-1', 'github:org/repo#201', '批量任务一');
            const d2 = makeDecision('dec-batch-2', 'github:org/repo#202', '批量任务二');
            const d3 = makeDecision('dec-batch-3', 'github:org/repo#203', '批量任务三');
            seedDeferredNotif('nbf001-batch', d1.id, d1.summary);
            seedDeferredNotif('nbf002-batch', d2.id, d2.summary);
            seedDeferredNotif('nbf003-batch', d3.id, d3.summary);
            expectedColdKey = `router-batch:nbf001,nbf002,nbf003:${currentNowMs}`;
            await router.tickDeferred();
            assert.equal(actualSendCount, 1, label);
            const s1Batch = injectedSessions.filter((x) => x.sessionId === 'sess-p32-2-1');
            assert.equal(s1Batch.length, 1, label);
            assert.equal(s1Batch[0]!.text.split('\n').length, 3, label);
          }

          if (notifPath === 'restore_decision') {
            auto.save(
              { ...auto.settings().policy, controllerId: ownerB },
              auto.settings().revision,
            );
            const s2OwnerB = await router.ownerSession.ensureSession({ forceResolve: true });
            assert.equal(s2OwnerB, 'sess-p32-2-2', label);
            wxStore.db
              .prepare(
                `UPDATE proactive_deliveries SET session = ? WHERE idempotency_key = ?`,
              )
              .run(ownerB, expectedColdKey);
          } else {
            hub.revokeSessionPrincipal!('sess-p32-2-1');
            const s2 = await router.ownerSession.ensureSession({ forceResolve: true });
            assert.equal(s2, 'sess-p32-2-2', label);
          }

          for (let i = 0; i < 512; i += 1) {
            router.ownerSession.captureAndPinReceiptBinding(`p32-2-evict:${label}:${i}`);
          }
          assert.equal(router.ownerSession.hasReceiptLedgerEntry(expectedColdKey), false, label);

          if (notifPath === 'normal_notify') {
            const dec = routerDb.getDecision('dec-normal-1')!;
            await routerInternal.routeNotification(dec, { urgent: true });
          } else if (notifPath === 'restore_decision') {
            await router.restoreDecision('dec-restore-1');
          } else if (notifPath === 'deferred_single') {
            const dec = routerDb.getDecision('dec-def-1')!;
            seedDeferredNotif('notif-def-1', dec.id, dec.summary);
            await router.tickDeferred();
          } else {
            seedDeferredNotif('nbf001-batch', 'dec-batch-1', '批量任务一');
            seedDeferredNotif('nbf002-batch', 'dec-batch-2', '批量任务二');
            seedDeferredNotif('nbf003-batch', 'dec-batch-3', '批量任务三');
            await router.tickDeferred();
          }

          assert.equal(actualSendCount, 1, `${label}: wxarc must not send a second time`);
          assert.equal(
            injectedSessions.filter((x) => x.sessionId === 'sess-p32-2-2').length,
            0,
            `${label}: cold notification replay must inject 0 stale receipts into S2`,
          );
          assert.equal(
            router.ownerSession.isOutboundReceiptKeyRejected(expectedColdKey),
            true,
            `${label}: cold notification key must be tombstoned`,
          );

          if (mode === 'cordis' && notifPath === 'normal_notify') {
            hub.registerWechatTransport({
              send: async () => ({ status: 'staged', deliveryId: 'staged-p32-2' }),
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
                controllerId: ownerA,
                ownerRevision: auto.settings().ownerRevision,
              }),
            });
            const stagedDec = makeDecision('dec-staged-1', 'github:org/repo#301', '草稿模式保留测试');
            await routerInternal.routeNotification(stagedDec, { urgent: true });
            assert.equal(
              injectedSessions.filter((x) => x.sessionId === 'sess-p32-2-2').length,
              1,
              'staged non-replay notification must still inject push receipt',
            );
          }
        } finally {
          router.dispose();
          await auto.close();
          wxStore.close();
          routerDb.close();
          rmSync(rootDir, { recursive: true, force: true });
        }
      }
    }

    const rootDir = mkdtempSync(join(tmpdir(), 'p32-1-concurrent-restore-'));
    const wxDir = join(rootDir, 'wxarc');
    const routerHome = join(rootDir, 'router');
    const hub = applyHub({}, { inMemory: true, tickIntervalMs: 0 });
    const routerDb = openRouterDb({ inMemory: true });
    const wxStore = new Store(wxDir);
    const ownerA = 'wxid_owner_p32_restore';
    const nowMs = Date.parse('2026-12-22T15:00:00+08:00');
    let actualSendCount = 0;
    const injectedReceipts: Array<{ sessionId: string; text: string }> = [];

    const personas = {
      get: () => ({ id: 'p1', name: '测试人格', revision: 1 }),
      ready: () => ({ id: 'p1', name: '测试人格', revision: 1 }),
      defaultId: () => 'p1',
    } as any;

    const auto = new Automation({
      store: wxStore as any,
      listener: { status: () => ({ healthy: true }), wechatRoot: join(rootDir, 'wxid_bot_root') },
      cua: {
        prepare: async () => {
          const commitFn: any = async (
            _signal?: AbortSignal,
            cb?: { onBeforeClick?: () => void },
          ) => {
            cb?.onBeforeClick?.();
            actualSendCount += 1;
            return { confirmed: true, detail: 'ok' };
          };
          commitFn.supportsBeforeClickCallback = true;
          commitFn.discard = async () => {};
          return commitFn;
        },
      },
      personas,
      wxarcHome: wxDir,
      now: () => nowMs,
      proactiveRetryDelaysMs: [0],
      resolveTarget: async (ev: Record<string, any>) => ({
        kind: 'text',
        sourceId: String(ev.session || ''),
        title: String(ev.session || ''),
        search: String(ev.session || ''),
        wechatId: String(ev.session || ''),
        route: 'dm',
        uniqueTitle: true,
      }),
      enrich: async (ev: any) => ev,
      identify: async (ev: any) => ev,
      logger: createSilentLogger(),
    });
    auto.save(
      {
        ...auto.settings().policy,
        enabled: true,
        allChats: true,
        mode: 'send',
        provider: 'test',
        model: 'test',
        ownId: BOT_ID,
        instructions: '自然简短回复',
        personaId: 'p1',
        controllerId: ownerA,
      },
      auto.settings().revision,
    );

    const wxBridge = createWxarcBridge({
      automation: auto,
      listener: { status: () => ({ healthy: true }) },
    });
    const cordisTransport = createWechatTransport({
      hub,
      ctx: { get: (name: string) => (name === 'wxarcBridge' ? wxBridge : undefined) } as any,
      config: { mode: 'cordis' },
    });
    hub.registerWechatTransport(cordisTransport);
    auto.ownerReceiptSink = hub.injectOwnerReceipt?.bind(hub);
    auto.captureOwnerReceiptContext = hub.captureOwnerReceiptContext?.bind(hub);

    const agentsById = new Map<
      string,
      { id: string; session: { id: string }; inject: (raw: unknown) => Promise<void> }
    >();
    const router = createRouterRuntime({
      hub,
      db: routerDb,
      homeDir: routerHome,
      llm: null,
      ownerDebounceMs: 0,
      now: () => new Date(nowMs),
      initialPolicy: {
        enabled: true,
        presenceMode: 'away',
        workHoursDest: 'wechat',
        offHoursDest: 'wechat',
        quietHoursEnabled: false,
      },
      ctx: {
        on: () => () => {},
        workspaceController: {
          create: async () => ({ workspace: { workspaceId: 'ws-p32-restore' } }),
        },
        sessionController: {
          create: async () => {
            const id = 'sess-p32-restore-1';
            agentsById.set(id, {
              id,
              session: { id },
              inject: async (raw: unknown) => {
                await delay(15);
                const msg = (raw && typeof raw === 'object' ? raw : {}) as Record<string, any>;
                const text =
                  (msg.content as Array<{ text?: string }>)
                    ?.map((p) => p.text ?? '')
                    .join('\n') ?? '';
                injectedReceipts.push({ sessionId: id, text });
              },
            });
            return { sessionId: id };
          },
          resolveAgent: async (sessionId: string) =>
            agentsById.has(sessionId)
              ? { agent: agentsById.get(sessionId) }
              : { error: { code: 'session/not-found' } },
        },
        agents: {
          withoutInitiator: <T>(fn: () => T): T => fn(),
          get: (id: string) => agentsById.get(id),
        },
      },
    });

    try {
      const s1 = await router.ownerSession.ensureSession();
      assert.equal(s1, 'sess-p32-restore-1');

      const nowIso = new Date(nowMs).toISOString();
      for (let round = 1; round <= 3; round += 1) {
        const decId = `dec-concurrent-restore-${round}`;
        routerDb.upsertDecision({
          id: decId,
          inboxId: `inb-${decId}`,
          eventId: `ev-${decId}`,
          source: 'github',
          threadKey: `github:org/repo#${400 + round}`,
          actor: 'bot-user',
          eventType: 'github.issue.updated',
          eventOccurredAt: nowIso,
          level: 'ignore',
          summary: `并发恢复任务第 ${round} 轮`,
          reason: 'bot_filtered',
          question: null,
          options: [],
          recommendedIndex: null,
          answeredOption: null,
          status: 'filtered',
          destination: 'none',
          workerSessionId: null,
          subscriptionId: null,
          triageRestored: false,
          rawUrl: null,
          trustLevel: 'owner',
          createdAt: nowIso,
          updatedAt: nowIso,
        });

        await Promise.all([router.restoreDecision(decId), router.restoreDecision(decId)]);
        assert.equal(actualSendCount, round, `round ${round}: must send once to WeChat`);
        assert.equal(
          injectedReceipts.length,
          round,
          `round ${round}: concurrent restoreDecision must inject exactly 1 DSH receipt`,
        );
      }
    } finally {
      router.dispose();
      await auto.close();
      wxStore.close();
      routerDb.close();
      rmSync(rootDir, { recursive: true, force: true });
    }
    void t;
  });

  it('z13. Pass-33 P0-33-1: 8/8 evicted in-flight original notifications reject cross-owner and stale-session leaks despite newer S2/Owner-B tentative pin', async (t) => {
    const notifPaths = [
      'normal_notify',
      'restore_decision',
      'deferred_single',
      'batch_3_items',
    ] as const;
    const mutationModes = ['revoke_s1', 'switch_owner_b'] as const;

    for (const mutationMode of mutationModes) {
      for (const notifPath of notifPaths) {
        const label = `${mutationMode}:${notifPath}`;
        const rootDir = mkdtempSync(join(tmpdir(), `p33-1-${mutationMode}-${notifPath}-`));
        const wxDir = join(rootDir, 'wxarc');
        const routerHome = join(rootDir, 'router');
        const hub = applyHub({}, { inMemory: true, tickIntervalMs: 0 });
        const routerDb = openRouterDb({ inMemory: true });
        const wxStore = new Store(wxDir);
        const ownerA = 'wxid_owner_p33_1_a';
        const ownerB = 'wxid_owner_p33_1_b';
        const currentNowMs = Date.parse('2026-12-23T10:00:00+08:00');
        let actualSendCount = 0;
        const injectedSessions: Array<{ sessionId: string; text: string }> = [];
        const heldGates: Array<{ release: () => void }> = [];
        let holdRemainingCount = 0;
        let onHoldReached: (() => void) | null = null;

        const personas = {
          get: () => ({ id: 'p1', name: '测试人格', revision: 1 }),
          ready: () => ({ id: 'p1', name: '测试人格', revision: 1 }),
          defaultId: () => 'p1',
        } as any;

        const auto = new Automation({
          store: wxStore as any,
          listener: { status: () => ({ healthy: true }), wechatRoot: join(rootDir, 'wxid_bot_root') },
          cua: {
            prepare: async () => {
              const commitFn: any = async (
                _signal?: AbortSignal,
                cb?: { onBeforeClick?: () => void },
              ) => {
                cb?.onBeforeClick?.();
                actualSendCount += 1;
                return { confirmed: true, detail: 'ok' };
              };
              commitFn.supportsBeforeClickCallback = true;
              commitFn.discard = async () => {};
              return commitFn;
            },
          },
          personas,
          wxarcHome: wxDir,
          now: () => currentNowMs,
          proactiveRetryDelaysMs: [0],
          resolveTarget: async (ev: Record<string, any>) => ({
            kind: 'text',
            sourceId: String(ev.session || ''),
            title: String(ev.session || ''),
            search: String(ev.session || ''),
            wechatId: String(ev.session || ''),
            route: 'dm',
            uniqueTitle: true,
          }),
          enrich: async (ev: any) => ev,
          identify: async (ev: any) => ev,
          logger: createSilentLogger(),
        });
        auto.save(
          {
            ...auto.settings().policy,
            enabled: true,
            allChats: true,
            mode: 'send',
            provider: 'test',
            model: 'test',
            ownId: BOT_ID,
            instructions: '自然简短回复',
            personaId: 'p1',
            controllerId: ownerA,
          },
          auto.settings().revision,
        );

        const wxBridge = createWxarcBridge({
          automation: auto,
          listener: { status: () => ({ healthy: true }) },
        });
        const httpTransport = createWechatTransport({
          hub,
          config: {
            mode: 'http',
            remoteBaseUrl: 'http://127.0.0.1:18799',
            bridgeToken: 'tok-p33-1',
          },
          fetchImpl: async (url, init) => {
            const urlStr = String(url);
            if (urlStr.endsWith('/wxarc/bridge/status')) {
              const st = await wxBridge.status();
              return new Response(JSON.stringify(st), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              });
            }
            const payload = JSON.parse(String(init?.body ?? '{}')) as Record<string, any>;
            const res = await wxBridge.send({
              chatId: String(payload.chatId || ''),
              text: payload.text as string | string[],
              idempotencyKey: String(payload.idempotencyKey || ''),
              mode: payload.mode === 'draft' ? 'draft' : 'send',
              reason: typeof payload.reason === 'string' ? payload.reason : undefined,
              skipOwnerReceipt: payload.skipOwnerReceipt === true,
              ...(typeof payload.requireOwnerId === 'string'
                ? { requireOwnerId: payload.requireOwnerId }
                : {}),
              ...(typeof payload.ownerRevision === 'number'
                ? { ownerRevision: payload.ownerRevision }
                : {}),
            });
            if (holdRemainingCount > 0) {
              holdRemainingCount -= 1;
              const gate: { release: () => void } = { release: () => {} };
              const wait = new Promise<void>((resolve) => {
                gate.release = resolve;
              });
              heldGates.push(gate);
              const notify = onHoldReached;
              onHoldReached = null;
              notify?.();
              await wait;
            }
            return new Response(JSON.stringify(res), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          },
        });
        hub.registerWechatTransport(httpTransport);
        auto.ownerReceiptSink = hub.injectOwnerReceipt?.bind(hub);
        auto.captureOwnerReceiptContext = hub.captureOwnerReceiptContext?.bind(hub);
        auto.releaseOwnerReceiptCapture = hub.releaseOwnerReceiptCapture?.bind(hub);

        const agentsById = new Map<
          string,
          { id: string; session: { id: string }; inject: (raw: unknown) => Promise<void> }
        >();
        let sessionSeq = 0;
        const router = createRouterRuntime({
          hub,
          db: routerDb,
          homeDir: routerHome,
          llm: null,
          ownerDebounceMs: 0,
          now: () => new Date(currentNowMs),
          initialPolicy: {
            enabled: true,
            presenceMode: 'away',
            workHoursDest: 'wechat',
            offHoursDest: 'wechat',
            quietHoursEnabled: false,
          },
          ctx: {
            on: () => () => {},
            workspaceController: {
              create: async () => ({ workspace: { workspaceId: 'ws-p33-1' } }),
            },
            sessionController: {
              create: async () => {
                sessionSeq += 1;
                const id = `sess-p33-1-${sessionSeq}`;
                agentsById.set(id, {
                  id,
                  session: { id },
                  inject: async (raw: unknown) => {
                    const msg = (raw && typeof raw === 'object' ? raw : {}) as Record<string, any>;
                    const text =
                      (msg.content as Array<{ text?: string }>)
                        ?.map((p) => p.text ?? '')
                        .join('\n') ?? '';
                    injectedSessions.push({ sessionId: id, text });
                  },
                });
                return { sessionId: id };
              },
              resolveAgent: async (sessionId: string) =>
                agentsById.has(sessionId)
                  ? { agent: agentsById.get(sessionId) }
                  : { error: { code: 'session/not-found' } },
            },
            agents: {
              withoutInitiator: <T>(fn: () => T): T => fn(),
              get: (id: string) => agentsById.get(id),
            },
          },
        });

        try {
          const s1 = await router.ownerSession.ensureSession();
          assert.equal(s1, 'sess-p33-1-1', label);

          const nowIso = new Date(currentNowMs).toISOString();
          const makeDecision = (id: string, threadKey: string, summary: string) =>
            routerDb.upsertDecision({
              id,
              inboxId: `inb-${id}`,
              eventId: `ev-${id}`,
              source: 'github',
              threadKey,
              actor: 'alice',
              eventType: 'github.issue.updated',
              eventOccurredAt: nowIso,
              level: 'prepare',
              summary,
              reason: 'test',
              question: null,
              options: [],
              recommendedIndex: null,
              answeredOption: null,
              status: 'deferred',
              destination: 'defer',
              workerSessionId: null,
              subscriptionId: null,
              triageRestored: false,
              rawUrl: null,
              trustLevel: 'owner',
              createdAt: nowIso,
              updatedAt: nowIso,
            });
          const seedDeferredNotif = (notifId: string, decisionId: string, summary: string) =>
            routerDb.upsertNotification({
              id: notifId,
              decisionId,
              channel: 'defer',
              target: 'web',
              title: `[github] ${decisionId}`,
              summary,
              reason: 'deferred_test',
              rawUrl: null,
              status: 'deferred',
              dueAt: new Date(currentNowMs - 1_000).toISOString(),
              createdAt: nowIso,
              updatedAt: nowIso,
            });

          const routerInternal = router as unknown as {
            routeNotification: (
              decision: ReturnType<typeof makeDecision>,
              options?: { urgent?: boolean; idempotencySuffix?: string },
            ) => Promise<unknown>;
          };

          const triggerNotif = (summaryPrefix: string): { key: string; promise: Promise<unknown> } => {
            if (notifPath === 'normal_notify') {
              const dec = makeDecision('dec-p33-normal', 'github:org/repo#9', `${summaryPrefix}-PRIVATE-ORIGINAL`);
              return {
                key: `router-notify:${dec.id}`,
                promise: routerInternal.routeNotification(dec, { urgent: true }),
              };
            }
            if (notifPath === 'restore_decision') {
              const dec = makeDecision('dec-p33-restore', 'github:org/repo#10', `${summaryPrefix}-PRIVATE-RESTORE`);
              return {
                key: `router-notify:${dec.id}:restore`,
                promise: router.restoreDecision(dec.id),
              };
            }
            if (notifPath === 'deferred_single') {
              const dec = makeDecision('dec-p33-def', 'github:org/repo#11', `${summaryPrefix}-PRIVATE-DEFERRED`);
              seedDeferredNotif('notif-p33-def', dec.id, dec.summary);
              return {
                key: `router-notify:${dec.id}:deferred:notif-p33-def`,
                promise: router.tickDeferred(),
              };
            }
            const d1 = makeDecision('dec-p33-b1', 'github:org/repo#12', `${summaryPrefix}-BATCH-1`);
            const d2 = makeDecision('dec-p33-b2', 'github:org/repo#13', `${summaryPrefix}-BATCH-2`);
            const d3 = makeDecision('dec-p33-b3', 'github:org/repo#14', `${summaryPrefix}-BATCH-3`);
            seedDeferredNotif('np33b1-x', d1.id, d1.summary);
            seedDeferredNotif('np33b2-x', d2.id, d2.summary);
            seedDeferredNotif('np33b3-x', d3.id, d3.summary);
            return {
              key: `router-batch:np33b1,np33b2,np33b3:${currentNowMs}`,
              promise: router.tickDeferred(),
            };
          };

          holdRemainingCount = 1;
          const firstHeld = new Promise<void>((resolve) => {
            onHoldReached = resolve;
          });
          const first = triggerNotif('OWNER-A');
          await firstHeld;
          assert.equal(actualSendCount, 1, label);

          if (mutationMode === 'switch_owner_b') {
            auto.save(
              { ...auto.settings().policy, controllerId: ownerB },
              auto.settings().revision,
            );
            const s2 = await router.ownerSession.ensureSession({ forceResolve: true });
            assert.equal(s2, 'sess-p33-1-2', label);
            wxStore.db
              .prepare(`UPDATE proactive_deliveries SET session = ? WHERE idempotency_key = ?`)
              .run(ownerB, first.key);
          } else {
            hub.revokeSessionPrincipal!('sess-p33-1-1');
            const s2 = await router.ownerSession.ensureSession({ forceResolve: true });
            assert.equal(s2, 'sess-p33-1-2', label);
          }

          for (let i = 0; i < 512; i += 1) {
            const evictCap = router.ownerSession.captureAndPinReceiptBinding(`p33-1-evict:${label}:${i}`);
            router.ownerSession.releaseReceiptCapture(evictCap.captureToken);
          }
          assert.equal(router.ownerSession.hasReceiptLedgerEntry(first.key), false, label);

          holdRemainingCount = 1;
          const secondHeld = new Promise<void>((resolve) => {
            onHoldReached = resolve;
          });
          const second = triggerNotif('OWNER-B');
          await secondHeld;

          heldGates[0]!.release();
          await first.promise;
          heldGates[1]!.release();
          await second.promise;

          assert.equal(actualSendCount, 1, `${label}: wxarc must not send a second time`);
          assert.equal(
            injectedSessions.filter((x) => x.sessionId === 'sess-p33-1-2').length,
            0,
            `${label}: evicted in-flight S1/Owner-A original send must NEVER leak into S2/Owner-B`,
          );
          assert.equal(
            router.ownerSession.getActiveReceiptCaptureCount(),
            0,
            `${label}: all capture tokens must be released cleanly`,
          );
        } finally {
          for (const g of heldGates) g.release();
          router.dispose();
          await auto.close();
          wxStore.close();
          routerDb.close();
          rmSync(rootDir, { recursive: true, force: true });
        }
      }
    }

    const revDir = mkdtempSync(join(tmpdir(), 'p33-1-512-real-sends-'));
    const revWxDir = join(revDir, 'wxarc');
    const revRouterHome = join(revDir, 'router');
    const revHub = applyHub({}, { inMemory: true, tickIntervalMs: 0 });
    const revRouterDb = openRouterDb({ inMemory: true });
    const revStore = new Store(revWxDir);
    const ownerA = 'wxid_owner_p33_rev_a';
    const ownerB = 'wxid_owner_p33_rev_b';
    const injectedRev: Array<{ sessionId: string; text: string }> = [];
    let holdFirst = true;
    const firstGate: { release?: () => void } = {};
    let firstArrivedResolve: (() => void) | null = null;
    const firstArrived = new Promise<void>((resolve) => {
      firstArrivedResolve = resolve;
    });
    const revAuto = new Automation({
      store: revStore as any,
      listener: { status: () => ({ healthy: true }), wechatRoot: join(revDir, 'wxid_bot_root') },
      cua: {
        prepare: async () => {
          const commitFn: any = async (_signal?: AbortSignal, cb?: { onBeforeClick?: () => void }) => {
            cb?.onBeforeClick?.();
            return { confirmed: true, detail: 'ok' };
          };
          commitFn.supportsBeforeClickCallback = true;
          commitFn.discard = async () => {};
          return commitFn;
        },
      },
      personas: {
        get: () => ({ id: 'p1', name: '测试人格', revision: 1 }),
        ready: () => ({ id: 'p1', name: '测试人格', revision: 1 }),
        defaultId: () => 'p1',
      } as any,
      wxarcHome: revWxDir,
      proactiveRetryDelaysMs: [0],
      resolveTarget: async (ev: Record<string, any>) => ({
        kind: 'text',
        sourceId: String(ev.session || ''),
        title: String(ev.session || ''),
        search: String(ev.session || ''),
        wechatId: String(ev.session || ''),
        route: 'dm',
        uniqueTitle: true,
      }),
      enrich: async (ev: any) => ev,
      identify: async (ev: any) => ev,
      logger: createSilentLogger(),
    });
    revAuto.save(
      {
        ...revAuto.settings().policy,
        enabled: true,
        allChats: true,
        mode: 'send',
        provider: 'test',
        model: 'test',
        ownId: BOT_ID,
        instructions: '自然简短回复',
        personaId: 'p1',
        controllerId: ownerA,
      },
      revAuto.settings().revision,
    );
    const revBridge = createWxarcBridge({
      automation: revAuto,
      listener: { status: () => ({ healthy: true }) },
    });
    const revTransport = createWechatTransport({
      hub: revHub,
      config: { mode: 'http', remoteBaseUrl: 'http://127.0.0.1:18799', bridgeToken: 'tok-rev' },
      fetchImpl: async (url, init) => {
        if (String(url).endsWith('/wxarc/bridge/status')) {
          return new Response(JSON.stringify(await revBridge.status()), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        const payload = JSON.parse(String(init?.body ?? '{}')) as Record<string, any>;
        const res = await revBridge.send({
          chatId: String(payload.chatId || ''),
          text: payload.text as string | string[],
          idempotencyKey: String(payload.idempotencyKey || ''),
          mode: 'send',
          reason: typeof payload.reason === 'string' ? payload.reason : undefined,
          skipOwnerReceipt: payload.skipOwnerReceipt === true,
        });
        if (holdFirst && payload.idempotencyKey === 'p33-rev-orig') {
          holdFirst = false;
          firstArrivedResolve?.();
          await new Promise<void>((resolve) => {
            firstGate.release = resolve;
          });
        }
        return new Response(JSON.stringify(res), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    revHub.registerWechatTransport(revTransport);
    const revAgents = new Map<string, any>();
    let revSeq = 0;
    const revRouter = createRouterRuntime({
      hub: revHub,
      db: revRouterDb,
      homeDir: revRouterHome,
      llm: null,
      ownerDebounceMs: 0,
      ctx: {
        on: () => () => {},
        workspaceController: { create: async () => ({ workspace: { workspaceId: 'ws-rev' } }) },
        sessionController: {
          create: async () => {
            revSeq += 1;
            const id = `sess-rev-${revSeq}`;
            revAgents.set(id, {
              id,
              session: { id },
              inject: async (raw: any) => {
                injectedRev.push({
                  sessionId: id,
                  text: (raw?.content ?? []).map((p: any) => p.text ?? '').join('\n'),
                });
              },
            });
            return { sessionId: id };
          },
          resolveAgent: async (sid: string) =>
            revAgents.has(sid) ? { agent: revAgents.get(sid) } : { error: { code: 'session/not-found' } },
        },
        agents: {
          withoutInitiator: <T>(fn: () => T): T => fn(),
          get: (id: string) => revAgents.get(id),
        },
      },
    });
    try {
      const s1 = await revRouter.ownerSession.ensureSession();
      assert.equal(s1, 'sess-rev-1');
      const origPromise = revTransport.send({
        chatId: ownerA,
        text: '旧版本 rev1 原始回执',
        idempotencyKey: 'p33-rev-orig',
        mode: 'send',
        reason: 'manual',
      });
      await firstArrived;

      revAuto.save({ ...revAuto.settings().policy, controllerId: ownerB }, revAuto.settings().revision);
      revAuto.save({ ...revAuto.settings().policy, controllerId: ownerA }, revAuto.settings().revision);
      await revRouter.ownerSession.ensureSession({ forceResolve: true });

      for (let i = 0; i < 512; i += 1) {
        const cap = revRouter.ownerSession.captureAndPinReceiptBinding(`p33-real-evict-${i}`);
        revRouter.ownerSession.releaseReceiptCapture(cap.captureToken);
      }
      assert.equal(revRouter.ownerSession.hasReceiptLedgerEntry('p33-rev-orig'), false);

      firstGate.release?.();
      await origPromise;
      assert.equal(
        injectedRev.length,
        0,
        'evicted rev-1 original send must NOT inject into rev-3 owner session',
      );
      assert.equal(revRouter.ownerSession.getActiveReceiptCaptureCount(), 0);
    } finally {
      firstGate.release?.();
      revRouter.dispose();
      await revAuto.close();
      revStore.close();
      revRouterDb.close();
      rmSync(revDir, { recursive: true, force: true });
    }
    void t;
  });

  it('z14. Pass-33 P0-33-2: sendBusyExactMemoDirect pins pre-send binding and blocks cold replays into S2 across Cordis and HTTP while preserving S1 follow-up continuity', async (t) => {
    for (const mode of ['cordis', 'http'] as const) {
      const rootDir = mkdtempSync(join(tmpdir(), `p33-2-${mode}-`));
      const wxDir = join(rootDir, 'wxarc');
      const routerHome = join(rootDir, 'router');
      const hub = applyHub({}, { inMemory: true, tickIntervalMs: 0 });
      const routerDb = openRouterDb({ inMemory: true });
      const wxStore = new Store(wxDir);
      const ownerA = 'wxid_owner_p33_2';
      let actualSendCount = 0;
      let holdNextSend = false;
      let sendReachedResolve: (() => void) | null = null;
      const heldSendGate: { release?: () => void } = {};

      const auto = new Automation({
        store: wxStore as any,
        listener: { status: () => ({ healthy: true }), wechatRoot: join(rootDir, 'wxid_bot_root') },
        cua: {
          prepare: async () => {
            const commitFn: any = async (_signal?: AbortSignal, cb?: { onBeforeClick?: () => void }) => {
              cb?.onBeforeClick?.();
              actualSendCount += 1;
              return { confirmed: true, detail: 'ok' };
            };
            commitFn.supportsBeforeClickCallback = true;
            commitFn.discard = async () => {};
            return commitFn;
          },
        },
        personas: {
          get: () => ({ id: 'p1', name: '测试人格', revision: 1 }),
          ready: () => ({ id: 'p1', name: '测试人格', revision: 1 }),
          defaultId: () => 'p1',
        } as any,
        wxarcHome: wxDir,
        proactiveRetryDelaysMs: [0],
        memoEligibilityChecker: (memoId, planId, planRevision) =>
          hub.checkMemoDeliveryEligibility(memoId, planId, planRevision),
        resolveTarget: async (ev: Record<string, any>) => ({
          kind: 'text',
          sourceId: String(ev.session || ''),
          title: String(ev.session || ''),
          search: String(ev.session || ''),
          wechatId: String(ev.session || ''),
          route: 'dm',
          uniqueTitle: true,
        }),
        enrich: async (ev: any) => ev,
        identify: async (ev: any) => ev,
        logger: createSilentLogger(),
      });
      auto.save(
        {
          ...auto.settings().policy,
          enabled: true,
          allChats: true,
          mode: 'send',
          provider: 'test',
          model: 'test',
          ownId: BOT_ID,
          instructions: '自然简短回复',
          personaId: 'p1',
          controllerId: ownerA,
        },
        auto.settings().revision,
      );
      const wxBridge = createWxarcBridge({
        automation: auto,
        listener: { status: () => ({ healthy: true }) },
      });
      const baseCordis = createWechatTransport({
        hub,
        ctx: { get: (name: string) => (name === 'wxarcBridge' ? wxBridge : undefined) } as any,
        config: { mode: 'cordis' },
      });
      const transport =
        mode === 'cordis'
          ? {
              send: async (input: any, signal?: AbortSignal) => {
                const res = await baseCordis.send(input, signal);
                if (holdNextSend) {
                  holdNextSend = false;
                  sendReachedResolve?.();
                  await new Promise<void>((resolve) => {
                    heldSendGate.release = resolve;
                  });
                }
                return res;
              },
              triggerMemoNudge: (input: any, signal?: AbortSignal) =>
                baseCordis.triggerMemoNudge(input, signal),
              queryMemoJobStatus: (input: any, signal?: AbortSignal) =>
                baseCordis.queryMemoJobStatus(input, signal),
              recentMessages: (params: any, signal?: AbortSignal) =>
                baseCordis.recentMessages(params, signal),
              getAtmosphere: (params: any, signal?: AbortSignal) =>
                baseCordis.getAtmosphere(params, signal),
              status: (signal?: AbortSignal) => baseCordis.status(signal),
            }
          : createWechatTransport({
              hub,
              config: { mode: 'http', remoteBaseUrl: 'http://127.0.0.1:18799', bridgeToken: 'tok-p33-2' },
              fetchImpl: async (url, init) => {
                if (String(url).endsWith('/wxarc/bridge/status')) {
                  return new Response(JSON.stringify(await wxBridge.status()), {
                    status: 200,
                    headers: { 'content-type': 'application/json' },
                  });
                }
                const payload = JSON.parse(String(init?.body ?? '{}')) as Record<string, any>;
                const res = await wxBridge.send({
                  chatId: String(payload.chatId || ''),
                  text: payload.text as string | string[],
                  idempotencyKey: String(payload.idempotencyKey || ''),
                  mode: 'send',
                  reason: typeof payload.reason === 'string' ? payload.reason : undefined,
                  skipOwnerReceipt: payload.skipOwnerReceipt === true,
                  memoRef: payload.memoRef,
                  requireOwnerId: payload.requireOwnerId,
                  ownerRevision: payload.ownerRevision,
                });
                if (holdNextSend) {
                  holdNextSend = false;
                  sendReachedResolve?.();
                  await new Promise<void>((resolve) => {
                    heldSendGate.release = resolve;
                  });
                }
                return new Response(JSON.stringify(res), {
                  status: 200,
                  headers: { 'content-type': 'application/json' },
                });
              },
            });
      hub.registerWechatTransport(transport);
      hub.registerMemoEngine?.({
        checkDeliveryEligibility: () => ({ eligible: true }),
      } as any);
      auto.memoEligibilityChecker = hub.checkMemoDeliveryEligibility?.bind(hub);
      auto.ownerReceiptSink = hub.injectOwnerReceipt?.bind(hub);
      auto.captureOwnerReceiptContext = hub.captureOwnerReceiptContext?.bind(hub);
      auto.releaseOwnerReceiptCapture = hub.releaseOwnerReceiptCapture?.bind(hub);

      const injectedBySession = new Map<string, string[]>();
      const promptInputsBySession = new Map<string, Array<{ text: string; requestId: string }>>();
      const turnSeqBySession = new Map<string, number>();
      const agentsById = new Map<string, any>();
      const listeners = new Set<(session: any, event: any) => void>();
      let sessionSeq = 0;

      const makeCtx = () => ({
        on: (ev: string, fn: any) => {
          if (ev === 'session/event') listeners.add(fn);
          return () => listeners.delete(fn);
        },
        workspaceController: { create: async () => ({ workspace: { workspaceId: 'ws-p33-2' } }) },
        sessionController: {
          create: async () => {
            sessionSeq += 1;
            const id = `sess-p33-2-${sessionSeq}`;
            injectedBySession.set(id, []);
            promptInputsBySession.set(id, []);
            agentsById.set(id, {
              id,
              session: { id },
              inject: async (raw: any) => {
                const txt = (raw?.content ?? []).map((p: any) => p.text ?? '').join('\n');
                injectedBySession.get(id)!.push(txt);
              },
            });
            return { sessionId: id };
          },
          resolveAgent: async (sid: string) =>
            agentsById.has(sid) ? { agent: agentsById.get(sid) } : { error: { code: 'session/not-found' } },
          prompt: async (req: any) => {
            const sid = String(req?.sessionId ?? req?.address?.sessionId ?? '');
            const txt = (req?.content ?? []).map((p: any) => p.text ?? '').join('\n');
            const requestId = String(req?.requestId ?? '');
            promptInputsBySession.get(sid)?.push({ text: txt, requestId });
            const nextTurn = (turnSeqBySession.get(sid) ?? 0) + 1;
            turnSeqBySession.set(sid, nextTurn);
            return { turn: nextTurn };
          },
        },
        agents: {
          withoutInitiator: <T>(fn: () => T): T => fn(),
          get: (id: string) => agentsById.get(id),
        },
      });

      const emitEvent = (sessionId: string, event: any) => {
        for (const fn of [...listeners]) {
          fn({ id: sessionId }, event);
        }
      };

      const router1 = createRouterRuntime({
        hub,
        db: routerDb,
        homeDir: routerHome,
        llm: null,
        ownerDebounceMs: 0,
        ctx: makeCtx(),
      });
      let router2: ReturnType<typeof createRouterRuntime> | null = null;
      try {
        const s1 = await router1.ownerSession.ensureSession();
        assert.equal(s1, 'sess-p33-2-1', mode);

        await hub.dispatchAdminWechatMessage!({
          session: ownerA,
          senderId: ownerA,
          text: '先帮我跑个长任务',
          seq: 1,
          timestamp: Date.now(),
        });
        for (let i = 0; i < 40 && promptInputsBySession.get('sess-p33-2-1')!.length < 1; i += 1) {
          await delay(5);
        }
        assert.equal(promptInputsBySession.get('sess-p33-2-1')!.length, 1, mode);

        holdNextSend = true;
        const sendReached = new Promise<void>((resolve) => {
          sendReachedResolve = resolve;
        });
        const memoInput = {
          memoId: `memo-p33-2-cold-${mode}`,
          chatId: ownerA,
          kind: 'time_nudge' as const,
          intent: 'explicit' as const,
          timeMode: 'exact' as const,
          title: '记得核对清单',
          basis: '精确提醒测试',
        };
        const firstMemoPromise = router1.ownerSession.enqueueMemo(memoInput, ownerA);
        await sendReached;
        assert.equal(actualSendCount, 1, mode);

        router1.dispose();
        heldSendGate.release?.();
        await firstMemoPromise.catch(() => null);

        hub.revokeSessionPrincipal!('sess-p33-2-1');
        router2 = createRouterRuntime({
          hub,
          db: routerDb,
          homeDir: routerHome,
          llm: null,
          ownerDebounceMs: 0,
          ctx: makeCtx(),
        });
        const s2 = await router2.ownerSession.ensureSession({ forceResolve: true });
        assert.equal(s2, 'sess-p33-2-2', mode);

        await hub.dispatchAdminWechatMessage!({
          session: ownerA,
          senderId: ownerA,
          text: 'S2 的普通任务',
          seq: 2,
          timestamp: Date.now(),
        });
        for (let i = 0; i < 40 && promptInputsBySession.get('sess-p33-2-2')!.length < 1; i += 1) {
          await delay(5);
        }
        assert.equal(promptInputsBySession.get('sess-p33-2-2')!.length, 1, mode);

        const replayMemoRes = await router2.ownerSession.enqueueMemo(memoInput, ownerA);
        assert.equal(replayMemoRes?.status, 'sent', mode);
        assert.equal(actualSendCount, 1, `${mode}: wxarc must replay without re-sending`);

        const s2Req1 = promptInputsBySession.get('sess-p33-2-2')![0]!.requestId;
        emitEvent('sess-p33-2-2', { type: 'turn/start', data: { turn: 1 } });
        emitEvent('sess-p33-2-2', {
          type: 'user/message',
          data: { id: 'u-p33-2-1', source: { kind: 'user', rpcId: s2Req1 } },
        });
        emitEvent('sess-p33-2-2', {
          type: 'assistant/message',
          data: { turn: 1, message: { content: [{ type: 'text', text: 'S2 任务完成' }] } },
        });
        emitEvent('sess-p33-2-2', { type: 'turn/end', data: { turn: 1, reason: 'completed' } });
        await delay(30);

        assert.equal(
          injectedBySession.get('sess-p33-2-2')!.length,
          0,
          `${mode}: cold busy exact memo replay must inject 0 stale receipts into S2`,
        );

        await hub.dispatchAdminWechatMessage!({
          session: ownerA,
          senderId: ownerA,
          text: 'S2 第二轮长任务',
          seq: 3,
          timestamp: Date.now(),
        });
        for (let i = 0; i < 40 && promptInputsBySession.get('sess-p33-2-2')!.length < 2; i += 1) {
          await delay(5);
        }
        assert.equal(promptInputsBySession.get('sess-p33-2-2')!.length, 2, mode);
        const s2Req2 = promptInputsBySession.get('sess-p33-2-2')![1]!.requestId;
        emitEvent('sess-p33-2-2', { type: 'turn/start', data: { turn: 2 } });
        emitEvent('sess-p33-2-2', {
          type: 'user/message',
          data: { id: 'u-p33-2-2', source: { kind: 'user', rpcId: s2Req2 } },
        });
        const positiveMemoRes = await router2.ownerSession.enqueueMemo(
          {
            memoId: `memo-p33-2-live-${mode}`,
            chatId: ownerA,
            kind: 'time_nudge',
            intent: 'explicit',
            timeMode: 'exact',
            title: '核对新清单',
            basis: '正常 S2 精确提醒',
          },
          ownerA,
        );
        assert.equal(positiveMemoRes?.status, 'sent', mode);
        assert.equal(actualSendCount, 3, mode);

        emitEvent('sess-p33-2-2', {
          type: 'assistant/message',
          data: { turn: 2, message: { content: [{ type: 'text', text: 'S2 第二轮完成' }] } },
        });
        emitEvent('sess-p33-2-2', { type: 'turn/end', data: { turn: 2, reason: 'completed' } });
        for (let i = 0; i < 40 && injectedBySession.get('sess-p33-2-2')!.length < 1; i += 1) {
          await delay(10);
        }

        const s2Injects = injectedBySession.get('sess-p33-2-2')!;
        assert.equal(s2Injects.length, 1, `${mode}: live busy exact memo must inject once into unchanged session`);
        assert.match(s2Injects[0]!, /核对新清单/, mode);
        assert.equal(router2.ownerSession.getActiveReceiptCaptureCount(), 0, mode);

        await hub.dispatchAdminWechatMessage!({
          session: ownerA,
          senderId: ownerA,
          text: '哪份？',
          seq: 4,
          timestamp: Date.now(),
        });
        for (let i = 0; i < 40 && promptInputsBySession.get('sess-p33-2-2')!.length < 3; i += 1) {
          await delay(5);
        }
        assert.equal(promptInputsBySession.get('sess-p33-2-2')!.length, 3, mode);
        assert.match(promptInputsBySession.get('sess-p33-2-2')![2]!.text, /哪份？/, mode);
      } finally {
        heldSendGate.release?.();
        router1.dispose();
        router2?.dispose();
        await auto.close();
        wxStore.close();
        routerDb.close();
        rmSync(rootDir, { recursive: true, force: true });
      }
    }
    void t;
  });

  it('z15. Pass-33 P1-33-1: Router recreation preserves 4/4 in-flight receipts on unchanged S1 and send failures/throws leak zero capture tokens', async (t) => {
    const entrypoints = ['automation', 'bridge', 'cordis', 'http'] as const;

    for (const entrypoint of entrypoints) {
      const rootDir = mkdtempSync(join(tmpdir(), `p33-p1-1-${entrypoint}-`));
      const wxDir = join(rootDir, 'wxarc');
      const routerHome = join(rootDir, 'router');
      const hub = applyHub({}, { inMemory: true, tickIntervalMs: 0 });
      const routerDb = openRouterDb({ inMemory: true });
      const wxStore = new Store(wxDir);
      const ownerA = 'wxid_owner_p33_p1_1';
      let actualSendCount = 0;
      const injectedBySession: Array<{ sessionId: string; text: string }> = [];
      let holdNextHttp = false;
      let httpSentResolve: (() => void) | null = null;
      const httpGateP1: { release?: () => void } = {};

      const auto = new Automation({
        store: wxStore as any,
        listener: { status: () => ({ healthy: true }), wechatRoot: join(rootDir, 'wxid_bot_root') },
        cua: {
          prepare: async () => {
            const commitFn: any = async (_signal?: AbortSignal, cb?: { onBeforeClick?: () => void }) => {
              cb?.onBeforeClick?.();
              actualSendCount += 1;
              return { confirmed: true, detail: 'ok' };
            };
            commitFn.supportsBeforeClickCallback = true;
            commitFn.discard = async () => {};
            return commitFn;
          },
        },
        personas: {
          get: () => ({ id: 'p1', name: '测试人格', revision: 1 }),
          ready: () => ({ id: 'p1', name: '测试人格', revision: 1 }),
          defaultId: () => 'p1',
        } as any,
        wxarcHome: wxDir,
        proactiveRetryDelaysMs: [0],
        memoEligibilityChecker: (memoId, planId, planRevision) =>
          hub.checkMemoDeliveryEligibility(memoId, planId, planRevision),
        resolveTarget: async (ev: Record<string, any>) => ({
          kind: 'text',
          sourceId: String(ev.session || ''),
          title: String(ev.session || ''),
          search: String(ev.session || ''),
          wechatId: String(ev.session || ''),
          route: 'dm',
          uniqueTitle: true,
        }),
        enrich: async (ev: any) => ev,
        identify: async (ev: any) => ev,
        logger: createSilentLogger(),
      });
      auto.save(
        {
          ...auto.settings().policy,
          enabled: true,
          allChats: true,
          mode: 'send',
          provider: 'test',
          model: 'test',
          ownId: BOT_ID,
          instructions: '自然简短回复',
          personaId: 'p1',
          controllerId: ownerA,
        },
        auto.settings().revision,
      );
      const wxBridge = createWxarcBridge({
        automation: auto,
        listener: { status: () => ({ healthy: true }) },
      });
      const httpTransport = createWechatTransport({
        hub,
        config: { mode: 'http', remoteBaseUrl: 'http://127.0.0.1:18799', bridgeToken: 'tok-p33-p1-1' },
        fetchImpl: async (url, init) => {
          if (String(url).endsWith('/wxarc/bridge/status')) {
            return new Response(JSON.stringify(await wxBridge.status()), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          }
          const payload = JSON.parse(String(init?.body ?? '{}')) as Record<string, any>;
          const res = await wxBridge.send({
            chatId: String(payload.chatId || ''),
            text: payload.text as string | string[],
            idempotencyKey: String(payload.idempotencyKey || ''),
            mode: 'send',
            reason: typeof payload.reason === 'string' ? payload.reason : undefined,
            skipOwnerReceipt: payload.skipOwnerReceipt === true,
            ...(payload.receiptOrigin ? { receiptOrigin: payload.receiptOrigin } : {}),
          });
          if (holdNextHttp) {
            holdNextHttp = false;
            httpSentResolve?.();
            await new Promise<void>((resolve) => {
              httpGateP1.release = resolve;
            });
          }
          return new Response(JSON.stringify(res), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        },
      });
      const cordisTransport = createWechatTransport({
        hub,
        ctx: { get: (name: string) => (name === 'wxarcBridge' ? wxBridge : undefined) } as any,
        config: { mode: 'cordis' },
      });
      hub.registerWechatTransport(httpTransport);
      auto.ownerReceiptSink = hub.injectOwnerReceipt?.bind(hub);
      auto.captureOwnerReceiptContext = hub.captureOwnerReceiptContext?.bind(hub);
      auto.releaseOwnerReceiptCapture = hub.releaseOwnerReceiptCapture?.bind(hub);

      const agentsById = new Map<string, any>();
      const makeCtx = () => ({
        on: () => () => {},
        workspaceController: { create: async () => ({ workspace: { workspaceId: 'ws-p33-p1-1' } }) },
        sessionController: {
          create: async () => {
            const id = 'sess-p33-p1-1-s1';
            agentsById.set(id, {
              id,
              session: { id },
              inject: async (raw: any) => {
                injectedBySession.push({
                  sessionId: id,
                  text: (raw?.content ?? []).map((p: any) => p.text ?? '').join('\n'),
                });
              },
            });
            return { sessionId: id };
          },
          resolveAgent: async (sid: string) =>
            agentsById.has(sid) ? { agent: agentsById.get(sid) } : { error: { code: 'session/not-found' } },
        },
        agents: {
          withoutInitiator: <T>(fn: () => T): T => fn(),
          get: (id: string) => agentsById.get(id),
        },
      });

      const router1 = createRouterRuntime({
        hub,
        db: routerDb,
        homeDir: routerHome,
        llm: null,
        ownerDebounceMs: 0,
        ctx: makeCtx(),
      });
      let router2: ReturnType<typeof createRouterRuntime> | null = null;
      try {
        const s1 = await router1.ownerSession.ensureSession();
        assert.equal(s1, 'sess-p33-p1-1-s1', entrypoint);

        const key = `p33-p1-1-recreate:${entrypoint}`;
        holdNextHttp = true;
        const sentReady = new Promise<void>((resolve) => {
          httpSentResolve = resolve;
        });
        const origPromise = httpTransport.send({
          chatId: ownerA,
          text: 'Router 重建期间在途合法消息',
          idempotencyKey: key,
          mode: 'send',
          reason: 'manual',
        });
        await sentReady;
        assert.equal(actualSendCount, 1, entrypoint);

        router1.dispose();
        router2 = createRouterRuntime({
          hub,
          db: routerDb,
          homeDir: routerHome,
          llm: null,
          ownerDebounceMs: 0,
          ctx: makeCtx(),
        });
        assert.equal(await router2.ownerSession.ensureSession(), 'sess-p33-p1-1-s1', entrypoint);

        let replayRes: { status: string; idempotentReplay?: boolean };
        if (entrypoint === 'automation') {
          replayRes = await auto.sendProactive({
            session: ownerA,
            text: 'Router 重建期间在途合法消息',
            idempotencyKey: key,
            mode: 'send',
            reason: 'manual',
          });
        } else if (entrypoint === 'bridge') {
          replayRes = await wxBridge.send({
            chatId: ownerA,
            text: 'Router 重建期间在途合法消息',
            idempotencyKey: key,
            mode: 'send',
            reason: 'manual',
          });
        } else if (entrypoint === 'cordis') {
          replayRes = await cordisTransport.send({
            chatId: ownerA,
            text: 'Router 重建期间在途合法消息',
            idempotencyKey: key,
            mode: 'send',
            reason: 'manual',
          });
        } else {
          replayRes = await httpTransport.send({
            chatId: ownerA,
            text: 'Router 重建期间在途合法消息',
            idempotencyKey: key,
            mode: 'send',
            reason: 'manual',
          });
        }
        assert.equal(replayRes.status, 'sent', entrypoint);
        assert.equal(replayRes.idempotentReplay, true, entrypoint);
        assert.equal(
          router2.ownerSession.isOutboundReceiptKeyRejected(key),
          false,
          `${entrypoint}: concurrent replay after Router recreation on unchanged S1 must NOT tombstone key`,
        );

        httpGateP1.release?.();
        const origRes = await origPromise;
        assert.equal(origRes.status, 'sent', entrypoint);
        assert.equal(Boolean(origRes.idempotentReplay), false, entrypoint);
        assert.equal(actualSendCount, 1, entrypoint);
        assert.equal(
          injectedBySession.filter((x) => x.sessionId === 'sess-p33-p1-1-s1').length,
          1,
          `${entrypoint}: delayed original send after Router recreation must inject once into S1`,
        );
        assert.equal(router2.ownerSession.isOutboundReceiptKeyInjected(key), true, entrypoint);
        assert.equal(router2.ownerSession.getActiveReceiptCaptureCount(), 0, entrypoint);
      } finally {
        httpGateP1.release?.();
        router1.dispose();
        router2?.dispose();
        await auto.close();
        wxStore.close();
        routerDb.close();
        rmSync(rootDir, { recursive: true, force: true });
      }
    }

    const leakDir = mkdtempSync(join(tmpdir(), 'p33-p1-1-leaks-'));
    const leakWxDir = join(leakDir, 'wxarc');
    const leakRouterHome = join(leakDir, 'router');
    const leakHub = applyHub({}, { inMemory: true, tickIntervalMs: 0 });
    const leakRouterDb = openRouterDb({ inMemory: true });
    const leakStore = new Store(leakWxDir);
    const ownerA = 'wxid_owner_p33_leak';
    let modeBehavior: 'fail' | 'throw' | 'replay' = 'fail';
    const leakAuto = new Automation({
      store: leakStore as any,
      listener: { status: () => ({ healthy: true }), wechatRoot: join(leakDir, 'wxid_bot_root') },
      cua: {
        prepare: async () => {
          if (modeBehavior === 'throw') {
            throw new Error('simulated_cua_throw');
          }
          const commitFn: any = async () => ({ confirmed: false, detail: 'simulated_fail' });
          commitFn.supportsBeforeClickCallback = true;
          commitFn.discard = async () => {};
          return commitFn;
        },
      },
      personas: {
        get: () => ({ id: 'p1', name: '测试人格', revision: 1 }),
        ready: () => ({ id: 'p1', name: '测试人格', revision: 1 }),
        defaultId: () => 'p1',
      } as any,
      wxarcHome: leakWxDir,
      proactiveRetryDelaysMs: [0],
      resolveTarget: async (ev: Record<string, any>) => ({
        kind: 'text',
        sourceId: String(ev.session || ''),
        title: String(ev.session || ''),
        search: String(ev.session || ''),
        wechatId: String(ev.session || ''),
        route: 'dm',
        uniqueTitle: true,
      }),
      enrich: async (ev: any) => ev,
      identify: async (ev: any) => ev,
      logger: createSilentLogger(),
    });
    leakAuto.save(
      {
        ...leakAuto.settings().policy,
        enabled: true,
        allChats: true,
        mode: 'send',
        provider: 'test',
        model: 'test',
        ownId: BOT_ID,
        instructions: '自然简短回复',
        personaId: 'p1',
        controllerId: ownerA,
      },
      leakAuto.settings().revision,
    );
    const leakTransport = createWechatTransport({
      hub: leakHub,
      config: { mode: 'http', remoteBaseUrl: 'http://127.0.0.1:18799', bridgeToken: 'tok-leak' },
      fetchImpl: async (url) => {
        if (String(url).endsWith('/wxarc/bridge/status')) {
          return new Response(
            JSON.stringify({
              ok: true,
              healthy: true,
              controllerId: ownerA,
              ownerRevision: leakAuto.settings().ownerRevision,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (modeBehavior === 'throw') {
          throw new Error('simulated_http_throw');
        }
        if (modeBehavior === 'replay') {
          return new Response(
            JSON.stringify({
              status: 'sent',
              detail: 'Idempotent replay: already sent',
              idempotentReplay: true,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(JSON.stringify({ status: 'failed', detail: 'simulated_http_fail' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    leakHub.registerWechatTransport(leakTransport);
    leakAuto.ownerReceiptSink = leakHub.injectOwnerReceipt?.bind(leakHub);
    leakAuto.captureOwnerReceiptContext = leakHub.captureOwnerReceiptContext?.bind(leakHub);
    leakAuto.releaseOwnerReceiptCapture = leakHub.releaseOwnerReceiptCapture?.bind(leakHub);

    const leakAgent = { id: 'sess-leak-1', session: { id: 'sess-leak-1' }, inject: async () => {} };
    const leakRouter = createRouterRuntime({
      hub: leakHub,
      db: leakRouterDb,
      homeDir: leakRouterHome,
      llm: null,
      ownerDebounceMs: 0,
      ctx: {
        on: () => () => {},
        workspaceController: { create: async () => ({ workspace: { workspaceId: 'ws-leak' } }) },
        sessionController: {
          create: async () => ({ sessionId: 'sess-leak-1' }),
          resolveAgent: async () => ({ agent: leakAgent }),
        },
        agents: {
          withoutInitiator: <T>(fn: () => T): T => fn(),
          get: () => leakAgent,
        },
      },
    });
    try {
      await leakRouter.ownerSession.ensureSession();

      modeBehavior = 'fail';
      for (let i = 0; i < 3; i += 1) {
        const res = await leakTransport.send({
          chatId: ownerA,
          text: '失败测试',
          idempotencyKey: 'p33-leak-fail-key',
          mode: 'send',
          reason: 'manual',
        });
        assert.equal(res.status, 'failed');
      }
      assert.equal(leakRouter.ownerSession.getActiveReceiptCaptureCount(), 0);

      modeBehavior = 'throw';
      for (let i = 0; i < 3; i += 1) {
        await leakTransport
          .send({
            chatId: ownerA,
            text: '异常测试',
            idempotencyKey: 'p33-leak-throw-key',
            mode: 'send',
            reason: 'manual',
          })
          .catch(() => null);
      }
      assert.equal(leakRouter.ownerSession.getActiveReceiptCaptureCount(), 0);

      modeBehavior = 'replay';
      await leakTransport.send({
        chatId: ownerA,
        text: '失败后历史重放 1',
        idempotencyKey: 'p33-leak-fail-key',
        mode: 'send',
        reason: 'manual',
      });
      await leakTransport.send({
        chatId: ownerA,
        text: '失败后历史重放 2',
        idempotencyKey: 'p33-leak-fail-key',
        mode: 'send',
        reason: 'manual',
      });
      assert.equal(leakRouter.ownerSession.getActiveReceiptCaptureCount(), 0);
      assert.equal(
        leakRouter.ownerSession.isOutboundReceiptKeyRejected('p33-leak-fail-key'),
        true,
        'historical replay after failed attempts must tombstone key without stuck capture counts',
      );
    } finally {
      leakRouter.dispose();
      await leakAuto.close();
      leakStore.close();
      leakRouterDb.close();
      rmSync(leakDir, { recursive: true, force: true });
    }
    void t;
  });

  it('z16. Pass-33 P1-33-2: graceful Agent dispose canceling unconsumed inbox recovers 3/3 history seeds and 2/2 notification receipts while keeping consumed events deduped', async (t) => {
    const historyScenarios = [
      'post_inject_timeout_disposed',
      'post_inject_error_disposed',
      'verified_unconsumed_disposed',
      'consumed_disposed',
      'cold_restart_inbox_intact',
    ] as const;

    for (const scenario of historyScenarios) {
      const rootDir = mkdtempSync(join(tmpdir(), `p33-p1-2-hist-${scenario}-`));
      const routerHome = join(rootDir, 'router');
      const hub = applyHub({}, { inMemory: true, tickIntervalMs: 0 });
      const routerDb = openRouterDb({ inMemory: true });
      const ownerA = 'wxid_owner_p33_hist';
      let statusFailNextAfterInject = false;
      let statusDelayNextAfterInject = false;
      let armedPostInjectFault = false;

      hub.registerVaultProvider?.({
        id: 'wechat',
        label: 'wechat',
        search: async () => [
          {
            source: 'wechat',
            itemId: 'w-hist-1',
            roomKey: `wechat:${ownerA}`,
            author: '主人',
            snippet: '帮我记一下今天要对账',
            occurredAt: '2026-12-23T09:00:00.000Z',
            circle: 'owner_private',
          },
        ],
        context: async () => null,
      });

      hub.registerWechatTransport({
        send: async () => ({ status: 'sent', deliveryId: 'd-hist' }),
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
        status: async () => {
          if (armedPostInjectFault && statusFailNextAfterInject) {
            armedPostInjectFault = false;
            statusFailNextAfterInject = false;
            throw new Error('transient_post_inject_status_err');
          }
          if (armedPostInjectFault && statusDelayNextAfterInject) {
            armedPostInjectFault = false;
            statusDelayNextAfterInject = false;
            await delay(80);
            return { ok: false, mode: 'cordis', healthy: false };
          }
          return {
            ok: true,
            mode: 'cordis',
            healthy: true,
            controllerId: ownerA,
            ownerRevision: 1,
          };
        },
      });

      const sessionEvents: Array<{ event: { seq: number; type: string; data: Record<string, any> } }> = [];
      let nextSeq = 0;
      let currentInbox: Array<Record<string, any>> = [];
      let injectCallCount = 0;

      const makeAgent = (id: string) => ({
        id,
        session: { id },
        inbox: {
          get nextStep() {
            return currentInbox;
          },
          get nextTurn() {
            return [];
          },
        },
        inject: async (raw: unknown) => {
          injectCallCount += 1;
          armedPostInjectFault = true;
          currentInbox.push((raw && typeof raw === 'object' ? raw : {}) as Record<string, any>);
        },
      });

      const consumeInboxToEvents = () => {
        for (const msg of currentInbox.splice(0)) {
          nextSeq += 1;
          sessionEvents.push({
            event: {
              seq: nextSeq,
              type: 'user/message',
              data: msg,
            },
          });
        }
      };

      const gracefulDisposeAgent = () => {
        currentInbox.length = 0;
      };

      let liveAgent: ReturnType<typeof makeAgent> | null = null;
      const makeCtx = () => ({
        on: () => () => {},
        workspaceController: { create: async () => ({ workspace: { workspaceId: 'ws-p33-hist' } }) },
        sessionController: {
          create: async () => {
            liveAgent = makeAgent('sess-p33-hist-1');
            return { sessionId: 'sess-p33-hist-1' };
          },
          resolveAgent: async (sid: string) =>
            liveAgent && liveAgent.id === sid
              ? { agent: liveAgent }
              : { error: { code: 'session/not-found' } },
          events: async () => ({
            records: [...sessionEvents],
            hasMore: false,
            cursor: nextSeq,
          }),
        },
        agents: {
          withoutInitiator: <T>(fn: () => T): T => fn(),
          get: (sid: string) => (liveAgent && liveAgent.id === sid ? liveAgent : undefined),
        },
      });

      if (scenario === 'post_inject_timeout_disposed') {
        statusDelayNextAfterInject = true;
      } else if (scenario === 'post_inject_error_disposed') {
        statusFailNextAfterInject = true;
      }

      const router1 = createRouterRuntime({
        hub,
        db: routerDb,
        homeDir: routerHome,
        llm: null,
        ownerDebounceMs: 0,
        ctx: makeCtx(),
      });
      let router2: ReturnType<typeof createRouterRuntime> | null = null;
      try {
        const s1 = await router1.ownerSession.ensureSession();
        assert.equal(s1, 'sess-p33-hist-1', scenario);
        assert.equal(injectCallCount, 1, scenario);

        if (scenario === 'consumed_disposed') {
          consumeInboxToEvents();
          gracefulDisposeAgent();
        } else if (scenario === 'cold_restart_inbox_intact') {
        } else {
          gracefulDisposeAgent();
        }

        router1.dispose();
        liveAgent = makeAgent('sess-p33-hist-1');
        router2 = createRouterRuntime({
          hub,
          db: routerDb,
          homeDir: routerHome,
          llm: null,
          ownerDebounceMs: 0,
          ctx: makeCtx(),
        });
        const s1Recovered = await router2.ownerSession.ensureSession();
        assert.equal(s1Recovered, 'sess-p33-hist-1', scenario);
        consumeInboxToEvents();

        const historyUserEvents = sessionEvents.filter(
          (r) =>
            r.event.type === 'user/message' &&
            r.event.data?.source?.kind === 'dsh-router:owner-history-seed',
        );
        assert.equal(
          historyUserEvents.length,
          1,
          `${scenario}: recovered session must retain exactly 1 history seed message`,
        );
      } finally {
        router1.dispose();
        router2?.dispose();
        routerDb.close();
        rmSync(rootDir, { recursive: true, force: true });
      }
    }

    for (const mode of ['cordis', 'http'] as const) {
      const rootDir = mkdtempSync(join(tmpdir(), `p33-p1-2-notif-${mode}-`));
      const wxDir = join(rootDir, 'wxarc');
      const routerHome = join(rootDir, 'router');
      const hub = applyHub({}, { inMemory: true, tickIntervalMs: 0 });
      const routerDb = openRouterDb({ inMemory: true });
      const wxStore = new Store(wxDir);
      const ownerA = 'wxid_owner_p33_notif';
      let actualSendCount = 0;

      const auto = new Automation({
        store: wxStore as any,
        listener: { status: () => ({ healthy: true }), wechatRoot: join(rootDir, 'wxid_bot_root') },
        cua: {
          prepare: async () => {
            const commitFn: any = async (_signal?: AbortSignal, cb?: { onBeforeClick?: () => void }) => {
              cb?.onBeforeClick?.();
              actualSendCount += 1;
              return { confirmed: true, detail: 'ok' };
            };
            commitFn.supportsBeforeClickCallback = true;
            commitFn.discard = async () => {};
            return commitFn;
          },
        },
        personas: {
          get: () => ({ id: 'p1', name: '测试人格', revision: 1 }),
          ready: () => ({ id: 'p1', name: '测试人格', revision: 1 }),
          defaultId: () => 'p1',
        } as any,
        wxarcHome: wxDir,
        proactiveRetryDelaysMs: [0],
        memoEligibilityChecker: (memoId, planId, planRevision) =>
          hub.checkMemoDeliveryEligibility(memoId, planId, planRevision),
        resolveTarget: async (ev: Record<string, any>) => ({
          kind: 'text',
          sourceId: String(ev.session || ''),
          title: String(ev.session || ''),
          search: String(ev.session || ''),
          wechatId: String(ev.session || ''),
          route: 'dm',
          uniqueTitle: true,
        }),
        enrich: async (ev: any) => ev,
        identify: async (ev: any) => ev,
        logger: createSilentLogger(),
      });
      auto.save(
        {
          ...auto.settings().policy,
          enabled: true,
          allChats: true,
          mode: 'send',
          provider: 'test',
          model: 'test',
          ownId: BOT_ID,
          instructions: '自然简短回复',
          personaId: 'p1',
          controllerId: ownerA,
        },
        auto.settings().revision,
      );
      const wxBridge = createWxarcBridge({
        automation: auto,
        listener: { status: () => ({ healthy: true }) },
      });
      const transport =
        mode === 'cordis'
          ? createWechatTransport({
              hub,
              ctx: { get: (name: string) => (name === 'wxarcBridge' ? wxBridge : undefined) } as any,
              config: { mode: 'cordis' },
            })
          : createWechatTransport({
              hub,
              config: { mode: 'http', remoteBaseUrl: 'http://127.0.0.1:18799', bridgeToken: 'tok-p33-notif' },
              fetchImpl: async (url, init) => {
                if (String(url).endsWith('/wxarc/bridge/status')) {
                  return new Response(JSON.stringify(await wxBridge.status()), {
                    status: 200,
                    headers: { 'content-type': 'application/json' },
                  });
                }
                const payload = JSON.parse(String(init?.body ?? '{}')) as Record<string, any>;
                const res = await wxBridge.send({
                  chatId: String(payload.chatId || ''),
                  text: payload.text as string | string[],
                  idempotencyKey: String(payload.idempotencyKey || ''),
                  mode: 'send',
                  reason: typeof payload.reason === 'string' ? payload.reason : undefined,
                  skipOwnerReceipt: payload.skipOwnerReceipt === true,
                  requireOwnerId: payload.requireOwnerId,
                  ownerRevision: payload.ownerRevision,
                });
                return new Response(JSON.stringify(res), {
                  status: 200,
                  headers: { 'content-type': 'application/json' },
                });
              },
            });
      hub.registerWechatTransport(transport);
      auto.ownerReceiptSink = hub.injectOwnerReceipt?.bind(hub);
      auto.captureOwnerReceiptContext = hub.captureOwnerReceiptContext?.bind(hub);
      auto.releaseOwnerReceiptCapture = hub.releaseOwnerReceiptCapture?.bind(hub);

      const sessionEvents: Array<{ event: { seq: number; type: string; data: Record<string, any> } }> = [];
      let nextSeq = 0;
      const currentInbox: Array<Record<string, any>> = [];
      let eventsCallCount = 0;

      const makeAgent = (id: string) => ({
        id,
        session: { id },
        inbox: {
          get nextStep() {
            return currentInbox;
          },
          get nextTurn() {
            return [];
          },
        },
        inject: async (raw: unknown) => {
          currentInbox.push((raw && typeof raw === 'object' ? raw : {}) as Record<string, any>);
        },
      });

      const consumeInboxToEvents = () => {
        for (const msg of currentInbox.splice(0)) {
          nextSeq += 1;
          sessionEvents.push({
            event: {
              seq: nextSeq,
              type: 'user/message',
              data: msg,
            },
          });
        }
      };

      let liveAgent: ReturnType<typeof makeAgent> | null = null;
      const makeCtx = () => ({
        on: () => () => {},
        workspaceController: { create: async () => ({ workspace: { workspaceId: 'ws-p33-notif' } }) },
        sessionController: {
          create: async () => {
            liveAgent = makeAgent('sess-p33-notif-1');
            return { sessionId: 'sess-p33-notif-1' };
          },
          resolveAgent: async (sid: string) =>
            liveAgent && liveAgent.id === sid
              ? { agent: liveAgent }
              : { error: { code: 'session/not-found' } },
          events: async () => {
            eventsCallCount += 1;
            return {
              records: [...sessionEvents],
              hasMore: false,
              cursor: nextSeq,
            };
          },
        },
        agents: {
          withoutInitiator: <T>(fn: () => T): T => fn(),
          get: (sid: string) => (liveAgent && liveAgent.id === sid ? liveAgent : undefined),
        },
      });

      const router1 = createRouterRuntime({
        hub,
        db: routerDb,
        homeDir: routerHome,
        llm: null,
        ownerDebounceMs: 0,
        initialPolicy: {
          enabled: true,
          presenceMode: 'away',
          workHoursDest: 'wechat',
          offHoursDest: 'wechat',
          quietHoursEnabled: false,
        },
        ctx: makeCtx(),
      });
      let router2: ReturnType<typeof createRouterRuntime> | null = null;
      let router3: ReturnType<typeof createRouterRuntime> | null = null;
      try {
        await router1.ownerSession.ensureSession();
        const nowIso = new Date().toISOString();
        const dec = routerDb.upsertDecision({
          id: `dec-p33-dispose-${mode}`,
          inboxId: `inb-p33-dispose-${mode}`,
          eventId: `ev-p33-dispose-${mode}`,
          source: 'github',
          threadKey: 'github:org/repo#88',
          actor: 'alice',
          eventType: 'github.issue.updated',
          eventOccurredAt: nowIso,
          level: 'prepare',
          summary: 'Agent 关闭前未消费的普通通知',
          reason: 'test',
          question: null,
          options: [],
          recommendedIndex: null,
          answeredOption: null,
          status: 'deferred',
          destination: 'defer',
          workerSessionId: null,
          subscriptionId: null,
          triageRestored: false,
          rawUrl: null,
          trustLevel: 'owner',
          createdAt: nowIso,
          updatedAt: nowIso,
        });
        await (router1 as any).routeNotification(dec, { urgent: true });
        assert.equal(actualSendCount, 1, mode);
        assert.equal(currentInbox.length, 1, mode);

        currentInbox.length = 0;
        router1.dispose();

        liveAgent = makeAgent('sess-p33-notif-1');
        router2 = createRouterRuntime({
          hub,
          db: routerDb,
          homeDir: routerHome,
          llm: null,
          ownerDebounceMs: 0,
          initialPolicy: {
            enabled: true,
            presenceMode: 'away',
            workHoursDest: 'wechat',
            offHoursDest: 'wechat',
            quietHoursEnabled: false,
          },
          ctx: makeCtx(),
        });
        await router2.ownerSession.ensureSession();
        await (router2 as any).routeNotification(dec, { urgent: true });
        assert.equal(actualSendCount, 1, `${mode}: recovery replay must not re-send to WeChat`);
        assert.equal(
          currentInbox.length,
          1,
          `${mode}: canceled notification receipt must be safely re-injected ONCE onto new live Agent`,
        );

        const eventsBeforeSameAgentReplay = eventsCallCount;
        await (router2 as any).routeNotification(dec, { urgent: true });
        assert.equal(currentInbox.length, 1, `${mode}: same live Agent replay must not duplicate`);
        assert.equal(
          eventsCallCount,
          eventsBeforeSameAgentReplay,
          `${mode}: same live Agent replay must short-circuit with 0 extra events() calls`,
        );

        consumeInboxToEvents();
        currentInbox.length = 0;
        router2.dispose();

        liveAgent = makeAgent('sess-p33-notif-1');
        router3 = createRouterRuntime({
          hub,
          db: routerDb,
          homeDir: routerHome,
          llm: null,
          ownerDebounceMs: 0,
          initialPolicy: {
            enabled: true,
            presenceMode: 'away',
            workHoursDest: 'wechat',
            offHoursDest: 'wechat',
            quietHoursEnabled: false,
          },
          ctx: makeCtx(),
        });
        await router3.ownerSession.ensureSession();
        await (router3 as any).routeNotification(dec, { urgent: true });
        assert.equal(
          currentInbox.length,
          0,
          `${mode}: already-consumed notification receipt in events() must stay deduped with 0 duplicates`,
        );
      } finally {
        router1.dispose();
        router2?.dispose();
        router3?.dispose();
        await auto.close();
        wxStore.close();
        routerDb.close();
        rmSync(rootDir, { recursive: true, force: true });
      }
    }
    void t;
  });

  it('z17. Pass-34 P0-34-1: coalesced in-flight sends mark idempotentReplay=true and block 12/12 notification leaks and 12/12 cross-entrypoint leaks after 512-entry eviction', async (t) => {
    {
      const rootDir = mkdtempSync(join(tmpdir(), 'p34-p0-1-hostbridge-'));
      const wxDir = join(rootDir, 'wxarc');
      const wxStore = new Store(wxDir);
      const bridgeGate: { release?: () => void } = {};
      let bridgeClickCount = 0;
      let bridgeClickedResolve: (() => void) | null = null;
      const bridgeClicked = new Promise<void>((resolve) => {
        bridgeClickedResolve = resolve;
      });
      const hostBridge = new WxarcHostBridge({
        db: wxStore.db,
        token: 'p34-hostbridge-token',
        ownId: BOT_ID,
        controllerId: () => 'wxid_owner_hb',
        ownerRevision: () => 1,
        now: () => Date.now(),
        deliverParts: async (deliverCtx) => {
          await deliverCtx.onBeforeClick(0);
          bridgeClickCount += 1;
          bridgeClickedResolve?.();
          await new Promise<void>((resolve) => {
            bridgeGate.release = resolve;
          });
          return { confirmed: true, sentParts: deliverCtx.parts.length };
        },
      });
      try {
        const key = 'p34-hostbridge-inflight-key';
        const firstPromise = hostBridge.send({
          chatId: 'wxid_owner_hb',
          text: '清单A',
          idempotencyKey: key,
          mode: 'send',
        });
        await bridgeClicked;
        const secondPromise = hostBridge.send({
          chatId: 'wxid_owner_hb',
          text: '清单A',
          idempotencyKey: key,
          mode: 'send',
        });
        bridgeGate.release?.();
        const [firstRes, secondRes] = await Promise.all([firstPromise, secondPromise]);
        assert.equal(bridgeClickCount, 1);
        assert.equal(firstRes.status, 'sent');
        assert.equal(Boolean(firstRes.idempotentReplay), false);
        assert.equal(secondRes.status, 'sent');
        assert.equal(secondRes.idempotentReplay, true);
      } finally {
        bridgeGate.release?.();
        wxStore.close();
        rmSync(rootDir, { recursive: true, force: true });
      }
    }

    const notifyPaths = ['normal_notify', 'restore_decision', 'deferred_single', 'batch_summary'] as const;
    const bindingChanges = ['s1_revoke', 'owner_b_switch', 'rev_1_to_3'] as const;

    for (const notifyPath of notifyPaths) {
      for (const change of bindingChanges) {
        const label = `${notifyPath}:${change}`;
        const rootDir = mkdtempSync(join(tmpdir(), `p34-p0-1-${notifyPath}-${change}-`));
        const wxDir = join(rootDir, 'wxarc');
        const routerHome = join(rootDir, 'router');
        const hub = applyHub({}, { inMemory: true, tickIntervalMs: 0 });
        const routerDb = openRouterDb({ inMemory: true });
        const wxStore = new Store(wxDir);
        const ownerA = 'wxid_owner_p34_a';
        const ownerB = 'wxid_owner_p34_b';
        let actualClickCount = 0;
        let pauseNextClick = false;
        let clickPausedResolve: (() => void) | null = null;
        const clickGate: { release?: () => void } = {};
        const injectedBySession: Array<{ sessionId: string; text: string }> = [];
        let sessionCounter = 0;
        const agentsById = new Map<string, any>();

        const auto = new Automation({
          store: wxStore as any,
          listener: { status: () => ({ healthy: true }), wechatRoot: join(rootDir, 'wxid_bot_root') },
          cua: {
            prepare: async () => {
              const commitFn: any = async (_signal?: AbortSignal, cb?: { onBeforeClick?: () => void }) => {
                cb?.onBeforeClick?.();
                actualClickCount += 1;
                if (pauseNextClick) {
                  pauseNextClick = false;
                  clickPausedResolve?.();
                  await new Promise<void>((resolve) => {
                    clickGate.release = resolve;
                  });
                }
                return { confirmed: true, detail: 'ok' };
              };
              commitFn.supportsBeforeClickCallback = true;
              commitFn.discard = async () => {};
              return commitFn;
            },
          },
          personas: {
            get: () => ({ id: 'p1', name: '测试人格', revision: 1 }),
            ready: () => ({ id: 'p1', name: '测试人格', revision: 1 }),
            defaultId: () => 'p1',
          } as any,
          wxarcHome: wxDir,
          proactiveRetryDelaysMs: [0],
          resolveTarget: async (ev: Record<string, any>) => ({
            kind: 'text',
            sourceId: String(ev.session || ''),
            title: String(ev.session || ''),
            search: String(ev.session || ''),
            wechatId: String(ev.session || ''),
            route: 'dm',
            uniqueTitle: true,
          }),
          enrich: async (ev: any) => ev,
          identify: async (ev: any) => ev,
          logger: createSilentLogger(),
        });
        const setController = (controllerId: string) => {
          auto.save(
            {
              ...auto.settings().policy,
              enabled: true,
              allChats: true,
              mode: 'send',
              provider: 'test',
              model: 'test',
              ownId: BOT_ID,
              instructions: '自然简短回复',
              personaId: 'p1',
              controllerId,
            },
            auto.settings().revision,
          );
        };
        setController(ownerA);

        const wxBridge = createWxarcBridge({
          automation: auto,
          listener: { status: () => ({ healthy: true }) },
        });
        const cordisTransport = createWechatTransport({
          hub,
          ctx: { get: (name: string) => (name === 'wxarcBridge' ? wxBridge : undefined) } as any,
          config: { mode: 'cordis' },
        });
        hub.registerWechatTransport(cordisTransport);
        auto.ownerReceiptSink = hub.injectOwnerReceipt?.bind(hub);
        auto.captureOwnerReceiptContext = hub.captureOwnerReceiptContext?.bind(hub);
        auto.releaseOwnerReceiptCapture = hub.releaseOwnerReceiptCapture?.bind(hub);

        const currentNowMs = Date.parse('2026-12-23T10:00:00.000Z');
        const router = createRouterRuntime({
          hub,
          db: routerDb,
          homeDir: routerHome,
          llm: null,
          ownerDebounceMs: 0,
          now: () => new Date(currentNowMs),
          initialPolicy: {
            enabled: true,
            presenceMode: 'away',
            workHoursDest: 'wechat',
            offHoursDest: 'wechat',
            quietHoursEnabled: false,
          },
          ctx: {
            on: () => () => {},
            workspaceController: { create: async () => ({ workspace: { workspaceId: 'ws-p34-p0-1' } }) },
            sessionController: {
              create: async () => {
                sessionCounter += 1;
                const id = `sess-p34-${sessionCounter}`;
                agentsById.set(id, {
                  id,
                  session: { id },
                  inject: async (raw: any) => {
                    injectedBySession.push({
                      sessionId: id,
                      text: (raw?.content ?? []).map((p: any) => p.text ?? '').join('\n'),
                    });
                  },
                });
                return { sessionId: id };
              },
              resolveAgent: async (sid: string) =>
                agentsById.has(sid) ? { agent: agentsById.get(sid) } : { error: { code: 'session/not-found' } },
            },
            agents: {
              withoutInitiator: <T>(fn: () => T): T => fn(),
              get: (id: string) => agentsById.get(id),
            },
          },
        });

        try {
          const s1 = await router.ownerSession.ensureSession();
          assert.equal(s1, 'sess-p34-1', label);
          const nowIso = new Date(currentNowMs).toISOString();
          const pastDueIso = new Date(currentNowMs - 60_000).toISOString();
          const makeDec = (
            id: string,
            threadKey: string,
            summary: string,
            overrides?: Partial<Parameters<typeof routerDb.upsertDecision>[0]>,
          ) =>
            routerDb.upsertDecision({
              id,
              inboxId: `inb-${id}`,
              eventId: `ev-${id}`,
              source: 'github',
              threadKey,
              actor: 'alice',
              eventType: 'github.issue.updated',
              eventOccurredAt: nowIso,
              level: 'prepare',
              summary,
              reason: 'test',
              question: null,
              options: [],
              recommendedIndex: null,
              answeredOption: null,
              status: 'notified',
              destination: 'wechat',
              workerSessionId: null,
              subscriptionId: null,
              triageRestored: false,
              rawUrl: null,
              trustLevel: 'owner',
              createdAt: nowIso,
              updatedAt: nowIso,
              ...(overrides ?? {}),
            });
          const dec1 = makeDec(`dec-p34-${notifyPath}-${change}-1`, 'org/repo#3401', '清单A');
          const dec2 = makeDec(`dec-p34-${notifyPath}-${change}-2`, 'org/repo#3402', '清单A');
          const dec3 = makeDec(`dec-p34-${notifyPath}-${change}-3`, 'org/repo#3403', '清单A');

          const makeTrigger = (): Promise<unknown> => {
            if (notifyPath === 'normal_notify') {
              return (router as any).routeNotification(dec1, { urgent: true });
            }
            if (notifyPath === 'restore_decision') {
              return router.restoreDecision(dec1.id);
            }
            return router.tickDeferred();
          };

          if (notifyPath === 'restore_decision') {
            routerDb.upsertDecision({ ...dec1, level: 'ignore', status: 'filtered', destination: 'none' });
          } else if (notifyPath === 'deferred_single') {
            routerDb.upsertDecision({ ...dec1, status: 'deferred', destination: 'defer' });
            routerDb.upsertNotification({
              id: `notif-def-${change}`,
              decisionId: dec1.id,
              channel: 'defer',
              target: 'web',
              title: dec1.summary,
              summary: dec1.summary,
              reason: 'deferred',
              rawUrl: null,
              status: 'deferred',
              dueAt: pastDueIso,
              createdAt: nowIso,
              updatedAt: nowIso,
            });
          } else if (notifyPath === 'batch_summary') {
            for (const [idx, d] of [dec1, dec2, dec3].entries()) {
              routerDb.upsertDecision({ ...d, status: 'deferred', destination: 'defer' });
              routerDb.upsertNotification({
                id: `notif-batch-${change}-${idx}`,
                decisionId: d.id,
                channel: 'defer',
                target: 'web',
                title: d.summary,
                summary: d.summary,
                reason: 'deferred',
                rawUrl: null,
                status: 'deferred',
                dueAt: pastDueIso,
                createdAt: nowIso,
                updatedAt: nowIso,
              });
            }
          }

          pauseNextClick = true;
          const clickPaused = new Promise<void>((resolve) => {
            clickPausedResolve = resolve;
          });
          const firstRun = makeTrigger();
          await clickPaused;
          assert.equal(actualClickCount, 1, label);

          if (change === 's1_revoke') {
            hub.revokeSessionPrincipal!('sess-p34-1');
            const s2 = await router.ownerSession.ensureSession({ forceResolve: true });
            assert.equal(s2, 'sess-p34-2', label);
          } else if (change === 'owner_b_switch') {
            setController(ownerB);
            const s2 = await router.ownerSession.ensureSession({ forceResolve: true });
            assert.equal(s2, 'sess-p34-2', label);
          } else {
            setController(ownerB);
            setController(ownerA);
            await (router.ownerSession as any).refreshOwnerState();
          }

          for (let i = 0; i < 515; i += 1) {
            const filler = router.ownerSession.captureAndPinReceiptBinding(`filler-${label}-${i}`);
            router.ownerSession.releaseReceiptCapture(filler.captureToken);
          }

          if (notifyPath === 'restore_decision') {
            routerDb.upsertDecision({ ...dec1, level: 'ignore', status: 'filtered', destination: 'none' });
          } else if (notifyPath === 'deferred_single') {
            routerDb.upsertNotification({
              id: `notif-def-${change}`,
              decisionId: dec1.id,
              channel: 'defer',
              target: 'web',
              title: dec1.summary,
              summary: dec1.summary,
              reason: 'deferred',
              rawUrl: null,
              status: 'deferred',
              dueAt: pastDueIso,
              createdAt: nowIso,
              updatedAt: nowIso,
            });
          } else if (notifyPath === 'batch_summary') {
            for (const [idx, d] of [dec1, dec2, dec3].entries()) {
              routerDb.upsertNotification({
                id: `notif-batch-${change}-${idx}`,
                decisionId: d.id,
                channel: 'defer',
                target: 'web',
                title: d.summary,
                summary: d.summary,
                reason: 'deferred',
                rawUrl: null,
                status: 'deferred',
                dueAt: pastDueIso,
                createdAt: nowIso,
                updatedAt: nowIso,
              });
            }
          }

          const secondRun = makeTrigger();
          await delay(20);
          clickGate.release?.();
          await Promise.all([firstRun, secondRun]);

          assert.equal(actualClickCount, 1, `${label}: must click WeChat only once`);
          assert.equal(
            injectedBySession.length,
            0,
            `${label}: coalesced in-flight retry must leak 0 receipts after ${change}`,
          );
          assert.equal(router.ownerSession.getActiveReceiptCaptureCount(), 0, label);
        } finally {
          clickGate.release?.();
          router.dispose();
          await auto.close();
          wxStore.close();
          routerDb.close();
          rmSync(rootDir, { recursive: true, force: true });
        }
      }
    }

    const entrypoints = ['automation', 'bridge', 'cordis', 'http'] as const;
    for (const entrypoint of entrypoints) {
      for (const change of bindingChanges) {
        const label = `cross:${entrypoint}:${change}`;
        const rootDir = mkdtempSync(join(tmpdir(), `p34-p0-1-cross-${entrypoint}-${change}-`));
        const wxDir = join(rootDir, 'wxarc');
        const routerHome = join(rootDir, 'router');
        const hub = applyHub({}, { inMemory: true, tickIntervalMs: 0 });
        const routerDb = openRouterDb({ inMemory: true });
        const wxStore = new Store(wxDir);
        const ownerA = 'wxid_owner_p34_ca';
        const ownerB = 'wxid_owner_p34_cb';
        let actualClickCount = 0;
        let pauseNextClick = false;
        let clickPausedResolve: (() => void) | null = null;
        const clickGate: { release?: () => void } = {};
        const injectedBySession: Array<{ sessionId: string; text: string }> = [];
        let sessionCounter = 0;
        const agentsById = new Map<string, any>();

        const auto = new Automation({
          store: wxStore as any,
          listener: { status: () => ({ healthy: true }), wechatRoot: join(rootDir, 'wxid_bot_root') },
          cua: {
            prepare: async () => {
              const commitFn: any = async (_signal?: AbortSignal, cb?: { onBeforeClick?: () => void }) => {
                cb?.onBeforeClick?.();
                actualClickCount += 1;
                if (pauseNextClick) {
                  pauseNextClick = false;
                  clickPausedResolve?.();
                  await new Promise<void>((resolve) => {
                    clickGate.release = resolve;
                  });
                }
                return { confirmed: true, detail: 'ok' };
              };
              commitFn.supportsBeforeClickCallback = true;
              commitFn.discard = async () => {};
              return commitFn;
            },
          },
          personas: {
            get: () => ({ id: 'p1', name: '测试人格', revision: 1 }),
            ready: () => ({ id: 'p1', name: '测试人格', revision: 1 }),
            defaultId: () => 'p1',
          } as any,
          wxarcHome: wxDir,
          proactiveRetryDelaysMs: [0],
          resolveTarget: async (ev: Record<string, any>) => ({
            kind: 'text',
            sourceId: String(ev.session || ''),
            title: String(ev.session || ''),
            search: String(ev.session || ''),
            wechatId: String(ev.session || ''),
            route: 'dm',
            uniqueTitle: true,
          }),
          enrich: async (ev: any) => ev,
          identify: async (ev: any) => ev,
          logger: createSilentLogger(),
        });
        const setController = (controllerId: string) => {
          auto.save(
            {
              ...auto.settings().policy,
              enabled: true,
              allChats: true,
              mode: 'send',
              provider: 'test',
              model: 'test',
              ownId: BOT_ID,
              instructions: '自然简短回复',
              personaId: 'p1',
              controllerId,
            },
            auto.settings().revision,
          );
        };
        setController(ownerA);

        const wxBridge = createWxarcBridge({
          automation: auto,
          listener: { status: () => ({ healthy: true }) },
        });
        const cordisTransport = createWechatTransport({
          hub,
          ctx: { get: (name: string) => (name === 'wxarcBridge' ? wxBridge : undefined) } as any,
          config: { mode: 'cordis' },
        });
        const httpTransport = createWechatTransport({
          hub,
          config: { mode: 'http', remoteBaseUrl: 'http://127.0.0.1:18799', bridgeToken: 'tok-p34' },
          fetchImpl: async (url, init) => {
            if (String(url).endsWith('/wxarc/bridge/status')) {
              return new Response(JSON.stringify(await wxBridge.status()), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              });
            }
            const payload = JSON.parse(String(init?.body ?? '{}')) as Record<string, any>;
            const res = await wxBridge.send({
              chatId: String(payload.chatId || ''),
              text: payload.text as string | string[],
              idempotencyKey: String(payload.idempotencyKey || ''),
              mode: 'send',
              reason: typeof payload.reason === 'string' ? payload.reason : undefined,
              skipOwnerReceipt: payload.skipOwnerReceipt === true,
            });
            return new Response(JSON.stringify(res), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          },
        });
        hub.registerWechatTransport(httpTransport);
        auto.ownerReceiptSink = hub.injectOwnerReceipt?.bind(hub);
        auto.captureOwnerReceiptContext = hub.captureOwnerReceiptContext?.bind(hub);
        auto.releaseOwnerReceiptCapture = hub.releaseOwnerReceiptCapture?.bind(hub);

        const router = createRouterRuntime({
          hub,
          db: routerDb,
          homeDir: routerHome,
          llm: null,
          ownerDebounceMs: 0,
          ctx: {
            on: () => () => {},
            workspaceController: { create: async () => ({ workspace: { workspaceId: 'ws-p34-cross' } }) },
            sessionController: {
              create: async () => {
                sessionCounter += 1;
                const id = `sess-p34-c-${sessionCounter}`;
                agentsById.set(id, {
                  id,
                  session: { id },
                  inject: async (raw: any) => {
                    injectedBySession.push({
                      sessionId: id,
                      text: (raw?.content ?? []).map((p: any) => p.text ?? '').join('\n'),
                    });
                  },
                });
                return { sessionId: id };
              },
              resolveAgent: async (sid: string) =>
                agentsById.has(sid) ? { agent: agentsById.get(sid) } : { error: { code: 'session/not-found' } },
            },
            agents: {
              withoutInitiator: <T>(fn: () => T): T => fn(),
              get: (id: string) => agentsById.get(id),
            },
          },
        });

        try {
          const s1 = await router.ownerSession.ensureSession();
          assert.equal(s1, 'sess-p34-c-1', label);
          const key = `p34-cross-inflight:${entrypoint}:${change}`;
          pauseNextClick = true;
          const clickPaused = new Promise<void>((resolve) => {
            clickPausedResolve = resolve;
          });
          const origPromise = httpTransport.send({
            chatId: ownerA,
            text: '清单A',
            idempotencyKey: key,
            mode: 'send',
            reason: 'manual',
          });
          await clickPaused;
          assert.equal(actualClickCount, 1, label);

          const targetOwner = change === 'owner_b_switch' ? ownerB : ownerA;
          if (change === 's1_revoke') {
            hub.revokeSessionPrincipal!('sess-p34-c-1');
            await router.ownerSession.ensureSession({ forceResolve: true });
          } else if (change === 'owner_b_switch') {
            setController(ownerB);
            await router.ownerSession.ensureSession({ forceResolve: true });
          } else {
            setController(ownerB);
            setController(ownerA);
            await (router.ownerSession as any).refreshOwnerState();
          }

          for (let i = 0; i < 515; i += 1) {
            const filler = router.ownerSession.captureAndPinReceiptBinding(`cfiller-${label}-${i}`);
            router.ownerSession.releaseReceiptCapture(filler.captureToken);
          }

          const secondPromise =
            entrypoint === 'automation'
              ? auto.sendProactive({ session: targetOwner, text: '清单A', idempotencyKey: key, mode: 'send', reason: 'manual' })
              : entrypoint === 'bridge'
                ? wxBridge.send({ chatId: targetOwner, text: '清单A', idempotencyKey: key, mode: 'send', reason: 'manual' })
                : entrypoint === 'cordis'
                  ? cordisTransport.send({ chatId: targetOwner, text: '清单A', idempotencyKey: key, mode: 'send', reason: 'manual' })
                  : httpTransport.send({ chatId: targetOwner, text: '清单A', idempotencyKey: key, mode: 'send', reason: 'manual' });
          await delay(20);
          clickGate.release?.();
          const [origRes, secondRes] = await Promise.all([origPromise, secondPromise]);

          assert.equal(actualClickCount, 1, label);
          assert.equal(origRes.status, 'sent', label);
          assert.equal(Boolean(origRes.idempotentReplay), false, label);
          if (change === 'owner_b_switch') {
            assert.equal(secondRes.status, 'failed', label);
            assert.equal(secondRes.detail, 'idempotency_key_target_mismatch', label);
            assert.equal(secondRes.receiptOrigin, undefined, label);
          } else {
            assert.equal(secondRes.status, 'sent', label);
            assert.equal(secondRes.idempotentReplay, true, label);
          }
          assert.equal(injectedBySession.length, 0, `${label}: must leak 0 receipts`);
          assert.equal(router.ownerSession.getActiveReceiptCaptureCount(), 0, label);
        } finally {
          clickGate.release?.();
          router.dispose();
          await auto.close();
          wxStore.close();
          routerDb.close();
          rmSync(rootDir, { recursive: true, force: true });
        }
      }
    }
    void t;
  });

  it('z18. Pass-34 P1-34-1, P1-34-2 & P1-34-3: running-state claim guard, unchanged-S1 Router rebuild & post-dispose memo recovery, and originalLines preservation', async (t) => {
    {
      const rootDir = mkdtempSync(join(tmpdir(), 'p34-p1-1-running-'));
      const routerHome = join(rootDir, 'router');
      const hub = applyHub({}, { inMemory: true, tickIntervalMs: 0 });
      const routerDb = openRouterDb({ inMemory: true });
      const ownerA = 'wxid_owner_p34_p1_1';
      let agentRunning = false;
      let malformedNextEvents = false;
      let proxyStateCalls = 0;
      let proxyEventsCalls = 0;
      const currentInbox: Array<Record<string, any>> = [];
      const sessionEvents: Array<{ event: { seq: number; type: string; data: Record<string, any> } }> = [];
      let injectCalls = 0;

      hub.registerWechatTransport({
        send: async () => ({ status: 'sent', deliveryId: 'd-p1-1', idempotentReplay: true }),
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
          controllerId: ownerA,
          ownerRevision: 1,
        }),
      });

      const makeAgent = (id: string) => ({
        id,
        session: { id },
        get status() {
          return agentRunning ? 'running' : 'idle';
        },
        inbox: {
          get nextStep() {
            return currentInbox;
          },
          get nextTurn() {
            return [];
          },
        },
        inject: async (raw: any) => {
          injectCalls += 1;
          currentInbox.push(raw);
        },
      });
      let liveAgent = makeAgent('sess-p34-p1-1');
      const rawController = {
        create: async () => ({ sessionId: 'sess-p34-p1-1' }),
        resolveAgent: async (sid: string) =>
          sid === 'sess-p34-p1-1' ? { agent: liveAgent } : { error: { code: 'session/not-found' } },
        state: async () => ({
          cursor: sessionEvents.length,
          active: true,
          running: agentRunning,
          queue: null,
          pendingInput: [],
        }),
        events: async () =>
          malformedNextEvents
            ? ({ records: [{} as any], hasMore: false } as any)
            : { records: [...sessionEvents], hasMore: false },
      };
      const CORDIS_ORIGINAL = Symbol.for('cordis.original');
      const proxiedController = new Proxy(rawController, {
        get(target, prop, receiver) {
          if (prop === CORDIS_ORIGINAL) return target;
          if (prop === 'state') {
            return (...args: any[]) => {
              proxyStateCalls += 1;
              return (target.state as any)(...args);
            };
          }
          if (prop === 'events') {
            return (...args: any[]) => {
              proxyEventsCalls += 1;
              return (target.events as any)(...args);
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      });

      const makeCtx = () => ({
        on: () => () => {},
        workspaceController: { create: async () => ({ workspace: { workspaceId: 'ws-p34-p1-1' } }) },
        sessionController: proxiedController,
        agents: {
          withoutInitiator: <T>(fn: () => T): T => fn(),
          get: (id: string) => (id === 'sess-p34-p1-1' ? liveAgent : undefined),
        },
      });

      const router1 = createRouterRuntime({
        hub,
        db: routerDb,
        homeDir: routerHome,
        llm: null,
        ownerDebounceMs: 0,
        ctx: makeCtx(),
      });
      let router2: ReturnType<typeof createRouterRuntime> | null = null;
      try {
        await router1.ownerSession.ensureSession();
        const key = 'p34-p1-1-key';
        await router1.ownerSession.injectOutboundReceipt('原始对账单', key, {
          expectedOwnerId: ownerA,
          expectedOwnerRevision: 1,
          expectedSessionId: 'sess-p34-p1-1',
          requireExistingSession: true,
        });
        assert.equal(injectCalls, 1);

        currentInbox.length = 0;
        agentRunning = true;
        liveAgent = makeAgent('sess-p34-p1-1');
        router1.dispose();
        router2 = createRouterRuntime({
          hub,
          db: routerDb,
          homeDir: routerHome,
          llm: null,
          ownerDebounceMs: 0,
          ctx: makeCtx(),
        });
        await router2.ownerSession.ensureSession();

        await Promise.all([
          router2.ownerSession.injectOutboundReceipt('原始对账单', key, {
            expectedOwnerId: ownerA,
            expectedOwnerRevision: 1,
            expectedSessionId: 'sess-p34-p1-1',
            idempotentReplay: true,
          }),
          router2.ownerSession.injectOutboundReceipt('原始对账单', key, {
            expectedOwnerId: ownerA,
            expectedOwnerRevision: 1,
            expectedSessionId: 'sess-p34-p1-1',
            idempotentReplay: true,
          }),
        ]);
        assert.equal(
          injectCalls,
          1,
          'P1-34-1: running Agent in inbox-claimed preStep window must inject 0 duplicates',
        );

        agentRunning = false;
        malformedNextEvents = true;
        await router2.ownerSession.injectOutboundReceipt('原始对账单', key, {
          expectedOwnerId: ownerA,
          expectedOwnerRevision: 1,
          expectedSessionId: 'sess-p34-p1-1',
          idempotentReplay: true,
        });
        assert.equal(
          injectCalls,
          1,
          'malformed events record must return unknown with 0 duplicate injects',
        );
        assert.ok(proxyStateCalls >= 1, 'state() must be invoked via live Cordis proxy');
        assert.ok(proxyEventsCalls >= 1, 'events() must be invoked via live Cordis proxy');

        malformedNextEvents = false;
        await router2.ownerSession.injectOutboundReceipt('原始对账单', key, {
          expectedOwnerId: ownerA,
          expectedOwnerRevision: 1,
          expectedSessionId: 'sess-p34-p1-1',
          idempotentReplay: true,
        });
        assert.equal(
          injectCalls,
          2,
          'once idle and cleanly absent in events(), receipt recovers exactly once',
        );
      } finally {
        router1.dispose();
        router2?.dispose();
        routerDb.close();
        rmSync(rootDir, { recursive: true, force: true });
      }
    }

    const modes = ['cordis', 'http'] as const;
    for (const mode of modes) {
      const rootDir = mkdtempSync(join(tmpdir(), `p34-p1-23-${mode}-`));
      const wxDir = join(rootDir, 'wxarc');
      const routerHome = join(rootDir, 'router');
      const hub = applyHub({}, { inMemory: true, tickIntervalMs: 0 });
      const routerDb = openRouterDb({ inMemory: true });
      const wxStore = new Store(wxDir);
      const ownerA = 'wxid_owner_p34_p1_23';
      let actualSendCount = 0;
      let pauseNextSend = false;
      let sendPausedResolve: (() => void) | null = null;
      const sendGate: { release?: () => void } = {};
      const currentInbox: Array<Record<string, any>> = [];
      const sessionEvents: Array<{ event: { seq: number; type: string; data: Record<string, any> } }> = [];
      let liveAgentRef: any = null;
      let sessionCounter = 0;
      const agentsById = new Map<string, any>();

      const auto = new Automation({
        store: wxStore as any,
        listener: { status: () => ({ healthy: true }), wechatRoot: join(rootDir, 'wxid_bot_root') },
        cua: {
          prepare: async () => {
            const commitFn: any = async (_signal?: AbortSignal, cb?: { onBeforeClick?: () => void }) => {
              cb?.onBeforeClick?.();
              actualSendCount += 1;
              if (pauseNextSend) {
                pauseNextSend = false;
                sendPausedResolve?.();
                await new Promise<void>((resolve) => {
                  sendGate.release = resolve;
                });
              }
              return { confirmed: true, detail: 'ok' };
            };
            commitFn.supportsBeforeClickCallback = true;
            commitFn.discard = async () => {};
            return commitFn;
          },
        },
        personas: {
          get: () => ({ id: 'p1', name: '测试人格', revision: 1 }),
          ready: () => ({ id: 'p1', name: '测试人格', revision: 1 }),
          defaultId: () => 'p1',
        } as any,
        wxarcHome: wxDir,
        proactiveRetryDelaysMs: [0],
        memoEligibilityChecker: (memoId, planId, planRevision) =>
          hub.checkMemoDeliveryEligibility(memoId, planId, planRevision),
        resolveTarget: async (ev: Record<string, any>) => ({
          kind: 'text',
          sourceId: String(ev.session || ''),
          title: String(ev.session || ''),
          search: String(ev.session || ''),
          wechatId: String(ev.session || ''),
          route: 'dm',
          uniqueTitle: true,
        }),
        enrich: async (ev: any) => ev,
        identify: async (ev: any) => ev,
        logger: createSilentLogger(),
      });
      auto.save(
        {
          ...auto.settings().policy,
          enabled: true,
          allChats: true,
          mode: 'send',
          provider: 'test',
          model: 'test',
          ownId: BOT_ID,
          instructions: '自然简短回复',
          personaId: 'p1',
          controllerId: ownerA,
        },
        auto.settings().revision,
      );
      const wxBridge = createWxarcBridge({
        automation: auto,
        listener: { status: () => ({ healthy: true }) },
      });
      const transport =
        mode === 'cordis'
          ? createWechatTransport({
              hub,
              ctx: { get: (name: string) => (name === 'wxarcBridge' ? wxBridge : undefined) } as any,
              config: { mode: 'cordis' },
            })
          : createWechatTransport({
              hub,
              config: { mode: 'http', remoteBaseUrl: 'http://127.0.0.1:18799', bridgeToken: 'tok-p34-p1-23' },
              fetchImpl: async (url, init) => {
                if (String(url).endsWith('/wxarc/bridge/status')) {
                  return new Response(JSON.stringify(await wxBridge.status()), {
                    status: 200,
                    headers: { 'content-type': 'application/json' },
                  });
                }
                const payload = JSON.parse(String(init?.body ?? '{}')) as Record<string, any>;
                const res = await wxBridge.send({
                  chatId: String(payload.chatId || ''),
                  text: payload.text as string | string[],
                  idempotencyKey: String(payload.idempotencyKey || ''),
                  mode: 'send',
                  reason: typeof payload.reason === 'string' ? payload.reason : undefined,
                  skipOwnerReceipt: payload.skipOwnerReceipt === true,
                  ...(payload.memoRef ? { memoRef: payload.memoRef } : {}),
                  ...(typeof payload.requireOwnerId === 'string'
                    ? { requireOwnerId: payload.requireOwnerId }
                    : {}),
                  ...(typeof payload.ownerRevision === 'number'
                    ? { ownerRevision: payload.ownerRevision }
                    : {}),
                  ...(payload.receiptOrigin ? { receiptOrigin: payload.receiptOrigin } : {}),
                });
                return new Response(JSON.stringify(res), {
                  status: 200,
                  headers: { 'content-type': 'application/json' },
                });
              },
            });
      hub.registerWechatTransport(transport);
      hub.registerMemoEngine?.({
        checkDeliveryEligibility: () => ({ eligible: true }),
      } as any);
      auto.ownerReceiptSink = hub.injectOwnerReceipt?.bind(hub);
      auto.captureOwnerReceiptContext = hub.captureOwnerReceiptContext?.bind(hub);
      auto.releaseOwnerReceiptCapture = hub.releaseOwnerReceiptCapture?.bind(hub);

      const makeAgent = (id: string) => ({
        id,
        session: { id },
        status: 'idle',
        inbox: {
          get nextStep() {
            return currentInbox;
          },
          get nextTurn() {
            return [];
          },
        },
        inject: async (raw: any) => {
          currentInbox.push(raw);
        },
      });
      const makeCtx = () => ({
        on: () => () => {},
        workspaceController: { create: async () => ({ workspace: { workspaceId: 'ws-p34-p1-23' } }) },
        sessionController: {
          create: async () => {
            sessionCounter += 1;
            const id = `sess-p34-23-${sessionCounter}`;
            liveAgentRef = makeAgent(id);
            agentsById.set(id, liveAgentRef);
            return { sessionId: id };
          },
          resolveAgent: async (sid: string) =>
            agentsById.has(sid) ? { agent: agentsById.get(sid) } : { error: { code: 'session/not-found' } },
          state: async () => ({
            cursor: sessionEvents.length,
            active: true,
            running: false,
            queue: null,
            pendingInput: [],
          }),
          events: async () => ({ records: [...sessionEvents], hasMore: false }),
        },
        agents: {
          withoutInitiator: <T>(fn: () => T): T => fn(),
          get: (id: string) => agentsById.get(id),
        },
      });

      const router1 = createRouterRuntime({
        hub,
        db: routerDb,
        homeDir: routerHome,
        llm: null,
        ownerDebounceMs: 0,
        initialPolicy: {
          enabled: true,
          presenceMode: 'away',
          workHoursDest: 'wechat',
          offHoursDest: 'wechat',
          quietHoursEnabled: false,
        },
        ctx: makeCtx(),
      });
      let router2: ReturnType<typeof createRouterRuntime> | null = null;
      let router3: ReturnType<typeof createRouterRuntime> | null = null;
      try {
        const s1 = await router1.ownerSession.ensureSession();
        assert.equal(s1, 'sess-p34-23-1', mode);

        const memoInput = {
          memoId: `memo-p34-rebuild-${mode}`,
          chatId: ownerA,
          title: '核对对账清单',
          basis: '准点提醒',
          kind: 'time_nudge' as const,
          intent: 'explicit' as const,
          timeMode: 'exact' as const,
          targetAt: '2026-12-23T10:00:00.000Z',
        };
        const makeBusyTurn = (turnId: string, requestId: string, turnNumber: number) => ({
          turnId,
          requestId,
          sessionId: s1,
          chatId: ownerA,
          expectedOwnerId: ownerA,
          expectedOwnerRevision: 1,
          ownerVerified: true,
          memo: null,
          replied: false,
          state: 'running',
          turnNumber,
          turnAbort: new AbortController(),
          watchdogTimer: null,
          inFlightHistoryChecks: new Set(),
          progress: {
            startedAt: Date.now(),
            lastEventAt: Date.now(),
            lastCursor: 0,
            currentStep: null,
            activeTools: new Map(),
            completedToolCount: 0,
            lastNoticeAt: null,
            lastNoticeToolCount: 0,
            lastNoticeStep: null,
            noticeCount: 0,
            progressSendPromise: null,
            progressTimer: null,
            livenessTimer: null,
            idleRecheckCount: 0,
            stateFailCount: 0,
            eventFailCount: 0,
            longTurnWarned: false,
            pendingApprovalIds: new Set(),
          },
        });
        (router1.ownerSession as any).activeTurn = makeBusyTurn('busy-1', 'req-busy-1', 1);
        pauseNextSend = true;
        const memoPaused = new Promise<void>((resolve) => {
          sendPausedResolve = resolve;
        });
        const memoPromise1 = router1.ownerSession.enqueueMemo(memoInput, ownerA);
        await memoPaused;
        assert.equal(actualSendCount, 1, mode);

        router1.dispose();
        sendGate.release?.();
        await memoPromise1;

        router2 = createRouterRuntime({
          hub,
          db: routerDb,
          homeDir: routerHome,
          llm: null,
          ownerDebounceMs: 0,
          initialPolicy: {
            enabled: true,
            presenceMode: 'away',
            workHoursDest: 'wechat',
            offHoursDest: 'wechat',
            quietHoursEnabled: false,
          },
          ctx: makeCtx(),
        });
        await router2.ownerSession.ensureSession();
        (router2.ownerSession as any).activeTurn = makeBusyTurn('busy-2', 'req-busy-2', 2);
        const memoRes2 = await router2.ownerSession.enqueueMemo(memoInput, ownerA);
        assert.equal(memoRes2?.status, 'sent', `${mode}: rebuilt Router must recover busy exact memo on unchanged S1`);
        assert.equal(actualSendCount, 1, `${mode}: must not double-send to WeChat`);
        (router2.ownerSession as any).activeTurn = null;
        await (router2.ownerSession as any).flushDeferredMemoReceipts(s1, { resetBackoff: true });
        assert.ok(
          currentInbox.some((m) => JSON.stringify(m).includes('核对对账清单')),
          `${mode}: P1-34-2 Part A must recover reminder receipt on unchanged S1 after Router rebuild`,
        );

        currentInbox.length = 0;
        liveAgentRef = makeAgent(s1);
        agentsById.set(s1, liveAgentRef);
        const memoRes3 = await router2.ownerSession.enqueueMemo(memoInput, ownerA);
        assert.equal(memoRes3?.status, 'sent', mode);
        assert.equal(memoRes3?.detail, 'already_sent', mode);
        assert.ok(
          currentInbox.some((m) => JSON.stringify(m).includes('核对对账清单')),
          `${mode}: P1-34-2 Part B must recover canceled reminder receipt when previous === 'sent' after graceful Agent.dispose()`,
        );

        const rebuildNotifIso = '2026-12-23T10:05:00.000Z';
        const makeP34Decision = (id: string, threadKey: string, summary: string, iso: string) =>
          routerDb.upsertDecision({
            id,
            inboxId: `inb-${id}`,
            eventId: `ev-${id}`,
            source: 'github',
            threadKey,
            actor: 'alice',
            eventType: 'github.issue.updated',
            eventOccurredAt: iso,
            level: 'inform',
            summary,
            reason: 'test',
            question: null,
            options: [],
            recommendedIndex: null,
            answeredOption: null,
            status: 'notified',
            destination: 'wechat',
            workerSessionId: null,
            subscriptionId: null,
            triageRestored: false,
            rawUrl: null,
            trustLevel: 'owner',
            createdAt: iso,
            updatedAt: iso,
          });
        const rebuildDec = makeP34Decision(
          `dec-p34-rebuild-notif-${mode}`,
          'org/repo#3420',
          '重建后仍保留通知上下文',
          rebuildNotifIso,
        );
        currentInbox.length = 0;
        pauseNextSend = true;
        const notifPaused = new Promise<void>((resolve) => {
          sendPausedResolve = resolve;
        });
        const notifPromise1 = (router2 as any).routeNotification(rebuildDec, { urgent: true });
        await notifPaused;
        const router2BeforeDispose = router2;
        router2BeforeDispose.dispose();
        sendGate.release?.();
        await notifPromise1;

        router2 = createRouterRuntime({
          hub,
          db: routerDb,
          homeDir: routerHome,
          llm: null,
          ownerDebounceMs: 0,
          initialPolicy: {
            enabled: true,
            presenceMode: 'away',
            workHoursDest: 'wechat',
            offHoursDest: 'wechat',
            quietHoursEnabled: false,
          },
          ctx: makeCtx(),
        });
        await router2.ownerSession.ensureSession();
        await (router2 as any).routeNotification(rebuildDec, { urgent: true });
        assert.equal(
          currentInbox.filter((m) => JSON.stringify(m).includes('重建后仍保留通知上下文')).length,
          1,
          `${mode}: P1-34-2 Part A must recover notification receipt on unchanged S1 after Router rebuild`,
        );

        const nowIso = '2026-12-23T10:10:00.000Z';
        const origDec = makeP34Decision(
          `dec-p34-p1-3-${mode}`,
          'org/repo#343',
          '对账清单',
          nowIso,
        );
        currentInbox.length = 0;
        await (router2 as any).routeNotification(origDec, { urgent: true });
        assert.equal(currentInbox.length, 1, mode);
        assert.ok(JSON.stringify(currentInbox[0]).includes('对账清单'), mode);

        const proKey = `p34-proactive-orig-${mode}`;
        await transport.send({
          chatId: ownerA,
          text: '原始主动消息',
          idempotencyKey: proKey,
          mode: 'send',
          reason: 'manual',
        });
        assert.equal(currentInbox.length, 2, mode);
        assert.ok(JSON.stringify(currentInbox[1]).includes('原始主动消息'), mode);

        currentInbox.length = 0;
        router2.dispose();
        liveAgentRef = makeAgent(s1);
        agentsById.set(s1, liveAgentRef);
        router3 = createRouterRuntime({
          hub,
          db: routerDb,
          homeDir: routerHome,
          llm: null,
          ownerDebounceMs: 0,
          initialPolicy: {
            enabled: true,
            presenceMode: 'away',
            workHoursDest: 'wechat',
            offHoursDest: 'wechat',
            quietHoursEnabled: false,
          },
          ctx: makeCtx(),
        });
        await router3.ownerSession.ensureSession();

        const modifiedDec = { ...origDec, summary: 'MODIFIED-UNSENT-NOTIFY' };
        await (router3 as any).routeNotification(modifiedDec, { urgent: true });
        await transport.send({
          chatId: ownerA,
          text: 'MODIFIED-UNSENT-PROACTIVE',
          idempotencyKey: proKey,
          mode: 'send',
          reason: 'manual',
        });

        const allRecoveredText = JSON.stringify(currentInbox);
        assert.equal(currentInbox.length, 2, `${mode}: both notify and proactive receipts must recover once`);
        assert.ok(allRecoveredText.includes('对账清单'), `${mode}: notify recovery must preserve original text`);
        assert.ok(allRecoveredText.includes('原始主动消息'), `${mode}: proactive recovery must preserve original text`);
        assert.equal(
          allRecoveredText.includes('MODIFIED-UNSENT'),
          false,
          `${mode}: P1-34-3 must never inject modified unsent retry text`,
        );

        const leakDec = makeP34Decision(
          `dec-p34-rebuild-leak-${mode}`,
          'org/repo#3421',
          '重建后撤销S1不可泄漏',
          rebuildNotifIso,
        );
        pauseNextSend = true;
        const leakPaused = new Promise<void>((resolve) => {
          sendPausedResolve = resolve;
        });
        const leakPromise1 = (router3 as any).routeNotification(leakDec, { urgent: true });
        await leakPaused;
        router3.dispose();
        sendGate.release?.();
        await leakPromise1;

        const router4 = createRouterRuntime({
          hub,
          db: routerDb,
          homeDir: routerHome,
          llm: null,
          ownerDebounceMs: 0,
          initialPolicy: {
            enabled: true,
            presenceMode: 'away',
            workHoursDest: 'wechat',
            offHoursDest: 'wechat',
            quietHoursEnabled: false,
          },
          ctx: makeCtx(),
        });
        try {
          hub.revokeSessionPrincipal!(s1);
          const s2 = await router4.ownerSession.ensureSession({ forceResolve: true });
          assert.notEqual(s2, s1, mode);
          currentInbox.length = 0;
          await (router4 as any).routeNotification(leakDec, { urgent: true });
          assert.equal(
            currentInbox.length,
            0,
            `${mode}: P1-34-2 rebuild with revoked S1->S2 must leak 0 receipts`,
          );
        } finally {
          router4.dispose();
        }
      } finally {
        sendGate.release?.();
        router1.dispose();
        router2?.dispose();
        router3?.dispose();
        await auto.close();
        wxStore.close();
        routerDb.close();
        rmSync(rootDir, { recursive: true, force: true });
      }
    }
    void t;
  });

  it('z19. Pass-35 P0-35-1: immutable wxarc proactive_deliveries receiptOrigin blocks 0/33 leaks across Repro A, B (512 real drafts), and C while preserving unchanged-S1 Router rebuild recovery', async (t) => {
    const createHttpBridgeFetch = (
      wxBridge: ReturnType<typeof createWxarcBridge>,
      token: string,
      hooks?: {
        onBeforeSend?: () => Promise<void>;
        shouldThrowSend?: () => boolean;
      },
    ) => {
      return async (url: string, init?: RequestInit) => {
        const parsed = new URL(String(url));
        const method = init?.method ?? 'GET';
        if (parsed.pathname === '/wxarc/bridge/send' && hooks?.shouldThrowSend?.()) {
          throw new Error('simulated_http_send_throw');
        }
        if (parsed.pathname === '/wxarc/bridge/send' && hooks?.onBeforeSend) {
          await hooks.onBeforeSend();
        }
        const rawBody = typeof init?.body === 'string' ? init.body : '';
        const chunks = rawBody ? [Buffer.from(rawBody, 'utf8')] : [];
        const fakeReq = {
          url: `${parsed.pathname}${parsed.search}`,
          method,
          headers: {
            host: '127.0.0.1:18799',
            authorization: `Bearer ${token}`,
          },
          async *[Symbol.asyncIterator]() {
            for (const c of chunks) {
              yield c;
            }
          },
        } as any;
        let statusCode = 200;
        let responseBody = '';
        const fakeRes = {
          writableEnded: false,
          writeHead(code: number) {
            statusCode = code;
          },
          end(body?: string | Buffer) {
            responseBody = typeof body === 'string' ? body : body ? body.toString('utf8') : '';
            this.writableEnded = true;
          },
        } as any;
        await wxBridge.handleHttpRequest(fakeReq, fakeRes);
        return new Response(responseBody, {
          status: statusCode,
          headers: { 'content-type': 'application/json' },
        });
      };
    };

    const mutations = ['revoke_s1', 'owner_b', 'rev_1_to_3'] as const;
    const notifyPaths = ['normal', 'restore', 'delayed', 'batch'] as const;
    const modes = ['cordis', 'http'] as const;

    for (const mode of modes) {
      for (const mutation of mutations) {
        const rootDir = mkdtempSync(join(tmpdir(), `p35-p0-reproA-${mode}-${mutation}-`));
        const wxDir = join(rootDir, 'wxarc');
        const routerHome = join(rootDir, 'router');
        const hub = applyHub({}, { inMemory: true, tickIntervalMs: 0 });
        const routerDb = openRouterDb({ inMemory: true });
        const wxStore = new Store(wxDir);
        const ownerA = 'wxid_owner_p35_a';
        const ownerB = 'wxid_owner_p35_b';
        let actualSendCount = 0;
        let pauseNextSend = false;
        let sendGate: { release?: () => void } = {};
        let sendPausedResolve: (() => void) | null = null;
        let sessionSeq = 0;
        const injectedBySession: Array<{ sessionId: string; text: string }> = [];
        const agentsById = new Map<string, any>();

        const auto = new Automation({
          store: wxStore,
          listener: { status: () => ({ healthy: true }) } as any,
          cua: {
            prepare: async () => {
              const commitFn: any = async (_signal?: AbortSignal, cb?: { onBeforeClick?: () => void }) => {
                cb?.onBeforeClick?.();
                actualSendCount += 1;
                if (pauseNextSend) {
                  pauseNextSend = false;
                  sendPausedResolve?.();
                  await new Promise<void>((resolve) => {
                    sendGate.release = resolve;
                  });
                }
                return { confirmed: true, detail: 'ok' };
              };
              commitFn.supportsBeforeClickCallback = true;
              commitFn.discard = async () => {};
              return commitFn;
            },
          },
          personas: {
            get: () => ({ id: 'p1', name: '测试人格', revision: 1 }),
            ready: () => ({ id: 'p1', name: '测试人格', revision: 1 }),
            defaultId: () => 'p1',
          } as any,
          wxarcHome: wxDir,
          proactiveRetryDelaysMs: [0],
          resolveTarget: async (ev: Record<string, any>) => ({
            kind: 'text',
            sourceId: String(ev.session || ''),
            title: String(ev.session || ''),
            search: String(ev.session || ''),
            wechatId: String(ev.session || ''),
            route: 'dm',
            uniqueTitle: true,
          }),
          enrich: async (ev: any) => ev,
          identify: async (ev: any) => ev,
          logger: createSilentLogger(),
        });
        auto.save(
          {
            ...auto.settings().policy,
            enabled: true,
            allChats: true,
            mode: 'send',
            provider: 'test',
            model: 'test',
            ownId: BOT_ID,
            instructions: '自然简短回复',
            personaId: 'p1',
            controllerId: ownerA,
          },
          auto.settings().revision,
        );
        const wxBridge = createWxarcBridge({
          automation: auto,
          listener: { status: () => ({ healthy: true }) },
          token: 'tok-p35-a',
        });
        const transport =
          mode === 'cordis'
            ? createWechatTransport({
                hub,
                ctx: { get: (name: string) => (name === 'wxarcBridge' ? wxBridge : undefined) } as any,
                config: { mode: 'cordis' },
              })
            : createWechatTransport({
                hub,
                config: { mode: 'http', remoteBaseUrl: 'http://127.0.0.1:18799', bridgeToken: 'tok-p35-a' },
                fetchImpl: createHttpBridgeFetch(wxBridge, 'tok-p35-a'),
              });
        hub.registerWechatTransport(transport);
        auto.ownerReceiptSink = hub.injectOwnerReceipt?.bind(hub);
        auto.captureOwnerReceiptContext = hub.captureOwnerReceiptContext?.bind(hub);
        auto.releaseOwnerReceiptCapture = hub.releaseOwnerReceiptCapture?.bind(hub);

        const makeCtx = () => ({
          on: () => () => {},
          workspaceController: { create: async () => ({ workspace: { workspaceId: 'ws-p35-a' } }) },
          sessionController: {
            create: async () => {
              sessionSeq += 1;
              const id = `sess-p35-a-${sessionSeq}`;
              agentsById.set(id, {
                id,
                session: { id },
                status: 'idle',
                inbox: { nextStep: [], nextTurn: [] },
                inject: async (raw: any) => {
                  injectedBySession.push({
                    sessionId: id,
                    text: (raw?.content ?? []).map((p: any) => p.text ?? '').join('\n'),
                  });
                },
              });
              return { sessionId: id };
            },
            resolveAgent: async (sid: string) =>
              agentsById.has(sid) ? { agent: agentsById.get(sid) } : { error: { code: 'session/not-found' } },
            state: async () => ({ cursor: 0, active: true, running: false, queue: null, pendingInput: [] }),
            events: async () => ({ records: [], hasMore: false }),
          },
          agents: {
            withoutInitiator: <T>(fn: () => T): T => fn(),
            get: (id: string) => agentsById.get(id),
          },
        });
        const makeRouter = (nowMs = Date.parse('2026-12-23T10:00:00.000Z')) =>
          createRouterRuntime({
            hub,
            db: routerDb,
            homeDir: routerHome,
            llm: null,
            now: () => new Date(nowMs),
            ownerDebounceMs: 0,
            initialPolicy: {
              enabled: true,
              presenceMode: 'away',
              workHoursDest: 'wechat',
              offHoursDest: 'wechat',
              quietHoursEnabled: false,
            },
            ctx: makeCtx(),
          });

        let r1 = makeRouter();
        let r2: ReturnType<typeof createRouterRuntime> | null = null;
        try {
          for (const notifyPath of notifyPaths) {
            const label = `reproA/${mode}/${mutation}/${notifyPath}`;
            auto.save({ ...auto.settings().policy, controllerId: ownerA }, auto.settings().revision);
            r1.dispose();
            r1 = makeRouter();
            const s1 = await r1.ownerSession.ensureSession({ forceResolve: true });
            assert.ok(s1, label);
            const beforeClicks = actualSendCount;

            const makeDec = (id: string, threadKey: string, summary: string) =>
              routerDb.upsertDecision({
                id,
                inboxId: `inb-${id}`,
                eventId: `ev-${id}`,
                source: 'github',
                threadKey,
                actor: 'alice',
                eventType: 'github.issue.updated',
                eventOccurredAt: '2026-12-23T10:00:00.000Z',
                level: 'prepare',
                summary,
                reason: 'test',
                question: null,
                options: [],
                recommendedIndex: null,
                answeredOption: null,
                workerSessionId: null,
                subscriptionId: null,
                destination: 'wechat',
                status: 'notified',
                rawUrl: null,
                triageRestored: false,
                trustLevel: 'owner',
                targetCircle: 'owner_private',
                imagePath: null,
                draftText: null,
                blindspot: null,
                reportMode: null,
                createdAt: '2026-12-23T10:00:00.000Z',
                updatedAt: '2026-12-23T10:00:00.000Z',
              });

            const triggerSend = (router: ReturnType<typeof createRouterRuntime>, suffix: string) => {
              if (notifyPath === 'normal') {
                const dec = makeDec(`dec-norm-${suffix}`, 'org/repo#10', `对账清单-${suffix}`);
                return (router as any).routeNotification(dec, { urgent: true });
              }
              if (notifyPath === 'restore') {
                const dec = makeDec(`dec-rest-${suffix}`, 'org/repo#11', `恢复清单-${suffix}`);
                return router.restoreDecision(dec.id);
              }
              if (notifyPath === 'delayed') {
                const dec = makeDec(`dec-del-${suffix}`, 'org/repo#12', `延迟清单-${suffix}`);
                routerDb.upsertNotification({
                  id: `notif-del-${suffix}`,
                  decisionId: dec.id,
                  channel: 'defer',
                  target: 'web',
                  title: 'delay',
                  summary: dec.summary,
                  reason: 'urgent',
                  rawUrl: null,
                  status: 'deferred',
                  dueAt: '2026-12-23T09:59:00.000Z',
                  createdAt: '2026-12-23T09:58:00.000Z',
                  updatedAt: '2026-12-23T09:58:00.000Z',
                });
                return router.tickDeferred();
              }
              const batchIds = ['a', 'b', 'c'].map((k) => {
                const d = makeDec(`dec-bat-${suffix}-${k}`, `org/repo#2${k === 'a' ? 1 : k === 'b' ? 2 : 3}`, `批量-${suffix}-${k}`);
                routerDb.upsertNotification({
                  id: `nbat${k}-${suffix}`,
                  decisionId: d.id,
                  channel: 'defer',
                  target: 'web',
                  title: 'batch',
                  summary: d.summary,
                  reason: 'urgent',
                  rawUrl: null,
                  status: 'deferred',
                  dueAt: '2026-12-23T09:59:00.000Z',
                  createdAt: '2026-12-23T09:58:00.000Z',
                  updatedAt: '2026-12-23T09:58:00.000Z',
                });
                return d;
              });
              void batchIds;
              return router.tickDeferred();
            };

            const tag = `${mode}-${mutation}-${notifyPath}`;
            pauseNextSend = true;
            sendGate = {};
            const paused = new Promise<void>((resolve) => {
              sendPausedResolve = resolve;
            });
            const origPromise = triggerSend(r1, tag);
            await paused;
            assert.equal(actualSendCount, beforeClicks + 1, label);

            if (mutation === 'revoke_s1') {
              hub.revokeSessionPrincipal!(s1);
              const s2 = await r1.ownerSession.ensureSession({ forceResolve: true });
              assert.notEqual(s2, s1, label);
            } else if (mutation === 'owner_b') {
              auto.save({ ...auto.settings().policy, controllerId: ownerB }, auto.settings().revision);
              await (r1.ownerSession as any).refreshOwnerState();
              const s2 = await r1.ownerSession.ensureSession({ forceResolve: true });
              assert.notEqual(s2, s1, label);
            } else {
              auto.save({ ...auto.settings().policy, controllerId: ownerB }, auto.settings().revision);
              auto.save({ ...auto.settings().policy, controllerId: ownerA }, auto.settings().revision);
              await (r1.ownerSession as any).refreshOwnerState();
            }

            for (let i = 0; i < 515; i += 1) {
              const evictCap = r1.ownerSession.captureAndPinReceiptBinding(`evict-${tag}-${i}`);
              r1.ownerSession.releaseReceiptCapture(evictCap.captureToken);
            }

            const joinPromise = triggerSend(r1, tag);
            await delay(15);

            const beforeLeakCount = injectedBySession.length;
            r1.dispose();
            r2 = makeRouter();
            await r2.ownerSession.ensureSession();

            sendGate.release?.();
            await Promise.all([origPromise, joinPromise]);

            await triggerSend(r2, tag);
            assert.equal(
              injectedBySession.length,
              beforeLeakCount,
              `${label}: must leak 0 receipts after 512 eviction + retry join + Router rebuild`,
            );
            assert.equal(actualSendCount, beforeClicks + 1, `${label}: must click WeChat only once`);
            r2.dispose();
            r2 = null;
          }
        } finally {
          sendGate.release?.();
          r1.dispose();
          r2?.dispose();
          await auto.close();
          wxStore.close();
          routerDb.close();
          rmSync(rootDir, { recursive: true, force: true });
        }
      }
    }

    for (const mutation of mutations) {
      const rootDir = mkdtempSync(join(tmpdir(), `p35-p0-reproB-${mutation}-`));
      const wxDir = join(rootDir, 'wxarc');
      const routerHome = join(rootDir, 'router');
      const hub = applyHub({}, { inMemory: true, tickIntervalMs: 0 });
      const routerDb = openRouterDb({ inMemory: true });
      const wxStore = new Store(wxDir);
      const ownerA = 'wxid_owner_p35_b_a';
      const ownerB = 'wxid_owner_p35_b_b';
      let sessionSeq = 0;
      let holdHttpReplay = false;
      let httpReplayPausedResolve: (() => void) | null = null;
      let httpReplayGate: { release?: () => void } = {};
      const injectedBySession: Array<{ sessionId: string; text: string }> = [];
      const agentsById = new Map<string, any>();

      const auto = new Automation({
        store: wxStore,
        listener: { status: () => ({ healthy: true }) } as any,
        cua: {
          prepare: async () => {
            const commitFn: any = async (_signal?: AbortSignal, cb?: { onBeforeClick?: () => void }) => {
              cb?.onBeforeClick?.();
              return { confirmed: true, detail: 'ok' };
            };
            commitFn.supportsBeforeClickCallback = true;
            commitFn.discard = async () => {};
            return commitFn;
          },
        },
        personas: {
          get: () => ({ id: 'p1', name: '测试人格', revision: 1 }),
          ready: () => ({ id: 'p1', name: '测试人格', revision: 1 }),
          defaultId: () => 'p1',
        } as any,
        wxarcHome: wxDir,
        proactiveRetryDelaysMs: [0],
        resolveTarget: async (ev: Record<string, any>) => ({
          kind: 'text',
          sourceId: String(ev.session || ''),
          title: String(ev.session || ''),
          search: String(ev.session || ''),
          wechatId: String(ev.session || ''),
          route: 'dm',
          uniqueTitle: true,
        }),
        enrich: async (ev: any) => ev,
        identify: async (ev: any) => ev,
        logger: createSilentLogger(),
      });
      auto.save(
        {
          ...auto.settings().policy,
          enabled: true,
          allChats: true,
          mode: 'send',
          provider: 'test',
          model: 'test',
          ownId: BOT_ID,
          instructions: '自然简短回复',
          personaId: 'p1',
          controllerId: ownerA,
        },
        auto.settings().revision,
      );
      const wxBridge = createWxarcBridge({
        automation: auto,
        listener: { status: () => ({ healthy: true }) },
        token: 'tok-p35-b',
      });
      const httpTransport = createWechatTransport({
        hub,
        config: { mode: 'http', remoteBaseUrl: 'http://127.0.0.1:18799', bridgeToken: 'tok-p35-b' },
        fetchImpl: createHttpBridgeFetch(wxBridge, 'tok-p35-b', {
          onBeforeSend: async () => {
            if (holdHttpReplay) {
              holdHttpReplay = false;
              httpReplayPausedResolve?.();
              await new Promise<void>((resolve) => {
                httpReplayGate.release = resolve;
              });
            }
          },
        }),
      });
      hub.registerWechatTransport(httpTransport);
      auto.ownerReceiptSink = hub.injectOwnerReceipt?.bind(hub);
      auto.captureOwnerReceiptContext = hub.captureOwnerReceiptContext?.bind(hub);
      auto.releaseOwnerReceiptCapture = hub.releaseOwnerReceiptCapture?.bind(hub);

      const makeCtx = () => ({
        on: () => () => {},
        workspaceController: { create: async () => ({ workspace: { workspaceId: 'ws-p35-b' } }) },
        sessionController: {
          create: async () => {
            sessionSeq += 1;
            const id = `sess-p35-b-${sessionSeq}`;
            agentsById.set(id, {
              id,
              session: { id },
              status: 'idle',
              inbox: { nextStep: [], nextTurn: [] },
              inject: async (raw: any) => {
                injectedBySession.push({
                  sessionId: id,
                  text: (raw?.content ?? []).map((p: any) => p.text ?? '').join('\n'),
                });
              },
            });
            return { sessionId: id };
          },
          resolveAgent: async (sid: string) =>
            agentsById.has(sid) ? { agent: agentsById.get(sid) } : { error: { code: 'session/not-found' } },
          state: async () => ({ cursor: 0, active: true, running: false, queue: null, pendingInput: [] }),
          events: async () => ({ records: [], hasMore: false }),
        },
        agents: {
          withoutInitiator: <T>(fn: () => T): T => fn(),
          get: (id: string) => agentsById.get(id),
        },
      });
      const makeRouter = () =>
        createRouterRuntime({
          hub,
          db: routerDb,
          homeDir: routerHome,
          llm: null,
          ownerDebounceMs: 0,
          initialPolicy: {
            enabled: true,
            presenceMode: 'away',
            workHoursDest: 'wechat',
            offHoursDest: 'wechat',
            quietHoursEnabled: false,
          },
          ctx: makeCtx(),
        });

      const r1 = makeRouter();
      let r2: ReturnType<typeof createRouterRuntime> | null = null;
      try {
        const s1 = await r1.ownerSession.ensureSession();
        assert.ok(s1);
        const origKey = `p35-reproB-proactive-${mutation}`;
        const sent1 = await httpTransport.send({
          chatId: ownerA,
          text: 'Repro B 原始对账清单',
          idempotencyKey: origKey,
          mode: 'send',
          reason: 'manual',
        });
        assert.equal(sent1.status, 'sent');
        assert.equal(sent1.receiptOrigin?.ownerId, ownerA);
        assert.equal(sent1.receiptOrigin?.sessionId, s1);

        for (let i = 0; i < 512; i += 1) {
          const d = await httpTransport.send({
            chatId: ownerA,
            text: `draft-${i}`,
            idempotencyKey: `reproB-draft-${mutation}-${i}`,
            mode: 'draft',
            reason: 'manual',
          });
          assert.equal(d.status, 'staged');
        }
        assert.equal(
          r1.ownerSession.hasReceiptLedgerEntry(origKey),
          false,
          `Repro B/${mutation}: 512 real drafts must evict original ledger key`,
        );

        const activeOwner = mutation === 'owner_b' ? ownerB : ownerA;
        if (mutation === 'revoke_s1') {
          hub.revokeSessionPrincipal!(s1);
          await r1.ownerSession.ensureSession({ forceResolve: true });
        } else if (mutation === 'owner_b') {
          auto.save({ ...auto.settings().policy, controllerId: ownerB }, auto.settings().revision);
          await (r1.ownerSession as any).refreshOwnerState();
          await r1.ownerSession.ensureSession({ forceResolve: true });
        } else {
          auto.save({ ...auto.settings().policy, controllerId: ownerB }, auto.settings().revision);
          auto.save({ ...auto.settings().policy, controllerId: ownerA }, auto.settings().revision);
          await (r1.ownerSession as any).refreshOwnerState();
        }

        const beforeLeaks = injectedBySession.length;
        holdHttpReplay = true;
        httpReplayGate = {};
        const pausedReplay = new Promise<void>((resolve) => {
          httpReplayPausedResolve = resolve;
        });
        const replay1 = httpTransport.send({
          chatId: activeOwner,
          text: 'Repro B 重放消息',
          idempotencyKey: origKey,
          mode: 'send',
          reason: 'manual',
        });
        await pausedReplay;

        r1.dispose();
        r2 = makeRouter();
        await r2.ownerSession.ensureSession();

        httpReplayGate.release?.();
        await replay1;

        const replay2 = await httpTransport.send({
          chatId: activeOwner,
          text: 'Repro B 再次重放消息',
          idempotencyKey: origKey,
          mode: 'send',
          reason: 'manual',
        });
        if (mutation === 'owner_b') {
          assert.equal(replay2.status, 'failed');
          assert.equal(replay2.detail, 'idempotency_key_target_mismatch');
          assert.equal(replay2.receiptOrigin, undefined);
        } else {
          assert.equal(replay2.idempotentReplay, true);
          assert.equal(replay2.receiptOrigin?.ownerId, ownerA);
          assert.equal(replay2.receiptOrigin?.sessionId, s1);
        }
        assert.equal(
          injectedBySession.length,
          beforeLeaks,
          `Repro B/${mutation}: 512 real draft eviction + HTTP replay + Router rebuild must leak 0`,
        );
      } finally {
        httpReplayGate.release?.();
        r1.dispose();
        r2?.dispose();
        await auto.close();
        wxStore.close();
        routerDb.close();
        rmSync(rootDir, { recursive: true, force: true });
      }
    }

    for (const mode of modes) {
      for (const mutation of mutations) {
        const rootDir = mkdtempSync(join(tmpdir(), `p35-p0-reproC-${mode}-${mutation}-`));
        const wxDir = join(rootDir, 'wxarc');
        const routerHome = join(rootDir, 'router');
        const hub = applyHub({}, { inMemory: true, tickIntervalMs: 0 });
        const routerDb = openRouterDb({ inMemory: true });
        const wxStore = new Store(wxDir);
        const ownerA = 'wxid_owner_p35_c_a';
        const ownerB = 'wxid_owner_p35_c_b';
        let throwNextSend = false;
        let sessionSeq = 0;
        const injectedBySession: Array<{ sessionId: string; text: string }> = [];
        const agentsById = new Map<string, any>();

        const auto = new Automation({
          store: wxStore,
          listener: { status: () => ({ healthy: true }) } as any,
          cua: {
            prepare: async () => {
              const commitFn: any = async (_signal?: AbortSignal, cb?: { onBeforeClick?: () => void }) => {
                cb?.onBeforeClick?.();
                return { confirmed: true, detail: 'ok' };
              };
              commitFn.supportsBeforeClickCallback = true;
              commitFn.discard = async () => {};
              return commitFn;
            },
          },
          personas: {
            get: () => ({ id: 'p1', name: '测试人格', revision: 1 }),
            ready: () => ({ id: 'p1', name: '测试人格', revision: 1 }),
            defaultId: () => 'p1',
          } as any,
          wxarcHome: wxDir,
          proactiveRetryDelaysMs: [0],
          resolveTarget: async (ev: Record<string, any>) => ({
            kind: 'text',
            sourceId: String(ev.session || ''),
            title: String(ev.session || ''),
            search: String(ev.session || ''),
            wechatId: String(ev.session || ''),
            route: 'dm',
            uniqueTitle: true,
          }),
          enrich: async (ev: any) => ev,
          identify: async (ev: any) => ev,
          logger: createSilentLogger(),
        });
        auto.save(
          {
            ...auto.settings().policy,
            enabled: true,
            allChats: true,
            mode: 'send',
            provider: 'test',
            model: 'test',
            ownId: BOT_ID,
            instructions: '自然简短回复',
            personaId: 'p1',
            controllerId: ownerA,
          },
          auto.settings().revision,
        );
        const wxBridge = createWxarcBridge({
          automation: auto,
          listener: { status: () => ({ healthy: true }) },
          token: 'tok-p35-c',
        });
        const cordisProxyBridge = {
          status: () => wxBridge.status(),
          recentMessages: (p: any, s?: AbortSignal) => wxBridge.recentMessages(p, s),
          send: async (inp: any, s?: AbortSignal) => {
            if (throwNextSend) {
              throwNextSend = false;
              throw new Error('simulated_cordis_send_throw');
            }
            return wxBridge.send(inp, s);
          },
        };
        const transport =
          mode === 'cordis'
            ? createWechatTransport({
                hub,
                ctx: { get: (name: string) => (name === 'wxarcBridge' ? cordisProxyBridge : undefined) } as any,
                config: { mode: 'cordis' },
              })
            : createWechatTransport({
                hub,
                config: { mode: 'http', remoteBaseUrl: 'http://127.0.0.1:18799', bridgeToken: 'tok-p35-c' },
                fetchImpl: createHttpBridgeFetch(wxBridge, 'tok-p35-c', {
                  shouldThrowSend: () => {
                    if (throwNextSend) {
                      throwNextSend = false;
                      return true;
                    }
                    return false;
                  },
                }),
              });
        hub.registerWechatTransport(transport);
        auto.ownerReceiptSink = hub.injectOwnerReceipt?.bind(hub);
        auto.captureOwnerReceiptContext = hub.captureOwnerReceiptContext?.bind(hub);
        auto.releaseOwnerReceiptCapture = hub.releaseOwnerReceiptCapture?.bind(hub);

        const makeCtx = () => ({
          on: () => () => {},
          workspaceController: { create: async () => ({ workspace: { workspaceId: 'ws-p35-c' } }) },
          sessionController: {
            create: async () => {
              sessionSeq += 1;
              const id = `sess-p35-c-${sessionSeq}`;
              agentsById.set(id, {
                id,
                session: { id },
                status: 'idle',
                inbox: { nextStep: [], nextTurn: [] },
                inject: async (raw: any) => {
                  injectedBySession.push({
                    sessionId: id,
                    text: (raw?.content ?? []).map((p: any) => p.text ?? '').join('\n'),
                  });
                },
              });
              return { sessionId: id };
            },
            resolveAgent: async (sid: string) =>
              agentsById.has(sid) ? { agent: agentsById.get(sid) } : { error: { code: 'session/not-found' } },
            state: async () => ({ cursor: 0, active: true, running: false, queue: null, pendingInput: [] }),
            events: async () => ({ records: [], hasMore: false }),
          },
          agents: {
            withoutInitiator: <T>(fn: () => T): T => fn(),
            get: (id: string) => agentsById.get(id),
          },
        });
        const makeRouter = () =>
          createRouterRuntime({
            hub,
            db: routerDb,
            homeDir: routerHome,
            llm: null,
            ownerDebounceMs: 0,
            initialPolicy: {
              enabled: true,
              presenceMode: 'away',
              workHoursDest: 'wechat',
              offHoursDest: 'wechat',
              quietHoursEnabled: false,
            },
            ctx: makeCtx(),
          });

        const r1 = makeRouter();
        let r2: ReturnType<typeof createRouterRuntime> | null = null;
        try {
          const s1 = await r1.ownerSession.ensureSession();
          assert.ok(s1);
          const key = `p35-reproC-${mode}-${mutation}`;
          const sent1 = await transport.send({
            chatId: ownerA,
            text: 'Repro C 原始消息',
            idempotencyKey: key,
            mode: 'send',
            reason: 'manual',
          });
          assert.equal(sent1.status, 'sent');

          for (let i = 0; i < 515; i += 1) {
            const c = r1.ownerSession.captureAndPinReceiptBinding(`evict-c-${i}`);
            r1.ownerSession.releaseReceiptCapture(c.captureToken);
          }

          const activeOwner = mutation === 'owner_b' ? ownerB : ownerA;
          if (mutation === 'revoke_s1') {
            hub.revokeSessionPrincipal!(s1);
            await r1.ownerSession.ensureSession({ forceResolve: true });
          } else if (mutation === 'owner_b') {
            auto.save({ ...auto.settings().policy, controllerId: ownerB }, auto.settings().revision);
            await (r1.ownerSession as any).refreshOwnerState();
            await r1.ownerSession.ensureSession({ forceResolve: true });
          } else {
            auto.save({ ...auto.settings().policy, controllerId: ownerB }, auto.settings().revision);
            auto.save({ ...auto.settings().policy, controllerId: ownerA }, auto.settings().revision);
            await (r1.ownerSession as any).refreshOwnerState();
          }

          const beforeLeaks = injectedBySession.length;
          throwNextSend = true;
          await transport
            .send({
              chatId: activeOwner,
              text: 'Repro C 首次抛错重试',
              idempotencyKey: key,
              mode: 'send',
              reason: 'manual',
            })
            .catch(() => {});

          r1.dispose();
          r2 = makeRouter();
          await r2.ownerSession.ensureSession();

          const retry2 = await transport.send({
            chatId: activeOwner,
            text: 'Repro C 重建后再次重试',
            idempotencyKey: key,
            mode: 'send',
            reason: 'manual',
          });
          if (mutation === 'owner_b') {
            assert.equal(retry2.status, 'failed');
            assert.equal(retry2.detail, 'idempotency_key_target_mismatch');
            assert.equal(retry2.receiptOrigin, undefined);
          } else {
            assert.equal(retry2.idempotentReplay, true);
          }
          assert.equal(
            injectedBySession.length,
            beforeLeaks,
            `Repro C/${mode}/${mutation}: throw -> rebuild -> retry must leak 0`,
          );
        } finally {
          r1.dispose();
          r2?.dispose();
          await auto.close();
          wxStore.close();
          routerDb.close();
          rmSync(rootDir, { recursive: true, force: true });
        }
      }
    }

    void t;
  });

  it('z20. Pass-35 P1-35-1 (Scenarios A/B/C), P1-35-2 (6/6 post-idle recovery + 0 preStep duplicates), and send-sink staged idempotentReplay forwarding', async (t) => {
    {
      const sink = createWechatSendSink({
        transport: {
          send: async () => ({
            status: 'staged',
            deliveryId: 'wxp_staged_replay_1',
            detail: 'Draft already staged',
            idempotentReplay: true,
            receiptOrigin: {
              ownerId: 'wxid_owner_sink',
              ownerRevision: 2,
              sessionId: 'sess-sink-1',
              lines: ['[微信已发出] 原草稿内容'],
            },
          }),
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
          status: async () => ({ ok: true, mode: 'cordis', healthy: true }),
        },
        config: { requireApprovalByDefault: false },
      });
      const res = await sink.invoke({
        action: 'send',
        target: { chatId: 'wxid_owner_sink' },
        payload: { text: '原草稿内容' },
        idempotencyKey: 'sink-staged-replay-key',
      });
      assert.equal(res.status, 'staged');
      assert.equal(res.idempotentReplay, true);
      assert.deepEqual(res.receiptOrigin, {
        ownerId: 'wxid_owner_sink',
        ownerRevision: 2,
        sessionId: 'sess-sink-1',
        lines: ['[微信已发出] 原草稿内容'],
      });
    }

    const modes = ['cordis', 'http'] as const;
    for (const mode of modes) {
      const rootDir = mkdtempSync(join(tmpdir(), `p35-p1-12-${mode}-`));
      const wxDir = join(rootDir, 'wxarc');
      const routerHome = join(rootDir, 'router');
      const hub = applyHub({}, { inMemory: true, tickIntervalMs: 0 });
      const routerDb = openRouterDb({ inMemory: true });
      const wxStore = new Store(wxDir);
      const ownerA = 'wxid_owner_p35_p1';
      let actualSendCount = 0;
      let pauseNextSend = false;
      let sendGate: { release?: () => void } = {};
      let sendPausedResolve: (() => void) | null = null;
      let throwNextInject = false;
      let agentRunning = false;
      const currentInbox: Array<Record<string, any>> = [];
      const sessionEvents: Array<{ event: { seq: number; type: string; data: Record<string, any> } }> = [];
      const eventListeners = new Set<(session: { id: string }, event: Record<string, any>) => void>();
      const promptCalls: Array<{ sessionId: string; text: string; inboxSnapshot: string[] }> = [];

      const auto = new Automation({
        store: wxStore,
        listener: { status: () => ({ healthy: true }) } as any,
        cua: {
          prepare: async () => {
            const commitFn: any = async (_signal?: AbortSignal, cb?: { onBeforeClick?: () => void }) => {
              cb?.onBeforeClick?.();
              actualSendCount += 1;
              if (pauseNextSend) {
                pauseNextSend = false;
                sendPausedResolve?.();
                await new Promise<void>((resolve) => {
                  sendGate.release = resolve;
                });
              }
              return { confirmed: true, detail: 'ok' };
            };
            commitFn.supportsBeforeClickCallback = true;
            commitFn.discard = async () => {};
            return commitFn;
          },
        },
        personas: {
          get: () => ({ id: 'p1', name: '测试人格', revision: 1 }),
          ready: () => ({ id: 'p1', name: '测试人格', revision: 1 }),
          defaultId: () => 'p1',
        } as any,
        wxarcHome: wxDir,
        proactiveRetryDelaysMs: [0],
        memoEligibilityChecker: (memoId, planId, planRevision) =>
          hub.checkMemoDeliveryEligibility(memoId, planId, planRevision),
        resolveTarget: async (ev: Record<string, any>) => ({
          kind: 'text',
          sourceId: String(ev.session || ''),
          title: String(ev.session || ''),
          search: String(ev.session || ''),
          wechatId: String(ev.session || ''),
          route: 'dm',
          uniqueTitle: true,
        }),
        enrich: async (ev: any) => ev,
        identify: async (ev: any) => ev,
        logger: createSilentLogger(),
      });
      auto.save(
        {
          ...auto.settings().policy,
          enabled: true,
          allChats: true,
          mode: 'send',
          provider: 'test',
          model: 'test',
          ownId: BOT_ID,
          instructions: '自然简短回复',
          personaId: 'p1',
          controllerId: ownerA,
        },
        auto.settings().revision,
      );
      const wxBridge = createWxarcBridge({
        automation: auto,
        listener: { status: () => ({ healthy: true }) },
        token: 'tok-p35-p1',
      });
      const transport =
        mode === 'cordis'
          ? createWechatTransport({
              hub,
              ctx: { get: (name: string) => (name === 'wxarcBridge' ? wxBridge : undefined) } as any,
              config: { mode: 'cordis' },
            })
          : createWechatTransport({
              hub,
              config: { mode: 'http', remoteBaseUrl: 'http://127.0.0.1:18799', bridgeToken: 'tok-p35-p1' },
              fetchImpl: async (url, init) => {
                const parsed = new URL(String(url));
                const rawBody = typeof init?.body === 'string' ? init.body : '';
                const fakeReq = {
                  url: `${parsed.pathname}${parsed.search}`,
                  method: init?.method ?? 'GET',
                  headers: {
                    host: '127.0.0.1:18799',
                    authorization: 'Bearer tok-p35-p1',
                  },
                  async *[Symbol.asyncIterator]() {
                    if (rawBody) yield Buffer.from(rawBody, 'utf8');
                  },
                } as any;
                let statusCode = 200;
                let responseBody = '';
                const fakeRes = {
                  writableEnded: false,
                  writeHead(code: number) {
                    statusCode = code;
                  },
                  end(body?: string | Buffer) {
                    responseBody = typeof body === 'string' ? body : body ? body.toString('utf8') : '';
                    this.writableEnded = true;
                  },
                } as any;
                await wxBridge.handleHttpRequest(fakeReq, fakeRes);
                return new Response(responseBody, {
                  status: statusCode,
                  headers: { 'content-type': 'application/json' },
                });
              },
            });
      hub.registerWechatTransport(transport);
      hub.registerMemoEngine?.({
        checkDeliveryEligibility: () => ({ eligible: true }),
      } as any);
      auto.ownerReceiptSink = hub.injectOwnerReceipt?.bind(hub);
      auto.captureOwnerReceiptContext = hub.captureOwnerReceiptContext?.bind(hub);
      auto.releaseOwnerReceiptCapture = hub.releaseOwnerReceiptCapture?.bind(hub);

      const s1Id = `sess-p35-p1-${mode}`;
      const makeAgent = () => ({
        id: s1Id,
        session: { id: s1Id },
        get status() {
          return agentRunning ? 'running' : 'idle';
        },
        inbox: {
          get nextStep() {
            return currentInbox;
          },
          get nextTurn() {
            return [];
          },
        },
        inject: async (raw: any) => {
          if (throwNextInject) {
            throwNextInject = false;
            throw new Error('transient_inject_failure');
          }
          currentInbox.push(raw);
        },
      });
      let liveAgent = makeAgent();

      const makeCtx = () => ({
        on: (name: string, fn: any) => {
          if (name === 'session/event') {
            eventListeners.add(fn);
            return () => eventListeners.delete(fn);
          }
          return () => {};
        },
        workspaceController: { create: async () => ({ workspace: { workspaceId: 'ws-p35-p1' } }) },
        sessionController: {
          create: async () => ({ sessionId: s1Id }),
          resolveAgent: async (sid: string) =>
            sid === s1Id ? { agent: liveAgent } : { error: { code: 'session/not-found' } },
          state: async () => ({
            cursor: sessionEvents.length,
            active: true,
            running: agentRunning,
            queue: null,
            pendingInput: [],
          }),
          events: async () => ({ records: [...sessionEvents], hasMore: false }),
          prompt: async (req: any) => {
            const text = (req?.content ?? []).map((p: any) => p.text ?? '').join('\n');
            promptCalls.push({
              sessionId: req.sessionId,
              text,
              inboxSnapshot: currentInbox.map((m) => JSON.stringify(m)),
            });
            return { text: '好的，已看到原消息。' };
          },
        },
        agents: {
          withoutInitiator: <T>(fn: () => T): T => fn(),
          get: (id: string) => (id === s1Id ? liveAgent : undefined),
        },
      });
      const makeRouter = () =>
        createRouterRuntime({
          hub,
          db: routerDb,
          homeDir: routerHome,
          llm: null,
          ownerDebounceMs: 0,
          initialPolicy: {
            enabled: true,
            presenceMode: 'away',
            workHoursDest: 'wechat',
            offHoursDest: 'wechat',
            quietHoursEnabled: false,
          },
          ctx: makeCtx(),
        });

      const makeDecision = (id: string, threadKey: string, summary: string) =>
        routerDb.upsertDecision({
          id,
          inboxId: `inb-${id}`,
          eventId: `ev-${id}`,
          source: 'github',
          threadKey,
          actor: 'alice',
          eventType: 'github.issue.updated',
          eventOccurredAt: '2026-12-23T10:00:00.000Z',
          level: 'inform',
          summary,
          reason: 'test',
          question: null,
          options: [],
          recommendedIndex: null,
          answeredOption: null,
          workerSessionId: null,
          subscriptionId: null,
          destination: 'wechat',
          status: 'notified',
          rawUrl: null,
          triageRestored: false,
          trustLevel: 'owner',
          targetCircle: 'owner_private',
          imagePath: null,
          draftText: null,
          blindspot: null,
          reportMode: null,
          createdAt: '2026-12-23T10:00:00.000Z',
          updatedAt: '2026-12-23T10:00:00.000Z',
        });

      let router = makeRouter();
      try {
        assert.equal(await router.ownerSession.ensureSession(), s1Id);

        {
          currentInbox.length = 0;
          const clicksBefore = actualSendCount;
          const decA = makeDecision(`dec-p35-a-${mode}`, 'org/repo#101', '对账清单原通知');
          throwNextInject = true;
          await (router as any).routeNotification(decA, { urgent: true });
          assert.equal(actualSendCount, clicksBefore + 1);
          assert.equal(currentInbox.length, 0);

          const modDecA = makeDecision(`dec-p35-a-${mode}`, 'org/repo#101', '错误新文A-通知');
          await (router as any).routeNotification(modDecA, { urgent: true });
          assert.equal(actualSendCount, clicksBefore + 1);
          assert.equal(currentInbox.length, 1);
          const textA = JSON.stringify(currentInbox[0]);
          assert.ok(textA.includes('对账清单原通知'), `${mode}: Scenario A notify must inject original text`);
          assert.ok(!textA.includes('错误新文A-通知'), `${mode}: Scenario A notify must NOT inject modified text`);

          currentInbox.length = 0;
          const pKeyA = `proactive-p35-a-${mode}`;
          throwNextInject = true;
          const pSent1 = await transport.send({
            chatId: ownerA,
            text: '对账清单原主动消息',
            idempotencyKey: pKeyA,
            mode: 'send',
            reason: 'manual',
          });
          assert.equal(pSent1.status, 'sent');
          assert.equal(currentInbox.length, 0);
          const pSent2 = await transport.send({
            chatId: ownerA,
            text: '错误新文A-主动',
            idempotencyKey: pKeyA,
            mode: 'send',
            reason: 'manual',
          });
          assert.equal(pSent2.idempotentReplay, true);
          assert.equal(currentInbox.length, 1);
          const pTextA = JSON.stringify(currentInbox[0]);
          assert.ok(pTextA.includes('对账清单原主动消息'), `${mode}: Scenario A proactive must inject original text`);
          assert.ok(!pTextA.includes('错误新文A-主动'), `${mode}: Scenario A proactive must NOT inject modified text`);
        }

        {
          currentInbox.length = 0;
          const decB = makeDecision(`dec-p35-b-${mode}`, 'org/repo#102', '对账清单原通知B');
          pauseNextSend = true;
          sendGate = {};
          const paused = new Promise<void>((resolve) => {
            sendPausedResolve = resolve;
          });
          const pOrig = (router as any).routeNotification(decB, { urgent: true });
          await paused;

          router.dispose();
          router = makeRouter();
          await router.ownerSession.ensureSession();

          const mod1 = makeDecision(`dec-p35-b-${mode}`, 'org/repo#102', '错误新文B-1');
          const mod2 = makeDecision(`dec-p35-b-${mode}`, 'org/repo#102', '错误新文B-2');
          const mod3 = makeDecision(`dec-p35-b-${mode}`, 'org/repo#102', '错误新文B-3');
          const concurrent = Promise.all([
            (router as any).routeNotification(mod1, { urgent: true }),
            (router as any).routeNotification(mod2, { urgent: true }),
            (router as any).routeNotification(mod3, { urgent: true }),
          ]);
          await delay(10);
          sendGate.release?.();
          await Promise.all([pOrig, concurrent]);

          assert.equal(currentInbox.length, 1, `${mode}: Scenario B must inject once`);
          const textB = JSON.stringify(currentInbox[0]);
          assert.ok(textB.includes('对账清单原通知B'), `${mode}: Scenario B must inject original text`);
          assert.ok(!textB.includes('错误新文B-'), `${mode}: Scenario B must leak 0 modified texts`);

          currentInbox.length = 0;
          const memoOrig = {
            memoId: `memo-p35-b-${mode}`,
            chatId: ownerA,
            title: '提交原始对账清单B',
            basis: '准点提醒',
            kind: 'time_nudge' as const,
            intent: 'explicit' as const,
            timeMode: 'exact' as const,
            targetAt: '2026-12-23T10:00:00.000Z',
          };
          const makeBusyTurn = (turnId: string) => ({
            turnId,
            requestId: `req-${turnId}`,
            sessionId: s1Id,
            chatId: ownerA,
            expectedOwnerId: ownerA,
            expectedOwnerRevision: 1,
            ownerVerified: true,
            memo: null,
            replied: false,
            state: 'running',
            turnNumber: 1,
            turnAbort: new AbortController(),
            watchdogTimer: null,
            inFlightHistoryChecks: new Set(),
            progress: {
              startedAt: Date.now(),
              lastEventAt: Date.now(),
              lastCursor: 0,
              currentStep: null,
              activeTools: new Map(),
              completedToolCount: 0,
              lastNoticeAt: null,
              lastNoticeToolCount: 0,
              lastNoticeStep: null,
              noticeCount: 0,
              progressSendPromise: null,
              progressTimer: null,
              livenessTimer: null,
              idleRecheckCount: 0,
              stateFailCount: 0,
              eventFailCount: 0,
              longTurnWarned: false,
              pendingApprovalIds: new Set(),
            },
          });
          (router.ownerSession as any).activeTurn = makeBusyTurn('busy-b-1');
          pauseNextSend = true;
          sendGate = {};
          const memoPaused = new Promise<void>((resolve) => {
            sendPausedResolve = resolve;
          });
          const memoP1 = router.ownerSession.enqueueMemo(memoOrig, ownerA);
          await memoPaused;
          router.dispose();
          sendGate.release?.();
          await memoP1;

          router = makeRouter();
          await router.ownerSession.ensureSession();
          (router.ownerSession as any).activeTurn = makeBusyTurn('busy-b-2');
          const memoMod = { ...memoOrig, title: '错误新文B-提醒' };
          await router.ownerSession.enqueueMemo(memoMod, ownerA);
          (router.ownerSession as any).activeTurn = null;
          await (router.ownerSession as any).flushDeferredMemoReceipts(s1Id, { resetBackoff: true });
          assert.equal(currentInbox.length, 1);
          const memoTextB = JSON.stringify(currentInbox[0]);
          assert.ok(memoTextB.includes('提交原始对账清单B'), `${mode}: Scenario B busy memo must inject original text`);
          assert.ok(!memoTextB.includes('错误新文B-提醒'), `${mode}: Scenario B busy memo must NOT inject modified text`);
        }

        {
          currentInbox.length = 0;
          const decC = makeDecision(`dec-p35-c-${mode}`, 'org/repo#103', '原始通知C');
          await (router as any).routeNotification(decC, { urgent: true });
          const pKeyC = `proactive-p35-c-${mode}`;
          await transport.send({
            chatId: ownerA,
            text: '原始主动C',
            idempotencyKey: pKeyC,
            mode: 'send',
            reason: 'manual',
          });
          const memoC = {
            memoId: `memo-p35-c-${mode}`,
            chatId: ownerA,
            title: '原始提醒C',
            basis: '准点',
            kind: 'time_nudge' as const,
            intent: 'explicit' as const,
            timeMode: 'exact' as const,
            targetAt: '2026-12-23T10:10:00.000Z',
          };
          (router.ownerSession as any).activeTurn = {
            turnId: 'busy-c',
            requestId: 'req-busy-c',
            sessionId: s1Id,
            chatId: ownerA,
            expectedOwnerId: ownerA,
            expectedOwnerRevision: 1,
            ownerVerified: true,
            memo: null,
            replied: false,
            state: 'running',
            turnNumber: 1,
            turnAbort: new AbortController(),
            watchdogTimer: null,
            inFlightHistoryChecks: new Set(),
            progress: {
              startedAt: Date.now(),
              lastEventAt: Date.now(),
              lastCursor: 0,
              currentStep: null,
              activeTools: new Map(),
              completedToolCount: 0,
              lastNoticeAt: null,
              lastNoticeToolCount: 0,
              lastNoticeStep: null,
              noticeCount: 0,
              progressSendPromise: null,
              progressTimer: null,
              livenessTimer: null,
              idleRecheckCount: 0,
              stateFailCount: 0,
              eventFailCount: 0,
              longTurnWarned: false,
              pendingApprovalIds: new Set(),
            },
          };
          await router.ownerSession.enqueueMemo(memoC, ownerA);
          (router.ownerSession as any).activeTurn = null;
          await (router.ownerSession as any).flushDeferredMemoReceipts(s1Id, { resetBackoff: true });

          const rawLedger = JSON.parse(routerDb.getMeta('owner_receipt_ledger') || '[]') as Array<Record<string, any>>;
          for (const item of rawLedger) {
            delete item.originalLines;
          }
          routerDb.setMeta('owner_receipt_ledger', JSON.stringify(rawLedger));
          wxStore.db.exec('UPDATE proactive_deliveries SET origin_meta = NULL');

          currentInbox.length = 0;
          liveAgent = makeAgent();
          router.dispose();
          router = makeRouter();
          await router.ownerSession.ensureSession();

          const modDecC = makeDecision(`dec-p35-c-${mode}`, 'org/repo#103', '错误新文C-通知');
          await (router as any).routeNotification(modDecC, { urgent: true });
          await transport.send({
            chatId: ownerA,
            text: '错误新文C-主动',
            idempotencyKey: pKeyC,
            mode: 'send',
            reason: 'manual',
          });
          await router.ownerSession.enqueueMemo({ ...memoC, title: '错误新文C-提醒' }, ownerA);
          assert.equal(
            currentInbox.length,
            0,
            `${mode}: Scenario C legacy rows lacking originalLines & origin_meta must fail closed (0 modified leaks)`,
          );
        }

        {
          currentInbox.length = 0;
          sessionEvents.length = 0;
          liveAgent = makeAgent();
          router.dispose();
          router = makeRouter();
          await router.ownerSession.ensureSession();

          const decIdle = makeDecision(`dec-p35-idle-${mode}`, 'org/repo#104', '待恢复通知D');
          await (router as any).routeNotification(decIdle, { urgent: true });
          const pKeyIdle = `proactive-p35-idle-${mode}`;
          await transport.send({
            chatId: ownerA,
            text: '待恢复主动消息D',
            idempotencyKey: pKeyIdle,
            mode: 'send',
            reason: 'manual',
          });
          const memoIdle = {
            memoId: `memo-p35-idle-${mode}`,
            chatId: ownerA,
            title: '待恢复精确提醒D',
            basis: '准点',
            kind: 'time_nudge' as const,
            intent: 'explicit' as const,
            timeMode: 'exact' as const,
            targetAt: '2026-12-23T10:20:00.000Z',
          };
          (router.ownerSession as any).activeTurn = {
            turnId: 'busy-idle',
            requestId: 'req-busy-idle',
            sessionId: s1Id,
            chatId: ownerA,
            expectedOwnerId: ownerA,
            expectedOwnerRevision: 1,
            ownerVerified: true,
            memo: null,
            replied: false,
            state: 'running',
            turnNumber: 1,
            turnAbort: new AbortController(),
            watchdogTimer: null,
            inFlightHistoryChecks: new Set(),
            progress: {
              startedAt: Date.now(),
              lastEventAt: Date.now(),
              lastCursor: 0,
              currentStep: null,
              activeTools: new Map(),
              completedToolCount: 0,
              lastNoticeAt: null,
              lastNoticeToolCount: 0,
              lastNoticeStep: null,
              noticeCount: 0,
              progressSendPromise: null,
              progressTimer: null,
              livenessTimer: null,
              idleRecheckCount: 0,
              stateFailCount: 0,
              eventFailCount: 0,
              longTurnWarned: false,
              pendingApprovalIds: new Set(),
            },
          };
          await router.ownerSession.enqueueMemo(memoIdle, ownerA);
          (router.ownerSession as any).activeTurn = null;
          await (router.ownerSession as any).flushDeferredMemoReceipts(s1Id, { resetBackoff: true });

          const committedKey = `proactive-p35-prestep-${mode}`;
          await transport.send({
            chatId: ownerA,
            text: '已领取将提交的消息E',
            idempotencyKey: committedKey,
            mode: 'send',
            reason: 'manual',
          });

          currentInbox.length = 0;
          liveAgent = makeAgent();
          agentRunning = true;

          await Promise.all([
            (router as any).routeNotification(decIdle, { urgent: true }),
            (router as any).routeNotification(decIdle, { urgent: true }),
            (router as any).routeNotification(decIdle, { urgent: true }),
            transport.send({
              chatId: ownerA,
              text: '待恢复主动消息D',
              idempotencyKey: pKeyIdle,
              mode: 'send',
              reason: 'manual',
            }),
            transport.send({
              chatId: ownerA,
              text: '待恢复主动消息D',
              idempotencyKey: pKeyIdle,
              mode: 'send',
              reason: 'manual',
            }),
            transport.send({
              chatId: ownerA,
              text: '待恢复主动消息D',
              idempotencyKey: pKeyIdle,
              mode: 'send',
              reason: 'manual',
            }),
            router.ownerSession.enqueueMemo(memoIdle, ownerA),
            router.ownerSession.enqueueMemo(memoIdle, ownerA),
            router.ownerSession.enqueueMemo(memoIdle, ownerA),
            transport.send({
              chatId: ownerA,
              text: '已领取将提交的消息E',
              idempotencyKey: committedKey,
              mode: 'send',
              reason: 'manual',
            }),
          ]);
          assert.equal(currentInbox.length, 0, `${mode}: P1-35-2 must inject 0 while new live Agent is busy`);

          sessionEvents.push({
            event: {
              seq: 1,
              type: 'user/message',
              data: {
                id: `owner-outbound-receipt:${committedKey}`,
                content: [{ type: 'text', text: '[微信已发出] 已领取将提交的消息E' }],
              },
            },
          });
          agentRunning = false;
          for (const listener of eventListeners) {
            listener({ id: s1Id }, { type: 'turn/end', turn: 1 });
          }

          promptCalls.length = 0;
          await router.ownerSession.enqueueMessage({
            session: ownerA,
            senderId: ownerA,
            text: '哪份？',
            seq: 99,
            timestamp: Date.now(),
          });
          await delay(80);

          assert.ok(promptCalls.length >= 1, `${mode}: follow-up 哪份？ must run`);
          const seenAtFollowup = promptCalls[0]!.inboxSnapshot.join('\n');
          assert.ok(seenAtFollowup.includes('待恢复通知D'), `${mode}: P1-35-2 哪份？ must see recovered notify`);
          assert.ok(seenAtFollowup.includes('待恢复主动消息D'), `${mode}: P1-35-2 哪份？ must see recovered proactive`);
          assert.ok(seenAtFollowup.includes('待恢复精确提醒D'), `${mode}: P1-35-2 哪份？ must see recovered exact memo`);
          assert.ok(
            !seenAtFollowup.includes('已领取将提交的消息E'),
            `${mode}: P1-35-2 preStep-claimed committed event must have 0 duplicate injects`,
          );
          assert.equal(
            currentInbox.filter((m) => JSON.stringify(m).includes('待恢复通知D')).length,
            1,
            `${mode}: notify recovered exactly once`,
          );
          assert.equal(
            currentInbox.filter((m) => JSON.stringify(m).includes('待恢复主动消息D')).length,
            1,
            `${mode}: proactive recovered exactly once`,
          );
          assert.equal(
            currentInbox.filter((m) => JSON.stringify(m).includes('待恢复精确提醒D')).length,
            1,
            `${mode}: exact memo recovered exactly once`,
          );
        }
      } finally {
        sendGate.release?.();
        router.dispose();
        await auto.close();
        wxStore.close();
        routerDb.close();
        rmSync(rootDir, { recursive: true, force: true });
      }
    }

    void t;
  });

  it('z21. Pass-36 P0-36-1 (tool output allowlist + cross-target reject), P1-36-1 (draft/fail retry text), P1-36-2 (no unverified line upgrade), P1-36-3 (post-eviction DSH dedupe), and N1/N2', async (t) => {
    const createHttpBridgeFetch = (wxBridge: ReturnType<typeof createWxarcBridge>, token: string) => {
      return async (url: string, init?: RequestInit) => {
        const parsed = new URL(String(url));
        const method = init?.method ?? 'GET';
        const rawBody = typeof init?.body === 'string' ? init.body : '';
        const chunks = rawBody ? [Buffer.from(rawBody, 'utf8')] : [];
        const fakeReq = {
          url: `${parsed.pathname}${parsed.search}`,
          method,
          headers: {
            host: '127.0.0.1:18799',
            authorization: `Bearer ${token}`,
          },
          async *[Symbol.asyncIterator]() {
            for (const c of chunks) {
              yield c;
            }
          },
        } as any;
        let statusCode = 200;
        let responseBody = '';
        const fakeRes = {
          writableEnded: false,
          writeHead(code: number) {
            statusCode = code;
          },
          end(body?: string | Buffer) {
            responseBody = typeof body === 'string' ? body : body ? body.toString('utf8') : '';
            this.writableEnded = true;
          },
        } as any;
        await wxBridge.handleHttpRequest(fakeReq, fakeRes);
        return new Response(responseBody, {
          status: statusCode,
          headers: { 'content-type': 'application/json' },
        });
      };
    };

    const modes = ['cordis', 'http'] as const;
    for (const mode of modes) {
      const rootDir = mkdtempSync(join(tmpdir(), `p36-all-${mode}-`));
      const wxDir = join(rootDir, 'wxarc');
      const routerHome = join(rootDir, 'router');
      const hub = applyHub({}, { inMemory: true, tickIntervalMs: 0 });
      const routerDb = openRouterDb({ inMemory: true });
      const wxStore = new Store(wxDir);
      const ownerA = 'wxid_owner_p36_a';
      const ownerB = 'wxid_owner_p36_b';
      let clickCount = 0;
      let failPrepareOnce = false;
      const deliveredTexts: string[] = [];
      let sessionSeq = 0;
      const agentsById = new Map<string, any>();
      const inboxesById = new Map<string, any[]>();
      const eventsById = new Map<string, any[]>();
      const runningById = new Map<string, boolean>();
      const promptCalls: Array<{ sessionId: string; inboxSnapshot: string[] }> = [];
      const eventListeners: Array<(agent: any, ev: any) => void> = [];

      const auto = new Automation({
        store: wxStore,
        listener: { status: () => ({ healthy: true }) } as any,
        cua: {
          prepare: async (req: any) => {
            if (failPrepareOnce) {
              failPrepareOnce = false;
              throw new Error('simulated_p36_pre_click_fail');
            }
            const partText = String(req?.decision?.text ?? '');
            const commitFn: any = async (_sig?: AbortSignal, cb?: { onBeforeClick?: () => void }) => {
              cb?.onBeforeClick?.();
              clickCount += 1;
              deliveredTexts.push(partText);
              return { confirmed: true, detail: 'ok' };
            };
            commitFn.supportsBeforeClickCallback = true;
            commitFn.discard = async () => {};
            return commitFn;
          },
        },
        personas: {
          get: () => ({ id: 'p1', name: '测试人格', revision: 1 }),
          ready: () => ({ id: 'p1', name: '测试人格', revision: 1 }),
          defaultId: () => 'p1',
        } as any,
        wxarcHome: wxDir,
        proactiveRetryDelaysMs: [],
        resolveTarget: async (ev: Record<string, any>) => ({
          kind: 'text',
          sourceId: String(ev.session || ''),
          title: String(ev.session || ''),
          search: String(ev.session || ''),
          wechatId: String(ev.session || ''),
          route: 'dm',
          uniqueTitle: true,
        }),
        enrich: async (ev: any) => ev,
        identify: async (ev: any) => ev,
        logger: createSilentLogger(),
      });
      auto.save(
        {
          ...auto.settings().policy,
          enabled: true,
          allChats: true,
          mode: 'send',
          provider: 'test',
          model: 'test',
          ownId: BOT_ID,
          instructions: '自然简短回复',
          personaId: 'p1',
          controllerId: ownerA,
        },
        auto.settings().revision,
      );
      const wxBridge = createWxarcBridge({
        automation: auto,
        listener: { status: () => ({ healthy: true }) },
        token: 'tok-p36',
      });
      const transport =
        mode === 'cordis'
          ? createWechatTransport({
              hub,
              ctx: { get: (name: string) => (name === 'wxarcBridge' ? wxBridge : undefined) } as any,
              config: { mode: 'cordis' },
            })
          : createWechatTransport({
              hub,
              config: { mode: 'http', remoteBaseUrl: 'http://127.0.0.1:18799', bridgeToken: 'tok-p36' },
              fetchImpl: createHttpBridgeFetch(wxBridge, 'tok-p36'),
            });
      hub.registerWechatTransport(transport);
      hub.registerSink(
        createWechatSendSink({
          transport,
          config: { requireApprovalByDefault: false, ownId: BOT_ID },
        }),
      );
      auto.ownerReceiptSink = hub.injectOwnerReceipt?.bind(hub);
      auto.captureOwnerReceiptContext = hub.captureOwnerReceiptContext?.bind(hub);
      auto.releaseOwnerReceiptCapture = hub.releaseOwnerReceiptCapture?.bind(hub);

      const registeredTools: Array<{
        name: string;
        execute: (args: Record<string, unknown>, exec: Record<string, unknown>) => Promise<any>;
        output?: { render?: (args: unknown, value: unknown) => Array<{ type: string; text?: string }> };
      }> = [];
      registerWechatSendTool(
        {
          hub,
          tools: {
            register: (def: any) => {
              registeredTools.push(def);
              return () => {};
            },
          },
        } as any,
        { config: { requireApprovalByDefault: false } },
      );
      const proactiveTool = registeredTools.find((item) => item.name === 'wxarc_proactive_send')!;
      assert.ok(proactiveTool);

      const makeAgent = (id: string) => {
        if (!inboxesById.has(id)) inboxesById.set(id, []);
        if (!eventsById.has(id)) eventsById.set(id, []);
        const inbox = inboxesById.get(id)!;
        const evs = eventsById.get(id)!;
        return {
          id,
          session: { id },
          get status() {
            return runningById.get(id) ? 'running' : 'idle';
          },
          inbox: { nextStep: [], nextTurn: inbox },
          inject: async (raw: any) => {
            inbox.push(raw);
            evs.push({
              event: {
                seq: evs.length + 1,
                type: 'user/message',
                data: {
                  id: raw?.id,
                  content: raw?.content ?? [],
                },
              },
            });
          },
        };
      };

      const makeCtx = () => ({
        on: (ev: string, fn: any) => {
          if (ev === 'session/event') eventListeners.push(fn);
          return () => {};
        },
        workspaceController: { create: async () => ({ workspace: { workspaceId: 'ws-p36' } }) },
        sessionController: {
          create: async () => {
            sessionSeq += 1;
            const id = `sess-p36-${mode}-${sessionSeq}`;
            agentsById.set(id, makeAgent(id));
            return { sessionId: id };
          },
          resolveAgent: async (sid: string) =>
            agentsById.has(sid) ? { agent: agentsById.get(sid) } : { error: { code: 'session/not-found' } },
          state: async (req: any) => {
            const sid = req?.address?.sessionId ?? '';
            return {
              cursor: (eventsById.get(sid) ?? []).length,
              active: true,
              running: Boolean(runningById.get(sid)),
              queue: null,
              pendingInput: [],
            };
          },
          events: async (req: any) => {
            const sid = req?.address?.sessionId ?? '';
            return { records: [...(eventsById.get(sid) ?? [])], hasMore: false };
          },
          prompt: async (req: any) => {
            const sid = req?.address?.sessionId ?? '';
            const snapshot = (inboxesById.get(sid) ?? []).map((m) =>
              (m?.content ?? []).map((p: any) => p.text ?? '').join('\n'),
            );
            promptCalls.push({ sessionId: sid, inboxSnapshot: snapshot });
            return { turnNumber: promptCalls.length, text: '收到' };
          },
        },
        agents: {
          withoutInitiator: <T>(fn: () => T): T => fn(),
          get: (id: string) => agentsById.get(id),
        },
      });

      const makeRouter = () =>
        createRouterRuntime({
          hub,
          db: routerDb,
          homeDir: routerHome,
          llm: null,
          ownerDebounceMs: 0,
          initialPolicy: {
            enabled: true,
            presenceMode: 'away',
            workHoursDest: 'wechat',
            offHoursDest: 'wechat',
            quietHoursEnabled: false,
          },
          ctx: makeCtx(),
        });

      const makeDecision = (id: string, threadKey: string, summary: string) => ({
        id,
        inboxId: `inbox-${id}`,
        eventId: `ev-${id}`,
        source: 'github',
        threadKey,
        actor: 'alice',
        eventType: 'github.issue.updated',
        eventOccurredAt: '2026-12-23T10:00:00.000Z',
        level: 'inform' as const,
        summary,
        reason: 'test',
        question: null,
        options: [],
        recommendedIndex: null,
        answeredOption: null,
        workerSessionId: null,
        subscriptionId: null,
        destination: 'wechat' as const,
        status: 'notified' as const,
        rawUrl: null,
        triageRestored: false,
        trustLevel: 'owner' as const,
        targetCircle: 'owner_private' as const,
        imagePath: null,
        draftText: null,
        blindspot: null,
        reportMode: null,
        createdAt: '2026-12-23T10:00:00.000Z',
        updatedAt: '2026-12-23T10:00:00.000Z',
      });

      let router = makeRouter();
      try {
        const s1 = await router.ownerSession.ensureSession();
        assert.ok(s1);

        {
          failPrepareOnce = true;
          const decDraft = makeDecision(`dec-p36-p1-1-${mode}`, 'repo#p36', '草拟通知正文');
          routerDb.upsertDecision(decDraft as any);
          await (router as any).routeNotification(decDraft, { urgent: true });

          const decFinal = { ...decDraft, summary: '定稿通知正文' };
          routerDb.upsertDecision(decFinal as any);
          await (router as any).routeNotification(decFinal, { urgent: true });

          const s1Text = (inboxesById.get(s1) ?? [])
            .map((m) => (m?.content ?? []).map((p: any) => p.text ?? '').join('\n'))
            .join('\n');
          assert.ok(s1Text.includes('定稿通知正文'), `${mode}: P1-36-1 notify must record final text`);
          assert.ok(!s1Text.includes('草拟通知正文'), `${mode}: P1-36-1 notify must NOT record stale draft text`);

          const draftProactive = await transport.send({
            chatId: ownerA,
            text: '草拟主动正文',
            idempotencyKey: `p36-p1-draft-${mode}`,
            mode: 'draft',
            reason: 'manual',
          });
          assert.equal(draftProactive.status, 'staged');
          const sentProactive = await transport.send({
            chatId: ownerA,
            text: '定稿主动正文',
            idempotencyKey: `p36-p1-draft-${mode}`,
            mode: 'send',
            reason: 'manual',
          });
          assert.equal(sentProactive.status, 'sent');
          assert.deepEqual(sentProactive.receiptOrigin?.lines, ['[微信已发出] 定稿主动正文']);

          failPrepareOnce = true;
          const failProactive = await transport.send({
            chatId: ownerA,
            text: '失败草拟主动',
            idempotencyKey: `p36-p1-fail-${mode}`,
            mode: 'send',
            reason: 'manual',
          });
          assert.equal(failProactive.status, 'failed');
          const retryProactive = await transport.send({
            chatId: ownerA,
            text: '失败定稿主动',
            idempotencyKey: `p36-p1-fail-${mode}`,
            mode: 'send',
            reason: 'manual',
          });
          assert.equal(retryProactive.status, 'sent');
          assert.deepEqual(retryProactive.receiptOrigin?.lines, ['[微信已发出] 失败定稿主动']);

          const s1AfterProactive = (inboxesById.get(s1) ?? [])
            .map((m) => (m?.content ?? []).map((p: any) => p.text ?? '').join('\n'))
            .join('\n');
          assert.ok(s1AfterProactive.includes('定稿主动正文'));
          assert.ok(!s1AfterProactive.includes('草拟主动正文'));
          assert.ok(s1AfterProactive.includes('失败定稿主动'));
          assert.ok(!s1AfterProactive.includes('失败草拟主动'));
        }

        {
          const noLinesKey = `p36-p1-2-nolines-${mode}`;
          const sentNoLines = await transport.send({
            chatId: ownerA,
            text: '发出的原文',
            idempotencyKey: noLinesKey,
            mode: 'send',
            reason: 'manual',
            receiptOrigin: {
              ownerId: ownerA,
              ownerRevision: 1,
              sessionId: s1,
            },
          });
          assert.equal(sentNoLines.status, 'sent');
          assert.equal(sentNoLines.receiptOrigin?.lines, undefined);

          for (let i = 0; i < 512; i += 1) {
            await transport.send({
              chatId: ownerA,
              text: `evict-${i}`,
              idempotencyKey: `p36-evict-p1-2-${mode}-${i}`,
              mode: 'draft',
              reason: 'manual',
            });
          }

          router.dispose();
          inboxesById.get(s1)!.length = 0;
          eventsById.get(s1)!.length = 0;
          agentsById.set(s1, makeAgent(s1));
          router = makeRouter();
          assert.equal(await router.ownerSession.ensureSession(), s1);

          const clicksBefore = clickCount;
          const replayModified = await transport.send({
            chatId: ownerA,
            text: '从未发出的改文',
            idempotencyKey: noLinesKey,
            mode: 'send',
            reason: 'manual',
          });
          assert.equal(replayModified.status, 'sent');
          assert.equal(replayModified.idempotentReplay, true);
          assert.equal(clickCount, clicksBefore);
          const s1AfterNoLines = (inboxesById.get(s1) ?? [])
            .map((m) => (m?.content ?? []).map((p: any) => p.text ?? '').join('\n'))
            .join('\n');
          assert.ok(
            !s1AfterNoLines.includes('从未发出的改文'),
            `${mode}: P1-36-2 must fail closed and NEVER inject unverified retry text when receiptOrigin lacks lines`,
          );
        }

        {
          const dedupeKey = `p36-p1-3-dedupe-${mode}`;
          inboxesById.get(s1)!.length = 0;
          eventsById.get(s1)!.length = 0;
          const firstSent = await transport.send({
            chatId: ownerA,
            text: '已入历史回执正文',
            idempotencyKey: dedupeKey,
            mode: 'send',
            reason: 'manual',
          });
          assert.equal(firstSent.status, 'sent');
          assert.equal(
            (eventsById.get(s1) ?? []).filter((r) => JSON.stringify(r).includes('已入历史回执正文')).length,
            1,
          );

          for (let i = 0; i < 512; i += 1) {
            await transport.send({
              chatId: ownerA,
              text: `evict-d-${i}`,
              idempotencyKey: `p36-evict-p1-3-${mode}-${i}`,
              mode: 'draft',
              reason: 'manual',
            });
          }

          router.dispose();
          router = makeRouter();
          assert.equal(await router.ownerSession.ensureSession(), s1);
          const replaySameLiveAgent = await transport.send({
            chatId: ownerA,
            text: '已入历史回执正文',
            idempotencyKey: dedupeKey,
            mode: 'send',
            reason: 'manual',
          });
          assert.equal(replaySameLiveAgent.idempotentReplay, true);
          assert.equal(
            (eventsById.get(s1) ?? []).filter((r) => JSON.stringify(r).includes('已入历史回执正文')).length,
            1,
            `${mode}: P1-36-3 same live Agent after 512-draft eviction + rebuild must inject 0 duplicates`,
          );

          for (let i = 0; i < 512; i += 1) {
            await transport.send({
              chatId: ownerA,
              text: `evict-d2-${i}`,
              idempotencyKey: `p36-evict-p1-3b-${mode}-${i}`,
              mode: 'draft',
              reason: 'manual',
            });
          }
          router.dispose();
          inboxesById.get(s1)!.length = 0;
          agentsById.set(s1, makeAgent(s1));
          router = makeRouter();
          assert.equal(await router.ownerSession.ensureSession(), s1);
          const replayFreshAgentWithEvents = await transport.send({
            chatId: ownerA,
            text: '已入历史回执正文',
            idempotencyKey: dedupeKey,
            mode: 'send',
            reason: 'manual',
          });
          assert.equal(replayFreshAgentWithEvents.idempotentReplay, true);
          assert.equal(
            (eventsById.get(s1) ?? []).filter((r) => JSON.stringify(r).includes('已入历史回执正文')).length,
            1,
            `${mode}: P1-36-3 fresh Agent with committed DSH event after 512-draft eviction + rebuild must inject 0 duplicates`,
          );
        }

        {
          const expiredKey = `p36-n2-expired-${mode}`;
          routerDb.setMeta(
            'owner_pending_receipt_recoveries',
            JSON.stringify([
              {
                dedupeKey: expiredKey,
                sessionId: s1,
                expectedOwnerId: ownerA,
                expectedOwnerRevision: 1,
                injectId: `owner-outbound-receipt:${expiredKey}`,
                lines: ['[微信已发出] 过期未清理条目'],
                queuedAt: Date.now() - 15 * 60_000,
              },
            ]),
          );
          router.dispose();
          router = makeRouter();
          const persistedAfterBoot = routerDb.getMeta('owner_pending_receipt_recoveries') ?? '';
          assert.equal(
            persistedAfterBoot,
            '',
            `${mode}: N2 expired pendingPostIdleReceiptRecoveries must be pruned and persisted back to SQLite on boot`,
          );
        }

        {
          const secretNotifyDec = makeDecision(
            `dec-p36-p0-${mode}`,
            'repo#p36-secret',
            'A的日程原文',
          );
          routerDb.upsertDecision(secretNotifyDec as any);
          await (router as any).routeNotification(secretNotifyDec, { urgent: true });
          const notifyKey = `router-notify:${secretNotifyDec.id}`;

          const legacyNoBindingKey = `p36-n1-legacy-${mode}`;
          const existingLedgerRaw = routerDb.getMeta('owner_receipt_ledger') ?? '[]';
          const ledgerItems = JSON.parse(existingLedgerRaw) as any[];
          ledgerItems.push({
            key: legacyNoBindingKey,
            status: 'injected',
            originalLines: ['[微信已发出] N1旧无绑定密文'],
          });
          routerDb.setMeta('owner_receipt_ledger', JSON.stringify(ledgerItems));

          auto.save({ ...auto.settings().policy, controllerId: ownerB }, auto.settings().revision);
          router.dispose();
          router = makeRouter();
          const s2 = await router.ownerSession.ensureSession({ forceResolve: true });
          assert.ok(s2 && s2 !== s1);

          const toolResultB = await proactiveTool.execute(
            {
              chatId: ownerB,
              text: 'B的新日程',
              idempotencyKey: notifyKey,
            },
            { agent: { id: s2, session: { header: { delegationDepth: 0 } } } },
          );
          assert.equal(toolResultB.status, 'failed');
          assert.equal(toolResultB.detail, 'idempotency_key_target_mismatch');
          assert.equal('receiptOrigin' in toolResultB, false);
          const renderedB = JSON.stringify(proactiveTool.output?.render?.({}, toolResultB) ?? []);
          assert.ok(!renderedB.includes('receiptOrigin'));
          assert.ok(!renderedB.includes('A的日程原文'));

          const s2BeforeN1 = (inboxesById.get(s2) ?? []).length;
          await router.ownerSession.injectOutboundReceipt('重试文本', legacyNoBindingKey, {
            expectedOwnerId: ownerB,
            expectedSessionId: s2,
            idempotentReplay: true,
          });
          assert.equal(
            (inboxesById.get(s2) ?? []).length,
            s2BeforeN1,
            `${mode}: N1 legacy injected row without binding or receiptOrigin must fail closed with 0 cross-owner leaks`,
          );
        }
      } finally {
        router.dispose();
        await auto.close();
        wxStore.close();
        routerDb.close();
        rmSync(rootDir, { recursive: true, force: true });
      }
    }

    void t;
  });
});

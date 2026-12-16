import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it, type TestContext } from 'node:test';
import { apply as applyHub } from '@local/dsh-hub';
import type {
  MemoPlanRecord,
  MemoRecord,
  ToolExecutionContext,
} from '@local/dsh-hub/contracts';
import {
  AgentBridge,
  Automation,
  Store,
  WxarcHostBridge,
  createWechatSendSink,
  createWechatTransport,
  createWxarcBridge,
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
});

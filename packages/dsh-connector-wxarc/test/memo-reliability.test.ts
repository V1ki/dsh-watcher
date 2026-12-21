import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  MemoDeliveryOutcomeInput,
  MemoEligibilityResult,
  WechatSendInput,
  WechatTransport,
} from '@local/dsh-hub/contracts';
import { AgentBridge } from '../src/agent.js';
import { Automation } from '../src/automation.js';
import { createWxarcBridge, parseMemoNudgeBody } from '../src/bridge.js';
import { Store } from '../src/core.js';
import { createWxarcHostBridge } from '../src/host-side-bridge.js';
import { createWechatSendSink, registerWechatSendTool } from '../src/send-sink.js';
import { computeAtmosphere, createWechatTransport, outboundReceiptText } from '../src/transport.js';

function createNativeMemoHarness(
  t: test.TestContext,
  options?: {
    mode?: 'send' | 'draft';
    omitEligibilityChecker?: boolean;
    omitOutcomeReporter?: boolean;
  },
) {
  const dir = mkdtempSync(join(tmpdir(), 'wxarc-memo-rel-'));
  const store = new Store(dir);
  const hooks: Record<string, (...args: any[]) => any> = {};
  const agents = new Map<string, any>();
  const committed: string[] = [];
  const discarded: string[] = [];
  const outcomes: MemoDeliveryOutcomeInput[] = [];
  let clock = Date.parse('2026-04-15T06:00:00.000Z');
  let contextRegistered = true;

  let turnCount = 0;
  const emit = (sessionId: string, type: string, data: Record<string, any>): void => {
    hooks['session/event']?.({ id: sessionId }, { type, data });
  };
  const ctx: any = {
    on: (type: string, fn: (...args: any[]) => any) => {
      hooks[type] = fn;
      return () => {
        delete hooks[type];
      };
    },
    systemPrompt: {
      section: () => () => {},
      context: contextRegistered ? () => () => {} : undefined,
    },
    agents: { get: (id: string) => agents.get(id) },
    approval: { setPolicy() {} },
    permissionPresets: { set() {} },
    llm: { resolveCallConfig: async () => ({}) },
    workspaceController: {
      create: async () => ({ created: false, workspace: { workspaceId: 'ws' } }),
    },
    workspaceRegistry: { get: () => ({ attachSession: async () => {} }) },
    sessionController: {
      resolveAgent: async (id: string) =>
        agents.has(id) ? { agent: agents.get(id) } : { error: { code: 'session/not-found' } },
      create: async ({ sessionId, cwd }: { sessionId: string; cwd: string }) => {
        const a = {
          id: sessionId,
          cwd,
          busy: false,
          session: { header: {} },
          inbox: { clear() {} },
          model: { select() {} },
          whenIdle: async () => {},
          cancel() {},
        };
        agents.set(sessionId, a);
        hooks['agent/created']?.({ agent: a });
        return { sessionId };
      },
      rename: async () => {},
      state: async ({ sessionId }: { sessionId: string }) => ({
        running: Boolean(agents.get(sessionId)?.busy),
        queue: [],
        pendingInput: [],
      }),
      prompt: async (req: { sessionId: string; requestId: string }) => {
        turnCount += 1;
        const a = agents.get(req.sessionId);
        if (a) a.busy = true;
        emit(req.sessionId, 'user/message', { source: { kind: 'user', rpcId: req.requestId } });
        emit(req.sessionId, 'turn/start', { turn: turnCount });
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

  let prepareImpl: (job: Record<string, any>) => Promise<any> = async (job) => {
    const fn: any = async (_signal?: AbortSignal, cb?: { onBeforeClick?: () => void }) => {
      cb?.onBeforeClick?.();
      committed.push(String(job.decision?.text ?? ''));
      return { confirmed: true, detail: 'ok' };
    };
    fn.supportsBeforeClickCallback = true;
    fn.discard = async () => {
      discarded.push(String(job.decision?.text ?? ''));
    };
    return fn;
  };

  const cua = {
    prepare: async (job: Record<string, any>) => prepareImpl(job),
  };

  const auto = new Automation({
    store: store as any,
    listener: { status: () => ({ healthy: true }), wechatRoot: '/tmp/wxid_bot_root' },
    personas,
    cua,
    wxarcHome: dir,
    now: () => clock,
    proactiveRetryDelaysMs: [0],
    ...(options?.omitEligibilityChecker
      ? {}
      : { memoEligibilityChecker: () => ({ eligible: true }) }),
    ...(options?.omitOutcomeReporter
      ? {}
      : {
          memoDeliveryOutcomeReporter: async (input) => {
            outcomes.push(input);
          },
        }),
    resolveTarget: async (ev: Record<string, any>) => ({
      kind: 'text',
      sourceId: ev.session,
      title: ev.session,
      search: ev.session,
      wechatId: ev.session.endsWith('@chatroom') ? '' : ev.session,
      route: ev.session.endsWith('@chatroom') ? 'group' : 'dm',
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
      mode: options?.mode ?? 'send',
      provider: 'test',
      model: 'test',
      ownId: 'wxid_bot',
      instructions: '自然回复',
      personaId: 'p1',
      controllerId: 'wxid_owner',
    },
    auto.settings().revision,
  );

  const bridge = new AgentBridge(ctx, store as any, {
    root: join(dir, 'work'),
    personas,
    settings: () => auto.settings(),
  });
  auto.agentBridge = bridge;

  t.after(async () => {
    await auto.close();
    await bridge.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const completeRun = (runId: string, output: string): void => {
    const run = bridge.run(runId)!;
    emit(run.session_id, 'assistant/message', {
      turn: run.turn,
      message: { content: [{ type: 'text', text: output }] },
    });
    emit(run.session_id, 'turn/end', { turn: run.turn, reason: { kind: 'completed' } });
    const a = agents.get(run.session_id);
    if (a) a.busy = false;
  };

  return {
    dir,
    store,
    auto,
    bridge,
    hooks,
    agents,
    committed,
    discarded,
    outcomes,
    completeRun,
    setClock: (ms: number) => {
      clock = ms;
    },
    setPrepare: (fn: (job: Record<string, any>) => Promise<any>) => {
      prepareImpl = fn;
    },
    disableContextRegistration: () => {
      contextRegistered = false;
      ctx.systemPrompt.context = undefined;
    },
  };
}

test('computeAtmosphere does not poison quiet for 3 hours after bot message and exposes lastHumanMessageAt', () => {
  const nowMs = Date.parse('2026-04-15T10:00:00.000Z');
  const humanTs = nowMs - 10 * 60_000;
  const bot20mAgo = nowMs - 20 * 60_000;

  const quietAfterBot = computeAtmosphere({
    chatId: 'family@chatroom',
    healthy: true,
    paused: false,
    sinceMinutes: 180,
    quietThresholdSeconds: 300,
    nowMs,
    messages: [
      { chatId: 'family@chatroom', sender: 'Bot', isOwn: true, text: '早安', timestamp: bot20mAgo },
      { chatId: 'family@chatroom', sender: 'Alice', isOwn: false, text: '嗯嗯', timestamp: humanTs },
    ],
  });
  assert.equal(quietAfterBot.quiet, true);
  assert.equal(quietAfterBot.ownSpokeRecently, true);
  assert.equal(quietAfterBot.ownSpokeSince, true);
  assert.equal(quietAfterBot.shouldSkipReason, null);
  assert.equal(quietAfterBot.lastHumanMessageAt, new Date(humanTs).toISOString());

  const botCooldown = computeAtmosphere({
    chatId: 'family@chatroom',
    healthy: true,
    paused: false,
    sinceMinutes: 180,
    quietThresholdSeconds: 300,
    nowMs,
    messages: [
      { chatId: 'family@chatroom', sender: 'Alice', isOwn: false, text: '旧消息', timestamp: humanTs },
      { chatId: 'family@chatroom', sender: 'Bot', isOwn: true, text: '刚发了一句', timestamp: nowMs - 30_000 },
    ],
  });
  assert.equal(botCooldown.quiet, false);
  assert.equal(botCooldown.shouldSkipReason, 'own_spoke_recently');
  assert.equal(botCooldown.lastHumanMessageAt, new Date(humanTs).toISOString());

  const shortThreshold = computeAtmosphere({
    chatId: 'family@chatroom',
    healthy: true,
    paused: false,
    sinceMinutes: 180,
    quietThresholdSeconds: 20,
    nowMs,
    messages: [
      { chatId: 'family@chatroom', sender: 'Bot', isOwn: true, text: '25秒前', timestamp: nowMs - 25_000 },
    ],
  });
  assert.equal(shortThreshold.quiet, true);
  assert.equal(shortThreshold.lastHumanMessageAt, null);

  const humanActive = computeAtmosphere({
    chatId: 'family@chatroom',
    healthy: true,
    paused: false,
    sinceMinutes: 180,
    nowMs,
    messages: [
      { chatId: 'family@chatroom', sender: 'Bob', isOwn: false, text: '刚刚在聊', timestamp: nowMs - 120_000 },
    ],
  });
  assert.equal(humanActive.quiet, false);
  assert.equal(humanActive.shouldSkipReason, 'recent_activity');
  assert.equal(humanActive.lastHumanMessageAt, new Date(nowMs - 120_000).toISOString());
});

test('queueMemoNudge retries pre-send failed job, blocks uncertain replay, separates occurrences, and defers unavailable owner hook', async (t) => {
  const h = createNativeMemoHarness(t);

  const ownerNoHook = await h.auto.queueMemoNudge({
    memoId: 'memo_owner_1',
    chatId: 'wxid_owner',
    title: '吃药提醒',
    basis: '18:00 提醒主人',
  });
  assert.equal(ownerNoHook.status, 'failed');
  assert.equal(ownerNoHook.detail, 'owner_session_unavailable');
  assert.equal(h.auto.jobs().length, 0);

  h.auto.ownerMemoHandler = async () => null;
  const ownerNullHook = await h.auto.queueMemoNudge({
    memoId: 'memo_owner_2',
    chatId: 'wxid_owner',
    title: '喝水提醒',
    basis: '提醒主人喝水',
  });
  assert.equal(ownerNullHook.status, 'failed');
  assert.equal(ownerNullHook.detail, 'owner_session_unavailable');
  assert.equal(h.auto.jobs().length, 0);

  const occ1 = await h.auto.queueMemoNudge({
    memoId: 'memo_plan_1',
    chatId: 'group1@chatroom',
    title: '喝水',
    basis: '每小时提醒',
    planId: 'plan_water',
    occurrenceSeq: 1,
    planRevision: 2,
    expiresAt: '2026-04-15T07:00:00.000Z',
    timeMode: 'exact',
    targetAt: '2026-04-15T06:00:00.000Z',
    idempotencyKey: 'plan:plan_water:occ:1',
  });
  assert.equal(occ1.status, 'queued');
  assert.ok(occ1.jobId);

  const stored1 = h.auto.job(occ1.jobId!);
  assert.equal(stored1.source_key, 'memo:plan:plan_water:occ:1');
  assert.equal(stored1.event.memoTrigger.planId, 'plan_water');
  assert.equal(stored1.event.memoTrigger.occurrenceSeq, 1);
  assert.equal(stored1.event.memoTrigger.planRevision, 2);
  assert.equal(stored1.event.memoTrigger.expiresAt, '2026-04-15T07:00:00.000Z');
  assert.equal(stored1.event.memoTrigger.idempotencyKey, 'plan:plan_water:occ:1');

  const occ2 = await h.auto.queueMemoNudge({
    memoId: 'memo_plan_1',
    chatId: 'group1@chatroom',
    title: '喝水',
    basis: '每小时提醒',
    planId: 'plan_water',
    occurrenceSeq: 2,
    planRevision: 2,
    idempotencyKey: 'plan:plan_water:occ:2',
  });
  assert.equal(occ2.status, 'queued');
  assert.notEqual(occ2.jobId, occ1.jobId);

  h.auto.state(occ1.jobId!, 'failed', 'Pre-send prepare failed');
  const retried = await h.auto.queueMemoNudge({
    memoId: 'memo_plan_1',
    chatId: 'group1@chatroom',
    title: '喝水',
    basis: '每小时提醒',
    planId: 'plan_water',
    occurrenceSeq: 1,
    planRevision: 2,
    idempotencyKey: 'plan:plan_water:occ:1',
  });
  assert.equal(retried.status, 'queued');
  assert.notEqual(retried.jobId, occ1.jobId);
  assert.notEqual(retried.detail, 'already_queued');

  h.store.db
    .prepare(
      "INSERT INTO automation_deliveries(job_id,part_index,text,status,detail,updated_at,clicked_at) VALUES (?,0,'已点','sending','clicked',?,?)",
    )
    .run(retried.jobId!, Date.now(), Date.now());
  h.auto.state(retried.jobId!, 'failed', 'ambiguous after click');
  const blockedReplay = await h.auto.queueMemoNudge({
    memoId: 'memo_plan_1',
    chatId: 'group1@chatroom',
    title: '喝水',
    basis: '每小时提醒',
    planId: 'plan_water',
    occurrenceSeq: 1,
    planRevision: 2,
    idempotencyKey: 'plan:plan_water:occ:1',
  });
  assert.equal(blockedReplay.status, 'uncertain');
  assert.equal(blockedReplay.detail, 'already_uncertain');

  const parsedBody = parseMemoNudgeBody({
    memoId: 'm_http',
    chatId: 'group1@chatroom',
    basis: '喝水',
    planId: 'plan_water',
    occurrenceSeq: 3,
    planRevision: 4,
    expiresAt: '2026-04-15T08:00:00.000Z',
    timeMode: 'exact',
    targetAt: '2026-04-15T07:30:00.000Z',
    idempotencyKey: 'plan:plan_water:occ:3',
  });
  assert.equal(parsedBody.planId, 'plan_water');
  assert.equal(parsedBody.occurrenceSeq, 3);
  assert.equal(parsedBody.planRevision, 4);
  assert.equal(parsedBody.expiresAt, '2026-04-15T08:00:00.000Z');
  assert.equal(parsedBody.timeMode, 'exact');
  assert.equal(parsedBody.targetAt, '2026-04-15T07:30:00.000Z');
  assert.equal(parsedBody.idempotencyKey, 'plan:plan_water:occ:3');
});

test('pre-send eligibility gate aborts expired, paused, and mid-prepare cancelled memo jobs and reports outcomes', async (t) => {
  const h = createNativeMemoHarness(t);

  const expiredJob = await h.auto.queueMemoNudge({
    memoId: 'memo_expired_1',
    chatId: 'room_a@chatroom',
    title: '过期提醒',
    basis: '按时打卡',
    expiresAt: '2026-04-15T05:59:00.000Z',
  });
  await h.auto.processNative();
  assert.equal(h.auto.job(expiredJob.jobId!).status, 'expired');
  assert.equal(h.committed.length, 0);
  assert.equal(h.outcomes.at(-1)?.memoId, 'memo_expired_1');
  assert.equal(h.outcomes.at(-1)?.outcome, 'skipped');
  assert.equal(h.outcomes.at(-1)?.reasonCode, 'memo_expired');

  h.auto.batches.set({ id: 0, kind: 'text', session: 'room_paused@chatroom' }, { paused: 1 });
  const pausedJob = await h.auto.queueMemoNudge({
    memoId: 'memo_paused_1',
    chatId: 'room_paused@chatroom',
    title: '暂停群提醒',
    basis: '群里提醒',
  });
  await h.auto.processNative();
  assert.equal(h.auto.job(pausedJob.jobId!).status, 'cancelled');
  assert.equal(h.outcomes.at(-1)?.memoId, 'memo_paused_1');
  assert.equal(h.outcomes.at(-1)?.outcome, 'skipped');
  assert.equal(h.outcomes.at(-1)?.reasonCode, 'chat_paused');

  let eligible = true;
  h.auto.memoEligibilityChecker = (): MemoEligibilityResult =>
    eligible ? { eligible: true } : { eligible: false, reasonCode: 'memo_torn', detail: '已取消' };

  const cancelledMidFlight = await h.auto.queueMemoNudge({
    memoId: 'memo_cancel_click',
    chatId: 'room_b@chatroom',
    title: '取消提醒',
    basis: '提醒开会',
    planId: 'plan_meet',
    occurrenceSeq: 5,
    planRevision: 1,
  });
  await h.auto.processNative();
  const runningJob = h.auto.job(cancelledMidFlight.jobId!);
  assert.equal(runningJob.status, 'agent_running');
  assert.doesNotMatch(h.bridge.runtimeContext(runningJob.event.dshSessionId), /续排|周期事项/);

  h.setPrepare(async (job) => {
    eligible = false;
    const fn: any = async () => {
      h.committed.push(String(job.decision?.text ?? ''));
      return { confirmed: true };
    };
    fn.supportsBeforeClickCallback = true;
    fn.discard = async () => {
      h.discarded.push(String(job.decision?.text ?? ''));
    };
    return fn;
  });

  h.completeRun(
    runningJob.event.dshRunId,
    JSON.stringify({ action: 'reply', text: '快到开会时间啦', reason: '提醒' }),
  );
  await h.auto.processNative();
  assert.equal(h.auto.job(cancelledMidFlight.jobId!).status, 'cancelled');
  assert.equal(h.committed.length, 0);
  assert.deepEqual(h.discarded, ['快到开会时间啦']);
  assert.equal(h.outcomes.at(-1)?.memoId, 'memo_cancel_click');
  assert.equal(h.outcomes.at(-1)?.outcome, 'skipped');
  assert.equal(h.outcomes.at(-1)?.reasonCode, 'memo_torn');
  assert.equal(h.outcomes.at(-1)?.jobId, cancelledMidFlight.jobId);
});

test('memo delivery reports real sent, ignored, failed, and draft-then-sent outcomes to Hub', async (t) => {
  const h = createNativeMemoHarness(t);

  const sentQueued = await h.auto.queueMemoNudge({
    memoId: 'memo_sent_1',
    chatId: 'room_c@chatroom',
    title: '八段锦',
    basis: '18:00 提醒',
    planId: 'plan_bdj',
    occurrenceSeq: 7,
    planRevision: 3,
    idempotencyKey: 'plan:plan_bdj:occ:7',
  });
  await h.auto.processNative();
  h.completeRun(
    h.auto.job(sentQueued.jobId!).event.dshRunId,
    JSON.stringify({ action: 'reply', text: '到点啦，准备做八段锦吧', reason: '到点提醒' }),
  );
  await h.auto.processNative();
  assert.equal(h.auto.job(sentQueued.jobId!).status, 'sent');
  const sentOutcome = h.outcomes.at(-1)!;
  assert.equal(sentOutcome.memoId, 'memo_sent_1');
  assert.equal(sentOutcome.planId, 'plan_bdj');
  assert.equal(sentOutcome.occurrenceSeq, 7);
  assert.equal(sentOutcome.planRevision, 3);
  assert.equal(sentOutcome.jobId, sentQueued.jobId);
  assert.equal(sentOutcome.outcome, 'sent');
  assert.equal(sentOutcome.sentText, '到点啦，准备做八段锦吧');

  const ignoreQueued = await h.auto.queueMemoNudge({
    memoId: 'memo_ignore_1',
    chatId: 'room_d@chatroom',
    title: '打卡',
    basis: '提醒打卡',
  });
  await h.auto.processNative();
  h.completeRun(
    h.auto.job(ignoreQueued.jobId!).event.dshRunId,
    JSON.stringify({ action: 'ignore', text: '', reason: '刚才群里已经打过卡了' }),
  );
  await h.auto.processNative();
  assert.equal(h.auto.job(ignoreQueued.jobId!).status, 'ignored');
  const ignoreOutcome = h.outcomes.at(-1)!;
  assert.equal(ignoreOutcome.memoId, 'memo_ignore_1');
  assert.equal(ignoreOutcome.outcome, 'ignored');
  assert.equal(ignoreOutcome.reasonCode, 'already_addressed');

  h.setPrepare(async () => {
    throw new Error('找不到微信聊天入口');
  });
  const failQueued = await h.auto.queueMemoNudge({
    memoId: 'memo_fail_1',
    chatId: 'room_e@chatroom',
    title: '失败测试',
    basis: '测试失败回调',
  });
  await h.auto.processNative();
  h.completeRun(
    h.auto.job(failQueued.jobId!).event.dshRunId,
    JSON.stringify({ action: 'reply', text: '准备发送但失败', reason: '提醒' }),
  );
  await h.auto.processNative();
  assert.equal(h.auto.job(failQueued.jobId!).status, 'failed');
  const failOutcome = h.outcomes.at(-1)!;
  assert.equal(failOutcome.memoId, 'memo_fail_1');
  assert.equal(failOutcome.outcome, 'failed');
  assert.equal(failOutcome.reasonCode, 'pre_send_failed');

  const draftHarness = createNativeMemoHarness(t, { mode: 'draft' });
  const draftQueued = await draftHarness.auto.queueMemoNudge({
    memoId: 'memo_draft_1',
    chatId: 'room_f@chatroom',
    title: '草稿测试',
    basis: '草稿模式不误报已发送',
  });
  await draftHarness.auto.processNative();
  draftHarness.completeRun(
    draftHarness.auto.job(draftQueued.jobId!).event.dshRunId,
    JSON.stringify({ action: 'reply', text: '草稿内容', reason: '草稿' }),
  );
  await draftHarness.auto.processNative();
  assert.equal(draftHarness.auto.job(draftQueued.jobId!).status, 'draft');
  assert.equal(draftHarness.outcomes.at(-1)?.outcome, 'queued');
  assert.equal(draftHarness.outcomes.at(-1)?.detail, 'staged_draft');

  await draftHarness.auto.sendDraft(draftQueued.jobId!);
  assert.equal(draftHarness.auto.job(draftQueued.jobId!).status, 'sent');
  assert.equal(draftHarness.outcomes.at(-1)?.outcome, 'sent');
  assert.equal(draftHarness.outcomes.at(-1)?.sentText, '草稿内容');
});

test('recoverOwnerProactiveDeliveries guards memo deliveries against expiry, ineligibility, and quiet hours', async (t) => {
  const h = createNativeMemoHarness(t);
  const ownerId = 'wxid_owner';
  const daytime4pmMs = Date.parse('2026-04-15T08:00:00.000Z');
  const daytime5pmMs = Date.parse('2026-04-15T09:00:00.000Z');
  const quiet1130pmMs = Date.parse('2026-04-15T15:30:00.000Z');

  h.auto.memoEligibilityChecker = (memoId): MemoEligibilityResult => {
    if (memoId === 'm_active' || memoId === 'm_quiet_check') {
      return { eligible: true };
    }
    return { eligible: false, reasonCode: 'memo_expired', detail: 'expired' };
  };

  const insertRow = (id: string, key: string, text: string, createdAt: number): void => {
    h.store.db
      .prepare(
        `INSERT INTO proactive_deliveries (
           id, idempotency_key, session, parts_json, mode, status, detail, reason,
           clicked_at, created_at, updated_at
         ) VALUES (?, ?, ?, ?, 'send', 'failed', ?, 'owner_session_reply', NULL, ?, ?)`,
      )
      .run(
        id,
        key,
        ownerId,
        JSON.stringify([text]),
        'Pre-send prepare failed: 找不到微信聊天入口',
        createdAt,
        createdAt,
      );
  };

  insertRow('p_exp', 'memo-nudge:m_expired', '16点过期提醒', daytime4pmMs);
  insertRow('p_plan', 'plan:plan_water:occ:2', '已过期周期提醒', daytime4pmMs + 1000);
  insertRow('p_active', 'owner_memo:m_active', '仍有效的白天提醒', daytime4pmMs + 2000);
  insertRow('p_chat', 'router-owner-reply:101', '普通主人聊天回复', daytime4pmMs + 3000);

  h.setClock(daytime5pmMs);
  const recoveredDay = await h.auto.recoverOwnerProactiveDeliveries();
  assert.equal(recoveredDay, 2);
  assert.deepEqual(h.committed, ['仍有效的白天提醒', '普通主人聊天回复']);

  const readRow = (id: string) => ({
    ...(h.store.db
      .prepare('SELECT status, detail FROM proactive_deliveries WHERE id = ?')
      .get(id) as { status: string; detail: string }),
  });
  assert.deepEqual(readRow('p_exp'), { status: 'failed', detail: 'memo_expired_or_ineligible' });
  assert.deepEqual(readRow('p_plan'), { status: 'failed', detail: 'memo_expired_or_ineligible' });
  assert.equal(readRow('p_active').status, 'sent');
  assert.equal(readRow('p_chat').status, 'sent');

  insertRow('p_quiet', 'memo-nudge:m_quiet_check', '白天创建但拖到深夜的提醒', daytime4pmMs);
  h.setClock(quiet1130pmMs);
  const recoveredQuiet = await h.auto.recoverOwnerProactiveDeliveries();
  assert.equal(recoveredQuiet, 0);
  assert.deepEqual(readRow('p_quiet'), { status: 'failed', detail: 'memo_expired_or_ineligible' });
});

test('P0-03: fail-closed when eligibility checker is missing or throws, re-checks every segment and pre-click, and enforces 23:00-08:30 group quiet hours', async (t) => {
  const h = createNativeMemoHarness(t, { omitEligibilityChecker: true });

  const missingCheckerJob = await h.auto.queueMemoNudge({
    memoId: 'memo_no_checker',
    chatId: 'room_fc@chatroom',
    title: '缺少检查器',
    basis: '14:00 提醒',
  });
  await h.auto.processNative();
  assert.equal(h.auto.job(missingCheckerJob.jobId!).status, 'queued');
  assert.equal(h.committed.length, 0);
  assert.equal(h.outcomes.length, 0);

  let shouldThrow = true;
  h.auto.memoEligibilityChecker = () => {
    if (shouldThrow) {
      throw new Error('sqlite busy');
    }
    return { eligible: true };
  };
  await h.auto.processNative();
  assert.equal(h.auto.job(missingCheckerJob.jobId!).status, 'queued');
  assert.equal(h.committed.length, 0);

  shouldThrow = false;
  await h.auto.processNative();
  assert.equal(h.auto.job(missingCheckerJob.jobId!).status, 'agent_running');
  h.completeRun(
    h.auto.job(missingCheckerJob.jobId!).event.dshRunId,
    JSON.stringify({ action: 'reply', text: '恢复检查后成功发送', reason: '提醒' }),
  );
  await h.auto.processNative();
  assert.equal(h.auto.job(missingCheckerJob.jobId!).status, 'sent');
  assert.deepEqual(h.committed, ['恢复检查后成功发送']);

  let partEligible = true;
  h.auto.memoEligibilityChecker = (): MemoEligibilityResult =>
    partEligible ? { eligible: true } : { eligible: false, reasonCode: 'memo_torn', detail: '已打卡取消' };

  const multiPartJob = await h.auto.queueMemoNudge({
    memoId: 'memo_multipart_1',
    chatId: 'room_mp@chatroom',
    title: '两段提醒',
    basis: '分段测试',
    planId: 'plan_mp',
    occurrenceSeq: 4,
    planRevision: 2,
  });
  await h.auto.processNative();
  assert.equal(h.auto.job(multiPartJob.jobId!).status, 'agent_running');

  let preparedCount = 0;
  h.setPrepare(async (job) => {
    preparedCount += 1;
    const text = String(job.decision?.text ?? '');
    const fn: any = async (_signal?: AbortSignal, cb?: { onBeforeClick?: () => void }) => {
      if (preparedCount === 2) {
        partEligible = false;
      }
      cb?.onBeforeClick?.();
      h.committed.push(text);
      return { confirmed: true, detail: 'ok' };
    };
    fn.supportsBeforeClickCallback = true;
    fn.discard = async () => {
      h.discarded.push(text);
    };
    return fn;
  });

  h.completeRun(
    h.auto.job(multiPartJob.jobId!).event.dshRunId,
    JSON.stringify({ action: 'reply', text: ['第一段已发', '第二段应被拦截'], reason: '分段提醒' }),
  );
  await h.auto.processNative();
  assert.equal(h.auto.job(multiPartJob.jobId!).status, 'partial');
  assert.deepEqual(h.committed, ['恢复检查后成功发送', '第一段已发']);
  assert.deepEqual(h.discarded, ['第二段应被拦截']);
  const partialOutcome = h.outcomes.at(-1)!;
  assert.equal(partialOutcome.memoId, 'memo_multipart_1');
  assert.equal(partialOutcome.outcome, 'uncertain');
  assert.equal(partialOutcome.reasonCode, 'partial_delivery');
  assert.equal(partialOutcome.retryable, false);

  h.auto.memoEligibilityChecker = () => ({ eligible: true });
  h.setPrepare(async (job) => {
    const text = String(job.decision?.text ?? '');
    const fn: any = async (_signal?: AbortSignal, cb?: { onBeforeClick?: () => void }) => {
      h.setClock(Date.parse('2026-04-15T15:01:00.000Z'));
      cb?.onBeforeClick?.();
      h.committed.push(text);
      return { confirmed: true, detail: 'ok' };
    };
    fn.supportsBeforeClickCallback = true;
    fn.discard = async () => {
      h.discarded.push(text);
    };
    return fn;
  });

  h.setClock(Date.parse('2026-04-15T14:59:00.000Z'));
  const quietBoundaryJob = await h.auto.queueMemoNudge({
    memoId: 'memo_quiet_2301',
    chatId: 'room_quiet@chatroom',
    title: '22:59排队23:01拦截',
    basis: '跨静默边界',
  });
  await h.auto.processNative();
  assert.equal(h.auto.job(quietBoundaryJob.jobId!).status, 'agent_running');
  h.completeRun(
    h.auto.job(quietBoundaryJob.jobId!).event.dshRunId,
    JSON.stringify({ action: 'reply', text: '23:01不应发出的群提醒', reason: '提醒' }),
  );
  await h.auto.processNative();
  assert.equal(h.auto.job(quietBoundaryJob.jobId!).status, 'cancelled');
  assert.equal(h.committed.includes('23:01不应发出的群提醒'), false);
  assert.equal(h.discarded.includes('23:01不应发出的群提醒'), true);
  const quietOutcome = h.outcomes.at(-1)!;
  assert.equal(quietOutcome.memoId, 'memo_quiet_2301');
  assert.equal(quietOutcome.outcome, 'skipped');
  assert.equal(quietOutcome.reasonCode, 'quiet_hours');
  assert.equal(quietOutcome.retryable, true);
});

test('P0-05 & P1-11: persistent memo_outcome_outbox survives Hub outage and restart, existingMemoJob reports sent truthfully, and outbox flushes outside GUI lock', async (t) => {
  const h = createNativeMemoHarness(t, { omitOutcomeReporter: true });

  const queued = await h.auto.queueMemoNudge({
    memoId: 'memo_outbox_1',
    chatId: 'room_outbox@chatroom',
    title: '喝水提醒',
    basis: '按时喝水',
    planId: 'plan_water',
    occurrenceSeq: 12,
    planRevision: 5,
    idempotencyKey: 'plan:plan_water:occ:12:rev:5',
  });
  await h.auto.processNative();
  h.completeRun(
    h.auto.job(queued.jobId!).event.dshRunId,
    JSON.stringify({ action: 'reply', text: '记得喝口水啦', reason: '提醒' }),
  );
  await h.auto.processNative();
  assert.equal(h.auto.job(queued.jobId!).status, 'sent');

  const alreadySent = await h.auto.queueMemoNudge({
    memoId: 'memo_outbox_1',
    chatId: 'room_outbox@chatroom',
    title: '喝水提醒',
    basis: '按时喝水',
    planId: 'plan_water',
    occurrenceSeq: 12,
    planRevision: 5,
    idempotencyKey: 'plan:plan_water:occ:12:rev:5',
  });
  assert.equal(alreadySent.status, 'sent');
  assert.equal(alreadySent.jobId, queued.jobId);
  assert.equal(alreadySent.detail, 'already_sent');
  assert.equal(typeof alreadySent.sentAt, 'string');
  assert.ok(Number.isFinite(Date.parse(alreadySent.sentAt!)));

  const unackedBefore = h.store.db
    .prepare('SELECT id, job_id, memo_id, attempts, last_error, acked_at FROM memo_outcome_outbox')
    .all() as Array<{
    id: number;
    job_id: number | null;
    memo_id: string;
    attempts: number;
    last_error: string | null;
    acked_at: number | null;
  }>;
  assert.equal(unackedBefore.length, 1);
  assert.equal(unackedBefore[0].memo_id, 'memo_outbox_1');
  assert.equal(unackedBefore[0].job_id, queued.jobId);
  assert.equal(unackedBefore[0].acked_at, null);

  let engineReady = false;
  const received: MemoDeliveryOutcomeInput[] = [];
  h.auto.setMemoDeliveryOutcomeReporter(async (input) => {
    if (!engineReady) {
      throw new Error('memo_engine_unavailable');
    }
    received.push(input);
  });
  const firstFlush = await h.auto.flushMemoOutcomeOutbox();
  assert.equal(firstFlush, 0);
  const afterFail = h.store.db
    .prepare('SELECT attempts, last_error, acked_at, next_retry_at FROM memo_outcome_outbox WHERE id = ?')
    .get(unackedBefore[0].id) as {
    attempts: number;
    last_error: string | null;
    acked_at: number | null;
    next_retry_at: number | null;
  };
  assert.ok(afterFail.attempts >= 1);
  assert.equal(afterFail.last_error, 'memo_engine_unavailable');
  assert.equal(afterFail.acked_at, null);
  assert.ok(typeof afterFail.next_retry_at === 'number' && afterFail.next_retry_at > 0);

  engineReady = true;
  assert.equal(await h.auto.flushMemoOutcomeOutbox(), 0);
  h.setClock(afterFail.next_retry_at! + 1);
  const secondFlush = await h.auto.flushMemoOutcomeOutbox();
  assert.equal(secondFlush, 1);
  assert.equal(received.length, 1);
  assert.equal(received[0].memoId, 'memo_outbox_1');
  assert.equal(received[0].planId, 'plan_water');
  assert.equal(received[0].occurrenceSeq, 12);
  assert.equal(received[0].planRevision, 5);
  assert.equal(received[0].roomKey, 'wechat:room_outbox@chatroom');
  assert.equal(received[0].jobId, queued.jobId);
  assert.equal(received[0].deliveryKey, 'plan:plan_water:occ:12:rev:5');
  assert.equal(received[0].outcome, 'sent');
  assert.equal(received[0].sentText, '记得喝口水啦');
  const afterAck = h.store.db
    .prepare('SELECT last_error, acked_at FROM memo_outcome_outbox WHERE id = ?')
    .get(unackedBefore[0].id) as { last_error: string | null; acked_at: number | null };
  assert.equal(afterAck.last_error, null);
  assert.ok(typeof afterAck.acked_at === 'number' && afterAck.acked_at > 0);

  const restartDir = mkdtempSync(join(tmpdir(), 'wxarc-outbox-restart-'));
  const restartStore = new Store(restartDir);
  t.after(() => {
    restartStore.close();
    rmSync(restartDir, { recursive: true, force: true });
  });
  const firstBoot = new Automation({
    store: restartStore as any,
    listener: { status: () => ({ healthy: true }), wechatRoot: '/tmp/wxid_bot_root' },
    cua: {},
    wxarcHome: restartDir,
    now: () => Date.parse('2026-04-15T06:00:00.000Z'),
  });
  restartStore.db
    .prepare(
      `INSERT INTO memo_outcome_outbox (job_id, memo_id, payload_json, attempts, last_error, created_at, acked_at)
       VALUES (?, ?, ?, 1, 'memo_engine_unavailable', ?, NULL)`,
    )
    .run(
      99,
      'memo_restart_1',
      JSON.stringify({
        memoId: 'memo_restart_1',
        planId: 'plan_restart',
        occurrenceSeq: 3,
        planRevision: 2,
        roomKey: 'wechat:room_r@chatroom',
        jobId: 99,
        deliveryKey: 'plan:plan_restart:occ:3:rev:2',
        outcome: 'sent',
        sentText: '重启前已发送',
      }),
      Date.parse('2026-04-15T05:55:00.000Z'),
    );
  await firstBoot.close();

  const restartedOutcomes: MemoDeliveryOutcomeInput[] = [];
  const secondBoot = new Automation({
    store: restartStore as any,
    listener: { status: () => ({ healthy: true }), wechatRoot: '/tmp/wxid_bot_root' },
    cua: {},
    wxarcHome: restartDir,
    now: () => Date.parse('2026-04-15T06:01:00.000Z'),
    memoDeliveryOutcomeReporter: async (input) => {
      restartedOutcomes.push(input);
    },
  });
  t.after(async () => {
    await secondBoot.close();
  });
  await secondBoot.flushMemoOutcomeOutbox();
  assert.equal(restartedOutcomes.length, 1);
  assert.equal(restartedOutcomes[0].memoId, 'memo_restart_1');
  assert.equal(restartedOutcomes[0].outcome, 'sent');
  const restartedRow = restartStore.db
    .prepare('SELECT acked_at FROM memo_outcome_outbox WHERE memo_id = ?')
    .get('memo_restart_1') as { acked_at: number | null };
  assert.ok(typeof restartedRow.acked_at === 'number' && restartedRow.acked_at > 0);

  let alertResultStatus = '';
  let activeDuringReporter: unknown = 'unset';
  const alertStartMs = Date.now();
  h.auto.setMemoDeliveryOutcomeReporter(async (input) => {
    activeDuringReporter = h.auto.active;
    if (input.outcome === 'failed') {
      const alertRes = await h.auto.sendProactive({
        session: 'wxid_owner',
        text: '群提醒发送失败，请查看',
        idempotencyKey: 'owner-alert-p1-11',
        mode: 'send',
        reason: 'owner_alert',
      });
      alertResultStatus = alertRes.status;
    }
  });
  h.setPrepare(async (job) => {
    if (job.event?.session === 'room_p11@chatroom') {
      throw new Error('找不到微信聊天入口');
    }
    const fn: any = async (_signal?: AbortSignal, cb?: { onBeforeClick?: () => void }) => {
      cb?.onBeforeClick?.();
      h.committed.push(String(job.decision?.text ?? ''));
      return { confirmed: true, detail: 'ok' };
    };
    fn.supportsBeforeClickCallback = true;
    return fn;
  });
  const failForAlert = await h.auto.queueMemoNudge({
    memoId: 'memo_p11_alert',
    chatId: 'room_p11@chatroom',
    title: '触发告警测试',
    basis: '验证不自等待',
  });
  await h.auto.processNative();
  h.completeRun(
    h.auto.job(failForAlert.jobId!).event.dshRunId,
    JSON.stringify({ action: 'reply', text: '发送失败触发告警', reason: '提醒' }),
  );
  await h.auto.processNative();
  const elapsedMs = Date.now() - alertStartMs;
  assert.equal(activeDuringReporter, null);
  assert.equal(alertResultStatus, 'sent');
  assert.ok(elapsedMs < 3000, `expected non-blocking alert flush (<3000ms), got ${elapsedMs}ms`);
});

test('P0-06: sendProactive persists structured memo_ref_json and recoverOwnerProactiveDeliveries validates it, fails closed on unverified legacy, and reports sent outcome', async (t) => {
  const h = createNativeMemoHarness(t);
  const ownerId = 'wxid_owner';
  const daytime4pmMs = Date.parse('2026-04-15T08:00:00.000Z');
  const daytime430pmMs = Date.parse('2026-04-15T08:30:00.000Z');
  const daytime5pmMs = Date.parse('2026-04-15T09:00:00.000Z');
  h.setClock(daytime4pmMs);

  const checkerCalls: Array<{
    memoId: string;
    planId: string | null | undefined;
    planRevision: number | null | undefined;
  }> = [];
  let cancelledMemoId = '';
  h.auto.memoEligibilityChecker = (memoId, planId, planRevision): MemoEligibilityResult => {
    checkerCalls.push({ memoId, planId, planRevision });
    if (memoId === cancelledMemoId) {
      return { eligible: false, reasonCode: 'memo_torn', detail: '已取消' };
    }
    if (memoId === 'm_plan_rev_mismatch' && planRevision !== 9) {
      return { eligible: false, reasonCode: 'plan_revision_mismatch', detail: '版本不一致' };
    }
    if (memoId === 'm_plan_ok') {
      return { eligible: true };
    }
    return { eligible: false, reasonCode: 'memo_not_found', detail: 'not found' };
  };

  let failPrepare = true;
  h.setPrepare(async (job) => {
    if (failPrepare) {
      throw new Error('找不到微信聊天入口');
    }
    const text = String(job.decision?.text ?? '');
    const fn: any = async (_signal?: AbortSignal, cb?: { onBeforeClick?: () => void }) => {
      cb?.onBeforeClick?.();
      h.committed.push(text);
      return { confirmed: true, detail: 'ok' };
    };
    fn.supportsBeforeClickCallback = true;
    return fn;
  });

  const firstAttempt = await h.auto.sendProactive({
    session: ownerId,
    text: '该喝水啦（周期提醒）',
    idempotencyKey: 'plan:plan_water:occ:8:rev:3',
    mode: 'send',
    reason: 'owner_session_reply',
    memoRef: {
      memoId: 'm_plan_ok',
      planId: 'plan_water',
      occurrenceSeq: 8,
      planRevision: 3,
      expiresAt: '2026-04-15T10:00:00.000Z',
    },
  });
  assert.equal(firstAttempt.status, 'failed');

  const storedRow = h.store.db
    .prepare('SELECT memo_ref_json FROM proactive_deliveries WHERE idempotency_key = ?')
    .get('plan:plan_water:occ:8:rev:3') as { memo_ref_json: string | null };
  assert.ok(storedRow.memo_ref_json);
  assert.deepEqual(JSON.parse(storedRow.memo_ref_json!), {
    memoId: 'm_plan_ok',
    planId: 'plan_water',
    occurrenceSeq: 8,
    planRevision: 3,
    expiresAt: '2026-04-15T10:00:00.000Z',
  });

  const insertProactive = (
    id: string,
    key: string,
    text: string,
    memoRefJson: string | null,
    createdAt: number,
  ): void => {
    h.store.db
      .prepare(
        `INSERT INTO proactive_deliveries (
           id, idempotency_key, session, parts_json, mode, status, detail, reason,
           clicked_at, created_at, updated_at, memo_ref_json
         ) VALUES (?, ?, ?, ?, 'send', 'failed', ?, 'owner_session_reply', NULL, ?, ?, ?)`,
      )
      .run(
        id,
        key,
        ownerId,
        JSON.stringify([text]),
        'Pre-send prepare failed: 找不到微信聊天入口',
        createdAt,
        createdAt,
        memoRefJson,
      );
  };

  insertProactive(
    'p_struct_expired',
    'custom-key-expired',
    '已过截止时间的自定义键提醒',
    JSON.stringify({
      memoId: 'm_plan_ok',
      planId: 'plan_water',
      occurrenceSeq: 9,
      planRevision: 3,
      expiresAt: '2026-04-15T08:15:00.000Z',
    }),
    daytime4pmMs + 1000,
  );
  insertProactive(
    'p_struct_cancelled',
    'custom-key-cancelled',
    '已取消的自定义键提醒',
    JSON.stringify({
      memoId: 'm_cancelled_1',
      planId: 'plan_water',
      occurrenceSeq: 10,
      planRevision: 3,
      expiresAt: '2026-04-15T10:00:00.000Z',
    }),
    daytime4pmMs + 2000,
  );
  insertProactive(
    'p_legacy_unverified',
    'plan:plan_water:occ:99',
    '无结构化身份的旧周期提醒',
    null,
    daytime4pmMs + 3000,
  );

  cancelledMemoId = 'm_cancelled_1';
  failPrepare = false;
  h.setClock(daytime430pmMs);
  checkerCalls.length = 0;

  const recovered = await h.auto.recoverOwnerProactiveDeliveries();
  assert.equal(recovered, 1);
  assert.deepEqual(h.committed, ['该喝水啦（周期提醒）']);

  assert.ok(
    checkerCalls.some(
      (c) => c.memoId === 'm_plan_ok' && c.planId === 'plan_water' && c.planRevision === 3,
    ),
  );
  assert.equal(
    checkerCalls.some((c) => c.memoId === ''),
    false,
  );

  const readStatus = (idempotencyKey: string) => ({
    ...(h.store.db
      .prepare('SELECT status, detail FROM proactive_deliveries WHERE idempotency_key = ?')
      .get(idempotencyKey) as { status: string; detail: string }),
  });
  assert.equal(readStatus('plan:plan_water:occ:8:rev:3').status, 'sent');
  assert.deepEqual(readStatus('custom-key-expired'), {
    status: 'failed',
    detail: 'memo_expired_or_ineligible',
  });
  assert.deepEqual(readStatus('custom-key-cancelled'), {
    status: 'failed',
    detail: 'memo_expired_or_ineligible',
  });
  assert.deepEqual(readStatus('plan:plan_water:occ:99'), {
    status: 'failed',
    detail: 'memo_expired_or_ineligible',
  });

  const recoveredOutcome = h.outcomes.at(-1)!;
  assert.equal(recoveredOutcome.memoId, 'm_plan_ok');
  assert.equal(recoveredOutcome.planId, 'plan_water');
  assert.equal(recoveredOutcome.occurrenceSeq, 8);
  assert.equal(recoveredOutcome.planRevision, 3);
  assert.equal(recoveredOutcome.roomKey, `wechat:${ownerId}`);
  assert.equal(recoveredOutcome.deliveryKey, 'plan:plan_water:occ:8:rev:3');
  assert.equal(recoveredOutcome.outcome, 'sent');
  assert.equal(recoveredOutcome.sentText, '该喝水啦（周期提醒）');
  h.setClock(daytime5pmMs);
});

test('P1-13: wxarc approval middleware allows watcher_memo_record_done and watcher_memo_plan_update in normal group chat with room pinning and denies all memo write tools in memoTrigger turns', async (t) => {
  const h = createNativeMemoHarness(t);
  const groupRoom = 'family_bdj@chatroom';
  const normalRun = await h.bridge.start(
    {
      event: {
        kind: 'text',
        session: groupRoom,
        sender: '成员A',
        senderId: 'wxid_member_a',
        text: '刚练完八段锦了',
        ts: Math.floor(Date.parse('2026-04-15T06:00:00.000Z') / 1000),
      },
      rule: { title: '相亲相爱' },
      policy: h.auto.settings().policy,
    },
    new AbortController().signal,
  );
  const agent = h.agents.get(normalRun.session_id);
  const gate = h.hooks['tools/pre-execute'];

  const doneArgs: Record<string, unknown> = { planId: 'plan_bdj', note: '已练完八段锦' };
  const doneAllowed = await gate(
    { agent, callId: 'done-1', name: 'watcher_memo_record_done', arguments: doneArgs },
    async () => ({ kind: 'allow' }),
  );
  assert.equal(doneAllowed.kind, 'allow');
  assert.equal(doneArgs.roomKey, `wechat:${groupRoom}`);

  const updateArgs: Record<string, unknown> = { planId: 'plan_bdj', action: 'pause' };
  const updateAllowed = await gate(
    { agent, callId: 'upd-1', name: 'watcher_memo_plan_update', arguments: updateArgs },
    async () => ({ kind: 'allow' }),
  );
  assert.equal(updateAllowed.kind, 'allow');
  assert.equal(updateArgs.roomKey, `wechat:${groupRoom}`);

  const crossRoomDone = await gate(
    {
      agent,
      callId: 'done-foreign',
      name: 'watcher_memo_record_done',
      arguments: { planId: 'plan_other', roomKey: 'wechat:other@chatroom' },
    },
    async () => ({ kind: 'allow' }),
  );
  assert.equal(crossRoomDone.kind, 'deny');

  const crossRoomUpdate = await gate(
    {
      agent,
      callId: 'upd-foreign',
      name: 'watcher_memo_plan_update',
      arguments: { planId: 'plan_other', targetChatId: 'other@chatroom', action: 'cancel' },
    },
    async () => ({ kind: 'allow' }),
  );
  assert.equal(crossRoomUpdate.kind, 'deny');

  const subagentDone = await gate(
    {
      agent: {
        id: 'sub-session-bdj',
        session: {
          header: { parentSession: normalRun.session_id, delegationDepth: 1, origin: 'subagent' },
        },
      },
      callId: 'done-sub',
      name: 'watcher_memo_record_done',
      arguments: { planId: 'plan_bdj' },
    },
    async () => ({ kind: 'allow' }),
  );
  assert.equal(subagentDone.kind, 'deny');

  h.bridge.update(normalRun.id, { status: 'completed' });
  agent.busy = false;

  const memoRun = await h.bridge.start(
    {
      event: {
        kind: 'text',
        session: groupRoom,
        sender: '待惦记便签',
        senderId: 'wxid_bot',
        text: '八段锦\n每天 18:00 提醒',
        ts: Math.floor(Date.parse('2026-04-15T06:05:00.000Z') / 1000),
        memoTrigger: {
          memoId: 'memo_bdj_1',
          planId: 'plan_bdj',
          title: '八段锦',
          basis: '每天 18:00 提醒',
        },
      },
      rule: { title: '相亲相爱' },
      policy: h.auto.settings().policy,
    },
    new AbortController().signal,
  );
  assert.equal(memoRun.session_id, normalRun.session_id);

  for (const toolName of [
    'watcher_memo_add',
    'watcher_memo_cancel',
    'watcher_memo_record_done',
    'watcher_memo_plan_update',
    'watcher_memo_list',
  ]) {
    const decision = await gate(
      {
        agent,
        callId: `memo-turn-${toolName}`,
        name: toolName,
        arguments: { roomKey: `wechat:${groupRoom}` },
      },
      async () => ({ kind: 'allow' }),
    );
    assert.equal(decision.kind, 'deny', `memoTrigger turn must deny ${toolName}`);
  }
});

test('P0-05A: terminal memo job state and outbox row commit atomically and startup reconciliation backfills missing receipts', async (t) => {
  const h = createNativeMemoHarness(t, { omitOutcomeReporter: true });
  const queued = await h.auto.queueMemoNudge({
    memoId: 'memo_atomic_1',
    chatId: 'room_atomic@chatroom',
    planId: 'plan_atomic',
    occurrenceSeq: 4,
    planRevision: 2,
    idempotencyKey: 'plan:plan_atomic:occ:4:rev:2',
    title: '原子事务测试',
    basis: '核对回执与终态同事务',
  });
  await h.auto.processNative();
  h.completeRun(
    h.auto.job(queued.jobId!).event.dshRunId,
    JSON.stringify({ action: 'reply', text: '该喝水啦', reason: '到点提醒' }),
  );

  h.store.db.exec(`CREATE TRIGGER fail_outbox_once BEFORE INSERT ON memo_outcome_outbox BEGIN
    SELECT RAISE(ABORT, 'simulated_outbox_crash');
  END;`);
  await assert.rejects(() => h.auto.processNative(), /simulated_outbox_crash/);
  assert.notEqual(h.auto.job(queued.jobId!).status, 'sent');
  const outboxCountAfterAbort = (
    h.store.db.prepare('SELECT COUNT(*) AS n FROM memo_outcome_outbox WHERE job_id = ?').get(queued.jobId!) as {
      n: number;
    }
  ).n;
  assert.equal(outboxCountAfterAbort, 0);
  h.store.db.exec('DROP TRIGGER fail_outbox_once');

  const bootDir = mkdtempSync(join(tmpdir(), 'wxarc-reconcile-'));
  const bootStore = new Store(bootDir);
  t.after(() => {
    bootStore.close();
    rmSync(bootDir, { recursive: true, force: true });
  });
  const baseMs = Date.parse('2026-04-15T10:00:00.000Z');
  const firstBoot = new Automation({
    store: bootStore as any,
    listener: { status: () => ({ healthy: true }), wechatRoot: '/tmp/wxid_bot_root' },
    cua: {},
    wxarcHome: bootDir,
    now: () => baseMs,
  });
  await firstBoot.close();

  const insertOrphanJob = (params: {
    seq: number;
    sourceKey: string;
    memoId: string;
    status: string;
    detail: string;
    decision?: unknown;
    updatedAt: number;
  }): number => {
    const res = bootStore.db
      .prepare(
        `INSERT INTO automation_jobs(event_seq, source_key, revision, event, rule, status, decision, detail, created_at, updated_at)
         VALUES (?, ?, 1, ?, '{}', ?, ?, ?, ?, ?)`,
      )
      .run(
        params.seq,
        params.sourceKey,
        JSON.stringify({
          kind: 'text',
          session: 'room_reconcile@chatroom',
          memoTrigger: {
            memoId: params.memoId,
            planId: 'plan_rec',
            occurrenceSeq: 1,
            planRevision: 2,
            idempotencyKey: params.sourceKey.replace(/^memo:/, ''),
          },
        }),
        params.status,
        params.decision ? JSON.stringify(params.decision) : null,
        params.detail,
        params.updatedAt,
        params.updatedAt,
      );
    return Number(res.lastInsertRowid);
  };

  const sentJobId = insertOrphanJob({
    seq: -10,
    sourceKey: 'memo:plan:plan_rec:occ:1:rev:2',
    memoId: 'memo_orphan_sent',
    status: 'sent',
    detail: '已发送',
    decision: { action: 'reply', text: '补账提醒' },
    updatedAt: baseMs - 60_000,
  });
  insertOrphanJob({
    seq: -11,
    sourceKey: 'memo:memo_too_old',
    memoId: 'memo_too_old',
    status: 'sent',
    detail: '超过24小时',
    updatedAt: baseMs - 30 * 60 * 60_000,
  });
  insertOrphanJob({
    seq: -12,
    sourceKey: 'memo:memo_rekeyed:failed:9:12345',
    memoId: 'memo_rekeyed',
    status: 'failed',
    detail: '已重排的旧失败',
    updatedAt: baseMs - 30_000,
  });

  const backfilledOutcomes: MemoDeliveryOutcomeInput[] = [];
  const secondBoot = new Automation({
    store: bootStore as any,
    listener: { status: () => ({ healthy: true }), wechatRoot: '/tmp/wxid_bot_root' },
    cua: {},
    wxarcHome: bootDir,
    now: () => baseMs,
    memoDeliveryOutcomeReporter: async (input) => {
      backfilledOutcomes.push(input);
    },
  });
  t.after(async () => {
    await secondBoot.close();
  });

  const flushed = await secondBoot.flushMemoOutcomeOutbox();
  assert.equal(flushed, 1);
  assert.equal(backfilledOutcomes.length, 1);
  assert.equal(backfilledOutcomes[0].memoId, 'memo_orphan_sent');
  assert.equal(backfilledOutcomes[0].jobId, sentJobId);
  assert.equal(backfilledOutcomes[0].outcome, 'sent');
  assert.equal(backfilledOutcomes[0].sentText, '补账提醒');
  assert.equal(secondBoot.reconcileMissingMemoOutcomes(), 0);
});

test('P0-05B: queryMemoJobStatus works across Automation, WxarcBridge, and DualModeWechatTransport (Cordis & HTTP)', async (t) => {
  const h = createNativeMemoHarness(t);
  const queued = await h.auto.queueMemoNudge({
    memoId: 'memo_status_1',
    chatId: 'room_status@chatroom',
    planId: 'plan_status',
    occurrenceSeq: 3,
    planRevision: 1,
    idempotencyKey: 'plan:plan_status:occ:3:rev:1',
    title: '状态查询',
    basis: '核实已发送状态',
  });
  await h.auto.processNative();
  h.completeRun(
    h.auto.job(queued.jobId!).event.dshRunId,
    JSON.stringify({ action: 'reply', text: '提醒已送达', reason: '提醒' }),
  );
  await h.auto.processNative();

  const wxarcBridge = createWxarcBridge({
    automation: h.auto,
    listener: { status: () => ({ healthy: true }) },
    token: 'status-secret',
  });
  const cordisTransport = createWechatTransport({
    config: { mode: 'cordis' },
    localBridge: wxarcBridge,
  });

  const server = createServer((req, res) => {
    void wxarcBridge.handleHttpRequest(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const port = (server.address() as AddressInfo).port;
  const httpTransport = createWechatTransport({
    config: {
      mode: 'http',
      remoteBaseUrl: `http://127.0.0.1:${port}`,
      bridgeToken: 'status-secret',
    },
  });

  const byJobCordis = await cordisTransport.queryMemoJobStatus({ jobId: queued.jobId });
  assert.equal(byJobCordis?.found, true);
  assert.equal(byJobCordis?.status, 'sent');
  assert.equal(byJobCordis?.jobId, queued.jobId);
  assert.ok(typeof byJobCordis?.sentAt === 'string');

  const byIdemHttp = await httpTransport.queryMemoJobStatus({
    idempotencyKey: 'plan:plan_status:occ:3:rev:1',
  });
  assert.equal(byIdemHttp?.found, true);
  assert.equal(byIdemHttp?.status, 'sent');
  assert.equal(byIdemHttp?.jobId, queued.jobId);

  const byMemoIdHttp = await httpTransport.queryMemoJobStatus({ memoId: 'memo_status_1' });
  assert.equal(byMemoIdHttp?.found, true);
  assert.equal(byMemoIdHttp?.status, 'sent');

  const missingHttp = await httpTransport.queryMemoJobStatus({ memoId: 'memo_does_not_exist' });
  assert.deepEqual(missingHttp, { found: false });

  const getRes = await fetch(
    `http://127.0.0.1:${port}/wxarc/bridge/memo-status?sourceKey=${encodeURIComponent('memo:plan:plan_status:occ:3:rev:1')}`,
    { headers: { Authorization: 'Bearer status-secret' } },
  );
  assert.equal(getRes.status, 200);
  const getJson = (await getRes.json()) as { found: boolean; status?: string; jobId?: number };
  assert.equal(getJson.found, true);
  assert.equal(getJson.status, 'sent');
  assert.equal(getJson.jobId, queued.jobId);
});

test('P0-03A & P0-03C: eligibility_check_failed defers transiently and WxarcHostBridge enforces pre-click memoRef & owner checks fail-closed', async (t) => {
  const h = createNativeMemoHarness(t);
  let checkerMode: 'transient' | 'ok' = 'transient';
  h.auto.memoEligibilityChecker = (): MemoEligibilityResult =>
    checkerMode === 'transient'
      ? { eligible: false, reasonCode: 'eligibility_check_failed', detail: 'sqlite busy' }
      : { eligible: true };

  const queued = await h.auto.queueMemoNudge({
    memoId: 'memo_transient_db',
    chatId: 'room_transient@chatroom',
    title: '数据库忙',
    basis: '瞬态检查失败应暂缓',
  });
  await h.auto.processNative();
  assert.equal(h.auto.job(queued.jobId!).status, 'queued');
  assert.equal(h.committed.length, 0);
  assert.equal(h.outcomes.length, 0);

  checkerMode = 'ok';
  await h.auto.processNative();
  assert.equal(h.auto.job(queued.jobId!).status, 'agent_running');

  const hostDb = new DatabaseSync(':memory:');
  t.after(() => hostDb.close());
  let currentOwner = 'wxid_owner_a';
  let currentRev = 3;
  let hostMemoEligible: MemoEligibilityResult = { eligible: true };
  let deliveredCount = 0;

  const hostWithoutDeliver = createWxarcHostBridge({
    db: hostDb,
    ownId: 'wxid_bot',
    controllerId: () => currentOwner,
    ownerRevision: () => currentRev,
    memoEligibilityChecker: () => hostMemoEligible,
  });
  const unconfiguredRes = await hostWithoutDeliver.send({
    chatId: 'wxid_owner_a',
    text: '无 deliverParts 不能返回 sent',
    idempotencyKey: 'host-memo-no-deliver',
    memoRef: { memoId: 'm_host_1', ownerRevision: 3 },
    requireOwnerId: 'wxid_owner_a',
    ownerRevision: 3,
  });
  assert.equal(unconfiguredRes.status, 'failed');

  const hostNoChecker = createWxarcHostBridge({
    db: hostDb,
    ownId: 'wxid_bot',
    controllerId: () => currentOwner,
    ownerRevision: () => currentRev,
    deliverParts: () => {
      deliveredCount += 1;
    },
  });
  const noCheckerRes = await hostNoChecker.send({
    chatId: 'wxid_owner_a',
    text: '缺少检查器必须拒绝',
    idempotencyKey: 'host-memo-no-checker',
    memoRef: { memoId: 'm_host_2', ownerRevision: 3 },
  });
  assert.equal(noCheckerRes.status, 'failed');
  assert.match(noCheckerRes.detail ?? '', /eligibility_checker_unavailable/);
  assert.equal(deliveredCount, 0);

  let releasePrepare!: () => void;
  const hostWithGate = createWxarcHostBridge({
    db: hostDb,
    ownId: 'wxid_bot',
    controllerId: () => currentOwner,
    ownerRevision: () => currentRev,
    memoEligibilityChecker: () => hostMemoEligible,
    prepareSend: async () => {
      await new Promise<void>((resolve) => {
        releasePrepare = resolve;
      });
    },
    deliverParts: () => {
      deliveredCount += 1;
    },
  });

  const pendingSend = hostWithGate.send({
    chatId: 'wxid_owner_a',
    text: '点击前切换主人必须中止',
    idempotencyKey: 'host-memo-owner-switch',
    memoRef: { memoId: 'm_host_3', ownerRevision: 3 },
    requireOwnerId: 'wxid_owner_a',
    ownerRevision: 3,
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  currentOwner = 'wxid_owner_b';
  currentRev = 4;
  releasePrepare();
  const switchedRes = await pendingSend;
  assert.equal(switchedRes.status, 'skipped');
  assert.equal(switchedRes.detail, 'owner_changed');
  assert.equal(deliveredCount, 0);
});

test('P0-04A & P0-06B: monotonic ownerRevision and pre-click requireOwnerId abort queued proactive sends on owner change', async (t) => {
  const h = createNativeMemoHarness(t);
  const initialOwnerRev = h.auto.settings().ownerRevision;
  assert.equal(h.auto.status().ownerRevision, initialOwnerRev);

  h.auto.save(
    { ...h.auto.settings().policy, instructions: '修改非主人设置不递增 ownerRevision' },
    h.auto.settings().revision,
  );
  assert.equal(h.auto.settings().ownerRevision, initialOwnerRev);
  assert.equal(h.auto.status().ownerRevision, initialOwnerRev);

  let releaseFirst!: () => void;
  h.setPrepare(async (job) => {
    if (job.decision?.text === '占位任务') {
      const fn: any = async () => {
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
        h.committed.push('占位任务');
        return { confirmed: true };
      };
      fn.supportsBeforeClickCallback = true;
      return fn;
    }
    const fn: any = async (_signal?: AbortSignal, cb?: { onBeforeClick?: () => void }) => {
      cb?.onBeforeClick?.();
      h.committed.push(String(job.decision?.text ?? ''));
      return { confirmed: true };
    };
    fn.supportsBeforeClickCallback = true;
    return fn;
  });

  const blocker = h.auto.sendProactive({
    session: 'room_hold@chatroom',
    text: '占位任务',
    idempotencyKey: 'hold-queue-1',
    mode: 'send',
  });
  await new Promise((resolve) => setTimeout(resolve, 15));

  const queuedOwnerSend = h.auto.sendProactive({
    session: 'wxid_owner',
    text: '给旧主人的告警',
    idempotencyKey: 'owner-alert-1',
    mode: 'send',
    requireOwnerId: 'wxid_owner',
    ownerRevision: initialOwnerRev,
  });

  h.auto.save(
    { ...h.auto.settings().policy, controllerId: 'wxid_owner_new' },
    h.auto.settings().revision,
  );
  assert.equal(h.auto.settings().ownerRevision, initialOwnerRev + 1);
  assert.equal(h.auto.status().ownerRevision, initialOwnerRev + 1);

  h.auto.save(
    { ...h.auto.settings().policy, controllerId: 'wxid_owner' },
    h.auto.settings().revision,
  );
  assert.equal(h.auto.settings().ownerRevision, initialOwnerRev + 2);

  releaseFirst();
  await blocker;
  const ownerRes = await queuedOwnerSend;
  assert.equal(ownerRes.status, 'skipped');
  assert.equal(ownerRes.detail, 'owner_changed');
  assert.deepEqual(h.committed, ['占位任务']);
});

test('P0-06A: recoverOwnerProactiveDeliveries blocks unrecognized legacy custom keys and stale ownerRevision', async (t) => {
  const h = createNativeMemoHarness(t);
  const ownerId = 'wxid_owner';
  const currentOwnerRev = h.auto.settings().ownerRevision;
  const daytime4pmMs = Date.parse('2026-04-15T08:00:00.000Z');
  const daytime5pmMs = Date.parse('2026-04-15T09:00:00.000Z');

  h.auto.memoEligibilityChecker = (): MemoEligibilityResult => ({ eligible: true });

  const insertRow = (
    id: string,
    key: string,
    text: string,
    memoRefJson: string | null,
    createdAt: number,
  ): void => {
    h.store.db
      .prepare(
        `INSERT INTO proactive_deliveries (
           id, idempotency_key, session, parts_json, mode, status, detail, reason,
           clicked_at, created_at, updated_at, memo_ref_json
         ) VALUES (?, ?, ?, ?, 'send', 'failed', ?, 'owner_session_reply', NULL, ?, ?, ?)`,
      )
      .run(
        id,
        key,
        ownerId,
        JSON.stringify([text]),
        'Pre-send prepare failed: 找不到微信聊天入口',
        createdAt,
        createdAt,
        memoRefJson,
      );
  };

  insertRow('p_legacy_custom', 'hospital-reminder', '未识别旧自定义键提醒', null, daytime4pmMs);
  insertRow(
    'p_stale_owner_rev',
    'custom-memo-stale-rev',
    '旧主人版本便签',
    JSON.stringify({ memoId: 'm_stale_rev', ownerRevision: currentOwnerRev - 1 }),
    daytime4pmMs + 1000,
  );
  insertRow(
    'p_valid_struct',
    'custom-memo-valid-rev',
    '有效结构化便签',
    JSON.stringify({ memoId: 'm_valid_rev', ownerRevision: currentOwnerRev }),
    daytime4pmMs + 2000,
  );
  insertRow(
    'p_valid_ordinary',
    'router-owner-reply:202',
    '已验证普通回复',
    null,
    daytime4pmMs + 3000,
  );

  h.setClock(daytime5pmMs);
  const recovered = await h.auto.recoverOwnerProactiveDeliveries();
  assert.equal(recovered, 2);
  assert.deepEqual(h.committed, ['有效结构化便签', '已验证普通回复']);

  const readRow = (id: string) => ({
    ...(h.store.db
      .prepare('SELECT status, detail FROM proactive_deliveries WHERE id = ?')
      .get(id) as { status: string; detail: string }),
  });
  assert.deepEqual(readRow('p_legacy_custom'), {
    status: 'failed',
    detail: 'unverified_legacy_recovery_key',
  });
  assert.deepEqual(readRow('p_stale_owner_rev'), {
    status: 'failed',
    detail: 'owner_changed',
  });
  assert.equal(readRow('p_valid_struct').status, 'sent');
  assert.equal(readRow('p_valid_ordinary').status, 'sent');
  assert.equal(h.outcomes.length, 1);
  assert.equal(h.outcomes[0].memoId, 'm_valid_rev');
  assert.equal(h.outcomes[0].outcome, 'sent');
});

test('R-01: memo_outcome_outbox isolates failing/timed-out items per memo_id with backoff and enforces single-flight flush mutex', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'wxarc-outbox-r01-'));
  const store = new Store(dir);
  let clock = Date.parse('2026-04-15T10:00:00.000Z');
  const delivered: string[] = [];
  let activeCalls = 0;
  let maxConcurrentCalls = 0;
  let badShouldFail = true;

  const auto = new Automation({
    store: store as any,
    listener: { status: () => ({ healthy: true }), wechatRoot: '/tmp/wxid_bot_root' },
    cua: {},
    wxarcHome: dir,
    now: () => clock,
    outboxItemTimeoutMs: 40,
    memoDeliveryOutcomeReporter: async (input) => {
      if (input.memoId === 'memo_slow') {
        await new Promise((resolve) => setTimeout(resolve, 120));
        return;
      }
      activeCalls += 1;
      maxConcurrentCalls = Math.max(maxConcurrentCalls, activeCalls);
      try {
        if (input.memoId === 'memo_bad' && badShouldFail) {
          throw new Error('corrupt_plan_row');
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
        delivered.push(`${input.memoId}:${input.outcome}`);
      } finally {
        activeCalls -= 1;
      }
    },
  });
  t.after(async () => {
    await auto.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const insertOutbox = (memoId: string, outcome: string): void => {
    store.db
      .prepare(
        `INSERT INTO memo_outcome_outbox (job_id, memo_id, payload_json, attempts, last_error, created_at, acked_at, next_retry_at)
         VALUES (NULL, ?, ?, 0, NULL, ?, NULL, NULL)`,
      )
      .run(
        memoId,
        JSON.stringify({ memoId, outcome, roomKey: `wechat:${memoId}@chatroom` }),
        clock,
      );
  };

  insertOutbox('memo_bad', 'queued');
  insertOutbox('memo_bad', 'sent');
  insertOutbox('memo_slow', 'sent');
  insertOutbox('memo_good_room', 'sent');

  const [r1, r2, r3] = await Promise.all([
    auto.flushMemoOutcomeOutbox(),
    auto.flushMemoOutcomeOutbox(),
    auto.flushMemoOutcomeOutbox(),
  ]);
  assert.equal(maxConcurrentCalls, 1);
  assert.equal(r1, 1);
  assert.equal(r2, 1);
  assert.equal(r3, 1);
  assert.deepEqual(delivered, ['memo_good_room:sent']);

  const badRows = store.db
    .prepare('SELECT attempts, last_error, acked_at, next_retry_at FROM memo_outcome_outbox WHERE memo_id = ? ORDER BY id ASC')
    .all('memo_bad') as Array<{
    attempts: number;
    last_error: string | null;
    acked_at: number | null;
    next_retry_at: number | null;
  }>;
  assert.equal(badRows.length, 2);
  assert.equal(badRows[0].attempts, 1);
  assert.equal(badRows[0].next_retry_at, clock + 5_000);
  assert.equal(badRows[1].attempts, 0);
  assert.equal(badRows[1].acked_at, null);

  const slowRow = store.db
    .prepare('SELECT attempts, last_error, next_retry_at FROM memo_outcome_outbox WHERE memo_id = ?')
    .get('memo_slow') as { attempts: number; last_error: string | null; next_retry_at: number | null };
  assert.equal(slowRow.attempts, 1);
  assert.match(slowRow.last_error ?? '', /timed out/);
  assert.equal(slowRow.next_retry_at, clock + 5_000);

  badShouldFail = false;
  assert.equal(await auto.flushMemoOutcomeOutbox(), 0);
  clock += 5_000;
  const recoveredCount = await auto.flushMemoOutcomeOutbox();
  assert.equal(recoveredCount, 2);
  assert.deepEqual(delivered, ['memo_good_room:sent', 'memo_bad:queued', 'memo_bad:sent']);
});

test('R-02B: queueMemoNudge re-keys pre-click transient cancelled memo jobs (chat_paused/quiet_hours) while blocking permanent cancellations and clicked rows', async (t) => {
  const h = createNativeMemoHarness(t);
  const room = 'room_r02b@chatroom';
  const scope = JSON.stringify(['wxid_bot', 'p1', room]);
  h.store.db.exec('CREATE TABLE IF NOT EXISTS wxarc_chat_state (scope TEXT PRIMARY KEY, paused INTEGER NOT NULL DEFAULT 0)');
  h.store.db.prepare('INSERT OR REPLACE INTO wxarc_chat_state(scope, paused) VALUES (?, 1)').run(scope);

  const pausedFirst = await h.auto.queueMemoNudge({
    memoId: 'memo_r02b_pause',
    chatId: room,
    idempotencyKey: 'plan:p_r02b:occ:1:rev:1',
    title: '暂停重试测试',
    basis: '群暂停后恢复应允许重排',
  });
  assert.equal(pausedFirst.status, 'queued');
  await h.auto.processNative();
  assert.equal(h.auto.job(pausedFirst.jobId!).status, 'cancelled');

  h.store.db.prepare('UPDATE wxarc_chat_state SET paused = 0 WHERE scope = ?').run(scope);
  const pausedRetry = await h.auto.queueMemoNudge({
    memoId: 'memo_r02b_pause',
    chatId: room,
    idempotencyKey: 'plan:p_r02b:occ:1:rev:1',
    title: '暂停重试测试',
    basis: '群暂停后恢复应允许重排',
  });
  assert.equal(pausedRetry.status, 'queued');
  assert.notEqual(pausedRetry.jobId, pausedFirst.jobId);
  h.auto.state(pausedRetry.jobId!, 'sent', 'ok');

  h.setClock(Date.parse('2026-04-15T15:30:00.000Z'));
  const quietFirst = await h.auto.queueMemoNudge({
    memoId: 'memo_r02b_quiet',
    chatId: room,
    idempotencyKey: 'plan:p_r02b:occ:2:rev:1',
    title: '静默重试测试',
    basis: '静默时段后应允许重排',
  });
  await h.auto.processNative();
  assert.equal(h.auto.job(quietFirst.jobId!).status, 'cancelled');

  h.setClock(Date.parse('2026-04-16T01:00:00.000Z'));
  const quietRetry = await h.auto.queueMemoNudge({
    memoId: 'memo_r02b_quiet',
    chatId: room,
    idempotencyKey: 'plan:p_r02b:occ:2:rev:1',
    title: '静默重试测试',
    basis: '静默时段后应允许重排',
  });
  assert.equal(quietRetry.status, 'queued');
  assert.notEqual(quietRetry.jobId, quietFirst.jobId);
  h.auto.state(quietRetry.jobId!, 'sent', 'ok');

  h.auto.memoEligibilityChecker = () => ({
    eligible: false,
    reasonCode: 'memo_cancelled',
    detail: '用户已手动取消便签',
  });
  const permFirst = await h.auto.queueMemoNudge({
    memoId: 'memo_r02b_perm',
    chatId: room,
    idempotencyKey: 'plan:p_r02b:occ:3:rev:1',
    title: '永久取消测试',
    basis: '永久取消绝不重排',
  });
  await h.auto.processNative();
  assert.equal(h.auto.job(permFirst.jobId!).status, 'cancelled');

  h.auto.memoEligibilityChecker = () => ({ eligible: true });
  const permRetry = await h.auto.queueMemoNudge({
    memoId: 'memo_r02b_perm',
    chatId: room,
    idempotencyKey: 'plan:p_r02b:occ:3:rev:1',
    title: '永久取消测试',
    basis: '永久取消绝不重排',
  });
  assert.equal(permRetry.status, 'skipped');
  assert.equal(permRetry.jobId, permFirst.jobId);

  const clickedCancel = await h.auto.queueMemoNudge({
    memoId: 'memo_r02b_clicked',
    chatId: room,
    idempotencyKey: 'plan:p_r02b:occ:4:rev:1',
    title: '已点击取消测试',
    basis: '已点击过绝不重排',
  });
  h.store.db
    .prepare(
      "INSERT INTO automation_deliveries(job_id, part_index, text, status, detail, updated_at, clicked_at) VALUES (?, 0, 'hi', 'sent', 'ok', ?, ?)",
    )
    .run(clickedCancel.jobId!, Date.now(), Date.now());
  h.store.db
    .prepare("UPDATE automation_jobs SET status = 'cancelled', detail = '会话已暂停，取消发送便签提醒' WHERE id = ?")
    .run(clickedCancel.jobId!);
  const clickedRetry = await h.auto.queueMemoNudge({
    memoId: 'memo_r02b_clicked',
    chatId: room,
    idempotencyKey: 'plan:p_r02b:occ:4:rev:1',
    title: '已点击取消测试',
    basis: '已点击过绝不重排',
  });
  assert.equal(clickedRetry.status, 'uncertain');
  assert.equal(clickedRetry.detail, 'already_uncertain');
});

test('Pass-3 P0-A: queryMemoJobStatus returns exact remote identity fields across Automation, WxarcHostBridge, and DualModeWechatTransport', async (t) => {
  const h = createNativeMemoHarness(t);
  const queued = await h.auto.queueMemoNudge({
    memoId: 'memo_p0a_group',
    chatId: 'room_p0a@chatroom',
    planId: 'plan_p0a',
    occurrenceSeq: 7,
    planRevision: 4,
    idempotencyKey: 'plan:plan_p0a:occ:7:rev:4',
    title: '身份对账测试',
    basis: '校验远端任务完整身份',
  });
  await h.auto.processNative();
  h.completeRun(
    h.auto.job(queued.jobId!).event.dshRunId,
    JSON.stringify({ action: 'reply', text: '提醒已送达', reason: '提醒' }),
  );
  await h.auto.processNative();

  const ownerRev = h.auto.settings().ownerRevision;
  const ownerSend = await h.auto.sendProactive({
    session: 'wxid_owner',
    text: '主人直发便签',
    idempotencyKey: 'plan:plan_owner_p0a:occ:2:rev:5',
    mode: 'send',
    reason: 'owner_session_reply',
    requireOwnerId: 'wxid_owner',
    ownerRevision: ownerRev,
    memoRef: {
      memoId: 'memo_p0a_owner',
      planId: 'plan_owner_p0a',
      occurrenceSeq: 2,
      planRevision: 5,
      ownerRevision: ownerRev,
    },
  });
  assert.equal(ownerSend.status, 'sent');

  const wxarcBridge = createWxarcBridge({
    automation: h.auto,
    listener: { status: () => ({ healthy: true }) },
    token: 'p0a-secret',
  });
  const cordisTransport = createWechatTransport({
    config: { mode: 'cordis' },
    localBridge: wxarcBridge,
  });

  const server = createServer((req, res) => {
    void wxarcBridge.handleHttpRequest(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const port = (server.address() as AddressInfo).port;
  const httpTransport = createWechatTransport({
    config: {
      mode: 'http',
      remoteBaseUrl: `http://127.0.0.1:${port}`,
      bridgeToken: 'p0a-secret',
    },
  });

  for (const res of [
    h.auto.queryMemoJobStatus({ jobId: queued.jobId }),
    await cordisTransport.queryMemoJobStatus({ jobId: queued.jobId }),
    await httpTransport.queryMemoJobStatus({ jobId: queued.jobId }),
  ]) {
    assert.equal(res?.found, true);
    assert.equal(res?.status, 'sent');
    assert.equal(res?.jobId, queued.jobId);
    assert.equal(res?.memoId, 'memo_p0a_group');
    assert.equal(res?.planId, 'plan_p0a');
    assert.equal(res?.occurrenceSeq, 7);
    assert.equal(res?.planRevision, 4);
    assert.equal(res?.deliveryKey, 'plan:plan_p0a:occ:7:rev:4');
    assert.equal(res?.roomKey, 'wechat:room_p0a@chatroom');
  }

  for (const res of [
    h.auto.queryMemoJobStatus({ idempotencyKey: 'plan:plan_owner_p0a:occ:2:rev:5' }),
    await httpTransport.queryMemoJobStatus({ memoId: 'memo_p0a_owner' }),
  ]) {
    assert.equal(res?.found, true);
    assert.equal(res?.status, 'sent');
    assert.equal(res?.memoId, 'memo_p0a_owner');
    assert.equal(res?.planId, 'plan_owner_p0a');
    assert.equal(res?.occurrenceSeq, 2);
    assert.equal(res?.planRevision, 5);
    assert.equal(res?.deliveryKey, 'plan:plan_owner_p0a:occ:2:rev:5');
    assert.equal(res?.roomKey, 'wechat:wxid_owner');
  }

  const hostDb = new DatabaseSync(':memory:');
  t.after(() => hostDb.close());
  const hostNow = Date.parse('2026-04-15T07:00:00.000Z');
  const hostBridge = createWxarcHostBridge({
    db: hostDb,
    ownId: 'wxid_bot',
    controllerId: 'wxid_owner',
    ownerRevision: 11,
    now: () => hostNow,
    memoEligibilityChecker: () => ({ eligible: true }),
    deliverParts: async (ctx) => {
      for (let i = 0; i < ctx.parts.length; i += 1) {
        await ctx.onBeforeClick(i);
      }
      return { confirmed: true, sentParts: ctx.parts.length };
    },
  });
  const hostSend = await hostBridge.send({
    chatId: 'wxid_owner',
    text: '独立宿主主人便签',
    idempotencyKey: 'plan:plan_host_p0a:occ:9:rev:3',
    requireOwnerId: 'wxid_owner',
    ownerRevision: 11,
    memoRef: {
      memoId: 'memo_host_p0a',
      planId: 'plan_host_p0a',
      occurrenceSeq: 9,
      planRevision: 3,
      ownerRevision: 11,
    },
  });
  assert.equal(hostSend.status, 'sent');
  const hostStatus = hostBridge.queryMemoJobStatus({ memoId: 'memo_host_p0a' });
  assert.equal(hostStatus.found, true);
  assert.equal(hostStatus.status, 'sent');
  assert.equal(hostStatus.memoId, 'memo_host_p0a');
  assert.equal(hostStatus.planId, 'plan_host_p0a');
  assert.equal(hostStatus.occurrenceSeq, 9);
  assert.equal(hostStatus.planRevision, 3);
  assert.equal(hostStatus.deliveryKey, 'plan:plan_host_p0a:occ:9:rev:3');
  assert.equal(hostStatus.roomKey, 'wechat:wxid_owner');

  h.store.db
    .prepare('UPDATE proactive_deliveries SET updated_at=0 WHERE idempotency_key=?')
    .run('plan:plan_owner_p0a:occ:2:rev:5');
  assert.equal(h.auto.queryMemoJobStatus({ memoId: 'memo_p0a_owner' }).sentAt, '1970-01-01T00:00:00.000Z');
  hostDb
    .prepare('UPDATE proactive_deliveries SET updated_at=0 WHERE idempotency_key=?')
    .run('plan:plan_host_p0a:occ:9:rev:3');
  assert.equal(hostBridge.queryMemoJobStatus({ memoId: 'memo_host_p0a' }).sentAt, new Date(hostNow).toISOString());
});

test('Pass-3 P0-B: normal sendProactive with memoRef atomically writes sent status and memo_outcome_outbox and flushes asynchronously', async (t) => {
  const h = createNativeMemoHarness(t);
  const ownerRev = h.auto.settings().ownerRevision;

  const sentRes = await h.auto.sendProactive({
    session: 'wxid_owner',
    text: '正常主人便签发送',
    idempotencyKey: 'plan:plan_p0b:occ:3:rev:2',
    mode: 'send',
    reason: 'owner_session_reply',
    requireOwnerId: 'wxid_owner',
    ownerRevision: ownerRev,
    memoRef: {
      memoId: 'memo_p0b_normal',
      planId: 'plan_p0b',
      occurrenceSeq: 3,
      planRevision: 2,
      ownerRevision: ownerRev,
    },
  });
  assert.equal(sentRes.status, 'sent');

  const outboxRow = h.store.db
    .prepare('SELECT memo_id, payload_json FROM memo_outcome_outbox WHERE memo_id = ?')
    .get('memo_p0b_normal') as { memo_id: string; payload_json: string } | undefined;
  assert.ok(outboxRow, 'normal owner memo send must persist memo_outcome_outbox row');
  const parsedOutbox = JSON.parse(outboxRow.payload_json) as MemoDeliveryOutcomeInput;
  assert.equal(parsedOutbox.outcome, 'sent');
  assert.equal(parsedOutbox.planId, 'plan_p0b');
  assert.equal(parsedOutbox.occurrenceSeq, 3);
  assert.equal(parsedOutbox.planRevision, 2);
  assert.equal(parsedOutbox.deliveryKey, 'plan:plan_p0b:occ:3:rev:2');
  assert.equal(parsedOutbox.roomKey, 'wechat:wxid_owner');

  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(h.outcomes.length, 1);
  assert.equal(h.outcomes[0].memoId, 'memo_p0b_normal');
  assert.equal(h.outcomes[0].outcome, 'sent');

  h.store.db.exec(`CREATE TRIGGER fail_owner_outbox_once BEFORE INSERT ON memo_outcome_outbox BEGIN
    SELECT RAISE(ABORT, 'simulated_owner_outbox_abort');
  END;`);
  await assert.rejects(
    () =>
      h.auto.sendProactive({
        session: 'wxid_owner',
        text: '事务回滚测试',
        idempotencyKey: 'plan:plan_p0b:occ:4:rev:2',
        mode: 'send',
        reason: 'owner_session_reply',
        requireOwnerId: 'wxid_owner',
        ownerRevision: ownerRev,
        memoRef: {
          memoId: 'memo_p0b_rollback',
          planId: 'plan_p0b',
          occurrenceSeq: 4,
          planRevision: 2,
          ownerRevision: ownerRev,
        },
      }),
    /simulated_owner_outbox_abort/,
  );
  h.store.db.exec('DROP TRIGGER fail_owner_outbox_once');

  const rolledBackRow = h.store.db
    .prepare('SELECT status FROM proactive_deliveries WHERE idempotency_key = ?')
    .get('plan:plan_p0b:occ:4:rev:2') as { status: string } | undefined;
  assert.notEqual(rolledBackRow?.status, 'sent');
  const rollbackOutboxCount = (
    h.store.db
      .prepare('SELECT COUNT(*) AS n FROM memo_outcome_outbox WHERE memo_id = ?')
      .get('memo_p0b_rollback') as { n: number }
  ).n;
  assert.equal(rollbackOutboxCount, 0);
});

test('Pass-3 P0-C: send-sink forwards owner pinning and admin direct reply + plain-text fallback abort on owner change', async (t) => {
  const capturedSends: WechatSendInput[] = [];
  const fakeTransport: WechatTransport = {
    async send(input) {
      capturedSends.push(input);
      return { status: 'sent', deliveryId: 'del_sink_1', detail: 'ok' };
    },
    async recentMessages() {
      return [];
    },
    async getAtmosphere() {
      return {
        chatId: 'wxid_owner',
        healthy: true,
        paused: false,
        messageCount: 0,
        lastMessageAt: null,
        secondsSinceLastMessage: null,
        ownSpokeSince: false,
        quiet: true,
        recentMessages: [],
      };
    },
    async status() {
      return {
        ok: true,
        mode: 'cordis',
        healthy: true,
        ownId: 'wxid_bot',
        controllerId: 'wxid_owner',
        ownerRevision: 9,
      };
    },
  };
  const sink = createWechatSendSink({
    transport: fakeTransport,
    config: { ownId: 'wxid_bot' },
  });
  const sinkRes = await sink.invoke({
    action: 'send',
    target: { chatId: 'wxid_owner' },
    payload: {
      text: '跨渠道主人提醒',
      reason: 'memo_cross_channel',
      requireOwnerId: 'wxid_owner',
      ownerRevision: 9,
      memoRef: {
        memoId: 'memo_cross_1',
        planId: 'plan_cross',
        occurrenceSeq: 1,
        planRevision: 2,
        ownerRevision: 9,
      },
    },
    idempotencyKey: 'cross-owner-pin-1',
    approved: true,
  });
  assert.equal(sinkRes.status, 'executed');
  assert.equal(capturedSends.length, 1);
  assert.equal(capturedSends[0].requireOwnerId, 'wxid_owner');
  assert.equal(capturedSends[0].ownerRevision, 9);
  assert.equal(capturedSends[0].memoRef?.memoId, 'memo_cross_1');

  const adminDir = mkdtempSync(join(tmpdir(), 'wxarc-p0c-admin-'));
  const adminStore = new Store(adminDir);
  const adminCommitted: string[] = [];
  let releaseBlocker!: () => void;
  let primaryPrepareAttempted = false;
  let adminClock = Date.parse('2026-04-15T06:00:00.000Z');
  const adminAuto = new Automation({
    store: adminStore as any,
    listener: { status: () => ({ healthy: true }), wechatRoot: '/tmp/wxid_bot_root' },
    cua: {
      prepare: async (job: Record<string, any>) => {
        if (job.decision?.text === '队列占位') {
          const fn: any = async (sig?: AbortSignal) => {
            await new Promise<void>((resolve) => {
              releaseBlocker = resolve;
              sig?.addEventListener('abort', () => resolve(), { once: true });
            });
            adminCommitted.push('队列占位');
            return { confirmed: true };
          };
          fn.supportsBeforeClickCallback = true;
          return fn;
        }
        if (job.decision?.text === '纯文字降级敏感摘要' && !primaryPrepareAttempted) {
          primaryPrepareAttempted = true;
          adminAuto.save(
            { ...adminAuto.settings().policy, controllerId: 'wxid_owner_after_img_fail' },
            adminAuto.settings().revision,
          );
          throw new Error('primary_image_reply_prepare_fatal');
        }
        const fn: any = async (_signal?: AbortSignal, cb?: { onBeforeClick?: () => void }) => {
          cb?.onBeforeClick?.();
          adminCommitted.push(String(job.decision?.text ?? ''));
          return { confirmed: true };
        };
        fn.supportsBeforeClickCallback = true;
        return fn;
      },
    },
    prepareOutgoingImage: async () => {
      throw new Error('unexpected_image_send');
    },
    resolveSource: (_home: string, ev: Record<string, any>) => ({
      ...ev,
      sourceKey: `key-${ev.id}`,
      senderId: ev.senderId ?? ev.sender,
      account: '/tmp/wxid_bot_root/db_storage',
    }),
    resolveTarget: async (ev: Record<string, any>) => ({
      kind: 'text',
      sourceId: ev.session,
      title: ev.session,
      search: ev.session,
      wechatId: ev.session,
      uniqueTitle: true,
    }),
    wxarcHome: adminDir,
    now: () => adminClock,
    proactiveRetryDelaysMs: [0],
  });
  adminAuto.save(
    {
      ...adminAuto.settings().policy,
      enabled: true,
      allChats: true,
      mode: 'send',
      provider: 'test',
      model: 'test',
      ownId: 'wxid_bot',
      controllerId: 'wxid_owner',
    },
    adminAuto.settings().revision,
  );
  t.after(async () => {
    await adminAuto.close();
    adminStore.close();
    rmSync(adminDir, { recursive: true, force: true });
  });

  const blocker = adminAuto.sendProactive({
    session: 'room_block@chatroom',
    text: '队列占位',
    idempotencyKey: 'admin-pin-blocker',
    mode: 'send',
  });
  await new Promise((resolve) => setTimeout(resolve, 15));

  adminAuto.setAdminWechatHandler(async () => ({
    handled: true,
    replyText: '敏感管理摘要',
  }));
  const tsSec = Math.floor(adminClock / 1000);
  adminStore.db
    .prepare('INSERT INTO events(kind, event_id, payload, received_at) VALUES (?, ?, ?, ?)')
    .run(
      'text',
      'evt_admin_1',
      JSON.stringify({
        id: 101,
        kind: 'text',
        session: 'wxid_owner',
        sender: 'wxid_owner',
        senderId: 'wxid_owner',
        text: '/status',
        ts: tsSec,
        local_type: 1,
      }),
      adminClock,
    );
  const seq1 = (
    adminStore.db.prepare('SELECT seq FROM events WHERE event_id = ?').get('evt_admin_1') as {
      seq: number;
    }
  ).seq;
  await adminAuto.collect();

  adminAuto.save(
    { ...adminAuto.settings().policy, controllerId: 'wxid_owner_new' },
    adminAuto.settings().revision,
  );
  adminAuto.save(
    { ...adminAuto.settings().policy, controllerId: 'wxid_owner' },
    adminAuto.settings().revision,
  );
  releaseBlocker();
  await blocker;
  await new Promise((resolve) => setTimeout(resolve, 30));

  const primaryRow = adminStore.db
    .prepare('SELECT status, detail FROM proactive_deliveries WHERE idempotency_key = ?')
    .get(`admin-wechat-reply:${seq1}`) as { status: string; detail: string } | undefined;
  assert.equal(primaryRow?.status, 'skipped');
  assert.equal(primaryRow?.detail, 'owner_changed');
  assert.ok(!adminCommitted.includes('敏感管理摘要'));

  const pngPath = join(adminDir, 'ok.png');
  writeFileSync(
    pngPath,
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64',
    ),
  );
  adminAuto.setAdminWechatHandler(async () => ({
    handled: true,
    replyText: '纯文字降级敏感摘要',
    imagePath: pngPath,
  }));
  adminStore.db
    .prepare('INSERT INTO events(kind, event_id, payload, received_at) VALUES (?, ?, ?, ?)')
    .run(
      'text',
      'evt_admin_2',
      JSON.stringify({
        id: 102,
        kind: 'text',
        session: 'wxid_owner',
        sender: 'wxid_owner',
        senderId: 'wxid_owner',
        text: '/report',
        ts: tsSec + 1,
        local_type: 1,
      }),
      adminClock + 1000,
    );
  const seq2 = (
    adminStore.db.prepare('SELECT seq FROM events WHERE event_id = ?').get('evt_admin_2') as {
      seq: number;
    }
  ).seq;
  await adminAuto.collect();
  await new Promise((resolve) => setTimeout(resolve, 40));

  assert.equal(primaryPrepareAttempted, true);
  const fallbackRow = adminStore.db
    .prepare('SELECT status, detail FROM proactive_deliveries WHERE idempotency_key = ?')
    .get(`admin-wechat-reply:${seq2}:text-fallback`) as
    | { status: string; detail: string }
    | undefined;
  assert.equal(fallbackRow?.status, 'skipped');
  assert.equal(fallbackRow?.detail, 'owner_changed');
  assert.ok(!adminCommitted.includes('纯文字降级敏感摘要'));
});

test('Pass-3 P0-E: WxarcHostBridge enforces per-part onBeforeClick and explicit confirmation on protected sends', async (t) => {
  const hostDb = new DatabaseSync(':memory:');
  t.after(() => hostDb.close());
  let currentOwner = 'wxid_owner_a';
  let currentRev = 5;
  let eligibleState: MemoEligibilityResult = { eligible: true };

  let clickedBeforePart0: number | null | undefined;
  let clickedAfterPart0: number | null | undefined;
  const hostGood = createWxarcHostBridge({
    db: hostDb,
    ownId: 'wxid_bot',
    controllerId: () => currentOwner,
    ownerRevision: () => currentRev,
    memoEligibilityChecker: () => eligibleState,
    deliverParts: async (ctx) => {
      for (let i = 0; i < ctx.parts.length; i += 1) {
        if (i === 0) {
          const rowBefore = hostDb
            .prepare('SELECT clicked_at FROM proactive_deliveries WHERE id = ?')
            .get(ctx.deliveryId) as { clicked_at: number | null };
          clickedBeforePart0 = rowBefore.clicked_at;
        }
        await ctx.onBeforeClick(i);
        if (i === 0) {
          const rowAfter = hostDb
            .prepare('SELECT clicked_at FROM proactive_deliveries WHERE id = ?')
            .get(ctx.deliveryId) as { clicked_at: number | null };
          clickedAfterPart0 = rowAfter.clicked_at;
        }
      }
      return { confirmed: true, sentParts: ctx.parts.length };
    },
  });

  const okRes = await hostGood.send({
    chatId: 'wxid_owner_a',
    text: ['第一段', '第二段'],
    idempotencyKey: 'host-p0e-ok',
    requireOwnerId: 'wxid_owner_a',
    ownerRevision: 5,
    memoRef: { memoId: 'm_p0e_ok', ownerRevision: 5 },
  });
  assert.equal(okRes.status, 'sent');
  assert.equal(clickedBeforePart0, null);
  assert.ok(typeof clickedAfterPart0 === 'number' && clickedAfterPart0 > 0);

  const clickedWhenCancelled: number[] = [];
  const hostCancelMid = createWxarcHostBridge({
    db: hostDb,
    ownId: 'wxid_bot',
    controllerId: () => currentOwner,
    ownerRevision: () => currentRev,
    memoEligibilityChecker: () => eligibleState,
    deliverParts: async (ctx) => {
      for (let i = 0; i < ctx.parts.length; i += 1) {
        await ctx.onBeforeClick(i);
        clickedWhenCancelled.push(i);
        if (i === 0) {
          eligibleState = { eligible: false, reasonCode: 'memo_cancelled', detail: '已取消' };
        }
      }
      return { confirmed: true, sentParts: ctx.parts.length };
    },
  });
  const partialRes = await hostCancelMid.send({
    chatId: 'wxid_owner_a',
    text: ['第一段已发', '第二段应中止'],
    idempotencyKey: 'host-p0e-cancel-part1',
    requireOwnerId: 'wxid_owner_a',
    ownerRevision: 5,
    memoRef: { memoId: 'm_p0e_partial', ownerRevision: 5 },
  });
  assert.equal(partialRes.status, 'uncertain');
  assert.match(partialRes.detail ?? '', /Partial delivery aborted before part 2\/2 \(memo_cancelled\)/);
  assert.deepEqual(clickedWhenCancelled, [0]);
  const partialRow = hostDb
    .prepare('SELECT status, clicked_at FROM proactive_deliveries WHERE idempotency_key = ?')
    .get('host-p0e-cancel-part1') as { status: string; clicked_at: number | null };
  assert.equal(partialRow.status, 'uncertain');
  assert.ok(typeof partialRow.clicked_at === 'number');

  eligibleState = { eligible: true };
  const hostNoPreClick = createWxarcHostBridge({
    db: hostDb,
    ownId: 'wxid_bot',
    controllerId: () => currentOwner,
    ownerRevision: () => currentRev,
    memoEligibilityChecker: () => eligibleState,
    deliverParts: () => {},
  });
  const noPreClickRes = await hostNoPreClick.send({
    chatId: 'wxid_owner_a',
    text: '未调用 onBeforeClick 不能返回 sent',
    idempotencyKey: 'host-p0e-no-preclick',
    requireOwnerId: 'wxid_owner_a',
    ownerRevision: 5,
    memoRef: { memoId: 'm_p0e_nopre', ownerRevision: 5 },
  });
  assert.equal(noPreClickRes.status, 'failed');
  const noPreClickRow = hostDb
    .prepare('SELECT status, clicked_at FROM proactive_deliveries WHERE idempotency_key = ?')
    .get('host-p0e-no-preclick') as { status: string; clicked_at: number | null };
  assert.equal(noPreClickRow.status, 'failed');
  assert.equal(noPreClickRow.clicked_at, null);

  const hostUnconfirmed = createWxarcHostBridge({
    db: hostDb,
    ownId: 'wxid_bot',
    controllerId: () => currentOwner,
    ownerRevision: () => currentRev,
    memoEligibilityChecker: () => eligibleState,
    deliverParts: async (ctx) => {
      await ctx.onBeforeClick(0);
      return { confirmed: false };
    },
  });
  const unconfirmedRes = await hostUnconfirmed.send({
    chatId: 'wxid_owner_a',
    text: '点击后未确认',
    idempotencyKey: 'host-p0e-unconfirmed',
    requireOwnerId: 'wxid_owner_a',
    ownerRevision: 5,
    memoRef: { memoId: 'm_p0e_unconf', ownerRevision: 5 },
  });
  assert.equal(unconfirmedRes.status, 'uncertain');
  const unconfirmedRow = hostDb
    .prepare('SELECT status, clicked_at FROM proactive_deliveries WHERE idempotency_key = ?')
    .get('host-p0e-unconfirmed') as { status: string; clicked_at: number | null };
  assert.equal(unconfirmedRow.status, 'uncertain');
  assert.ok(typeof unconfirmedRow.clicked_at === 'number');

  const legacyUnprotected = await hostNoPreClick.send({
    chatId: 'room_legacy@chatroom',
    text: '普通非受保护兼容发送',
    idempotencyKey: 'host-p0e-legacy-ok',
  });
  assert.equal(legacyUnprotected.status, 'sent');
});

test('Pass-4 P0-A: untouched expired draft memo jobs expire atomically via expireStaleMemoDrafts and queryMemoJobStatus while preserving active and clicked drafts', async (t) => {
  const h = createNativeMemoHarness(t, { mode: 'draft' });
  const baseMs = Date.parse('2026-04-15T06:00:00.000Z');
  h.setClock(baseMs);

  const stageDraftJob = async (
    memoId: string,
    occ: number,
    expiresAt: string,
  ): Promise<number> => {
    const queued = await h.auto.queueMemoNudge({
      memoId,
      chatId: 'room_memo@chatroom',
      title: `草稿提醒 ${occ}`,
      basis: '到点提醒大家',
      planId: 'plan_draft_exp',
      occurrenceSeq: occ,
      planRevision: 2,
      expiresAt,
      idempotencyKey: `plan:plan_draft_exp:occ:${occ}:rev:2`,
    });
    assert.equal(queued.status, 'queued');
    assert.ok(queued.jobId);
    await h.auto.process();
    const jobRunning = h.auto.job(queued.jobId);
    assert.ok(jobRunning.event.dshRunId);
    h.completeRun(
      jobRunning.event.dshRunId,
      JSON.stringify({ action: 'reply', text: `提醒内容 ${occ}`, reason: '提醒一下' }),
    );
    await h.auto.process();
    assert.equal(h.auto.job(queued.jobId).status, 'draft');
    return queued.jobId;
  };

  const job1 = await stageDraftJob('memo_draft_exp_1', 1, '2026-04-15T06:30:00.000Z');
  h.setClock(Date.parse('2026-04-15T06:29:00.000Z'));
  assert.equal(h.auto.expireStaleMemoDrafts(), 0);
  assert.equal(h.auto.queryMemoJobStatus({ jobId: job1 }).status, 'draft');

  h.setClock(Date.parse('2026-04-15T06:31:00.000Z'));
  h.store.db.exec(`CREATE TRIGGER fail_draft_expire_outbox BEFORE INSERT ON memo_outcome_outbox BEGIN
    SELECT RAISE(ABORT, 'simulated_draft_expire_abort');
  END;`);
  assert.throws(() => h.auto.expireStaleMemoDrafts(), /simulated_draft_expire_abort/);
  h.store.db.exec('DROP TRIGGER fail_draft_expire_outbox');
  assert.equal(h.auto.job(job1).status, 'draft');
  const outboxBefore = (
    h.store.db
      .prepare('SELECT COUNT(*) AS n FROM memo_outcome_outbox WHERE job_id = ? AND payload_json LIKE ?')
      .get(job1, '%draft_expired_unconfirmed%') as { n: number }
  ).n;
  assert.equal(outboxBefore, 0);

  const expiredCount = h.auto.expireStaleMemoDrafts();
  assert.equal(expiredCount, 1);
  const job1After = h.auto.job(job1);
  assert.equal(job1After.status, 'cancelled');
  assert.equal(job1After.detail, 'draft_expired_unconfirmed');
  assert.equal(job1After.event.memoCancelReason, 'draft_expired_unconfirmed');
  const outbox1Row = h.store.db
    .prepare(
      'SELECT payload_json FROM memo_outcome_outbox WHERE job_id = ? ORDER BY id DESC LIMIT 1',
    )
    .get(job1) as { payload_json: string } | undefined;
  assert.ok(outbox1Row);
  const parsedOutbox1 = JSON.parse(outbox1Row.payload_json) as MemoDeliveryOutcomeInput;
  assert.equal(parsedOutbox1.outcome, 'skipped');
  assert.equal(parsedOutbox1.reasonCode, 'draft_expired_unconfirmed');
  assert.equal(parsedOutbox1.retryable, false);
  assert.equal(parsedOutbox1.memoId, 'memo_draft_exp_1');
  assert.equal(parsedOutbox1.planId, 'plan_draft_exp');
  assert.equal(parsedOutbox1.occurrenceSeq, 1);
  assert.equal(parsedOutbox1.planRevision, 2);
  assert.equal(parsedOutbox1.deliveryKey, 'plan:plan_draft_exp:occ:1:rev:2');
  assert.equal(parsedOutbox1.roomKey, 'wechat:room_memo@chatroom');

  const status1 = h.auto.queryMemoJobStatus({ jobId: job1 });
  assert.equal(status1.found, true);
  assert.equal(status1.status, 'cancelled');
  assert.equal(status1.detail, 'draft_expired_unconfirmed');
  assert.equal(status1.memoId, 'memo_draft_exp_1');
  assert.equal(status1.planId, 'plan_draft_exp');
  assert.equal(status1.occurrenceSeq, 1);
  assert.equal(status1.planRevision, 2);

  await h.auto.flushMemoOutcomeOutbox({ force: true });
  assert.ok(
    h.outcomes.some(
      (o) =>
        o.memoId === 'memo_draft_exp_1' &&
        o.outcome === 'skipped' &&
        o.reasonCode === 'draft_expired_unconfirmed',
    ),
  );

  h.setClock(Date.parse('2026-04-15T07:00:00.000Z'));
  const job2 = await stageDraftJob('memo_draft_exp_2', 2, '2026-04-15T07:10:00.000Z');
  h.setClock(Date.parse('2026-04-15T07:15:00.000Z'));
  const status2 = h.auto.queryMemoJobStatus({ jobId: job2 });
  assert.equal(status2.found, true);
  assert.equal(status2.status, 'cancelled');
  assert.equal(status2.detail, 'draft_expired_unconfirmed');
  assert.equal(status2.memoId, 'memo_draft_exp_2');
  assert.equal(status2.occurrenceSeq, 2);
  assert.equal(h.auto.job(job2).status, 'cancelled');
  const outbox2Row = h.store.db
    .prepare(
      'SELECT payload_json FROM memo_outcome_outbox WHERE job_id = ? ORDER BY id DESC LIMIT 1',
    )
    .get(job2) as { payload_json: string } | undefined;
  assert.ok(outbox2Row);
  assert.equal(
    (JSON.parse(outbox2Row.payload_json) as MemoDeliveryOutcomeInput).reasonCode,
    'draft_expired_unconfirmed',
  );

  h.setClock(Date.parse('2026-04-15T08:00:00.000Z'));
  const job3 = await stageDraftJob('memo_draft_clicked_3', 3, '2026-04-15T08:10:00.000Z');
  h.store.db
    .prepare(
      "INSERT INTO automation_deliveries(job_id, part_index, text, status, detail, updated_at, clicked_at) VALUES (?, 0, '已点击', 'sent', 'ok', ?, ?)",
    )
    .run(job3, Date.parse('2026-04-15T08:05:00.000Z'), Date.parse('2026-04-15T08:05:00.000Z'));
  h.setClock(Date.parse('2026-04-15T08:15:00.000Z'));
  assert.equal(h.auto.expireStaleMemoDrafts(), 0);
  assert.equal(h.auto.queryMemoJobStatus({ jobId: job3 }).status, 'draft');
  assert.equal(h.auto.job(job3).status, 'draft');

  h.setClock(Date.parse('2026-04-15T09:00:00.000Z'));
  const job4 = await stageDraftJob('memo_draft_active_4', 4, '2026-04-15T09:10:00.000Z');
  let releaseActiveSend!: () => void;
  h.setPrepare(async () => {
    await new Promise<void>((resolve) => {
      releaseActiveSend = resolve;
    });
    const fn: any = async (_signal?: AbortSignal, cb?: { onBeforeClick?: () => void }) => {
      cb?.onBeforeClick?.();
      return { confirmed: true, detail: 'ok' };
    };
    fn.supportsBeforeClickCallback = true;
    return fn;
  });
  const activeSendPromise = h.auto.sendDraft(job4);
  await new Promise((resolve) => setTimeout(resolve, 15));
  h.setClock(Date.parse('2026-04-15T09:15:00.000Z'));
  assert.equal(h.auto.expireStaleMemoDrafts(), 0);
  releaseActiveSend();
  await activeSendPromise;
});

test('Pass-4 P0-A & §2.4: HTTP memo-status rejects missing/non-boolean found as null and queryMemoJobStatus returns machine-readable memoCancelReason', async (t) => {
  const payloads: unknown[] = [
    {},
    { ok: true, status: 'ok' },
    { found: 'false' },
    [],
    { found: false },
    { found: true, status: 'cancelled', detail: 'draft_expired_unconfirmed', memoId: 'm_http_1' },
  ];
  let idx = 0;
  const httpTransport = createWechatTransport({
    config: {
      mode: 'http',
      remoteBaseUrl: 'http://127.0.0.1:18999',
      bridgeToken: 'tok-p4',
    },
    fetchImpl: async () => {
      const body = payloads[idx++];
      return {
        ok: true,
        status: 200,
        json: async () => body,
      };
    },
  });

  assert.equal(await httpTransport.queryMemoJobStatus({ memoId: 'm_missing_found' }), null);
  assert.equal(await httpTransport.queryMemoJobStatus({ memoId: 'm_ok_only' }), null);
  assert.equal(await httpTransport.queryMemoJobStatus({ memoId: 'm_string_found' }), null);
  assert.equal(await httpTransport.queryMemoJobStatus({ memoId: 'm_array_body' }), null);
  assert.deepEqual(await httpTransport.queryMemoJobStatus({ memoId: 'm_explicit_false' }), {
    found: false,
  });
  const validTrue = await httpTransport.queryMemoJobStatus({ memoId: 'm_http_1' });
  assert.equal(validTrue?.found, true);
  assert.equal(validTrue?.status, 'cancelled');
  assert.equal(validTrue?.detail, 'draft_expired_unconfirmed');
  assert.equal(validTrue?.memoId, 'm_http_1');

  const h = createNativeMemoHarness(t, { mode: 'send' });
  h.store.db.exec(
    'CREATE TABLE IF NOT EXISTS wxarc_chat_state (scope TEXT PRIMARY KEY, paused INTEGER NOT NULL DEFAULT 0)',
  );
  h.store.db
    .prepare('INSERT OR REPLACE INTO wxarc_chat_state(scope, paused) VALUES (?, 1)')
    .run(JSON.stringify(['wxid_bot', 'p1', 'room_memo@chatroom']));
  const queued = await h.auto.queueMemoNudge({
    memoId: 'memo_paused_reason_1',
    chatId: 'room_memo@chatroom',
    title: '暂停群提醒',
    basis: '测试取消原因透传',
    planId: 'plan_paused',
    occurrenceSeq: 5,
    planRevision: 1,
    idempotencyKey: 'plan:plan_paused:occ:5:rev:1',
  });
  assert.equal(queued.status, 'queued');
  assert.ok(queued.jobId);
  await h.auto.process();
  const pausedJob = h.auto.job(queued.jobId);
  assert.equal(pausedJob.status, 'cancelled');
  assert.equal(pausedJob.event.memoCancelReason, 'chat_paused');
  assert.match(pausedJob.detail, /会话已暂停/);
  const statusRes = h.auto.queryMemoJobStatus({ jobId: queued.jobId });
  assert.equal(statusRes.found, true);
  assert.equal(statusRes.status, 'cancelled');
  assert.equal(statusRes.detail, 'chat_paused');
});

test('Pass-4 P0-E: WxarcHostBridge inherits persisted protection on same-key resubmission and rejects conflicting protection fail-closed', async (t) => {
  const hostDb = new DatabaseSync(':memory:');
  t.after(() => hostDb.close());
  let currentOwner = 'wxid_owner_a';
  let currentRev = 7;
  let eligibleState: MemoEligibilityResult = { eligible: true };
  let deliverCalls = 0;

  const baseBridge = createWxarcHostBridge({
    db: hostDb,
    ownId: 'wxid_bot',
    controllerId: () => currentOwner,
    ownerRevision: () => currentRev,
    memoEligibilityChecker: () => eligibleState,
  });

  const staged = await baseBridge.send({
    chatId: 'wxid_owner_a',
    text: '受保护草稿',
    idempotencyKey: 'host-p0e-draft-inherit',
    mode: 'draft',
    requireOwnerId: 'wxid_owner_a',
    ownerRevision: 7,
    memoRef: {
      memoId: 'm_p0e_inh',
      planId: 'plan_inh',
      occurrenceSeq: 3,
      planRevision: 2,
      ownerRevision: 7,
    },
  });
  assert.equal(staged.status, 'staged');

  const noDeliverRes = await baseBridge.send({
    chatId: 'wxid_owner_a',
    text: '无保护字段再次提交不应降级',
    idempotencyKey: 'host-p0e-draft-inherit',
    mode: 'send',
  });
  assert.equal(noDeliverRes.status, 'failed');
  assert.match(noDeliverRes.detail ?? '', /deliverParts is not configured/);

  const hostUnconfirmed = createWxarcHostBridge({
    db: hostDb,
    ownId: 'wxid_bot',
    controllerId: () => currentOwner,
    ownerRevision: () => currentRev,
    memoEligibilityChecker: () => eligibleState,
    deliverParts: () => {
      deliverCalls += 1;
    },
  });
  const missingPreClickRes = await hostUnconfirmed.send({
    chatId: 'wxid_owner_a',
    text: '未确认回调仍被拦截',
    idempotencyKey: 'host-p0e-draft-inherit',
    mode: 'send',
  });
  assert.equal(missingPreClickRes.status, 'failed');
  assert.equal(deliverCalls, 1);

  deliverCalls = 0;
  let capturedCtx: any = null;
  const hostProtected = createWxarcHostBridge({
    db: hostDb,
    ownId: 'wxid_bot',
    controllerId: () => currentOwner,
    ownerRevision: () => currentRev,
    memoEligibilityChecker: () => eligibleState,
    deliverParts: async (ctx) => {
      deliverCalls += 1;
      capturedCtx = ctx;
      for (let i = 0; i < ctx.parts.length; i += 1) {
        await ctx.onBeforeClick(i);
      }
      return { confirmed: true, sentParts: ctx.parts.length };
    },
  });

  eligibleState = { eligible: false, reasonCode: 'memo_cancelled', detail: '已取消' };
  const ineligibleRes = await hostProtected.send({
    chatId: 'wxid_owner_a',
    text: '便签取消后仍拦截',
    idempotencyKey: 'host-p0e-draft-inherit',
    mode: 'send',
  });
  assert.equal(ineligibleRes.status, 'skipped');
  assert.equal(ineligibleRes.detail, 'memo_cancelled');
  assert.equal(deliverCalls, 0);

  eligibleState = { eligible: true };
  currentRev = 8;
  const ownerChangedRes = await hostProtected.send({
    chatId: 'wxid_owner_a',
    text: '主人版本变更后仍拦截',
    idempotencyKey: 'host-p0e-draft-inherit',
    mode: 'send',
  });
  assert.equal(ownerChangedRes.status, 'skipped');
  assert.equal(ownerChangedRes.detail, 'owner_changed');
  assert.equal(deliverCalls, 0);

  currentRev = 7;
  const conflictCases: Array<Partial<Parameters<typeof hostProtected.send>[0]>> = [
    { memoRef: { memoId: 'm_other', planId: 'plan_inh', occurrenceSeq: 3, planRevision: 2 } },
    { memoRef: { memoId: 'm_p0e_inh', planId: 'plan_other', occurrenceSeq: 3, planRevision: 2 } },
    { memoRef: { memoId: 'm_p0e_inh', planId: 'plan_inh', occurrenceSeq: 4, planRevision: 2 } },
    { memoRef: { memoId: 'm_p0e_inh', planId: 'plan_inh', occurrenceSeq: 3, planRevision: 9 } },
    { requireOwnerId: 'wxid_owner_b' },
    { ownerRevision: 9 },
  ];
  for (const overrides of conflictCases) {
    const conflictRes = await hostProtected.send({
      chatId: 'wxid_owner_a',
      text: '冲突请求',
      idempotencyKey: 'host-p0e-draft-inherit',
      mode: 'send',
      ...overrides,
    });
    assert.equal(conflictRes.status, 'failed');
    assert.equal(conflictRes.detail, 'protected_delivery_conflict');
  }
  assert.equal(deliverCalls, 0);

  const okRes = await hostProtected.send({
    chatId: 'wxid_owner_a',
    text: '合法再次提交继承全部保护',
    idempotencyKey: 'host-p0e-draft-inherit',
    mode: 'send',
  });
  assert.equal(okRes.status, 'sent');
  assert.equal(deliverCalls, 1);
  assert.equal(capturedCtx?.requireOwnerId, 'wxid_owner_a');
  assert.equal(capturedCtx?.ownerRevision, 7);
  assert.equal(capturedCtx?.memoRef?.memoId, 'm_p0e_inh');
  assert.equal(capturedCtx?.memoRef?.planId, 'plan_inh');
  assert.equal(capturedCtx?.memoRef?.occurrenceSeq, 3);
  assert.equal(capturedCtx?.memoRef?.planRevision, 2);
});

test('owner_session_progress excludes owner receipts and 12h recovery while enforcing requireOwnerId + ownerRevision pre-click checks', async (t) => {
  assert.equal(
    outboundReceiptText({
      text: '我查一下，稍等我一会儿。',
      idempotencyKey: 'router-owner-progress:turn400:1',
      reason: 'owner_session_progress',
    }),
    '',
  );
  assert.equal(
    outboundReceiptText({
      text: '⚠️ 系统告警',
      idempotencyKey: 'router-owner-alert:disk:1',
      reason: 'owner_alert:disk',
    }),
    '',
  );
  assert.equal(
    outboundReceiptText({
      text: '需要确认操作，回复 确认 902AF9EA',
      idempotencyKey: 'router-approval:902AF9EA',
      reason: 'router_approval_request',
    }),
    '',
  );
  assert.equal(
    outboundReceiptText({
      text: '到点啦，记得喝水。',
      idempotencyKey: 'router-owner-memo:m1',
      reason: 'owner_memo_direct',
    }),
    '到点啦，记得喝水。',
  );

  const receiptCalls: Array<{ chatId: string; text: string; key: string; source: string }> = [];
  const h = createNativeMemoHarness(t, { mode: 'send' });
  h.auto.ownerReceiptSink = async (chatId, text, key) => {
    receiptCalls.push({ chatId, text, key, source: 'automation' });
    return true;
  };
  const ownerRev = h.auto.settings().ownerRevision;

  const transport = createWechatTransport({
    hub: {
      injectOwnerReceipt: async (chatId: string, text: string, key: string) => {
        receiptCalls.push({ chatId, text, key, source: 'transport' });
        return true;
      },
    } as any,
    cordisBridge: createWxarcBridge({
      automation: h.auto,
      listener: { status: () => ({ healthy: true }) },
    }),
  });

  const okProgress = await transport.send({
    chatId: 'wxid_owner',
    text: '我查一下，稍等我一会儿。',
    idempotencyKey: 'router-owner-progress:turn400:1',
    mode: 'send',
    reason: 'owner_session_progress',
    requireOwnerId: 'wxid_owner',
    ownerRevision: ownerRev,
  });
  assert.equal(okProgress.status, 'sent');
  assert.equal(h.committed.length, 1);
  assert.equal(receiptCalls.length, 0);

  let prepareCalls = 0;
  h.setPrepare(async () => {
    prepareCalls += 1;
    throw new Error('找不到微信聊天入口：窗口暂不可用');
  });
  const baseMs = Date.parse('2026-04-15T06:10:00.000Z');
  h.setClock(baseMs);
  const failedProgress = await h.auto.sendProactive({
    session: 'wxid_owner',
    text: '这一步还在等结果，可能要久一点。',
    idempotencyKey: 'router-owner-progress:turn400:2',
    mode: 'send',
    reason: 'owner_session_progress',
    requireOwnerId: 'wxid_owner',
    ownerRevision: ownerRev,
  });
  assert.equal(failedProgress.status, 'failed');
  assert.equal(prepareCalls, 1);
  assert.equal(receiptCalls.length, 0);

  let recoveredPrepareCalls = 0;
  h.setPrepare(async (job) => {
    recoveredPrepareCalls += 1;
    const fn: any = async (_signal?: AbortSignal, cb?: { onBeforeClick?: () => void }) => {
      cb?.onBeforeClick?.();
      h.committed.push(String(job.decision?.text ?? ''));
      return { confirmed: true, detail: 'ok' };
    };
    fn.supportsBeforeClickCallback = true;
    fn.discard = async () => {
      h.discarded.push(String(job.decision?.text ?? ''));
    };
    return fn;
  });
  h.setClock(baseMs + 60_000);
  const recoveredCount = await h.auto.recoverOwnerProactiveDeliveries();
  assert.equal(recoveredCount, 0);
  assert.equal(recoveredPrepareCalls, 0);

  const badRevProgress = await h.auto.sendProactive({
    session: 'wxid_owner',
    text: '过期版本的进度不应发出',
    idempotencyKey: 'router-owner-progress:turn400:3',
    mode: 'send',
    reason: 'owner_session_progress',
    requireOwnerId: 'wxid_owner',
    ownerRevision: ownerRev + 99,
  });
  assert.equal(badRevProgress.status, 'skipped');
  assert.equal(badRevProgress.detail, 'owner_changed');
  assert.equal(recoveredPrepareCalls, 0);

  h.setPrepare(async (job) => {
    const fn: any = async (_signal?: AbortSignal, cb?: { onBeforeClick?: () => void }) => {
      h.auto.save(
        {
          ...h.auto.settings().policy,
          controllerId: 'wxid_owner_new',
        },
        h.auto.settings().revision,
      );
      cb?.onBeforeClick?.();
      h.committed.push(String(job.decision?.text ?? ''));
      return { confirmed: true, detail: 'ok' };
    };
    fn.supportsBeforeClickCallback = true;
    fn.discard = async () => {
      h.discarded.push(String(job.decision?.text ?? ''));
    };
    return fn;
  });
  const preClickOwnerSwap = await h.auto.sendProactive({
    session: 'wxid_owner',
    text: '点击前切主必须拦截',
    idempotencyKey: 'router-owner-progress:turn400:4',
    mode: 'send',
    reason: 'owner_session_progress',
    requireOwnerId: 'wxid_owner',
    ownerRevision: ownerRev,
  });
  assert.equal(preClickOwnerSwap.status, 'skipped');
  assert.equal(preClickOwnerSwap.detail, 'owner_changed');
  assert.equal(h.committed.length, 1);
  assert.equal(h.discarded.length, 1);

  const hostDb = new DatabaseSync(':memory:');
  t.after(() => hostDb.close());
  let hostClicks = 0;
  let hostOwner = 'wxid_owner';
  let hostOwnerRev = 3;
  const hostBridge = createWxarcHostBridge({
    db: hostDb,
    ownId: 'wxid_bot',
    controllerId: () => hostOwner,
    ownerRevision: () => hostOwnerRev,
    deliverParts: async (ctx) => {
      hostOwnerRev = 4;
      await ctx.onBeforeClick(0);
      hostClicks += 1;
      return { confirmed: true, sentParts: 1 };
    },
  });
  const hostPreClickSwap = await hostBridge.send({
    chatId: 'wxid_owner',
    text: 'HostBridge 进度点击前版本变化拦截',
    idempotencyKey: 'router-owner-progress:host:1',
    mode: 'send',
    reason: 'owner_session_progress',
    requireOwnerId: 'wxid_owner',
    ownerRevision: 3,
  });
  assert.equal(hostPreClickSwap.status, 'skipped');
  assert.equal(hostPreClickSwap.detail, 'owner_changed');
  assert.equal(hostClicks, 0);
});

test('triggerMemoNudge and queueMemoNudge forward optional AbortSignal to owner memo hook while preserving 2-arg compatibility', async (t) => {
  const h = createNativeMemoHarness(t, { mode: 'send' });
  const localCalls: Array<{ argCount: number; signal: AbortSignal | undefined }> = [];
  h.auto.ownerMemoHandler = async (...args) => {
    localCalls.push({ argCount: args.length, signal: args[2] });
    return { status: 'skipped', detail: 'owner_session_busy' };
  };

  const acLocal = new AbortController();
  const withSigLocal = await h.auto.queueMemoNudge(
    {
      memoId: 'memo_sig_local_1',
      chatId: 'wxid_owner',
      basis: '测试透传 signal',
    },
    acLocal.signal,
  );
  assert.equal(withSigLocal.status, 'skipped');
  assert.equal(withSigLocal.detail, 'owner_session_busy');
  assert.equal(localCalls[0]?.argCount, 3);
  assert.equal(localCalls[0]?.signal, acLocal.signal);

  const noSigLocal = await h.auto.queueMemoNudge({
    memoId: 'memo_sig_local_2',
    chatId: 'wxid_owner',
    basis: '测试无 signal 兼容',
  });
  assert.equal(noSigLocal.status, 'skipped');
  assert.equal(localCalls[1]?.argCount, 2);
  assert.equal(localCalls[1]?.signal, undefined);

  const httpCalls: Array<{ argCount: number; signal: AbortSignal | undefined }> = [];
  const httpTransport = createWechatTransport({
    config: {
      mode: 'http',
      remoteBaseUrl: 'http://127.0.0.1:33080',
      bridgeToken: 'tok-sig',
    },
    hub: {
      dispatchOwnerMemoNudge: async (...args: any[]) => {
        httpCalls.push({ argCount: args.length, signal: args[2] });
        return { status: 'sent', sentAt: '2026-04-15T06:20:00.000Z' };
      },
    } as any,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        healthy: true,
        controllerId: 'wxid_owner',
        ownerRevision: 2,
      }),
    }),
  });

  const acHttp = new AbortController();
  const withSigHttp = await httpTransport.triggerMemoNudge(
    {
      memoId: 'memo_sig_http_1',
      chatId: 'wxid_owner',
      basis: '测试 HTTP 模式透传 signal',
    },
    acHttp.signal,
  );
  assert.equal(withSigHttp.status, 'sent');
  assert.equal(httpCalls[0]?.argCount, 3);
  assert.equal(httpCalls[0]?.signal, acHttp.signal);

  const noSigHttp = await httpTransport.triggerMemoNudge({
    memoId: 'memo_sig_http_2',
    chatId: 'wxid_owner',
    basis: '测试 HTTP 模式无 signal 兼容',
  });
  assert.equal(noSigHttp.status, 'sent');
  assert.equal(httpCalls[1]?.argCount, 2);
  assert.equal(httpCalls[1]?.signal, undefined);
});

test('Pass-29 P0-29-3: DualModeWechatTransport suppresses duplicate Automation ownerReceiptSink while direct sendProactive preserves single sink call', async (t) => {
  const receiptCalls: Array<{ chatId: string; text: string; key: string; source: string }> = [];
  const h = createNativeMemoHarness(t, { mode: 'send' });
  h.auto.ownerReceiptSink = async (chatId, text, key) => {
    receiptCalls.push({ chatId, text, key, source: 'automation' });
    return true;
  };
  const ownerRev = h.auto.settings().ownerRevision;

  const transport = createWechatTransport({
    hub: {
      injectOwnerReceipt: async (chatId: string, text: string, key: string) => {
        receiptCalls.push({ chatId, text, key, source: 'transport' });
        return true;
      },
    } as any,
    cordisBridge: createWxarcBridge({
      automation: h.auto,
      listener: { status: () => ({ healthy: true }) },
    }),
  });

  const okApproval = await transport.send({
    chatId: 'wxid_owner',
    text: '需要确认操作，回复 确认 902AF9EA',
    idempotencyKey: 'router-approval:902AF9EA',
    mode: 'send',
    reason: 'router_approval_request',
    requireOwnerId: 'wxid_owner',
    ownerRevision: ownerRev,
  });
  assert.equal(okApproval.status, 'sent');
  assert.equal(receiptCalls.length, 0);

  const okNormalViaTransport = await transport.send({
    chatId: 'wxid_owner',
    text: '普通主动通知单次收据',
    idempotencyKey: 'manual-single-owner:1',
    mode: 'send',
    reason: 'manual',
    requireOwnerId: 'wxid_owner',
    ownerRevision: ownerRev,
  });
  assert.equal(okNormalViaTransport.status, 'sent');
  assert.equal(receiptCalls.length, 1);
  assert.equal(receiptCalls[0]!.source, 'transport');

  const okDirectAutomation = await h.auto.sendProactive({
    session: 'wxid_owner',
    text: '直调自动化单次收据',
    idempotencyKey: 'manual-direct-auto:1',
    mode: 'send',
    reason: 'manual',
  });
  assert.equal(okDirectAutomation.status, 'sent');
  assert.equal(receiptCalls.length, 2);
  assert.equal(receiptCalls[1]!.source, 'automation');
});

test('Pass-30 P0-30-2 & P0-30-3A: direct sendProactive/WxarcBridge capture pre-send OwnerReceiptContext and outboundReceiptText excludes memo-ping:*', async (t) => {
  const h = createNativeMemoHarness(t, { mode: 'send' });
  const receivedContexts: Array<{ key: string; context: Record<string, unknown> | undefined }> = [];
  let currentSessionId: string | null = 'sess-wxarc-p30-s1';
  const origPrepare = h.auto.cua.prepare;
  h.auto.cua.prepare = async (...args: any[]) => {
    currentSessionId = null;
    return origPrepare(...args);
  };
  h.auto.captureOwnerReceiptContext = () => ({
    expectedSessionId: currentSessionId,
    requireExistingSession: Boolean(currentSessionId),
    expectedOwnerRevision: h.auto.settings().ownerRevision,
  });
  h.auto.ownerReceiptSink = async (_chatId, _text, key, context) => {
    receivedContexts.push({ key, context: context as Record<string, unknown> | undefined });
    return true;
  };

  const directAuto = await h.auto.sendProactive({
    session: 'wxid_owner',
    text: '直发捕获发送前会话',
    idempotencyKey: 'p30-direct-auto:1',
    mode: 'send',
    reason: 'manual',
  });
  assert.equal(directAuto.status, 'sent');
  assert.equal(receivedContexts.length, 1);
  assert.equal(receivedContexts[0]!.context?.expectedSessionId, 'sess-wxarc-p30-s1');
  assert.equal(receivedContexts[0]!.context?.requireExistingSession, true);

  currentSessionId = 'sess-wxarc-p30-s2';
  const wxBridge = createWxarcBridge({
    automation: h.auto,
    listener: { status: () => ({ healthy: true }) },
  });
  const directBridge = await wxBridge.send({
    chatId: 'wxid_owner',
    text: 'Bridge 直发捕获发送前会话',
    idempotencyKey: 'p30-direct-bridge:1',
    mode: 'send',
    reason: 'manual',
  });
  assert.equal(directBridge.status, 'sent');
  assert.equal(receivedContexts.length, 2);
  assert.equal(receivedContexts[1]!.context?.expectedSessionId, 'sess-wxarc-p30-s2');
  assert.equal(receivedContexts[1]!.context?.requireExistingSession, true);

  currentSessionId = 'sess-wxarc-p30-s3';
  const memoPingDirect = await h.auto.sendProactive({
    session: 'wxid_owner',
    text: '跨渠道官方动静提醒',
    idempotencyKey: 'memo-ping:memo-1:wxid_owner',
    mode: 'send',
    reason: 'memo.long_watch.notify',
  });
  assert.equal(memoPingDirect.status, 'sent');
  assert.equal(
    receivedContexts.length,
    2,
    'memo-ping:* must be excluded from wxarc auto-receipts',
  );
});

test('Pass-31 P1-3: outboundReceiptText trims whitespace on idempotencyKey and reason so padded memo-ping and router keys stay excluded', async (t) => {
  assert.equal(
    outboundReceiptText({
      text: '前导空格提醒',
      idempotencyKey: '  memo-ping:123  ',
      reason: 'manual',
    }),
    '',
  );
  assert.equal(
    outboundReceiptText({
      text: '前导空格通知',
      idempotencyKey: ' router-notify:1',
      reason: 'manual',
    }),
    '',
  );
  assert.equal(
    outboundReceiptText({
      text: '前导空格汇总',
      idempotencyKey: '\trouter-batch:1',
      reason: 'manual',
    }),
    '',
  );
  assert.equal(
    outboundReceiptText({
      text: '前导空格告警',
      idempotencyKey: ' router-owner-alert:1',
      reason: 'manual',
    }),
    '',
  );
  assert.equal(
    outboundReceiptText({
      text: '前导空格审批',
      idempotencyKey: 'custom-key:1',
      reason: ' router_approval_request ',
    }),
    '',
  );

  const h = createNativeMemoHarness(t, { mode: 'send' });
  let sinkCalls = 0;
  h.auto.ownerReceiptSink = async () => {
    sinkCalls += 1;
    return true;
  };
  const first = await h.auto.sendProactive({
    session: 'wxid_owner',
    text: '带空格的跨渠道提醒',
    idempotencyKey: ' memo-ping:pad-1:wxid_owner',
    mode: 'send',
    reason: 'manual',
  });
  assert.equal(first.status, 'sent');
  const replay = await h.auto.sendProactive({
    session: 'wxid_owner',
    text: '带空格的跨渠道提醒',
    idempotencyKey: '  memo-ping:pad-1:wxid_owner  ',
    mode: 'send',
    reason: 'manual',
  });
  assert.equal(replay.status, 'sent');
  assert.equal(replay.idempotentReplay, true);
  assert.equal(sinkCalls, 0, 'padded memo-ping:* must trigger 0 wxarc auto-receipts');
});

test('Pass-36 P0-36-1: wxarc_proactive_send strips receiptOrigin at LLM tool boundary and rejects cross-target idempotency replays', async (t) => {
  const h = createNativeMemoHarness(t, { mode: 'send' });
  const ownerA = 'wxid_owner_a_p36';
  const ownerB = 'wxid_owner_b_p36';
  h.auto.save(
    {
      ...h.auto.settings().policy,
      enabled: true,
      allChats: true,
      mode: 'send',
      ownId: 'wxid_bot',
      controllerId: ownerA,
    },
    h.auto.settings().revision,
  );

  const wxBridge = createWxarcBridge({
    automation: h.auto,
    listener: { status: () => ({ healthy: true }) },
  });
  const transport = createWechatTransport({
    ctx: { get: (name: string) => (name === 'wxarcBridge' ? wxBridge : undefined) } as any,
    config: { mode: 'cordis' },
  });
  const sink = createWechatSendSink({
    transport,
    config: { requireApprovalByDefault: false, ownId: 'wxid_bot' },
  });

  const registeredTools: Array<{
    name: string;
    execute: (args: Record<string, unknown>, exec: Record<string, unknown>) => Promise<any>;
    output?: { render?: (args: unknown, value: unknown) => Array<{ type: string; text?: string }> };
  }> = [];
  const fakeHub: any = {
    resolveSessionPrincipal: (exec: any) => ({
      sessionId: exec?.agent?.id ?? 'sess-root',
      rootSessionId: exec?.agent?.id ?? 'sess-root',
      role: 'owner_session',
      tier: 3,
      delegationDepth: 0,
      isSubagent: false,
      tainted: false,
      turnPrivateRead: false,
      allowedCircles: ['external', 'work', 'family', 'owner_private'],
    }),
    invokeSink: async (_sinkId: string, input: any) => sink.invoke(input),
  };
  const toolCtx: any = {
    hub: fakeHub,
    tools: {
      register: (def: any) => {
        registeredTools.push(def);
        return () => {};
      },
    },
  };
  registerWechatSendTool(toolCtx, { config: { requireApprovalByDefault: false } });
  const proactiveTool = registeredTools.find((item) => item.name === 'wxarc_proactive_send');
  assert.ok(proactiveTool, 'wxarc_proactive_send tool must register');

  const directFirst = await h.auto.sendProactive({
    session: ownerA,
    text: 'A的机密日程',
    idempotencyKey: 'p36-key-tool-leak',
    mode: 'send',
    reason: 'manual',
    receiptOrigin: {
      ownerId: ownerA,
      ownerRevision: 1,
      sessionId: 'sess-s1',
      lines: ['[微信已发出] A的机密日程'],
    },
  });
  assert.equal(directFirst.status, 'sent');
  assert.equal(directFirst.receiptOrigin?.ownerId, ownerA);

  const internalSinkReplay = await sink.invoke({
    action: 'send',
    target: { chatId: ownerA },
    payload: { text: '同主人内部重放' },
    idempotencyKey: 'p36-key-tool-leak',
    approved: true,
  });
  assert.equal(internalSinkReplay.status, 'executed');
  assert.equal(internalSinkReplay.idempotentReplay, true);
  assert.equal(internalSinkReplay.receiptOrigin?.ownerId, ownerA);

  const sameOwnerToolRes = await proactiveTool.execute(
    {
      chatId: ownerA,
      text: '同主人工具重放',
      idempotencyKey: 'p36-key-tool-leak',
    },
    { agent: { id: 'sess-s1', session: { header: { delegationDepth: 0 } } } },
  );
  assert.equal(sameOwnerToolRes.status, 'executed');
  assert.equal(sameOwnerToolRes.idempotentReplay, true);
  assert.equal('receiptOrigin' in sameOwnerToolRes, false);
  const sameOwnerRendered = JSON.stringify(
    proactiveTool.output?.render?.({}, sameOwnerToolRes) ?? [],
  );
  assert.ok(!sameOwnerRendered.includes('receiptOrigin'));
  assert.ok(!sameOwnerRendered.includes('A的机密日程'));

  const crossOwnerToolRes = await proactiveTool.execute(
    {
      chatId: ownerB,
      text: 'B试图重放A的key',
      idempotencyKey: 'p36-key-tool-leak',
    },
    { agent: { id: 'sess-s2', session: { header: { delegationDepth: 0 } } } },
  );
  assert.equal(crossOwnerToolRes.status, 'failed');
  assert.equal(crossOwnerToolRes.detail, 'idempotency_key_target_mismatch');
  assert.equal('receiptOrigin' in crossOwnerToolRes, false);
  const crossRendered = JSON.stringify(proactiveTool.output?.render?.({}, crossOwnerToolRes) ?? []);
  assert.ok(!crossRendered.includes('receiptOrigin'));
  assert.ok(!crossRendered.includes('A的机密日程'));

  const directCrossAuto = await h.auto.sendProactive({
    session: ownerB,
    text: 'B直接重放A',
    idempotencyKey: 'p36-key-tool-leak',
    mode: 'send',
    reason: 'manual',
  });
  assert.equal(directCrossAuto.status, 'failed');
  assert.equal(directCrossAuto.detail, 'idempotency_key_target_mismatch');
  assert.equal(directCrossAuto.receiptOrigin, undefined);

  const hostDb = new DatabaseSync(':memory:');
  t.after(() => hostDb.close());
  const gate: { release: (() => void) | null; entered: (() => void) | null } = {
    release: null,
    entered: null,
  };
  const inFlightEntered = new Promise<void>((resolve) => {
    gate.entered = resolve;
  });
  const inFlightGate = new Promise<void>((resolve) => {
    gate.release = resolve;
  });
  let hostClicks = 0;
  const hostBridge = createWxarcHostBridge({
    db: hostDb,
    ownId: 'wxid_bot',
    controllerId: () => ownerA,
    ownerRevision: () => 1,
    deliverParts: async (ctx) => {
      if (ctx.parts[0] === 'A在途发送') {
        gate.entered?.();
        await inFlightGate;
      }
      await ctx.onBeforeClick(0);
      hostClicks += 1;
      return { confirmed: true };
    },
  });

  const hostInFlightA = hostBridge.send({
    chatId: ownerA,
    text: 'A在途发送',
    idempotencyKey: 'p36-host-inflight',
    mode: 'send',
    receiptOrigin: {
      ownerId: ownerA,
      ownerRevision: 1,
      sessionId: 'sess-s1',
      lines: ['[微信已发出] A在途发送'],
    },
  });
  await inFlightEntered;
  const hostCrossInFlightB = await hostBridge.send({
    chatId: ownerB,
    text: 'B碰撞在途发送',
    idempotencyKey: 'p36-host-inflight',
    mode: 'send',
  });
  assert.equal(hostCrossInFlightB.status, 'failed');
  assert.equal(hostCrossInFlightB.detail, 'idempotency_key_target_mismatch');
  assert.equal(hostCrossInFlightB.receiptOrigin, undefined);

  gate.release?.();
  const hostDoneA = await hostInFlightA;
  assert.equal(hostDoneA.status, 'sent');
  assert.equal(hostClicks, 1);

  const hostCrossAfterSent = await hostBridge.send({
    chatId: ownerB,
    text: 'B事后碰撞',
    idempotencyKey: 'p36-host-inflight',
    mode: 'send',
  });
  assert.equal(hostCrossAfterSent.status, 'failed');
  assert.equal(hostCrossAfterSent.detail, 'idempotency_key_target_mismatch');
  assert.equal(hostCrossAfterSent.receiptOrigin, undefined);
  assert.equal(hostClicks, 1);
});

test('Pass-36 P1-36-1: Automation and WxarcHostBridge update origin_meta on draft-to-send and pre-click-failure retries and freeze only once sent', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'wxarc-p36-p1-1-'));
  const store = new Store(dir);
  t.after(async () => {
    await auto.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  let failPrepareOnce = false;
  const sentTexts: string[] = [];
  const auto = new Automation({
    store,
    listener: { status: () => ({ healthy: true }) } as any,
    cua: {
      prepare: async (req: any) => {
        if (failPrepareOnce) {
          failPrepareOnce = false;
          throw new Error('simulated_pre_click_prepare_fail');
        }
        const text = String(req?.decision?.text ?? '');
        const commitFn: any = async (_sig?: AbortSignal, cb?: { onBeforeClick?: () => void }) => {
          cb?.onBeforeClick?.();
          sentTexts.push(text);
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
    wxarcHome: dir,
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
  });
  auto.save(
    {
      ...auto.settings().policy,
      enabled: true,
      allChats: true,
      mode: 'send',
      provider: 'test',
      model: 'test',
      ownId: 'wxid_bot',
      instructions: '自然简短回复',
      personaId: 'p1',
      controllerId: 'wxid_owner_a',
    },
    auto.settings().revision,
  );

  const draftRes = await auto.sendProactive({
    session: 'wxid_owner_a',
    text: '草拟内容',
    idempotencyKey: 'p36-auto-draft-to-send',
    mode: 'draft',
    receiptOrigin: {
      ownerId: 'wxid_owner_a',
      ownerRevision: 1,
      sessionId: 'sess-s1',
      lines: ['[微信已发出] 草拟内容'],
    },
  });
  assert.equal(draftRes.status, 'staged');

  const finalFromDraft = await auto.sendProactive({
    session: 'wxid_owner_a',
    text: '定稿内容',
    idempotencyKey: 'p36-auto-draft-to-send',
    mode: 'send',
    receiptOrigin: {
      ownerId: 'wxid_owner_a',
      ownerRevision: 1,
      sessionId: 'sess-s1',
      lines: ['[微信已发出] 定稿内容'],
    },
  });
  assert.equal(finalFromDraft.status, 'sent');
  assert.deepEqual(finalFromDraft.receiptOrigin?.lines, ['[微信已发出] 定稿内容']);
  assert.deepEqual(sentTexts, ['定稿内容']);

  const replayFrozen = await auto.sendProactive({
    session: 'wxid_owner_a',
    text: '发出后篡改',
    idempotencyKey: 'p36-auto-draft-to-send',
    mode: 'send',
    receiptOrigin: {
      ownerId: 'wxid_owner_a',
      ownerRevision: 1,
      sessionId: 'sess-s1',
      lines: ['[微信已发出] 发出后篡改'],
    },
  });
  assert.equal(replayFrozen.status, 'sent');
  assert.equal(replayFrozen.idempotentReplay, true);
  assert.deepEqual(replayFrozen.receiptOrigin?.lines, ['[微信已发出] 定稿内容']);

  failPrepareOnce = true;
  const failedPreClick = await auto.sendProactive({
    session: 'wxid_owner_a',
    text: '点击前失败草拟',
    idempotencyKey: 'p36-auto-fail-to-send',
    mode: 'send',
    skipPrepareRetry: true,
    receiptOrigin: {
      ownerId: 'wxid_owner_a',
      ownerRevision: 1,
      sessionId: 'sess-s1',
      lines: ['[微信已发出] 点击前失败草拟'],
    },
  });
  assert.equal(failedPreClick.status, 'failed');

  const retrySuccess = await auto.sendProactive({
    session: 'wxid_owner_a',
    text: '点击前失败定稿',
    idempotencyKey: 'p36-auto-fail-to-send',
    mode: 'send',
    receiptOrigin: {
      ownerId: 'wxid_owner_a',
      ownerRevision: 1,
      sessionId: 'sess-s1',
      lines: ['[微信已发出] 点击前失败定稿'],
    },
  });
  assert.equal(retrySuccess.status, 'sent');
  assert.deepEqual(retrySuccess.receiptOrigin?.lines, ['[微信已发出] 点击前失败定稿']);
  const failRow = store.db
    .prepare('SELECT parts_json, origin_meta FROM proactive_deliveries WHERE idempotency_key = ?')
    .get('p36-auto-fail-to-send') as { parts_json: string; origin_meta: string };
  assert.equal(failRow.parts_json, JSON.stringify(['点击前失败定稿']));
  assert.deepEqual(JSON.parse(failRow.origin_meta).lines, ['[微信已发出] 点击前失败定稿']);

  const hostDb = new DatabaseSync(':memory:');
  t.after(() => hostDb.close());
  let failHostPrepareOnce = false;
  const hostBridge = createWxarcHostBridge({
    db: hostDb,
    ownId: 'wxid_bot',
    controllerId: () => 'wxid_owner_a',
    ownerRevision: () => 1,
    prepareSend: async () => {
      if (failHostPrepareOnce) {
        failHostPrepareOnce = false;
        throw new Error('host_pre_click_fail');
      }
    },
    deliverParts: async (ctx) => {
      ctx.onBeforeClick?.(0);
      return { confirmed: true };
    },
  });

  const hostDraft = await hostBridge.send({
    chatId: 'wxid_owner_a',
    text: 'Host草拟',
    idempotencyKey: 'p36-host-draft-to-send',
    mode: 'draft',
    receiptOrigin: {
      ownerId: 'wxid_owner_a',
      ownerRevision: 1,
      sessionId: 'sess-s1',
      lines: ['[微信已发出] Host草拟'],
    },
  });
  assert.equal(hostDraft.status, 'staged');

  const hostSentFromDraft = await hostBridge.send({
    chatId: 'wxid_owner_a',
    text: 'Host定稿',
    idempotencyKey: 'p36-host-draft-to-send',
    mode: 'send',
    receiptOrigin: {
      ownerId: 'wxid_owner_a',
      ownerRevision: 1,
      sessionId: 'sess-s1',
      lines: ['[微信已发出] Host定稿'],
    },
  });
  assert.equal(hostSentFromDraft.status, 'sent');
  assert.deepEqual(hostSentFromDraft.receiptOrigin?.lines, ['[微信已发出] Host定稿']);

  const hostDraftNoOrigin = await hostBridge.send({
    chatId: 'wxid_owner_a',
    text: 'Host无origin草拟',
    idempotencyKey: 'p36-host-draft-strip-stale',
    mode: 'draft',
    receiptOrigin: {
      ownerId: 'wxid_owner_a',
      ownerRevision: 1,
      sessionId: 'sess-s1',
      lines: ['[微信已发出] Host无origin草拟'],
    },
  });
  assert.equal(hostDraftNoOrigin.status, 'staged');
  const hostSentNoOrigin = await hostBridge.send({
    chatId: 'wxid_owner_a',
    text: 'Host无origin改文定稿',
    idempotencyKey: 'p36-host-draft-strip-stale',
    mode: 'send',
  });
  assert.equal(hostSentNoOrigin.status, 'sent');
  assert.equal(hostSentNoOrigin.receiptOrigin?.lines, undefined);

  failHostPrepareOnce = true;
  const hostFailPreClick = await hostBridge.send({
    chatId: 'wxid_owner_a',
    text: 'Host失败草拟',
    idempotencyKey: 'p36-host-fail-to-send',
    mode: 'send',
    receiptOrigin: {
      ownerId: 'wxid_owner_a',
      ownerRevision: 1,
      sessionId: 'sess-s1',
      lines: ['[微信已发出] Host失败草拟'],
    },
  });
  assert.equal(hostFailPreClick.status, 'failed');

  const hostRetrySent = await hostBridge.send({
    chatId: 'wxid_owner_a',
    text: 'Host失败定稿',
    idempotencyKey: 'p36-host-fail-to-send',
    mode: 'send',
    receiptOrigin: {
      ownerId: 'wxid_owner_a',
      ownerRevision: 1,
      sessionId: 'sess-s1',
      lines: ['[微信已发出] Host失败定稿'],
    },
  });
  assert.equal(hostRetrySent.status, 'sent');
  assert.deepEqual(hostRetrySent.receiptOrigin?.lines, ['[微信已发出] Host失败定稿']);
});

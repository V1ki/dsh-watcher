import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { apply as applyHub } from '@local/dsh-hub';
import type {
  HubOwnerAlertInput,
  MemoEligibilityResult,
  NormalizedEvent,
  WechatSendInput,
  WechatSendResult,
} from '@local/dsh-hub/contracts';
import {
  DEFAULT_OWNER_PROMPT_TIMEOUT_MS,
  DEFAULT_OWNER_TURN_WATCHDOG_MS,
  createRouterRuntime,
  dispatchWorker,
  openRouterDb,
  sendWorkerFollowup,
  type CordisRouterContext,
  type RouterDecisionRecord,
} from '../src/index.js';

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeDecision(overrides: Partial<RouterDecisionRecord> = {}): RouterDecisionRecord {
  const nowIso = new Date().toISOString();
  return {
    id: 'dec-worker-iso-1',
    inboxId: 'inbox-1',
    eventId: 'evt-1',
    source: 'github',
    threadKey: 'org/repo#42',
    actor: 'alice',
    eventType: 'github.issue.opened',
    eventOccurredAt: nowIso,
    level: 'prepare',
    summary: 'Investigate issue #42',
    reason: 'needs triage',
    question: null,
    options: [],
    recommendedIndex: null,
    answeredOption: null,
    status: 'dispatched',
    destination: 'web',
    workerSessionId: null,
    subscriptionId: null,
    triageRestored: false,
    rawUrl: 'https://github.com/org/repo/issues/42',
    trustLevel: 'triage',
    createdAt: nowIso,
    updatedAt: nowIso,
    ...overrides,
  };
}

function makeEvent(overrides: Partial<NormalizedEvent> = {}): NormalizedEvent {
  return {
    id: 'evt-1',
    source: 'github',
    type: 'github.issue.opened',
    dedupeKey: 'gh:org/repo#42:1',
    threadKey: 'org/repo#42',
    actor: { id: 'alice', login: 'alice' },
    trustLevel: 'triage',
    occurredAt: new Date().toISOString(),
    summary: 'Investigate issue #42',
    payload: { repo: 'org/repo' },
    ...overrides,
  };
}

describe('Router P0/P1 owner session reliability, memo eligibility, and alerts', () => {
  it('wraps owner session and worker session operations inside agents.withoutInitiator', async (t) => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-router-iso-'));
    const hub = applyHub({}, { inMemory: true, tickIntervalMs: 0 });
    hub.registerMemoEngine?.({
      checkDeliveryEligibility: () => ({ eligible: true }),
    });
    const db = openRouterDb({ inMemory: true });
    let isolatedDepth = 0;
    let withoutInitiatorCalls = 0;
    const isolatedOps: string[] = [];
    const assertIsolated = (op: string): void => {
      assert.ok(isolatedDepth > 0, `${op} must execute inside agents.withoutInitiator`);
      isolatedOps.push(op);
    };

    hub.registerWechatTransport({
      send: async () => ({ status: 'sent', deliveryId: 'del-1' }),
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
        controllerId: 'wxid_iso_owner',
      }),
    });

    const ctx: CordisRouterContext = {
      hub,
      on: () => () => {},
      agents: {
        withoutInitiator: async <T>(fn: () => Promise<T> | T): Promise<T> => {
          withoutInitiatorCalls += 1;
          isolatedDepth += 1;
          try {
            return await fn();
          } finally {
            isolatedDepth -= 1;
          }
        },
      },
      workspaceController: {
        create: async () => {
          assertIsolated('workspaceController.create');
          return { created: true, workspace: { workspaceId: 'ws-1' } };
        },
      },
      sessionController: {
        create: async ({ sessionId }) => {
          assertIsolated('sessionController.create');
          return { sessionId: sessionId ?? 'sess-iso-1' };
        },
        resolveAgent: async (sessionId) => {
          assertIsolated('sessionController.resolveAgent');
          return {
            agent: {
              id: sessionId,
              session: { id: sessionId },
              followup: () => {
                assertIsolated('agent.followup');
              },
              inject: () => {
                assertIsolated('agent.inject');
              },
              settleSilence: async () => {
                assertIsolated('agent.settleSilence');
              },
            },
          };
        },
        prompt: async () => {
          assertIsolated('sessionController.prompt');
          return { text: 'ignore' };
        },
      },
    };

    const router = createRouterRuntime({
      hub,
      db,
      ctx,
      homeDir,
      llm: null,
      ownerDebounceMs: 10,
    });
    t.after(() => {
      router.dispose();
      db.close();
      fs.rmSync(homeDir, { recursive: true, force: true });
    });

    const ownerSid = await router.ownerSession.ensureSession();
    assert.ok(ownerSid);

    const injected = await router.ownerSession.injectReceiptLines(['[微信已发出] 测试回执']);
    assert.equal(injected, true);

    const memoRes = await router.ownerSession.enqueueMemo(
      {
        memoId: 'memo-iso-1',
        chatId: 'wxid_iso_owner',
        title: '喝水提醒',
        basis: '提醒喝水',
      },
      'wxid_iso_owner',
    );
    assert.equal(memoRes?.status, 'skipped');

    const dispatched = await dispatchWorker({
      hub,
      ctx,
      event: makeEvent(),
      decision: makeDecision(),
      homeDir,
    });
    assert.equal(dispatched.delivered, true);

    const followedUp = await sendWorkerFollowup(ctx, dispatched.sessionId, '请继续跟进');
    assert.equal(followedUp, true);

    assert.ok(withoutInitiatorCalls >= 6);
    assert.equal(isolatedOps.includes('sessionController.create'), true);
    assert.equal(isolatedOps.includes('sessionController.resolveAgent'), true);
    assert.equal(isolatedOps.includes('sessionController.prompt'), true);
    assert.equal(isolatedOps.includes('agent.inject'), true);
    assert.equal(isolatedOps.includes('agent.settleSilence'), true);
    assert.equal(isolatedOps.includes('agent.followup'), true);
    assert.equal(DEFAULT_OWNER_PROMPT_TIMEOUT_MS, 90_000);
    assert.equal(DEFAULT_OWNER_TURN_WATCHDOG_MS, 180_000);
  });

  it('recovers once from agent initiator scope is disposed with the same requestId and never duplicates an already-started turn', async (t) => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-router-disposed-'));
    const hub = applyHub({}, { inMemory: true, tickIntervalMs: 0 });
    const db = openRouterDb({ inMemory: true });
    const listeners = new Map<string, Array<(...args: any[]) => any>>();
    const sentWechat: WechatSendInput[] = [];
    const promptCalls: Array<{ requestId: string; text: string }> = [];
    let resolveAgentCalls = 0;
    let promptAttempt = 0;
    let scenario: 'retry-succeed' | 'throw-after-start' = 'retry-succeed';

    const emitSessionEvent = (sessionId: string, event: Record<string, unknown>): void => {
      for (const listener of [...(listeners.get('session/event') ?? [])]) {
        listener({ id: sessionId }, event);
      }
    };

    hub.registerWechatTransport({
      send: async (input) => {
        sentWechat.push(input);
        return { status: 'sent', deliveryId: `del-${sentWechat.length}` };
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
        controllerId: 'wxid_owner',
      }),
    });

    const ctx: CordisRouterContext = {
      hub,
      logger: { warn: () => {} },
      on: (event, listener) => {
        const list = listeners.get(event) ?? [];
        list.push(listener);
        listeners.set(event, list);
        return () => {};
      },
      agents: {
        get: (sessionId) => ({ id: sessionId, session: { id: sessionId } }),
        withoutInitiator: async (fn) => fn(),
      },
      sessionController: {
        create: async ({ sessionId }) => ({ sessionId: sessionId ?? 'owner-sess-1' }),
        resolveAgent: async (sessionId) => {
          resolveAgentCalls += 1;
          return { agent: { id: sessionId, session: { id: sessionId } } };
        },
        prompt: async (input) => {
          promptAttempt += 1;
          const requestId = String(input.requestId ?? '');
          const text = ((input.content ?? []) as Array<{ text?: string }>)
            .map((p) => p.text ?? '')
            .join('\n');
          promptCalls.push({ requestId, text });
          if (scenario === 'retry-succeed') {
            if (promptAttempt === 1) {
              throw new Error('agent initiator scope is disposed');
            }
            return { text: '已恢复并收到你的消息' };
          }
          emitSessionEvent(String(input.sessionId), {
            type: 'turn/start',
            data: { turn: 7, requestId },
          });
          throw new Error('agent initiator scope is disposed');
        },
      },
    };

    const router = createRouterRuntime({
      hub,
      db,
      ctx,
      homeDir,
      llm: null,
      ownerDebounceMs: 10,
      ownerTurnWatchdogMs: 500,
    });
    t.after(() => {
      router.dispose();
      db.close();
      fs.rmSync(homeDir, { recursive: true, force: true });
    });

    router.ownerSession.enqueueMessage({
      session: 'wxid_owner',
      senderId: 'wxid_owner',
      text: '帮我记一下明早开会',
    });
    await router.ownerSession.flushPendingMessages();

    assert.equal(promptCalls.length, 2);
    assert.equal(promptCalls[0]!.requestId, promptCalls[1]!.requestId);
    assert.ok(resolveAgentCalls >= 1);
    assert.equal(sentWechat.length, 1);
    assert.equal(sentWechat[0]!.text, '已恢复并收到你的消息');

    scenario = 'throw-after-start';
    const callsBefore = promptCalls.length;
    const ownerSid = router.ownerSession.getSessionId()!;
    router.ownerSession.enqueueMessage({
      session: 'wxid_owner',
      senderId: 'wxid_owner',
      text: '第二条消息',
    });
    await router.ownerSession.flushPendingMessages();

    assert.equal(promptCalls.length, callsBefore + 1);
    emitSessionEvent(ownerSid, {
      type: 'assistant/message',
      data: { turn: 7, message: { content: [{ type: 'text', text: '没有重复提交' }] } },
    });
    emitSessionEvent(ownerSid, {
      type: 'turn/end',
      data: { turn: 7, reason: { kind: 'completed' } },
    });
    await delay(20);

    assert.equal(sentWechat.length, 2);
    assert.equal(sentWechat[1]!.text, '没有重复提交');
  });

  it('never silently drops ordinary owner messages after shift, retries with stable requestId, and alerts when permanently exhausted', async (t) => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-router-retry-'));
    const hub = applyHub({}, { inMemory: true, tickIntervalMs: 0 });
    const db = openRouterDb({ inMemory: true });
    const sentWechat: WechatSendInput[] = [];
    const warnings: string[] = [];
    const promptRequestIds: string[] = [];
    let failUntil = 2;
    let promptCount = 0;

    hub.registerWechatTransport({
      send: async (input) => {
        sentWechat.push(input);
        return { status: 'sent', deliveryId: `del-${sentWechat.length}` };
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
        controllerId: 'wxid_owner',
      }),
    });

    const ctx: CordisRouterContext = {
      hub,
      logger: {
        warn: (msg) => warnings.push(String(msg)),
      },
      on: () => () => {},
      sessionController: {
        create: async ({ sessionId }) => ({ sessionId: sessionId ?? 'owner-retry-1' }),
        resolveAgent: async (sessionId) => ({
          agent: { id: sessionId, session: { id: sessionId }, inject: () => {} },
        }),
        prompt: async (input) => {
          promptCount += 1;
          promptRequestIds.push(String(input.requestId ?? ''));
          if (promptCount <= failUntil) {
            throw new Error('temporary transport hiccup');
          }
          return { text: '重试后成功回复' };
        },
      },
    };

    const router = createRouterRuntime({
      hub,
      db,
      ctx,
      homeDir,
      llm: null,
      ownerDebounceMs: 10,
      ownerMaxMessageRetries: 2,
      ownerMessageRetryDelayMs: 25,
    });
    t.after(() => {
      router.dispose();
      db.close();
      fs.rmSync(homeDir, { recursive: true, force: true });
    });

    router.ownerSession.enqueueMessage({
      session: 'wxid_owner',
      senderId: 'wxid_owner',
      text: '别丢这条消息',
    });
    await delay(180);

    assert.equal(promptRequestIds.length, 3);
    assert.equal(promptRequestIds[0], promptRequestIds[1]);
    assert.equal(promptRequestIds[1], promptRequestIds[2]);
    assert.equal(sentWechat.length, 1);
    assert.equal(sentWechat[0]!.text, '重试后成功回复');

    promptCount = 0;
    failUntil = 10;
    promptRequestIds.length = 0;

    router.ownerSession.enqueueMessage({
      session: 'wxid_owner',
      senderId: 'wxid_owner',
      text: '持续失败会告警',
    });
    await delay(200);

    assert.equal(promptRequestIds.length, 3);
    assert.equal(promptRequestIds[0], promptRequestIds[1]);
    assert.equal(promptRequestIds[1], promptRequestIds[2]);
    assert.equal(warnings.some((w) => w.includes('permanently failed')), true);
    const failedAlert = sentWechat.find((s) => String(s.text).includes('私聊消息暂未送达助理会话'));
    assert.ok(failedAlert);
    assert.equal(String(failedAlert.text).includes('持续失败会告警'), false);
    assert.equal(String(failedAlert.text).includes('temporary transport hiccup'), false);
  });

  it('unblocks wedged memo turns via activeTurn watchdog and pumps subsequent queued owner messages', async (t) => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-router-watchdog-'));
    const hub = applyHub({}, { inMemory: true, tickIntervalMs: 0 });
    hub.registerMemoEngine?.({
      checkDeliveryEligibility: () => ({ eligible: true }),
    });
    const db = openRouterDb({ inMemory: true });
    const sentWechat: WechatSendInput[] = [];
    let promptCalls = 0;

    hub.registerWechatTransport({
      send: async (input) => {
        sentWechat.push(input);
        return { status: 'sent', deliveryId: `del-${sentWechat.length}` };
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
        controllerId: 'wxid_owner',
      }),
    });

    const ctx: CordisRouterContext = {
      hub,
      logger: { warn: () => {} },
      on: () => () => {},
      sessionController: {
        create: async ({ sessionId }) => ({ sessionId: sessionId ?? 'owner-watchdog-1' }),
        resolveAgent: async (sessionId) => ({
          agent: { id: sessionId, session: { id: sessionId } },
        }),
        prompt: async () => {
          promptCalls += 1;
          if (promptCalls === 1) {
            return {};
          }
          return { text: '后续消息正常处理' };
        },
      },
    };

    const router = createRouterRuntime({
      hub,
      db,
      ctx,
      homeDir,
      llm: null,
      ownerDebounceMs: 10,
      ownerTurnWatchdogMs: 50,
    });
    t.after(() => {
      router.dispose();
      db.close();
      fs.rmSync(homeDir, { recursive: true, force: true });
    });

    const memoPromise = router.ownerSession.enqueueMemo(
      {
        memoId: 'memo-stuck-1',
        chatId: 'wxid_owner',
        title: '卡住的提醒',
        basis: '测试 turn/end 丢失',
      },
      'wxid_owner',
    );

    await delay(15);
    assert.ok(router.ownerSession.getActiveRunId());

    router.ownerSession.enqueueMessage({
      session: 'wxid_owner',
      senderId: 'wxid_owner',
      text: '还在吗？',
    });

    const memoRes = await memoPromise;
    assert.equal(memoRes?.status, 'failed');
    assert.equal(memoRes?.detail, 'owner_turn_watchdog_timeout');

    await delay(40);
    assert.equal(router.ownerSession.getActiveRunId(), null);
    assert.equal(sentWechat.length, 1);
    assert.equal(sentWechat[0]!.text, '后续消息正常处理');
  });

  it('prevents concurrent web UI turns from hijacking a running memo turn via strict turnNumber matching', async (t) => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-router-turn-match-'));
    const hub = applyHub({}, { inMemory: true, tickIntervalMs: 0 });
    hub.registerMemoEngine?.({
      checkDeliveryEligibility: () => ({ eligible: true }),
    });
    const db = openRouterDb({ inMemory: true });
    const listeners = new Map<string, Array<(...args: any[]) => any>>();
    const sentWechat: WechatSendInput[] = [];

    const emitSessionEvent = (sessionId: string, event: Record<string, unknown>): void => {
      for (const listener of [...(listeners.get('session/event') ?? [])]) {
        listener({ id: sessionId }, event);
      }
    };

    hub.registerWechatTransport({
      send: async (input) => {
        sentWechat.push(input);
        return { status: 'sent', deliveryId: `del-${sentWechat.length}` };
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
        controllerId: 'wxid_owner',
      }),
    });

    let memoRequestId = '';
    const ctx: CordisRouterContext = {
      hub,
      on: (event, listener) => {
        const list = listeners.get(event) ?? [];
        list.push(listener);
        listeners.set(event, list);
        return () => {};
      },
      sessionController: {
        create: async ({ sessionId }) => ({ sessionId: sessionId ?? 'owner-turn-1' }),
        resolveAgent: async (sessionId) => ({
          agent: { id: sessionId, session: { id: sessionId } },
        }),
        prompt: async (input) => {
          memoRequestId = String(input.requestId ?? '');
          return {};
        },
      },
    };

    const router = createRouterRuntime({
      hub,
      db,
      ctx,
      homeDir,
      llm: null,
      ownerDebounceMs: 10,
    });
    t.after(() => {
      router.dispose();
      db.close();
      fs.rmSync(homeDir, { recursive: true, force: true });
    });

    const sid = (await router.ownerSession.ensureSession())!;

    emitSessionEvent(sid, { type: 'turn/start', data: { turn: 1 } });

    const memoPromise = router.ownerSession.enqueueMemo(
      {
        memoId: 'memo-concurrent-1',
        chatId: 'wxid_owner',
        title: '喝水提醒',
        basis: '该喝水了',
      },
      'wxid_owner',
    );
    await delay(20);

    emitSessionEvent(sid, {
      type: 'assistant/message',
      data: { turn: 1, message: { content: [{ type: 'text', text: '网页端旧回合输出' }] } },
    });
    emitSessionEvent(sid, {
      type: 'turn/end',
      data: { turn: 1, reason: { kind: 'completed' } },
    });

    emitSessionEvent(sid, { type: 'turn/start', data: { turn: 2, requestId: memoRequestId } });

    emitSessionEvent(sid, { type: 'turn/start', data: { turn: 3 } });
    emitSessionEvent(sid, {
      type: 'assistant/message',
      data: { turn: 3, message: { content: [{ type: 'text', text: '网页端并发插队输出' }] } },
    });
    emitSessionEvent(sid, {
      type: 'turn/end',
      data: { turn: 3, reason: { kind: 'completed' } },
    });

    assert.equal(sentWechat.length, 0);

    emitSessionEvent(sid, {
      type: 'assistant/message',
      data: { turn: 2, message: { content: [{ type: 'text', text: '到点啦，记得喝口水。' }] } },
    });
    emitSessionEvent(sid, {
      type: 'turn/end',
      data: { turn: 2, reason: { kind: 'completed' } },
    });

    const memoRes = await memoPromise;
    assert.equal(memoRes?.status, 'queued');
    assert.equal(sentWechat.length, 1);
    assert.equal(sentWechat[0]!.text, '到点啦，记得喝口水。');
  });

  it('scopes recurring memo idempotencyKey and reply cache, enforces pre-send eligibility skip, and handles uncertain send without retrying', async (t) => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-router-memo-elig-'));
    const hub = applyHub({}, { inMemory: true, tickIntervalMs: 0 });
    const db = openRouterDb({ inMemory: true });
    const sentWechat: WechatSendInput[] = [];
    let promptCalls = 0;
    let sendBehavior: (input: WechatSendInput) => WechatSendResult = () => ({ status: 'sent' });
    let eligibilityResult: MemoEligibilityResult = { eligible: true };
    let flipEligibilityDuringPrompt = false;

    hub.registerMemoEngine?.({
      checkDeliveryEligibility: () => eligibilityResult,
    });

    hub.registerWechatTransport({
      send: async (input) => {
        sentWechat.push(input);
        return sendBehavior(input);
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
        controllerId: 'wxid_owner',
      }),
    });

    const ctx: CordisRouterContext = {
      hub,
      on: () => () => {},
      sessionController: {
        create: async ({ sessionId }) => ({ sessionId: sessionId ?? 'owner-memo-elig-1' }),
        resolveAgent: async (sessionId) => ({
          agent: { id: sessionId, session: { id: sessionId } },
        }),
        prompt: async () => {
          promptCalls += 1;
          if (flipEligibilityDuringPrompt) {
            eligibilityResult = {
              eligible: false,
              reasonCode: 'plan_paused',
              detail: 'plan paused by owner',
            };
          }
          return { text: `第 ${promptCalls} 次喝水提醒` };
        },
      },
    };

    const router = createRouterRuntime({
      hub,
      db,
      ctx,
      homeDir,
      llm: null,
      ownerDebounceMs: 10,
    });
    t.after(() => {
      router.dispose();
      db.close();
      fs.rmSync(homeDir, { recursive: true, force: true });
    });

    sendBehavior = () => ({ status: 'failed', detail: 'gui_busy' });
    const occ1 = await router.ownerSession.enqueueMemo(
      {
        memoId: 'memo-occ-1',
        planId: 'plan-water',
        occurrenceSeq: 1,
        planRevision: 1,
        idempotencyKey: 'plan:plan-water:occ:1',
        chatId: 'wxid_owner',
        title: '喝水',
        basis: '每小时喝水',
      },
      'wxid_owner',
    );
    assert.equal(occ1?.status, 'failed');
    assert.deepEqual(
      JSON.parse(db.getMeta('owner_memo_reply:plan:plan-water:occ:1:rev:1') ?? 'null'),
      {
        text: '第 1 次喝水提醒',
        ownerId: 'wxid_owner',
        ownerRevision: null,
      },
    );
    assert.equal(sentWechat[0]!.idempotencyKey, 'plan:plan-water:occ:1:rev:1');
    assert.deepEqual(sentWechat[0]!.memoRef, {
      memoId: 'memo-occ-1',
      planId: 'plan-water',
      occurrenceSeq: 1,
      planRevision: 1,
      expiresAt: null,
      ownerRevision: null,
    });

    sendBehavior = () => ({ status: 'sent' });
    const occ2 = await router.ownerSession.enqueueMemo(
      {
        memoId: 'memo-occ-2',
        planId: 'plan-water',
        occurrenceSeq: 2,
        planRevision: 1,
        idempotencyKey: 'plan:plan-water:occ:2',
        chatId: 'wxid_owner',
        title: '喝水',
        basis: '每小时喝水',
      },
      'wxid_owner',
    );
    assert.equal(occ2?.status, 'queued');
    assert.equal(promptCalls, 2);
    assert.equal(sentWechat[1]!.idempotencyKey, 'plan:plan-water:occ:2:rev:1');
    assert.equal(sentWechat[1]!.text, '第 2 次喝水提醒');
    assert.equal(db.getMeta('owner_memo_reply:plan:plan-water:occ:2:rev:1'), '');
    assert.deepEqual(
      JSON.parse(db.getMeta('owner_memo_reply:plan:plan-water:occ:1:rev:1') ?? 'null'),
      {
        text: '第 1 次喝水提醒',
        ownerId: 'wxid_owner',
        ownerRevision: null,
      },
    );

    eligibilityResult = { eligible: true };
    flipEligibilityDuringPrompt = true;
    const sendsBeforeSkip = sentWechat.length;
    const occ3 = await router.ownerSession.enqueueMemo(
      {
        memoId: 'memo-occ-3',
        planId: 'plan-water',
        occurrenceSeq: 3,
        planRevision: 1,
        idempotencyKey: 'plan:plan-water:occ:3',
        chatId: 'wxid_owner',
        title: '喝水',
        basis: '每小时喝水',
      },
      'wxid_owner',
    );
    assert.equal(occ3?.status, 'skipped');
    assert.equal(occ3?.detail, 'plan_paused');
    assert.equal(sentWechat.length, sendsBeforeSkip);
    assert.equal(db.getMeta('owner_memo_reply:plan:plan-water:occ:3:rev:1'), '');

    flipEligibilityDuringPrompt = false;
    eligibilityResult = { eligible: true };
    sendBehavior = () => ({ status: 'uncertain', detail: 'gui_ambiguous_after_enter' });
    const occ4 = await router.ownerSession.enqueueMemo(
      {
        memoId: 'memo-occ-4',
        planId: 'plan-water',
        occurrenceSeq: 4,
        planRevision: 1,
        idempotencyKey: 'plan:plan-water:occ:4',
        chatId: 'wxid_owner',
        title: '喝水',
        basis: '每小时喝水',
      },
      'wxid_owner',
    );
    assert.equal(occ4?.status, 'uncertain');
    assert.equal(occ4?.detail, 'gui_ambiguous_after_enter');
    assert.equal(db.getMeta('owner_memo_reply:plan:plan-water:occ:4:rev:1'), '');

    const promptsBeforeRetry = promptCalls;
    const sendsBeforeRetry = sentWechat.length;
    const occ4Retry = await router.ownerSession.enqueueMemo(
      {
        memoId: 'memo-occ-4',
        planId: 'plan-water',
        occurrenceSeq: 4,
        planRevision: 1,
        idempotencyKey: 'plan:plan-water:occ:4',
        chatId: 'wxid_owner',
        title: '喝水',
        basis: '每小时喝水',
      },
      'wxid_owner',
    );
    assert.equal(occ4Retry?.status, 'uncertain');
    assert.equal(occ4Retry?.detail, 'already_uncertain');
    assert.equal(promptCalls, promptsBeforeRetry);
    assert.equal(sentWechat.length, sendsBeforeRetry);
  });

  it('settles memo ignore turns via agent.settleSilence and admits new memo tools on ordinary turns while denying tools during memo turns', async (t) => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-router-memo-tools-'));
    const hub = applyHub({}, { inMemory: true, tickIntervalMs: 0 });
    hub.registerMemoEngine?.({
      checkDeliveryEligibility: () => ({ eligible: true }),
    });
    const db = openRouterDb({ inMemory: true });
    const sentWechat: WechatSendInput[] = [];
    let settleSilenceCalls = 0;
    type ToolGuard = (
      exec: { agent: { id: string }; name: string; callId: string },
      next: () => Promise<{ kind: string; reason?: string }>,
    ) => Promise<{ kind: string; reason?: string }>;
    let toolGuard: ToolGuard | null = null;
    let memoTurnToolKind = '';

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
        controllerId: 'wxid_owner',
      }),
    });

    const ctx: CordisRouterContext = {
      hub,
      on: (event, listener) => {
        if (event === 'tools/pre-execute') {
          toolGuard = listener as ToolGuard;
        }
        return () => {};
      },
      sessionController: {
        create: async ({ sessionId }) => ({ sessionId: sessionId ?? 'owner-memo-tools-1' }),
        resolveAgent: async (sessionId) => ({
          agent: {
            id: sessionId,
            session: { id: sessionId },
            settleSilence: async () => {
              settleSilenceCalls += 1;
            },
          },
        }),
        prompt: async (input) => {
          const sid = String(input.sessionId);
          const verdict = await toolGuard!(
            { agent: { id: sid }, name: 'watcher_memo_record_done', callId: 'call-memo-deny' },
            async () => ({ kind: 'allow' }),
          );
          memoTurnToolKind = verdict.kind;
          return { text: 'ignore' };
        },
      },
    };

    const router = createRouterRuntime({
      hub,
      db,
      ctx,
      homeDir,
      llm: null,
      ownerDebounceMs: 10,
    });
    t.after(() => {
      router.dispose();
      db.close();
      fs.rmSync(homeDir, { recursive: true, force: true });
    });

    const memoRes = await router.ownerSession.enqueueMemo(
      {
        memoId: 'memo-ignore-1',
        chatId: 'wxid_owner',
        title: '喝水提醒',
        basis: '已喝过则忽略',
      },
      'wxid_owner',
    );
    assert.equal(memoRes?.status, 'skipped');
    assert.equal(sentWechat.length, 0);
    assert.equal(settleSilenceCalls, 1);
    assert.equal(memoTurnToolKind, 'deny');

    const sid = router.ownerSession.getSessionId()!;
    const doneVerdict = await toolGuard!(
      {
        agent: { id: sid },
        name: 'watcher_memo_record_done',
        callId: 'call-done-allow',
        arguments: { planId: 'plan-1', roomKey: 'wechat:wxid_owner' },
      } as { agent: { id: string }; name: string; callId: string },
      async () => ({ kind: 'ask' }),
    );
    assert.equal(doneVerdict.kind, 'allow');

    const planVerdict = await toolGuard!(
      {
        agent: { id: sid },
        name: 'watcher_memo_plan_update',
        callId: 'call-plan-allow',
        arguments: { planId: 'plan-1', action: 'pause', roomKey: 'wechat:wxid_owner' },
      } as { agent: { id: string }; name: string; callId: string },
      async () => ({ kind: 'ask' }),
    );
    assert.equal(planVerdict.kind, 'allow');
  });

  it('binds and refreshes boundRoomKey on owner_session principal once ownerChatId becomes known', async (t) => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-router-bound-room-'));
    const hub = applyHub({}, { inMemory: true, tickIntervalMs: 0 });
    const db = openRouterDb({ inMemory: true });
    let controllerId = '';

    hub.registerWechatTransport({
      send: async () => ({ status: 'sent' }),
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
        ...(controllerId ? { controllerId } : {}),
      }),
    });

    const ctx: CordisRouterContext = {
      hub,
      on: () => () => {},
      sessionController: {
        create: async ({ sessionId }) => ({ sessionId: sessionId ?? 'owner-bound-1' }),
        resolveAgent: async (sessionId) => ({
          agent: { id: sessionId, session: { id: sessionId } },
        }),
        prompt: async () => ({ text: '好' }),
      },
    };

    const router = createRouterRuntime({
      hub,
      db,
      ctx,
      homeDir,
      llm: null,
      ownerDebounceMs: 10,
    });
    t.after(() => {
      router.dispose();
      db.close();
      fs.rmSync(homeDir, { recursive: true, force: true });
    });

    const sid = (await router.ownerSession.ensureSession())!;
    assert.equal(hub.getSessionPrincipal?.(sid)?.boundRoomKey, undefined);

    controllerId = 'wxid_viki_real';
    await router.ownerSession.refreshOwnerChatId();
    assert.equal(hub.getSessionPrincipal?.(sid)?.boundRoomKey, 'wechat:wxid_viki_real');

    await hub.dispatchAdminWechatMessage?.({
      session: 'wxid_viki_updated',
      senderId: 'wxid_viki_updated',
      text: '列表',
    });
    assert.equal(hub.getSessionPrincipal?.(sid)?.boundRoomKey, 'wechat:wxid_viki_updated');
  });

  it('delivers owner alerts via registerOwnerAlertHandler with silent receipt injection, deduplication, and burst throttling', async (t) => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-router-alerts-'));
    const hub = applyHub({}, { inMemory: true, tickIntervalMs: 0 });
    const db = openRouterDb({ inMemory: true });
    const sentWechat: WechatSendInput[] = [];
    const injectedReceipts: string[] = [];
    let nowMs = Date.parse('2026-12-16T08:00:00Z');

    hub.registerWechatTransport({
      send: async (input) => {
        sentWechat.push(input);
        return { status: 'sent', deliveryId: `del-${sentWechat.length}` };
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
        controllerId: 'wxid_owner',
      }),
    });

    const ctx: CordisRouterContext = {
      hub,
      logger: { warn: () => {} },
      on: () => () => {},
      sessionController: {
        create: async ({ sessionId }) => ({ sessionId: sessionId ?? 'owner-alert-1' }),
        resolveAgent: async (sessionId) => ({
          agent: {
            id: sessionId,
            session: { id: sessionId },
            inject: (msg: unknown) => {
              const parts = ((msg as { content?: Array<{ text?: string }> }).content ?? []);
              injectedReceipts.push(parts.map((p) => p.text ?? '').join('\n'));
            },
          },
        }),
      },
    };

    const router = createRouterRuntime({
      hub,
      db,
      ctx,
      homeDir,
      llm: null,
      now: () => new Date(nowMs),
      ownerAlertDedupeWindowMs: 10 * 60_000,
      ownerAlertBurstWindowMs: 5 * 60_000,
      ownerAlertBurstLimit: 2,
    });
    t.after(() => {
      router.dispose();
      db.close();
      fs.rmSync(homeDir, { recursive: true, force: true });
    });

    const alert1: HubOwnerAlertInput = {
      source: 'trigger-memo',
      severity: 'warn',
      code: 'memo_uncertain',
      title: '提醒发送结果不确定',
      message: '「吃药提醒」在微信界面发送超时，请核对是否已收到。',
      memoId: 'memo-1',
      dedupeKey: 'memo-uncertain:memo-1',
    };

    const firstDelivered = await hub.emitOwnerAlert?.(alert1);
    assert.equal(firstDelivered, true);
    assert.equal(sentWechat.length, 1);
    assert.equal(sentWechat[0]!.chatId, 'wxid_owner');
    assert.match(String(sentWechat[0]!.text), /提醒发送结果不确定/);
    assert.match(String(sentWechat[0]!.text), /吃药提醒/);
    assert.equal(
      injectedReceipts.some((line) => line.includes('[微信已发出]') && line.includes('吃药提醒')),
      true,
    );

    const dupDelivered = await hub.emitOwnerAlert?.(alert1);
    assert.equal(dupDelivered, false);
    assert.equal(sentWechat.length, 1);

    const secondDelivered = await hub.emitOwnerAlert?.({
      source: 'trigger-memo',
      severity: 'error',
      code: 'memo_expired',
      title: '重要提醒错过时间窗口',
      message: '「交接清单」未能按时发出。',
      memoId: 'memo-2',
      dedupeKey: 'memo-expired:memo-2',
    });
    assert.equal(secondDelivered, true);
    assert.equal(sentWechat.length, 2);

    const burstThrottled = await hub.emitOwnerAlert?.({
      source: 'trigger-memo',
      severity: 'warn',
      code: 'memo_expired',
      title: '第三条告警应被限流',
      message: '超过突发上限',
      dedupeKey: 'memo-expired:memo-3',
    });
    assert.equal(burstThrottled, false);
    assert.equal(sentWechat.length, 2);

    nowMs += 11 * 60_000;
    const afterWindowDelivered = await hub.emitOwnerAlert?.(alert1);
    assert.equal(afterWindowDelivered, true);
    assert.equal(sentWechat.length, 3);
  });

  it('enforces verified controllerId-only owner alerts without leaking to project groups, never injects receipt on staged, reserves burst slots synchronously, and clears stale boundRoomKey', async (t) => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-router-p0-04-'));
    const hub = applyHub({}, { inMemory: true, tickIntervalMs: 0 });
    const db = openRouterDb({ inMemory: true });
    const sentWechat: WechatSendInput[] = [];
    const injectedReceipts: string[] = [];
    const warnings: string[] = [];
    let controllerId: string | undefined = 'wxid_verified_owner';
    let statusThrows = false;
    let sendStatus: WechatSendResult['status'] = 'sent';
    let statusDelayMs = 0;

    hub.registerWechatTransport({
      send: async (input) => {
        sentWechat.push(input);
        return { status: sendStatus, deliveryId: `del-${sentWechat.length}` };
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
      status: async () => {
        if (statusDelayMs > 0) {
          await delay(statusDelayMs);
        }
        if (statusThrows) {
          throw new Error('transport status failed');
        }
        return {
          ok: true,
          mode: 'cordis',
          healthy: true,
          ...(controllerId !== undefined ? { controllerId } : {}),
        };
      },
    });

    const ctx: CordisRouterContext = {
      hub,
      logger: { warn: (msg) => warnings.push(String(msg)) },
      on: () => () => {},
      sessionController: {
        create: async ({ sessionId }) => ({ sessionId: sessionId ?? 'owner-p0-04' }),
        resolveAgent: async (sessionId) => ({
          agent: {
            id: sessionId,
            session: { id: sessionId },
            inject: (msg: unknown) => {
              const parts = ((msg as { content?: Array<{ text?: string }> }).content ?? []);
              injectedReceipts.push(parts.map((p) => p.text ?? '').join('\n'));
            },
          },
        }),
      },
    };

    const router = createRouterRuntime({
      hub,
      db,
      ctx,
      homeDir,
      llm: null,
      initialPolicy: { wechatTarget: 'project-team@chatroom' },
      ownerAlertBurstLimit: 2,
      ownerAlertBurstWindowMs: 5 * 60_000,
      ownerAlertDedupeWindowMs: 10 * 60_000,
    });
    t.after(() => {
      router.dispose();
      db.close();
      fs.rmSync(homeDir, { recursive: true, force: true });
    });

    const sid = (await router.ownerSession.ensureSession())!;
    assert.equal(hub.getSessionPrincipal?.(sid)?.boundRoomKey, 'wechat:wxid_verified_owner');

    const deliveredToOwner = await hub.emitOwnerAlert?.({
      source: 'router',
      severity: 'error',
      code: 'owner_message_failed',
      title: '私聊消息暂未送达助理会话',
      message: '有一条微信私聊消息处理失败，已重试仍未成功，请稍后再发或检查后台日志。',
      dedupeKey: 'p0-04-owner-only',
    });
    assert.equal(deliveredToOwner, true);
    assert.equal(sentWechat.length, 1);
    assert.equal(sentWechat[0]!.chatId, 'wxid_verified_owner');
    assert.notEqual(sentWechat[0]!.chatId, 'project-team@chatroom');
    assert.equal(injectedReceipts.length, 1);

    sendStatus = 'staged';
    const stagedAlert = await hub.emitOwnerAlert?.({
      source: 'router',
      severity: 'warn',
      code: 'staged_alert',
      title: '草稿态告警',
      message: '不应注入已发送回执',
      dedupeKey: 'p0-04-staged',
    });
    assert.equal(stagedAlert, false);
    assert.equal(sentWechat.length, 2);
    assert.equal(injectedReceipts.length, 1);

    sendStatus = 'sent';
    controllerId = '123456@chatroom';
    const chatroomControllerAlert = await hub.emitOwnerAlert?.({
      source: 'router',
      severity: 'error',
      code: 'invalid_controller',
      title: '群聊不可作主人',
      message: '应拒绝外发',
      dedupeKey: 'p0-04-chatroom-ctrl',
    });
    assert.equal(chatroomControllerAlert, false);
    assert.equal(sentWechat.length, 2);

    await router.ownerSession.refreshOwnerChatId();
    assert.equal(hub.getSessionPrincipal?.(sid)?.boundRoomKey, undefined);

    controllerId = 'wxid_new_owner';
    await router.ownerSession.refreshOwnerChatId();
    assert.equal(hub.getSessionPrincipal?.(sid)?.boundRoomKey, 'wechat:wxid_new_owner');

    statusThrows = true;
    await router.ownerSession.refreshOwnerChatId();
    assert.equal(hub.getSessionPrincipal?.(sid)?.boundRoomKey, undefined);

    statusThrows = false;
    statusDelayMs = 25;
    const concurrentResults = await Promise.all([
      hub.emitOwnerAlert?.({
        source: 'router',
        severity: 'warn',
        code: 'burst_1',
        title: '并发告警 1',
        message: '第 1 条',
        dedupeKey: 'p1-11-burst-1',
      }),
      hub.emitOwnerAlert?.({
        source: 'router',
        severity: 'warn',
        code: 'burst_2',
        title: '并发告警 2',
        message: '第 2 条',
        dedupeKey: 'p1-11-burst-2',
      }),
      hub.emitOwnerAlert?.({
        source: 'router',
        severity: 'warn',
        code: 'burst_3',
        title: '并发告警 3',
        message: '第 3 条',
        dedupeKey: 'p1-11-burst-3',
      }),
    ]);
    assert.deepEqual(concurrentResults, [true, false, false]);
    assert.equal(sentWechat.length, 3);
    assert.equal(sentWechat[2]!.chatId, 'wxid_new_owner');
    assert.equal(warnings.some((w) => w.includes('owner alert throttled')), true);
  });

  it('fails closed on missing, throwing, undefined, or ineligible Hub memo eligibility checks (P0-03)', async (t) => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-router-p0-03-'));
    const hub = applyHub({}, { inMemory: true, tickIntervalMs: 0 });
    const db = openRouterDb({ inMemory: true });
    const sentWechat: WechatSendInput[] = [];
    let promptCalls = 0;

    hub.registerWechatTransport({
      send: async (input) => {
        sentWechat.push(input);
        return { status: 'sent', deliveryId: `del-${sentWechat.length}` };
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
        controllerId: 'wxid_owner',
      }),
    });

    const ctx: CordisRouterContext = {
      hub,
      logger: { warn: () => {} },
      on: () => () => {},
      sessionController: {
        create: async ({ sessionId }) => ({ sessionId: sessionId ?? 'owner-p0-03' }),
        resolveAgent: async (sessionId) => ({
          agent: { id: sessionId, session: { id: sessionId } },
        }),
        prompt: async () => {
          promptCalls += 1;
          return { text: '不应该被发送的提醒' };
        },
      },
    };

    const router = createRouterRuntime({
      hub,
      db,
      ctx,
      homeDir,
      llm: null,
      ownerDebounceMs: 10,
    });
    t.after(() => {
      router.dispose();
      db.close();
      fs.rmSync(homeDir, { recursive: true, force: true });
    });

    const notFoundRes = await router.ownerSession.enqueueMemo(
      {
        memoId: 'memo-missing-in-db',
        chatId: 'wxid_owner',
        title: '不存在的便签',
        basis: '无记录应拒绝',
      },
      'wxid_owner',
    );
    assert.equal(notFoundRes?.status, 'skipped');
    assert.equal(notFoundRes?.detail, 'memo_not_found');
    assert.equal(promptCalls, 0);
    assert.equal(sentWechat.length, 0);

    const originalCheck = hub.checkMemoDeliveryEligibility;
    let mode: 'throw' | 'undefined' | 'throw-presend' | 'missing' = 'throw';
    let checkCalls = 0;

    (hub as { checkMemoDeliveryEligibility?: typeof originalCheck }).checkMemoDeliveryEligibility = (
      ...args
    ) => {
      checkCalls += 1;
      if (mode === 'throw') {
        throw new Error('sqlite busy');
      }
      if (mode === 'undefined') {
        return undefined as unknown as MemoEligibilityResult;
      }
      if (mode === 'throw-presend') {
        if (checkCalls === 1) return { eligible: true };
        throw new Error('hub reloading right before send');
      }
      return originalCheck!.apply(hub, args);
    };

    const throwRes = await router.ownerSession.enqueueMemo(
      {
        memoId: 'memo-throw-1',
        chatId: 'wxid_owner',
        title: '检查抛错',
        basis: '测试失败关闭',
      },
      'wxid_owner',
    );
    assert.equal(throwRes?.status, 'failed');
    assert.equal(throwRes?.detail, 'eligibility_check_unavailable');
    assert.equal(promptCalls, 0);
    assert.equal(sentWechat.length, 0);

    mode = 'undefined';
    const undefRes = await router.ownerSession.enqueueMemo(
      {
        memoId: 'memo-undef-1',
        chatId: 'wxid_owner',
        title: '检查返回空',
        basis: '测试失败关闭',
      },
      'wxid_owner',
    );
    assert.equal(undefRes?.status, 'failed');
    assert.equal(undefRes?.detail, 'eligibility_check_unavailable');
    assert.equal(promptCalls, 0);
    assert.equal(sentWechat.length, 0);

    mode = 'throw-presend';
    checkCalls = 0;
    const preSendThrowRes = await router.ownerSession.enqueueMemo(
      {
        memoId: 'memo-presend-throw-1',
        chatId: 'wxid_owner',
        title: '发前检查抛错',
        basis: '测试发前失败关闭',
      },
      'wxid_owner',
    );
    assert.equal(preSendThrowRes?.status, 'failed');
    assert.equal(preSendThrowRes?.detail, 'eligibility_check_unavailable');
    assert.equal(promptCalls, 1);
    assert.equal(sentWechat.length, 0);
    assert.deepEqual(JSON.parse(db.getMeta('owner_memo_reply:memo-presend-throw-1') ?? 'null'), {
      text: '不应该被发送的提醒',
      ownerId: 'wxid_owner',
      ownerRevision: null,
    });

    (hub as { checkMemoDeliveryEligibility?: typeof originalCheck }).checkMemoDeliveryEligibility =
      undefined;
    const missingFnRes = await router.ownerSession.enqueueMemo(
      {
        memoId: 'memo-missing-fn-1',
        chatId: 'wxid_owner',
        title: '缺失检查函数',
        basis: '测试失败关闭',
      },
      'wxid_owner',
    );
    assert.equal(missingFnRes?.status, 'failed');
    assert.equal(missingFnRes?.detail, 'eligibility_check_unavailable');
    assert.equal(sentWechat.length, 0);
  });

  it('forwards structured memoRef to transport.send and keeps reused custom creation keys isolated per memoId (P0-06 & P0-02)', async (t) => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-router-p0-06-'));
    const hub = applyHub({}, { inMemory: true, tickIntervalMs: 0 });
    hub.registerMemoEngine?.({
      checkDeliveryEligibility: () => ({ eligible: true }),
    });
    const db = openRouterDb({ inMemory: true });
    const sentWechat: WechatSendInput[] = [];
    let promptCount = 0;

    hub.registerWechatTransport({
      send: async (input) => {
        sentWechat.push(input);
        return { status: 'sent', deliveryId: `del-${sentWechat.length}` };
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
        controllerId: 'wxid_owner',
      }),
    });

    const ctx: CordisRouterContext = {
      hub,
      on: () => () => {},
      sessionController: {
        create: async ({ sessionId }) => ({ sessionId: sessionId ?? 'owner-p0-06' }),
        resolveAgent: async (sessionId) => ({
          agent: { id: sessionId, session: { id: sessionId } },
        }),
        prompt: async () => {
          promptCount += 1;
          return { text: `结构化提醒 #${promptCount}` };
        },
      },
    };

    const router = createRouterRuntime({
      hub,
      db,
      ctx,
      homeDir,
      llm: null,
      ownerDebounceMs: 10,
    });
    t.after(() => {
      router.dispose();
      db.close();
      fs.rmSync(homeDir, { recursive: true, force: true });
    });

    const resA = await router.ownerSession.enqueueMemo(
      {
        memoId: 'memo-a',
        planId: 'plan-hydration',
        occurrenceSeq: 5,
        planRevision: 3,
        expiresAt: '2026-12-16T15:00:00.000Z',
        idempotencyKey: 'plan:plan-hydration:occ:5',
        chatId: 'wxid_owner',
        title: '喝水提醒',
        basis: '每小时喝水',
      },
      'wxid_owner',
    );
    assert.equal(resA?.status, 'queued');
    assert.equal(sentWechat[0]?.idempotencyKey, 'plan:plan-hydration:occ:5:rev:3');
    assert.deepEqual(sentWechat[0]?.memoRef, {
      memoId: 'memo-a',
      planId: 'plan-hydration',
      occurrenceSeq: 5,
      planRevision: 3,
      expiresAt: '2026-12-16T15:00:00.000Z',
      ownerRevision: null,
    });

    const firstCustom = await router.ownerSession.enqueueMemo(
      {
        memoId: 'memo-custom-1',
        idempotencyKey: 'water',
        expiresAt: '2026-12-16T16:00:00.000Z',
        chatId: 'wxid_owner',
        title: '第一次喝水',
        basis: '喝水',
      },
      'wxid_owner',
    );
    assert.equal(firstCustom?.status, 'queued');

    const secondCustom = await router.ownerSession.enqueueMemo(
      {
        memoId: 'memo-custom-2',
        idempotencyKey: 'water',
        expiresAt: '2026-12-16T18:00:00.000Z',
        chatId: 'wxid_owner',
        title: '第二次喝水',
        basis: '喝水',
      },
      'wxid_owner',
    );
    assert.equal(secondCustom?.status, 'queued');
    assert.equal(sentWechat.length, 3);
    assert.equal(sentWechat[1]?.idempotencyKey, 'memo-nudge:memo-custom-1');
    assert.equal(sentWechat[2]?.idempotencyKey, 'memo-nudge:memo-custom-2');
    assert.deepEqual(sentWechat[2]?.memoRef, {
      memoId: 'memo-custom-2',
      planId: null,
      occurrenceSeq: null,
      planRevision: null,
      expiresAt: '2026-12-16T18:00:00.000Z',
      ownerRevision: null,
    });
  });

  it('splits write memo tools out of OWNER_SAFE_READ_TOOLS, respects upper-layer deny, and requires confirmation for cancel_series, cross-room, and subagents (P1-14)', async (t) => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-router-p1-14-'));
    const hub = applyHub({}, { inMemory: true, tickIntervalMs: 0 });
    const db = openRouterDb({ inMemory: true });
    type ToolGuard = (
      exec: {
        agent: { id: string; session?: Record<string, unknown> };
        name: string;
        callId: string;
        arguments?: Record<string, unknown>;
      },
      next: () => Promise<{ kind: string; reason?: string }>,
    ) => Promise<{ kind: string; reason?: string }>;
    let toolGuard: ToolGuard | null = null;

    hub.registerWechatTransport({
      send: async () => ({ status: 'sent' }),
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
        controllerId: 'wxid_owner',
      }),
    });

    const ctx: CordisRouterContext = {
      hub,
      on: (event, listener) => {
        if (event === 'tools/pre-execute') {
          toolGuard = listener as ToolGuard;
        }
        return () => {};
      },
      sessionController: {
        create: async ({ sessionId }) => ({ sessionId: sessionId ?? 'owner-p1-14' }),
        resolveAgent: async (sessionId) => ({
          agent: { id: sessionId, session: { id: sessionId } },
        }),
      },
    };

    const router = createRouterRuntime({
      hub,
      db,
      ctx,
      homeDir,
      llm: null,
    });
    t.after(() => {
      router.dispose();
      db.close();
      fs.rmSync(homeDir, { recursive: true, force: true });
    });

    const sid = (await router.ownerSession.ensureSession())!;
    assert.equal(hub.getSessionPrincipal?.(sid)?.boundRoomKey, 'wechat:wxid_owner');

    const sameRoomDone = await toolGuard!(
      {
        agent: { id: sid },
        name: 'watcher_memo_record_done',
        callId: 'c-done-same',
        arguments: { planId: 'plan-1', roomKey: 'wechat:wxid_owner' },
      },
      async () => ({ kind: 'ask' }),
    );
    assert.equal(sameRoomDone.kind, 'allow');

    const deniedDone = await toolGuard!(
      {
        agent: { id: sid },
        name: 'watcher_memo_record_done',
        callId: 'c-done-deny',
        arguments: { planId: 'plan-1' },
      },
      async () => ({ kind: 'deny', reason: 'upper_policy_denied' }),
    );
    assert.equal(deniedDone.kind, 'deny');
    assert.equal(deniedDone.reason, 'upper_policy_denied');

    const deniedPlanUpdate = await toolGuard!(
      {
        agent: { id: sid },
        name: 'watcher_memo_plan_update',
        callId: 'c-plan-deny',
        arguments: { planId: 'plan-1', action: 'pause' },
      },
      async () => ({ kind: 'deny', reason: 'upper_policy_denied' }),
    );
    assert.equal(deniedPlanUpdate.kind, 'deny');

    const sameRoomPause = await toolGuard!(
      {
        agent: { id: sid },
        name: 'watcher_memo_plan_update',
        callId: 'c-plan-pause',
        arguments: { planId: 'plan-1', action: 'pause', roomKey: 'wechat:wxid_owner' },
      },
      async () => ({ kind: 'ask' }),
    );
    assert.equal(sameRoomPause.kind, 'allow');

    const cancelSeries = await toolGuard!(
      {
        agent: { id: sid },
        name: 'watcher_memo_plan_update',
        callId: 'c-plan-cancel-series',
        arguments: { planId: 'plan-1', action: 'cancel_series' },
      },
      async () => ({ kind: 'allow' }),
    );
    assert.equal(cancelSeries.kind, 'ask');

    const crossRoomPlanUpdate = await toolGuard!(
      {
        agent: { id: sid },
        name: 'watcher_memo_plan_update',
        callId: 'c-plan-cross-room',
        arguments: { planId: 'plan-2', action: 'pause', roomKey: 'wechat:group@chatroom' },
      },
      async () => ({ kind: 'allow' }),
    );
    assert.equal(crossRoomPlanUpdate.kind, 'ask');

    const crossRoomDone = await toolGuard!(
      {
        agent: { id: sid },
        name: 'watcher_memo_record_done',
        callId: 'c-done-cross-room',
        arguments: { planId: 'plan-2', roomKey: 'wechat:group@chatroom' },
      },
      async () => ({ kind: 'allow' }),
    );
    assert.equal(crossRoomDone.kind, 'ask');

    const subagentDone = await toolGuard!(
      {
        agent: {
          id: 'sub-child-1',
          session: { id: 'sub-child-1', header: { rootSessionId: sid, delegationDepth: 1 } },
        },
        name: 'watcher_memo_record_done',
        callId: 'c-sub-done',
        arguments: { planId: 'plan-1' },
      },
      async () => ({ kind: 'ask' }),
    );
    assert.equal(subagentDone.kind, 'ask');
  });

  it('recovers from hung prompt() ignoring AbortSignal, keeps denying orphaned timed-out memo tool calls until turn/end, tightens unattributed turn/start binding, and alerts on ordinary message timeouts/send failures (P1-15)', async (t) => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-router-p1-15-'));
    const hub = applyHub({}, { inMemory: true, tickIntervalMs: 0 });
    hub.registerMemoEngine?.({
      checkDeliveryEligibility: () => ({ eligible: true }),
    });
    const db = openRouterDb({ inMemory: true });
    const listeners = new Map<string, Array<(...args: any[]) => any>>();
    const sentWechat: WechatSendInput[] = [];
    const promptRequestIds: string[] = [];
    let sendOverride: ((input: WechatSendInput) => WechatSendResult) | null = null;
    let promptMode: 'hang' | 'ok' | 'wait-event' = 'hang';

    type ToolGuard = (
      exec: Record<string, unknown>,
      next: () => Promise<{ kind: string; reason?: string }>,
    ) => Promise<{ kind: string; reason?: string }>;
    let toolGuard: ToolGuard | null = null;

    const emitSessionEvent = (sessionId: string, event: Record<string, unknown>): void => {
      for (const listener of [...(listeners.get('session/event') ?? [])]) {
        listener({ id: sessionId }, event);
      }
    };

    hub.registerWechatTransport({
      send: async (input) => {
        sentWechat.push(input);
        if (sendOverride) {
          return sendOverride(input);
        }
        return { status: 'sent', deliveryId: `del-${sentWechat.length}` };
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
        controllerId: 'wxid_owner',
      }),
    });

    const ctx: CordisRouterContext = {
      hub,
      logger: { warn: () => {} },
      on: (event, listener) => {
        if (event === 'tools/pre-execute') {
          toolGuard = listener as ToolGuard;
        }
        const list = listeners.get(event) ?? [];
        list.push(listener);
        listeners.set(event, list);
        return () => {};
      },
      sessionController: {
        create: async ({ sessionId }) => ({ sessionId: sessionId ?? 'owner-p1-15' }),
        resolveAgent: async (sessionId) => ({
          agent: { id: sessionId, session: { id: sessionId }, inject: () => {} },
        }),
        prompt: async (input) => {
          promptRequestIds.push(String(input.requestId ?? ''));
          if (promptMode === 'hang') {
            return new Promise(() => {});
          }
          if (promptMode === 'wait-event') {
            return {};
          }
          return { text: '后续普通消息正常回复' };
        },
      },
    };

    const router = createRouterRuntime({
      hub,
      db,
      ctx,
      homeDir,
      llm: null,
      ownerDebounceMs: 10,
      ownerPromptTimeoutMs: 45,
      ownerTurnWatchdogMs: 120,
    });
    t.after(() => {
      router.dispose();
      db.close();
      fs.rmSync(homeDir, { recursive: true, force: true });
    });

    const sid = (await router.ownerSession.ensureSession())!;

    const hungMemoPromise = router.ownerSession.enqueueMemo(
      {
        memoId: 'memo-hung-1',
        chatId: 'wxid_owner',
        title: '挂起测试提醒',
        basis: '测试 prompt 忽略 AbortSignal',
      },
      'wxid_owner',
    );
    await delay(10);
    const hungRunId = router.ownerSession.getActiveRunId()!;
    assert.ok(hungRunId);
    const hungRequestId = promptRequestIds[0]!;

    const hungMemoRes = await hungMemoPromise;
    assert.equal(hungMemoRes?.status, 'failed');
    assert.equal(hungMemoRes?.detail, 'owner_prompt_timeout');
    assert.equal(router.ownerSession.getActiveRunId(), null);

    const lateIdleTool = await toolGuard!(
      { agent: { id: sid }, name: 'read', callId: 'orphan-idle' },
      async () => ({ kind: 'allow' }),
    );
    assert.equal(lateIdleTool.kind, 'deny');

    const lateAttributedTool = await toolGuard!(
      { agent: { id: sid }, name: 'watcher_memo_add', callId: 'orphan-runid', runId: hungRunId },
      async () => ({ kind: 'allow' }),
    );
    assert.equal(lateAttributedTool.kind, 'deny');

    promptMode = 'wait-event';
    router.ownerSession.enqueueMessage({
      session: 'wxid_owner',
      senderId: 'wxid_owner',
      text: '新普通消息不该被卡住',
    });
    await router.ownerSession.flushPendingMessages();
    const ordinaryRunId = router.ownerSession.getActiveRunId()!;
    assert.ok(ordinaryRunId);
    const ordinaryReqId = promptRequestIds.at(-1)!;

    const lateOrphanDuringNewTurn = await toolGuard!(
      { agent: { id: sid }, name: 'read', callId: 'orphan-during-new', runId: hungRunId },
      async () => ({ kind: 'allow' }),
    );
    assert.equal(lateOrphanDuringNewTurn.kind, 'deny');

    const validNewTurnTool = await toolGuard!(
      { agent: { id: sid }, name: 'read', callId: 'valid-new-turn', runId: ordinaryRunId },
      async () => ({ kind: 'allow' }),
    );
    assert.equal(validNewTurnTool.kind, 'allow');

    emitSessionEvent(sid, { type: 'turn/start', data: { turn: 99, origin: 'web' } });
    emitSessionEvent(sid, {
      type: 'assistant/message',
      data: { turn: 99, message: { content: [{ type: 'text', text: '网页端噪声' }] } },
    });
    emitSessionEvent(sid, { type: 'turn/start', data: { turn: 100 } });
    emitSessionEvent(sid, {
      type: 'assistant/message',
      data: { turn: 100, message: { content: [{ type: 'text', text: '外部并发时无 requestId 不得认领' }] } },
    });
    emitSessionEvent(sid, { type: 'turn/end', data: { turn: 100, reason: { kind: 'completed' } } });
    assert.equal(sentWechat.length, 0);

    emitSessionEvent(sid, {
      type: 'turn/start',
      data: { turn: 101, requestId: ordinaryReqId },
    });
    emitSessionEvent(sid, {
      type: 'assistant/message',
      data: { turn: 101, message: { content: [{ type: 'text', text: '精准按 requestId 绑定回复' }] } },
    });
    emitSessionEvent(sid, { type: 'turn/end', data: { turn: 101, reason: { kind: 'completed' } } });
    emitSessionEvent(sid, { type: 'turn/end', data: { turn: 99, reason: { kind: 'completed' } } });
    await delay(20);

    assert.equal(sentWechat.length, 1);
    assert.equal(sentWechat[0]!.text, '精准按 requestId 绑定回复');

    emitSessionEvent(sid, { type: 'turn/end', data: { requestId: hungRequestId, reason: { kind: 'completed' } } });
    const afterOrphanEnd = await toolGuard!(
      { agent: { id: sid }, name: 'read', callId: 'after-orphan-end', runId: hungRunId },
      async () => ({ kind: 'allow' }),
    );
    assert.equal(afterOrphanEnd.kind, 'allow');

    promptMode = 'wait-event';
    router.ownerSession.enqueueMessage({
      session: 'wxid_owner',
      senderId: 'wxid_owner',
      text: '秘密私聊内容_超时测试',
    });
    await router.ownerSession.flushPendingMessages();
    await delay(150);

    const timeoutAlert = sentWechat.find((s) => String(s.text).includes('私聊回复处理超时'));
    assert.ok(timeoutAlert);
    assert.equal(String(timeoutAlert.text).includes('秘密私聊内容_超时测试'), false);

    promptMode = 'ok';
    sendOverride = (input) => {
      if (input.reason === 'owner_session_reply') {
        return { status: 'failed', detail: 'gui_send_failed' };
      }
      return { status: 'sent', deliveryId: 'alert-ok' };
    };
    router.ownerSession.enqueueMessage({
      session: 'wxid_owner',
      senderId: 'wxid_owner',
      text: '秘密私聊内容_发送失败测试',
    });
    await router.ownerSession.flushPendingMessages();
    await delay(20);

    const sendFailAlert = sentWechat.find((s) => String(s.text).includes('私聊回复发送失败'));
    assert.ok(sendFailAlert);
    assert.equal(String(sendFailAlert.text).includes('秘密私聊内容_发送失败测试'), false);
    assert.equal(String(sendFailAlert.text).includes('gui_send_failed'), false);
  });

  it('closes R-03 cross-room omitted roomKey bypasses and unifies watcher_memo_cancel series/cross-room approval checks', async (t) => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-router-r03-'));
    const hub = applyHub({}, { inMemory: true, tickIntervalMs: 0 });
    const db = openRouterDb({ inMemory: true });
    type ToolGuard = (
      exec: {
        agent: { id: string; session?: Record<string, unknown> };
        name: string;
        callId: string;
        arguments?: Record<string, unknown>;
      },
      next: () => Promise<{ kind: string; reason?: string }>,
    ) => Promise<{ kind: string; reason?: string }>;
    let toolGuard: ToolGuard | null = null;

    const plans = new Map<string, { id: string; roomKey: string }>([
      ['plan-owner', { id: 'plan-owner', roomKey: 'wechat:wxid_owner' }],
      ['plan-owner-wxarc', { id: 'plan-owner-wxarc', roomKey: 'wxarc:wxid_owner' }],
      ['plan-group', { id: 'plan-group', roomKey: 'wechat:project@chatroom' }],
    ]);
    const memos = new Map<string, { id: string; roomKey: string; planId?: string | null }>([
      ['memo-owner', { id: 'memo-owner', roomKey: 'wechat:wxid_owner', planId: 'plan-owner' }],
      ['memo-group', { id: 'memo-group', roomKey: 'wechat:project@chatroom', planId: 'plan-group' }],
    ]);

    hub.registerMemoEngine?.({
      getPlan: (planId) => (plans.get(planId) as any) ?? null,
      getMemo: (memoId) => (memos.get(memoId) as any) ?? null,
      checkDeliveryEligibility: () => ({ eligible: true }),
    });

    hub.registerWechatTransport({
      send: async () => ({ status: 'sent' }),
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
        controllerId: 'wxid_owner',
        ownerRevision: 4,
      }),
    });

    const ctx: CordisRouterContext = {
      hub,
      on: (event, listener) => {
        if (event === 'tools/pre-execute') {
          toolGuard = listener as ToolGuard;
        }
        return () => {};
      },
      sessionController: {
        create: async ({ sessionId }) => ({ sessionId: sessionId ?? 'owner-r03' }),
        resolveAgent: async (sessionId) => ({
          agent: { id: sessionId, session: { id: sessionId } },
        }),
      },
    };

    const router = createRouterRuntime({
      hub,
      db,
      ctx,
      homeDir,
      llm: null,
    });
    t.after(() => {
      router.dispose();
      db.close();
      fs.rmSync(homeDir, { recursive: true, force: true });
    });

    const sid = (await router.ownerSession.ensureSession())!;

    const omittedRoomOtherGroupPlan = await toolGuard!(
      {
        agent: { id: sid },
        name: 'watcher_memo_plan_update',
        callId: 'r03-omit-plan-group',
        arguments: { planId: 'plan-group', action: 'pause' },
      },
      async () => ({ kind: 'allow' }),
    );
    assert.equal(omittedRoomOtherGroupPlan.kind, 'ask');

    const omittedRoomUnknownPlan = await toolGuard!(
      {
        agent: { id: sid },
        name: 'watcher_memo_plan_update',
        callId: 'r03-omit-plan-unknown',
        arguments: { planId: 'plan-does-not-exist', action: 'pause' },
      },
      async () => ({ kind: 'allow' }),
    );
    assert.equal(omittedRoomUnknownPlan.kind, 'ask');

    const spoofedOwnerRoomForGroupPlan = await toolGuard!(
      {
        agent: { id: sid },
        name: 'watcher_memo_plan_update',
        callId: 'r03-spoof-room',
        arguments: { planId: 'plan-group', action: 'pause', roomKey: 'wechat:wxid_owner' },
      },
      async () => ({ kind: 'allow' }),
    );
    assert.equal(spoofedOwnerRoomForGroupPlan.kind, 'ask');

    const omittedRoomOwnerPlan = await toolGuard!(
      {
        agent: { id: sid },
        name: 'watcher_memo_plan_update',
        callId: 'r03-omit-plan-owner',
        arguments: { planId: 'plan-owner', action: 'pause' },
      },
      async () => ({ kind: 'ask' }),
    );
    assert.equal(omittedRoomOwnerPlan.kind, 'allow');

    const omittedRoomOwnerWxarcPlan = await toolGuard!(
      {
        agent: { id: sid },
        name: 'watcher_memo_record_done',
        callId: 'r03-omit-plan-wxarc',
        arguments: { planId: 'plan-owner-wxarc' },
      },
      async () => ({ kind: 'ask' }),
    );
    assert.equal(omittedRoomOwnerWxarcPlan.kind, 'allow');

    const cancelSeriesSameRoom = await toolGuard!(
      {
        agent: { id: sid },
        name: 'watcher_memo_cancel',
        callId: 'r03-cancel-series',
        arguments: { memoId: 'memo-owner', scope: 'series', roomKey: 'wechat:wxid_owner' },
      },
      async () => ({ kind: 'allow' }),
    );
    assert.equal(cancelSeriesSameRoom.kind, 'ask');

    const cancelOccurrenceSameRoom = await toolGuard!(
      {
        agent: { id: sid },
        name: 'watcher_memo_cancel',
        callId: 'r03-cancel-occ-owner',
        arguments: { memoId: 'memo-owner', scope: 'occurrence' },
      },
      async () => ({ kind: 'ask' }),
    );
    assert.equal(cancelOccurrenceSameRoom.kind, 'allow');

    const cancelCrossRoomOmitted = await toolGuard!(
      {
        agent: { id: sid },
        name: 'watcher_memo_cancel',
        callId: 'r03-cancel-cross-omitted',
        arguments: { memoId: 'memo-group', scope: 'occurrence' },
      },
      async () => ({ kind: 'allow' }),
    );
    assert.equal(cancelCrossRoomOmitted.kind, 'ask');

    const cancelUpperDeny = await toolGuard!(
      {
        agent: { id: sid },
        name: 'watcher_memo_cancel',
        callId: 'r03-cancel-deny',
        arguments: { memoId: 'memo-owner', scope: 'occurrence' },
      },
      async () => ({ kind: 'deny', reason: 'upper_deny_cancel' }),
    );
    assert.equal(cancelUpperDeny.kind, 'deny');
    assert.equal(cancelUpperDeny.reason, 'upper_deny_cancel');
  });

  it('forwards requireOwnerId and ownerRevision on alerts/memos/DMs, rejects stale queued controllerId on owner switch, and enforces canonical keys (P0-04A & P0-06B & P0-02B)', async (t) => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-router-p0-04a-'));
    const hub = applyHub({}, { inMemory: true, tickIntervalMs: 0 });
    hub.registerMemoEngine?.({
      checkDeliveryEligibility: () => ({ eligible: true }),
    });
    const db = openRouterDb({ inMemory: true });
    const sentWechat: WechatSendInput[] = [];
    let currentOwner = 'wxid_owner_v1';
    let currentRevision = 7;

    hub.registerWechatTransport({
      send: async (input) => {
        sentWechat.push(input);
        return { status: 'sent', deliveryId: `del-${sentWechat.length}` };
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
        controllerId: currentOwner,
        ownerRevision: currentRevision,
      }),
    });

    let blockFirstPrompt: (() => void) | null = null;
    let promptCount = 0;
    const ctx: CordisRouterContext = {
      hub,
      logger: { warn: () => {} },
      on: () => () => {},
      sessionController: {
        create: async ({ sessionId }) => ({ sessionId: sessionId ?? 'owner-p0-04a' }),
        resolveAgent: async (sessionId) => ({
          agent: { id: sessionId, session: { id: sessionId }, inject: () => {} },
        }),
        prompt: async () => {
          promptCount += 1;
          if (promptCount === 1) {
            await new Promise<void>((resolve) => {
              blockFirstPrompt = resolve;
            });
            return { text: '第一轮普通回复' };
          }
          return { text: '规范键提醒内容' };
        },
      },
    };

    const router = createRouterRuntime({
      hub,
      db,
      ctx,
      homeDir,
      llm: null,
      ownerDebounceMs: 10,
    });
    t.after(() => {
      router.dispose();
      db.close();
      fs.rmSync(homeDir, { recursive: true, force: true });
    });

    const sid = (await router.ownerSession.ensureSession())!;

    const alertSent = await hub.emitOwnerAlert!({
      source: 'router',
      severity: 'error',
      code: 'owner_alert_rev_test',
      title: '系统状态告警',
      message: '请检查状态',
      dedupeKey: 'alert-rev-1',
    });
    assert.equal(alertSent, true);
    assert.equal(sentWechat[0]?.chatId, 'wxid_owner_v1');
    assert.equal(sentWechat[0]?.requireOwnerId, 'wxid_owner_v1');
    assert.equal(sentWechat[0]?.ownerRevision, 7);

    router.ownerSession.enqueueMessage({
      session: 'wxid_owner_v1',
      senderId: 'wxid_owner_v1',
      text: '先占住队列',
    });
    const firstTurnPromise = router.ownerSession.flushPendingMessages();
    await delay(15);

    const staleMemoPromise = router.ownerSession.enqueueMemo(
      {
        memoId: 'memo-stale-owner',
        planId: 'plan-stale',
        occurrenceSeq: 1,
        planRevision: 2,
        idempotencyKey: 'plan:custom-spoofed-key',
        chatId: 'wxid_owner_v1',
        title: '旧主人提醒',
        basis: '旧主人队列里的提醒',
      },
      'wxid_owner_v1',
    );

    currentOwner = 'wxid_owner_v2';
    currentRevision = 8;
    blockFirstPrompt!();
    await firstTurnPromise;

    const staleMemoRes = await staleMemoPromise;
    assert.equal(staleMemoRes?.status, 'skipped');
    assert.equal(staleMemoRes?.detail, 'owner_changed');
    assert.equal(hub.getSessionPrincipal?.(sid)?.boundRoomKey, 'wechat:wxid_owner_v2');
    assert.equal(
      sentWechat.some((m) => m.chatId === 'wxid_owner_v1' && m.reason === 'owner_session_reply'),
      false,
    );

    const freshMemoRes = await router.ownerSession.enqueueMemo(
      {
        memoId: 'memo-canonical-1',
        planId: 'plan-canonical',
        occurrenceSeq: 3,
        planRevision: 5,
        idempotencyKey: 'plan:arbitrary-untrusted-string',
        expiresAt: '2026-12-17T08:00:00.000Z',
        chatId: 'wxid_owner_v2',
        title: '新主人提醒',
        basis: '规范键测试',
      },
      'wxid_owner_v2',
    );
    assert.equal(freshMemoRes?.status, 'queued');

    const memoSend = sentWechat.find((m) => m.memoRef?.memoId === 'memo-canonical-1');
    assert.ok(memoSend);
    assert.equal(memoSend.idempotencyKey, 'plan:plan-canonical:occ:3:rev:5');
    assert.equal(memoSend.requireOwnerId, 'wxid_owner_v2');
    assert.equal(memoSend.ownerRevision, 8);
    assert.deepEqual(memoSend.memoRef, {
      memoId: 'memo-canonical-1',
      planId: 'plan-canonical',
      occurrenceSeq: 3,
      planRevision: 5,
      expiresAt: '2026-12-17T08:00:00.000Z',
      ownerRevision: 8,
    });

    router.ownerSession.enqueueMessage({
      session: 'wxid_owner_v2',
      senderId: 'wxid_owner_v2',
      text: '新主人私聊消息',
    });
    await router.ownerSession.flushPendingMessages();
    const dmSend = sentWechat.find(
      (m) => m.reason === 'owner_session_reply' && !m.memoRef && m.chatId === 'wxid_owner_v2',
    );
    assert.ok(dmSend);
    assert.equal(dmSend.requireOwnerId, 'wxid_owner_v2');
    assert.equal(dmSend.ownerRevision, 8);
  });

  it('closes R-04 gaps: bounds ensureSession() and transport.send() hangs, denies unknown/missing runId when memo or orphan run exists, and blocks unattributed turn/start while orphan exists', async (t) => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-router-r04-'));
    const hub = applyHub({}, { inMemory: true, tickIntervalMs: 0 });
    hub.registerMemoEngine?.({
      checkDeliveryEligibility: () => ({ eligible: true }),
    });
    const db = openRouterDb({ inMemory: true });
    const sentWechat: WechatSendInput[] = [];
    const listeners = new Map<string, Array<(...args: any[]) => any>>();
    const promptRequestIds: string[] = [];
    let hangResolveAgent = true;
    let hangSend = false;
    let sendSignalAborted = false;
    let promptMode: 'ok' | 'hang' | 'wait-event' = 'ok';

    type ToolGuard = (
      exec: Record<string, unknown>,
      next: () => Promise<{ kind: string; reason?: string }>,
    ) => Promise<{ kind: string; reason?: string }>;
    let toolGuard: ToolGuard | null = null;

    const emitSessionEvent = (sessionId: string, event: Record<string, unknown>): void => {
      for (const listener of [...(listeners.get('session/event') ?? [])]) {
        listener({ id: sessionId }, event);
      }
    };

    hub.registerWechatTransport({
      send: async (input, signal) => {
        if (hangSend && input.reason === 'owner_session_reply') {
          signal?.addEventListener('abort', () => {
            sendSignalAborted = true;
          });
          return new Promise(() => {});
        }
        sentWechat.push(input);
        return { status: 'sent', deliveryId: `del-${sentWechat.length}` };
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
        controllerId: 'wxid_owner',
        ownerRevision: 2,
      }),
    });

    const ctx: CordisRouterContext = {
      hub,
      logger: { warn: () => {} },
      on: (event, listener) => {
        if (event === 'tools/pre-execute') {
          toolGuard = listener as ToolGuard;
        }
        const list = listeners.get(event) ?? [];
        list.push(listener);
        listeners.set(event, list);
        return () => {};
      },
      sessionController: {
        create: async ({ sessionId }) => {
          if (hangResolveAgent) {
            return new Promise(() => {});
          }
          return { sessionId: sessionId ?? 'owner-r04' };
        },
        resolveAgent: async (sessionId) => {
          if (hangResolveAgent) {
            return new Promise(() => {});
          }
          return { agent: { id: sessionId, session: { id: sessionId }, inject: () => {} } };
        },
        prompt: async (input) => {
          promptRequestIds.push(String(input.requestId ?? ''));
          if (promptMode === 'hang') {
            return new Promise(() => {});
          }
          if (promptMode === 'wait-event') {
            return {};
          }
          return { text: '正常恢复回复' };
        },
      },
    };

    const router = createRouterRuntime({
      hub,
      db,
      ctx,
      homeDir,
      llm: null,
      ownerDebounceMs: 10,
      ownerPromptTimeoutMs: 45,
      ownerTurnWatchdogMs: 160,
    });
    t.after(() => {
      router.dispose();
      db.close();
      fs.rmSync(homeDir, { recursive: true, force: true });
    });

    const hungInitMemo = await router.ownerSession.enqueueMemo(
      {
        memoId: 'memo-init-hang',
        chatId: 'wxid_owner',
        title: '初始化挂起测试',
        basis: '测试 ensureSession 超时不锁死队列',
      },
      'wxid_owner',
    );
    assert.equal(hungInitMemo?.status, 'failed');
    assert.match(hungInitMemo?.detail ?? '', /owner_ensure_session_timeout/);

    hangResolveAgent = false;
    hangSend = true;
    const hungSendMemo = await router.ownerSession.enqueueMemo(
      {
        memoId: 'memo-send-hang',
        chatId: 'wxid_owner',
        title: '发送挂起测试',
        basis: '测试 transport.send 超时不锁死队列',
      },
      'wxid_owner',
    );
    assert.equal(hungSendMemo?.status, 'failed');
    assert.match(hungSendMemo?.detail ?? '', /owner_send_timeout/);
    assert.equal(sendSignalAborted, true);
    assert.equal(router.ownerSession.getActiveRunId(), null);

    hangSend = false;
    const sid = router.ownerSession.getSessionId()!;
    router.ownerSession.enqueueMessage({
      session: 'wxid_owner',
      senderId: 'wxid_owner',
      text: '挂起恢复后的下一条消息',
    });
    await router.ownerSession.flushPendingMessages();
    assert.equal(
      sentWechat.some((m) => m.text === '正常恢复回复'),
      true,
    );

    promptMode = 'hang';
    const hungMemoPromise = router.ownerSession.enqueueMemo(
      {
        memoId: 'memo-orphan-r04',
        chatId: 'wxid_owner',
        title: '孤儿提醒测试',
        basis: '验证未知 runId 必须默认拒绝',
      },
      'wxid_owner',
    );
    await delay(10);

    const unknownRunDuringMemo = await toolGuard!(
      { agent: { id: sid }, name: 'read', callId: 'r04-unknown-during-memo', runId: 'run-unknown-1' },
      async () => ({ kind: 'allow' }),
    );
    assert.equal(unknownRunDuringMemo.kind, 'deny');

    const hungMemoRes = await hungMemoPromise;
    assert.equal(hungMemoRes?.status, 'failed');
    const orphanReqId = promptRequestIds.at(-1)!;

    promptMode = 'wait-event';
    router.ownerSession.enqueueMessage({
      session: 'wxid_owner',
      senderId: 'wxid_owner',
      text: '孤儿期间的新普通消息',
    });
    await router.ownerSession.flushPendingMessages();
    const ordinaryRunId = router.ownerSession.getActiveRunId()!;
    const ordinaryReqId = promptRequestIds.at(-1)!;
    assert.ok(ordinaryRunId);

    const unknownRunWithOrphan = await toolGuard!(
      {
        agent: { id: sid },
        name: 'read',
        callId: 'r04-unknown-with-orphan',
        runId: 'run-completely-unknown',
      },
      async () => ({ kind: 'allow' }),
    );
    assert.equal(unknownRunWithOrphan.kind, 'deny');

    const missingRunWithOrphan = await toolGuard!(
      { agent: { id: sid }, name: 'read', callId: 'r04-missing-with-orphan' },
      async () => ({ kind: 'allow' }),
    );
    assert.equal(missingRunWithOrphan.kind, 'deny');

    const knownOrdinaryRun = await toolGuard!(
      { agent: { id: sid }, name: 'read', callId: 'r04-known-ordinary', runId: ordinaryRunId },
      async () => ({ kind: 'allow' }),
    );
    assert.equal(knownOrdinaryRun.kind, 'allow');

    const sendsBeforeUnattributed = sentWechat.length;
    emitSessionEvent(sid, { type: 'turn/start', data: { turn: 500 } });
    emitSessionEvent(sid, {
      type: 'assistant/message',
      data: { turn: 500, message: { content: [{ type: 'text', text: '无归属外部回合不得被认领' }] } },
    });
    emitSessionEvent(sid, { type: 'turn/end', data: { turn: 500, reason: { kind: 'completed' } } });
    await delay(15);
    assert.equal(sentWechat.length, sendsBeforeUnattributed);

    emitSessionEvent(sid, {
      type: 'turn/start',
      data: { turn: 501, requestId: ordinaryReqId },
    });
    emitSessionEvent(sid, {
      type: 'assistant/message',
      data: { turn: 501, message: { content: [{ type: 'text', text: '匹配 requestId 的真实回复' }] } },
    });
    emitSessionEvent(sid, { type: 'turn/end', data: { turn: 501, reason: { kind: 'completed' } } });
    emitSessionEvent(sid, { type: 'turn/end', data: { requestId: orphanReqId, reason: { kind: 'completed' } } });
    await delay(20);

    assert.equal(sentWechat.at(-1)?.text, '匹配 requestId 的真实回复');
  });

  it('pins enqueue-time ownerId and ownerRevision to abort A->B->A flips and prevent cross-revision/cross-sender batching (P0-C)', async (t) => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-router-p0-c-'));
    const hub = applyHub({}, { inMemory: true, tickIntervalMs: 0 });
    hub.registerMemoEngine?.({
      checkDeliveryEligibility: () => ({ eligible: true }),
    });
    const db = openRouterDb({ inMemory: true });
    const sentWechat: WechatSendInput[] = [];
    const promptTexts: string[] = [];
    let currentOwner = 'wxid_owner_a';
    let currentRevision = 1;
    let promptEntered: (() => void) | null = null;
    let releaseBlockedPrompt: (() => void) | null = null;
    let shouldBlockNextPrompt = false;

    hub.registerWechatTransport({
      send: async (input) => {
        sentWechat.push(input);
        return { status: 'sent', deliveryId: `p0c-${sentWechat.length}` };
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
        controllerId: currentOwner,
        ownerRevision: currentRevision,
      }),
    });

    const ctx: CordisRouterContext = {
      hub,
      logger: { warn: () => {} },
      on: () => () => {},
      sessionController: {
        create: async ({ sessionId }) => ({ sessionId: sessionId ?? 'owner-p0c' }),
        resolveAgent: async (sessionId) => ({
          agent: { id: sessionId, session: { id: sessionId } },
        }),
        prompt: async (input) => {
          const text = ((input.content ?? []) as Array<{ text?: string }>)
            .map((p) => p.text ?? '')
            .join('\n');
          promptTexts.push(text);
          if (promptEntered) {
            const notify = promptEntered;
            promptEntered = null;
            notify();
          }
          if (shouldBlockNextPrompt) {
            shouldBlockNextPrompt = false;
            await new Promise<void>((resolve) => {
              releaseBlockedPrompt = resolve;
            });
          }
          return { text: `reply:${text}` };
        },
      },
    };

    const router = createRouterRuntime({
      hub,
      db,
      ctx,
      homeDir,
      llm: null,
      ownerDebounceMs: 25,
    });
    t.after(() => {
      router.dispose();
      db.close();
      fs.rmSync(homeDir, { recursive: true, force: true });
    });

    await router.ownerSession.ensureSession();

    const firstEntered = new Promise<void>((resolve) => {
      promptEntered = resolve;
    });
    shouldBlockNextPrompt = true;
    router.ownerSession.enqueueMessage({
      session: 'wxid_owner_a',
      senderId: 'wxid_owner_a',
      text: '占住队列 rev1',
    });
    const firstTurnPromise = router.ownerSession.flushPendingMessages();
    await firstEntered;

    const rev1MemoPromise = router.ownerSession.enqueueMemo(
      {
        memoId: 'memo-aba-queued-rev1',
        planId: 'plan-aba',
        occurrenceSeq: 1,
        planRevision: 1,
        chatId: 'wxid_owner_a',
        title: 'rev1 排队提醒',
        basis: 'A->B->A 切回后仍须作废',
      },
      'wxid_owner_a',
    );
    await delay(10);

    currentOwner = 'wxid_owner_b';
    currentRevision = 2;
    currentOwner = 'wxid_owner_a';
    currentRevision = 3;

    releaseBlockedPrompt!();
    await firstTurnPromise;

    const rev1MemoRes = await rev1MemoPromise;
    assert.equal(rev1MemoRes?.status, 'skipped');
    assert.equal(rev1MemoRes?.detail, 'owner_changed');
    assert.equal(sentWechat.length, 0);
    assert.equal(
      promptTexts.some((t) => t.includes('rev1 排队提醒')),
      false,
    );

    const inflightMemoEntered = new Promise<void>((resolve) => {
      promptEntered = resolve;
    });
    shouldBlockNextPrompt = true;
    const rev3MemoPromise = router.ownerSession.enqueueMemo(
      {
        memoId: 'memo-aba-inflight-rev3',
        planId: 'plan-aba',
        occurrenceSeq: 2,
        planRevision: 1,
        chatId: 'wxid_owner_a',
        title: 'rev3 生成中提醒',
        basis: '生成期间发生 A->B->A 切换',
      },
      'wxid_owner_a',
    );
    await inflightMemoEntered;

    currentOwner = 'wxid_owner_b';
    currentRevision = 4;
    currentOwner = 'wxid_owner_a';
    currentRevision = 5;

    releaseBlockedPrompt!();
    const rev3MemoRes = await rev3MemoPromise;
    assert.equal(rev3MemoRes?.status, 'skipped');
    assert.equal(rev3MemoRes?.detail, 'owner_changed');
    assert.equal(sentWechat.length, 0);
    assert.equal(db.getMeta('owner_memo_reply:plan:plan-aba:occ:2:rev:1'), '');

    router.ownerSession.enqueueMessage({
      session: 'wxid_owner_a',
      senderId: 'wxid_owner_a',
      text: '旧版本 rev5 消息',
    });
    currentOwner = 'wxid_owner_b';
    currentRevision = 6;
    currentOwner = 'wxid_owner_a';
    currentRevision = 7;
    router.ownerSession.enqueueMessage({
      session: 'wxid_owner_a',
      senderId: 'wxid_owner_a',
      text: '新版本 rev7 消息',
    });

    await delay(60);
    assert.equal(
      promptTexts.some((t) => t.includes('旧版本 rev5 消息')),
      false,
    );
    assert.equal(
      promptTexts.some((t) => t.includes('新版本 rev7 消息')),
      true,
    );
    assert.equal(sentWechat.length, 1);
    assert.equal(sentWechat[0]!.chatId, 'wxid_owner_a');
    assert.equal(sentWechat[0]!.requireOwnerId, 'wxid_owner_a');
    assert.equal(sentWechat[0]!.ownerRevision, 7);
    assert.match(String(sentWechat[0]!.text), /新版本 rev7 消息/);
    assert.doesNotMatch(String(sentWechat[0]!.text), /旧版本 rev5 消息/);

    const promptCountBeforeSenderSplit = promptTexts.length;
    await hub.dispatchAdminWechatMessage?.({
      session: 'wxid_owner_a',
      senderId: 'wxid_sender_one',
      text: '发送者一的消息',
    });
    await hub.dispatchAdminWechatMessage?.({
      session: 'wxid_owner_a',
      senderId: 'wxid_sender_two',
      text: '发送者二的消息',
    });
    await delay(60);
    const senderPrompts = promptTexts.slice(promptCountBeforeSenderSplit);
    assert.equal(senderPrompts.length, 2);
    assert.equal(senderPrompts[0], '发送者一的消息');
    assert.equal(senderPrompts[1], '发送者二的消息');
  });

  it('never adopts first unattributed external turn/start on active memo turn and accepts trusted returned turnNumber (P0-D)', async (t) => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-router-p0-d-'));
    const hub = applyHub({}, { inMemory: true, tickIntervalMs: 0 });
    hub.registerMemoEngine?.({
      checkDeliveryEligibility: () => ({ eligible: true }),
    });
    const db = openRouterDb({ inMemory: true });
    const sentWechat: WechatSendInput[] = [];
    const listeners = new Map<string, Array<(...args: any[]) => any>>();
    const promptRequestIds: string[] = [];
    let toolGuard: ((req: any, next: any) => Promise<any>) | undefined;
    let promptReturnTurn: number | null = null;
    let emitUnattributedDuringPrompt = false;

    const emitSessionEvent = (sessionId: string, event: Record<string, unknown>): void => {
      for (const listener of [...(listeners.get('session/event') ?? [])]) {
        listener({ id: sessionId }, event);
      }
    };

    hub.registerWechatTransport({
      send: async (input) => {
        sentWechat.push(input);
        return { status: 'sent', deliveryId: `p0d-${sentWechat.length}` };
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
        controllerId: 'wxid_owner',
        ownerRevision: 1,
      }),
    });

    const ctx: CordisRouterContext = {
      hub,
      logger: { warn: () => {} },
      on: (event, listener) => {
        if (event === 'tools/pre-execute') {
          toolGuard = listener as (req: any, next: any) => Promise<any>;
          return () => {};
        }
        const list = listeners.get(event) ?? [];
        list.push(listener);
        listeners.set(event, list);
        return () => {};
      },
      sessionController: {
        create: async ({ sessionId }) => ({ sessionId: sessionId ?? 'owner-p0d' }),
        resolveAgent: async (sessionId) => ({
          agent: { id: sessionId, session: { id: sessionId } },
        }),
        prompt: async (input) => {
          const reqId = String(input.requestId ?? '');
          promptRequestIds.push(reqId);
          if (emitUnattributedDuringPrompt && promptReturnTurn !== null) {
            emitSessionEvent(String(input.sessionId), {
              type: 'turn/start',
              data: { turn: promptReturnTurn },
            });
          }
          return promptReturnTurn !== null ? { turnNumber: promptReturnTurn } : {};
        },
      },
    };

    const router = createRouterRuntime({
      hub,
      db,
      ctx,
      homeDir,
      llm: null,
      ownerDebounceMs: 10,
      ownerTurnWatchdogMs: 5000,
    });
    t.after(() => {
      router.dispose();
      db.close();
      fs.rmSync(homeDir, { recursive: true, force: true });
    });

    const sid = (await router.ownerSession.ensureSession())!;
    const activeToolGuard = toolGuard as ((req: any, next: any) => Promise<any>) | undefined;
    assert.ok(activeToolGuard);

    const memoPromise = router.ownerSession.enqueueMemo(
      {
        memoId: 'memo-p0d-first-unattributed',
        chatId: 'wxid_owner',
        title: '吃药提醒',
        basis: '首次无标记外部事件不得抢占提醒轮',
      },
      'wxid_owner',
    );
    await delay(20);
    const memoReqId = promptRequestIds.at(-1)!;
    const memoRunId = router.ownerSession.getActiveRunId()!;
    assert.ok(memoReqId);
    assert.ok(memoRunId);

    emitSessionEvent(sid, { type: 'turn/start', data: { turn: 1 } });
    emitSessionEvent(sid, {
      type: 'assistant/message',
      data: { turn: 1, message: { content: [{ type: 'text', text: '外部无标记误抢占文本' }] } },
    });
    emitSessionEvent(sid, {
      type: 'turn/end',
      data: { turn: 1, reason: { kind: 'completed' } },
    });
    emitSessionEvent(sid, {
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: '无轮次无请求号输出' }] } },
    });
    emitSessionEvent(sid, {
      type: 'turn/end',
      data: { reason: { kind: 'completed' } },
    });
    await delay(20);

    assert.equal(sentWechat.length, 0);
    assert.equal(router.ownerSession.getActiveRunId(), memoRunId);
    assert.equal(router.ownerSession.isMemoTurn(memoRunId), true);
    assert.equal(router.ownerSession.isMemoTurn(undefined, undefined), true);

    const stillDenied = await activeToolGuard(
      { agent: { id: sid }, name: 'read', callId: 'p0d-still-denied', runId: memoRunId },
      async () => ({ kind: 'allow' }),
    );
    assert.equal(stillDenied.kind, 'deny');

    emitSessionEvent(sid, {
      type: 'turn/start',
      data: { turn: 2, requestId: memoReqId },
    });
    emitSessionEvent(sid, {
      type: 'assistant/message',
      data: { turn: 2, message: { content: [{ type: 'text', text: '记得按时吃药。' }] } },
    });
    emitSessionEvent(sid, {
      type: 'turn/end',
      data: { turn: 2, reason: { kind: 'completed' } },
    });

    const memoRes = await memoPromise;
    assert.equal(memoRes?.status, 'queued');
    assert.equal(sentWechat.length, 1);
    assert.equal(sentWechat[0]!.text, '记得按时吃药。');

    promptReturnTurn = 10;
    emitUnattributedDuringPrompt = true;
    const trustedReturnMemoPromise = router.ownerSession.enqueueMemo(
      {
        memoId: 'memo-p0d-trusted-turn-return',
        chatId: 'wxid_owner',
        title: '可信轮次返回测试',
        basis: 'prompt 返回 turnNumber 时允许绑定',
      },
      'wxid_owner',
    );
    await delay(20);

    emitSessionEvent(sid, {
      type: 'assistant/message',
      data: { turn: 10, message: { content: [{ type: 'text', text: '通过返回轮次号精准绑定。' }] } },
    });
    emitSessionEvent(sid, {
      type: 'turn/end',
      data: { turn: 10, reason: { kind: 'completed' } },
    });

    const trustedRes = await trustedReturnMemoPromise;
    assert.equal(trustedRes?.status, 'queued');
    assert.equal(sentWechat.length, 2);
    assert.equal(sentWechat[1]!.text, '通过返回轮次号精准绑定。');
  });

  it('treats quiet_hours, chat_paused, and eligibility errors as transient failures and never caches already_addressed (P1-1)', async (t) => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-router-p1-1-'));
    const hub = applyHub({}, { inMemory: true, tickIntervalMs: 0 });
    let nextEligibility: MemoEligibilityResult = { eligible: true };
    let eligibilityCallCount = 0;
    let flipTransientBeforeSend: string | null = null;
    hub.registerMemoEngine?.({
      checkDeliveryEligibility: () => {
        eligibilityCallCount += 1;
        if (flipTransientBeforeSend && eligibilityCallCount === 2) {
          return { eligible: false, reasonCode: flipTransientBeforeSend };
        }
        return nextEligibility;
      },
    });
    const db = openRouterDb({ inMemory: true });
    const sentWechat: WechatSendInput[] = [];
    let promptCalls = 0;

    hub.registerWechatTransport({
      send: async (input) => {
        sentWechat.push(input);
        return { status: 'sent', deliveryId: `p11-${sentWechat.length}` };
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
        controllerId: 'wxid_owner',
        ownerRevision: 1,
      }),
    });

    const ctx: CordisRouterContext = {
      hub,
      logger: { warn: () => {} },
      on: () => () => {},
      sessionController: {
        create: async ({ sessionId }) => ({ sessionId: sessionId ?? 'owner-p1-1' }),
        resolveAgent: async (sessionId) => ({
          agent: { id: sessionId, session: { id: sessionId } },
        }),
        prompt: async () => {
          promptCalls += 1;
          return { text: `提醒正文#${promptCalls}` };
        },
      },
    };

    const router = createRouterRuntime({
      hub,
      db,
      ctx,
      homeDir,
      llm: null,
      ownerDebounceMs: 10,
    });
    t.after(() => {
      router.dispose();
      db.close();
      fs.rmSync(homeDir, { recursive: true, force: true });
    });

    const transientReasons = [
      'quiet_hours',
      'chat_paused',
      'eligibility_check_failed',
      'eligibility_checker_unavailable',
      'eligibility_check_error',
      'memo_engine_unavailable',
    ];

    for (const reason of transientReasons) {
      const memoId = `memo-transient-${reason}`;
      nextEligibility = { eligible: false, reasonCode: reason };
      const failedRes = await router.ownerSession.enqueueMemo(
        {
          memoId,
          chatId: 'wxid_owner',
          title: `瞬态测试 ${reason}`,
          basis: '瞬态跳过不可永久缓存',
        },
        'wxid_owner',
      );
      assert.equal(failedRes?.status, 'failed');
      assert.equal(failedRes?.detail, reason);
      assert.equal(db.getMeta(`owner_memo:${memoId}`), undefined);

      nextEligibility = { eligible: true };
      const recoveredRes = await router.ownerSession.enqueueMemo(
        {
          memoId,
          chatId: 'wxid_owner',
          title: `瞬态测试 ${reason}`,
          basis: '恢复后应正常投递',
        },
        'wxid_owner',
      );
      assert.equal(recoveredRes?.status, 'queued');
      assert.equal(db.getMeta(`owner_memo:${memoId}`), 'queued');
    }

    assert.equal(sentWechat.length, transientReasons.length);

    eligibilityCallCount = 0;
    nextEligibility = { eligible: true };
    flipTransientBeforeSend = 'quiet_hours';
    const promptCallsBeforePreSend = promptCalls;
    const preSendQuietRes = await router.ownerSession.enqueueMemo(
      {
        memoId: 'memo-presend-quiet-hours',
        chatId: 'wxid_owner',
        title: '发前进入静默时段',
        basis: '保留已生成正文待静默结束后重试',
      },
      'wxid_owner',
    );
    assert.equal(preSendQuietRes?.status, 'failed');
    assert.equal(preSendQuietRes?.detail, 'quiet_hours');
    assert.equal(db.getMeta('owner_memo:memo-presend-quiet-hours'), undefined);
    assert.ok(db.getMeta('owner_memo_reply:memo-presend-quiet-hours'));
    assert.equal(promptCalls, promptCallsBeforePreSend + 1);

    flipTransientBeforeSend = null;
    const preSendRetryRes = await router.ownerSession.enqueueMemo(
      {
        memoId: 'memo-presend-quiet-hours',
        chatId: 'wxid_owner',
        title: '发前进入静默时段',
        basis: '静默结束后直接复用缓存正文发送',
      },
      'wxid_owner',
    );
    assert.equal(preSendRetryRes?.status, 'queued');
    assert.equal(promptCalls, promptCallsBeforePreSend + 1);
    assert.equal(sentWechat.length, transientReasons.length + 1);
  });

  it('binds owner memo reply cache to ownerId + ownerRevision and discards stale rev-1 or legacy bare-string caches after A -> B -> A flip (P0-C)', async (t) => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-router-p0-c-cache-'));
    const hub = applyHub({}, { inMemory: true, tickIntervalMs: 0 });
    hub.registerMemoEngine?.({
      checkDeliveryEligibility: () => ({ eligible: true }),
    });
    const db = openRouterDb({ inMemory: true });
    let currentOwner = 'wxid_owner_a';
    let currentRevision = 1;
    let sendBehavior: () => WechatSendResult = () => ({ status: 'failed', detail: 'gui_busy' });
    const sentWechat: WechatSendInput[] = [];
    let promptCalls = 0;

    hub.registerWechatTransport({
      send: async (input) => {
        sentWechat.push(input);
        return sendBehavior();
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
        controllerId: currentOwner,
        ownerRevision: currentRevision,
      }),
    });

    const fakeCtx: CordisRouterContext = {
      hub,
      logger: { warn: () => {} },
      on: () => () => {},
      sessionController: {
        create: async ({ sessionId }) => ({ sessionId: sessionId ?? 'owner-session-p0-c-cache' }),
        resolveAgent: async (sessionId) => ({
          agent: { id: sessionId, session: { id: sessionId } },
        }),
        prompt: async () => {
          promptCalls += 1;
          return { text: `rev${currentRevision} 生成的第 ${promptCalls} 版提醒` };
        },
      },
    };

    const router = createRouterRuntime({
      hub,
      db,
      ctx: fakeCtx,
      homeDir,
      ownerDebounceMs: 10,
    });
    t.after(() => {
      router.dispose();
      db.close();
      fs.rmSync(homeDir, { recursive: true, force: true });
    });

    const memoInput = {
      memoId: 'memo-aba-cache-1',
      planId: 'plan-aba-cache',
      occurrenceSeq: 1,
      planRevision: 1,
      chatId: 'wxid_owner_a',
      title: '吃药提醒',
      basis: '晚上记得吃药',
    };
    const cacheKey = 'owner_memo_reply:plan:plan-aba-cache:occ:1:rev:1';

    const firstAttempt = await router.ownerSession.enqueueMemo(memoInput, 'wxid_owner_a');
    assert.equal(firstAttempt?.status, 'failed');
    assert.equal(promptCalls, 1);
    assert.deepEqual(JSON.parse(db.getMeta(cacheKey) ?? 'null'), {
      text: 'rev1 生成的第 1 版提醒',
      ownerId: 'wxid_owner_a',
      ownerRevision: 1,
    });

    const sameRevRetry = await router.ownerSession.enqueueMemo(memoInput, 'wxid_owner_a');
    assert.equal(sameRevRetry?.status, 'failed');
    assert.equal(promptCalls, 1);
    assert.equal(sentWechat.length, 2);
    assert.equal(sentWechat[1]!.text, 'rev1 生成的第 1 版提醒');
    assert.equal(sentWechat[1]!.requireOwnerId, 'wxid_owner_a');
    assert.equal(sentWechat[1]!.ownerRevision, 1);

    currentOwner = 'wxid_owner_b';
    currentRevision = 2;
    currentOwner = 'wxid_owner_a';
    currentRevision = 3;

    sendBehavior = () => ({ status: 'sent' });
    const rev3Retry = await router.ownerSession.enqueueMemo(memoInput, 'wxid_owner_a');
    assert.equal(rev3Retry?.status, 'queued');
    assert.equal(promptCalls, 2);
    assert.equal(sentWechat.length, 3);
    assert.equal(sentWechat[2]!.text, 'rev3 生成的第 2 版提醒');
    assert.equal(sentWechat[2]!.requireOwnerId, 'wxid_owner_a');
    assert.equal(sentWechat[2]!.ownerRevision, 3);
    assert.equal(db.getMeta(cacheKey), '');

    const legacyCacheKey = 'owner_memo_reply:memo-legacy-bare-cache';
    db.setMeta(legacyCacheKey, '旧版裸字符串缓存正文');
    const legacyRetry = await router.ownerSession.enqueueMemo(
      {
        memoId: 'memo-legacy-bare-cache',
        chatId: 'wxid_owner_a',
        title: '旧缓存迁移测试',
        basis: '不能复用无主人的裸字符串缓存',
      },
      'wxid_owner_a',
    );
    assert.equal(legacyRetry?.status, 'queued');
    assert.equal(promptCalls, 3);
    assert.equal(sentWechat.length, 4);
    assert.equal(sentWechat[3]!.text, 'rev3 生成的第 3 版提醒');
    assert.equal(db.getMeta(legacyCacheKey), '');
  });

  it('binds dynamic-owner Router single and batch task notifications to requireOwnerId + ownerRevision while keeping explicit wechatTarget standalone (P0-C)', async (t) => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-router-p0-c-notify-'));
    const hub = applyHub({}, { inMemory: true, tickIntervalMs: 0 });
    const db = openRouterDb({ inMemory: true });
    let currentNow = new Date('2026-06-10T06:00:00.000Z');
    let currentOwner = 'wxid_owner_dyn';
    let currentRevision = 7;
    const sentWechat: WechatSendInput[] = [];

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
        controllerId: currentOwner,
        ownerRevision: currentRevision,
      }),
    });

    const router = createRouterRuntime({
      hub,
      db,
      homeDir,
      now: () => currentNow,
      initialPolicy: {
        presenceMode: 'away',
        wechatTarget: '',
        quietHoursEnabled: true,
        quietStart: '23:00',
        quietEnd: '06:30',
        quietDest: 'defer',
      },
      ownerDebounceMs: 10,
    });
    t.after(() => {
      router.dispose();
      db.close();
      fs.rmSync(homeDir, { recursive: true, force: true });
    });

    await hub.ingest(
      makeEvent({
        id: 'evt-p0-c-single-dyn',
        source: 'memo',
        type: 'memo.time_nudge',
        dedupeKey: 'memo:p0-c-single-dyn',
        threadKey: 'memo:p0-c-single-dyn',
        summary: '动态主人单条紧急提醒',
        payload: { urgent: true },
      }),
    );

    assert.equal(sentWechat.length, 1);
    assert.equal(sentWechat[0]!.chatId, 'wxid_owner_dyn');
    assert.equal(sentWechat[0]!.requireOwnerId, 'wxid_owner_dyn');
    assert.equal(sentWechat[0]!.ownerRevision, 7);

    currentNow = new Date('2026-06-10T16:00:00.000Z');
    for (let i = 1; i <= 3; i += 1) {
      const dec = makeDecision({
        id: `dec-p0-c-batch-dyn-${i}`,
        eventId: `evt-p0-c-batch-dyn-${i}`,
        threadKey: `org/repo#${400 + i}`,
        summary: `动态主人批量汇总项 ${i}`,
        status: 'deferred',
        destination: 'defer',
        createdAt: currentNow.toISOString(),
        updatedAt: currentNow.toISOString(),
      });
      db.upsertDecision(dec);
      db.upsertNotification({
        id: `notif-p0-c-batch-dyn-${i}`,
        decisionId: dec.id,
        channel: 'defer',
        target: 'web',
        title: `[github] ${dec.threadKey}`,
        summary: dec.summary,
        reason: 'quiet_hours',
        rawUrl: dec.rawUrl,
        status: 'deferred',
        dueAt: '2026-06-10T22:30:00.000Z',
        createdAt: currentNow.toISOString(),
        updatedAt: currentNow.toISOString(),
      });
    }

    currentRevision = 9;
    currentNow = new Date('2026-06-10T23:00:00.000Z');
    const dynBatchRes = await router.tickDeferred();
    assert.equal(dynBatchRes.delivered, 3);
    assert.equal(sentWechat.length, 2);
    assert.equal(sentWechat[1]!.chatId, 'wxid_owner_dyn');
    assert.equal(sentWechat[1]!.reason, 'deferred_batch_summary');
    assert.equal(sentWechat[1]!.requireOwnerId, 'wxid_owner_dyn');
    assert.equal(sentWechat[1]!.ownerRevision, 9);

    const singleDeferredDec = makeDecision({
      id: 'dec-p0-c-single-deferred-dyn',
      eventId: 'evt-p0-c-single-deferred-dyn',
      threadKey: 'org/repo#410',
      summary: '动态主人单条延期提醒',
      status: 'deferred',
      destination: 'defer',
      createdAt: currentNow.toISOString(),
      updatedAt: currentNow.toISOString(),
    });
    db.upsertDecision(singleDeferredDec);
    db.upsertNotification({
      id: 'notif-p0-c-single-deferred-dyn',
      decisionId: singleDeferredDec.id,
      channel: 'defer',
      target: 'web',
      title: '[github] org/repo#410',
      summary: singleDeferredDec.summary,
      reason: 'quiet_hours',
      rawUrl: singleDeferredDec.rawUrl,
      status: 'deferred',
      dueAt: '2026-06-10T22:30:00.000Z',
      createdAt: currentNow.toISOString(),
      updatedAt: currentNow.toISOString(),
    });

    currentRevision = 11;
    const dynSingleDeferredRes = await router.tickDeferred();
    assert.equal(dynSingleDeferredRes.delivered, 1);
    assert.equal(sentWechat.length, 3);
    assert.equal(sentWechat[2]!.chatId, 'wxid_owner_dyn');
    assert.equal(sentWechat[2]!.requireOwnerId, 'wxid_owner_dyn');
    assert.equal(sentWechat[2]!.ownerRevision, 11);

    router.updatePolicy({ wechatTarget: 'team-ops@chatroom' });

    await hub.ingest(
      makeEvent({
        id: 'evt-p0-c-single-explicit',
        source: 'memo',
        type: 'memo.time_nudge',
        dedupeKey: 'memo:p0-c-single-explicit',
        threadKey: 'memo:p0-c-single-explicit',
        summary: '显式独立目标单条提醒',
        payload: { urgent: true },
      }),
    );

    assert.equal(sentWechat.length, 4);
    assert.equal(sentWechat[3]!.chatId, 'team-ops@chatroom');
    assert.equal(sentWechat[3]!.requireOwnerId, undefined);
    assert.equal(sentWechat[3]!.ownerRevision, undefined);

    for (let i = 1; i <= 3; i += 1) {
      const dec = makeDecision({
        id: `dec-p0-c-batch-explicit-${i}`,
        eventId: `evt-p0-c-batch-explicit-${i}`,
        threadKey: `org/repo#${500 + i}`,
        summary: `显式独立目标批量汇总项 ${i}`,
        status: 'deferred',
        destination: 'defer',
        createdAt: currentNow.toISOString(),
        updatedAt: currentNow.toISOString(),
      });
      db.upsertDecision(dec);
      db.upsertNotification({
        id: `notif-p0-c-batch-explicit-${i}`,
        decisionId: dec.id,
        channel: 'defer',
        target: 'web',
        title: `[github] ${dec.threadKey}`,
        summary: dec.summary,
        reason: 'quiet_hours',
        rawUrl: dec.rawUrl,
        status: 'deferred',
        dueAt: '2026-06-10T22:30:00.000Z',
        createdAt: currentNow.toISOString(),
        updatedAt: currentNow.toISOString(),
      });
    }

    const explicitBatchRes = await router.tickDeferred();
    assert.equal(explicitBatchRes.delivered, 3);
    assert.equal(sentWechat.length, 5);
    assert.equal(sentWechat[4]!.chatId, 'team-ops@chatroom');
    assert.equal(sentWechat[4]!.reason, 'deferred_batch_summary');
    assert.equal(sentWechat[4]!.requireOwnerId, undefined);
    assert.equal(sentWechat[4]!.ownerRevision, undefined);
  });

  it('attributes real dsh v4 turns via user/message source.rpcId without requestId on turn/start while blocking external turns', async (t) => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-router-rpcid-'));
    const hub = applyHub({}, { inMemory: true, tickIntervalMs: 0 });
    hub.registerMemoEngine?.({
      checkDeliveryEligibility: () => ({ eligible: true }),
    });
    const db = openRouterDb({ inMemory: true });
    const sentWechat: WechatSendInput[] = [];
    const alerts: HubOwnerAlertInput[] = [];
    const sessionListeners: Array<
      (session: { id?: string }, event: Record<string, unknown>) => void
    > = [];
    const promptRequestIds: string[] = [];

    hub.registerWechatTransport({
      send: async (input: WechatSendInput): Promise<WechatSendResult> => {
        sentWechat.push(input);
        return { status: 'sent', deliveryId: `del-${sentWechat.length}` };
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
        controllerId: 'wxid_owner_rpcid',
        ownerRevision: 5,
      }),
    });
    const origEmitOwnerAlert = hub.emitOwnerAlert.bind(hub);
    hub.emitOwnerAlert = async (alert: HubOwnerAlertInput) => {
      alerts.push(alert);
      return origEmitOwnerAlert(alert);
    };

    const ctx: CordisRouterContext = {
      hub,
      on: (event: string, listener: (...args: any[]) => unknown) => {
        if (event === 'session/event') {
          sessionListeners.push(listener as (session: { id?: string }, event: Record<string, unknown>) => void);
        }
        return () => {};
      },
      workspaceController: {
        create: async () => ({ workspace: { workspaceId: 'ws-rpcid' } }),
      },
      sessionController: {
        create: async () => ({ sessionId: 'sess-owner-rpcid' }),
        resolveAgent: async (sessionId) => ({
          agent: {
            id: sessionId,
            session: { id: sessionId },
            inject: () => {},
          },
        }),
        prompt: async (req) => {
          if (typeof req.requestId === 'string' && req.requestId) {
            promptRequestIds.push(req.requestId);
          }
          return { accepted: true };
        },
      },
      agents: {
        withoutInitiator: <T>(fn: () => T): T => fn(),
        get: (id) => ({ id, session: { id }, inject: () => {} }),
      },
    };

    const router = createRouterRuntime({
      hub,
      db,
      ctx,
      homeDir,
      llm: null,
      ownerDebounceMs: 0,
      ownerPromptTimeoutMs: 60,
      ownerTurnWatchdogMs: 120,
    });
    t.after(() => {
      router.dispose();
      db.close();
      fs.rmSync(homeDir, { recursive: true, force: true });
    });

    const emit = (event: Record<string, unknown>): void => {
      for (const listener of sessionListeners) {
        listener({ id: 'sess-owner-rpcid' }, event);
      }
    };

    router.handleAdminWechatMessage({
      session: 'wxid_owner_rpcid',
      senderId: 'wxid_owner_rpcid',
      text: '早餐两个鸡蛋，一瓶牛奶，然后再加一根黄瓜吧。',
      seq: 1,
    });

    for (let i = 0; i < 40 && promptRequestIds.length < 1; i += 1) {
      await delay(5);
    }
    assert.equal(promptRequestIds.length, 1);
    const firstReqId = promptRequestIds[0]!;

    emit({ type: 'turn/start', data: { turn: 392 } });
    emit({
      type: 'user/message',
      data: {
        id: 'ext-msg-392',
        role: 'user',
        source: { kind: 'user', rpcId: 'external-web-ui-req' },
        content: [{ type: 'text', text: 'web ui prompt' }],
      },
    });
    emit({
      type: 'assistant/message',
      data: {
        turn: 392,
        step: 1,
        message: { role: 'assistant', content: [{ type: 'text', text: '不应该发到微信的外部回复' }] },
      },
    });
    emit({ type: 'turn/end', data: { turn: 392, reason: { kind: 'completed' } } });
    await delay(15);
    assert.equal(sentWechat.length, 0);

    emit({ type: 'turn/start', data: { turn: 393 } });
    emit({
      type: 'user/message',
      data: {
        id: 'silent-receipt-1',
        role: 'user',
        source: { kind: 'dsh-router:push-receipt', silent: true },
        content: [{ type: 'text', text: '[微信已发出] 历史回执' }],
      },
    });
    emit({
      type: 'user/message',
      data: {
        id: 'real-msg-393',
        role: 'user',
        source: { kind: 'user', rpcId: firstReqId, clientTimeZone: 'Asia/Shanghai' },
        content: [{ type: 'text', text: '早餐两个鸡蛋，一瓶牛奶，然后再加一根黄瓜吧。' }],
      },
    });
    emit({
      type: 'assistant/message',
      data: {
        turn: 393,
        step: 1,
        message: { role: 'assistant', content: [{ type: 'text', text: '蛋白质够了，黄瓜补点清爽和水分，很均衡。' }] },
      },
    });
    emit({ type: 'turn/end', data: { turn: 393, reason: { kind: 'completed' } } });

    for (let i = 0; i < 40 && sentWechat.length < 1; i += 1) {
      await delay(5);
    }
    assert.equal(sentWechat.length, 1);
    assert.equal(sentWechat[0]!.text, '蛋白质够了，黄瓜补点清爽和水分，很均衡。');
    assert.equal(alerts.length, 0);

    const memoPromise = router.ownerSession.enqueueMemo(
      {
        memoId: 'memo-rpcid-orphan',
        chatId: 'wxid_owner_rpcid',
        title: '喝水提醒',
        basis: '到点喝半杯水',
      },
      'wxid_owner_rpcid',
    );
    for (let i = 0; i < 40 && promptRequestIds.length < 2; i += 1) {
      await delay(5);
    }
    assert.equal(promptRequestIds.length, 2);
    const memoReqId = promptRequestIds[1]!;

    const memoRes = await memoPromise;
    assert.equal(memoRes?.status, 'failed');
    assert.equal(router.ownerSession.isMemoTurn(null, 394), true);

    emit({ type: 'turn/start', data: { turn: 394 } });
    emit({
      type: 'user/message',
      data: {
        id: 'orphan-memo-msg-394',
        role: 'user',
        source: { kind: 'user', rpcId: memoReqId },
        content: [{ type: 'text', text: '到点提醒：喝水提醒' }],
      },
    });
    assert.equal(router.ownerSession.isMemoTurn(null, 394), true);
    emit({ type: 'turn/end', data: { turn: 394, reason: { kind: 'completed' } } });
    assert.equal(router.ownerSession.isMemoTurn(null, 394), false);
  });

  it('refreshes ordinary owner turn inactivity watchdog on multi-step tool progress while still timing out stalled turns', async (t) => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-router-progress-wd-'));
    const hub = applyHub({}, { inMemory: true, tickIntervalMs: 0 });
    hub.registerMemoEngine?.({
      checkDeliveryEligibility: () => ({ eligible: true }),
    });
    const db = openRouterDb({ inMemory: true });
    const sentWechat: WechatSendInput[] = [];
    const alerts: HubOwnerAlertInput[] = [];
    const sessionListeners: Array<
      (session: { id?: string }, event: Record<string, unknown>) => void
    > = [];
    const promptRequestIds: string[] = [];

    hub.registerWechatTransport({
      send: async (input: WechatSendInput): Promise<WechatSendResult> => {
        sentWechat.push(input);
        return { status: 'sent', deliveryId: `del-${sentWechat.length}` };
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
        controllerId: 'wxid_owner_prog',
        ownerRevision: 2,
      }),
    });
    const origEmitOwnerAlert = hub.emitOwnerAlert.bind(hub);
    hub.emitOwnerAlert = async (alert: HubOwnerAlertInput) => {
      alerts.push(alert);
      return origEmitOwnerAlert(alert);
    };

    const ctx: CordisRouterContext = {
      hub,
      on: (event: string, listener: (...args: any[]) => unknown) => {
        if (event === 'session/event') {
          sessionListeners.push(listener as (session: { id?: string }, event: Record<string, unknown>) => void);
        }
        return () => {};
      },
      workspaceController: {
        create: async () => ({ workspace: { workspaceId: 'ws-prog' } }),
      },
      sessionController: {
        create: async () => ({ sessionId: 'sess-owner-prog' }),
        resolveAgent: async (sessionId) => ({
          agent: {
            id: sessionId,
            session: { id: sessionId },
            inject: () => {},
          },
        }),
        prompt: async (req) => {
          if (typeof req.requestId === 'string' && req.requestId) {
            promptRequestIds.push(req.requestId);
          }
          return { accepted: true };
        },
      },
      agents: {
        withoutInitiator: <T>(fn: () => T): T => fn(),
        get: (id) => ({ id, session: { id }, inject: () => {} }),
      },
    };

    const router = createRouterRuntime({
      hub,
      db,
      ctx,
      homeDir,
      llm: null,
      ownerDebounceMs: 0,
      ownerPromptTimeoutMs: 60,
      ownerTurnWatchdogMs: 70,
    });
    t.after(() => {
      router.dispose();
      db.close();
      fs.rmSync(homeDir, { recursive: true, force: true });
    });

    const emit = (event: Record<string, unknown>): void => {
      for (const listener of sessionListeners) {
        listener({ id: 'sess-owner-prog' }, event);
      }
    };

    router.handleAdminWechatMessage({
      session: 'wxid_owner_prog',
      senderId: 'wxid_owner_prog',
      text: '帮我找一下这张图是昨天谁发的',
      seq: 1,
    });

    for (let i = 0; i < 40 && promptRequestIds.length < 1; i += 1) {
      await delay(5);
    }
    assert.equal(promptRequestIds.length, 1);
    const req1 = promptRequestIds[0]!;

    emit({ type: 'turn/start', data: { turn: 400 } });
    emit({
      type: 'user/message',
      data: {
        id: 'u-400',
        role: 'user',
        source: { kind: 'user', rpcId: req1 },
        content: [{ type: 'text', text: '帮我找一下这张图是昨天谁发的' }],
      },
    });

    for (let step = 1; step <= 4; step += 1) {
      await delay(35);
      emit({ type: 'step/start', data: { turn: 400, step } });
      emit({ type: 'tool/call', data: { turn: 400, step, callId: `c-${step}`, name: 'wxarc_read_media' } });
      emit({ type: 'tool/result', data: { turn: 400, step, callId: `c-${step}` } });
      emit({ type: 'step/end', data: { turn: 400, step } });
    }

    emit({
      type: 'assistant/message',
      data: {
        turn: 400,
        step: 5,
        message: { role: 'assistant', content: [{ type: 'text', text: '逐个群查完了，这是排查结果。' }] },
      },
    });
    emit({ type: 'turn/end', data: { turn: 400, reason: { kind: 'completed' } } });

    for (let i = 0; i < 40 && sentWechat.length < 1; i += 1) {
      await delay(5);
    }
    assert.equal(sentWechat.length, 1);
    assert.equal(sentWechat[0]!.text, '逐个群查完了，这是排查结果。');
    assert.equal(alerts.length, 0);

    router.handleAdminWechatMessage({
      session: 'wxid_owner_prog',
      senderId: 'wxid_owner_prog',
      text: '第二条会卡死的消息',
      seq: 2,
    });
    for (let i = 0; i < 40 && promptRequestIds.length < 2; i += 1) {
      await delay(5);
    }
    assert.equal(promptRequestIds.length, 2);
    const req2 = promptRequestIds[1]!;

    emit({ type: 'turn/start', data: { turn: 401 } });
    emit({
      type: 'user/message',
      data: {
        id: 'u-401',
        role: 'user',
        source: { kind: 'user', rpcId: req2 },
        content: [{ type: 'text', text: '第二条会卡死的消息' }],
      },
    });

    for (let i = 0; i < 50 && alerts.length < 1; i += 1) {
      await delay(10);
    }
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0]!.code, 'owner_turn_watchdog_timeout');
  });
});

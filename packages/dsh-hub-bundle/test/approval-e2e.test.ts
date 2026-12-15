import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { apply as applyPersona } from '@local/dsh-persona';
import {
  apply as applyHub,
  type DshAgent,
  type WechatSendInput,
  type WechatSendResult,
} from '@local/dsh-hub';
import { apply as applyRouter } from '@local/dsh-router';

type MiddlewareFn = (...args: any[]) => any;

function createApprovalE2eHarness(opts?: {
  getControllerId?: () => string;
  initialWechatTarget?: string;
  onSend?: (input: WechatSendInput) => Promise<WechatSendResult> | WechatSendResult;
  onPrompt?: (
    input: { sessionId: string; text: string },
    helpers: {
      runMiddleware: <T>(event: string, payload: unknown, fallback: () => Promise<T> | T) => Promise<T>;
      emitSync: (event: string, payload: unknown) => void;
    },
  ) => Promise<string>;
}) {
  let seq = 0;
  let nowMs = 1_720_000_000_000;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-approval-e2e-'));
  const disposers: Array<() => void> = [];
  const listeners = new Map<string, MiddlewareFn[]>();
  const sentWechat: WechatSendInput[] = [];
  const injected = new Map<string, string[]>();
  const prompts: Array<{ sessionId: string; text: string }> = [];
  const agents = new Map<
    string,
    DshAgent & {
      inject: (msg: unknown) => void;
      session: { id: string; header: { delegationDepth: number } };
    }
  >();

  const on = (event: string, fn: MiddlewareFn, options?: { prepend?: boolean }): (() => void) => {
    if (event === 'dispose') {
      disposers.push(() => fn());
      return () => {};
    }
    const list = listeners.get(event) ?? [];
    if (options?.prepend) {
      list.unshift(fn);
    } else {
      list.push(fn);
    }
    listeners.set(event, list);
    return () => {
      const current = listeners.get(event);
      if (!current) return;
      const idx = current.indexOf(fn);
      if (idx >= 0) current.splice(idx, 1);
    };
  };

  const runMiddleware = async <T>(
    event: string,
    payload: unknown,
    fallback: () => Promise<T> | T,
  ): Promise<T> => {
    const chain = [...(listeners.get(event) ?? [])];
    let idx = 0;
    const next = async (): Promise<T> => {
      if (idx >= chain.length) {
        return await fallback();
      }
      const fn = chain[idx++]!;
      return (await fn(payload, next)) as T;
    };
    return await next();
  };

  const emitSync = (event: string, payload: unknown): void => {
    for (const fn of [...(listeners.get(event) ?? [])]) {
      fn(payload);
    }
  };

  const createAgent = (sessionId: string) => {
    const iList: string[] = [];
    injected.set(sessionId, iList);
    const agent = {
      id: sessionId,
      session: { id: sessionId, header: { delegationDepth: 0 } },
      followup: () => {},
      inject: (msg: unknown) => {
        const text = (msg as { content?: Array<{ text?: string }> })?.content?.[0]?.text ?? '';
        iList.push(text);
      },
      whenIdle: async () => {},
    };
    agents.set(sessionId, agent);
    return agent;
  };

  const { wardrobe } = applyPersona(
    {
      effect: (fn: () => (() => void) | void) => {
        const off = fn();
        if (typeof off === 'function') disposers.push(off);
      },
    },
    { stateDir: path.join(tmpDir, 'persona'), autoMigrate: false },
  );

  const workspaceRegistry = {
    resolveByPath: async (p: string) => ({ id: `ws:${p}` }),
    create: async (p: string) => ({ id: `ws:${p}` }),
  };

  const sessionController = {
    create: async (createOpts?: { sessionId?: string; workspaceId?: string; agentPreset?: string }) => {
      const sessionId = createOpts?.sessionId?.trim() || `owner_sess_${++seq}`;
      createAgent(sessionId);
      return { sessionId };
    },
    resolveAgent: async (sessionId: string) => ({ agent: agents.get(sessionId) }),
    prompt: async (input: Record<string, unknown>) => {
      const sessionId = String(input.sessionId ?? '');
      const content = Array.isArray(input.content)
        ? (input.content as Array<{ text?: string }>)
        : [];
      const text = String(content[0]?.text ?? input.text ?? '');
      prompts.push({ sessionId, text });
      if (opts?.onPrompt) {
        const reply = await opts.onPrompt({ sessionId, text }, { runMiddleware, emitSync });
        return { accepted: true, text: reply };
      }
      return { accepted: true, text: 'ok' };
    },
  };

  const agentsSvc = {
    get: (sessionId: string) => agents.get(sessionId),
  };
  const sessionsSvc = { flush: async () => true };
  const toolsSvc = { register: () => () => {} };
  const serviceMap: Record<string, unknown> = {
    personaWardrobe: wardrobe,
    workspaceRegistry,
    sessionController,
    agents: agentsSvc,
    sessions: sessionsSvc,
    tools: toolsSvc,
  };

  const ctx = {
    workspaceRegistry,
    sessionController,
    agents: agentsSvc,
    sessions: sessionsSvc,
    tools: toolsSvc,
    get: (name: string) => serviceMap[name],
    effect: (fn: () => (() => void) | void) => {
      const off = fn();
      if (typeof off === 'function') disposers.push(off);
    },
    on,
  };

  const hub = applyHub(ctx, { inMemory: true, tickIntervalMs: 0 });
  hub.registerWechatTransport({
    send: async (input) => {
      sentWechat.push(input);
      if (opts?.onSend) {
        return await opts.onSend(input);
      }
      return { status: 'sent', deliveryId: `wx_msg_${sentWechat.length}` };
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
    status: async () => ({
      ok: true,
      mode: 'cordis',
      healthy: true,
      controllerId: opts?.getControllerId ? opts.getControllerId() : 'wxid_owner_demo',
    }),
  });

  const router = applyRouter(
    { ...ctx, hub },
    {
      inMemory: true,
      tickIntervalMs: 0,
      ownerDebounceMs: 15,
      homeDir: tmpDir,
      now: () => new Date(nowMs),
      initialPolicy: {
        presenceMode: 'away',
        workHoursDest: 'wechat',
        offHoursDest: 'wechat',
        quietHoursEnabled: false,
        awayFallbackDest: 'wechat',
        wechatTarget: opts?.initialWechatTarget ?? 'wxid_owner_demo',
      },
    },
  );

  const cleanup = () => {
    router.dispose();
    while (disposers.length > 0) disposers.pop()?.();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  };

  return {
    hub,
    router,
    sentWechat,
    injected,
    prompts,
    agents,
    runMiddleware,
    emitSync,
    getNowMs: () => nowMs,
    advanceMs: (delta: number) => {
      nowMs += delta;
    },
    cleanup,
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('waitFor timed out');
}

describe('@local/dsh-hub-bundle cross-package approval E2E loop', () => {
  it('runs dangerous tool -> ask -> WeChat notice -> owner confirm -> unblock -> anti-replay -> clean follow-up turn', async () => {
    const executedTools: string[] = [];
    let turnNumber = 0;

    const h = createApprovalE2eHarness({
      onPrompt: async (input, helpers) => {
        turnNumber += 1;
        const callId = `e2e-rm-${turnNumber}`;
        const cmd = `rm -rf /tmp/e2e-target-${turnNumber}`;
        const agent = h.agents.get(input.sessionId)!;

        const pre = await helpers.runMiddleware<{ kind: string; reason?: string }>(
          'tools/pre-execute',
          { agent, callId, name: 'bash', arguments: { command: cmd } },
          async () => ({ kind: 'allow' }),
        );
        assert.equal(pre.kind, 'ask');

        const outcome = await helpers.runMiddleware<string>(
          'approval/request',
          { agent, callId, toolName: 'bash', arguments: { command: cmd } },
          async () => 'unavailable',
        );
        if (outcome === 'allowed-once') {
          executedTools.push(cmd);
        }
        helpers.emitSync('tools/result', { agent, callId, name: 'bash', arguments: { command: cmd } });
        return outcome === 'allowed-once' ? `已执行：${cmd}` : `未执行：${cmd}`;
      },
    });

    try {
      const turn1Dispatch = await h.hub.dispatchAdminWechatMessage!({
        session: 'wxid_owner_demo',
        senderId: 'wxid_owner_demo',
        text: '帮我删掉 /tmp/e2e-target-1',
        localType: 1,
        timestamp: Math.floor(h.getNowMs() / 1000),
        sourceKey: 'wx-turn-1',
      });
      assert.equal(turn1Dispatch.handled, true);

      await waitFor(() =>
        h.sentWechat.some((m) => String(m.idempotencyKey ?? '').startsWith('router-approval:')),
      );
      const ownerSid = h.router.ownerSession.getSessionId()!;
      assert.ok(ownerSid);
      assert.equal(h.prompts.length, 1);
      assert.equal(h.prompts[0]!.sessionId, ownerSid);
      assert.equal(executedTools.length, 0);

      const firstNotice = h.sentWechat.find((m) =>
        String(m.idempotencyKey ?? '').startsWith('router-approval:'),
      )!;
      assert.equal(firstNotice.chatId, 'wxid_owner_demo');
      const code1Match = /确认码 ([A-F0-9]{8})/.exec(String(firstNotice.text));
      assert.ok(code1Match);
      const code1 = code1Match[1]!;

      const receipts1 = h.injected.get(ownerSid) ?? [];
      assert.equal(
        receipts1.some((line) => line.includes('已发送操作确认请求')),
        true,
      );
      assert.equal(
        receipts1.some((line) => line.includes(code1)),
        false,
      );

      const wrongSender = await h.hub.dispatchAdminWechatMessage!({
        session: 'wxid_owner_demo',
        senderId: 'wxid_impostor',
        text: `确认 ${code1}`,
        localType: 1,
        timestamp: Math.floor(h.getNowMs() / 1000),
        sourceKey: 'wx-bad-sender',
      });
      assert.equal(wrongSender.handled, true);
      assert.match(wrongSender.replyText ?? '', /不匹配/);
      assert.equal(executedTools.length, 0);

      const groupChat = await h.hub.dispatchAdminWechatMessage!({
        session: 'team@chatroom',
        senderId: 'wxid_owner_demo',
        text: `确认 ${code1}`,
        localType: 1,
        timestamp: Math.floor(h.getNowMs() / 1000),
        sourceKey: 'wx-bad-group',
      });
      assert.equal(groupChat.handled, true);
      assert.match(groupChat.replyText ?? '', /不匹配/);
      assert.equal(executedTools.length, 0);

      const oldMsg = await h.hub.dispatchAdminWechatMessage!({
        session: 'wxid_owner_demo',
        senderId: 'wxid_owner_demo',
        text: `确认 ${code1}`,
        localType: 1,
        timestamp: Math.floor(h.getNowMs() / 1000) - 1,
        sourceKey: 'wx-too-old',
      });
      assert.equal(oldMsg.handled, true);
      assert.match(oldMsg.replyText ?? '', /早于审批通知/);
      assert.equal(executedTools.length, 0);

      const missingTs = await h.hub.dispatchAdminWechatMessage!({
        session: 'wxid_owner_demo',
        senderId: 'wxid_owner_demo',
        text: `确认 ${code1}`,
        localType: 1,
        sourceKey: 'wx-missing-ts',
      });
      assert.equal(missingTs.handled, true);
      assert.match(missingTs.replyText ?? '', /时间戳/);
      assert.equal(executedTools.length, 0);

      const taskReject = await h.hub.dispatchAdminWechatMessage!({
        session: 'wxid_owner_demo',
        senderId: 'wxid_owner_demo',
        text: `批准本轮任务 ${code1}`,
        localType: 1,
        timestamp: Math.floor(h.getNowMs() / 1000),
        sourceKey: 'wx-task-reject',
      });
      assert.equal(taskReject.handled, true);
      assert.match(taskReject.replyText ?? '', /必须单次确认/);
      assert.equal(executedTools.length, 0);

      const confirm1 = await h.hub.dispatchAdminWechatMessage!({
        session: 'wxid_owner_demo',
        senderId: 'wxid_owner_demo',
        text: '确认',
        localType: 1,
        timestamp: Math.floor(h.getNowMs() / 1000),
        sourceKey: 'wx-confirm-1',
      });
      assert.equal(confirm1.handled, true);
      assert.match(confirm1.replyText ?? '', /已确认执行/);

      await waitFor(() =>
        h.sentWechat.some((m) => String(m.text).includes('已执行：rm -rf /tmp/e2e-target-1')),
      );
      assert.deepEqual(executedTools, ['rm -rf /tmp/e2e-target-1']);
      assert.equal(h.prompts.length, 1);

      const dupCode = await h.hub.dispatchAdminWechatMessage!({
        session: 'wxid_owner_demo',
        senderId: 'wxid_owner_demo',
        text: `确认 ${code1}`,
        localType: 1,
        timestamp: Math.floor(h.getNowMs() / 1000),
        sourceKey: 'wx-dup-code',
      });
      assert.equal(dupCode.handled, true);
      assert.match(dupCode.replyText ?? '', /已失效或不存在/);

      h.advanceMs(5000);
      const turn2Dispatch = await h.hub.dispatchAdminWechatMessage!({
        session: 'wxid_owner_demo',
        senderId: 'wxid_owner_demo',
        text: '把第二个临时目录也删了',
        localType: 1,
        timestamp: Math.floor(h.getNowMs() / 1000),
        sourceKey: 'wx-turn-2',
      });
      assert.equal(turn2Dispatch.handled, true);

      await waitFor(
        () =>
          h.sentWechat.filter((m) => String(m.idempotencyKey ?? '').startsWith('router-approval:'))
            .length === 2,
      );
      assert.equal(h.prompts.length, 2);
      assert.equal(h.prompts[1]!.sessionId, ownerSid);
      assert.equal(executedTools.length, 1);

      const replaySource = await h.hub.dispatchAdminWechatMessage!({
        session: 'wxid_owner_demo',
        senderId: 'wxid_owner_demo',
        text: '确认',
        localType: 1,
        timestamp: Math.floor(h.getNowMs() / 1000),
        sourceKey: 'wx-confirm-1',
      });
      assert.equal(replaySource.handled, true);
      assert.equal(executedTools.length, 1);
      assert.equal(h.router.approvals.listPending('wxid_owner_demo').length, 1);

      const secondNotice = h.sentWechat.filter((m) =>
        String(m.idempotencyKey ?? '').startsWith('router-approval:'),
      )[1]!;
      const code2Match = /确认码 ([A-F0-9]{8})/.exec(String(secondNotice.text));
      assert.ok(code2Match);
      const code2 = code2Match[1]!;
      assert.notEqual(code2, code1);

      const confirm2 = await h.hub.dispatchAdminWechatMessage!({
        session: 'wxid_owner_demo',
        senderId: 'wxid_owner_demo',
        text: `确认 ${code2}`,
        localType: 1,
        timestamp: Math.floor(h.getNowMs() / 1000),
        sourceKey: 'wx-confirm-2',
      });
      assert.equal(confirm2.handled, true);
      assert.match(confirm2.replyText ?? '', /已确认执行/);

      await waitFor(() =>
        h.sentWechat.some((m) => String(m.text).includes('已执行：rm -rf /tmp/e2e-target-2')),
      );
      assert.deepEqual(executedTools, ['rm -rf /tmp/e2e-target-1', 'rm -rf /tmp/e2e-target-2']);
      assert.equal(h.router.approvals.listPending('wxid_owner_demo').length, 0);
    } finally {
      h.cleanup();
    }
  });

  it('refuses confirmation when WeChat notice was staged rather than sent', async () => {
    const h = createApprovalE2eHarness({
      onSend: async () => ({ status: 'staged', detail: 'draft_only' }),
    });

    try {
      const ownerSid = (await h.router.ownerSession.ensureSession())!;
      const ownerAgent = h.agents.get(ownerSid)!;
      const abort = new AbortController();

      const pre = await h.runMiddleware<{ kind: string }>(
        'tools/pre-execute',
        { agent: ownerAgent, callId: 'e2e-staged-rm', name: 'bash', arguments: { command: 'rm -rf /tmp/staged' } },
        async () => ({ kind: 'allow' }),
      );
      assert.equal(pre.kind, 'ask');

      const approvalPromise = h.runMiddleware<string>(
        'approval/request',
        {
          agent: ownerAgent,
          callId: 'e2e-staged-rm',
          toolName: 'bash',
          arguments: { command: 'rm -rf /tmp/staged' },
          signal: abort.signal,
        },
        async () => 'unavailable',
      );
      await waitFor(() => h.router.approvals.listPending('wxid_owner_demo').length === 1);
      const pending = h.router.approvals.listPending('wxid_owner_demo')[0]!;
      assert.equal(pending.notice_status, 'staged');
      assert.equal(pending.notified_at, null);

      const codeAttempt = await h.hub.dispatchAdminWechatMessage!({
        session: 'wxid_owner_demo',
        senderId: 'wxid_owner_demo',
        text: `确认 ${pending.code}`,
        localType: 1,
        timestamp: Math.floor(h.getNowMs() / 1000),
        sourceKey: 'wx-staged-attempt',
      });
      assert.equal(codeAttempt.handled, true);
      assert.match(codeAttempt.replyText ?? '', /尚未送达/);
      assert.equal(h.router.approvals.listPending('wxid_owner_demo').length, 1);

      abort.abort();
      assert.equal(await approvalPromise, 'cancelled');
    } finally {
      h.cleanup();
    }
  });

  it('isolates approval owner from group wechatTarget, scopes task grants to active runs, and revokes on controllerId change', async () => {
    let controllerId = 'wxid_owner_a';
    const preResults: string[] = [];
    let releaseAfterGrantCheck: () => void = () => {};
    const reachedSecondFetch = new Promise<void>((resolve) => {
      releaseAfterGrantCheck = resolve;
    });
    let resumeTurn: () => void = () => {};
    const waitToContinueTurn = new Promise<void>((resolve) => {
      resumeTurn = resolve;
    });

    const h = createApprovalE2eHarness({
      getControllerId: () => controllerId,
      initialWechatTarget: 'team@chatroom',
      onPrompt: async (input, helpers) => {
        const agent = h.agents.get(input.sessionId)!;
        const pre1 = await helpers.runMiddleware<{ kind: string }>(
          'tools/pre-execute',
          { agent, callId: 'e2e-fetch-1', name: 'web_fetch', arguments: { url: 'https://example.com/1' } },
          async () => ({ kind: 'ask', reason: 'ask_fetch' }),
        );
        preResults.push(pre1.kind);
        const approval1 = await helpers.runMiddleware<string>(
          'approval/request',
          { agent, callId: 'e2e-fetch-1', toolName: 'web_fetch', arguments: { url: 'https://example.com/1' } },
          async () => 'unavailable',
        );
        assert.equal(approval1, 'allowed-once');

        const pre2 = await helpers.runMiddleware<{ kind: string }>(
          'tools/pre-execute',
          { agent, callId: 'e2e-fetch-2', name: 'web_fetch', arguments: { url: 'https://example.com/2' } },
          async () => ({ kind: 'ask', reason: 'ask_fetch' }),
        );
        preResults.push(pre2.kind);

        releaseAfterGrantCheck?.();
        await waitToContinueTurn;

        const pre3 = await helpers.runMiddleware<{ kind: string }>(
          'tools/pre-execute',
          { agent, callId: 'e2e-fetch-3', name: 'web_fetch', arguments: { url: 'https://example.com/3' } },
          async () => ({ kind: 'ask', reason: 'ask_fetch' }),
        );
        preResults.push(pre3.kind);
        return 'done';
      },
    });

    try {
      await h.hub.dispatchAdminWechatMessage!({
        session: 'wxid_owner_a',
        senderId: 'wxid_owner_a',
        text: '抓取两个公开网页',
        localType: 1,
        timestamp: Math.floor(h.getNowMs() / 1000),
        sourceKey: 'wx-fetch-turn-1',
      });

      await waitFor(() =>
        h.sentWechat.some((m) => String(m.idempotencyKey ?? '').startsWith('router-approval:')),
      );
      const notice = h.sentWechat.find((m) =>
        String(m.idempotencyKey ?? '').startsWith('router-approval:'),
      )!;
      assert.equal(notice.chatId, 'wxid_owner_a');

      const grantRes = await h.hub.dispatchAdminWechatMessage!({
        session: 'wxid_owner_a',
        senderId: 'wxid_owner_a',
        text: '批准本轮任务',
        localType: 1,
        timestamp: Math.floor(h.getNowMs() / 1000),
        sourceKey: 'wx-fetch-grant-1',
      });
      assert.equal(grantRes.handled, true);
      assert.match(grantRes.replyText ?? '', /已批准本轮常规操作/);

      await reachedSecondFetch;
      assert.deepEqual(preResults, ['ask', 'allow']);

      controllerId = 'wxid_owner_b';
      resumeTurn?.();

      await waitFor(() => preResults.length === 3);
      assert.deepEqual(preResults, ['ask', 'allow', 'ask']);

      await waitFor(() => h.router.ownerSession.getActiveRunId() === null);

      const ownerSid = h.router.ownerSession.getSessionId()!;
      const ownerAgent = h.agents.get(ownerSid)!;
      controllerId = '';
      const noOwnerFallback = await h.runMiddleware<string>(
        'approval/request',
        {
          agent: ownerAgent,
          callId: 'e2e-no-controller',
          toolName: 'bash',
          arguments: { command: 'rm -rf /tmp/no-owner' },
        },
        async () => 'unavailable',
      );
      assert.equal(noOwnerFallback, 'unavailable');
    } finally {
      h.cleanup();
    }
  });
});

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { apply as applyHub } from '@local/dsh-hub';
import { createWechatTransport } from '@local/dsh-connector-wxarc';
import { createRouterRuntime, openRouterDb } from '@local/dsh-router';
import { MemoEngine } from '@local/dsh-trigger-memo';

test('owner reminder and secondary ping remain visible to immediate replies on the canonical session', async (t) => {
  const homeDir = mkdtempSync(join(tmpdir(), 'owner-memo-'));
  const hub = applyHub({}, { inMemory: true, tickIntervalMs: 0 });
  const db = openRouterDb({ inMemory: true });
  const owner = 'wxid_controller';
  const sends: Array<{ text: string; idempotencyKey: string }> = [];
  const bridgePaths: string[] = [];
  const transport = createWechatTransport({
    hub,
    config: { mode: 'http', bridgeToken: 'test' },
    fetchImpl: async (url, init) => {
      const path = new URL(url).pathname;
      bridgePaths.push(path);
      let data: unknown;
      if (path.endsWith('/status')) data = { ok: true, healthy: true, controllerId: owner };
      else if (path.endsWith('/recent')) data = { healthy: true, messages: [] };
      else if (path.endsWith('/send')) {
        sends.push(JSON.parse(String(init?.body)));
        data = { status: 'sent' };
      } else throw new Error(`Unexpected remote request ${path}`);
      return { ok: true, status: 200, json: async () => data };
    },
  });
  hub.registerWechatTransport(transport);
  const history = new Map<string, string[]>();
  const snapshots: string[][] = [];
  const subject = '蓝色封面的交接清单';
  const question = '哪份？';
  type Verdict = { kind: string; reason?: string };
  type Guard = (exec: { agent: { id: string }; name: string; callId: string }, next: () => Promise<Verdict>) => Promise<Verdict>;
  let toolGuard: Guard;
  const router = createRouterRuntime({
    hub,
    db,
    homeDir,
    llm: null,
    ownerDebounceMs: 10,
    ctx: {
      on: (event, handler) => {
        if (event === 'tools/pre-execute') toolGuard = handler;
        return () => {};
      },
      sessionController: {
        create: async ({ sessionId }) => {
          assert.ok(sessionId);
          history.set(sessionId, []);
          return { sessionId };
        },
        resolveAgent: async (sessionId) => ({
          agent: {
            id: sessionId,
            inject: (msg: unknown) => {
              const line = (msg as { content: Array<{ text: string }> }).content[0].text;
              history.get(sessionId)!.push(line);
            },
          },
        }),
        prompt: async (input: Record<string, unknown>) => {
          const lines = history.get(String(input.sessionId))!;
          const text = (input.content as Array<{ text: string }>)[0].text;
          snapshots.push([...lines, text]);
          const result = await toolGuard({
            agent: { id: String(input.sessionId) }, name: 'read', callId: 'probe',
          }, async () => ({ kind: 'allow' }));
          assert.equal(result.kind, text === question ? 'allow' : 'deny');
          const response = text === question ? '就是刚刚提到的那份。' : `今天要核对${subject}。`;
          lines.push(text, response);
          return { text: response };
        },
      },
    },
  });
  t.after(() => {
    router.dispose();
    db.close();
    rmSync(homeDir, { recursive: true, force: true });
  });

  const now = new Date('2026-12-05T03:00:00Z');
  const url = 'https://example.org/news/handover';
  const engine = new MemoEngine({
    hub,
    now: () => now,
    web: { search: async () => ({ results: [{
      title: 'Handover protocol official release',
      snippet: 'Official announcement: native handover protocol support',
      publishedAt: now.toISOString(),
      url,
    }] }) },
  });
  const offMemoEngine = hub.registerMemoEngine?.(engine);
  t.after(() => {
    offMemoEngine?.();
  });
  const memo = engine.createMemo({
    kind: 'time_nudge',
    roomKey: `wechat:${owner}`,
    targetChatId: owner,
    title: subject,
    basis: '核对交接内容',
    windowStart: new Date(now.getTime() - 60_000).toISOString(),
    windowEnd: new Date(now.getTime() + 3600_000).toISOString(),
  });
  assert.equal((await engine.checkNow(memo.id, { forceSend: true })).action, 'fired');
  assert.equal(sends[0]?.idempotencyKey, `memo-nudge:${memo.id}`);
  assert.ok(sends[0]?.text.includes(subject));
  const retry = await transport.triggerMemoNudge({ memoId: memo.id, chatId: owner, basis: memo.basis });
  assert.equal(retry.status, 'queued');
  assert.equal(sends.length, 1);
  assert.equal(snapshots.length, 1);
  assert.equal(bridgePaths.includes('/wxarc/bridge/memo-nudge'), false);

  const followup = async () => {
    const res = await hub.dispatchAdminWechatMessage({ session: owner, senderId: owner, text: question });
    assert.equal(res.handled, true);
    await router.ownerSession.flushPendingMessages();
    assert.equal(snapshots.at(-1)?.at(-1), question);
    return snapshots.at(-1)!;
  };
  assert.ok((await followup()).includes(sends[0].text));

  const watch = engine.createMemo({
    kind: 'long_watch',
    roomKey: 'github:team/repo#7',
    title: 'Handover protocol',
    basis: 'Watch official releases',
    keywords: ['handover', 'protocol'],
    officialDomains: ['example.org'],
    notifyWechatChatId: owner,
    knownFactsUpdatedAt: new Date(now.getTime() - 86_400_000).toISOString(),
  });
  assert.equal((await engine.checkNow(watch.id)).wechatPingSent, true);
  assert.ok(sends.some((message) => message.text.includes(url)));
  const afterPing = await followup();
  assert.equal(afterPing.filter((line) => line.startsWith('[微信已发出]') && line.includes(url)).length, 1);
  const mismatch = await hub.dispatchOwnerMemoNudge({
    memoId: 'wrong-room',
    chatId: 'external@chatroom',
    targetSessionId: router.ownerSession.getSessionId(),
    basis: 'private input',
  }, owner);
  assert.equal(mismatch?.status, 'failed');
  assert.equal(history.size, 1);
  assert.equal([...history.keys()][0], router.ownerSession.getSessionId());
});

test('owner memo caches generatedReply across transient GUI send failure and restarts without re-prompting LLM', async (t) => {
  const homeDir = mkdtempSync(join(tmpdir(), 'owner-memo-cache-'));
  const hub = applyHub({}, { inMemory: true, tickIntervalMs: 0 });
  const db = openRouterDb({ inMemory: true });
  const owner = 'wxid_controller';
  let sendAttempts = 0;
  let promptCalls = 0;
  const delivered: string[] = [];
  const transport = createWechatTransport({
    hub,
    config: { mode: 'http', bridgeToken: 'test' },
    fetchImpl: async (url, init) => {
      const path = new URL(url).pathname;
      if (path.endsWith('/status')) {
        return { ok: true, status: 200, json: async () => ({ ok: true, healthy: true, controllerId: owner }) };
      }
      if (path.endsWith('/send')) {
        sendAttempts++;
        const payload = JSON.parse(String(init?.body)) as { text: string };
        if (sendAttempts === 1) {
          return { ok: true, status: 200, json: async () => ({ status: 'failed', detail: 'gui_precheck_busy' }) };
        }
        delivered.push(payload.text);
        return { ok: true, status: 200, json: async () => ({ status: 'sent' }) };
      }
      throw new Error(`Unexpected path ${path}`);
    },
  });
  hub.registerWechatTransport(transport);

  let lastRequestId = '';
  const makeRouter = () =>
    createRouterRuntime({
      hub,
      db,
      homeDir,
      llm: null,
      ownerDebounceMs: 10,
      ctx: {
        on: () => () => {},
        sessionController: {
          create: async ({ sessionId }) => {
            assert.ok(sessionId);
            return { sessionId };
          },
          resolveAgent: async (sessionId) => ({ agent: { id: sessionId } }),
          prompt: async (input: { requestId?: string }) => {
            promptCalls++;
            lastRequestId = String(input.requestId ?? '');
            return { text: '记得查收下午的会议纪要。' };
          },
          events: async () => ({
            records: [
              { type: 'event' as const, event: { seq: 1, type: 'turn/start', data: { turn: 1 } } },
              {
                type: 'event' as const,
                event: {
                  seq: 2,
                  type: 'user/message',
                  data: { turn: 1, source: { kind: 'user', rpcId: lastRequestId } },
                },
              },
              {
                type: 'event' as const,
                event: {
                  seq: 3,
                  type: 'assistant/message',
                  data: {
                    turn: 1,
                    message: {
                      role: 'assistant',
                      content: [{ type: 'text', text: '记得查收下午的会议纪要。' }],
                    },
                  },
                },
              },
              {
                type: 'event' as const,
                event: { seq: 4, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
              },
            ],
            hasMore: false,
            cursor: 4,
          }),
        },
      },
    });

  const now = new Date('2026-12-05T03:00:00Z');
  const engine = new MemoEngine({ hub, now: () => now });
  const offMemoEngine = hub.registerMemoEngine?.(engine);
  const memo = engine.createMemo({
    kind: 'time_nudge',
    timeMode: 'exact',
    roomKey: `wechat:${owner}`,
    targetChatId: owner,
    title: '会议纪要',
    basis: '提醒查收下午会议纪要',
    targetAt: now.toISOString(),
  });

  const firstRouter = makeRouter();
  let secondRouter: ReturnType<typeof makeRouter> | null = null;
  t.after(() => {
    offMemoEngine?.();
    engine.stop();
    firstRouter.dispose();
    secondRouter?.dispose();
    db.close();
    rmSync(homeDir, { recursive: true, force: true });
  });

  const firstRes = await transport.triggerMemoNudge({
    memoId: memo.id,
    chatId: owner,
    title: '会议纪要',
    basis: '提醒查收下午会议纪要',
  });
  assert.equal(firstRes.status, 'failed');
  assert.equal(promptCalls, 1);
  assert.equal(sendAttempts, 1);
  assert.deepEqual(JSON.parse(db.getMeta(`owner_memo_reply:${memo.id}`) ?? 'null'), {
    text: '记得查收下午的会议纪要。',
    ownerId: owner,
    ownerRevision: null,
    historyVerified: true,
  });

  firstRouter.dispose();
  secondRouter = makeRouter();

  const retryRes = await transport.triggerMemoNudge({
    memoId: memo.id,
    chatId: owner,
    title: '会议纪要',
    basis: '提醒查收下午会议纪要',
  });
  assert.equal(retryRes.status, 'queued');
  assert.equal(promptCalls, 1);
  assert.equal(sendAttempts, 2);
  assert.deepEqual(delivered, ['记得查收下午的会议纪要。']);
  assert.equal(db.getMeta(`owner_memo_reply:${memo.id}`), '');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import type {
  ActionSink,
  NormalizedEvent,
  PersonaWardrobe,
  WechatSendInput,
  WechatTransport,
  WechatTransportStatus,
} from '../src/contracts.js';
import { openHubDb } from '../src/db.js';
import { createDoorGuard } from '../src/guard.js';
import { createSessionBridge, type DshAgent, type SessionBridgeContext } from '../src/session-bridge.js';
import { createHubService } from '../src/service.js';
import { buildFastPathPrompt } from '../src/posterior.js';
import { apply } from '../src/index.js';

function makeEvent(overrides: Partial<NormalizedEvent> = {}): NormalizedEvent {
  const id = overrides.id ?? 'evt-1';
  return {
    id,
    source: 'github',
    type: 'issue_comment',
    dedupeKey: overrides.dedupeKey ?? `dedupe:${id}`,
    threadKey: 'github:org/repo#1',
    entityKey: 'github:org/repo#1',
    actor: { id: 'u1', login: 'example-owner' },
    trustLevel: 'owner',
    occurredAt: new Date().toISOString(),
    summary: 'Please review PR #1',
    payload: { body: 'looks good?' },
    ...overrides,
  };
}

function makeMockSessionContext() {
  const sent: Array<{ sessionId: string; mode: string; message: unknown }> = [];
  const agents = new Map<string, DshAgent>();
  let seq = 0;

  const ctx: SessionBridgeContext = {
    workspaceRegistry: {
      resolveByPath: async (p) => ({ id: `ws:${p}` }),
      create: async (p) => ({ id: `ws:${p}` }),
    },
    sessionController: {
      create: async () => {
        const sessionId = `sess-${++seq}`;
        agents.set(sessionId, {
          id: sessionId,
          session: { id: sessionId },
          state: { running: false },
          followup: (msg) => {
            sent.push({ sessionId, mode: 'followup', message: msg });
          },
          steer: (msg) => {
            sent.push({ sessionId, mode: 'steer', message: msg });
          },
          whenIdle: async () => {},
        });
        return { sessionId };
      },
      resolveAgent: async (sessionId) => {
        const agent = agents.get(sessionId);
        return agent ? { agent } : { error: { code: 'session/not-found' } };
      },
    },
    permissionPresets: {
      set: () => true,
      permissionState: () => ({ sandbox: 'read-only', approval: 'never' }),
    },
    approval: {
      setPolicy: () => true,
      effectivePolicy: () => 'never',
    },
  };

  return { ctx, sent, agents };
}

test('ingest deduplicates events, routes via rule+resolver, and delivers through SessionBridge', async () => {
  const db = openHubDb({ inMemory: true });
  try {
    const guard = createDoorGuard();
    const { ctx, sent } = makeMockSessionContext();
    const bridge = createSessionBridge(ctx, db, null);
    const service = createHubService(undefined, { db, guard, sessionBridge: bridge });

    const first = await service.ingest(makeEvent({ id: 'e1' }));
    assert.equal(first.accepted, true);
    assert.equal(first.routedVia, 'inbox');
    assert.ok(first.inboxId);

    const dup = await service.ingest(makeEvent({ id: 'e1-dup', dedupeKey: 'dedupe:e1' }));
    assert.equal(dup.accepted, false);
    assert.equal(dup.deduped, true);

    service.registerResolver({
      id: 'gh-res',
      sources: ['github'],
      resolve: async () => ({
        workspacePath: '/repo/demo',
        workstreamKey: 'github:org/repo#1',
        suggestedTitle: 'Fix #1',
      }),
    });
    service.registerRule({
      id: 'rule-triage',
      name: 'Triage GH',
      enabled: true,
      priority: 10,
      match: { source: 'github' },
      handler: { tier: 'triage', sessionPolicy: 'reuse-or-spawn', maxWakeups: 5 },
    });

    const routed = await service.ingest(makeEvent({ id: 'e2' }));
    await new Promise((r) => setImmediate(r));
    assert.equal(routed.accepted, true);
    assert.equal(routed.routedVia, 'rule');
    assert.equal(sent.length, 1);
    assert.equal(service.listWorkstreams().length, 1);
    assert.equal(service.listWorkstreams()[0]?.deliveryCount, 1);
    assert.equal(service.listInbox({ source: 'github' }).length, 2);
  } finally {
    db.close();
  }
});

test('DoorGuard allows by default and blocks ingest & invokeSink when custom guard denies', async () => {
  const db = openHubDb({ inMemory: true });
  try {
    const guard = createDoorGuard();
    const service = createHubService(undefined, { db, guard });

    assert.equal((await guard.beforeEnterRoom()).allow, true);
    assert.equal((await guard.beforeSendOut()).allow, true);

    const unsub = guard.registerGuard({
      name: 'blocker',
      beforeEnterRoom: () => ({ allow: false, reason: 'room_closed' }),
      beforeSendOut: () => ({ allow: false, reason: 'outbound_frozen' }),
    });

    const blockedIngest = await service.ingest(makeEvent({ id: 'e-blocked' }));
    assert.equal(blockedIngest.accepted, false);

    service.registerSink({
      id: 'test-sink',
      label: 'Test Sink',
      kind: 'idempotent',
      invoke: async () => ({ status: 'executed' }),
    });
    const blockedSink = await service.invokeSink('test-sink', {
      action: 'reply',
      target: { id: 1 },
      payload: { text: 'hi' },
      idempotencyKey: 'k-block',
    });
    assert.equal(blockedSink.status, 'skipped');
    assert.equal(blockedSink.detail, 'outbound_frozen');

    unsub();
    const okSink = await service.invokeSink('test-sink', {
      action: 'reply',
      target: { id: 1 },
      payload: { text: 'hi' },
      idempotencyKey: 'k-ok',
    });
    assert.equal(okSink.status, 'executed');
  } finally {
    db.close();
  }
});

test('invokeSink stages drafts, supports approveDraft/discardDraft, and recovers executing -> uncertain', async () => {
  const db = openHubDb({ inMemory: true });
  try {
    const guard = createDoorGuard();
    let invoked = 0;
    const sink: ActionSink = {
      id: 'draft-sink',
      label: 'Draft Sink',
      kind: 'staged-draft',
      invoke: async () => {
        invoked += 1;
        return { status: 'executed', detail: 'sent' };
      },
    };
    const service = createHubService(undefined, { db, guard });
    service.registerSink(sink);

    const staged1 = await service.invokeSink('draft-sink', {
      action: 'comment',
      target: { issue: 1 },
      payload: { text: 'draft one' },
      idempotencyKey: 'k-draft-1',
    });
    assert.equal(staged1.status, 'staged');
    assert.ok(staged1.draftId);
    assert.equal(invoked, 0);

    const approved = await service.approveDraft(staged1.draftId);
    assert.equal(approved.status, 'executed');
    assert.equal(invoked, 1);

    const staged2 = await service.invokeSink('draft-sink', {
      action: 'comment',
      target: { issue: 2 },
      payload: { text: 'draft two' },
      idempotencyKey: 'k-draft-2',
    });
    assert.ok(staged2.draftId);
    await service.discardDraft(staged2.draftId, 'not needed');
    const rejected = service.listDrafts({ status: 'rejected' });
    assert.equal(rejected.some((d) => d.id === staged2.draftId), true);

    const now = new Date().toISOString();
    db.db
      .prepare(
        `INSERT INTO staged_drafts (
           id, sink_id, sink_kind, action, target_json, payload_json,
           preview_text, idempotency_key, status, created_at, updated_at
         ) VALUES ('orphan-1', 'draft-sink', 'idempotent', 'send', '{}', '{}', 'orphan', 'k-orphan', 'executing', ?, ?)`,
      )
      .run(now, now);

    const recovered = service.recoverOrphanedSinks();
    assert.equal(recovered, 1);
    const uncertain = service.listDrafts({ status: 'uncertain' });
    assert.equal(uncertain.some((d) => d.id === 'orphan-1'), true);
  } finally {
    db.close();
  }
});

test('WechatTransport registration, live personaWardrobe lookup, and apply() dual Cordis wiring', async () => {
  const provided = new Map<string, unknown>();
  const cleanups: Array<() => void> = [];
  let liveWardrobe: PersonaWardrobe | undefined = undefined;
  const service = apply(
    {
      get: (k) => (k === 'personaWardrobe' ? liveWardrobe : undefined),
      provide: (k, v) => provided.set(k, v),
      effect: (fn) => {
        const off = fn();
        if (off) cleanups.push(off);
      },
    },
    { inMemory: true, tickIntervalMs: 0 },
  );

  try {
    assert.equal(provided.get('hub'), service);
    assert.equal(provided.get('watcher'), service);
    assert.equal(provided.has('personaWardrobe'), false);
    assert.equal(service.getWardrobe(), null);

    liveWardrobe = { list: () => [] } as unknown as PersonaWardrobe;
    assert.equal(service.getWardrobe(), liveWardrobe);

    const transport: WechatTransport = {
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
      status: async () => ({ ok: true, mode: 'cordis', healthy: true }),
    };

    const off = service.registerWechatTransport(transport);
    assert.equal(service.getWechatTransport(), transport);
    assert.equal(service.getStatus().wechatTransportMode, 'cordis');
    off();
    assert.equal(service.getWechatTransport(), null);
    assert.equal(service.getStatus().wechatTransportMode, 'unavailable');
  } finally {
    for (const fn of cleanups) fn();
  }
});

test('Fast-path subscription routing, connectors registry, and onUnclaimedEvent hook', async () => {
  const db = openHubDb({ inMemory: true });
  try {
    const guard = createDoorGuard();
    const { ctx, sent, agents } = makeMockSessionContext();
    agents.set('sess-fast', {
      session: { id: 'sess-fast' },
      state: { running: false },
      followup: (msg) => {
        sent.push({ sessionId: 'sess-fast', mode: 'followup', message: msg });
      },
      whenIdle: async () => {},
    });
    const bridge = createSessionBridge(ctx, db, null);
    const service = createHubService(undefined, { db, guard, sessionBridge: bridge });

    const offConn = service.registerConnector({
      id: 'github',
      label: 'GitHub',
      kind: 'connector',
      panelId: 'dsh-github-panel',
      panelLabel: 'GitHub',
      health: () => ({ ok: true, detail: 'connected' }),
    });
    assert.equal(service.listConnectors().length, 1);
    assert.equal(service.getStatus().connectors.length, 1);

    const sub = service.registerSubscription({
      source: 'github',
      threadKey: 'github:org/repo#42',
      sessionId: 'sess-fast',
      owner: 'manual',
    });
    assert.equal(sub.sessionId, 'sess-fast');
    assert.equal(service.resolveSubscription('github', 'github:org/repo#42')?.id, sub.id);
    assert.equal(service.getStatus().activeSubscriptions, 1);

    let unclaimedCalls = 0;
    const offUnclaimed = service.onUnclaimedEvent(async (ev, { inboxId }) => {
      unclaimedCalls += 1;
      assert.ok(inboxId);
      if (ev.threadKey === 'wechat:room-router') {
        const claimed = service.registerSubscription({
          source: ev.source,
          threadKey: ev.threadKey,
          sessionId: 'sess-router',
          owner: 'router',
        });
        return { handled: true, subscription: claimed };
      }
      return { handled: false };
    });

    const fastRes = await service.ingest(
      makeEvent({ id: 'e-fast', threadKey: 'github:org/repo#42', entityKey: 'github:org/repo#42' }),
    );
    await new Promise((r) => setImmediate(r));
    assert.equal(fastRes.accepted, true);
    assert.equal(fastRes.routedVia, 'subscription');
    assert.equal(unclaimedCalls, 0);
    assert.equal(sent.length, 1);
    assert.equal(sent[0]?.sessionId, 'sess-fast');

    const routerRes = await service.ingest(
      makeEvent({ id: 'e-router', source: 'wechat', threadKey: 'wechat:room-router', entityKey: 'wechat:room-router' }),
    );
    assert.equal(routerRes.accepted, true);
    assert.equal(routerRes.routedVia, 'router');
    assert.equal(unclaimedCalls, 1);
    assert.equal(service.listInbox({ source: 'wechat' })[0]?.sessionId, 'sess-router');

    const fallbackRes = await service.ingest(
      makeEvent({ id: 'e-fallback', source: 'wechat', threadKey: 'wechat:room-other', entityKey: 'wechat:room-other' }),
    );
    assert.equal(fallbackRes.accepted, true);
    assert.equal(fallbackRes.routedVia, 'inbox');
    assert.equal(unclaimedCalls, 2);

    assert.equal(service.removeSubscription('github', 'github:org/repo#42'), true);
    assert.equal(service.resolveSubscription('github', 'github:org/repo#42'), null);
    offUnclaimed();
    offConn();
    assert.equal(service.listConnectors().length, 0);
  } finally {
    db.close();
  }
});

test('handledByWechatSession memo event records inbox link to original WeChat session without waking Router or subscription', async () => {
  const db = openHubDb({ inMemory: true });
  try {
    const guard = createDoorGuard();
    const { ctx, sent, agents } = makeMockSessionContext();
    agents.set('sess-stale-router', {
      session: { id: 'sess-stale-router' },
      state: { running: false },
      followup: (msg) => {
        sent.push({ sessionId: 'sess-stale-router', mode: 'followup', message: msg });
      },
      whenIdle: async () => {},
    });
    const bridge = createSessionBridge(ctx, db, null);
    const service = createHubService(undefined, { db, guard, sessionBridge: bridge });

    service.registerSubscription({
      source: 'memo',
      threadKey: 'wechat:demo-family@chatroom',
      sessionId: 'sess-stale-router',
      owner: 'router',
    });

    let unclaimedCalls = 0;
    const offUnclaimed = service.onUnclaimedEvent(async () => {
      unclaimedCalls += 1;
      return { handled: true };
    });

    const res = await service.ingest(
      makeEvent({
        id: 'evt-memo-handled',
        source: 'memo',
        type: 'memo.time_nudge.due',
        threadKey: 'wechat:demo-family@chatroom',
        entityKey: 'wechat:demo-family@chatroom',
        summary: '[待惦记] 提醒小周做八段锦',
        payload: {
          handledByWechatSession: true,
          handledSessionId: 'sess-wechat-group',
        },
      }),
    );

    assert.equal(res.accepted, true);
    assert.equal(res.routedVia, 'inbox');
    assert.equal(unclaimedCalls, 0);
    assert.equal(sent.length, 0);

    const items = service.listInbox({ source: 'memo' });
    assert.equal(items.length, 1);
    assert.equal(items[0].sessionId, 'sess-wechat-group');
    assert.equal(items[0].status, 'resolved');
    offUnclaimed();
  } finally {
    db.close();
  }
});

test('registerAdminWechatHandler and dispatchAdminWechatMessage support ordered claim, error isolation, and cleanup', async () => {
  const db = openHubDb({ inMemory: true });
  const effectCleanups: Array<() => void> = [];
  try {
    const guard = createDoorGuard();
    const service = createHubService(
      {
        effect: (fn) => {
          const off = fn();
          if (off) effectCleanups.push(off);
        },
      },
      { db, guard },
    );

    const baseMessage = {
      session: 'filehelper',
      senderId: 'wxid_admin',
      text: '看看现在的页面',
      quotedText: '上一条提醒',
      seq: 42,
      timestamp: 1_700_000_000_000,
    };

    assert.deepEqual(await service.dispatchAdminWechatMessage(baseMessage), { handled: false });

    const calls: string[] = [];
    const offFirst = service.registerAdminWechatHandler(() => {
      calls.push('first-unclaimed');
      return { handled: false };
    });
    const offVoid = service.registerAdminWechatHandler(async () => {
      calls.push('second-void');
    });
    const offThrow = service.registerAdminWechatHandler(async () => {
      calls.push('third-throw');
      throw new Error('boom');
    });
    const offClaim = service.registerAdminWechatHandler(async (msg) => {
      calls.push(`fourth-claim:${msg.text}`);
      if (msg.text.includes('页面')) {
        return {
          handled: true,
          replyText: '已截图发你',
          imagePath: '/tmp/router-shot.png',
        };
      }
      return { handled: false };
    });
    const offAfter = service.registerAdminWechatHandler(() => {
      calls.push('fifth-should-not-run');
      return { handled: true, replyText: 'late' };
    });

    const claimed = await service.dispatchAdminWechatMessage(baseMessage);
    assert.deepEqual(claimed, {
      handled: true,
      replyText: '已截图发你',
      imagePath: '/tmp/router-shot.png',
    });
    assert.deepEqual(calls, ['first-unclaimed', 'second-void', 'third-throw', 'fourth-claim:看看现在的页面']);

    calls.length = 0;
    const offAfterResult = await service.dispatchAdminWechatMessage({
      ...baseMessage,
      text: '随便聊聊',
    });
    assert.deepEqual(offAfterResult, { handled: true, replyText: 'late' });
    assert.deepEqual(calls, [
      'first-unclaimed',
      'second-void',
      'third-throw',
      'fourth-claim:随便聊聊',
      'fifth-should-not-run',
    ]);

    offClaim();
    offAfter();
    calls.length = 0;
    const unclaimedAfterDispose = await service.dispatchAdminWechatMessage(baseMessage);
    assert.deepEqual(unclaimedAfterDispose, { handled: false });
    assert.deepEqual(calls, ['first-unclaimed', 'second-void', 'third-throw']);

    offFirst();
    offVoid();
    offThrow();

    let effectBoundCalls = 0;
    service.registerAdminWechatHandler(() => {
      effectBoundCalls += 1;
      return { handled: true, replyText: 'effect-bound' };
    });
    assert.deepEqual(await service.dispatchAdminWechatMessage(baseMessage), {
      handled: true,
      replyText: 'effect-bound',
    });
    assert.equal(effectBoundCalls, 1);

    for (const cleanup of effectCleanups) cleanup();
    calls.length = 0;
    assert.deepEqual(await service.dispatchAdminWechatMessage(baseMessage), { handled: false });
    assert.deepEqual(calls, []);
    assert.equal(effectBoundCalls, 1);

    const sendWithImage: WechatSendInput = {
      chatId: 'filehelper',
      text: '截图',
      idempotencyKey: 'img-1',
      imagePath: '/tmp/shot.png',
    };
    const sendStickerOnly: WechatSendInput = {
      chatId: 'group@chatroom',
      text: '',
      idempotencyKey: 'stk-only-1',
      stickerId: 'stk_thumbs_up',
    };
    const sendTextWithSticker: WechatSendInput = {
      chatId: 'group@chatroom',
      text: '收到！',
      idempotencyKey: 'stk-combo-1',
      stickerId: 'stk_thumbs_up',
      mentions: ['Alice'],
    };
    const statusWithController: WechatTransportStatus = {
      ok: true,
      mode: 'cordis',
      healthy: true,
      ownId: 'wxid_bot',
      controllerId: 'wxid_admin',
    };
    assert.equal(sendWithImage.imagePath, '/tmp/shot.png');
    assert.equal(sendStickerOnly.stickerId, 'stk_thumbs_up');
    assert.equal(sendTextWithSticker.stickerId, 'stk_thumbs_up');
    assert.equal(statusWithController.controllerId, 'wxid_admin');
  } finally {
    db.close();
  }
});

function readDeliveredText(message: unknown): string {
  const msg = message as { content?: Array<{ text?: string }> } | undefined;
  return msg?.content?.map((item) => item.text ?? '').join('\n') ?? '';
}

test('GitHub PR inherits active Issue router subscription, forwards decisionId prompt, and reuses subscription on follow-ups', async () => {
  const db = openHubDb({ inMemory: true });
  try {
    const guard = createDoorGuard();
    const { ctx, sent, agents } = makeMockSessionContext();
    agents.set('sess-issue-243', {
      session: { id: 'sess-issue-243' },
      state: { running: false },
      followup: (msg) => {
        sent.push({ sessionId: 'sess-issue-243', mode: 'followup', message: msg });
      },
      whenIdle: async () => {},
    });
    agents.set('sess-manual', {
      session: { id: 'sess-manual' },
      state: { running: false },
      followup: (msg) => {
        sent.push({ sessionId: 'sess-manual', mode: 'followup', message: msg });
      },
      whenIdle: async () => {},
    });
    const bridge = createSessionBridge(ctx, db, null);
    const service = createHubService(undefined, { db, guard, sessionBridge: bridge });

    const now = new Date().toISOString();
    const ttl = new Date(Date.now() + 3600_000).toISOString();
    db.db
      .prepare(
        `INSERT INTO workstreams (
           id, source, workstream_key, primary_entity_key, entity_keys_json,
           workspace_path, session_id, status, mode, trust_mode,
           delivery_count, max_wakeups, ttl_expires_at, config_revision, created_at, updated_at
         ) VALUES ('ws-243', 'github', 'github:example-owner/example-repo#243', 'github:example-owner/example-repo#243', '["github:example-owner/example-repo#243"]', '/repo/example', 'sess-issue-243', 'active', 'repeat', 'triage', 0, 10, ?, 1, ?, ?)`,
      )
      .run(ttl, now, now);

    service.registerSubscription({
      source: 'github',
      threadKey: 'github:example-owner/example-repo#243',
      sessionId: 'sess-issue-243',
      workstreamId: 'ws-243',
      personaId: 'persona-gh',
      owner: 'router',
      metadata: {
        decisionId: 'dec-243',
        level: 'act',
      },
    });

    let unclaimedCalls = 0;
    const offUnclaimed = service.onUnclaimedEvent(async () => {
      unclaimedCalls += 1;
      return { handled: true };
    });

    const prRes = await service.ingest(
      makeEvent({
        id: 'evt-pr-246-review-1',
        type: 'github.pr.comment',
        threadKey: 'github:example-owner/example-repo#246',
        entityKey: 'github:example-owner/example-repo#246',
        summary: '[src/panel.ts:42] Please adjust the button padding and add a screenshot.',
        payload: {
          body: 'Please adjust the button padding and add a screenshot.',
          path: 'src/panel.ts',
          line: 42,
          linkedIssues: [243],
        },
        rawRef: {
          repo: 'example-owner/example-repo',
          number: 246,
          url: 'https://github.com/example-owner/example-repo/pull/246#discussion_r1',
        },
      }),
    );
    await new Promise((r) => setImmediate(r));

    assert.equal(prRes.accepted, true);
    assert.equal(prRes.routedVia, 'subscription');
    assert.equal(unclaimedCalls, 0);

    const inheritedSub = service.resolveSubscription('github', 'github:example-owner/example-repo#246');
    assert.ok(inheritedSub);
    assert.equal(inheritedSub.sessionId, 'sess-issue-243');
    assert.equal(inheritedSub.workstreamId, 'ws-243');
    assert.equal(inheritedSub.personaId, 'persona-gh');
    assert.equal(inheritedSub.owner, 'router');
    assert.equal(inheritedSub.metadata.decisionId, 'dec-243');
    assert.equal(inheritedSub.metadata.level, 'act');
    assert.equal(inheritedSub.metadata.linkedFromThreadKey, 'github:example-owner/example-repo#243');

    assert.equal(sent.length, 1);
    assert.equal(sent[0]?.sessionId, 'sess-issue-243');
    const firstPrompt = readDeliveredText(sent[0]?.message);
    assert.match(firstPrompt, /"summary": "\[src\/panel\.ts:42\] Please adjust the button padding and add a screenshot\."/);
    assert.match(firstPrompt, /"path": "src\/panel\.ts"/);
    assert.match(firstPrompt, /"line": 42/);
    assert.match(firstPrompt, /decisionId: dec-243/);
    assert.match(firstPrompt, /github:example-owner\/example-repo#243/);
    assert.match(firstPrompt, /router_report_result/);
    assert.match(firstPrompt, /imagePath/);
    assert.match(firstPrompt, /静默结束/);
    assert.match(firstPrompt, /不要调用 `router_report_result`/);
    assert.doesNotMatch(firstPrompt, /完成后务必调用/);

    const followUpRes = await service.ingest(
      makeEvent({
        id: 'evt-pr-246-approved-empty-body',
        type: 'github.pr.comment',
        threadKey: 'github:example-owner/example-repo#246',
        entityKey: 'github:example-owner/example-repo#246',
        summary: '[APPROVED] example-reviewer approved PR #246',
        payload: {
          body: '',
          reviewState: 'APPROVED',
        },
      }),
    );
    await new Promise((r) => setImmediate(r));

    assert.equal(followUpRes.accepted, true);
    assert.equal(followUpRes.routedVia, 'subscription');
    assert.equal(unclaimedCalls, 0);
    assert.equal(sent.length, 2);
    assert.equal(sent[1]?.sessionId, 'sess-issue-243');
    const secondPrompt = readDeliveredText(sent[1]?.message);
    assert.match(secondPrompt, /"summary": "\[APPROVED\] example-reviewer approved PR #246"/);
    assert.match(secondPrompt, /"body": "\[APPROVED\] example-reviewer approved PR #246"/);
    assert.match(secondPrompt, /"reviewState": "APPROVED"/);
    assert.match(secondPrompt, /decisionId: dec-243/);
    assert.match(secondPrompt, /router_report_result/);

    const linkedFromRes = await service.ingest(
      makeEvent({
        id: 'evt-pr-247-linked-from',
        type: 'pull_request_review',
        threadKey: 'github:example-owner/example-repo#247',
        entityKey: 'github:example-owner/example-repo#247',
        summary: 'Linked PR #247 via linkedFromIssue',
        payload: {
          body: 'Checking linkedFromIssue compatibility.',
          linkedFromIssue: 243,
        },
      }),
    );
    await new Promise((r) => setImmediate(r));

    assert.equal(linkedFromRes.accepted, true);
    assert.equal(linkedFromRes.routedVia, 'subscription');
    assert.equal(unclaimedCalls, 0);
    const inheritedFromSingle = service.resolveSubscription('github', 'github:example-owner/example-repo#247');
    assert.equal(inheritedFromSingle?.sessionId, 'sess-issue-243');
    assert.equal(inheritedFromSingle?.metadata.linkedFromThreadKey, 'github:example-owner/example-repo#243');

    service.registerSubscription({
      source: 'github',
      threadKey: 'github:example-owner/example-repo#300',
      sessionId: 'sess-manual',
      owner: 'manual',
      metadata: {
        decisionId: 'ignored-for-non-router',
      },
    });
    const manualRes = await service.ingest(
      makeEvent({
        id: 'evt-manual-300',
        threadKey: 'github:example-owner/example-repo#300',
        entityKey: 'github:example-owner/example-repo#300',
        payload: { body: 'Manual watch event' },
      }),
    );
    await new Promise((r) => setImmediate(r));

    assert.equal(manualRes.routedVia, 'subscription');
    const manualPrompt = readDeliveredText(sent[sent.length - 1]?.message);
    assert.doesNotMatch(manualPrompt, /router_report_result/);
    assert.match(manualPrompt, /watch_stage_draft/);

    offUnclaimed();
  } finally {
    db.close();
  }
});

test('buildFastPathPrompt instructs router workers to report real progress and stay silent on pure status echoes', () => {
  const now = new Date().toISOString();
  const prompt = buildFastPathPrompt({
    subscription: {
      id: 'sub-echo-1',
      source: 'github',
      threadKey: 'github:example-owner/example-repo#512',
      sessionId: 'sess-worker-512',
      workstreamId: 'ws-512',
      personaId: null,
      owner: 'router',
      metadata: {
        decisionId: 'dec-512',
        linkedFromThreadKey: 'github:example-owner/example-repo#500',
      },
      status: 'active',
      createdAt: now,
      updatedAt: now,
    },
    event: makeEvent({
      id: 'evt-pr-merged-512',
      type: 'pull_request',
      threadKey: 'github:example-owner/example-repo#512',
      entityKey: 'github:example-owner/example-repo#512',
      summary: 'PR #512 merged and closed linked Issue #500',
      payload: {
        body: '',
      },
    }),
    tier: 'triage',
  });

  assert.match(prompt, /decisionId: dec-512/);
  assert.match(prompt, /关联线索: github:example-owner\/example-repo#500 -> github:example-owner\/example-repo#512/);
  assert.match(prompt, /调用 `router_report_result`（传入 `decisionId`: `dec-512`）/);
  assert.match(prompt, /imagePath/);
  assert.match(prompt, /PR 合并、Issue 自动关闭/);
  assert.match(prompt, /直接静默结束，不要调用 `router_report_result`/);
  assert.doesNotMatch(prompt, /完成后务必调用/);
});

test('SessionBridge allows dsh-router:* messages and non-workstream owner/interactive sessions without suppressed_takeover while preserving workstream human takeover', async () => {
  const db = openHubDb({ inMemory: true });
  try {
    const guard = createDoorGuard();
    const handlers = new Map<string, Array<(...args: unknown[]) => void>>();
    const ctx: SessionBridgeContext = {
      on: (event, listener) => {
        const list = handlers.get(event) ?? [];
        list.push(listener);
        handlers.set(event, list);
        return () => {};
      },
    };
    const emit = (event: string, payload: unknown): void => {
      for (const fn of handlers.get(event) ?? []) fn(payload);
    };

    const bridge = createSessionBridge(ctx, db, null);
    bridge.mount();
    const service = createHubService(undefined, { db, guard, sessionBridge: bridge });

    let sinkCalls = 0;
    service.registerSink({
      id: 'github.draft',
      label: 'GitHub Draft',
      kind: 'idempotent',
      requiresApproval: false,
      invoke: async () => {
        sinkCalls += 1;
        return { status: 'executed', receiptId: `r-${sinkCalls}` };
      },
    });

    emit('agent/inbox/inserted', {
      agent: { id: 'sess-router-worker' },
      message: { id: 'msg-w1', role: 'user', source: { kind: 'dsh-router:worker' } },
    });
    assert.equal(bridge.isTakenOver('sess-router-worker'), false);
    const workerRes = await service.invokeSink('github.draft', {
      action: 'issue_comment',
      target: { repo: 'org/repo', number: 224 },
      payload: { body: 'ok' },
      idempotencyKey: 'k-worker-1',
      sessionId: 'sess-router-worker',
    });
    assert.equal(workerRes.status, 'executed');

    emit('agent/inbox/inserted', {
      agent: { id: 'sess-router-owner' },
      message: { id: 'msg-o1', role: 'user', source: { kind: 'user' } },
    });
    emit('agent/inbox/inserted', {
      agent: { id: 'sess-router-owner' },
      message: { id: 'msg-o2', role: 'user', source: { kind: 'dsh-router:push-receipt' } },
    });
    assert.equal(bridge.isTakenOver('sess-router-owner'), false);
    const ownerRes = await service.invokeSink('github.draft', {
      action: 'issue_comment',
      target: { repo: 'org/repo', number: 224 },
      payload: { body: 'from owner' },
      idempotencyKey: 'k-owner-1',
      sessionId: 'sess-router-owner',
    });
    assert.equal(ownerRes.status, 'executed');

    const now = new Date().toISOString();
    db.db
      .prepare(
        `INSERT INTO workstreams (
           id, source, workstream_key, primary_entity_key, entity_keys_json,
           workspace_path, session_id, status, mode, trust_mode,
           delivery_count, max_wakeups, ttl_expires_at, config_revision, created_at, updated_at
         ) VALUES (?, 'github', 'ws:gh:1', 'github:org/repo#1', '["github:org/repo#1"]',
           '/tmp/repo', 'sess-workstream', 'active', 'repeat', 'triage',
           1, 3, ?, 1, ?, ?)`,
      )
      .run('ws-takeover-1', new Date(Date.now() + 3600_000).toISOString(), now, now);

    emit('agent/inbox/inserted', {
      agent: { id: 'sess-workstream' },
      message: { id: 'msg-human-1', role: 'user', source: { kind: 'user' } },
    });
    assert.equal(bridge.isTakenOver('sess-workstream'), true);
    const blockedRes = await service.invokeSink('github.draft', {
      action: 'issue_comment',
      target: { repo: 'org/repo', number: 1 },
      payload: { body: 'should suppress' },
      idempotencyKey: 'k-ws-1',
      sessionId: 'sess-workstream',
    });
    assert.equal(blockedRes.status, 'skipped');
    assert.equal(blockedRes.detail, 'suppressed_takeover');

    bridge.dispose();
  } finally {
    db.close();
  }
});

test('invokeSink renders stickerId in staged_drafts preview_text and preserves payload_json', async () => {
  const db = openHubDb({ inMemory: true });
  try {
    const guard = createDoorGuard();
    const executedPayloads: Array<Record<string, unknown>> = [];
    const sink: ActionSink = {
      id: 'wechat.send',
      label: 'WeChat Send',
      kind: 'staged-draft',
      invoke: async (input) => {
        executedPayloads.push(input.payload);
        return { status: 'executed', detail: 'sent' };
      },
    };
    const service = createHubService(undefined, { db, guard });
    service.registerSink(sink);

    const combo = await service.invokeSink('wechat.send', {
      action: 'send',
      target: { chatId: 'team@chatroom' },
      payload: {
        chatId: 'team@chatroom',
        mentions: ['Alice'],
        text: '辛苦啦',
        stickerId: 'wardrobe_cat_nod',
      },
      idempotencyKey: 'k-sticker-combo',
    });
    assert.equal(combo.status, 'staged');
    assert.ok(combo.draftId);

    const stickerOnly = await service.invokeSink('wechat.send', {
      action: 'send',
      target: { chatId: 'team@chatroom' },
      payload: {
        chatId: 'team@chatroom',
        text: '',
        stickerId: 'wardrobe_doge_ok',
      },
      idempotencyKey: 'k-sticker-only',
    });
    assert.equal(stickerOnly.status, 'staged');
    assert.ok(stickerOnly.draftId);

    const mentionsStickerOnly = await service.invokeSink('wechat.send', {
      action: 'send',
      target: { chatId: 'team@chatroom' },
      payload: {
        chatId: 'team@chatroom',
        mentions: ['@Bob'],
        stickerId: 'wardrobe_wave',
      },
      idempotencyKey: 'k-sticker-mention-only',
    });
    assert.equal(mentionsStickerOnly.status, 'staged');
    assert.ok(mentionsStickerOnly.draftId);

    const drafts = service.listDrafts({ status: 'pending_approval' });
    const comboDraft = drafts.find((d) => d.id === combo.draftId);
    const stickerOnlyDraft = drafts.find((d) => d.id === stickerOnly.draftId);
    const mentionStickerDraft = drafts.find((d) => d.id === mentionsStickerOnly.draftId);

    assert.equal(comboDraft?.previewText, '@Alice 辛苦啦\n[表情包: wardrobe_cat_nod]');
    assert.equal(comboDraft?.payload.stickerId, 'wardrobe_cat_nod');
    assert.equal(stickerOnlyDraft?.previewText, '[表情包: wardrobe_doge_ok]');
    assert.equal(stickerOnlyDraft?.payload.stickerId, 'wardrobe_doge_ok');
    assert.equal(mentionStickerDraft?.previewText, '@Bob [表情包: wardrobe_wave]');
    assert.equal(mentionStickerDraft?.payload.stickerId, 'wardrobe_wave');

    const rawRow = db.db
      .prepare('SELECT preview_text, payload_json FROM staged_drafts WHERE id = ?')
      .get(combo.draftId) as { preview_text: string; payload_json: string };
    assert.equal(rawRow.preview_text, '@Alice 辛苦啦\n[表情包: wardrobe_cat_nod]');
    assert.equal((JSON.parse(rawRow.payload_json) as { stickerId?: string }).stickerId, 'wardrobe_cat_nod');

    const approved = await service.approveDraft(combo.draftId);
    assert.equal(approved.status, 'executed');
    assert.equal(executedPayloads.length, 1);
    assert.equal(executedPayloads[0]?.stickerId, 'wardrobe_cat_nod');
  } finally {
    db.close();
  }
});

test('onAdminMediaPending and notifyAdminMediaPending isolate listener errors and clean up via disposer and effect', async () => {
  const db = openHubDb({ inMemory: true });
  try {
    const guard = createDoorGuard();
    const effectCleanups: Array<() => void> = [];
    const service = createHubService(
      {
        effect: (cb) => {
          const cleanup = cb();
          if (typeof cleanup === 'function') effectCleanups.push(cleanup);
        },
      },
      { db, guard },
    );

    const seenA: Array<{ id: string; pending: boolean }> = [];
    const seenB: Array<{ id: string; pending: boolean }> = [];
    const offThrow = service.onAdminMediaPending(() => {
      throw new Error('listener boom');
    });
    const offA = service.onAdminMediaPending((id, pending) => {
      seenA.push({ id, pending });
    });
    service.onAdminMediaPending((id, pending) => {
      seenB.push({ id, pending });
    });

    service.notifyAdminMediaPending('   ', true);
    assert.equal(seenA.length, 0);

    service.notifyAdminMediaPending(' img-100 ', true);
    assert.deepEqual(seenA, [{ id: 'img-100', pending: true }]);
    assert.deepEqual(seenB, [{ id: 'img-100', pending: true }]);

    offA();
    offThrow();
    service.notifyAdminMediaPending('img-100', false);
    assert.equal(seenA.length, 1);
    assert.deepEqual(seenB, [
      { id: 'img-100', pending: true },
      { id: 'img-100', pending: false },
    ]);

    for (const fn of effectCleanups) fn();
    service.notifyAdminMediaPending('img-101', true);
    assert.equal(seenB.length, 2);

    let receivedThumbFlag: boolean | undefined;
    service.registerAdminWechatHandler((msg) => {
      receivedThumbFlag = msg.imageThumbnailOnly;
      return { handled: true };
    });
    const res = await service.dispatchAdminWechatMessage({
      session: 'wxid_owner',
      senderId: 'wxid_owner',
      text: '',
      imagePath: '/tmp/thumb.jpg',
      imageThumbnailOnly: true,
    });
    assert.equal(res.handled, true);
    assert.equal(receivedThumbFlag, true);
  } finally {
    db.close();
  }
});

test('invokeSink honors verified approved flag while preserving explicit stageOnly and staged-draft sinks', async () => {
  const db = openHubDb({ inMemory: true });
  try {
    const guard = createDoorGuard();
    const service = createHubService({}, { db, guard });

    const executed: Array<Record<string, unknown>> = [];
    service.registerSink({
      id: 'wxarc.send',
      label: 'WeChat Send',
      kind: 'irreversible-gui',
      requiresApproval: true,
      async invoke(input) {
        executed.push(input.payload);
        return { status: 'executed', receiptId: `rcpt_${executed.length}` };
      },
    });
    service.registerSink({
      id: 'github.draft',
      label: 'GitHub Draft',
      kind: 'staged-draft',
      requiresApproval: true,
      async invoke() {
        return { status: 'executed', receiptId: 'gh_1' };
      },
    });

    const stagedImage = await service.invokeSink('wxarc.send', {
      action: 'send',
      target: { chatId: 'wxid_owner' },
      payload: { text: '', imagePath: '/tmp/chart.png' },
      idempotencyKey: 'img-stage-1',
    });
    assert.equal(stagedImage.status, 'staged');
    const draft = service.listDrafts({ status: 'pending_approval' }).find((d) => d.id === stagedImage.draftId);
    assert.equal(draft?.previewText, '[图片: chart.png]');

    const directApproved = await service.invokeSink('wxarc.send', {
      action: 'send',
      target: { chatId: 'wxid_owner' },
      payload: { text: '', stickerId: 'ef5bcc53b4e93a5d' },
      idempotencyKey: 'stk-approved-1',
      approved: true,
    });
    assert.equal(directApproved.status, 'executed');
    assert.equal(executed.length, 1);
    assert.equal(executed[0]?.stickerId, 'ef5bcc53b4e93a5d');

    const explicitStage = await service.invokeSink('wxarc.send', {
      action: 'send',
      target: { chatId: 'wxid_owner' },
      payload: { text: 'hold' },
      idempotencyKey: 'explicit-stage-1',
      approved: true,
      stageOnly: true,
    });
    assert.equal(explicitStage.status, 'staged');

    const ghAlwaysStages = await service.invokeSink('github.draft', {
      action: 'comment',
      target: { repo: 'o/r', number: 1 },
      payload: { body: 'draft' },
      idempotencyKey: 'gh-stage-1',
      approved: true,
    });
    assert.equal(ghAlwaysStages.status, 'staged');
  } finally {
    db.close();
  }
});

test('downgraded autonomous rule enforces real DSH permissionPresets/sandboxPolicy and approval.setPolicy(agent) on spawned session', async () => {
  const db = openHubDb({ inMemory: true });
  try {
    const guard = createDoorGuard();
    const { ctx, agents } = makeMockSessionContext();
    const presetCalls: Array<{ session: unknown; sessionId: string; mode: string }> = [];
    const approvalCalls: Array<{ agent: DshAgent; sessionId: string; policy: string }> = [];
    const presetModes = new Map<unknown, string>();
    const policyModes = new Map<unknown, string>();
    ctx.permissionPresets = {
      set: (session, mode) => {
        const id = (session as { id?: string } | undefined)?.id ?? '';
        presetCalls.push({ session, sessionId: id, mode });
        presetModes.set(session, mode);
        return true;
      },
      permissionState: (session) => ({ sandbox: presetModes.get(session) ?? 'workspace-write' }),
    };
    ctx.approval = {
      setPolicy: (agent, policy) => {
        const id = agent?.id ?? agent?.session?.id ?? '';
        approvalCalls.push({ agent, sessionId: id, policy });
        policyModes.set(agent.session, policy);
        return true;
      },
      effectivePolicy: (session) => policyModes.get(session) ?? 'ask',
    };
    const bridge = createSessionBridge(ctx, db, null);
    const service = createHubService(undefined, { db, guard, sessionBridge: bridge });

    service.registerResolver({
      id: 'gh-auto-res',
      sources: ['github'],
      resolve: async (event) => ({
        workspacePath: event.payload?.sensitive ? '/repo/sensitive' : '/repo/normal',
        workstreamKey: event.threadKey,
        suggestedTitle: event.summary,
        sensitiveWorkspace: Boolean(event.payload?.sensitive),
      }),
    });
    service.registerRule({
      id: 'rule-autonomous',
      name: 'Autonomous GH',
      enabled: true,
      priority: 10,
      match: { source: 'github' },
      handler: {
        tier: 'autonomous',
        sessionPolicy: 'reuse-or-spawn',
        ownerLogins: ['example-owner'],
        requiredLabel: 'auto-ok',
      },
    });

    const downgradedByTrust = await service.ingest(
      makeEvent({
        id: 'evt-downgrade-trust',
        threadKey: 'github:org/repo#101',
        entityKey: 'github:org/repo#101',
        actor: { id: 'u2', login: 'external-user' },
        trustLevel: 'triage',
        payload: { body: 'run autonomous', labels: ['auto-ok'] },
      }),
    );
    assert.equal(downgradedByTrust.routedVia, 'rule');
    const wsTrust = service.listWorkstreams().find((w) => w.workstreamKey === 'github:org/repo#101');
    assert.equal(wsTrust?.trustMode, 'triage');
    assert.ok(wsTrust?.sessionId);
    const trustAgent = agents.get(wsTrust!.sessionId!);
    assert.ok(trustAgent);
    const trustPreset = presetCalls.filter((x) => x.sessionId === wsTrust?.sessionId);
    assert.ok(trustPreset.length >= 1);
    assert.ok(trustPreset.every((x) => x.session === trustAgent.session && x.mode === 'read-only'));
    const trustApproval = approvalCalls.filter((x) => x.sessionId === wsTrust?.sessionId);
    assert.ok(trustApproval.length >= 1);
    assert.ok(trustApproval.every((x) => x.agent === trustAgent && x.policy === 'never'));

    const downgradedBySensitive = await service.ingest(
      makeEvent({
        id: 'evt-downgrade-sensitive',
        threadKey: 'github:org/repo#102',
        entityKey: 'github:org/repo#102',
        actor: { id: 'u1', login: 'example-owner' },
        trustLevel: 'owner',
        payload: { body: 'run sensitive', labels: ['auto-ok'], sensitive: true },
      }),
    );
    assert.equal(downgradedBySensitive.routedVia, 'rule');
    const wsSensitive = service.listWorkstreams().find((w) => w.workstreamKey === 'github:org/repo#102');
    assert.equal(wsSensitive?.trustMode, 'triage');
    assert.ok(wsSensitive?.sessionId);
    const sensitiveAgent = agents.get(wsSensitive!.sessionId!);
    assert.ok(sensitiveAgent);
    assert.equal(presetCalls.filter((x) => x.sessionId === wsSensitive?.sessionId)[0]?.mode, 'read-only');
    assert.equal(approvalCalls.filter((x) => x.sessionId === wsSensitive?.sessionId)[0]?.agent, sensitiveAgent);

    const verifiedAutonomous = await service.ingest(
      makeEvent({
        id: 'evt-verified-auto',
        threadKey: 'github:org/repo#103',
        entityKey: 'github:org/repo#103',
        actor: { id: 'u1', login: 'example-owner' },
        trustLevel: 'owner',
        payload: { body: 'run verified', labels: ['auto-ok'] },
      }),
    );
    assert.equal(verifiedAutonomous.routedVia, 'rule');
    const wsAuto = service.listWorkstreams().find((w) => w.workstreamKey === 'github:org/repo#103');
    assert.equal(wsAuto?.trustMode, 'autonomous');
    assert.ok(wsAuto?.sessionId);
    assert.equal(presetCalls.filter((x) => x.sessionId === wsAuto?.sessionId).length, 0);
    assert.equal(approvalCalls.filter((x) => x.sessionId === wsAuto?.sessionId).length, 0);
  } finally {
    db.close();
  }
});

test('reusing an autonomous workstream session on a downgraded event downgrades trust_mode and enforces read-only before delivery', async () => {
  const db = openHubDb({ inMemory: true });
  try {
    const guard = createDoorGuard();
    const timeline: string[] = [];
    const approvalTargets: DshAgent[] = [];
    const agents = new Map<string, DshAgent>();
    let seq = 0;

    const ctx: SessionBridgeContext = {
      workspaceRegistry: {
        resolveByPath: async (p) => ({ id: `ws:${p}` }),
        create: async (p) => ({ id: `ws:${p}` }),
      },
      sessionController: {
        create: async () => {
          const sessionId = `sess-${++seq}`;
          agents.set(sessionId, {
            id: sessionId,
            session: { id: sessionId },
            state: { running: false },
            followup: () => {
              timeline.push(`followup:${sessionId}`);
            },
            whenIdle: async () => {},
          });
          return { sessionId };
        },
        resolveAgent: async (sessionId) => {
          const agent = agents.get(sessionId);
          return agent ? { agent } : { error: { code: 'session/not-found' } };
        },
      },
      permissionPresets: {
        set: (session, mode) => {
          const id = (session as { id?: string } | undefined)?.id ?? '';
          timeline.push(`preset:${id}:${mode}`);
        },
        permissionState: () => ({ sandbox: 'read-only' }),
      },
      sandboxPolicy: {
        overrideOf: () => ({ mode: 'read-only' }),
      },
      approval: {
        setPolicy: (agent, policy) => {
          approvalTargets.push(agent);
          const id = agent?.id ?? agent?.session?.id ?? '';
          timeline.push(`approval:${id}:${policy}`);
        },
        effectivePolicy: () => 'never',
      },
    };

    const bridge = createSessionBridge(ctx, db, null);
    const service = createHubService(undefined, { db, guard, sessionBridge: bridge });

    service.registerResolver({
      id: 'gh-reuse-res',
      sources: ['github'],
      resolve: async (event) => ({
        workspacePath: '/repo/shared',
        workstreamKey: event.threadKey,
        suggestedTitle: event.summary,
      }),
    });
    service.registerRule({
      id: 'rule-autonomous-reuse',
      name: 'Autonomous Reuse GH',
      enabled: true,
      priority: 10,
      match: { source: 'github' },
      handler: {
        tier: 'autonomous',
        sessionPolicy: 'reuse-or-spawn',
        ownerLogins: ['example-owner'],
        requiredLabel: 'auto-ok',
      },
    });

    const first = await service.ingest(
      makeEvent({
        id: 'evt-reuse-owner-1',
        threadKey: 'github:org/repo#201',
        entityKey: 'github:org/repo#201',
        actor: { id: 'u1', login: 'example-owner' },
        trustLevel: 'owner',
        payload: { body: 'start autonomous', labels: ['auto-ok'] },
      }),
    );
    assert.equal(first.routedVia, 'rule');
    const wsAfterOwner = service.listWorkstreams().find((w) => w.workstreamKey === 'github:org/repo#201');
    assert.equal(wsAfterOwner?.trustMode, 'autonomous');
    assert.equal(wsAfterOwner?.sessionId, 'sess-1');
    assert.deepEqual(timeline, ['followup:sess-1']);

    const second = await service.ingest(
      makeEvent({
        id: 'evt-reuse-untrusted-2',
        threadKey: 'github:org/repo#201',
        entityKey: 'github:org/repo#201',
        actor: { id: 'u2', login: 'external-user' },
        trustLevel: 'triage',
        payload: { body: 'untrusted follow-up', labels: ['auto-ok'] },
      }),
    );
    assert.equal(second.routedVia, 'rule');
    const wsAfterDowngrade = service.listWorkstreams().find((w) => w.workstreamKey === 'github:org/repo#201');
    assert.equal(wsAfterDowngrade?.sessionId, 'sess-1');
    assert.equal(wsAfterDowngrade?.trustMode, 'triage');
    const dbRow = db.db
      .prepare('SELECT trust_mode FROM workstreams WHERE workstream_key = ?')
      .get('github:org/repo#201') as { trust_mode?: string } | undefined;
    assert.equal(dbRow?.trust_mode, 'triage');
    assert.equal(approvalTargets[0], agents.get('sess-1'));
    assert.deepEqual(timeline, [
      'followup:sess-1',
      'preset:sess-1:read-only',
      'approval:sess-1:never',
      'followup:sess-1',
    ]);

    const third = await service.ingest(
      makeEvent({
        id: 'evt-reuse-owner-3',
        threadKey: 'github:org/repo#201',
        entityKey: 'github:org/repo#201',
        actor: { id: 'u1', login: 'example-owner' },
        trustLevel: 'owner',
        payload: { body: 'later owner reply', labels: ['auto-ok'] },
      }),
    );
    assert.equal(third.routedVia, 'rule');
    const wsAfterThird = service.listWorkstreams().find((w) => w.workstreamKey === 'github:org/repo#201');
    assert.equal(wsAfterThird?.trustMode, 'triage');
    assert.deepEqual(timeline, [
      'followup:sess-1',
      'preset:sess-1:read-only',
      'approval:sess-1:never',
      'followup:sess-1',
      'preset:sess-1:read-only',
      'approval:sess-1:never',
      'followup:sess-1',
    ]);
  } finally {
    db.close();
  }
});

test('Hub fails closed and aborts delivery when read-only enforcement cannot be verified on spawned, reused, or non-router subscribed sessions', async () => {
  const db = openHubDb({ inMemory: true });
  try {
    const guard = createDoorGuard();
    const delivered: string[] = [];
    const agents = new Map<string, DshAgent>();
    let seq = 0;
    let failNextResolve = false;
    let throwOnPreset = false;

    const ctx: SessionBridgeContext = {
      workspaceRegistry: {
        resolveByPath: async (p) => ({ id: `ws:${p}` }),
        create: async (p) => ({ id: `ws:${p}` }),
      },
      sessionController: {
        create: async () => {
          const sessionId = `sess-${++seq}`;
          agents.set(sessionId, {
            id: sessionId,
            session: { id: sessionId },
            state: { running: false },
            followup: () => {
              delivered.push(sessionId);
            },
            whenIdle: async () => {},
          });
          return { sessionId };
        },
        resolveAgent: async (sessionId) => {
          if (failNextResolve) {
            failNextResolve = false;
            return { error: { code: 'session/writer-held' } };
          }
          const agent = agents.get(sessionId);
          return agent ? { agent } : { error: { code: 'session/not-found' } };
        },
      },
      logger: { warn: () => {}, info: () => {} },
    };

    const bridge = createSessionBridge(ctx, db, null);
    const service = createHubService(undefined, { db, guard, sessionBridge: bridge });
    service.registerResolver({
      id: 'gh-fc-res',
      sources: ['github'],
      resolve: async (event) => ({
        workspacePath: '/repo/fc',
        workstreamKey: event.threadKey,
        suggestedTitle: event.summary,
      }),
    });
    service.registerRule({
      id: 'rule-fc',
      name: 'Autonomous FC',
      enabled: true,
      priority: 10,
      match: { source: 'github' },
      handler: {
        tier: 'autonomous',
        sessionPolicy: 'reuse-or-spawn',
        ownerLogins: ['example-owner'],
        requiredLabel: 'auto-ok',
      },
    });

    const missingServicesSpawn = await service.ingest(
      makeEvent({
        id: 'evt-fc-missing-spawn',
        threadKey: 'github:org/repo#301',
        entityKey: 'github:org/repo#301',
        actor: { id: 'u2', login: 'external-user' },
        trustLevel: 'triage',
        payload: { body: 'downgraded spawn without services', labels: ['auto-ok'] },
      }),
    );
    assert.equal(missingServicesSpawn.routedVia, 'inbox');
    assert.equal(delivered.length, 0);

    const ownerFirst = await service.ingest(
      makeEvent({
        id: 'evt-fc-owner-302',
        threadKey: 'github:org/repo#302',
        entityKey: 'github:org/repo#302',
        actor: { id: 'u1', login: 'example-owner' },
        trustLevel: 'owner',
        payload: { body: 'autonomous ok', labels: ['auto-ok'] },
      }),
    );
    assert.equal(ownerFirst.routedVia, 'rule');
    assert.equal(delivered.length, 1);

    const missingServicesReuse = await service.ingest(
      makeEvent({
        id: 'evt-fc-untrusted-302-missing',
        threadKey: 'github:org/repo#302',
        entityKey: 'github:org/repo#302',
        actor: { id: 'u2', login: 'external-user' },
        trustLevel: 'triage',
        payload: { body: 'reuse without services', labels: ['auto-ok'] },
      }),
    );
    assert.equal(missingServicesReuse.routedVia, 'inbox');
    assert.equal(delivered.length, 1);

    ctx.permissionPresets = {
      set: () => {
        if (throwOnPreset) throw new Error('preset_failed');
        return true;
      },
      permissionState: () => ({ sandbox: throwOnPreset ? 'workspace-write' : 'read-only' }),
    };
    ctx.approval = {
      setPolicy: () => true,
      effectivePolicy: () => 'never',
    };

    failNextResolve = true;
    const transientResolveFail = await service.ingest(
      makeEvent({
        id: 'evt-fc-untrusted-302-resolve',
        threadKey: 'github:org/repo#302',
        entityKey: 'github:org/repo#302',
        actor: { id: 'u2', login: 'external-user' },
        trustLevel: 'triage',
        payload: { body: 'first resolve fails', labels: ['auto-ok'] },
      }),
    );
    assert.equal(transientResolveFail.routedVia, 'inbox');
    assert.equal(delivered.length, 1);

    throwOnPreset = true;
    const setterThrows = await service.ingest(
      makeEvent({
        id: 'evt-fc-untrusted-302-throw',
        threadKey: 'github:org/repo#302',
        entityKey: 'github:org/repo#302',
        actor: { id: 'u2', login: 'external-user' },
        trustLevel: 'triage',
        payload: { body: 'setter throws', labels: ['auto-ok'] },
      }),
    );
    assert.equal(setterThrows.routedVia, 'inbox');
    assert.equal(delivered.length, 1);

    const subSessionId = delivered[0]!;
    service.registerSubscription({
      source: 'github',
      threadKey: 'github:org/repo#303',
      sessionId: subSessionId,
      owner: 'manual',
      metadata: { tier: 'autonomous' },
    });
    const manualSubBlocked = await service.ingest(
      makeEvent({
        id: 'evt-fc-sub-303-blocked',
        threadKey: 'github:org/repo#303',
        entityKey: 'github:org/repo#303',
        actor: { id: 'u2', login: 'external-user' },
        trustLevel: 'triage',
        payload: { body: 'manual sub downgraded when preset throws' },
      }),
    );
    assert.equal(manualSubBlocked.routedVia, 'inbox');
    assert.equal(delivered.length, 1);

    throwOnPreset = false;
    const manualSubOk = await service.ingest(
      makeEvent({
        id: 'evt-fc-sub-303-ok',
        threadKey: 'github:org/repo#303',
        entityKey: 'github:org/repo#303',
        actor: { id: 'u2', login: 'external-user' },
        trustLevel: 'triage',
        payload: { body: 'manual sub succeeds once read-only enforced' },
      }),
    );
    assert.equal(manualSubOk.routedVia, 'subscription');
    assert.equal(delivered.length, 2);
  } finally {
    db.close();
  }
});

test('SessionBridge rejects false returns, unverified hooks, and enforces read-only on swapped TOCTOU delivery agent', async () => {
  const db = openHubDb({ inMemory: true });
  try {
    const deliveredAgents: DshAgent[] = [];
    const presetApplied = new Set<unknown>();
    const approvalApplied = new Set<DshAgent>();
    let presetReturn: boolean | undefined = true;
    let approvalReturn: boolean | undefined = true;
    let overrideMode = 'read-only';
    let effectivePolicyValue = 'never';
    let resolveCount = 0;

    const agentV1: DshAgent = {
      id: 'sess-toctou',
      session: { id: 'sess-toctou', metadata: { version: 1 } },
      state: { running: false },
      followup: () => {
        deliveredAgents.push(agentV1);
      },
      whenIdle: async () => {},
    };
    const agentV2: DshAgent = {
      id: 'sess-toctou',
      session: { id: 'sess-toctou', metadata: { version: 2 } },
      state: { running: false },
      followup: () => {
        deliveredAgents.push(agentV2);
      },
      whenIdle: async () => {},
    };

    const ctx: SessionBridgeContext = {
      sessionController: {
        resolveAgent: async () => {
          resolveCount += 1;
          return { agent: resolveCount === 1 ? agentV1 : agentV2 };
        },
      },
      permissionPresets: {
        set: (session) => {
          if (presetReturn === false) return false;
          presetApplied.add(session);
          return presetReturn;
        },
      },
      sandboxPolicy: {
        overrideOf: (session) => (presetApplied.has(session) ? { mode: overrideMode } : { mode: 'workspace-write' }),
      },
      approval: {
        setPolicy: (agent) => {
          if (approvalReturn === false) return false;
          approvalApplied.add(agent);
          return approvalReturn;
        },
        effectivePolicy: () => effectivePolicyValue,
      },
      logger: { warn: () => {}, info: () => {} },
    };

    const bridge = createSessionBridge(ctx, db, null);

    presetReturn = false;
    assert.equal(await bridge.enforceReadOnlySession('sess-toctou'), false);
    presetReturn = true;

    approvalReturn = false;
    const blockedApproval = await bridge.deliverToSession('sess-toctou', {
      text: 'should block',
      requireReadOnly: true,
    });
    assert.equal(blockedApproval.ok, false);
    assert.equal(blockedApproval.reason, 'read_only_enforcement_failed');
    assert.equal(deliveredAgents.length, 0);
    approvalReturn = true;

    overrideMode = 'workspace-write';
    const blockedOverride = await bridge.deliverToSession('sess-toctou', {
      text: 'override mismatch',
      requireReadOnly: true,
    });
    assert.equal(blockedOverride.ok, false);
    assert.equal(blockedOverride.reason, 'read_only_enforcement_failed');
    overrideMode = 'read-only';

    effectivePolicyValue = 'ask';
    const blockedPolicy = await bridge.deliverToSession('sess-toctou', {
      text: 'policy mismatch',
      requireReadOnly: true,
    });
    assert.equal(blockedPolicy.ok, false);
    assert.equal(blockedPolicy.reason, 'read_only_enforcement_failed');
    effectivePolicyValue = 'never';

    resolveCount = 0;
    presetApplied.clear();
    approvalApplied.clear();
    assert.equal(await bridge.enforceReadOnlySession('sess-toctou'), true);
    assert.equal(presetApplied.has(agentV1.session), true);
    assert.equal(presetApplied.has(agentV2.session), false);

    const swappedDelivery = await bridge.deliverToSession('sess-toctou', {
      text: 'toctou swapped agent',
      requireReadOnly: true,
    });
    assert.equal(swappedDelivery.ok, true);
    assert.equal(deliveredAgents.length, 1);
    assert.equal(deliveredAgents[0], agentV2);
    assert.equal(presetApplied.has(agentV2.session), true);
    assert.equal(approvalApplied.has(agentV2), true);
  } finally {
    db.close();
  }
});

test('non-router fast-path subscription preserves downgraded workstream trust_mode and requires read-only on subsequent owner events', async () => {
  const db = openHubDb({ inMemory: true });
  try {
    const guard = createDoorGuard();
    const { ctx, sent, agents } = makeMockSessionContext();
    let allowReadOnly = true;
    const presetCalls: string[] = [];
    ctx.permissionPresets = {
      set: (session, mode) => {
        if (!allowReadOnly) return false;
        const id = (session as { id?: string } | undefined)?.id ?? '';
        presetCalls.push(`${id}:${mode}`);
        return true;
      },
      permissionState: () => ({ sandbox: allowReadOnly ? 'read-only' : 'workspace-write' }),
    };
    ctx.approval = {
      setPolicy: () => allowReadOnly,
      effectivePolicy: () => (allowReadOnly ? 'never' : 'ask'),
    };
    ctx.logger = { warn: () => {}, info: () => {} };

    const bridge = createSessionBridge(ctx, db, null);
    const service = createHubService(undefined, { db, guard, sessionBridge: bridge });
    service.registerResolver({
      id: 'gh-fp-res',
      sources: ['github'],
      resolve: async (event) => ({
        workspacePath: '/repo/fp',
        workstreamKey: event.threadKey,
        suggestedTitle: event.summary,
      }),
    });
    service.registerRule({
      id: 'rule-fp-auto',
      name: 'Autonomous FP',
      enabled: true,
      priority: 10,
      match: { source: 'github' },
      handler: {
        tier: 'autonomous',
        sessionPolicy: 'reuse-or-spawn',
        ownerLogins: ['example-owner'],
        requiredLabel: 'auto-ok',
      },
    });

    const first = await service.ingest(
      makeEvent({
        id: 'evt-fp-1',
        threadKey: 'github:org/repo#350',
        entityKey: 'github:org/repo#350',
        actor: { id: 'u1', login: 'example-owner' },
        trustLevel: 'owner',
        payload: { body: 'owner init', labels: ['auto-ok'] },
      }),
    );
    assert.equal(first.routedVia, 'rule');
    const ws = service.listWorkstreams().find((w) => w.workstreamKey === 'github:org/repo#350');
    assert.ok(ws?.id && ws.sessionId);
    assert.equal(ws.trustMode, 'autonomous');
    assert.equal(sent.length, 1);

    service.registerSubscription({
      source: 'github',
      threadKey: 'github:org/repo#350',
      workstreamId: ws.id,
      sessionId: ws.sessionId,
      owner: 'manual',
      metadata: { tier: 'autonomous' },
    });

    allowReadOnly = false;
    const untrustedBlocked = await service.ingest(
      makeEvent({
        id: 'evt-fp-2',
        threadKey: 'github:org/repo#350',
        entityKey: 'github:org/repo#350',
        actor: { id: 'u2', login: 'external-user' },
        trustLevel: 'triage',
        payload: { body: 'external comment' },
      }),
    );
    assert.equal(untrustedBlocked.routedVia, 'inbox');
    assert.equal(sent.length, 1);
    const downgradedWs = service.listWorkstreams().find((w) => w.id === ws.id);
    assert.equal(downgradedWs?.trustMode, 'triage');

    const ownerAfterDowngradeBlocked = await service.ingest(
      makeEvent({
        id: 'evt-fp-3',
        threadKey: 'github:org/repo#350',
        entityKey: 'github:org/repo#350',
        actor: { id: 'u1', login: 'example-owner' },
        trustLevel: 'owner',
        payload: { body: 'owner follow-up while read-only broken' },
      }),
    );
    assert.equal(ownerAfterDowngradeBlocked.routedVia, 'inbox');
    assert.equal(sent.length, 1);

    allowReadOnly = true;
    const ownerAfterDowngradeOk = await service.ingest(
      makeEvent({
        id: 'evt-fp-4',
        threadKey: 'github:org/repo#350',
        entityKey: 'github:org/repo#350',
        actor: { id: 'u1', login: 'example-owner' },
        trustLevel: 'owner',
        payload: { body: 'owner follow-up once read-only works' },
      }),
    );
    assert.equal(ownerAfterDowngradeOk.routedVia, 'subscription');
    assert.equal(sent.length, 2);
    assert.ok(agents.get(ws.sessionId));
    assert.deepEqual(presetCalls, [`${ws.sessionId}:read-only`]);
    const inboxRow = service.listInbox({ source: 'github' }).find((i) => i.eventId === 'evt-fp-4');
    assert.equal(inboxRow?.tier, 'triage');
  } finally {
    db.close();
  }
});

test('maxAutoSessionsPerHour circuit breaker counts newly created sessions immediately even when read-only enforcement fails', async () => {
  const db = openHubDb({ inMemory: true });
  try {
    const guard = createDoorGuard();
    let createdCount = 0;
    const createdIds: string[] = [];
    const agents = new Map<string, DshAgent>();

    const ctx: SessionBridgeContext = {
      workspaceRegistry: {
        resolveByPath: async (p) => ({ id: `ws:${p}` }),
        create: async (p) => ({ id: `ws:${p}` }),
      },
      sessionController: {
        create: async () => {
          const sessionId = `sess-cb-${++createdCount}`;
          createdIds.push(sessionId);
          agents.set(sessionId, {
            id: sessionId,
            session: { id: sessionId },
            state: { running: false },
            followup: () => {},
            whenIdle: async () => {},
          });
          return { sessionId };
        },
        resolveAgent: async (sessionId) => {
          const agent = agents.get(sessionId);
          return agent ? { agent } : { error: { code: 'session/not-found' } };
        },
      },
      permissionPresets: {
        set: () => false,
      },
      approval: {
        setPolicy: () => true,
      },
      logger: { warn: () => {}, info: () => {} },
    };

    const bridge = createSessionBridge(ctx, db, null);
    const service = createHubService(undefined, {
      db,
      guard,
      sessionBridge: bridge,
      maxAutoSessionsPerHour: 2,
    });
    service.registerResolver({
      id: 'gh-cb-res',
      sources: ['github'],
      resolve: async (event) => ({
        workspacePath: '/repo/cb',
        workstreamKey: event.threadKey,
        suggestedTitle: event.summary,
      }),
    });
    service.registerRule({
      id: 'rule-cb',
      name: 'Triage CB',
      enabled: true,
      priority: 10,
      match: { source: 'github' },
      handler: {
        tier: 'triage',
        sessionPolicy: 'reuse-or-spawn',
      },
    });

    for (let i = 1; i <= 5; i += 1) {
      await service.ingest(
        makeEvent({
          id: `evt-cb-${i}`,
          threadKey: `github:org/repo#${400 + i}`,
          entityKey: `github:org/repo#${400 + i}`,
          trustLevel: 'triage',
        }),
      );
    }

    assert.equal(createdCount, 2);
    const logCount = (
      db.db
        .prepare(`SELECT COUNT(*) AS c FROM circuit_breaker_log WHERE bucket = 'auto_session'`)
        .get() as { c: number }
    ).c;
    assert.equal(logCount, 2);
    for (const orphanId of createdIds) {
      const principal = service.getSessionPrincipal(orphanId);
      assert.equal(principal?.role, 'external_chat');
      assert.equal(principal?.tier, 0);
    }
  } finally {
    db.close();
  }
});

test('SessionBridge requires mandatory read-back verification and blocks pre-dispatch concurrent mutation', async () => {
  const db = openHubDb({ inMemory: true });
  try {
    const delivered: string[] = [];
    const agent: DshAgent = {
      id: 'sess-rb',
      session: { id: 'sess-rb' },
      state: { running: false },
      followup: () => {
        delivered.push('sent');
      },
      whenIdle: async () => {},
    };

    const noReadbackCtx: SessionBridgeContext = {
      sessionController: { resolveAgent: async () => ({ agent }) },
      permissionPresets: { set: () => true },
      approval: { setPolicy: () => true },
      logger: { warn: () => {}, info: () => {} },
    };
    const noReadbackBridge = createSessionBridge(noReadbackCtx, db, null);
    const noReadbackRes = await noReadbackBridge.deliverToSession('sess-rb', {
      text: 'missing readback verifiers',
      requireReadOnly: true,
    });
    assert.equal(noReadbackRes.ok, false);
    assert.equal(noReadbackRes.reason, 'read_only_enforcement_failed');
    assert.equal(delivered.length, 0);

    const askApprovalCtx: SessionBridgeContext = {
      sessionController: { resolveAgent: async () => ({ agent }) },
      permissionPresets: {
        set: () => true,
        permissionState: () => ({ sandbox: 'read-only', approval: 'ask' }),
      },
      approval: { setPolicy: () => true },
      logger: { warn: () => {}, info: () => {} },
    };
    const askApprovalBridge = createSessionBridge(askApprovalCtx, db, null);
    const askApprovalRes = await askApprovalBridge.deliverToSession('sess-rb', {
      text: 'approval is ask not never',
      requireReadOnly: true,
    });
    assert.equal(askApprovalRes.ok, false);
    assert.equal(askApprovalRes.reason, 'read_only_enforcement_failed');
    assert.equal(delivered.length, 0);

    let liveSandbox = 'workspace-write';
    let liveApproval = 'ask';
    let flipOnGetState = true;
    const mutatingAgent: DshAgent = {
      id: 'sess-mut',
      session: { id: 'sess-mut' },
      getState: () => {
        if (flipOnGetState) {
          flipOnGetState = false;
          liveSandbox = 'workspace-write';
          liveApproval = 'ask';
        }
        return { running: false };
      },
      followup: () => {
        delivered.push('mut-sent');
      },
      whenIdle: async () => {},
    };
    const mutCtx: SessionBridgeContext = {
      sessionController: { resolveAgent: async () => ({ agent: mutatingAgent }) },
      permissionPresets: {
        set: (_session, mode) => {
          liveSandbox = mode;
          return true;
        },
        permissionState: () => ({ sandbox: liveSandbox, approval: liveApproval }),
      },
      approval: {
        setPolicy: (_agent, policy) => {
          liveApproval = policy;
          return true;
        },
        effectivePolicy: () => liveApproval,
      },
      logger: { warn: () => {}, info: () => {} },
    };
    const mutBridge = createSessionBridge(mutCtx, db, null);
    const mutatedRes = await mutBridge.deliverToSession('sess-mut', {
      text: 'mutated before dispatch',
      requireReadOnly: true,
    });
    assert.equal(mutatedRes.ok, false);
    assert.equal(mutatedRes.reason, 'read_only_enforcement_failed');
    assert.equal(delivered.length, 0);

    const cleanRes = await mutBridge.deliverToSession('sess-mut', {
      text: 'unmutated delivery',
      requireReadOnly: true,
    });
    assert.equal(cleanRes.ok, true);
    assert.equal(delivered.length, 1);
  } finally {
    db.close();
  }
});

test('Hub serializes concurrent per-session deliveries, propagates shared-session downgrade across workstreams, and records effective receipt trust_mode', async () => {
  const db = openHubDb({ inMemory: true });
  try {
    const guard = createDoorGuard();
    let allowReadOnly = true;
    let delayFirstResolve = false;
    let releaseFirstResolve: () => void = () => {};
    const delivered: Array<{ sessionId: string; tier: unknown }> = [];
    const agents = new Map<string, DshAgent>();
    const sandboxBySession = new Map<unknown, string>();
    const approvalBySession = new Map<unknown, string>();
    let seq = 0;

    const ctx: SessionBridgeContext = {
      workspaceRegistry: {
        resolveByPath: async (p) => ({ id: `ws:${p}` }),
        create: async (p) => ({ id: `ws:${p}` }),
      },
      sessionController: {
        create: async () => {
          const sessionId = `sess-ser-${++seq}`;
          agents.set(sessionId, {
            id: sessionId,
            session: { id: sessionId },
            state: { running: false },
            followup: (msg) => {
              const tier = (msg as { source?: { tier?: unknown } })?.source?.tier;
              delivered.push({ sessionId, tier });
            },
            whenIdle: async () => {},
          });
          return { sessionId };
        },
        resolveAgent: async (sessionId) => {
          if (delayFirstResolve) {
            delayFirstResolve = false;
            await new Promise<void>((resolve) => {
              releaseFirstResolve = resolve;
            });
          }
          const agent = agents.get(sessionId);
          return agent ? { agent } : { error: { code: 'session/not-found' } };
        },
      },
      permissionPresets: {
        set: (session, mode) => {
          if (!allowReadOnly) return false;
          sandboxBySession.set(session, mode);
          return true;
        },
        permissionState: (session) => ({
          sandbox: sandboxBySession.get(session) ?? 'workspace-write',
          approval: approvalBySession.get(session) ?? 'ask',
        }),
      },
      approval: {
        setPolicy: (agent, policy) => {
          if (!allowReadOnly) return false;
          approvalBySession.set(agent.session, policy);
          return true;
        },
        effectivePolicy: (session) => approvalBySession.get(session) ?? 'ask',
      },
      logger: { warn: () => {}, info: () => {} },
    };

    const bridge = createSessionBridge(ctx, db, null);
    const service = createHubService(undefined, { db, guard, sessionBridge: bridge });
    service.registerResolver({
      id: 'gh-ser-res',
      sources: ['github'],
      resolve: async (event) => ({
        workspacePath: '/repo/ser',
        workstreamKey: event.threadKey,
        suggestedTitle: event.summary,
      }),
    });
    service.registerRule({
      id: 'rule-ser-auto',
      name: 'Autonomous Ser',
      enabled: true,
      priority: 10,
      match: { source: 'github' },
      handler: {
        tier: 'autonomous',
        sessionPolicy: 'reuse-or-spawn',
        ownerLogins: ['example-owner'],
        requiredLabel: 'auto-ok',
      },
    });

    await service.ingest(
      makeEvent({
        id: 'evt-ser-init',
        threadKey: 'github:org/repo#501',
        entityKey: 'github:org/repo#501',
        actor: { id: 'u1', login: 'example-owner' },
        trustLevel: 'owner',
        payload: { body: 'init', labels: ['auto-ok'] },
      }),
    );
    const ws1 = service.listWorkstreams().find((w) => w.workstreamKey === 'github:org/repo#501')!;
    assert.equal(ws1.trustMode, 'autonomous');
    assert.ok(ws1.sessionId);

    const ws2Id = 'ws-shared-2';
    const now = new Date().toISOString();
    db.db
      .prepare(
        `INSERT INTO workstreams (
           id, source, workstream_key, primary_entity_key, entity_keys_json,
           workspace_path, session_id, status, mode, trust_mode,
           delivery_count, max_wakeups, ttl_expires_at, config_revision, created_at, updated_at
         ) VALUES (?, 'github', 'github:org/repo#502', 'github:org/repo#502', '["github:org/repo#502"]',
                   '/repo/ser', ?, 'active', 'repeat', 'autonomous', 0, 5, ?, 1, ?, ?)`,
      )
      .run(ws2Id, ws1.sessionId, now, now, now);

    service.registerSubscription({
      source: 'github',
      threadKey: 'github:org/repo#501',
      workstreamId: ws1.id,
      sessionId: ws1.sessionId,
      owner: 'manual',
      metadata: { tier: 'autonomous' },
    });
    service.registerSubscription({
      source: 'github',
      threadKey: 'github:org/repo#502',
      workstreamId: ws2Id,
      sessionId: ws1.sessionId,
      owner: 'manual',
      metadata: { tier: 'autonomous' },
    });

    delayFirstResolve = true;
    allowReadOnly = false;
    const pOwner = service.ingest(
      makeEvent({
        id: 'evt-ser-race-owner',
        threadKey: 'github:org/repo#501',
        entityKey: 'github:org/repo#501',
        actor: { id: 'u1', login: 'example-owner' },
        trustLevel: 'owner',
        payload: { body: 'owner concurrent' },
      }),
    );
    await new Promise((r) => setImmediate(r));
    const pUntrusted = service.ingest(
      makeEvent({
        id: 'evt-ser-race-untrusted',
        threadKey: 'github:org/repo#501',
        entityKey: 'github:org/repo#501',
        actor: { id: 'u2', login: 'external-user' },
        trustLevel: 'triage',
        payload: { body: 'untrusted concurrent' },
      }),
    );
    await new Promise((r) => setImmediate(r));
    releaseFirstResolve();
    const [resOwner, resUntrusted] = await Promise.all([pOwner, pUntrusted]);
    assert.equal(resOwner.routedVia, 'subscription');
    assert.equal(resUntrusted.routedVia, 'inbox');

    const sharedWs2Blocked = await service.ingest(
      makeEvent({
        id: 'evt-ser-ws2-blocked',
        threadKey: 'github:org/repo#502',
        entityKey: 'github:org/repo#502',
        actor: { id: 'u1', login: 'example-owner' },
        trustLevel: 'owner',
        payload: { body: 'ws2 sharing downgraded session while read-only disabled' },
      }),
    );
    assert.equal(sharedWs2Blocked.routedVia, 'inbox');

    allowReadOnly = true;
    const sharedWs2Ok = await service.ingest(
      makeEvent({
        id: 'evt-ser-ws2-ok',
        threadKey: 'github:org/repo#502',
        entityKey: 'github:org/repo#502',
        actor: { id: 'u1', login: 'example-owner' },
        trustLevel: 'owner',
        payload: { body: 'ws2 owner after downgrade with read-only active' },
      }),
    );
    assert.equal(sharedWs2Ok.routedVia, 'subscription');
    assert.equal(delivered[delivered.length - 1]?.tier, 'triage');
    const receipt = db.db
      .prepare('SELECT trust_mode FROM delivery_receipts WHERE workstream_id = ? ORDER BY rowid DESC LIMIT 1')
      .get(ws2Id) as { trust_mode?: string } | undefined;
    assert.equal(receipt?.trust_mode, 'triage');
  } finally {
    db.close();
  }
});

test('maxAutoSessionsPerHour enforces limit under concurrent ingest requests', async () => {
  const db = openHubDb({ inMemory: true });
  try {
    const guard = createDoorGuard();
    let createdCount = 0;
    const agents = new Map<string, DshAgent>();
    const ctx: SessionBridgeContext = {
      workspaceRegistry: {
        resolveByPath: async (p) => ({ id: `ws:${p}` }),
        create: async (p) => ({ id: `ws:${p}` }),
      },
      sessionController: {
        create: async () => {
          await new Promise((r) => setTimeout(r, 15));
          const sessionId = `sess-conc-${++createdCount}`;
          agents.set(sessionId, {
            id: sessionId,
            session: { id: sessionId },
            state: { running: false },
            followup: () => {},
            whenIdle: async () => {},
          });
          return { sessionId };
        },
        resolveAgent: async (sessionId) => {
          const agent = agents.get(sessionId);
          return agent ? { agent } : { error: { code: 'session/not-found' } };
        },
      },
      permissionPresets: {
        set: () => true,
        permissionState: () => ({ sandbox: 'read-only', approval: 'never' }),
      },
      approval: {
        setPolicy: () => true,
        effectivePolicy: () => 'never',
      },
      logger: { warn: () => {}, info: () => {} },
    };

    const bridge = createSessionBridge(ctx, db, null);
    const service = createHubService(undefined, {
      db,
      guard,
      sessionBridge: bridge,
      maxAutoSessionsPerHour: 1,
    });
    service.registerResolver({
      id: 'gh-conc-res',
      sources: ['github'],
      resolve: async (event) => ({
        workspacePath: '/repo/conc',
        workstreamKey: event.threadKey,
        suggestedTitle: event.summary,
      }),
    });
    service.registerRule({
      id: 'rule-conc',
      name: 'Triage Conc',
      enabled: true,
      priority: 10,
      match: { source: 'github' },
      handler: { tier: 'triage', sessionPolicy: 'reuse-or-spawn' },
    });

    await Promise.all([
      service.ingest(makeEvent({ id: 'evt-conc-1', threadKey: 'github:org/repo#601', entityKey: 'github:org/repo#601', trustLevel: 'triage' })),
      service.ingest(makeEvent({ id: 'evt-conc-2', threadKey: 'github:org/repo#602', entityKey: 'github:org/repo#602', trustLevel: 'triage' })),
    ]);

    assert.equal(createdCount, 1);
    const logCount = (
      db.db
        .prepare(`SELECT COUNT(*) AS c FROM circuit_breaker_log WHERE bucket = 'auto_session'`)
        .get() as { c: number }
    ).c;
    assert.equal(logCount, 1);
  } finally {
    db.close();
  }
});

test('SessionBridge fails closed on async readback verifiers without unhandled rejections', async () => {
  const db = openHubDb({ inMemory: true });
  let unhandledCount = 0;
  const onUnhandled = (): void => {
    unhandledCount += 1;
  };
  process.on('unhandledRejection', onUnhandled);
  try {
    const delivered: string[] = [];
    const agent: DshAgent = {
      id: 'sess-async-rb',
      session: { id: 'sess-async-rb' },
      state: { running: false },
      followup: () => {
        delivered.push('sent');
      },
      whenIdle: async () => {},
    };

    const resolvingCtx: SessionBridgeContext = {
      sessionController: { resolveAgent: async () => ({ agent }) },
      permissionPresets: {
        set: () => true,
        permissionState: async () => ({ sandbox: 'read-only', approval: 'never' }),
      },
      approval: {
        setPolicy: () => true,
        effectivePolicy: async () => 'never',
      },
      logger: { warn: () => {}, info: () => {} },
    };
    const resolvingBridge = createSessionBridge(resolvingCtx, db, null);
    const res1 = await resolvingBridge.deliverToSession('sess-async-rb', {
      text: 'async resolving verifier',
      requireReadOnly: true,
    });
    assert.equal(res1.ok, false);
    assert.equal(res1.reason, 'read_only_enforcement_failed');
    assert.equal(delivered.length, 0);

    const rejectingCtx: SessionBridgeContext = {
      sessionController: { resolveAgent: async () => ({ agent }) },
      permissionPresets: {
        set: () => true,
        permissionState: () => Promise.reject(new Error('async_readback_boom')),
      },
      approval: {
        setPolicy: () => true,
        effectivePolicy: () => Promise.reject(new Error('async_policy_boom')),
      },
      logger: { warn: () => {}, info: () => {} },
    };
    const rejectingBridge = createSessionBridge(rejectingCtx, db, null);
    const res2 = await rejectingBridge.deliverToSession('sess-async-rb', {
      text: 'async rejecting verifier',
      requireReadOnly: true,
    });
    assert.equal(res2.ok, false);
    assert.equal(res2.reason, 'read_only_enforcement_failed');
    assert.equal(delivered.length, 0);

    await new Promise((r) => setTimeout(r, 15));
    assert.equal(unhandledCount, 0);
  } finally {
    process.off('unhandledRejection', onUnhandled);
    db.close();
  }
});

test('Hub persists downgrade on workstream-less subscriptions, locks Router subscriptions sharing downgraded sessions, and prevents double-counting inFlightAutoSessions', async () => {
  const db = openHubDb({ inMemory: true });
  try {
    const guard = createDoorGuard();
    let allowReadOnly = true;
    let pauseFirstResolveAfterCreate = false;
    let releasePausedResolve: () => void = () => {};
    let createdCount = 0;
    const delivered: Array<{ sessionId: string; tier: unknown; text: string }> = [];
    const agents = new Map<string, DshAgent>();
    const sandboxBySession = new Map<unknown, string>();
    const approvalBySession = new Map<unknown, string>();

    const ctx: SessionBridgeContext = {
      workspaceRegistry: {
        resolveByPath: async (p) => ({ id: `ws:${p}` }),
        create: async (p) => ({ id: `ws:${p}` }),
      },
      sessionController: {
        create: async () => {
          const sessionId = `sess-r5-${++createdCount}`;
          agents.set(sessionId, {
            id: sessionId,
            session: { id: sessionId },
            state: { running: false },
            followup: (msg) => {
              const m = msg as {
                source?: { tier?: unknown };
                content?: Array<{ text?: string }>;
              };
              delivered.push({
                sessionId,
                tier: m?.source?.tier,
                text: m?.content?.[0]?.text ?? '',
              });
            },
            whenIdle: async () => {},
          });
          return { sessionId };
        },
        resolveAgent: async (sessionId) => {
          if (pauseFirstResolveAfterCreate && sessionId === 'sess-r5-1') {
            pauseFirstResolveAfterCreate = false;
            await new Promise<void>((resolve) => {
              releasePausedResolve = resolve;
            });
          }
          const agent = agents.get(sessionId);
          return agent ? { agent } : { error: { code: 'session/not-found' } };
        },
      },
      permissionPresets: {
        set: (session, mode) => {
          if (!allowReadOnly) return false;
          sandboxBySession.set(session, mode);
          return true;
        },
        permissionState: (session) => ({
          sandbox: sandboxBySession.get(session) ?? 'workspace-write',
          approval: approvalBySession.get(session) ?? 'ask',
        }),
      },
      approval: {
        setPolicy: (agent, policy) => {
          if (!allowReadOnly) return false;
          approvalBySession.set(agent.session, policy);
          return true;
        },
        effectivePolicy: (session) => approvalBySession.get(session) ?? 'ask',
      },
      logger: { warn: () => {}, info: () => {} },
    };

    const bridge = createSessionBridge(ctx, db, null);
    const service = createHubService(undefined, {
      db,
      guard,
      sessionBridge: bridge,
      maxAutoSessionsPerHour: 2,
    });
    service.registerResolver({
      id: 'gh-r5-res',
      sources: ['github'],
      resolve: async (event) => ({
        workspacePath: '/repo/r5',
        workstreamKey: event.threadKey,
        suggestedTitle: event.summary,
      }),
    });
    service.registerRule({
      id: 'rule-r5-triage',
      name: 'Triage R5',
      enabled: true,
      priority: 10,
      match: { source: 'github' },
      handler: { tier: 'triage', sessionPolicy: 'reuse-or-spawn' },
    });

    pauseFirstResolveAfterCreate = true;
    const p1 = service.ingest(
      makeEvent({
        id: 'evt-r5-cap-1',
        threadKey: 'github:org/repo#701',
        entityKey: 'github:org/repo#701',
        trustLevel: 'triage',
      }),
    );
    await new Promise((r) => setImmediate(r));
    const p2 = service.ingest(
      makeEvent({
        id: 'evt-r5-cap-2',
        threadKey: 'github:org/repo#702',
        entityKey: 'github:org/repo#702',
        trustLevel: 'triage',
      }),
    );
    await new Promise((r) => setImmediate(r));
    releasePausedResolve();
    await Promise.all([p1, p2]);
    assert.equal(createdCount, 2);

    const p3 = await service.ingest(
      makeEvent({
        id: 'evt-r5-cap-3',
        threadKey: 'github:org/repo#703',
        entityKey: 'github:org/repo#703',
        trustLevel: 'triage',
      }),
    );
    assert.equal(p3.accepted, true);
    assert.equal(createdCount, 2);

    const triagePrincipal = service.resolveSessionPrincipal({ agent: { id: 'sess-r5-1' } });
    assert.equal(triagePrincipal.role, 'worker');
    assert.equal(triagePrincipal.tier, 1);
    assert.equal(triagePrincipal.trustLevel, 'untrusted');
    assert.equal(triagePrincipal.boundRepo, 'org/repo');
    service.registerVaultProvider({
      id: 'priv-src',
      label: 'Private Source',
      search: async (_query, scope) =>
        scope.allowedCircles.includes('owner_private')
          ? [
              {
                itemId: 'secret-1',
                source: 'priv-src',
                roomKey: 'owner',
                circle: 'owner_private',
                snippet: 'top secret password',
                occurredAt: new Date().toISOString(),
              },
            ]
          : [],
    });
    const vaultRes = await service.vault.search(
      { query: 'secret' },
      { agent: { id: 'sess-r5-1' } },
    );
    assert.equal(vaultRes.hits.length, 0);

    const standaloneSession = 'sess-r5-standalone';
    agents.set(standaloneSession, {
      id: standaloneSession,
      session: { id: standaloneSession },
      state: { running: false },
      followup: (msg) => {
        const m = msg as {
          source?: { tier?: unknown };
          content?: Array<{ text?: string }>;
        };
        delivered.push({
          sessionId: standaloneSession,
          tier: m?.source?.tier,
          text: m?.content?.[0]?.text ?? '',
        });
      },
      whenIdle: async () => {},
    });
    service.registerSubscription({
      source: 'github',
      threadKey: 'github:org/repo#710',
      sessionId: standaloneSession,
      owner: 'manual',
      metadata: { tier: 'autonomous' },
    });
    allowReadOnly = false;
    const subUntrusted = await service.ingest(
      makeEvent({
        id: 'evt-r5-sub-untrusted',
        threadKey: 'github:org/repo#710',
        entityKey: 'github:org/repo#710',
        actor: { id: 'u2', login: 'external-user' },
        trustLevel: 'triage',
      }),
    );
    assert.equal(subUntrusted.routedVia, 'inbox');

    const subOwnerBlocked = await service.ingest(
      makeEvent({
        id: 'evt-r5-sub-owner-blocked',
        threadKey: 'github:org/repo#710',
        entityKey: 'github:org/repo#710',
        actor: { id: 'u1', login: 'example-owner' },
        trustLevel: 'owner',
      }),
    );
    assert.equal(subOwnerBlocked.routedVia, 'inbox');

    allowReadOnly = true;
    const subOwnerOk = await service.ingest(
      makeEvent({
        id: 'evt-r5-sub-owner-ok',
        threadKey: 'github:org/repo#710',
        entityKey: 'github:org/repo#710',
        actor: { id: 'u1', login: 'example-owner' },
        trustLevel: 'owner',
      }),
    );
    assert.equal(subOwnerOk.routedVia, 'subscription');
    assert.equal(delivered[delivered.length - 1]?.tier, 'triage');

    service.registerSubscription({
      source: 'github',
      threadKey: 'github:org/repo#711',
      sessionId: 'sess-r5-1',
      owner: 'router',
      metadata: { tier: 'autonomous' },
    });
    allowReadOnly = false;
    const routerSharedBlocked = await service.ingest(
      makeEvent({
        id: 'evt-r5-router-shared-blocked',
        threadKey: 'github:org/repo#711',
        entityKey: 'github:org/repo#711',
        actor: { id: 'u1', login: 'example-owner' },
        trustLevel: 'owner',
      }),
    );
    assert.equal(routerSharedBlocked.routedVia, 'inbox');
  } finally {
    db.close();
  }
});

test('Hub rehydrates restricted workstream principals across restart, restricts downgraded autonomous sessions, and verifies read-only on restart receipt recovery', async () => {
  const db = openHubDb({ inMemory: true });
  try {
    const guard = createDoorGuard();
    let allowReadOnly = true;
    const delivered: Array<{ sessionId: string; id?: string }> = [];
    const agents = new Map<string, DshAgent>();
    const sandboxBySession = new Map<unknown, string>();
    const approvalBySession = new Map<unknown, string>();
    let seq = 0;

    const ctx: SessionBridgeContext = {
      workspaceRegistry: {
        resolveByPath: async (p) => ({ id: `ws:${p}` }),
        create: async (p) => ({ id: `ws:${p}` }),
      },
      sessionController: {
        create: async () => {
          const sessionId = `sess-r6-${++seq}`;
          agents.set(sessionId, {
            id: sessionId,
            session: { id: sessionId },
            state: { running: false },
            inbox: { nextTurn: [], remove: () => {} },
            followup: (msg) => {
              delivered.push({ sessionId, id: (msg as { id?: string })?.id });
            },
            whenIdle: async () => {},
          });
          return { sessionId };
        },
        resolveAgent: async (sessionId) => {
          const agent = agents.get(sessionId);
          return agent ? { agent } : { error: { code: 'session/not-found' } };
        },
      },
      permissionPresets: {
        set: (session, mode) => {
          if (!allowReadOnly) return false;
          sandboxBySession.set(session, mode);
          return true;
        },
        permissionState: (session) => ({
          sandbox: sandboxBySession.get(session) ?? 'workspace-write',
          approval: approvalBySession.get(session) ?? 'ask',
        }),
      },
      approval: {
        setPolicy: (agent, policy) => {
          if (!allowReadOnly) return false;
          approvalBySession.set(agent.session, policy);
          return true;
        },
        effectivePolicy: (session) => approvalBySession.get(session) ?? 'ask',
      },
      sessions: { flush: async () => true },
      logger: { warn: () => {}, info: () => {} },
    };

    const bridge = createSessionBridge(ctx, db, null);
    const service = createHubService(undefined, { db, guard, sessionBridge: bridge });
    service.registerResolver({
      id: 'gh-r6-res',
      sources: ['github'],
      resolve: async (event) => ({
        workspacePath: '/repo/r6',
        workstreamKey: event.threadKey,
        suggestedTitle: event.summary,
      }),
    });
    service.registerRule({
      id: 'rule-r6-auto',
      name: 'Autonomous R6',
      enabled: true,
      priority: 10,
      match: { source: 'github' },
      handler: {
        tier: 'autonomous',
        sessionPolicy: 'reuse-or-spawn',
        ownerLogins: ['example-owner'],
        requiredLabel: 'auto-ok',
      },
    });
    const privProvider = {
      id: 'priv-r6',
      label: 'Private R6',
      search: async (_query: unknown, scope: { allowedCircles: string[] }) =>
        scope.allowedCircles.includes('owner_private')
          ? [
              {
                itemId: 'priv-1',
                source: 'priv-r6',
                roomKey: 'owner',
                circle: 'owner_private' as const,
                snippet: 'private secret data',
                occurredAt: new Date().toISOString(),
              },
            ]
          : [],
    };
    service.registerVaultProvider(privProvider);

    await service.ingest(
      makeEvent({
        id: 'evt-r6-owner-1',
        threadKey: 'github:org/repo#801',
        entityKey: 'github:org/repo#801',
        actor: { id: 'u1', login: 'example-owner' },
        trustLevel: 'owner',
        payload: { body: 'start auto', labels: ['auto-ok'] },
      }),
    );
    const ws = service.listWorkstreams().find((w) => w.workstreamKey === 'github:org/repo#801')!;
    const sid = ws.sessionId!;
    assert.equal(ws.trustMode, 'autonomous');

    await service.ingest(
      makeEvent({
        id: 'evt-r6-untrusted-2',
        threadKey: 'github:org/repo#801',
        entityKey: 'github:org/repo#801',
        actor: { id: 'u2', login: 'external-user' },
        trustLevel: 'triage',
        payload: { body: 'external downgrade', labels: ['auto-ok'] },
      }),
    );
    const downgradedPrincipal = service.resolveSessionPrincipal({ agent: { id: sid } });
    assert.equal(downgradedPrincipal.role, 'worker');
    assert.equal(downgradedPrincipal.tier, 1);
    assert.equal(downgradedPrincipal.boundRepo, 'org/repo');
    assert.equal((await service.vault.search({ query: 'secret' }, { agent: { id: sid } })).hits.length, 0);

    const restartedHub = createHubService(undefined, { db, guard: createDoorGuard(), sessionBridge: bridge });
    restartedHub.registerVaultProvider(privProvider);
    const rehydrated = restartedHub.resolveSessionPrincipal({ agent: { id: sid } });
    assert.equal(rehydrated.role, 'worker');
    assert.equal(rehydrated.tier, 1);
    assert.equal(rehydrated.boundRepo, 'org/repo');
    assert.equal((await restartedHub.vault.search({ query: 'secret' }, { agent: { id: sid } })).hits.length, 0);

    const agent = agents.get(sid)!;
    const orphanMsg = { id: 'msg-recover-1', role: 'user', content: [{ type: 'text', text: 'recovered wakeup' }] };
    agent.inbox = {
      nextTurn: [orphanMsg],
      remove: (id) => {
        agent.inbox!.nextTurn = (agent.inbox!.nextTurn ?? []).filter((item) => item.id !== id);
      },
    };
    const now = new Date().toISOString();
    db.db
      .prepare(
        `INSERT INTO delivery_receipts
         (id, workstream_id, session_id, message_id, event_ids_json, trust_mode, state, delivered_at)
         VALUES ('rcpt-rec-1', ?, ?, 'msg-recover-1', '["evt-r6-untrusted-2"]', 'triage', 'in_flight', ?)`,
      )
      .run(ws.id, sid, now);

    sandboxBySession.set(agent.session, 'workspace-write');
    approvalBySession.set(agent.session, 'ask');
    allowReadOnly = false;
    const deliveredBeforeFail = delivered.length;
    const failedRecovery = await bridge.recoverOutstandingDeliveries();
    assert.equal(failedRecovery.recovered, 0);
    assert.equal(delivered.length, deliveredBeforeFail);
    const failedRow = db.db
      .prepare('SELECT state, error FROM delivery_receipts WHERE id = ?')
      .get('rcpt-rec-1') as { state?: string; error?: string } | undefined;
    assert.equal(failedRow?.state, 'failed');
    assert.equal(failedRow?.error, 'read_only_enforcement_failed');
    assert.equal(agent.inbox.nextTurn?.length, 0);

    allowReadOnly = true;
    const blockedSameAfterRoFail = await bridge.deliverToSession(sid, {
      text: 'blocked same bridge after ro fail',
      requireReadOnly: true,
    });
    assert.equal(blockedSameAfterRoFail.ok, false);
    assert.equal(blockedSameAfterRoFail.reason, 'session_quarantined_orphan_isolation');
    const recreatedBridgeAfterRoFail = createSessionBridge(ctx, db, null);
    const blockedRestartedAfterRoFail = await recreatedBridgeAfterRoFail.deliverToSession(sid, {
      text: 'blocked recreated bridge after ro fail',
      requireReadOnly: true,
    });
    assert.equal(blockedRestartedAfterRoFail.ok, false);
    assert.equal(blockedRestartedAfterRoFail.reason, 'session_quarantined_orphan_isolation');

    const sidOk = 'sess-r6-ok';
    const agentOk: DshAgent = {
      id: sidOk,
      session: { id: sidOk },
      state: { running: false },
      inbox: {
        nextTurn: [{ id: 'msg-recover-2', role: 'user', content: [{ type: 'text', text: 'recovered wakeup 2' }] }],
        remove: (id) => {
          agentOk.inbox!.nextTurn = (agentOk.inbox!.nextTurn ?? []).filter((item) => item.id !== id);
        },
      },
      followup: (msg) => {
        delivered.push({ sessionId: sidOk, id: (msg as { id?: string })?.id });
      },
      whenIdle: async () => {},
    };
    agents.set(sidOk, agentOk);
    db.db
      .prepare(
        `INSERT INTO delivery_receipts
         (id, workstream_id, session_id, message_id, event_ids_json, trust_mode, state, delivered_at)
         VALUES ('rcpt-rec-2', ?, ?, 'msg-recover-2', '["evt-r6-untrusted-2"]', 'triage', 'in_flight', ?)`,
      )
      .run(ws.id, sidOk, now);

    sandboxBySession.set(agentOk.session, 'workspace-write');
    approvalBySession.set(agentOk.session, 'ask');
    const okRecovery = await bridge.recoverOutstandingDeliveries();
    assert.equal(okRecovery.recovered, 1);
    assert.equal(sandboxBySession.get(agentOk.session), 'read-only');
    assert.equal(approvalBySession.get(agentOk.session), 'never');
    assert.equal(delivered[delivered.length - 1]?.id, 'msg-recover-2');
    assert.equal(delivered.some((d) => d.id === 'msg-recover-1'), false);

    const sidSecondRoFail = 'sess-r6-second-ro-fail';
    const agentSecondRoFail: DshAgent = {
      id: sidSecondRoFail,
      session: { id: sidSecondRoFail },
      state: { running: false },
      inbox: {
        nextTurn: [
          { id: 'msg-ro2-1', role: 'user', content: [{ type: 'text', text: 'ro2-1' }] },
          { id: 'msg-ro2-2', role: 'user', content: [{ type: 'text', text: 'ro2-2' }] },
        ],
        remove: (id) => {
          agentSecondRoFail.inbox!.nextTurn = (agentSecondRoFail.inbox!.nextTurn ?? []).filter(
            (item) => item.id !== id,
          );
        },
      },
      followup: (msg) => {
        const msgId = (msg as { id?: string })?.id;
        delivered.push({ sessionId: sidSecondRoFail, id: msgId });
        if (msgId === 'msg-ro2-1') {
          sandboxBySession.set(agentSecondRoFail.session, 'workspace-write');
        }
      },
      whenIdle: async () => {},
    };
    agents.set(sidSecondRoFail, agentSecondRoFail);
    db.db.prepare("UPDATE delivery_receipts SET state = 'delivered' WHERE id = 'rcpt-rec-2'").run();
    db.db
      .prepare(
        `INSERT INTO delivery_receipts
         (id, workstream_id, session_id, message_id, event_ids_json, trust_mode, state, delivered_at)
         VALUES
           ('rcpt-ro2-1', ?, ?, 'msg-ro2-1', '["e-ro2-1"]', 'triage', 'in_flight', ?),
           ('rcpt-ro2-2', ?, ?, 'msg-ro2-2', '["e-ro2-2"]', 'triage', 'in_flight', ?)`,
      )
      .run(ws.id, sidSecondRoFail, now, ws.id, sidSecondRoFail, now);

    const secondRoFailRecovery = await bridge.recoverOutstandingDeliveries();
    assert.equal(secondRoFailRecovery.recovered, 1);
    assert.equal(delivered.some((d) => d.id === 'msg-ro2-2'), false);
    const secondRoFailRow = db.db
      .prepare('SELECT state, error FROM delivery_receipts WHERE id = ?')
      .get('rcpt-ro2-2') as { state?: string; error?: string } | undefined;
    assert.equal(secondRoFailRow?.state, 'failed');
    assert.equal(secondRoFailRow?.error, 'read_only_enforcement_failed');

    const blockedSameSecond = await bridge.deliverToSession(sidSecondRoFail, {
      text: 'blocked same bridge after 2nd item ro fail',
      requireReadOnly: true,
    });
    assert.equal(blockedSameSecond.ok, false);
    assert.equal(blockedSameSecond.reason, 'session_quarantined_orphan_isolation');
    const recreatedBridgeSecond = createSessionBridge(ctx, db, null);
    const blockedRestartedSecond = await recreatedBridgeSecond.deliverToSession(sidSecondRoFail, {
      text: 'blocked recreated bridge after 2nd item ro fail',
      requireReadOnly: true,
    });
    assert.equal(blockedRestartedSecond.ok, false);
    assert.equal(blockedRestartedSecond.reason, 'session_quarantined_orphan_isolation');
  } finally {
    db.close();
  }
});

test('recoverOutstandingDeliveries isolates followup throws, async rejections, and missing followup without aborting healthy sessions', async () => {
  const db = openHubDb({ inMemory: true });
  try {
    const agents = new Map<string, DshAgent>();
    const delivered: Array<{ sessionId: string; id?: string }> = [];
    const ctx: SessionBridgeContext = {
      sessionController: {
        resolveAgent: async (id) => {
          const agent = agents.get(id);
          return agent ? { agent } : { error: { code: 'session/not-found' } };
        },
      },
      sessions: {
        flush: async () => true,
      },
      permissionPresets: {
        set: async () => true,
        permissionState: () => ({ sandbox: 'read-only', mode: 'read-only', approval: 'never' }),
      },
      sandboxPolicy: {
        overrideOf: () => 'read-only',
      },
      approval: {
        setPolicy: () => true,
        effectivePolicy: () => 'never',
      },
    };
    const bridge = createSessionBridge(ctx, db, null);
    const now = new Date().toISOString();
    const ttl = new Date(Date.now() + 3600_000).toISOString();
    db.db
      .prepare(
        `INSERT INTO workstreams
         (id, source, workstream_key, primary_entity_key, entity_keys_json, workspace_path, session_id, status, mode, trust_mode, max_wakeups, ttl_expires_at, created_at, updated_at)
         VALUES
           ('ws-fault', 'github', 'ws:fault', 'github:org/repo#1', '["github:org/repo#1"]', '/tmp', 'sess_fault', 'active', 'repeat', 'triage', 10, ?, ?, ?),
           ('ws-ok', 'github', 'ws:ok', 'github:org/repo#2', '["github:org/repo#2"]', '/tmp', 'sess_ok', 'active', 'repeat', 'triage', 10, ?, ?, ?),
           ('ws-rej', 'github', 'ws:rej', 'github:org/repo#3', '["github:org/repo#3"]', '/tmp', 'sess_reject', 'active', 'repeat', 'triage', 10, ?, ?, ?),
           ('ws-nf', 'github', 'ws:nf', 'github:org/repo#4', '["github:org/repo#4"]', '/tmp', 'sess_no_followup', 'active', 'repeat', 'triage', 10, ?, ?, ?)`,
      )
      .run(ttl, now, now, ttl, now, now, ttl, now, now, ttl, now, now);

    const sessFault = 'sess_fault';
    const agentFault: DshAgent = {
      id: sessFault,
      session: { id: sessFault },
      state: { running: false },
      inbox: {
        nextTurn: [
          { id: 'msg-a', role: 'user', content: [{ type: 'text', text: 'a' }] },
          { id: 'msg-b', role: 'user', content: [{ type: 'text', text: 'b' }] },
          { id: 'msg-c', role: 'user', content: [{ type: 'text', text: 'c' }] },
        ],
        remove: (id) => {
          agentFault.inbox!.nextTurn = (agentFault.inbox!.nextTurn ?? []).filter((item) => item.id !== id);
        },
      },
      followup: (msg) => {
        const msgId = (msg as { id?: string })?.id;
        if (msgId === 'msg-b') {
          throw new Error('followup exploded on b');
        }
        delivered.push({ sessionId: sessFault, id: msgId });
      },
      whenIdle: async () => {},
    };
    agents.set(sessFault, agentFault);

    const sessOk = 'sess_ok';
    const agentOk: DshAgent = {
      id: sessOk,
      session: { id: sessOk },
      state: { running: false },
      inbox: {
        nextTurn: [
          { id: 'msg-d', role: 'user', content: [{ type: 'text', text: 'd' }] },
        ],
        remove: (id) => {
          agentOk.inbox!.nextTurn = (agentOk.inbox!.nextTurn ?? []).filter((item) => item.id !== id);
        },
      },
      followup: (msg) => {
        delivered.push({ sessionId: sessOk, id: (msg as { id?: string })?.id });
      },
      whenIdle: async () => {},
    };
    agents.set(sessOk, agentOk);

    db.db
      .prepare(
        `INSERT INTO delivery_receipts
         (id, workstream_id, session_id, message_id, event_ids_json, trust_mode, state, delivered_at)
         VALUES
           ('rcpt-a', 'ws-fault', ?, 'msg-a', '["e-a"]', 'triage', 'in_flight', ?),
           ('rcpt-b', 'ws-fault', ?, 'msg-b', '["e-b"]', 'triage', 'in_flight', ?),
           ('rcpt-c', 'ws-fault', ?, 'msg-c', '["e-c"]', 'triage', 'in_flight', ?),
           ('rcpt-d', 'ws-ok', ?, 'msg-d', '["e-d"]', 'triage', 'in_flight', ?)`,
      )
      .run(sessFault, now, sessFault, now, sessFault, now, sessOk, now);

    const res1 = await bridge.recoverOutstandingDeliveries();
    assert.equal(res1.recovered, 2);
    assert.equal(res1.markedUncertain, 2);
    assert.deepEqual(
      delivered.map((item) => `${item.sessionId}:${item.id}`).sort(),
      ['sess_fault:msg-a', 'sess_ok:msg-d'],
    );

    const rowB = db.db
      .prepare('SELECT state, error FROM delivery_receipts WHERE id = ?')
      .get('rcpt-b') as { state?: string; error?: string } | undefined;
    const rowC = db.db
      .prepare('SELECT state, error FROM delivery_receipts WHERE id = ?')
      .get('rcpt-c') as { state?: string; error?: string } | undefined;
    assert.equal(rowB?.state, 'uncertain');
    assert.equal(rowB?.error, 'orphan_isolation_followup_failed');
    assert.equal(rowC?.state, 'uncertain');
    assert.equal(rowC?.error, 'orphan_isolation_followup_failed');

    const blockedSame = await bridge.deliverToSession(sessFault, { text: 'after throw', requireReadOnly: true });
    assert.equal(blockedSame.ok, false);
    assert.equal(blockedSame.reason, 'session_quarantined_orphan_isolation');
    const restartedBridge = createSessionBridge(ctx, db, null);
    const blockedRestarted = await restartedBridge.deliverToSession(sessFault, {
      text: 'after restart',
      requireReadOnly: true,
    });
    assert.equal(blockedRestarted.ok, false);
    assert.equal(blockedRestarted.reason, 'session_quarantined_orphan_isolation');

    const okDelivery = await restartedBridge.deliverToSession(sessOk, {
      text: 'healthy session still works',
      requireReadOnly: true,
    });
    assert.equal(okDelivery.ok, true);

    db.db.prepare("UPDATE delivery_receipts SET state = 'delivered' WHERE id IN ('rcpt-a', 'rcpt-d')").run();

    const sessReject = 'sess_reject';
    const agentReject: DshAgent = {
      id: sessReject,
      session: { id: sessReject },
      state: { running: false },
      inbox: {
        nextTurn: [
          { id: 'msg-r1', role: 'user', content: [{ type: 'text', text: 'r1' }] },
          { id: 'msg-r2', role: 'user', content: [{ type: 'text', text: 'r2' }] },
        ],
        remove: (id) => {
          agentReject.inbox!.nextTurn = (agentReject.inbox!.nextTurn ?? []).filter((item) => item.id !== id);
        },
      },
      followup: (() => Promise.reject(new Error('async followup failure'))) as unknown as DshAgent['followup'],
      whenIdle: async () => {},
    };
    agents.set(sessReject, agentReject);

    const sessNoFollowup = 'sess_no_followup';
    const agentNoFollowup: DshAgent = {
      id: sessNoFollowup,
      session: { id: sessNoFollowup },
      state: { running: false },
      inbox: {
        nextTurn: [
          { id: 'msg-nf1', role: 'user', content: [{ type: 'text', text: 'nf1' }] },
        ],
        remove: (id) => {
          agentNoFollowup.inbox!.nextTurn = (agentNoFollowup.inbox!.nextTurn ?? []).filter((item) => item.id !== id);
        },
      },
      whenIdle: async () => {},
    };
    agents.set(sessNoFollowup, agentNoFollowup);

    db.db
      .prepare(
        `INSERT INTO delivery_receipts
         (id, workstream_id, session_id, message_id, event_ids_json, trust_mode, state, delivered_at)
         VALUES
           ('rcpt-r1', 'ws-rej', ?, 'msg-r1', '["e-r1"]', 'triage', 'in_flight', ?),
           ('rcpt-r2', 'ws-rej', ?, 'msg-r2', '["e-r2"]', 'triage', 'in_flight', ?),
           ('rcpt-nf1', 'ws-nf', ?, 'msg-nf1', '["e-nf1"]', 'triage', 'in_flight', ?)`,
      )
      .run(sessReject, now, sessReject, now, sessNoFollowup, now);

    const res2 = await bridge.recoverOutstandingDeliveries();
    assert.equal(res2.recovered, 0);
    assert.equal(res2.markedUncertain, 3);
    assert.equal(agentNoFollowup.inbox?.nextTurn?.length, 0);

    const rowR1 = db.db
      .prepare('SELECT state, error FROM delivery_receipts WHERE id = ?')
      .get('rcpt-r1') as { state?: string; error?: string } | undefined;
    const rowR2 = db.db
      .prepare('SELECT state, error FROM delivery_receipts WHERE id = ?')
      .get('rcpt-r2') as { state?: string; error?: string } | undefined;
    const rowNf1 = db.db
      .prepare('SELECT state, error FROM delivery_receipts WHERE id = ?')
      .get('rcpt-nf1') as { state?: string; error?: string } | undefined;
    assert.equal(rowR1?.state, 'uncertain');
    assert.equal(rowR1?.error, 'orphan_isolation_followup_failed');
    assert.equal(rowR2?.state, 'uncertain');
    assert.equal(rowR2?.error, 'orphan_isolation_followup_failed');
    assert.equal(rowNf1?.state, 'uncertain');
    assert.equal(rowNf1?.error, 'orphan_isolation_followup_unavailable');

    const restartedBridge2 = createSessionBridge(ctx, db, null);
    assert.equal(
      (await restartedBridge2.deliverToSession(sessReject, { text: 'x', requireReadOnly: true })).reason,
      'session_quarantined_orphan_isolation',
    );
    assert.equal(
      (await restartedBridge2.deliverToSession(sessNoFollowup, { text: 'x', requireReadOnly: true })).reason,
      'session_quarantined_orphan_isolation',
    );
  } finally {
    db.close();
  }
});

test('recoverOutstandingDeliveries re-checks read-only requirement per item when session is downgraded mid-batch during flush', async () => {
  const db = openHubDb({ inMemory: true });
  try {
    const agents = new Map<string, DshAgent>();
    const delivered: string[] = [];
    const sessId = 'sess_mid_downgrade';
    let flushCount = 0;
    const ctx: SessionBridgeContext = {
      sessionController: {
        resolveAgent: async (id) => {
          const agent = agents.get(id);
          return agent ? { agent } : { error: { code: 'session/not-found' } };
        },
      },
      sessions: {
        flush: async () => {
          flushCount += 1;
          if (flushCount === 2) {
            db.db
              .prepare("UPDATE workstreams SET trust_mode = 'triage' WHERE id = 'ws-mid-dg'")
              .run();
          }
          return true;
        },
      },
      permissionPresets: {
        set: async () => false,
        permissionState: () => ({ sandbox: 'workspace-write', mode: 'workspace-write', approval: 'ask' }),
      },
      sandboxPolicy: {
        overrideOf: () => 'workspace-write',
      },
      approval: {
        setPolicy: () => false,
        effectivePolicy: () => 'ask',
      },
    };
    const bridge = createSessionBridge(ctx, db, null);
    const now = new Date().toISOString();
    const ttl = new Date(Date.now() + 3600_000).toISOString();

    db.db
      .prepare(
        `INSERT INTO workstreams
         (id, source, workstream_key, primary_entity_key, entity_keys_json, workspace_path, session_id, status, mode, trust_mode, max_wakeups, ttl_expires_at, created_at, updated_at)
         VALUES
           ('ws-mid-dg', 'github', 'ws:mid-dg', 'github:org/repo#99', '["github:org/repo#99"]', '/tmp', ?, 'active', 'repeat', 'autonomous', 10, ?, ?, ?)`,
      )
      .run(sessId, ttl, now, now);

    const agent: DshAgent = {
      id: sessId,
      session: { id: sessId },
      state: { running: false },
      inbox: {
        nextTurn: [
          { id: 'msg-md-1', role: 'user', content: [{ type: 'text', text: 'r1' }] },
          { id: 'msg-md-2', role: 'user', content: [{ type: 'text', text: 'r2' }] },
          { id: 'msg-md-3', role: 'user', content: [{ type: 'text', text: 'r3' }] },
        ],
        remove: (id) => {
          agent.inbox!.nextTurn = (agent.inbox!.nextTurn ?? []).filter((item) => item.id !== id);
        },
      },
      followup: (msg) => {
        delivered.push((msg as { id?: string })?.id ?? '');
      },
      whenIdle: async () => {},
    };
    agents.set(sessId, agent);

    db.db
      .prepare(
        `INSERT INTO delivery_receipts
         (id, workstream_id, session_id, message_id, event_ids_json, trust_mode, state, delivered_at)
         VALUES
           ('rcpt-md-1', 'ws-mid-dg', ?, 'msg-md-1', '["e-md-1"]', 'autonomous', 'in_flight', ?),
           ('rcpt-md-2', 'ws-mid-dg', ?, 'msg-md-2', '["e-md-2"]', 'autonomous', 'in_flight', ?),
           ('rcpt-md-3', 'ws-mid-dg', ?, 'msg-md-3', '["e-md-3"]', 'autonomous', 'in_flight', ?)`,
      )
      .run(sessId, now, sessId, now, sessId, now);

    const res = await bridge.recoverOutstandingDeliveries();
    assert.equal(res.recovered, 1);
    assert.equal(res.markedUncertain, 0);
    assert.deepEqual(delivered, ['msg-md-1']);

    const row2 = db.db
      .prepare('SELECT state, error FROM delivery_receipts WHERE id = ?')
      .get('rcpt-md-2') as { state?: string; error?: string } | undefined;
    const row3 = db.db
      .prepare('SELECT state, error FROM delivery_receipts WHERE id = ?')
      .get('rcpt-md-3') as { state?: string; error?: string } | undefined;
    assert.equal(row2?.state, 'failed');
    assert.equal(row2?.error, 'read_only_enforcement_failed');
    assert.equal(row3?.state, 'failed');
    assert.equal(row3?.error, 'read_only_enforcement_failed');

    const blockedSame = await bridge.deliverToSession(sessId, { text: 'after mid downgrade', requireReadOnly: true });
    assert.equal(blockedSame.ok, false);
    assert.equal(blockedSame.reason, 'session_quarantined_orphan_isolation');
    const restarted = createSessionBridge(ctx, db, null);
    const blockedRestarted = await restarted.deliverToSession(sessId, {
      text: 'after restart mid downgrade',
      requireReadOnly: true,
    });
    assert.equal(blockedRestarted.ok, false);
    assert.equal(blockedRestarted.reason, 'session_quarantined_orphan_isolation');
  } finally {
    db.close();
  }
});

test('recoverOutstandingDeliveries handles throwing ctx.get during read-only policy/verify and prioritizes read_only_enforcement_failed over concurrent quarantine', async () => {
  const db = openHubDb({ inMemory: true });
  try {
    const agents = new Map<string, DshAgent>();
    const delivered: string[] = [];
    const now = new Date().toISOString();
    const ttl = new Date(Date.now() + 3600_000).toISOString();

    const sessThrowApply = 'sess_throw_apply';
    const sessThrowVerify = 'sess_throw_verify';
    const sessConcurrentQ = 'sess_concurrent_q';
    let throwInApply = false;
    let throwInVerify = false;
    let flushCountVerify = 0;
    let flushCountConcurrent = 0;

    const services: Record<string, unknown> = {
      sessionController: {
        resolveAgent: async (id: string) => {
          const agent = agents.get(id);
          return agent ? { agent } : { error: { code: 'session/not-found' } };
        },
      },
      sessions: {
        flush: async (session: { id?: string }) => {
          if (session?.id === sessThrowVerify) {
            flushCountVerify += 1;
            if (flushCountVerify === 2) {
              throwInVerify = true;
            }
          }
          if (session?.id === sessConcurrentQ) {
            flushCountConcurrent += 1;
            if (flushCountConcurrent === 2) {
              db.db
                .prepare("UPDATE workstreams SET trust_mode = 'triage' WHERE id = 'ws-conc-q'")
                .run();
            }
          }
          return true;
        },
      },
      permissionPresets: {
        set: async (session: { id?: string }) => {
          if (session?.id === sessConcurrentQ) {
            db.db
              .prepare(
                `INSERT INTO delivery_receipts
                 (id, workstream_id, session_id, message_id, event_ids_json, trust_mode, state, error, delivered_at)
                 VALUES ('rcpt-conc-q-ext', 'ws-conc-q', ?, 'msg-ext-q', '["e-ext"]', 'triage', 'uncertain', 'orphan_isolation_concurrent', ?)`,
              )
              .run(sessConcurrentQ, now);
            return false;
          }
          return true;
        },
        permissionState: (session: { id?: string }) =>
          session?.id === sessConcurrentQ
            ? { sandbox: 'workspace-write', mode: 'workspace-write', approval: 'ask' }
            : { sandbox: 'read-only', mode: 'read-only', approval: 'never' },
      },
      sandboxPolicy: {
        overrideOf: (session: { id?: string }) =>
          session?.id === sessConcurrentQ ? 'workspace-write' : 'read-only',
      },
      approval: {
        setPolicy: (agent: DshAgent) => agent.id !== sessConcurrentQ,
        effectivePolicy: (session: { id?: string }) =>
          session?.id === sessConcurrentQ ? 'ask' : 'never',
      },
    };

    const ctx: SessionBridgeContext = {
      get: (name: string) => {
        if (throwInApply && (name === 'permissionPresets' || name === 'approval')) {
          throw new Error('ctx.get exploded in applyReadOnlyPolicies');
        }
        if (throwInVerify && (name === 'permissionPresets' || name === 'sandboxPolicy' || name === 'approval')) {
          throw new Error('ctx.get exploded in verifyReadOnlyStateSync');
        }
        return services[name];
      },
    };

    db.db
      .prepare(
        `INSERT INTO workstreams
         (id, source, workstream_key, primary_entity_key, entity_keys_json, workspace_path, session_id, status, mode, trust_mode, max_wakeups, ttl_expires_at, created_at, updated_at)
         VALUES
           ('ws-throw-apply', 'github', 'ws:ta', 'github:org/repo#101', '["github:org/repo#101"]', '/tmp', ?, 'active', 'repeat', 'triage', 10, ?, ?, ?),
           ('ws-throw-verify', 'github', 'ws:tv', 'github:org/repo#102', '["github:org/repo#102"]', '/tmp', ?, 'active', 'repeat', 'triage', 10, ?, ?, ?),
           ('ws-conc-q', 'github', 'ws:cq', 'github:org/repo#103', '["github:org/repo#103"]', '/tmp', ?, 'active', 'repeat', 'autonomous', 10, ?, ?, ?)`,
      )
      .run(sessThrowApply, ttl, now, now, sessThrowVerify, ttl, now, now, sessConcurrentQ, ttl, now, now);

    const makeAgent = (id: string, msgIds: string[]): DshAgent => {
      const a: DshAgent = {
        id,
        session: { id },
        state: { running: false },
        inbox: {
          nextTurn: msgIds.map((mid) => ({ id: mid, role: 'user', content: [{ type: 'text', text: mid }] })),
          remove: (mid) => {
            a.inbox!.nextTurn = (a.inbox!.nextTurn ?? []).filter((item) => item.id !== mid);
          },
        },
        followup: (msg) => {
          delivered.push(`${id}:${(msg as { id?: string })?.id ?? ''}`);
        },
        whenIdle: async () => {},
      };
      return a;
    };

    agents.set(sessThrowApply, makeAgent(sessThrowApply, ['ta-1', 'ta-2']));
    agents.set(sessThrowVerify, makeAgent(sessThrowVerify, ['tv-1', 'tv-2']));
    agents.set(sessConcurrentQ, makeAgent(sessConcurrentQ, ['cq-1', 'cq-2', 'cq-3']));

    const bridge = createSessionBridge(ctx, db, null);

    throwInApply = true;
    db.db
      .prepare(
        `INSERT INTO delivery_receipts
         (id, workstream_id, session_id, message_id, event_ids_json, trust_mode, state, delivered_at)
         VALUES
           ('rcpt-ta-1', 'ws-throw-apply', ?, 'ta-1', '["e-ta-1"]', 'triage', 'in_flight', ?),
           ('rcpt-ta-2', 'ws-throw-apply', ?, 'ta-2', '["e-ta-2"]', 'triage', 'in_flight', ?)`,
      )
      .run(sessThrowApply, now, sessThrowApply, now);

    const rApply = await bridge.recoverOutstandingDeliveries();
    assert.equal(rApply.recovered, 0);
    assert.equal(rApply.markedUncertain, 0);
    for (const rid of ['rcpt-ta-1', 'rcpt-ta-2']) {
      const row = db.db
        .prepare('SELECT state, error FROM delivery_receipts WHERE id = ?')
        .get(rid) as { state?: string; error?: string } | undefined;
      assert.equal(row?.state, 'failed');
      assert.equal(row?.error, 'read_only_enforcement_failed');
    }
    throwInApply = false;
    assert.equal(
      (await bridge.deliverToSession(sessThrowApply, { text: 'x', requireReadOnly: true })).reason,
      'session_quarantined_orphan_isolation',
    );
    assert.equal(
      (await createSessionBridge(ctx, db, null).deliverToSession(sessThrowApply, { text: 'x', requireReadOnly: true })).reason,
      'session_quarantined_orphan_isolation',
    );

    db.db
      .prepare(
        `INSERT INTO delivery_receipts
         (id, workstream_id, session_id, message_id, event_ids_json, trust_mode, state, delivered_at)
         VALUES
           ('rcpt-tv-1', 'ws-throw-verify', ?, 'tv-1', '["e-tv-1"]', 'triage', 'in_flight', ?),
           ('rcpt-tv-2', 'ws-throw-verify', ?, 'tv-2', '["e-tv-2"]', 'triage', 'in_flight', ?)`,
      )
      .run(sessThrowVerify, now, sessThrowVerify, now);

    const rVerify = await bridge.recoverOutstandingDeliveries();
    assert.equal(rVerify.recovered, 1);
    assert.equal(delivered.includes(`${sessThrowVerify}:tv-1`), true);
    assert.equal(delivered.includes(`${sessThrowVerify}:tv-2`), false);
    const rowTv2 = db.db
      .prepare('SELECT state, error FROM delivery_receipts WHERE id = ?')
      .get('rcpt-tv-2') as { state?: string; error?: string } | undefined;
    assert.equal(rowTv2?.state, 'failed');
    assert.equal(rowTv2?.error, 'read_only_enforcement_failed');
    throwInVerify = false;
    assert.equal(
      (await bridge.deliverToSession(sessThrowVerify, { text: 'x', requireReadOnly: true })).reason,
      'session_quarantined_orphan_isolation',
    );

    db.db.prepare("UPDATE delivery_receipts SET state = 'delivered' WHERE id = 'rcpt-tv-1'").run();
    db.db
      .prepare(
        `INSERT INTO delivery_receipts
         (id, workstream_id, session_id, message_id, event_ids_json, trust_mode, state, delivered_at)
         VALUES
           ('rcpt-cq-1', 'ws-conc-q', ?, 'cq-1', '["e-cq-1"]', 'autonomous', 'in_flight', ?),
           ('rcpt-cq-2', 'ws-conc-q', ?, 'cq-2', '["e-cq-2"]', 'autonomous', 'in_flight', ?),
           ('rcpt-cq-3', 'ws-conc-q', ?, 'cq-3', '["e-cq-3"]', 'autonomous', 'in_flight', ?)`,
      )
      .run(sessConcurrentQ, now, sessConcurrentQ, now, sessConcurrentQ, now);

    const rConc = await bridge.recoverOutstandingDeliveries();
    assert.equal(rConc.recovered, 1);
    assert.equal(rConc.markedUncertain, 0);
    assert.equal(delivered.includes(`${sessConcurrentQ}:cq-1`), true);
    assert.equal(delivered.includes(`${sessConcurrentQ}:cq-2`), false);
    assert.equal(delivered.includes(`${sessConcurrentQ}:cq-3`), false);
    for (const rid of ['rcpt-cq-2', 'rcpt-cq-3']) {
      const row = db.db
        .prepare('SELECT state, error FROM delivery_receipts WHERE id = ?')
        .get(rid) as { state?: string; error?: string } | undefined;
      assert.equal(row?.state, 'failed');
      assert.equal(row?.error, 'read_only_enforcement_failed');
    }
    assert.equal(
      (await bridge.deliverToSession(sessConcurrentQ, { text: 'x', requireReadOnly: true })).reason,
      'session_quarantined_orphan_isolation',
    );
    assert.equal(
      (await createSessionBridge(ctx, db, null).deliverToSession(sessConcurrentQ, { text: 'x', requireReadOnly: true })).reason,
      'session_quarantined_orphan_isolation',
    );
  } finally {
    db.close();
  }
});

test('recoverOutstandingDeliveries isolates throwing ctx.get(sessions/workspaceRegistry) per session and preserves failed/read_only_enforcement_failed across concurrent recovery calls', async () => {
  const db = openHubDb({ inMemory: true });
  try {
    const agents = new Map<string, DshAgent>();
    const delivered: string[] = [];
    const now = new Date().toISOString();
    const ttl = new Date(Date.now() + 3600_000).toISOString();

    const sessThrowSessions = 'sess_throw_sessions';
    const sessThrowRegistry = 'sess_throw_registry';
    const sessHealthy = 'sess_healthy_other';
    const sessConcurrent = 'sess_concurrent_rec';

    let throwWorkspaceOnce = false;
    let throwSessionsForBad = false;
    let releaseSlowReadOnly: () => void = () => {};
    let enteredSlowReadOnly: () => void = () => {};
    const slowReadOnlyEntered = new Promise<void>((resolve) => {
      enteredSlowReadOnly = resolve;
    });
    const slowReadOnlyGate = new Promise<void>((resolve) => {
      releaseSlowReadOnly = resolve;
    });

    const services: Record<string, unknown> = {
      workspaceRegistry: { archivedSessionIds: new Set<string>() },
      sessionController: {
        resolveAgent: async (id: string) => {
          const agent = agents.get(id);
          return agent ? { agent } : { error: { code: 'session/not-found' } };
        },
      },
      sessions: {
        flush: async () => true,
      },
      permissionPresets: {
        set: async (session: { id?: string }) => {
          if (session?.id === sessConcurrent) {
            enteredSlowReadOnly();
            await slowReadOnlyGate;
            return false;
          }
          return true;
        },
        permissionState: (session: { id?: string }) =>
          session?.id === sessConcurrent
            ? { sandbox: 'workspace-write', mode: 'workspace-write', approval: 'ask' }
            : { sandbox: 'read-only', mode: 'read-only', approval: 'never' },
      },
      sandboxPolicy: {
        overrideOf: (session: { id?: string }) =>
          session?.id === sessConcurrent ? 'workspace-write' : 'read-only',
      },
      approval: {
        setPolicy: (agent: DshAgent) => agent.id !== sessConcurrent,
        effectivePolicy: (session: { id?: string }) =>
          session?.id === sessConcurrent ? 'ask' : 'never',
      },
    };

    let currentResolveId = '';
    const ctx: SessionBridgeContext = {
      get: (name: string) => {
        if (name === 'workspaceRegistry' && throwWorkspaceOnce) {
          throwWorkspaceOnce = false;
          throw new Error('workspaceRegistry exploded');
        }
        if (name === 'sessions' && throwSessionsForBad && currentResolveId === sessThrowSessions) {
          throw new Error('sessions getter exploded');
        }
        if (name === 'sessionController') {
          return {
            resolveAgent: async (id: string) => {
              currentResolveId = id;
              const agent = agents.get(id);
              return agent ? { agent } : { error: { code: 'session/not-found' } };
            },
          };
        }
        return services[name];
      },
    };

    const makeAgent = (id: string, msgIds: string[]): DshAgent => {
      const a: DshAgent = {
        id,
        session: { id },
        state: { running: false },
        inbox: {
          nextTurn: msgIds.map((mid) => ({ id: mid, role: 'user', content: [{ type: 'text', text: mid }] })),
          remove: (mid) => {
            a.inbox!.nextTurn = (a.inbox!.nextTurn ?? []).filter((item) => item.id !== mid);
          },
        },
        followup: (msg) => {
          delivered.push(`${id}:${(msg as { id?: string })?.id ?? ''}`);
        },
        whenIdle: async () => {},
      };
      return a;
    };

    agents.set(sessThrowSessions, makeAgent(sessThrowSessions, ['ts-1']));
    agents.set(sessThrowRegistry, makeAgent(sessThrowRegistry, ['tr-1']));
    agents.set(sessHealthy, makeAgent(sessHealthy, ['ok-1']));
    agents.set(sessConcurrent, makeAgent(sessConcurrent, ['cr-1', 'cr-2']));

    db.db
      .prepare(
        `INSERT INTO workstreams
         (id, source, workstream_key, primary_entity_key, entity_keys_json, workspace_path, session_id, status, mode, trust_mode, max_wakeups, ttl_expires_at, created_at, updated_at)
         VALUES
           ('ws-ts', 'github', 'ws:ts', 'github:org/repo#201', '["github:org/repo#201"]', '/tmp', ?, 'active', 'repeat', 'triage', 10, ?, ?, ?),
           ('ws-tr', 'github', 'ws:tr', 'github:org/repo#202', '["github:org/repo#202"]', '/tmp', ?, 'active', 'repeat', 'triage', 10, ?, ?, ?),
           ('ws-ok-h', 'github', 'ws:okh', 'github:org/repo#203', '["github:org/repo#203"]', '/tmp', ?, 'active', 'repeat', 'triage', 10, ?, ?, ?),
           ('ws-cr', 'github', 'ws:cr', 'github:org/repo#204', '["github:org/repo#204"]', '/tmp', ?, 'active', 'repeat', 'triage', 10, ?, ?, ?)`,
      )
      .run(
        sessThrowSessions, ttl, now, now,
        sessThrowRegistry, ttl, now, now,
        sessHealthy, ttl, now, now,
        sessConcurrent, ttl, now, now,
      );

    const bridge = createSessionBridge(ctx, db, null);

    throwWorkspaceOnce = true;
    db.db
      .prepare(
        `INSERT INTO delivery_receipts
         (id, workstream_id, session_id, message_id, event_ids_json, trust_mode, state, delivered_at)
         VALUES
           ('rcpt-1-tr', 'ws-tr', ?, 'tr-1', '["e-tr"]', 'triage', 'in_flight', ?),
           ('rcpt-2-ok', 'ws-ok-h', ?, 'ok-1', '["e-ok"]', 'triage', 'in_flight', ?)`,
      )
      .run(sessThrowRegistry, now, sessHealthy, now);

    const regRes = await bridge.recoverOutstandingDeliveries();
    assert.equal(regRes.recovered, 1);
    assert.equal(regRes.markedUncertain, 1);
    assert.equal(delivered.length, 1);
    const healthyRecovered = delivered[0]!;
    const faultedSession = healthyRecovered.startsWith(`${sessHealthy}:`) ? sessThrowRegistry : sessHealthy;
    const faultedReceiptId = faultedSession === sessThrowRegistry ? 'rcpt-1-tr' : 'rcpt-2-ok';
    const healthyReceiptId = faultedSession === sessThrowRegistry ? 'rcpt-2-ok' : 'rcpt-1-tr';
    const trRow = db.db
      .prepare('SELECT state, error FROM delivery_receipts WHERE id = ?')
      .get(faultedReceiptId) as { state?: string; error?: string } | undefined;
    assert.equal(trRow?.state, 'uncertain');
    assert.equal(trRow?.error, 'orphan_isolation_recovery_error');
    assert.equal(
      (await createSessionBridge(ctx, db, null).deliverToSession(faultedSession, { text: 'x', requireReadOnly: true })).reason,
      'session_quarantined_orphan_isolation',
    );

    db.db.prepare("UPDATE delivery_receipts SET state = 'delivered' WHERE id = ?").run(healthyReceiptId);

    throwSessionsForBad = true;
    db.db
      .prepare(
        `INSERT INTO delivery_receipts
         (id, workstream_id, session_id, message_id, event_ids_json, trust_mode, state, delivered_at)
         VALUES ('rcpt-ts-1', 'ws-ts', ?, 'ts-1', '["e-ts"]', 'triage', 'in_flight', ?)`,
      )
      .run(sessThrowSessions, now);

    const sessRes = await bridge.recoverOutstandingDeliveries();
    assert.equal(sessRes.recovered, 0);
    assert.equal(sessRes.markedUncertain, 1);
    const tsRow = db.db
      .prepare('SELECT state, error FROM delivery_receipts WHERE id = ?')
      .get('rcpt-ts-1') as { state?: string; error?: string } | undefined;
    assert.equal(tsRow?.state, 'uncertain');
    assert.equal(tsRow?.error, 'orphan_isolation_recovery_error');
    throwSessionsForBad = false;
    assert.equal(
      (await bridge.deliverToSession(sessThrowSessions, { text: 'x', requireReadOnly: true })).reason,
      'session_quarantined_orphan_isolation',
    );
    assert.equal(
      (await createSessionBridge(ctx, db, null).deliverToSession(sessThrowSessions, { text: 'x', requireReadOnly: true })).reason,
      'session_quarantined_orphan_isolation',
    );

    db.db
      .prepare(
        `INSERT INTO delivery_receipts
         (id, workstream_id, session_id, message_id, event_ids_json, trust_mode, state, delivered_at)
         VALUES
           ('rcpt-cr-1', 'ws-cr', ?, 'cr-1', '["e-cr-1"]', 'triage', 'in_flight', ?),
           ('rcpt-cr-2', 'ws-cr', ?, 'cr-2', '["e-cr-2"]', 'triage', 'in_flight', ?)`,
      )
      .run(sessConcurrent, now, sessConcurrent, now);

    const p1 = bridge.recoverOutstandingDeliveries();
    await slowReadOnlyEntered;
    const p2 = bridge.recoverOutstandingDeliveries();
    releaseSlowReadOnly();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.recovered, 0);
    assert.equal(r1.markedUncertain, 0);
    assert.equal(r2.recovered, 0);
    assert.equal(r2.markedUncertain, 0);

    for (const rid of ['rcpt-cr-1', 'rcpt-cr-2']) {
      const row = db.db
        .prepare('SELECT state, error FROM delivery_receipts WHERE id = ?')
        .get(rid) as { state?: string; error?: string } | undefined;
      assert.equal(row?.state, 'failed');
      assert.equal(row?.error, 'read_only_enforcement_failed');
    }
    assert.equal(
      (await createSessionBridge(ctx, db, null).deliverToSession(sessConcurrent, { text: 'x', requireReadOnly: true })).reason,
      'session_quarantined_orphan_isolation',
    );

    const sessAgentsThrowA = 'sess_agents_throw_a';
    const sessAgentsOkB = 'sess_agents_ok_b';
    const sessWithoutInitA = 'sess_without_init_a';
    const sessWithoutInitOkB = 'sess_without_init_ok_b';
    agents.set(sessAgentsThrowA, makeAgent(sessAgentsThrowA, ['ag-a']));
    agents.set(sessAgentsOkB, makeAgent(sessAgentsOkB, ['ag-b']));
    agents.set(sessWithoutInitA, makeAgent(sessWithoutInitA, ['wi-a']));
    agents.set(sessWithoutInitOkB, makeAgent(sessWithoutInitOkB, ['wi-b']));

    db.db
      .prepare(
        `INSERT INTO workstreams
         (id, source, workstream_key, primary_entity_key, entity_keys_json, workspace_path, session_id, status, mode, trust_mode, max_wakeups, ttl_expires_at, created_at, updated_at)
         VALUES
           ('ws-ag-a', 'github', 'ws:aga', 'github:org/repo#301', '["github:org/repo#301"]', '/tmp', ?, 'active', 'repeat', 'triage', 10, ?, ?, ?),
           ('ws-ag-b', 'github', 'ws:agb', 'github:org/repo#302', '["github:org/repo#302"]', '/tmp', ?, 'active', 'repeat', 'triage', 10, ?, ?, ?),
           ('ws-wi-a', 'github', 'ws:wia', 'github:org/repo#303', '["github:org/repo#303"]', '/tmp', ?, 'active', 'repeat', 'triage', 10, ?, ?, ?),
           ('ws-wi-b', 'github', 'ws:wib', 'github:org/repo#304', '["github:org/repo#304"]', '/tmp', ?, 'active', 'repeat', 'triage', 10, ?, ?, ?)`,
      )
      .run(
        sessAgentsThrowA, ttl, now, now,
        sessAgentsOkB, ttl, now, now,
        sessWithoutInitA, ttl, now, now,
        sessWithoutInitOkB, ttl, now, now,
      );

    let throwAgentsOnce = true;
    const ctxAgentsThrow: SessionBridgeContext = {
      get: (name: string) => {
        if (name === 'agents' && throwAgentsOnce) {
          throwAgentsOnce = false;
          throw new Error('ctx.get(agents) exploded');
        }
        return services[name];
      },
    };
    const bridgeAgentsThrow = createSessionBridge(ctxAgentsThrow, db, null);
    db.db
      .prepare(
        `INSERT INTO delivery_receipts
         (id, workstream_id, session_id, message_id, event_ids_json, trust_mode, state, delivered_at)
         VALUES
           ('rcpt-ag-a', 'ws-ag-a', ?, 'ag-a', '["e-aga"]', 'triage', 'in_flight', ?),
           ('rcpt-ag-b', 'ws-ag-b', ?, 'ag-b', '["e-agb"]', 'triage', 'in_flight', ?)`,
      )
      .run(sessAgentsThrowA, now, sessAgentsOkB, now);

    const deliveredBeforeAg = delivered.length;
    const agRes = await bridgeAgentsThrow.recoverOutstandingDeliveries();
    assert.equal(agRes.recovered, 1);
    assert.equal(agRes.markedUncertain, 1);
    const agDelivered = delivered.slice(deliveredBeforeAg);
    assert.equal(agDelivered.length, 1);
    const agFaultedSession = agDelivered[0]!.startsWith(`${sessAgentsOkB}:`) ? sessAgentsThrowA : sessAgentsOkB;
    const agFaultedReceipt = agFaultedSession === sessAgentsThrowA ? 'rcpt-ag-a' : 'rcpt-ag-b';
    const agOkReceipt = agFaultedSession === sessAgentsThrowA ? 'rcpt-ag-b' : 'rcpt-ag-a';
    const agFaultRow = db.db
      .prepare('SELECT state, error FROM delivery_receipts WHERE id = ?')
      .get(agFaultedReceipt) as { state?: string; error?: string } | undefined;
    assert.equal(agFaultRow?.state, 'uncertain');
    assert.equal(agFaultRow?.error, 'orphan_isolation_recovery_error');
    assert.equal(
      (await createSessionBridge(ctx, db, null).deliverToSession(agFaultedSession, { text: 'x', requireReadOnly: true })).reason,
      'session_quarantined_orphan_isolation',
    );
    db.db.prepare("UPDATE delivery_receipts SET state = 'delivered' WHERE id = ?").run(agOkReceipt);

    let rejectWithoutInitOnce = true;
    const ctxWithoutInitReject: SessionBridgeContext = {
      get: (name: string) => {
        if (name === 'agents') {
          return {
            withoutInitiator: async <T>(fn: () => Promise<T>): Promise<T> => {
              if (rejectWithoutInitOnce) {
                rejectWithoutInitOnce = false;
                throw new Error('withoutInitiator rejected');
              }
              return fn();
            },
          };
        }
        return services[name];
      },
    };
    const bridgeWithoutInit = createSessionBridge(ctxWithoutInitReject, db, null);
    db.db
      .prepare(
        `INSERT INTO delivery_receipts
         (id, workstream_id, session_id, message_id, event_ids_json, trust_mode, state, delivered_at)
         VALUES
           ('rcpt-wi-a', 'ws-wi-a', ?, 'wi-a', '["e-wia"]', 'triage', 'in_flight', ?),
           ('rcpt-wi-b', 'ws-wi-b', ?, 'wi-b', '["e-wib"]', 'triage', 'in_flight', ?)`,
      )
      .run(sessWithoutInitA, now, sessWithoutInitOkB, now);

    const deliveredBeforeWi = delivered.length;
    const wiRes = await bridgeWithoutInit.recoverOutstandingDeliveries();
    assert.equal(wiRes.recovered, 1);
    assert.equal(wiRes.markedUncertain, 1);
    const wiDelivered = delivered.slice(deliveredBeforeWi);
    assert.equal(wiDelivered.length, 1);
    const wiFaultedSession = wiDelivered[0]!.startsWith(`${sessWithoutInitOkB}:`) ? sessWithoutInitA : sessWithoutInitOkB;
    const wiFaultedReceipt = wiFaultedSession === sessWithoutInitA ? 'rcpt-wi-a' : 'rcpt-wi-b';
    const wiFaultRow = db.db
      .prepare('SELECT state, error FROM delivery_receipts WHERE id = ?')
      .get(wiFaultedReceipt) as { state?: string; error?: string } | undefined;
    assert.equal(wiFaultRow?.state, 'uncertain');
    assert.equal(wiFaultRow?.error, 'orphan_isolation_recovery_error');
    assert.equal(
      (await createSessionBridge(ctx, db, null).deliverToSession(wiFaultedSession, { text: 'x', requireReadOnly: true })).reason,
      'session_quarantined_orphan_isolation',
    );
  } finally {
    db.close();
  }
});

test('isAdmissionBusy and recoverOutstandingDeliveries honor DSH agent.status === running across pre-recovery and Phase 2', async () => {
  const db = openHubDb({ inMemory: true });
  try {
    const agents = new Map<string, DshAgent>();
    const delivered: string[] = [];
    const now = new Date().toISOString();
    const ttl = new Date(Date.now() + 3600_000).toISOString();

    const sessA = 'sess_status_running_a';
    const sessB = 'sess_status_flips_b';
    const sessC = 'sess_status_idle_c';

    const makeStatusAgent = (id: string, status: 'idle' | 'running', msgId: string): DshAgent => {
      const a: DshAgent = {
        id,
        status,
        session: { id },
        inbox: {
          nextTurn: [{ id: msgId, role: 'user', content: [{ type: 'text', text: msgId }] }],
          remove: (mid) => {
            a.inbox!.nextTurn = (a.inbox!.nextTurn ?? []).filter((item) => item.id !== mid);
          },
        },
        followup: (msg) => {
          delivered.push(`${id}:${(msg as { id?: string })?.id ?? ''}`);
        },
        whenIdle: async () => {},
      };
      return a;
    };

    const agentA = makeStatusAgent(sessA, 'running', 'st-a');
    const agentB = makeStatusAgent(sessB, 'idle', 'st-b');
    const agentC = makeStatusAgent(sessC, 'idle', 'st-c');
    agents.set(sessA, agentA);
    agents.set(sessB, agentB);
    agents.set(sessC, agentC);

    const ctx: SessionBridgeContext = {
      sessionController: {
        resolveAgent: async (id) => {
          const agent = agents.get(id);
          return agent ? { agent } : { error: { code: 'session/not-found' } };
        },
      },
      sessions: {
        flush: async () => true,
      },
      permissionPresets: {
        set: async (session) => {
          if (session === agentB.session) {
            agentB.status = 'running';
          }
          return true;
        },
        permissionState: () => ({ sandbox: 'read-only', mode: 'read-only', approval: 'never' }),
      },
      sandboxPolicy: {
        overrideOf: () => 'read-only',
      },
      approval: {
        setPolicy: () => true,
        effectivePolicy: () => 'never',
      },
    };

    db.db
      .prepare(
        `INSERT INTO workstreams
         (id, source, workstream_key, primary_entity_key, entity_keys_json, workspace_path, session_id, status, mode, trust_mode, max_wakeups, ttl_expires_at, created_at, updated_at)
         VALUES
           ('ws-st-a', 'github', 'ws:sta', 'github:org/repo#401', '["github:org/repo#401"]', '/tmp', ?, 'active', 'repeat', 'triage', 10, ?, ?, ?),
           ('ws-st-b', 'github', 'ws:stb', 'github:org/repo#402', '["github:org/repo#402"]', '/tmp', ?, 'active', 'repeat', 'triage', 10, ?, ?, ?),
           ('ws-st-c', 'github', 'ws:stc', 'github:org/repo#403', '["github:org/repo#403"]', '/tmp', ?, 'active', 'repeat', 'triage', 10, ?, ?, ?)`,
      )
      .run(
        sessA, ttl, now, now,
        sessB, ttl, now, now,
        sessC, ttl, now, now,
      );

    db.db
      .prepare(
        `INSERT INTO delivery_receipts
         (id, workstream_id, session_id, message_id, event_ids_json, trust_mode, state, delivered_at)
         VALUES
           ('rcpt-st-a', 'ws-st-a', ?, 'st-a', '["e-sta"]', 'triage', 'in_flight', ?),
           ('rcpt-st-b', 'ws-st-b', ?, 'st-b', '["e-stb"]', 'triage', 'in_flight', ?),
           ('rcpt-st-c', 'ws-st-c', ?, 'st-c', '["e-stc"]', 'triage', 'in_flight', ?)`,
      )
      .run(sessA, now, sessB, now, sessC, now);

    const bridge = createSessionBridge(ctx, db, null);
    const res = await bridge.recoverOutstandingDeliveries();
    assert.equal(res.recovered, 1);
    assert.equal(res.markedUncertain, 2);
    assert.deepEqual(delivered, [`${sessC}:st-c`]);

    for (const rid of ['rcpt-st-a', 'rcpt-st-b']) {
      const row = db.db
        .prepare('SELECT state, error FROM delivery_receipts WHERE id = ?')
        .get(rid) as { state?: string; error?: string } | undefined;
      assert.equal(row?.state, 'uncertain');
      assert.equal(row?.error, 'orphan_isolation_session_busy');
    }

    for (const sid of [sessA, sessB]) {
      assert.equal(
        (await bridge.deliverToSession(sid, { text: 'blocked same', requireReadOnly: true })).reason,
        'session_quarantined_orphan_isolation',
      );
      assert.equal(
        (await createSessionBridge(ctx, db, null).deliverToSession(sid, { text: 'blocked restarted', requireReadOnly: true })).reason,
        'session_quarantined_orphan_isolation',
      );
    }
  } finally {
    db.close();
  }
});

test('recoverOutstandingDeliveries detects mid-batch external takeover during flush and mid-batch applyReadOnlyPolicies while allowing normal multi-item batches', async () => {
  const db = openHubDb({ inMemory: true });
  try {
    const agents = new Map<string, DshAgent>();
    const delivered: string[] = [];
    const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
    const now = new Date().toISOString();
    const ttl = new Date(Date.now() + 3600_000).toISOString();

    const sessFlushTakeover = 'sess_flush_takeover';
    const sessApplyTakeover = 'sess_apply_takeover';
    const sessMultiOk = 'sess_multi_ok';

    const makeBatchAgent = (id: string, msgIds: string[]): DshAgent => {
      const a: DshAgent = {
        id,
        status: 'idle',
        session: { id },
        inbox: {
          nextTurn: msgIds.map((mid) => ({ id: mid, role: 'user', content: [{ type: 'text', text: mid }] })),
          remove: (mid) => {
            a.inbox!.nextTurn = (a.inbox!.nextTurn ?? []).filter((item) => item.id !== mid);
          },
        },
        followup: (msg) => {
          const item = msg as { id?: string; [key: string]: unknown };
          a.status = 'running';
          a.inbox!.nextTurn = [...(a.inbox!.nextTurn ?? []), item];
          delivered.push(`${id}:${item?.id ?? ''}`);
        },
        whenIdle: async () => {},
      };
      return a;
    };

    const agentFlush = makeBatchAgent(sessFlushTakeover, ['ft-1', 'ft-2']);
    const agentApply = makeBatchAgent(sessApplyTakeover, ['at-1', 'at-2']);
    const agentMultiOk = makeBatchAgent(sessMultiOk, ['mo-1', 'mo-2']);
    agents.set(sessFlushTakeover, agentFlush);
    agents.set(sessApplyTakeover, agentApply);
    agents.set(sessMultiOk, agentMultiOk);

    let flushCountFt = 0;
    let flushCountAt = 0;

    const ctx: SessionBridgeContext = {
      on: (event, listener) => {
        const list = listeners.get(event) ?? [];
        list.push(listener);
        listeners.set(event, list);
        return () => {
          const arr = listeners.get(event) ?? [];
          const i = arr.indexOf(listener);
          if (i >= 0) arr.splice(i, 1);
        };
      },
      sessionController: {
        resolveAgent: async (id) => {
          const agent = agents.get(id);
          return agent ? { agent } : { error: { code: 'session/not-found' } };
        },
      },
      sessions: {
        flush: async (session) => {
          if (session === agentFlush.session) {
            flushCountFt += 1;
            if (flushCountFt === 2) {
              for (const fn of listeners.get('agent/inbox/inserted') ?? []) {
                fn({
                  agent: { id: sessFlushTakeover },
                  message: { id: 'human-msg-1', role: 'user', source: { kind: 'human' } },
                });
              }
            }
          }
          if (session === agentApply.session) {
            flushCountAt += 1;
            if (flushCountAt === 2) {
              db.db
                .prepare("UPDATE workstreams SET trust_mode = 'triage' WHERE id = 'ws-at'")
                .run();
            }
          }
          return true;
        },
      },
      permissionPresets: {
        set: async (session) => {
          if (session === agentApply.session) {
            agentApply.inbox!.nextTurn = [
              ...(agentApply.inbox!.nextTurn ?? []),
              { id: 'foreign-user-msg', role: 'user', content: [{ type: 'text', text: 'stop' }] },
            ];
          }
          return true;
        },
        permissionState: () => ({ sandbox: 'read-only', mode: 'read-only', approval: 'never' }),
      },
      sandboxPolicy: {
        overrideOf: () => 'read-only',
      },
      approval: {
        setPolicy: () => true,
        effectivePolicy: () => 'never',
      },
    };

    db.db
      .prepare(
        `INSERT INTO workstreams
         (id, source, workstream_key, primary_entity_key, entity_keys_json, workspace_path, session_id, status, mode, trust_mode, max_wakeups, ttl_expires_at, created_at, updated_at)
         VALUES
           ('ws-ft', 'github', 'ws:ft', 'github:org/repo#501', '["github:org/repo#501"]', '/tmp', ?, 'active', 'repeat', 'triage', 10, ?, ?, ?),
           ('ws-at', 'github', 'ws:at', 'github:org/repo#502', '["github:org/repo#502"]', '/tmp', ?, 'active', 'repeat', 'autonomous', 10, ?, ?, ?),
           ('ws-mo', 'github', 'ws:mo', 'github:org/repo#503', '["github:org/repo#503"]', '/tmp', ?, 'active', 'repeat', 'triage', 10, ?, ?, ?)`,
      )
      .run(
        sessFlushTakeover, ttl, now, now,
        sessApplyTakeover, ttl, now, now,
        sessMultiOk, ttl, now, now,
      );

    db.db
      .prepare(
        `INSERT INTO delivery_receipts
         (id, workstream_id, session_id, message_id, event_ids_json, trust_mode, state, delivered_at)
         VALUES
           ('rcpt-ft-1', 'ws-ft', ?, 'ft-1', '["e-ft1"]', 'triage', 'in_flight', ?),
           ('rcpt-ft-2', 'ws-ft', ?, 'ft-2', '["e-ft2"]', 'triage', 'in_flight', ?),
           ('rcpt-at-1', 'ws-at', ?, 'at-1', '["e-at1"]', 'autonomous', 'in_flight', ?),
           ('rcpt-at-2', 'ws-at', ?, 'at-2', '["e-at2"]', 'autonomous', 'in_flight', ?),
           ('rcpt-mo-1', 'ws-mo', ?, 'mo-1', '["e-mo1"]', 'triage', 'in_flight', ?),
           ('rcpt-mo-2', 'ws-mo', ?, 'mo-2', '["e-mo2"]', 'triage', 'in_flight', ?)`,
      )
      .run(
        sessFlushTakeover, now, sessFlushTakeover, now,
        sessApplyTakeover, now, sessApplyTakeover, now,
        sessMultiOk, now, sessMultiOk, now,
      );

    const bridge = createSessionBridge(ctx, db, null);
    bridge.mount();
    try {
      const res = await bridge.recoverOutstandingDeliveries();
      assert.equal(res.recovered, 4);
      assert.equal(res.markedUncertain, 2);
      assert.deepEqual(
        [...delivered].sort(),
        [
          `${sessApplyTakeover}:at-1`,
          `${sessFlushTakeover}:ft-1`,
          `${sessMultiOk}:mo-1`,
          `${sessMultiOk}:mo-2`,
        ],
      );

      for (const rid of ['rcpt-ft-2', 'rcpt-at-2']) {
        const row = db.db
          .prepare('SELECT state, error FROM delivery_receipts WHERE id = ?')
          .get(rid) as { state?: string; error?: string } | undefined;
        assert.equal(row?.state, 'uncertain');
        assert.equal(row?.error, 'orphan_isolation_session_taken_over');
      }

      for (const sid of [sessFlushTakeover, sessApplyTakeover]) {
        assert.equal(
          (await bridge.deliverToSession(sid, { text: 'blocked same', requireReadOnly: true })).reason,
          'session_quarantined_orphan_isolation',
        );
        assert.equal(
          (await createSessionBridge(ctx, db, null).deliverToSession(sid, { text: 'blocked restarted', requireReadOnly: true })).reason,
          'session_quarantined_orphan_isolation',
        );
      }

      db.db
        .prepare("UPDATE delivery_receipts SET state = 'delivered' WHERE state IN ('queued', 'in_flight')")
        .run();

      const sessPausedTakeover = 'sess_paused_takeover';
      const sessTakenOverAndBusy = 'sess_taken_over_and_busy';
      const agentPaused = makeBatchAgent(sessPausedTakeover, ['pt-1', 'pt-2', 'pt-3']);
      const agentTakenOverBusy = makeBatchAgent(sessTakenOverAndBusy, ['tb-1']);
      agents.set(sessPausedTakeover, agentPaused);
      agents.set(sessTakenOverAndBusy, agentTakenOverBusy);

      let flushCountPt = 0;
      const listeners2 = new Map<string, Array<(...args: unknown[]) => void>>();
      const ctx2: SessionBridgeContext = {
        on: (event, listener) => {
          const list = listeners2.get(event) ?? [];
          list.push(listener);
          listeners2.set(event, list);
          return () => {
            const arr = listeners2.get(event) ?? [];
            const i = arr.indexOf(listener);
            if (i >= 0) arr.splice(i, 1);
          };
        },
        sessionController: {
          resolveAgent: async (id) => {
            const agent = agents.get(id);
            return agent ? { agent } : { error: { code: 'session/not-found' } };
          },
        },
        sessions: {
          flush: async (session) => {
            if (session === agentPaused.session) {
              flushCountPt += 1;
              if (flushCountPt === 2) {
                db.db.prepare("UPDATE workstreams SET status = 'paused' WHERE id = 'ws-pt'").run();
                for (const fn of listeners2.get('agent/inbox/inserted') ?? []) {
                  fn({
                    agent: { id: sessPausedTakeover },
                    message: { id: 'human-after-pause', role: 'user', source: { kind: 'human' } },
                  });
                }
              }
            }
            return true;
          },
        },
        permissionPresets: {
          set: async (session) => {
            if (session === agentTakenOverBusy.session) {
              for (const fn of listeners2.get('agent/inbox/inserted') ?? []) {
                fn({
                  agent: { id: sessTakenOverAndBusy },
                  message: { id: 'human-before-first', role: 'user', source: { kind: 'human' } },
                });
              }
              agentTakenOverBusy.status = 'running';
            }
            return true;
          },
          permissionState: () => ({ sandbox: 'read-only', mode: 'read-only', approval: 'never' }),
        },
        sandboxPolicy: {
          overrideOf: () => 'read-only',
        },
        approval: {
          setPolicy: () => true,
          effectivePolicy: () => 'never',
        },
      };

      db.db
        .prepare(
          `INSERT INTO workstreams
           (id, source, workstream_key, primary_entity_key, entity_keys_json, workspace_path, session_id, status, mode, trust_mode, max_wakeups, ttl_expires_at, created_at, updated_at)
           VALUES
             ('ws-pt', 'github', 'ws:pt', 'github:org/repo#504', '["github:org/repo#504"]', '/tmp', ?, 'active', 'repeat', 'triage', 10, ?, ?, ?),
             ('ws-tb', 'github', 'ws:tb', 'github:org/repo#505', '["github:org/repo#505"]', '/tmp', ?, 'ended', 'repeat', 'triage', 10, ?, ?, ?)`,
        )
        .run(sessPausedTakeover, ttl, now, now, sessTakenOverAndBusy, ttl, now, now);

      db.db
        .prepare(
          `INSERT INTO delivery_receipts
           (id, workstream_id, session_id, message_id, event_ids_json, trust_mode, state, delivered_at)
           VALUES
             ('rcpt-pt-1', 'ws-pt', ?, 'pt-1', '["e-pt1"]', 'triage', 'in_flight', ?),
             ('rcpt-pt-2', 'ws-pt', ?, 'pt-2', '["e-pt2"]', 'triage', 'in_flight', ?),
             ('rcpt-pt-3', 'ws-pt', ?, 'pt-3', '["e-pt3"]', 'triage', 'in_flight', ?),
             ('rcpt-tb-1', 'ws-tb', ?, 'tb-1', '["e-tb1"]', 'triage', 'in_flight', ?)`,
        )
        .run(
          sessPausedTakeover, now, sessPausedTakeover, now, sessPausedTakeover, now,
          sessTakenOverAndBusy, now,
        );

      const bridge2 = createSessionBridge(ctx2, db, null);
      bridge2.mount();
      try {
        const deliveredBefore2 = delivered.length;
        const res2 = await bridge2.recoverOutstandingDeliveries();
        assert.equal(res2.recovered, 1);
        assert.equal(res2.markedUncertain, 3);
        assert.deepEqual(delivered.slice(deliveredBefore2), [`${sessPausedTakeover}:pt-1`]);

        for (const rid of ['rcpt-pt-2', 'rcpt-pt-3', 'rcpt-tb-1']) {
          const row = db.db
            .prepare('SELECT state, error FROM delivery_receipts WHERE id = ?')
            .get(rid) as { state?: string; error?: string } | undefined;
          assert.equal(row?.state, 'uncertain');
          assert.equal(row?.error, 'orphan_isolation_session_taken_over');
        }

        for (const sid of [sessPausedTakeover, sessTakenOverAndBusy]) {
          assert.equal(
            (await bridge2.deliverToSession(sid, { text: 'blocked same 2', requireReadOnly: true })).reason,
            'session_quarantined_orphan_isolation',
          );
          assert.equal(
            (await createSessionBridge(ctx2, db, null).deliverToSession(sid, { text: 'blocked restart 2', requireReadOnly: true })).reason,
            'session_quarantined_orphan_isolation',
          );
        }
      } finally {
        bridge2.dispose();
      }

      db.db
        .prepare("UPDATE delivery_receipts SET state = 'delivered' WHERE state IN ('queued', 'in_flight')")
        .run();

      const sessPreLockTakeover = 'sess_prelock_takeover';
      const sessLastFlushTakeover = 'sess_last_flush_takeover';
      const agentPreLock = makeBatchAgent(sessPreLockTakeover, ['pl-1']);
      const agentLastFlush = makeBatchAgent(sessLastFlushTakeover, ['lf-1']);
      agents.set(sessPreLockTakeover, agentPreLock);
      agents.set(sessLastFlushTakeover, agentLastFlush);

      let releasePreLockHolder: () => void = () => {};
      let preLockHolderEntered: () => void = () => {};
      const preLockEnteredPromise = new Promise<void>((resolve) => {
        preLockHolderEntered = resolve;
      });
      const preLockReleasePromise = new Promise<void>((resolve) => {
        releasePreLockHolder = resolve;
      });

      let holdFirstDelivery = true;
      let flushCountLf = 0;
      const listeners3 = new Map<string, Array<(...args: unknown[]) => void>>();
      const ctx3: SessionBridgeContext = {
        on: (event, listener) => {
          const list = listeners3.get(event) ?? [];
          list.push(listener);
          listeners3.set(event, list);
          return () => {
            const arr = listeners3.get(event) ?? [];
            const i = arr.indexOf(listener);
            if (i >= 0) arr.splice(i, 1);
          };
        },
        sessionController: {
          resolveAgent: async (id) => {
            if (id === sessPreLockTakeover && holdFirstDelivery) {
              holdFirstDelivery = false;
              preLockHolderEntered();
              await preLockReleasePromise;
              return { error: { code: 'session/writer-held' } };
            }
            const agent = agents.get(id);
            return agent ? { agent } : { error: { code: 'session/not-found' } };
          },
        },
        sessions: {
          flush: async (session) => {
            if (session === agentLastFlush.session) {
              flushCountLf += 1;
              if (flushCountLf === 2) {
                for (const fn of listeners3.get('agent/inbox/inserted') ?? []) {
                  fn({
                    agent: { id: sessLastFlushTakeover },
                    message: { id: 'human-during-last-flush', role: 'user', source: { kind: 'human' } },
                  });
                }
              }
            }
            return true;
          },
        },
        permissionPresets: {
          set: async () => true,
          permissionState: () => ({ sandbox: 'read-only', mode: 'read-only', approval: 'never' }),
        },
        sandboxPolicy: {
          overrideOf: () => 'read-only',
        },
        approval: {
          setPolicy: () => true,
          effectivePolicy: () => 'never',
        },
      };

      db.db
        .prepare(
          `INSERT INTO workstreams
           (id, source, workstream_key, primary_entity_key, entity_keys_json, workspace_path, session_id, status, mode, trust_mode, max_wakeups, ttl_expires_at, created_at, updated_at)
           VALUES
             ('ws-pl', 'github', 'ws:pl', 'github:org/repo#506', '["github:org/repo#506"]', '/tmp', ?, 'paused', 'repeat', 'triage', 10, ?, ?, ?),
             ('ws-lf', 'github', 'ws:lf', 'github:org/repo#507', '["github:org/repo#507"]', '/tmp', ?, 'ended', 'repeat', 'triage', 10, ?, ?, ?)`,
        )
        .run(sessPreLockTakeover, ttl, now, now, sessLastFlushTakeover, ttl, now, now);

      db.db
        .prepare(
          `INSERT INTO delivery_receipts
           (id, workstream_id, session_id, message_id, event_ids_json, trust_mode, state, delivered_at)
           VALUES
             ('rcpt-pl-1', 'ws-pl', ?, 'pl-1', '["e-pl1"]', 'triage', 'in_flight', ?),
             ('rcpt-lf-1', 'ws-lf', ?, 'lf-1', '["e-lf1"]', 'triage', 'in_flight', ?)`,
        )
        .run(sessPreLockTakeover, now, sessLastFlushTakeover, now);

      const bridge3 = createSessionBridge(ctx3, db, null);
      bridge3.mount();
      try {
        const holderDelivery = bridge3.deliverToSession(sessPreLockTakeover, {
          text: 'holds lock',
          requireReadOnly: true,
        });
        await preLockEnteredPromise;

        const recPromise = bridge3.recoverOutstandingDeliveries();
        const queuedAfterLast = bridge3.deliverToSession(sessLastFlushTakeover, {
          text: 'queued behind last flush',
          requireReadOnly: true,
        });
        for (const fn of listeners3.get('agent/inbox/inserted') ?? []) {
          fn({
            agent: { id: sessPreLockTakeover },
            message: { id: 'human-while-waiting-lock', role: 'user', source: { kind: 'human' } },
          });
        }
        releasePreLockHolder();
        await holderDelivery;
        const [rec3, queuedRes] = await Promise.all([recPromise, queuedAfterLast]);

        assert.equal(rec3.recovered, 1);
        assert.equal(rec3.markedUncertain, 1);
        const plRow = db.db
          .prepare('SELECT state, error FROM delivery_receipts WHERE id = ?')
          .get('rcpt-pl-1') as { state?: string; error?: string } | undefined;
        assert.equal(plRow?.state, 'uncertain');
        assert.equal(plRow?.error, 'orphan_isolation_session_taken_over');

        assert.equal(queuedRes.ok, false);
        assert.equal(queuedRes.reason, 'session_quarantined_orphan_isolation');
        assert.equal(
          (await createSessionBridge(ctx3, db, null).deliverToSession(sessLastFlushTakeover, {
            text: 'blocked after restart',
            requireReadOnly: true,
          })).reason,
          'session_quarantined_orphan_isolation',
        );
        assert.equal(
          (await createSessionBridge(ctx3, db, null).deliverToSession(sessPreLockTakeover, {
            text: 'blocked after restart pl',
            requireReadOnly: true,
          })).reason,
          'session_quarantined_orphan_isolation',
        );
      } finally {
        bridge3.dispose();
      }
    } finally {
      bridge.dispose();
    }
  } finally {
    db.close();
  }
});

test('recoverOutstandingDeliveries enforces single-flight idempotency, catches microtask takeover before unlock, and falls back to delivery_receipts when runtime_meta write fails', async () => {
  const db = openHubDb({ inMemory: true });
  try {
    const agents = new Map<string, DshAgent>();
    const delivered: string[] = [];
    const now = new Date().toISOString();
    const ttl = new Date(Date.now() + 3600_000).toISOString();

    const makeAgent = (id: string, msgIds: string[]): DshAgent => {
      const a: DshAgent = {
        id,
        status: 'idle',
        session: { id },
        inbox: {
          nextTurn: msgIds.map((mid) => ({ id: mid, role: 'user', content: [{ type: 'text', text: mid }] })),
          remove: (mid) => {
            a.inbox!.nextTurn = (a.inbox!.nextTurn ?? []).filter((item) => item.id !== mid);
          },
        },
        followup: (msg) => {
          const item = msg as { id?: string; [key: string]: unknown };
          a.status = 'running';
          a.inbox!.nextTurn = [...(a.inbox!.nextTurn ?? []), item];
          delivered.push(`${id}:${item?.id ?? ''}`);
        },
        whenIdle: async () => {},
      };
      return a;
    };

    const sessMicrotask = 'sess_microtask_takeover';
    const sessSingleFlight = 'sess_single_flight';
    const sessMetaFail = 'sess_meta_write_fail';
    const agentMicro = makeAgent(sessMicrotask, ['mt-1']);
    const agentSf = makeAgent(sessSingleFlight, ['sf-1']);
    const agentMetaFail = makeAgent(sessMetaFail, ['mf-1']);
    agents.set(sessMicrotask, agentMicro);
    agents.set(sessSingleFlight, agentSf);
    agents.set(sessMetaFail, agentMetaFail);

    db.db
      .prepare(
        `INSERT INTO workstreams
         (id, source, workstream_key, primary_entity_key, entity_keys_json, workspace_path, session_id, status, mode, trust_mode, max_wakeups, ttl_expires_at, created_at, updated_at)
         VALUES
           ('ws-mt', 'github', 'ws:mt', 'github:org/repo#601', '["github:org/repo#601"]', '/tmp', ?, 'ended', 'repeat', 'triage', 10, ?, ?, ?),
           ('ws-sf', 'github', 'ws:sf', 'github:org/repo#602', '["github:org/repo#602"]', '/tmp', ?, 'active', 'repeat', 'triage', 10, ?, ?, ?),
           ('ws-mf', 'github', 'ws:mf', 'github:org/repo#603', '["github:org/repo#603"]', '/tmp', ?, 'ended', 'repeat', 'triage', 10, ?, ?, ?)`,
      )
      .run(sessMicrotask, ttl, now, now, sessSingleFlight, ttl, now, now, sessMetaFail, ttl, now, now);

    const listenersMicro = new Map<string, Array<(...args: unknown[]) => void>>();
    let microFlushCount = 0;
    const ctxMicro: SessionBridgeContext = {
      on: (event, listener) => {
        const list = listenersMicro.get(event) ?? [];
        list.push(listener);
        listenersMicro.set(event, list);
        return () => {};
      },
      sessionController: {
        resolveAgent: async (id) => {
          const agent = agents.get(id);
          return agent ? { agent } : { error: { code: 'session/not-found' } };
        },
      },
      sessions: {
        flush: async (session) => {
          if (session === agentMicro.session) {
            microFlushCount += 1;
            if (microFlushCount === 2) {
              queueMicrotask(() => {
                for (const fn of listenersMicro.get('agent/inbox/inserted') ?? []) {
                  fn({
                    agent: { id: sessMicrotask },
                    message: { id: 'human-microtask', role: 'user', source: { kind: 'human' } },
                  });
                }
              });
            }
          }
          return true;
        },
      },
      permissionPresets: {
        set: async () => true,
        permissionState: () => ({ sandbox: 'read-only', mode: 'read-only', approval: 'never' }),
      },
      sandboxPolicy: { overrideOf: () => 'read-only' },
      approval: { setPolicy: () => true, effectivePolicy: () => 'never' },
    };

    db.db
      .prepare(
        `INSERT INTO delivery_receipts
         (id, workstream_id, session_id, message_id, event_ids_json, trust_mode, state, delivered_at)
         VALUES ('rcpt-mt-1', 'ws-mt', ?, 'mt-1', '["e-mt1"]', 'triage', 'in_flight', ?)`,
      )
      .run(sessMicrotask, now);

    const bridgeMicro = createSessionBridge(ctxMicro, db, null);
    bridgeMicro.mount();
    try {
      const recMicroPromise = bridgeMicro.recoverOutstandingDeliveries();
      const queuedMicroDelivery = bridgeMicro.deliverToSession(sessMicrotask, {
        text: 'queued after microtask takeover',
        requireReadOnly: true,
      });
      const [recMicro, queuedMicroRes] = await Promise.all([recMicroPromise, queuedMicroDelivery]);
      assert.equal(recMicro.recovered, 1);
      assert.equal(queuedMicroRes.ok, false);
      assert.equal(queuedMicroRes.reason, 'session_quarantined_orphan_isolation');
      assert.equal(
        (await createSessionBridge(ctxMicro, db, null).deliverToSession(sessMicrotask, {
          text: 'blocked after restart micro',
          requireReadOnly: true,
        })).reason,
        'session_quarantined_orphan_isolation',
      );
    } finally {
      bridgeMicro.dispose();
    }

    db.db.prepare("UPDATE delivery_receipts SET state = 'delivered' WHERE state IN ('queued', 'in_flight')").run();
    db.db
      .prepare(
        `INSERT INTO delivery_receipts
         (id, workstream_id, session_id, message_id, event_ids_json, trust_mode, state, delivered_at)
         VALUES ('rcpt-sf-1', 'ws-sf', ?, 'sf-1', '["e-sf1"]', 'triage', 'in_flight', ?)`,
      )
      .run(sessSingleFlight, now);

    let releaseSfFlush: () => void = () => {};
    let sfFlushEntered: () => void = () => {};
    const sfFlushEnteredPromise = new Promise<void>((resolve) => {
      sfFlushEntered = resolve;
    });
    const sfFlushGate = new Promise<void>((resolve) => {
      releaseSfFlush = resolve;
    });
    let sfFlushCount = 0;
    const ctxSf: SessionBridgeContext = {
      sessionController: {
        resolveAgent: async (id) => {
          const agent = agents.get(id);
          return agent ? { agent } : { error: { code: 'session/not-found' } };
        },
      },
      sessions: {
        flush: async () => {
          sfFlushCount += 1;
          if (sfFlushCount === 1) {
            sfFlushEntered();
            await sfFlushGate;
          }
          return true;
        },
      },
      permissionPresets: {
        set: async () => true,
        permissionState: () => ({ sandbox: 'read-only', mode: 'read-only', approval: 'never' }),
      },
      sandboxPolicy: { overrideOf: () => 'read-only' },
      approval: { setPolicy: () => true, effectivePolicy: () => 'never' },
    };

    const deliveredBeforeSf = delivered.length;
    const bridgeSf = createSessionBridge(ctxSf, db, null);
    const sfP1 = bridgeSf.recoverOutstandingDeliveries();
    await sfFlushEnteredPromise;
    const sfP2 = bridgeSf.recoverOutstandingDeliveries();
    assert.equal(sfP1, sfP2);
    releaseSfFlush();
    const [sfR1, sfR2] = await Promise.all([sfP1, sfP2]);
    assert.equal(sfR1.recovered, 1);
    assert.equal(sfR1.markedUncertain, 0);
    assert.equal(sfR2.recovered, 1);
    assert.equal(sfR2.markedUncertain, 0);
    assert.deepEqual(delivered.slice(deliveredBeforeSf), [`${sessSingleFlight}:sf-1`]);

    const sfRepeat = await bridgeSf.recoverOutstandingDeliveries();
    assert.equal(sfRepeat.recovered, 0);
    assert.equal(sfRepeat.markedUncertain, 0);
    const sfRow = db.db
      .prepare('SELECT state, error FROM delivery_receipts WHERE id = ?')
      .get('rcpt-sf-1') as { state?: string; error?: string } | undefined;
    assert.equal(sfRow?.state, 'in_flight');
    assert.equal(sfRow?.error, null);
    assert.equal(
      (await bridgeSf.deliverToSession(sessSingleFlight, { text: 'not quarantined', requireReadOnly: true })).ok,
      true,
    );

    db.db.prepare("UPDATE delivery_receipts SET state = 'delivered' WHERE state IN ('queued', 'in_flight')").run();
    db.db
      .prepare(
        `INSERT INTO delivery_receipts
         (id, workstream_id, session_id, message_id, event_ids_json, trust_mode, state, delivered_at)
         VALUES ('rcpt-mf-1', 'ws-mf', ?, 'mf-1', '["e-mf1"]', 'triage', 'in_flight', ?)`,
      )
      .run(sessMetaFail, now);

    const listenersMf = new Map<string, Array<(...args: unknown[]) => void>>();
    let mfFlushCount = 0;
    const ctxMf: SessionBridgeContext = {
      on: (event, listener) => {
        const list = listenersMf.get(event) ?? [];
        list.push(listener);
        listenersMf.set(event, list);
        return () => {};
      },
      sessionController: {
        resolveAgent: async (id) => {
          const agent = agents.get(id);
          return agent ? { agent } : { error: { code: 'session/not-found' } };
        },
      },
      sessions: {
        flush: async () => {
          mfFlushCount += 1;
          if (mfFlushCount === 2) {
            for (const fn of listenersMf.get('agent/inbox/inserted') ?? []) {
              fn({
                agent: { id: sessMetaFail },
                message: { id: 'human-meta-fail', role: 'user', source: { kind: 'human' } },
              });
            }
          }
          return true;
        },
      },
      permissionPresets: {
        set: async () => true,
        permissionState: () => ({ sandbox: 'read-only', mode: 'read-only', approval: 'never' }),
      },
      sandboxPolicy: { overrideOf: () => 'read-only' },
      approval: { setPolicy: () => true, effectivePolicy: () => 'never' },
    };

    const origSetMeta = db.setMeta.bind(db);
    db.setMeta = (key: string, value: string): void => {
      if (key === 'quarantined_sessions') {
        throw new Error('runtime_meta write failed');
      }
      origSetMeta(key, value);
    };
    const bridgeMf = createSessionBridge(ctxMf, db, null);
    bridgeMf.mount();
    try {
      const mfRes = await bridgeMf.recoverOutstandingDeliveries();
      assert.equal(mfRes.recovered, 1);
      const mfRow = db.db
        .prepare('SELECT state, error FROM delivery_receipts WHERE id = ?')
        .get('rcpt-mf-1') as { state?: string; error?: string } | undefined;
      assert.equal(mfRow?.state, 'uncertain');
      assert.equal(mfRow?.error, 'orphan_isolation_quarantine_persist_failed');

      assert.equal(
        (await createSessionBridge(ctxMf, db, null).deliverToSession(sessMetaFail, {
          text: 'blocked via receipt fallback',
          requireReadOnly: true,
        })).reason,
        'session_quarantined_orphan_isolation',
      );
    } finally {
      bridgeMf.dispose();
      db.setMeta = origSetMeta;
    }

    db.db.prepare("UPDATE delivery_receipts SET state = 'delivered' WHERE state IN ('queued', 'in_flight')").run();

    const sessLive = 'sess_live_active';
    const sessOrphanLive = 'sess_orphan_beside_live';
    let releaseLiveIdle: () => void = () => {};
    const liveIdlePromise = new Promise<void>((resolve) => {
      releaseLiveIdle = resolve;
    });
    const liveDeliveredIds: string[] = [];
    const agentLive: DshAgent = {
      id: sessLive,
      status: 'idle',
      session: { id: sessLive },
      inbox: {
        nextTurn: [],
        remove: () => true,
      },
      followup: (msg) => {
        const item = msg as { id?: string; [key: string]: unknown };
        agentLive.status = 'running';
        agentLive.inbox!.nextTurn = [...(agentLive.inbox!.nextTurn ?? []), item];
        liveDeliveredIds.push(String(item?.id ?? ''));
      },
      whenIdle: () => liveIdlePromise,
    };
    const agentOrphanLive = makeAgent(sessOrphanLive, ['ol-1']);
    agents.set(sessLive, agentLive);
    agents.set(sessOrphanLive, agentOrphanLive);

    db.db
      .prepare(
        `INSERT INTO workstreams
         (id, source, workstream_key, primary_entity_key, entity_keys_json, workspace_path, session_id, status, mode, trust_mode, max_wakeups, ttl_expires_at, created_at, updated_at)
         VALUES
           ('ws-live', 'github', 'ws:live', 'github:org/repo#604', '["github:org/repo#604"]', '/tmp', ?, 'active', 'repeat', 'triage', 10, ?, ?, ?),
           ('ws-ol', 'github', 'ws:ol', 'github:org/repo#605', '["github:org/repo#605"]', '/tmp', ?, 'active', 'repeat', 'triage', 10, ?, ?, ?)`,
      )
      .run(sessLive, ttl, now, now, sessOrphanLive, ttl, now, now);

    const ctxLive: SessionBridgeContext = {
      sessionController: {
        resolveAgent: async (id) => {
          const agent = agents.get(id);
          return agent ? { agent } : { error: { code: 'session/not-found' } };
        },
      },
      sessions: { flush: async () => true },
      permissionPresets: {
        set: async () => true,
        permissionState: () => ({ sandbox: 'read-only', mode: 'read-only', approval: 'never' }),
      },
      sandboxPolicy: { overrideOf: () => 'read-only' },
      approval: { setPolicy: () => true, effectivePolicy: () => 'never' },
    };
    const bridgeLive = createSessionBridge(ctxLive, db, null);
    const liveDeliveryRes = await bridgeLive.deliverToSession(sessLive, {
      text: 'live delivery',
      workstreamId: 'ws-live',
      requireReadOnly: true,
    });
    assert.equal(liveDeliveryRes.ok, true);
    assert.equal(liveDeliveredIds.length, 1);

    db.db
      .prepare(
        `INSERT INTO delivery_receipts
         (id, workstream_id, session_id, message_id, event_ids_json, trust_mode, state, delivered_at)
         VALUES ('rcpt-ol-1', 'ws-ol', ?, 'ol-1', '["e-ol1"]', 'triage', 'in_flight', ?)`,
      )
      .run(sessOrphanLive, now);

    const liveRecRes = await bridgeLive.recoverOutstandingDeliveries();
    assert.equal(liveRecRes.recovered, 1);
    assert.equal(liveRecRes.markedUncertain, 0);
    assert.equal(liveDeliveredIds.length, 1);
    const liveReceiptRow = db.db
      .prepare('SELECT state, error FROM delivery_receipts WHERE id = ?')
      .get(liveDeliveryRes.receiptId!) as { state?: string; error?: string } | undefined;
    assert.equal(liveReceiptRow?.state, 'in_flight');
    assert.equal(liveReceiptRow?.error, null);
    releaseLiveIdle();
    await liveDeliveryRes.settlement;

    db.db.prepare("UPDATE delivery_receipts SET state = 'delivered' WHERE state IN ('queued', 'in_flight')").run();

    const sessGetterThrow = 'sess_getter_throw';
    const sessSiblingOk = 'sess_sibling_ok';
    let throwNextTurnGetter = false;
    let getterNextTurnStore: Array<{ id?: string; [key: string]: unknown }> = [
      { id: 'gt-1', role: 'user', content: [{ type: 'text', text: 'gt-1' }] },
    ];
    const agentGetterThrow: DshAgent = {
      id: sessGetterThrow,
      status: 'idle',
      session: { id: sessGetterThrow },
      inbox: {
        get nextTurn() {
          if (throwNextTurnGetter) {
            throw new Error('nextTurn getter exploded');
          }
          return getterNextTurnStore;
        },
        remove: (mid) => {
          getterNextTurnStore = getterNextTurnStore.filter((item) => item.id !== mid);
        },
      },
      followup: (msg) => {
        const item = msg as { id?: string; [key: string]: unknown };
        getterNextTurnStore = [...getterNextTurnStore, item];
        delivered.push(`${sessGetterThrow}:${item?.id ?? ''}`);
      },
      whenIdle: async () => {},
    };
    const agentSiblingOk = makeAgent(sessSiblingOk, ['sib-1']);
    agents.set(sessGetterThrow, agentGetterThrow);
    agents.set(sessSiblingOk, agentSiblingOk);

    db.db
      .prepare(
        `INSERT INTO workstreams
         (id, source, workstream_key, primary_entity_key, entity_keys_json, workspace_path, session_id, status, mode, trust_mode, max_wakeups, ttl_expires_at, created_at, updated_at)
         VALUES
           ('ws-gt', 'github', 'ws:gt', 'github:org/repo#606', '["github:org/repo#606"]', '/tmp', ?, 'active', 'repeat', 'triage', 10, ?, ?, ?),
           ('ws-sib', 'github', 'ws:sib', 'github:org/repo#607', '["github:org/repo#607"]', '/tmp', ?, 'active', 'repeat', 'triage', 10, ?, ?, ?)`,
      )
      .run(sessGetterThrow, ttl, now, now, sessSiblingOk, ttl, now, now);

    db.db
      .prepare(
        `INSERT INTO delivery_receipts
         (id, workstream_id, session_id, message_id, event_ids_json, trust_mode, state, delivered_at)
         VALUES
           ('rcpt-gt-1', 'ws-gt', ?, 'gt-1', '["e-gt1"]', 'triage', 'in_flight', ?),
           ('rcpt-sib-1', 'ws-sib', ?, 'sib-1', '["e-sib1"]', 'triage', 'in_flight', ?)`,
      )
      .run(sessGetterThrow, now, sessSiblingOk, now);

    let gtFlushCount = 0;
    const ctxGetterThrow: SessionBridgeContext = {
      sessionController: {
        resolveAgent: async (id) => {
          const agent = agents.get(id);
          return agent ? { agent } : { error: { code: 'session/not-found' } };
        },
      },
      sessions: {
        flush: async (session) => {
          if (session === agentGetterThrow.session) {
            gtFlushCount += 1;
            if (gtFlushCount === 2) {
              throwNextTurnGetter = true;
            }
          }
          return true;
        },
      },
      permissionPresets: {
        set: async () => true,
        permissionState: () => ({ sandbox: 'read-only', mode: 'read-only', approval: 'never' }),
      },
      sandboxPolicy: { overrideOf: () => 'read-only' },
      approval: { setPolicy: () => true, effectivePolicy: () => 'never' },
    };

    const deliveredBeforeGt = delivered.length;
    const bridgeGt = createSessionBridge(ctxGetterThrow, db, null);
    await assert.rejects(
      () => bridgeGt.recoverOutstandingDeliveries(),
      /nextTurn getter exploded/,
    );
    assert.equal(delivered.slice(deliveredBeforeGt).includes(`${sessSiblingOk}:sib-1`), true);
    throwNextTurnGetter = false;
    assert.equal(
      (await bridgeGt.deliverToSession(sessGetterThrow, { text: 'blocked same gt', requireReadOnly: true })).reason,
      'session_quarantined_orphan_isolation',
    );
    assert.equal(
      (await createSessionBridge(ctxGetterThrow, db, null).deliverToSession(sessGetterThrow, {
        text: 'blocked restart gt',
        requireReadOnly: true,
      })).reason,
      'session_quarantined_orphan_isolation',
    );
  } finally {
    db.close();
  }
});

test('SessionBridge exempts internal approval.setPolicy user-approval injections from takeover while catching real external user-approval and preserves overlapping live deliveries', async () => {
  const db = openHubDb({ inMemory: true });
  try {
    const agents = new Map<string, DshAgent>();
    const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
    const emit = (event: string, payload: unknown): void => {
      for (const fn of listeners.get(event) ?? []) {
        fn(payload);
      }
    };
    const now = new Date().toISOString();
    const ttl = new Date(Date.now() + 3600_000).toISOString();

    const sessPolicy = 'sess_real_dsh_policy';
    const sessOverlap = 'sess_overlap_live';
    const approvalPolicyBySession = new Map<unknown, string>();
    const sandboxBySession = new Map<unknown, string>();
    let policyInjectSeq = 0;

    const makePolicyAgent = (id: string, initialNextTurn: Array<{ id?: string; [key: string]: unknown }>): DshAgent => {
      const a: DshAgent = {
        id,
        status: 'idle',
        session: { id },
        inbox: {
          nextTurn: [...initialNextTurn],
          remove: (mid) => {
            a.inbox!.nextTurn = (a.inbox!.nextTurn ?? []).filter((item) => item.id !== mid);
          },
        },
        inject: (msg) => {
          const item = msg as { id?: string; [key: string]: unknown };
          a.inbox!.nextTurn = [...(a.inbox!.nextTurn ?? []), item];
          emit('agent/inbox/inserted', { agent: { id }, message: item });
        },
        followup: (msg) => {
          const item = msg as { id?: string; [key: string]: unknown };
          a.inbox!.nextTurn = [...(a.inbox!.nextTurn ?? []), item];
          emit('agent/inbox/inserted', { agent: { id }, message: item });
        },
        whenIdle: async () => {},
      };
      return a;
    };

    const agentPolicy = makePolicyAgent(sessPolicy, [
      { id: 'pol-rec-1', role: 'user', content: [{ type: 'text', text: 'rec 1' }] },
      { id: 'pol-rec-2', role: 'user', content: [{ type: 'text', text: 'rec 2' }] },
    ]);
    agents.set(sessPolicy, agentPolicy);

    const idleResolvers: Array<() => void> = [];
    const overlapDelivered: string[] = [];
    const agentOverlap: DshAgent = {
      id: sessOverlap,
      status: 'idle',
      session: { id: sessOverlap },
      inbox: {
        nextTurn: [],
        remove: (mid) => {
          agentOverlap.inbox!.nextTurn = (agentOverlap.inbox!.nextTurn ?? []).filter((item) => item.id !== mid);
        },
      },
      inject: (msg) => {
        const item = msg as { id?: string; [key: string]: unknown };
        agentOverlap.inbox!.nextTurn = [...(agentOverlap.inbox!.nextTurn ?? []), item];
        emit('agent/inbox/inserted', { agent: { id: sessOverlap }, message: item });
      },
      followup: (msg) => {
        const item = msg as { id?: string; [key: string]: unknown };
        agentOverlap.status = 'running';
        agentOverlap.inbox!.nextTurn = [...(agentOverlap.inbox!.nextTurn ?? []), item];
        overlapDelivered.push(String(item?.id ?? ''));
        emit('agent/inbox/inserted', { agent: { id: sessOverlap }, message: item });
      },
      whenIdle: () =>
        new Promise<void>((resolve) => {
          idleResolvers.push(resolve);
        }),
    };
    agents.set(sessOverlap, agentOverlap);

    const ctx: SessionBridgeContext = {
      on: (event, listener) => {
        const list = listeners.get(event) ?? [];
        list.push(listener);
        listeners.set(event, list);
        return () => {
          const arr = listeners.get(event) ?? [];
          const i = arr.indexOf(listener);
          if (i >= 0) arr.splice(i, 1);
        };
      },
      sessionController: {
        resolveAgent: async (id) => {
          const agent = agents.get(id);
          return agent ? { agent } : { error: { code: 'session/not-found' } };
        },
      },
      sessions: { flush: async () => true },
      permissionPresets: {
        set: async (session, preset) => {
          sandboxBySession.set(session, preset);
          approvalPolicyBySession.set(session, 'ask');
          return true;
        },
        permissionState: (session) => ({
          sandbox: sandboxBySession.get(session) ?? 'workspace-write',
          mode: sandboxBySession.get(session) ?? 'workspace-write',
          approval: approvalPolicyBySession.get(session) ?? 'ask',
        }),
      },
      sandboxPolicy: {
        overrideOf: (session) => sandboxBySession.get(session) ?? 'workspace-write',
      },
      approval: {
        setPolicy: (agent, policy) => {
          const prev = approvalPolicyBySession.get(agent.session!);
          approvalPolicyBySession.set(agent.session!, policy);
          if (prev !== policy) {
            policyInjectSeq += 1;
            agent.inject?.({
              id: `policy-switch-${policyInjectSeq}`,
              role: 'user',
              source: { kind: 'user-approval' },
              content: [{ type: 'text', text: `approval policy changed to ${policy}` }],
            });
          }
          return true;
        },
        effectivePolicy: (session) => approvalPolicyBySession.get(session) ?? 'ask',
      },
    };

    db.db
      .prepare(
        `INSERT INTO workstreams
         (id, source, workstream_key, primary_entity_key, entity_keys_json, workspace_path, session_id, status, mode, trust_mode, max_wakeups, ttl_expires_at, created_at, updated_at)
         VALUES
           ('ws-pol', 'github', 'ws:pol', 'github:org/repo#701', '["github:org/repo#701"]', '/tmp', ?, 'active', 'repeat', 'triage', 10, ?, ?, ?),
           ('ws-ov', 'github', 'ws:ov', 'github:org/repo#702', '["github:org/repo#702"]', '/tmp', ?, 'active', 'repeat', 'triage', 10, ?, ?, ?)`,
      )
      .run(sessPolicy, ttl, now, now, sessOverlap, ttl, now, now);

    db.db
      .prepare(
        `INSERT INTO delivery_receipts
         (id, workstream_id, session_id, message_id, event_ids_json, trust_mode, state, delivered_at)
         VALUES
           ('rcpt-pol-1', 'ws-pol', ?, 'pol-rec-1', '["e-p1"]', 'triage', 'in_flight', ?),
           ('rcpt-pol-2', 'ws-pol', ?, 'pol-rec-2', '["e-p2"]', 'triage', 'in_flight', ?)`,
      )
      .run(sessPolicy, now, sessPolicy, now);

    const bridge = createSessionBridge(ctx, db, null);
    bridge.mount();
    try {
      const recRes = await bridge.recoverOutstandingDeliveries();
      assert.equal(recRes.recovered, 2);
      assert.equal(recRes.markedUncertain, 0);
      assert.equal(bridge.isTakenOver(sessPolicy), false);

      const postRecDelivery = await bridge.deliverToSession(sessPolicy, {
        text: 'read-only delivery after policy switch',
        workstreamId: 'ws-pol',
        requireReadOnly: true,
      });
      assert.equal(postRecDelivery.ok, true);
      await postRecDelivery.settlement;
      assert.equal(bridge.isTakenOver(sessPolicy), false);

      emit('agent/inbox/inserted', {
        agent: { id: sessPolicy },
        message: {
          id: 'real-external-user-approval',
          role: 'user',
          source: { kind: 'user-approval' },
        },
      });
      assert.equal(bridge.isTakenOver(sessPolicy), true);

      const d1 = await bridge.deliverToSession(sessOverlap, {
        text: 'overlap 1',
        workstreamId: 'ws-ov',
        requireReadOnly: true,
      });
      const d2 = await bridge.deliverToSession(sessOverlap, {
        text: 'overlap 2',
        workstreamId: 'ws-ov',
        requireReadOnly: true,
      });
      const d3 = await bridge.deliverToSession(sessOverlap, {
        text: 'overlap 3',
        workstreamId: 'ws-ov',
        requireReadOnly: true,
      });
      assert.equal(d1.ok, true);
      assert.equal(d2.ok, true);
      assert.equal(d3.ok, true);
      assert.equal(overlapDelivered.length, 3);
      assert.equal(bridge.isTakenOver(sessOverlap), false);

      const concRec = await bridge.recoverOutstandingDeliveries();
      assert.equal(concRec.recovered, 0);
      assert.equal(concRec.markedUncertain, 0);

      for (const rid of [d1.receiptId!, d2.receiptId!, d3.receiptId!]) {
        const row = db.db
          .prepare('SELECT state, error FROM delivery_receipts WHERE id = ?')
          .get(rid) as { state?: string; error?: string } | undefined;
        assert.equal(row?.state, 'in_flight');
        assert.equal(row?.error, null);
      }

      db.db
        .prepare("UPDATE delivery_receipts SET state = 'uncertain', error = 'external_marked' WHERE id = ?")
        .run(d2.receiptId!);

      idleResolvers[0]!();
      await d1.settlement;

      const concRecAfterD1 = await bridge.recoverOutstandingDeliveries();
      assert.equal(concRecAfterD1.recovered, 0);
      assert.equal(concRecAfterD1.markedUncertain, 0);

      idleResolvers[1]!();
      await d2.settlement;
      idleResolvers[2]!();
      await d3.settlement;

      const row1 = db.db
        .prepare('SELECT state, error FROM delivery_receipts WHERE id = ?')
        .get(d1.receiptId!) as { state?: string; error?: string } | undefined;
      const row2 = db.db
        .prepare('SELECT state, error FROM delivery_receipts WHERE id = ?')
        .get(d2.receiptId!) as { state?: string; error?: string } | undefined;
      const row3 = db.db
        .prepare('SELECT state, error FROM delivery_receipts WHERE id = ?')
        .get(d3.receiptId!) as { state?: string; error?: string } | undefined;
      assert.equal(row1?.state, 'delivered');
      assert.equal(row2?.state, 'uncertain');
      assert.equal(row2?.error, 'external_marked');
      assert.equal(row3?.state, 'delivered');

      const d4 = await bridge.deliverToSession(sessOverlap, {
        text: 'overlap still healthy',
        workstreamId: 'ws-ov',
        requireReadOnly: true,
      });
      assert.equal(d4.ok, true);
      idleResolvers[3]!();
      await d4.settlement;
    } finally {
      bridge.dispose();
    }
  } finally {
    db.close();
  }
});

test('Hub persists restricted_session_caps across restarts, clamps tier-3 workers on downgrade/re-registration, and restricts ephemeral-review sessions', async () => {
  const db = openHubDb({ inMemory: true });
  try {
    const guard = createDoorGuard();
    const { ctx, agents } = makeMockSessionContext();
    const bridge = createSessionBridge(ctx, db, null);
    const service = createHubService(undefined, { db, guard, sessionBridge: bridge });

    const privProvider = {
      id: 'priv-r7',
      label: 'Private R7',
      search: async (_query: unknown, scope: { allowedCircles: string[] }) =>
        scope.allowedCircles.includes('owner_private')
          ? [
              {
                itemId: 'priv-r7-1',
                source: 'priv-r7',
                roomKey: 'owner',
                circle: 'owner_private' as const,
                snippet: 'secret vault entry',
                occurredAt: new Date().toISOString(),
              },
            ]
          : [],
    };
    service.registerVaultProvider(privProvider);

    const tier3Sid = 'sess-tier3-worker';
    agents.set(tier3Sid, {
      id: tier3Sid,
      session: { id: tier3Sid },
      state: { running: false },
      followup: () => {},
      whenIdle: async () => {},
    });
    service.registerSessionPrincipal({
      sessionId: tier3Sid,
      role: 'worker',
      tier: 3,
      trustLevel: 'owner',
      boundRepo: 'org/repo',
    });
    assert.equal(
      (await service.vault.search({ query: 'secret' }, { agent: { id: tier3Sid } })).hits.length,
      1,
    );

    service.registerSubscription({
      source: 'github',
      threadKey: 'github:org/repo#901',
      sessionId: tier3Sid,
      owner: 'manual',
      metadata: { tier: 'autonomous' },
    });
    await service.ingest(
      makeEvent({
        id: 'evt-r7-clamp-tier3',
        threadKey: 'github:org/repo#901',
        entityKey: 'github:org/repo#901',
        actor: { id: 'u2', login: 'external-user' },
        trustLevel: 'triage',
      }),
    );
    const clamped = service.resolveSessionPrincipal({ agent: { id: tier3Sid } });
    assert.equal(clamped.tier, 1);
    assert.equal(clamped.boundRepo, 'org/repo');
    assert.equal(
      (await service.vault.search({ query: 'secret' }, { agent: { id: tier3Sid } })).hits.length,
      0,
    );

    service.registerSessionPrincipal({
      sessionId: tier3Sid,
      role: 'worker',
      tier: 3,
      trustLevel: 'owner',
    });
    const afterReRegister = service.resolveSessionPrincipal({ agent: { id: tier3Sid } });
    assert.equal(afterReRegister.tier, 1);
    assert.equal(afterReRegister.boundRepo, 'org/repo');

    service.registerResolver({
      id: 'gh-eph-res',
      sources: ['github'],
      resolve: async (event) => ({
        workspacePath: '/repo/eph',
        workstreamKey: event.threadKey,
        suggestedTitle: event.summary,
      }),
    });
    service.registerRule({
      id: 'rule-eph',
      name: 'Ephemeral Review',
      enabled: true,
      priority: 10,
      match: { source: 'github' },
      handler: { tier: 'review', sessionPolicy: 'ephemeral-review' },
    });
    const ephRes = await service.ingest(
      makeEvent({
        id: 'evt-r7-eph-1',
        threadKey: 'github:org/repo#902',
        entityKey: 'github:org/repo#902',
        trustLevel: 'triage',
      }),
    );
    assert.equal(ephRes.routedVia, 'rule');
    const inboxEph = service.listInbox({ source: 'github' }).find((i) => i.eventId === 'evt-r7-eph-1');
    const ephSid = inboxEph?.sessionId;
    assert.ok(ephSid);
    assert.equal(service.resolveSessionPrincipal({ agent: { id: ephSid } }).tier, 1);

    const restarted = createHubService(undefined, { db, guard: createDoorGuard(), sessionBridge: bridge });
    restarted.registerVaultProvider(privProvider);
    assert.equal(restarted.resolveSessionPrincipal({ agent: { id: ephSid } }).tier, 1);
    assert.equal(
      (await restarted.vault.search({ query: 'secret' }, { agent: { id: ephSid } })).hits.length,
      0,
    );

    restarted.registerSessionPrincipal({
      sessionId: tier3Sid,
      role: 'worker',
      tier: 3,
      trustLevel: 'owner',
    });
    assert.equal(restarted.resolveSessionPrincipal({ agent: { id: tier3Sid } }).tier, 1);
    assert.equal(
      (await restarted.vault.search({ query: 'secret' }, { agent: { id: tier3Sid } })).hits.length,
      0,
    );
  } finally {
    db.close();
  }
});

test('Hub persists restricted cap immediately on session create, clamps full subagent ancestry chain, and isolates recovery orphan before async policy apply', async () => {
  const db = openHubDb({ inMemory: true });
  try {
    const guard = createDoorGuard();
    let releaseResolve: () => void = () => {};
    let capObservedDuringResolve: number | undefined;
    let persistedCapsObservedDuringResolve = '';
    const agents = new Map<string, DshAgent>();
    let seq = 0;

    const ctx: SessionBridgeContext = {
      workspaceRegistry: {
        resolveByPath: async (p) => ({ id: `ws:${p}` }),
        create: async (p) => ({ id: `ws:${p}` }),
      },
      sessionController: {
        create: async () => {
          const sessionId = `sess-r8-${++seq}`;
          agents.set(sessionId, {
            id: sessionId,
            session: { id: sessionId },
            state: { running: false },
            followup: () => {},
            whenIdle: async () => {},
          });
          return { sessionId };
        },
        resolveAgent: async (sessionId) => {
          if (sessionId === 'sess-r8-1' && capObservedDuringResolve === undefined) {
            capObservedDuringResolve = service.resolveSessionPrincipal({ agent: { id: sessionId } }).tier;
            persistedCapsObservedDuringResolve = db.getMeta('restricted_session_caps', '{}') ?? '{}';
            await new Promise<void>((resolve) => {
              releaseResolve = resolve;
            });
          }
          const agent = agents.get(sessionId);
          return agent ? { agent } : { error: { code: 'session/not-found' } };
        },
      },
      permissionPresets: {
        set: () => true,
        permissionState: () => ({ sandbox: 'read-only', approval: 'never' }),
      },
      approval: {
        setPolicy: () => true,
        effectivePolicy: () => 'never',
      },
      logger: { warn: () => {}, info: () => {} },
    };

    const bridge = createSessionBridge(ctx, db, null);
    const service = createHubService(
      {
        agents: {
          get: (id) => {
            if (id === 'mid-capped') {
              return { id: 'mid-capped', session: { id: 'mid-capped', header: { parentSessionId: 'root-owner' } } };
            }
            return undefined;
          },
        },
      },
      { db, guard, sessionBridge: bridge },
    );
    service.registerResolver({
      id: 'gh-r8-res',
      sources: ['github'],
      resolve: async (event) => ({
        workspacePath: '/repo/r8',
        workstreamKey: event.threadKey,
        suggestedTitle: event.summary,
      }),
    });
    service.registerRule({
      id: 'rule-r8-triage',
      name: 'Triage R8',
      enabled: true,
      priority: 10,
      match: { source: 'github' },
      handler: { tier: 'triage', sessionPolicy: 'reuse-or-spawn' },
    });

    const pCreate = service.ingest(
      makeEvent({
        id: 'evt-r8-1',
        threadKey: 'github:org/repo#950',
        entityKey: 'github:org/repo#950',
        trustLevel: 'triage',
      }),
    );
    await new Promise((r) => setImmediate(r));
    assert.equal(capObservedDuringResolve, 1);
    assert.ok(persistedCapsObservedDuringResolve.includes('sess-r8-1'));
    releaseResolve();
    await pCreate;

    service.registerSessionPrincipal({
      sessionId: 'root-owner',
      role: 'owner_session',
      tier: 3,
      trustLevel: 'owner',
    });
    db.setMeta('restricted_session_caps', JSON.stringify({ 'mid-capped': { maxTier: 1, boundRepo: 'org/r8' } }));
    const restarted = createHubService(
      {
        agents: {
          get: (id) => {
            if (id === 'mid-capped') {
              return { id: 'mid-capped', session: { id: 'mid-capped', header: { parentSessionId: 'root-owner' } } };
            }
            return undefined;
          },
        },
      },
      { db, guard: createDoorGuard(), sessionBridge: bridge },
    );
    restarted.registerSessionPrincipal({
      sessionId: 'root-owner',
      role: 'owner_session',
      tier: 3,
      trustLevel: 'owner',
    });
    restarted.setSessionTurnOverride('mid-capped', 3, 60_000);
    const childPrincipal = restarted.resolveSessionPrincipal({
      agent: {
        id: 'child-leaf',
        session: {
          id: 'child-leaf',
          header: { parentSessionId: 'mid-capped', rootSessionId: 'root-owner', delegationDepth: 2 },
        },
      },
    });
    assert.equal(childPrincipal.tier, 1);
    assert.equal(childPrincipal.boundRepo, 'org/r8');

    const order: string[] = [];
    let removeReturnsFalse = false;
    let flushReturnsFalse = false;
    let allowPreset = true;
    const recAgent: DshAgent = {
      id: 'mid-capped',
      session: { id: 'mid-capped' },
      state: { running: false },
      inbox: {
        nextTurn: [{ id: 'msg-r8-1', role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        remove: (id) => {
          order.push(`remove:${id}`);
          if (removeReturnsFalse) return false;
          recAgent.inbox!.nextTurn = (recAgent.inbox!.nextTurn ?? []).filter((m) => m.id !== id);
          return true;
        },
      },
      followup: (msg) => {
        order.push(`followup:${(msg as { id?: string })?.id}`);
      },
      whenIdle: async () => {},
    };
    const recCtx: SessionBridgeContext = {
      sessionController: { resolveAgent: async () => ({ agent: recAgent }) },
      sessions: {
        flush: async () => {
          order.push('flush');
          return !flushReturnsFalse;
        },
      },
      permissionPresets: {
        set: async () => {
          order.push(`preset:inboxLen=${recAgent.inbox?.nextTurn?.length ?? -1}`);
          return allowPreset;
        },
        permissionState: () => ({ sandbox: allowPreset ? 'read-only' : 'workspace-write', approval: 'never' }),
      },
      approval: {
        setPolicy: async () => {
          order.push('approval');
          return allowPreset;
        },
        effectivePolicy: () => (allowPreset ? 'never' : 'ask'),
      },
      logger: { warn: () => {}, info: () => {} },
    };
    const recBridge = createSessionBridge(recCtx, db, null);
    const now = new Date().toISOString();
    db.db
      .prepare(
        `INSERT INTO workstreams (
           id, source, workstream_key, primary_entity_key, entity_keys_json,
           workspace_path, session_id, status, mode, trust_mode,
           delivery_count, max_wakeups, ttl_expires_at, config_revision, created_at, updated_at
         ) VALUES ('ws-r8-auto', 'github', 'github:org/r8#1', 'github:org/r8#1', '["github:org/r8#1"]',
                   '/repo/r8', 'mid-capped', 'active', 'repeat', 'autonomous', 0, 5, ?, 1, ?, ?)`,
      )
      .run(now, now, now);

    db.db
      .prepare(
        `INSERT INTO delivery_receipts
         (id, workstream_id, session_id, message_id, event_ids_json, trust_mode, state, delivered_at)
         VALUES ('rcpt-r8-1', 'ws-r8-auto', 'mid-capped', 'msg-r8-1', '["e1"]', 'autonomous', 'in_flight', ?)`,
      )
      .run(now);
    const recOk = await recBridge.recoverOutstandingDeliveries();
    assert.equal(recOk.recovered, 1);
    assert.deepEqual(order, [
      'remove:msg-r8-1',
      'flush',
      'preset:inboxLen=0',
      'approval',
      'followup:msg-r8-1',
      'flush',
    ]);
    db.db.prepare("UPDATE delivery_receipts SET state = 'delivered' WHERE id = 'rcpt-r8-1'").run();

    order.length = 0;
    removeReturnsFalse = true;
    recAgent.inbox!.nextTurn = [{ id: 'msg-r8-2', role: 'user', content: [{ type: 'text', text: 'hi2' }] }];
    db.db
      .prepare(
        `INSERT INTO delivery_receipts
         (id, workstream_id, session_id, message_id, event_ids_json, trust_mode, state, delivered_at)
         VALUES ('rcpt-r8-2', 'ws-r8-auto', 'mid-capped', 'msg-r8-2', '["e2"]', 'triage', 'in_flight', ?)`,
      )
      .run(now);
    const recRemoveFail = await recBridge.recoverOutstandingDeliveries();
    assert.equal(recRemoveFail.recovered, 0);
    assert.equal(recRemoveFail.markedUncertain, 1);
    assert.equal(order.some((x) => x.startsWith('followup:')), false);
    const removeFailRow = db.db
      .prepare('SELECT state, error FROM delivery_receipts WHERE id = ?')
      .get('rcpt-r8-2') as { state?: string; error?: string } | undefined;
    assert.equal(removeFailRow?.state, 'uncertain');
    assert.equal(removeFailRow?.error, 'orphan_isolation_remove_unconfirmed');

    order.length = 0;
    removeReturnsFalse = false;
    flushReturnsFalse = true;
    recAgent.inbox!.nextTurn = [{ id: 'msg-r8-3', role: 'user', content: [{ type: 'text', text: 'hi3' }] }];
    const recFlushBridge = createSessionBridge(recCtx, db, null);
    db.db
      .prepare(
        `INSERT INTO delivery_receipts
         (id, workstream_id, session_id, message_id, event_ids_json, trust_mode, state, delivered_at)
         VALUES ('rcpt-r8-3', 'ws-r8-auto', 'mid-capped-flush', 'msg-r8-3', '["e3"]', 'triage', 'in_flight', ?)`,
      )
      .run(now);
    const recFlushFail = await recFlushBridge.recoverOutstandingDeliveries();
    assert.equal(recFlushFail.recovered, 0);
    assert.equal(recFlushFail.markedUncertain, 1);
    assert.equal(order.some((x) => x.startsWith('followup:')), false);
    const flushFailRow = db.db
      .prepare('SELECT state, error FROM delivery_receipts WHERE id = ?')
      .get('rcpt-r8-3') as { state?: string; error?: string } | undefined;
    assert.equal(flushFailRow?.state, 'uncertain');
    assert.equal(flushFailRow?.error, 'orphan_isolation_flush_failed');
  } finally {
    db.close();
  }
});

test('Hub fails closed on broken, over-deep, or cyclic subagent ancestry and isolates missing/throwing remove or flush during recovery', async () => {
  const db = openHubDb({ inMemory: true });
  try {
    const deepAgents = new Map<string, { id: string; session: { id: string; header: { parentSessionId?: string } } }>();
    for (let i = 1; i <= 15; i += 1) {
      deepAgents.set(`deep-${i}`, {
        id: `deep-${i}`,
        session: {
          id: `deep-${i}`,
          header: { parentSessionId: i === 15 ? 'root-owner' : `deep-${i + 1}` },
        },
      });
    }
    deepAgents.set('cyc-a', { id: 'cyc-a', session: { id: 'cyc-a', header: { parentSessionId: 'cyc-b' } } });
    deepAgents.set('cyc-b', { id: 'cyc-b', session: { id: 'cyc-b', header: { parentSessionId: 'cyc-a' } } });

    const service = createHubService(
      { agents: { get: (id) => deepAgents.get(id) } },
      { db, guard: createDoorGuard() },
    );
    service.registerSessionPrincipal({
      sessionId: 'root-owner',
      role: 'owner_session',
      tier: 3,
      trustLevel: 'owner',
    });

    const brokenRes = service.resolveSessionPrincipal({
      agent: {
        id: 'leaf-broken',
        session: {
          id: 'leaf-broken',
          header: { parentSessionId: 'missing-mid', rootSessionId: 'root-owner', delegationDepth: 2 },
        },
      },
    });
    assert.equal(brokenRes.tier, 0);
    assert.deepEqual(brokenRes.allowedCircles, []);
    assert.equal(brokenRes.trustLevel, 'untrusted');

    const overDeepRes = service.resolveSessionPrincipal({
      agent: {
        id: 'leaf-overdeep',
        session: {
          id: 'leaf-overdeep',
          header: { parentSessionId: 'deep-1', rootSessionId: 'root-owner', delegationDepth: 16 },
        },
      },
    });
    assert.equal(overDeepRes.tier, 0);
    assert.deepEqual(overDeepRes.allowedCircles, []);

    const cyclicRes = service.resolveSessionPrincipal({
      agent: {
        id: 'leaf-cyclic',
        session: {
          id: 'leaf-cyclic',
          header: { parentSessionId: 'cyc-a', rootSessionId: 'root-owner', delegationDepth: 2 },
        },
      },
    });
    assert.equal(cyclicRes.tier, 0);
    assert.deepEqual(cyclicRes.allowedCircles, []);

    const delivered: string[] = [];
    const now = new Date().toISOString();
    db.db
      .prepare(
        `INSERT INTO workstreams (
           id, source, workstream_key, primary_entity_key, entity_keys_json,
           workspace_path, session_id, status, mode, trust_mode,
           delivery_count, max_wakeups, ttl_expires_at, config_revision, created_at, updated_at
         ) VALUES ('ws-r9', 'github', 'github:org/r9#1', 'github:org/r9#1', '["github:org/r9#1"]',
                   '/repo/r9', 'sess-r9', 'active', 'repeat', 'triage', 0, 5, ?, 1, ?, ?)`,
      )
      .run(now, now, now);

    const makeRecAgent = (msgId: string, opts: { throwRemove?: boolean } = {}): DshAgent => {
      const a: DshAgent = {
        id: 'sess-r9',
        session: { id: 'sess-r9' },
        state: { running: false },
        inbox: {
          nextTurn: [{ id: msgId, role: 'user', content: [{ type: 'text', text: msgId }] }],
          remove: (id) => {
            if (opts.throwRemove) throw new Error('remove_boom');
            a.inbox!.nextTurn = (a.inbox!.nextTurn ?? []).filter((m) => m.id !== id);
            return true;
          },
        },
        followup: (msg) => {
          delivered.push(String((msg as { id?: string })?.id ?? ''));
        },
        whenIdle: async () => {},
      };
      return a;
    };

    const agentNoFlush = makeRecAgent('msg-r9-noflush');
    const noFlushBridge = createSessionBridge(
      {
        sessionController: { resolveAgent: async () => ({ agent: agentNoFlush }) },
        permissionPresets: { set: () => true, permissionState: () => ({ sandbox: 'read-only', approval: 'never' }) },
        approval: { setPolicy: () => true, effectivePolicy: () => 'never' },
      },
      db,
      null,
    );
    db.db
      .prepare(
        `INSERT INTO delivery_receipts
         (id, workstream_id, session_id, message_id, event_ids_json, trust_mode, state, delivered_at)
         VALUES ('rcpt-r9-1', 'ws-r9', 'sess-r9', 'msg-r9-noflush', '["e1"]', 'triage', 'in_flight', ?)`,
      )
      .run(now);
    const noFlushRes = await noFlushBridge.recoverOutstandingDeliveries();
    assert.equal(noFlushRes.recovered, 0);
    assert.equal(noFlushRes.markedUncertain, 1);
    assert.equal(delivered.length, 0);

    const makeMultiAgent = (sessionId: string, msgId: string): DshAgent => {
      const a: DshAgent = {
        id: sessionId,
        session: { id: sessionId },
        state: { running: false },
        inbox: {
          nextTurn: [{ id: msgId, role: 'user', content: [{ type: 'text', text: msgId }] }],
          remove: (id) => {
            if (id === 'msg-r9-throw-rm') throw new Error('remove_sync_throw');
            a.inbox!.nextTurn = (a.inbox!.nextTurn ?? []).filter((m) => m.id !== id);
            return true;
          },
        },
        followup: (msg) => {
          delivered.push(String((msg as { id?: string })?.id ?? ''));
        },
        whenIdle: async () => {},
      };
      return a;
    };
    const multiAgents = new Map<string, DshAgent>([
      ['sess-r9-a', makeMultiAgent('sess-r9-a', 'msg-r9-throw-rm')],
      ['sess-r9-b', makeMultiAgent('sess-r9-b', 'msg-r9-reject-fl')],
      ['sess-r9-c', makeMultiAgent('sess-r9-c', 'msg-r9-good')],
    ]);
    const multiBridge = createSessionBridge(
      {
        sessionController: {
          resolveAgent: async (id) => {
            const agent = multiAgents.get(id);
            return agent ? { agent } : { error: { code: 'session/not-found' } };
          },
        },
        sessions: {
          flush: async (session) => {
            if (session === multiAgents.get('sess-r9-b')?.session) throw new Error('flush_reject_boom');
            return true;
          },
        },
        permissionPresets: { set: () => true, permissionState: () => ({ sandbox: 'read-only', approval: 'never' }) },
        approval: { setPolicy: () => true, effectivePolicy: () => 'never' },
      },
      db,
      null,
    );
    db.db
      .prepare(
        `INSERT INTO delivery_receipts
         (id, workstream_id, session_id, message_id, event_ids_json, trust_mode, state, delivered_at)
         VALUES
           ('rcpt-r9-2', 'ws-r9', 'sess-r9-a', 'msg-r9-throw-rm', '["e2"]', 'triage', 'in_flight', ?),
           ('rcpt-r9-3', 'ws-r9', 'sess-r9-b', 'msg-r9-reject-fl', '["e3"]', 'triage', 'in_flight', ?),
           ('rcpt-r9-4', 'ws-r9', 'sess-r9-c', 'msg-r9-good', '["e4"]', 'triage', 'in_flight', ?)`,
      )
      .run(now, now, now);
    const multiRes = await multiBridge.recoverOutstandingDeliveries();
    assert.equal(multiRes.recovered, 1);
    assert.equal(multiRes.markedUncertain, 2);
    assert.deepEqual(delivered, ['msg-r9-good']);

    const exact13Agents = new Map<string, { id: string; session: { id: string; header: { parentSessionId?: string } } }>();
    for (let i = 1; i <= 12; i += 1) {
      exact13Agents.set(`hop-${i}`, {
        id: `hop-${i}`,
        session: {
          id: `hop-${i}`,
          header: { parentSessionId: i === 12 ? 'root-owner' : `hop-${i + 1}` },
        },
      });
    }
    const svc13 = createHubService(
      { agents: { get: (id) => exact13Agents.get(id) } },
      { db, guard: createDoorGuard() },
    );
    svc13.registerSessionPrincipal({
      sessionId: 'root-owner',
      role: 'owner_session',
      tier: 3,
      trustLevel: 'owner',
    });
    const hop13Res = svc13.resolveSessionPrincipal({
      agent: {
        id: 'leaf-13',
        session: {
          id: 'leaf-13',
          header: { parentSessionId: 'hop-1', rootSessionId: 'root-owner', delegationDepth: 13 },
        },
      },
    });
    assert.equal(hop13Res.tier, 0);

    const depth2RootOnly = svc13.resolveSessionPrincipal({
      agent: {
        id: 'leaf-root-only',
        session: {
          id: 'leaf-root-only',
          header: { rootSessionId: 'root-owner', delegationDepth: 2 },
        },
      },
    });
    assert.equal(depth2RootOnly.tier, 0);

    let unhandledAsyncRm = 0;
    const onUnhandledRm = (): void => {
      unhandledAsyncRm += 1;
    };
    process.on('unhandledRejection', onUnhandledRm);
    try {
      const asyncRmDelivered: string[] = [];
      const makeR10Agent = (sessionId: string, msgId: string): DshAgent => {
        const a: DshAgent = {
          id: sessionId,
          session: { id: sessionId },
          state: { running: false },
          inbox: {
            nextTurn: [{ id: msgId, role: 'user', content: [{ type: 'text', text: msgId }] }],
            remove: async (id) => {
              if (id === 'msg-r10-async-rm') {
                throw new Error('async_remove_rejected');
              }
              a.inbox!.nextTurn = (a.inbox!.nextTurn ?? []).filter((m) => m.id !== id);
              return true;
            },
          },
          followup: (msg) => {
            asyncRmDelivered.push(String((msg as { id?: string })?.id ?? ''));
          },
          whenIdle: async () => {},
        };
        return a;
      };
      const r10Agents = new Map<string, DshAgent>([
        ['sess-r10-a', makeR10Agent('sess-r10-a', 'msg-r10-async-rm')],
        ['sess-r10-b', makeR10Agent('sess-r10-b', 'msg-r10-post-flush-false')],
      ]);
      let flushCallsR10 = 0;
      const r10Bridge = createSessionBridge(
        {
          sessionController: {
            resolveAgent: async (id) => {
              const agent = r10Agents.get(id);
              return agent ? { agent } : { error: { code: 'session/not-found' } };
            },
          },
          sessions: {
            flush: async () => {
              flushCallsR10 += 1;
              return flushCallsR10 === 1;
            },
          },
          permissionPresets: { set: () => true, permissionState: () => ({ sandbox: 'read-only', approval: 'never' }) },
          approval: { setPolicy: () => true, effectivePolicy: () => 'never' },
        },
        db,
        null,
      );
      db.db.prepare("UPDATE delivery_receipts SET state = 'delivered' WHERE state IN ('queued', 'in_flight')").run();
      db.db
        .prepare(
          `INSERT INTO delivery_receipts
           (id, workstream_id, session_id, message_id, event_ids_json, trust_mode, state, delivered_at)
           VALUES
             ('rcpt-r10-1', 'ws-r9', 'sess-r10-a', 'msg-r10-async-rm', '["e10"]', 'triage', 'in_flight', ?),
             ('rcpt-r10-2', 'ws-r9', 'sess-r10-b', 'msg-r10-post-flush-false', '["e11"]', 'triage', 'in_flight', ?)`,
        )
        .run(now, now);
      const r10Res = await r10Bridge.recoverOutstandingDeliveries();
      assert.equal(r10Res.recovered, 0);
      assert.equal(r10Res.markedUncertain, 2);
      assert.deepEqual(asyncRmDelivered, ['msg-r10-post-flush-false']);
      const row10Post = db.db
        .prepare('SELECT state, error FROM delivery_receipts WHERE id = ?')
        .get('rcpt-r10-2') as { state?: string; error?: string } | undefined;
      assert.equal(row10Post?.state, 'uncertain');
      assert.equal(row10Post?.error, 'orphan_isolation_post_flush_failed');

      const floatDepthRes = svc13.resolveSessionPrincipal({
        agent: {
          id: 'leaf-float',
          session: {
            id: 'leaf-float',
            header: { parentSessionId: 'root-owner', delegationDepth: 1.5 },
          },
        },
      });
      assert.equal(floatDepthRes.tier, 0);
      assert.deepEqual(floatDepthRes.allowedCircles, []);
      assert.equal(floatDepthRes.trustLevel, 'untrusted');

      const negDepthRes = svc13.resolveSessionPrincipal({
        agent: {
          id: 'leaf-neg',
          session: { id: 'leaf-neg', header: { delegationDepth: -1 } },
        },
      });
      assert.equal(negDepthRes.tier, 0);

      db.db
        .prepare(
          `INSERT INTO workstreams (
             id, source, workstream_key, primary_entity_key, entity_keys_json,
             workspace_path, session_id, status, mode, trust_mode,
             delivery_count, max_wakeups, ttl_expires_at, config_revision, created_at, updated_at
           ) VALUES ('ws-r11-auto', 'github', 'github:org/r11#1', 'github:org/r11#1', '["github:org/r11#1"]',
                     '/repo/r11', 'sess-r11-auto', 'active', 'repeat', 'autonomous', 0, 5, ?, 1, ?, ?)`,
        )
        .run(now, now, now);
      const autoDelivered: string[] = [];
      const makeR11Agent = (sessionId: string, msgId: string): DshAgent => {
        const a: DshAgent = {
          id: sessionId,
          session: { id: sessionId },
          state: { running: false },
          inbox: {
            nextTurn: [{ id: msgId, role: 'user', content: [{ type: 'text', text: msgId }] }],
            remove: async (id) => {
              if (id === 'msg-r11-rm-rej') throw new Error('auto_remove_rejected');
              a.inbox!.nextTurn = (a.inbox!.nextTurn ?? []).filter((m) => m.id !== id);
              return true;
            },
          },
          followup: (msg) => {
            autoDelivered.push(String((msg as { id?: string })?.id ?? ''));
          },
          whenIdle: async () => {},
        };
        return a;
      };
      const r11Agents = new Map<string, DshAgent>([
        ['sess-r11-a', makeR11Agent('sess-r11-a', 'msg-r11-rm-rej')],
        ['sess-r11-b', makeR11Agent('sess-r11-b', 'msg-r11-fl-false')],
        ['sess-r11-c', makeR11Agent('sess-r11-c', 'msg-r11-fl-throw')],
        ['sess-r11-d', makeR11Agent('sess-r11-d', 'msg-r11-ok')],
      ]);
      const r11FlushBySession = new Map<string, number>();
      const autoRecBridge = createSessionBridge(
        {
          sessionController: {
            resolveAgent: async (id) => {
              const agent = r11Agents.get(id);
              return agent ? { agent } : { error: { code: 'session/not-found' } };
            },
          },
          sessions: {
            flush: async (session) => {
              const sid = (session as { id?: string })?.id ?? '';
              const n = (r11FlushBySession.get(sid) ?? 0) + 1;
              r11FlushBySession.set(sid, n);
              if (sid === 'sess-r11-b' && n === 2) return false;
              if (sid === 'sess-r11-c' && n === 2) throw new Error('auto_flush_throw');
              return true;
            },
          },
        },
        db,
        null,
      );
      db.db
        .prepare(
          `INSERT INTO delivery_receipts
           (id, workstream_id, session_id, message_id, event_ids_json, trust_mode, state, delivered_at)
           VALUES
             ('rcpt-r11-1', 'ws-r11-auto', 'sess-r11-a', 'msg-r11-rm-rej', '["a1"]', 'autonomous', 'in_flight', ?),
             ('rcpt-r11-2', 'ws-r11-auto', 'sess-r11-b', 'msg-r11-fl-false', '["a2"]', 'autonomous', 'in_flight', ?),
             ('rcpt-r11-3', 'ws-r11-auto', 'sess-r11-c', 'msg-r11-fl-throw', '["a3"]', 'autonomous', 'in_flight', ?),
             ('rcpt-r11-4', 'ws-r11-auto', 'sess-r11-d', 'msg-r11-ok', '["a4"]', 'autonomous', 'in_flight', ?)`,
        )
        .run(now, now, now, now);
      const r11Res = await autoRecBridge.recoverOutstandingDeliveries();
      assert.equal(r11Res.recovered, 1);
      assert.equal(r11Res.markedUncertain, 3);
      assert.equal(autoDelivered.includes('msg-r11-rm-rej'), false);
      assert.equal(autoDelivered.includes('msg-r11-ok'), true);

      const autoMissingDelivered: string[] = [];
      const autoNoRemoveAgent: DshAgent = {
        id: 'sess-r12-a',
        session: { id: 'sess-r12-a' },
        state: { running: false },
        inbox: {
          nextTurn: [{ id: 'msg-r12-no-rm', role: 'user', content: [{ type: 'text', text: 'no-rm' }] }],
        },
        followup: (msg) => {
          autoMissingDelivered.push(String((msg as { id?: string })?.id ?? ''));
        },
        whenIdle: async () => {},
      };
      const autoNoRemoveBridge = createSessionBridge(
        {
          sessionController: { resolveAgent: async () => ({ agent: autoNoRemoveAgent }) },
          sessions: { flush: async () => true },
        },
        db,
        null,
      );
      db.db.prepare("UPDATE delivery_receipts SET state = 'delivered' WHERE state IN ('queued', 'in_flight')").run();
      db.db
        .prepare(
          `INSERT INTO delivery_receipts
           (id, workstream_id, session_id, message_id, event_ids_json, trust_mode, state, delivered_at)
           VALUES ('rcpt-r12-1', 'ws-r11-auto', 'sess-r12-a', 'msg-r12-no-rm', '["a5"]', 'autonomous', 'in_flight', ?)`,
        )
        .run(now);
      const noRemoveAutoRes = await autoNoRemoveBridge.recoverOutstandingDeliveries();
      assert.equal(noRemoveAutoRes.recovered, 0);
      assert.equal(noRemoveAutoRes.markedUncertain, 1);
      assert.equal(autoMissingDelivered.length, 0);
      const noRemoveRow = db.db
        .prepare('SELECT state, error FROM delivery_receipts WHERE id = ?')
        .get('rcpt-r12-1') as { state?: string; error?: string } | undefined;
      assert.equal(noRemoveRow?.state, 'uncertain');
      assert.equal(noRemoveRow?.error, 'orphan_isolation_unavailable');

      const autoNoFlushAgent: DshAgent = {
        id: 'sess-r12-b',
        session: { id: 'sess-r12-b' },
        state: { running: false },
        inbox: {
          nextTurn: [{ id: 'msg-r12-no-fl', role: 'user', content: [{ type: 'text', text: 'no-fl' }] }],
          remove: () => true,
        },
        followup: (msg) => {
          autoMissingDelivered.push(String((msg as { id?: string })?.id ?? ''));
        },
        whenIdle: async () => {},
      };
      const autoNoFlushBridge = createSessionBridge(
        {
          sessionController: { resolveAgent: async () => ({ agent: autoNoFlushAgent }) },
        },
        db,
        null,
      );
      db.db
        .prepare(
          `INSERT INTO delivery_receipts
           (id, workstream_id, session_id, message_id, event_ids_json, trust_mode, state, delivered_at)
           VALUES ('rcpt-r12-2', 'ws-r11-auto', 'sess-r12-b', 'msg-r12-no-fl', '["a6"]', 'autonomous', 'in_flight', ?)`,
        )
        .run(now);
      const noFlushAutoRes = await autoNoFlushBridge.recoverOutstandingDeliveries();
      assert.equal(noFlushAutoRes.recovered, 0);
      assert.equal(noFlushAutoRes.markedUncertain, 1);
      assert.equal(autoMissingDelivered.length, 0);
      const noFlushAutoRow = db.db
        .prepare('SELECT state, error FROM delivery_receipts WHERE id = ?')
        .get('rcpt-r12-2') as { state?: string; error?: string } | undefined;
      assert.equal(noFlushAutoRow?.state, 'uncertain');
      assert.equal(noFlushAutoRow?.error, 'orphan_isolation_unavailable');

      await new Promise((r) => setTimeout(r, 15));
      assert.equal(unhandledAsyncRm, 0);
    } finally {
      process.off('unhandledRejection', onUnhandledRm);
    }
  } finally {
    db.close();
  }
});

test('SessionBridge quarantines a session on orphan isolation failure (persisted across restarts) without blocking other sessions', async () => {
  const db = openHubDb({ inMemory: true });
  try {
    const now = new Date().toISOString();
    const delivered: Array<{ sessionId: string; id?: string }> = [];
    const sess1Agent: DshAgent = {
      id: 'sess-q-1',
      session: { id: 'sess-q-1' },
      state: { running: false },
      inbox: {
        nextTurn: [
          { id: 'msg-q-A', role: 'user', content: [{ type: 'text', text: 'A' }] },
          { id: 'msg-q-B', role: 'user', content: [{ type: 'text', text: 'B' }] },
        ],
        remove: (id) => {
          if (id === 'msg-q-A') return false;
          sess1Agent.inbox!.nextTurn = (sess1Agent.inbox!.nextTurn ?? []).filter((m) => m.id !== id);
          return true;
        },
      },
      followup: (msg) => {
        delivered.push({ sessionId: 'sess-q-1', id: (msg as { id?: string })?.id });
      },
      whenIdle: async () => {},
    };
    const sess2Agent: DshAgent = {
      id: 'sess-q-2',
      session: { id: 'sess-q-2' },
      state: { running: false },
      inbox: {
        nextTurn: [{ id: 'msg-q-C', role: 'user', content: [{ type: 'text', text: 'C' }] }],
        remove: (id) => {
          sess2Agent.inbox!.nextTurn = (sess2Agent.inbox!.nextTurn ?? []).filter((m) => m.id !== id);
          return true;
        },
      },
      followup: (msg) => {
        delivered.push({ sessionId: 'sess-q-2', id: (msg as { id?: string })?.id });
      },
      whenIdle: async () => {},
    };
    const qCtx: SessionBridgeContext = {
      sessionController: {
        resolveAgent: async (sid) =>
          sid === 'sess-q-1'
            ? { agent: sess1Agent }
            : sid === 'sess-q-2'
              ? { agent: sess2Agent }
              : { error: { code: 'session/not-found' } },
      },
      sessions: { flush: async () => true },
      permissionPresets: { set: () => true, permissionState: () => ({ sandbox: 'read-only', approval: 'never' }) },
      approval: { setPolicy: () => true, effectivePolicy: () => 'never' },
      logger: { warn: () => {}, info: () => {} },
    };

    db.db
      .prepare(
        `INSERT INTO workstreams (
           id, source, workstream_key, primary_entity_key, entity_keys_json,
           workspace_path, session_id, status, mode, trust_mode,
           delivery_count, max_wakeups, ttl_expires_at, config_revision, created_at, updated_at
         ) VALUES
           ('ws-q-1', 'github', 'github:org/q#1', 'github:org/q#1', '["github:org/q#1"]', '/repo/q', 'sess-q-1', 'active', 'repeat', 'triage', 0, 5, ?, 1, ?, ?),
           ('ws-q-2', 'github', 'github:org/q#2', 'github:org/q#2', '["github:org/q#2"]', '/repo/q', 'sess-q-2', 'active', 'repeat', 'triage', 0, 5, ?, 1, ?, ?)`,
      )
      .run(now, now, now, now, now, now);
    db.db
      .prepare(
        `INSERT INTO delivery_receipts
         (id, workstream_id, session_id, message_id, event_ids_json, trust_mode, state, delivered_at)
         VALUES
           ('rcpt-q-A', 'ws-q-1', 'sess-q-1', 'msg-q-A', '["qA"]', 'triage', 'in_flight', ?),
           ('rcpt-q-B', 'ws-q-1', 'sess-q-1', 'msg-q-B', '["qB"]', 'triage', 'in_flight', ?),
           ('rcpt-q-C', 'ws-q-2', 'sess-q-2', 'msg-q-C', '["qC"]', 'triage', 'in_flight', ?)`,
      )
      .run(now, now, now);

    const qBridge = createSessionBridge(qCtx, db, null);
    const res = await qBridge.recoverOutstandingDeliveries();
    assert.equal(res.recovered, 1);
    assert.equal(res.markedUncertain, 2);
    assert.deepEqual(delivered, [{ sessionId: 'sess-q-2', id: 'msg-q-C' }]);

    const rowA = db.db
      .prepare('SELECT state, error FROM delivery_receipts WHERE id = ?')
      .get('rcpt-q-A') as { state?: string; error?: string } | undefined;
    const rowB = db.db
      .prepare('SELECT state, error FROM delivery_receipts WHERE id = ?')
      .get('rcpt-q-B') as { state?: string; error?: string } | undefined;
    assert.equal(rowA?.state, 'uncertain');
    assert.equal(rowA?.error, 'orphan_isolation_remove_unconfirmed');
    assert.equal(rowB?.state, 'uncertain');
    assert.equal(rowB?.error, 'orphan_isolation_session_quarantined');

    const laterDeliverySameBridge = await qBridge.deliverToSession('sess-q-1', {
      text: 'new wakeup on quarantined session',
      requireReadOnly: true,
    });
    assert.equal(laterDeliverySameBridge.ok, false);
    assert.equal(laterDeliverySameBridge.reason, 'session_quarantined_orphan_isolation');
    assert.equal(delivered.length, 1);

    const restartedBridge = createSessionBridge(qCtx, db, null);
    const laterDeliveryRestarted = await restartedBridge.deliverToSession('sess-q-1', {
      text: 'wakeup after restart on quarantined session',
      requireReadOnly: true,
    });
    assert.equal(laterDeliveryRestarted.ok, false);
    assert.equal(laterDeliveryRestarted.reason, 'session_quarantined_orphan_isolation');
    assert.equal(delivered.length, 1);

    const otherSessionOk = await restartedBridge.deliverToSession('sess-q-2', {
      text: 'wakeup on healthy session',
      requireReadOnly: true,
    });
    assert.equal(otherSessionOk.ok, true);
    assert.equal(delivered.length, 2);
    assert.equal(delivered[1]?.sessionId, 'sess-q-2');

    const fifoConsumed: Array<{ sessionId: string; id: string }> = [];
    const makeFifoAgent = (
      sid: string,
      initial: Array<{ id: string }>,
      removeFn: (id: string, queue: Array<{ id: string }>) => Promise<boolean> | boolean,
    ): DshAgent => {
      const queue = initial.map((m) => ({ ...m, role: 'user', content: [{ type: 'text', text: m.id }] }));
      return {
        id: sid,
        session: { id: sid },
        state: { running: false },
        inbox: {
          nextTurn: queue,
          remove: (id) => removeFn(id, queue),
        },
        followup: (msg) => {
          queue.push(msg as { id: string; role: string; content: Array<{ type: string; text: string }> });
          while (queue.length > 0) {
            const head = queue.shift()!;
            fifoConsumed.push({ sessionId: sid, id: head.id });
          }
        },
        whenIdle: async () => {},
      };
    };

    let releaseConcurrentRemove: () => void = () => {};
    const fifoSessConc = makeFifoAgent(
      'sess-fifo-conc',
      [{ id: 'fifo-conc-A' }],
      async () => {
        await new Promise<void>((resolve) => {
          releaseConcurrentRemove = resolve;
        });
        return false;
      },
    );
    const fifoSessBatch = makeFifoAgent(
      'sess-fifo-batch',
      [{ id: 'fifo-batch-A' }, { id: 'fifo-batch-B' }],
      (id, queue) => {
        if (id === 'fifo-batch-B') return false;
        const idx = queue.findIndex((m) => m.id === id);
        if (idx >= 0) queue.splice(idx, 1);
        return true;
      },
    );
    const fifoSessOther = makeFifoAgent(
      'sess-fifo-other',
      [{ id: 'fifo-other-C' }],
      (id, queue) => {
        const idx = queue.findIndex((m) => m.id === id);
        if (idx >= 0) queue.splice(idx, 1);
        return true;
      },
    );
    const fifoAgents = new Map<string, DshAgent>([
      ['sess-fifo-conc', fifoSessConc],
      ['sess-fifo-batch', fifoSessBatch],
      ['sess-fifo-other', fifoSessOther],
    ]);
    const fifoCtx: SessionBridgeContext = {
      sessionController: {
        resolveAgent: async (sid) => {
          const a = fifoAgents.get(sid);
          return a ? { agent: a } : { error: { code: 'session/not-found' } };
        },
      },
      sessions: { flush: async () => true },
      permissionPresets: { set: () => true, permissionState: () => ({ sandbox: 'read-only', approval: 'never' }) },
      approval: { setPolicy: () => true, effectivePolicy: () => 'never' },
      logger: { warn: () => {}, info: () => {} },
    };
    const fifoBridge = createSessionBridge(fifoCtx, db, null);
    db.db.prepare("UPDATE delivery_receipts SET state = 'delivered' WHERE state IN ('queued', 'in_flight')").run();
    db.db
      .prepare(
        `INSERT INTO delivery_receipts
         (id, workstream_id, session_id, message_id, event_ids_json, trust_mode, state, delivered_at)
         VALUES
           ('rcpt-fifo-conc-A', 'ws-q-1', 'sess-fifo-conc', 'fifo-conc-A', '["f1"]', 'triage', 'in_flight', ?),
           ('rcpt-fifo-batch-A', 'ws-q-1', 'sess-fifo-batch', 'fifo-batch-A', '["f2"]', 'triage', 'in_flight', ?),
           ('rcpt-fifo-batch-B', 'ws-q-1', 'sess-fifo-batch', 'fifo-batch-B', '["f3"]', 'triage', 'in_flight', ?),
           ('rcpt-fifo-other-C', 'ws-q-2', 'sess-fifo-other', 'fifo-other-C', '["f4"]', 'triage', 'in_flight', ?)`,
      )
      .run(now, now, now, now);

    const pRecover = fifoBridge.recoverOutstandingDeliveries();
    await new Promise((r) => setImmediate(r));
    const pConcurrentDeliver = fifoBridge.deliverToSession('sess-fifo-conc', {
      text: 'concurrent delivery during failed isolation',
      requireReadOnly: true,
    });
    await new Promise((r) => setImmediate(r));
    releaseConcurrentRemove();
    const [fifoRecRes, fifoDelRes] = await Promise.all([pRecover, pConcurrentDeliver]);

    assert.equal(fifoDelRes.ok, false);
    assert.equal(fifoDelRes.reason, 'session_quarantined_orphan_isolation');
    assert.equal(fifoRecRes.recovered, 1);
    assert.equal(fifoRecRes.markedUncertain, 3);
    assert.deepEqual(fifoConsumed, [{ sessionId: 'sess-fifo-other', id: 'fifo-other-C' }]);

    const multiOrder: string[] = [];
    let releaseA: () => void = () => {};
    let releaseB: () => void = () => {};
    const makeTrackedAgent = (
      sid: string,
      initial: Array<{ id: string }>,
      opts: {
        busy?: boolean;
        setRunningOnFollowup?: boolean;
        onRemove?: (id: string, queue: Array<{ id: string }>) => Promise<boolean> | boolean;
      } = {},
    ): DshAgent => {
      const queue = initial.map((m) => ({ ...m, role: 'user', content: [{ type: 'text', text: m.id }] }));
      const state = { running: Boolean(opts.busy) };
      return {
        id: sid,
        session: { id: sid },
        state,
        inbox: {
          nextTurn: queue,
          remove: (id) => {
            if (opts.onRemove) return opts.onRemove(id, queue);
            const idx = queue.findIndex((m) => m.id === id);
            if (idx >= 0) queue.splice(idx, 1);
            return true;
          },
        },
        followup: (msg) => {
          const id = String((msg as { id?: string })?.id ?? '');
          multiOrder.push(`followup:${sid}:${id}`);
          if (opts.setRunningOnFollowup) state.running = true;
        },
        whenIdle: async () => {},
      };
    };

    const sessMultiA = makeTrackedAgent('sess-m-A', [{ id: 'mA-1' }], {
      onRemove: async (id, queue) => {
        multiOrder.push('remove:A:start');
        await new Promise<void>((resolve) => {
          releaseA = resolve;
        });
        const idx = queue.findIndex((m) => m.id === id);
        if (idx >= 0) queue.splice(idx, 1);
        return true;
      },
    });
    const sessMultiB = makeTrackedAgent('sess-m-B', [{ id: 'mB-1' }], {
      onRemove: async () => {
        multiOrder.push('remove:B:start');
        await new Promise<void>((resolve) => {
          releaseB = resolve;
        });
        return false;
      },
    });
    const sessBusy = makeTrackedAgent('sess-m-busy', [{ id: 'mBusy-1' }], { busy: true });
    const sessRunningBatch = makeTrackedAgent(
      'sess-m-run',
      [{ id: 'mRun-1' }, { id: 'mRun-2' }],
      { setRunningOnFollowup: true },
    );
    const sessStopBatch = makeTrackedAgent('sess-m-stop', [{ id: 'mStop-1' }, { id: 'mStop-2' }]);
    const mAgents = new Map<string, DshAgent>([
      ['sess-m-A', sessMultiA],
      ['sess-m-B', sessMultiB],
      ['sess-m-busy', sessBusy],
      ['sess-m-run', sessRunningBatch],
      ['sess-m-stop', sessStopBatch],
    ]);
    let stopBatchFlushCount = 0;
    const mCtx: SessionBridgeContext = {
      sessionController: {
        resolveAgent: async (sid) => {
          if (sid === 'sess-m-held') return { error: { code: 'session/writer-held' } };
          const a = mAgents.get(sid);
          return a ? { agent: a } : { error: { code: 'session/not-found' } };
        },
      },
      sessions: {
        flush: async (session) => {
          const sid = (session as { id?: string })?.id ?? '';
          if (sid === 'sess-m-stop') {
            stopBatchFlushCount += 1;
            return stopBatchFlushCount === 1;
          }
          return true;
        },
      },
      permissionPresets: { set: () => true, permissionState: () => ({ sandbox: 'read-only', approval: 'never' }) },
      approval: { setPolicy: () => true, effectivePolicy: () => 'never' },
      logger: { warn: () => {}, info: () => {} },
    };
    const mBridge = createSessionBridge(mCtx, db, null);
    db.db.prepare("UPDATE delivery_receipts SET state = 'delivered' WHERE state IN ('queued', 'in_flight')").run();
    db.db
      .prepare(
        `INSERT INTO delivery_receipts
         (id, workstream_id, session_id, message_id, event_ids_json, trust_mode, state, delivered_at)
         VALUES
           ('rcpt-m-A', 'ws-q-1', 'sess-m-A', 'mA-1', '["mA"]', 'triage', 'in_flight', ?),
           ('rcpt-m-B', 'ws-q-1', 'sess-m-B', 'mB-1', '["mB"]', 'triage', 'in_flight', ?),
           ('rcpt-m-held', 'ws-q-1', 'sess-m-held', 'mHeld-1', '["mH"]', 'triage', 'in_flight', ?),
           ('rcpt-m-busy', 'ws-q-1', 'sess-m-busy', 'mBusy-1', '["mBu"]', 'triage', 'in_flight', ?),
           ('rcpt-m-run-1', 'ws-q-1', 'sess-m-run', 'mRun-1', '["mR1"]', 'triage', 'in_flight', ?),
           ('rcpt-m-run-2', 'ws-q-1', 'sess-m-run', 'mRun-2', '["mR2"]', 'triage', 'in_flight', ?),
           ('rcpt-m-stop-1', 'ws-q-1', 'sess-m-stop', 'mStop-1', '["mS1"]', 'triage', 'in_flight', ?),
           ('rcpt-m-stop-2', 'ws-q-1', 'sess-m-stop', 'mStop-2', '["mS2"]', 'triage', 'in_flight', ?)`,
      )
      .run(now, now, now, now, now, now, now, now);

    const pMultiRecover = mBridge.recoverOutstandingDeliveries();
    const pDeliverB = mBridge.deliverToSession('sess-m-B', {
      text: 'concurrent delivery to B while A is isolating',
      requireReadOnly: true,
    });
    await new Promise((r) => setImmediate(r));
    releaseB();
    releaseA();
    const [mRecRes, delBRes] = await Promise.all([pMultiRecover, pDeliverB]);

    assert.equal(delBRes.ok, false);
    assert.equal(delBRes.reason, 'session_quarantined_orphan_isolation');
    assert.equal(mRecRes.recovered, 3);
    assert.equal(mRecRes.markedUncertain, 5);
    assert.equal(multiOrder.includes('followup:sess-m-run:mRun-1'), true);
    assert.equal(multiOrder.includes('followup:sess-m-run:mRun-2'), true);
    assert.equal(multiOrder.includes('followup:sess-m-stop:mStop-1'), true);
    assert.equal(multiOrder.includes('followup:sess-m-stop:mStop-2'), false);

    const delHeld = await mBridge.deliverToSession('sess-m-held', { text: 'held', requireReadOnly: true });
    assert.equal(delHeld.ok, false);
    assert.equal(delHeld.reason, 'session_quarantined_orphan_isolation');

    const delBusy = await mBridge.deliverToSession('sess-m-busy', { text: 'busy', requireReadOnly: true });
    assert.equal(delBusy.ok, false);
    assert.equal(delBusy.reason, 'session_quarantined_orphan_isolation');

    const delStopped = await mBridge.deliverToSession('sess-m-stop', { text: 'stopped', requireReadOnly: true });
    assert.equal(delStopped.ok, false);
    assert.equal(delStopped.reason, 'session_quarantined_orphan_isolation');
  } finally {
    db.close();
  }
});

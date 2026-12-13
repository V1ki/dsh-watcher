import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { AgentBridge } from '../src/agent.js';
import { buildStaticAgentSystemPrompt, LEGACY_BUILTIN_INSTRUCTIONS_PREFIX } from '../src/ai.js';
import { Automation } from '../src/automation.js';
import { Store } from '../src/core.js';
import {
  decideAmbientTurn,
  needsAmbientDecision,
  parseSilenceGateDecision,
  SILENCE_GATE_SYSTEM_PROMPT,
} from '../src/silence-gate.js';

function createHarness(
  t: TestContext,
  options?: {
    gateResponder?: (system: string, user: string) => string;
    directGroupDecision?: boolean;
    ownerId?: string;
    isRouterManagedAdmin?: () => boolean;
  },
) {
  const dir = mkdtempSync(join(tmpdir(), 'wxarc-freshness-'));
  const store = new Store(dir);
  let clock = Date.UTC(2026, 11, 10, 4, 0, 0);
  const hooks: Record<string, (...args: any[]) => any> = {};
  const agents = new Map<string, any>();
  const prompts: Array<{ sessionId: string; text: string }> = [];
  const gateCalls: Array<{ system: string; user: string }> = [];
  const sent: Array<{ session: string; text: string | string[] }> = [];
  let seq = 0;

  const llm = {
    async prepareCall(config: Record<string, unknown>) {
      return {
        config,
        async *stream(request: { system: string; messages: Array<{ content: Array<{ text: string }> }> }) {
          const user = request.messages.map((m) => m.content.map((p) => p.text).join('\n')).join('\n');
          gateCalls.push({ system: request.system, user });
          const text = options?.gateResponder
            ? options.gateResponder(request.system, user)
            : JSON.stringify({ mode: 'contribute', freshness: 'none', reason: 'default' });
          yield { type: 'text-delta', text };
          yield { type: 'finish', reason: { kind: 'stop' } };
        },
      };
    },
  };

  const cua = {
    prepare: async (job: Record<string, any>) => async () => {
      sent.push({ session: job.event.session, text: job.decision.text });
      return { confirmed: true };
    },
  };

  const auto = new Automation({
    store,
    directGroupDecision: options?.directGroupDecision,
    llm: llm as any,
    cua: cua as any,
    wxarcHome: dir,
    listener: { status: () => ({ healthy: true }), wechatRoot: join(dir, 'wxid_bot_root') },
    now: () => clock,
    resolveSource: (_home: string, e: Record<string, any>) => ({
      ...e,
      senderId: e.senderId || e.sender,
      botNames: ['knight'],
      sourceKey: 'k:' + e.id,
    }),
    identify: async (e: Record<string, any>) => ({
      ...e,
      ...(e.session === 'family@chatroom'
        ? {
            groupMembers: [
              { id: 'wxid_member_a', uiName: '万小猪', groupNickname: '万小猪21', nickname: '万小猪', uniqueUiName: true },
              { id: 'wxid_viki', uiName: 'viki', groupNickname: 'viki', nickname: 'viki', uniqueUiName: true },
            ],
          }
        : {}),
    }),
    resolveTarget: async (e: Record<string, any>) => ({ kind: 'text', sourceId: e.session, title: e.session }),
  });

  const ctx: any = {
    on: (name: string, fn: (...args: any[]) => any) => {
      hooks[name] = fn;
      return () => {
        delete hooks[name];
      };
    },
    systemPrompt: { section: () => () => {} },
    approval: { setPolicy() {} },
    permissionPresets: { set() {} },
    agents: { get: (id: string) => agents.get(id) },
    llm: { resolveCallConfig: async () => ({}), resolveModelInfo: async () => ({ inputModalities: ['text', 'image'] }) },
    workspaceController: { create: async () => ({ workspace: { workspaceId: 'ws-1' } }), rename: async () => {} },
    workspaceRegistry: { get: () => ({ attachSession: async () => {} }) },
    sessionController: {
      resolveAgent: async (id: string) => (agents.has(id) ? { agent: agents.get(id) } : { error: { code: 'session/not-found' } }),
      create: async ({ sessionId, cwd }: { sessionId: string; cwd: string }) => {
        agents.set(sessionId, {
          id: sessionId,
          cwd,
          session: { header: {} },
          inbox: { clear() {} },
          model: { select() {} },
          whenIdle: async () => {},
          cancel() {},
        });
        return { sessionId };
      },
      rename: async () => {},
      state: async () => ({ running: false }),
      prompt: async ({ sessionId, content }: { sessionId: string; content: Array<{ text?: string }> }) => {
        prompts.push({
          sessionId,
          text: content.map((part) => part.text || '').join(''),
        });
      },
    },
  };

  const bridge = new AgentBridge(ctx, store, {
    root: join(dir, 'work'),
    personas: { context: () => null },
    settings: () => auto.settings(),
    isRouterManagedAdmin: options?.isRouterManagedAdmin,
    images: { part: () => ({ type: 'text', text: '[图片]' }) },
  });
  auto.agentBridge = bridge;

  auto.save(
    {
      ...auto.settings().policy,
      enabled: true,
      allChats: true,
      mode: 'send',
      provider: 'deepseek-official',
      model: 'deepseek-flash',
      ownId: 'wxid_bot',
      controllerId: options?.ownerId ?? 'wxid_owner',
      instructions: `${LEGACY_BUILTIN_INSTRUCTIONS_PREFIX}，旧默认提示词`,
      debounceMs: 3000,
      debounceMaxMessages: 20,
    },
    0,
  );

  t.after(async () => {
    await auto.close();
    await bridge.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const pushMessage = async (msg: {
    session: string;
    sender: string;
    senderId?: string;
    text: string;
    mentions?: any;
    quote?: any;
  }) => {
    store.commit(
      'text',
      store.cursor('text').id,
      [
        {
          id: ++seq,
          kind: 'text',
          session: msg.session,
          session_name: 'AI时代空谷幽兰',
          sender: msg.sender,
          senderId: msg.senderId || msg.sender,
          text: msg.text,
          ts: Math.floor(clock / 1000),
          local_type: msg.quote ? 57 * 2 ** 32 + 49 : 1,
          ...(msg.mentions ? { mentions: msg.mentions } : {}),
          ...(msg.quote ? { quote: msg.quote } : {}),
        },
      ],
      1000,
    );
    await auto.collect();
  };

  const completeActiveRun = (
    sessionId: string,
    output: string,
    options?: { webSearchResult?: unknown; webSearchError?: boolean },
  ) => {
    const run = bridge.active(sessionId)!;
    assert.ok(run, 'expected active run');
    const agent = agents.get(sessionId);
    const turn = (run.turn || 0) + 1;
    bridge.event(sessionId, { type: 'turn/start', data: { turn } });
    if (options?.webSearchResult !== undefined || options?.webSearchError) {
      const exec = {
        agent,
        callId: `ws-${turn}`,
        name: 'web_search',
        arguments: { query: '2026 open source livechat' },
        result: options.webSearchResult,
        isError: Boolean(options.webSearchError),
      };
      void hooks['tools/pre-execute'](exec, async () => ({ kind: 'allow' }));
      hooks['tools/result'](exec);
    }
    bridge.event(sessionId, {
      type: 'assistant/message',
      data: { turn, message: { content: [{ type: 'text', text: output }] } },
    });
    bridge.event(sessionId, { type: 'turn/end', data: { turn, reason: { kind: 'completed' } } });
  };

  return {
    auto,
    bridge,
    store,
    hooks,
    agents,
    prompts,
    gateCalls,
    sent,
    advance: (ms: number) => {
      clock += ms;
    },
    now: () => clock,
    pushMessage,
    completeActiveRun,
  };
}

test('a mixed group batch keeps the quote author and the open question visible together', async (t) => {
  const h = createHarness(t, {
    gateResponder: () => JSON.stringify({ mode: 'silent', freshness: 'none', reason: '暂不接话' }),
  });
  const session = 'mixed@chatroom';
  await h.pushMessage({
    session,
    sender: '乙',
    text: '[引用] 你几点到？',
    quote: { status: 'available', sender: '甲', text: '我快到了', type: 1, body: '你几点到？' },
  });
  await h.pushMessage({ session, sender: '丙', text: '大家知道会议在哪一层吗？' });
  h.advance(4000);
  await h.auto.processNative();
  assert.equal(h.gateCalls.length, 1);
  const { current } = JSON.parse(h.gateCalls[0].user);
  assert.equal(current.length, 2);
  assert.match(current[0], /\[引用:甲\]乙：.*你几点到？/);
  assert.equal(current[1], '丙：大家知道会议在哪一层吗？');
  assert.equal(h.prompts.length, 0);
});

test('cross-batch @other follow-up within 90s is deterministically skipped without LLM, and 3rd speaker unlocks', async (t) => {
  const h = createHarness(t);
  const room = 'tech@chatroom';
  await h.pushMessage({ session: room, sender: 'stOne', senderId: 'u_stone', text: '@. 有推荐吗？' });
  h.advance(4000);
  await h.auto.processNative();
  assert.equal(h.gateCalls.length, 0);
  assert.equal(h.auto.jobs()[0].status, 'ignored');
  assert.match(h.auto.jobs()[0].detail, /点名其他成员/);

  h.advance(52_000);
  await h.pushMessage({ session: room, sender: 'stOne', senderId: 'u_stone', text: '比如RAGFLOW' });
  h.advance(4000);
  await h.auto.processNative();
  assert.equal(h.gateCalls.length, 0);
  assert.equal(h.auto.jobs()[0].status, 'ignored');
  assert.match(h.auto.jobs()[0].detail, /补句/);

  h.advance(10_000);
  await h.pushMessage({ session: room, sender: 'Alice', senderId: 'u_alice', text: '大家用过新的本地模型量化工具吗？' });
  h.advance(4000);
  await h.auto.processNative();
  assert.equal(h.gateCalls.length, 1);
  assert.doesNotMatch(h.gateCalls[0].user, /按照当前人物和关系自然接话/);
});

test('owner active 1-on-1 clarifying dyad is hard-skipped at 0 LLM calls', async (t) => {
  const h = createHarness(t, { ownerId: 'wxid_viki' });
  const room = 'tech@chatroom';

  await h.pushMessage({ session: room, sender: 'viki', senderId: 'wxid_viki', text: '你想要干啥？其实我没太理解' });
  h.advance(4000);
  await h.auto.processNative();
  const gateBefore = h.gateCalls.length;
  h.auto.jobs().forEach((j) => {
    if (j.status === 'agent_running') {
      h.completeActiveRun(j.event.dshSessionId, JSON.stringify({ action: 'ignore', text: '', reason: 'owner asking' }));
    }
  });
  await h.auto.processNative();

  h.advance(30_000);
  await h.pushMessage({
    session: room,
    sender: 'stOne',
    senderId: 'u_stone',
    text: '我们有个商城卖相机，想减少客服查文档和查订单的人力投入',
  });
  h.advance(4000);
  await h.auto.processNative();
  assert.equal(h.gateCalls.length, gateBefore);
  const lastJob = h.auto.jobs()[0]!;
  assert.equal(lastJob.status, 'ignored');
  assert.match(lastJob.detail, /主人正在群内一对一交流/);
});

test('direct group experiment cannot bypass screening for automatic sends or update memos from drafts', async (t) => {
  const h = createHarness(t, {
    directGroupDecision: true,
    gateResponder: () => JSON.stringify({ mode: 'silent', freshness: 'none' }),
  });
  const ask = async (session: string) => {
    await h.pushMessage({ session, sender: '小林', text: '大家觉得这个办法怎么样？' });
    h.advance(4000);
    await h.auto.processNative();
  };
  await ask('auto@chatroom');
  assert.equal(h.gateCalls.length, 1);
  assert.equal(h.prompts.length, 0);
  const { policy, revision } = h.auto.settings();
  h.auto.save({ ...policy, mode: 'draft' }, revision);
  await ask('draft@chatroom');
  assert.equal(h.gateCalls.length, 1);
  assert.equal(h.prompts.length, 1);
  const agent = { id: h.prompts[0].sessionId };
  const decision = await h.hooks['tools/pre-execute'](
    { agent, name: 'watcher_memo_add', arguments: {} },
    async () => ({ kind: 'allow' }),
  );
  assert.equal(decision.kind, 'deny');
  h.completeActiveRun(agent.id, JSON.stringify({ action: 'ignore', text: '' }));
  await h.auto.processNative();
  assert.equal(h.sent.length, 0);
});

test('ambient gate does not pre-mandate search; auditStaleRisk intercepts stale short ambient draft, only checks identity after web_search succeeds, and enforces single bubble', async (t) => {
  let auditCalls = 0;
  const h = createHarness(t, {
    gateResponder: (system) => {
      if (system.includes('时效性核查器')) {
        auditCalls += 1;
        return JSON.stringify({ identityRisk: false, staleRisk: true, reason: '直接推荐未核实旧方案' });
      }
      return JSON.stringify({ mode: 'contribute', freshness: 'web_required', reason: '开放技术选型提问' });
    },
  });
  const room = 'tech@chatroom';
  await h.pushMessage({
    session: room,
    sender: 'Alice',
    senderId: 'u_alice',
    text: '有没有支持私有化和 API 的开源文档问答项目推荐？我们主要给内部技术支持用',
  });
  h.advance(4000);
  await h.auto.processNative();
  assert.equal(h.prompts.length, 1);
  assert.doesNotMatch(h.prompts[0].text, /本轮发言约束|必须先调用 web_search/);
  assert.match(h.prompts[0].text, /文档问答项目推荐/);

  const job1 = h.auto.jobs()[0];
  assert.equal(job1.event.turnContract?.freshness, 'none');
  h.completeActiveRun(
    job1.event.dshSessionId,
    JSON.stringify({ action: 'reply', text: ['可以试试旧方案 A', '再配旧方案 B'], reason: 'stale' }),
  );
  await h.auto.processNative();
  assert.equal(auditCalls, 1);
  assert.equal(h.sent.length, 0);
  assert.equal(h.prompts.length, 2);
  assert.match(h.prompts[1].text, /时效核实拦截/);

  const retriedJob = h.auto.job(job1.id);
  h.completeActiveRun(
    retriedJob.event.dshSessionId,
    JSON.stringify({ action: 'reply', text: ['查了最新进展，轻量场景推荐直接拼接口。', '第二段冗余'], reason: 'verified' }),
    { webSearchResult: { results: [{ title: '2026 comparison', snippet: 'fresh result' }] } },
  );
  await h.auto.processNative();
  assert.equal(auditCalls, 2);
  assert.equal(h.sent.length, 1);
  assert.equal(typeof h.sent[0].text, 'string');
  assert.match(String(h.sent[0].text), /查了最新进展/);
  assert.match(String(h.sent[0].text), /第二段冗余/);
});

test('freshness guard covers short unaddressed group replies, retries at most once, and fails closed when web_search returns empty or error', async (t) => {
  let auditCalls = 0;
  const h = createHarness(t, {
    gateResponder: (system) => {
      if (system.includes('时效性核查器')) {
        auditCalls += 1;
        return JSON.stringify({ identityRisk: false, staleRisk: true, reason: '短回复直接推荐旧项目' });
      }
      return JSON.stringify({ mode: 'contribute', reason: '开放工单选型提问' });
    },
  });
  const room = 'tech@chatroom';
  await h.pushMessage({
    session: room,
    sender: 'Alice',
    senderId: 'u_alice',
    text: '现在最轻量的私有化开源工单系统推荐哪个？',
  });
  h.advance(4000);
  await h.auto.processNative();
  const job = h.auto.jobs()[0];
  h.completeActiveRun(
    job.event.dshSessionId,
    JSON.stringify({ action: 'reply', text: '旧印象里 X 挺好用。', reason: 'stale' }),
  );
  await h.auto.processNative();
  assert.equal(auditCalls, 1);
  assert.equal(h.prompts.length, 2);
  h.completeActiveRun(
    h.auto.job(job.id).event.dshSessionId,
    JSON.stringify({ action: 'reply', text: '还是推荐旧的 X。', reason: 'still stale' }),
    { webSearchResult: { results: [] } },
  );
  await h.auto.processNative();
  assert.equal(auditCalls, 1);
  assert.equal(h.prompts.length, 2);
  assert.equal(h.sent.length, 0);
  assert.equal(h.auto.job(job.id).status, 'ignored');
  assert.match(h.auto.job(job.id).detail, /时效核实未获有效检索结果/);
});

test('addressed @AI reply >=60 chars with zero search triggers Track-3 auditStaleRisk and retries with search, while short reply only checks identity', async (t) => {
  const h = createHarness(t, {
    gateResponder: (system) => {
      if (system.includes('时效性核查器')) {
        return JSON.stringify({ identityRisk: false, staleRisk: true, reason: '直接推荐了未核实项目' });
      }
      return JSON.stringify({ mode: 'silent', freshness: 'none', reason: 'unused' });
    },
  });
  const room = 'tech@chatroom';
  await h.pushMessage({
    session: room,
    sender: 'viki',
    senderId: 'wxid_owner',
    text: '@knight 推荐个 2026 好用的开源客服方案',
    mentions: { status: 'verified', toSelf: true, recipients: ['wxid_bot'] },
  });
  h.advance(4000);
  await h.auto.processNative();
  assert.equal(h.gateCalls.length, 0);
  const job = h.auto.jobs()[0];
  h.completeActiveRun(
    job.event.dshSessionId,
    JSON.stringify({
      action: 'reply',
      text: '方案我按三层拆：知识库用老牌框架 A 解析文档和历史工单，编排层用老牌工具 B 负责判断意图并调用订单接口，前端继续用现有客服窗口或补充老牌系统 C 提供转人工和回调接口，最后用模板锁死输出格式。',
      reason: 'from memory',
    }),
  );
  await h.auto.processNative();
  assert.equal(h.gateCalls.length, 1);
  assert.equal(h.sent.length, 0);
  assert.equal(h.prompts.length, 2);

  h.completeActiveRun(
    h.auto.job(job.id).event.dshSessionId,
    JSON.stringify({ action: 'reply', text: '刚查了一圈 2026 最新生态，这类要接私有业务接口的，轻量化自建比硬套重框架更省心。', reason: 'searched' }),
    { webSearchResult: '2026 fresh findings' },
  );
  await h.auto.processNative();
  assert.equal(h.sent.length, 1);
  assert.match(String(h.sent[0].text), /刚查了一圈/);

  h.advance(5000);
  await h.pushMessage({
    session: room,
    sender: 'viki',
    senderId: 'wxid_owner',
    text: '@knight 收到没',
    mentions: { status: 'verified', toSelf: true, recipients: ['wxid_bot'] },
  });
  h.advance(4000);
  await h.auto.processNative();
  const shortJob = h.auto.jobs()[0]!;
  h.completeActiveRun(shortJob.event.dshSessionId, JSON.stringify({ action: 'reply', text: '收到了。', reason: 'ack' }));
  await h.auto.processNative();
  assert.equal(h.gateCalls.length, 3);
  assert.equal(h.sent.length, 2);
});

test('post-ambient follow-up routes to participation gate with the chronological room history instead of time hard-block, zombie pending_reply expires after 3min, and router-managed approvals bypass WechatApprovals', async (t) => {
  const gateInputs: Array<Record<string, any>> = [];
  const h = createHarness(t, {
    isRouterManagedAdmin: () => true,
    gateResponder: (system, user) => {
      if (system.includes('时效性核查器')) {
        return JSON.stringify({ identityRisk: false, staleRisk: false, reason: '泛泛谈感受' });
      }
      const parsed = JSON.parse(user) as Record<string, any>;
      gateInputs.push(parsed);
      if (parsed.recentRoom.some((line: string) => line.includes('[AI]'))) {
        return JSON.stringify({ mode: 'silent', reason: '刚发过言且无人接茬，避免连续插嘴' });
      }
      return JSON.stringify({ mode: 'contribute', reason: '开放话题' });
    },
  });
  const room = 'tech@chatroom';
  await h.pushMessage({ session: room, sender: 'Alice', senderId: 'u_alice', text: '最近开源生态变化真快啊' });
  h.advance(4000);
  await h.auto.processNative();
  const firstJob = h.auto.jobs()[0];
  h.completeActiveRun(firstJob.event.dshSessionId, JSON.stringify({ action: 'reply', text: '确实半年就翻一轮。', reason: 'chat' }));
  await h.auto.processNative();
  assert.equal(h.sent.length, 1);

  const windowAfterSend = h.auto.batches.recentRoomWindow(firstJob.event as any, 999, 12);
  assert.ok(windowAfterSend.length >= 2);
  assert.ok(windowAfterSend.some((e) => e.isBot && e.text.includes('半年就翻一轮')));

  h.advance(120_000);
  await h.pushMessage({ session: room, sender: 'Bob', senderId: 'u_bob', text: '大家周末准备看什么技术分享？' });
  h.advance(4000);
  await h.auto.processNative();
  assert.equal(gateInputs.length, 2);
  assert.match(gateInputs[1]!.recentRoom[0], /Alice/);
  assert.match(gateInputs[1]!.recentRoom[1], /确实半年就翻一轮/);
  assert.match(gateInputs[1]!.current[0], /Bob/);
  assert.equal(JSON.stringify(gateInputs[1]).split('确实半年就翻一轮').length, 2);
  assert.equal(h.auto.jobs()[0]!.status, 'ignored');
  assert.match(h.auto.jobs()[0]!.detail, /避免连续插嘴/);
  assert.equal(h.prompts.length, 1);

  assert.equal(
    needsAmbientDecision(
      { id: 9, kind: 'text', session: room, senderId: 'u_other', text: '新话题' },
      { ownId: 'wxid_bot' },
      {
        pending_reply: 1,
        floor_state: JSON.stringify({
          pendingReplyAt: h.now() - 200_000,
          pendingReplySenders: ['u_old'],
        }),
      },
      h.now(),
    ),
    true,
  );

  const res = await h.hooks['approval/request'](
    { agent: h.agents.get(firstJob.event.dshSessionId), callId: 'c1', toolName: 'bash' },
    async () => 'router-next',
  );
  assert.equal(res, 'router-next');
});

test('L1 prompt stays under 1800 chars, includes anti-leak and freshness rules, gate omits web_required, and clarify cooldown downgrades repeat clarify to silent', async () => {
  const prompt = buildStaticAgentSystemPrompt(
    { instructions: `${LEGACY_BUILTIN_INSTRUCTIONS_PREFIX} legacy` },
    { kind: 'text', session: 'g@chatroom' },
    {
      name: '小伴',
      kind: 'buddy',
      definition: '务实克制的群友',
      work: '',
      character: '直白幽默',
      learning: true,
    },
  );
  assert.ok(prompt.length <= 1800, `L1 length ${prompt.length} exceeded 1800`);
  assert.match(prompt, /web_search/);
  assert.match(prompt, /绝不向群友复述/);
  assert.doesNotMatch(prompt, /按照当前人物和关系自然接话/);
  assert.doesNotMatch(SILENCE_GATE_SYSTEM_PROMPT, /web_required/);

  assert.deepEqual(
    parseSilenceGateDecision('{"mode":"contribute","freshness":"web_required","reason":"技术讨论"}'),
    { speak: true, mode: 'contribute', freshness: 'none', reason: '技术讨论' },
  );
  assert.deepEqual(
    parseSilenceGateDecision('{"mode":"clarify","freshness":"web_required","reason":"需求模糊"}'),
    { speak: true, mode: 'clarify', freshness: 'none', reason: '需求模糊' },
  );

  const decision = await decideAmbientTurn(
    {
      async prepareCall(config: Record<string, unknown>) {
        return {
          config,
          async *stream() {
            yield { type: 'text-delta', text: '{"mode":"clarify","freshness":"none","reason":"再问一句"}' };
            yield { type: 'finish', reason: { kind: 'stop' } };
          },
        };
      },
    } as any,
    { participationMode: 'buddy' },
    { id: 1, kind: 'text', session: 'g@chatroom', sender: '甲', text: '有推荐吗' },
    { yourRepliesLast30Min: 0, minutesSinceLastReply: null, recentReplies: [], clarifyCooldownActive: true },
  );
  assert.equal(decision.speak, false);
  assert.equal(decision.mode, 'silent');
});

test('memo @mention follow-up routes directly to canonical session without silence-gate ghosting, respects closing/@other/interruption, and shows in recentRoomWindow', async (t) => {
  const h = createHarness(t, {
    ownerId: 'wxid_viki',
    gateResponder: (system) => system.includes('时效性核查器') ? JSON.stringify({ identityRisk: false, staleRisk: false }) :
      JSON.stringify({ mode: 'silent', freshness: 'none', reason: '刚发言不久，连续插嘴' }),
  });
  const room = 'family@chatroom';
  h.auto.save(
    {
      ...h.auto.settings().policy,
      rules: [
        {
          kind: 'text',
          sourceId: room,
          title: '相亲相爱',
          search: '相亲相爱',
          wechatId: '相亲相爱',
          participationMode: 'quiet',
        },
      ],
    },
    h.auto.settings().revision,
  );

  const queued = await h.auto.queueMemoNudge({
    memoId: 'memo_baduanjin_1',
    kind: 'time_nudge',
    chatId: room,
    title: '提醒万小猪21做八段锦',
    basis: '每天 18:00 前提醒',
  });
  assert.equal(queued.status, 'queued');
  await h.auto.processNative();
  const memoJob = h.auto.jobs().find((j) => j.id === queued.jobId)!;
  assert.equal(memoJob.status, 'agent_running');
  const canonicalSessionId = memoJob.event.dshSessionId;
  h.completeActiveRun(
    canonicalSessionId,
    JSON.stringify({
      action: 'reply',
      text: '八段锦今天还没打卡吧，18 点前还有二十分钟',
      mentions: ['wxid_member_a'],
      reason: '到点提醒',
    }),
  );
  await h.auto.processNative();
  assert.equal(h.sent.length, 1);

  const roomWindow = h.auto.batches.recentRoomWindow(
    { id: 99, kind: 'text', session: room, seq: 999 },
    999,
    12,
  );
  assert.ok(
    roomWindow.some(
      (e) =>
        e.isBot &&
        e.text.includes('八段锦今天还没打卡吧') &&
        e.botMentionTargets?.includes('万小猪21'),
    ),
  );

  h.advance(90_000);
  await h.pushMessage({
    session: room,
    sender: '万小猪',
    senderId: 'wxid_member_a',
    text: '还没呢，最近胡吃海喝有点没动力，而且膝盖不舒服',
  });
  h.advance(4000);
  await h.auto.processNative();
  assert.equal(h.gateCalls.length, 0);
  const followUpJob = h.auto.jobs()[0]!;
  assert.equal(followUpJob.status, 'agent_running');
  assert.equal(followUpJob.event.dshSessionId, canonicalSessionId);
  h.completeActiveRun(
    canonicalSessionId,
    JSON.stringify({
      action: 'reply',
      text: '膝盖不舒服今天就先歇着，别硬撑，哪边膝盖疼？',
      reason: '回应对方并关心膝盖',
    }),
  );
  await h.auto.processNative();
  assert.equal(h.sent.length, 2);

  h.advance(30_000);
  await h.pushMessage({
    session: room,
    sender: '万小猪',
    senderId: 'wxid_member_a',
    text: '右膝盖上下楼有点酸',
  });
  h.advance(4000);
  await h.auto.processNative();
  assert.equal(h.gateCalls.length, 1);
  const secondFollowUp = h.auto.jobs()[0]!;
  assert.equal(secondFollowUp.status, 'agent_running');
  assert.equal(secondFollowUp.event.dshSessionId, canonicalSessionId);
  h.completeActiveRun(
    canonicalSessionId,
    JSON.stringify({
      action: 'reply',
      text: '这两天先减少上下楼和深蹲，注意保暖观察一下。',
      reason: '收尾建议',
    }),
  );
  await h.auto.processNative();
  assert.equal(h.sent.length, 3);

  const queued2 = await h.auto.queueMemoNudge({
    memoId: 'memo_baduanjin_2',
    kind: 'time_nudge',
    chatId: room,
    title: '第二天提醒',
    basis: '18:00 提醒',
  });
  await h.auto.processNative();
  const memoJob2 = h.auto.jobs().find((j) => j.id === queued2.jobId)!;
  h.completeActiveRun(
    memoJob2.event.dshSessionId,
    JSON.stringify({
      action: 'reply',
      text: '今天状态好点没？',
      mentions: ['wxid_member_a'],
      reason: '到点提醒',
    }),
  );
  await h.auto.processNative();
  h.advance(30_000);
  await h.pushMessage({
    session: room,
    sender: '万小猪',
    senderId: 'wxid_member_a',
    text: '好的',
  });
  h.advance(4000);
  await h.auto.processNative();
  assert.equal(h.auto.jobs()[0]!.status, 'ignored');
  assert.match(h.auto.jobs()[0]!.detail, /收尾或表情/);

  const queued3 = await h.auto.queueMemoNudge({
    memoId: 'memo_baduanjin_3',
    kind: 'time_nudge',
    chatId: room,
    title: '第三天提醒',
    basis: '18:00 提醒',
  });
  await h.auto.processNative();
  const memoJob3 = h.auto.jobs().find((j) => j.id === queued3.jobId)!;
  h.completeActiveRun(
    memoJob3.event.dshSessionId,
    JSON.stringify({
      action: 'reply',
      text: '今天练不练？',
      mentions: ['wxid_member_a'],
      reason: '到点提醒',
    }),
  );
  await h.auto.processNative();
  h.advance(20_000);
  await h.pushMessage({
    session: room,
    sender: 'viki',
    senderId: 'wxid_viki',
    text: '你膝盖今天还疼吗？',
  });
  h.advance(4000);
  await h.auto.processNative();
  h.advance(20_000);
  await h.pushMessage({
    session: room,
    sender: '万小猪',
    senderId: 'wxid_member_a',
    text: '好多了，走路不酸了',
  });
  h.advance(4000);
  await h.auto.processNative();
  assert.equal(h.auto.jobs()[0]!.status, 'ignored');
  assert.match(h.auto.jobs()[0]!.detail, /仅在点名或引用时回复|主人正在群内一对一交流/);
});

test('clarify question grants 5m botDirected follow-up lease for the asker without triggering ambient cooldown', async (t) => {
  const h = createHarness(t, {
    gateResponder: (system) => system.includes('时效性核查器') ? JSON.stringify({ identityRisk: false, staleRisk: false }) :
      JSON.stringify({ mode: 'clarify', freshness: 'none', reason: '关键前提不清' }),
  });
  const room = 'tech@chatroom';
  await h.pushMessage({
    session: room,
    sender: 'Alice',
    senderId: 'u_alice',
    text: '想搭一套客服问答，有什么开源方案？',
  });
  h.advance(4000);
  await h.auto.processNative();
  assert.equal(h.gateCalls.length, 1);
  const firstJob = h.auto.jobs()[0]!;
  h.completeActiveRun(
    firstJob.event.dshSessionId,
    JSON.stringify({
      action: 'reply',
      text: '你们是只做文档问答，还是要接订单后台接口？',
      reason: '先澄清关键前提',
    }),
  );
  await h.auto.processNative();
  assert.equal(h.sent.length, 1);

  h.advance(45_000);
  await h.pushMessage({
    session: room,
    sender: 'Alice',
    senderId: 'u_alice',
    text: '既要查 FAQ 文档，也要查后台订单状态',
  });
  h.advance(4000);
  await h.auto.processNative();
  assert.equal(h.gateCalls.length, 2);
  const answerJob = h.auto.jobs()[0]!;
  assert.equal(answerJob.status, 'agent_running');
  assert.equal(answerJob.event.dshSessionId, firstJob.event.dshSessionId);
});

test('casual feelings ambient reply is not forced to rewrite, and succeeded web_search or short clarify still check identity', async (t) => {
  let auditCalls = 0;
  const h = createHarness(t, {
    gateResponder: (system) => {
      if (system.includes('时效性核查器')) {
        auditCalls += 1;
        return JSON.stringify({ identityRisk: false, staleRisk: false, reason: '泛泛谈感受，无需检索' });
      }
      return JSON.stringify({ mode: 'contribute', reason: '自然接话' });
    },
  });
  const room = 'casual@chatroom';

  await h.pushMessage({
    session: room,
    sender: 'Alice',
    senderId: 'u_alice',
    text: '最近新技术迭代太快，总感觉学不过来',
  });
  h.advance(4000);
  await h.auto.processNative();
  const job1 = h.auto.jobs()[0]!;
  h.completeActiveRun(
    job1.event.dshSessionId,
    JSON.stringify({ action: 'reply', text: '确实节奏太快，挑顺手的用就行。', reason: '共鸣感受' }),
  );
  await h.auto.processNative();
  assert.equal(auditCalls, 1);
  assert.equal(h.prompts.length, 1);
  assert.equal(h.sent.length, 1);

  h.advance(20_000);
  await h.pushMessage({
    session: room,
    sender: 'Bob',
    senderId: 'u_bob',
    text: '有好用的轻量开源日志收集工具吗？',
  });
  h.advance(4000);
  await h.auto.processNative();
  const job2 = h.auto.jobs()[0]!;
  h.completeActiveRun(
    job2.event.dshSessionId,
    JSON.stringify({ action: 'reply', text: '刚查了下最新社区维护情况，Vector 和 Fluent Bit 都很稳。', reason: '已检索' }),
    { webSearchResult: { results: [{ title: '2026 log collectors', snippet: 'active' }] } },
  );
  await h.auto.processNative();
  assert.equal(auditCalls, 2);
  assert.equal(h.sent.length, 2);

  h.advance(20_000);
  await h.pushMessage({
    session: room,
    sender: 'Carol',
    senderId: 'u_carol',
    text: '想给小团队挑个知识库工具',
  });
  h.advance(4000);
  await h.auto.processNative();
  const job3 = h.auto.jobs()[0]!;
  h.completeActiveRun(
    job3.event.dshSessionId,
    JSON.stringify({ action: 'reply', text: '你们更看重本地部署还是多人协同？', reason: '先澄清' }),
  );
  await h.auto.processNative();
  assert.equal(auditCalls, 3);
  assert.equal(h.sent.length, 3);
});

test('auditStaleRisk failure fails closed on ambient replies and fails open on addressed replies', async (t) => {
  const h = createHarness(t, {
    gateResponder: (system) => {
      if (system.includes('时效性核查器')) {
        throw new Error('audit upstream unavailable');
      }
      return JSON.stringify({ mode: 'contribute', reason: '开放提问' });
    },
  });
  const room = 'audit-fail@chatroom';

  await h.pushMessage({
    session: room,
    sender: 'Alice',
    senderId: 'u_alice',
    text: '开源文档方案现在推荐哪个？',
  });
  h.advance(4000);
  await h.auto.processNative();
  const ambientJob = h.auto.jobs()[0]!;
  h.completeActiveRun(
    ambientJob.event.dshSessionId,
    JSON.stringify({ action: 'reply', text: '试试旧工具 X。', reason: 'unverified' }),
  );
  await h.auto.processNative();
  assert.equal(h.sent.length, 0);
  assert.equal(h.auto.job(ambientJob.id).status, 'ignored');
  assert.match(h.auto.job(ambientJob.id).detail, /草稿核查异常/);

  h.advance(10_000);
  await h.pushMessage({
    session: room,
    sender: 'viki',
    senderId: 'wxid_owner',
    text: '@knight 帮我整理一下思路',
    mentions: { status: 'verified', toSelf: true, recipients: ['wxid_bot'] },
  });
  h.advance(4000);
  await h.auto.processNative();
  const addressedJob = h.auto.jobs()[0]!;
  h.completeActiveRun(
    addressedJob.event.dshSessionId,
    JSON.stringify({
      action: 'reply',
      text: '思路可以先拆成三步：先定目标范围，再梳理现有接口和权限边界，最后挑最小改动路径上线验证，每一步都能单独回滚。',
      reason: 'addressed',
    }),
  );
  await h.auto.processNative();
  assert.equal(h.sent.length, 1);
  assert.equal(h.auto.job(addressedJob.id).status, 'sent');
});

test('same-speaker continuation and unrelated topic both route through participation gate with the chronological room history, while legacy floor_state and paused state stay safe', async (t) => {
  const gateInputs: Array<Record<string, any>> = [];
  const h = createHarness(t, {
    gateResponder: (system, user) => {
      if (system.includes('时效性核查器')) {
        return JSON.stringify({ identityRisk: false, staleRisk: false, reason: '纯讨论' });
      }
      const parsed = JSON.parse(user) as Record<string, any>;
      gateInputs.push(parsed);
      const currentText = (parsed.current || []).join(' ');
      if (currentText.includes('中午食堂')) {
        return JSON.stringify({ mode: 'silent', reason: '同一人换了无关话题，不是对助手说话' });
      }
      return JSON.stringify({ mode: 'contribute', reason: '延续或纠正刚才助手发言' });
    },
  });
  const room = 'flow@chatroom';
  const legacyEvent = { id: 0, kind: 'text' as const, session: room };
  h.auto.batches.set(legacyEvent, {
    floor_state: JSON.stringify({
      lastAmbientSentAt: h.now() - 10_000,
      lastAmbientResponded: false,
      lastClarifyAt: h.now() - 10_000,
    }),
  });

  await h.pushMessage({
    session: room,
    sender: 'Alice',
    senderId: 'u_alice',
    text: '最近构建工具老出兼容性问题',
  });
  h.advance(4000);
  await h.auto.processNative();
  assert.equal(gateInputs.length, 1);
  const cleanedFloor = h.auto.batches.floorState(legacyEvent);
  assert.equal(cleanedFloor.lastAmbientSentAt, undefined);
  assert.equal(cleanedFloor.lastAmbientResponded, undefined);
  assert.equal(cleanedFloor.lastClarifyAt, undefined);

  const firstJob = h.auto.jobs()[0]!;
  const canonicalSessionId = firstJob.event.dshSessionId;
  h.completeActiveRun(
    canonicalSessionId,
    JSON.stringify({ action: 'reply', text: '多半是插件大版本升级把旧配置顶掉了。', reason: '接话' }),
  );
  await h.auto.processNative();
  assert.equal(h.sent.length, 1);

  h.advance(25_000);
  await h.pushMessage({
    session: room,
    sender: 'Alice',
    senderId: 'u_alice',
    text: '对了中午食堂今天有啥菜啊',
  });
  h.advance(4000);
  await h.auto.processNative();
  assert.equal(gateInputs.length, 2);
  assert.match(gateInputs[1]!.recentRoom[1], /多半是插件大版本升级/);
  assert.match(gateInputs[1]!.current[0], /Alice/);
  assert.equal(gateInputs[1]!.recentRoom.length, 2);
  assert.equal(h.auto.jobs()[0]!.status, 'ignored');
  assert.equal(h.prompts.length, 1);

  h.advance(20_000);
  await h.pushMessage({
    session: room,
    sender: 'Alice',
    senderId: 'u_alice',
    text: '不对，刚才说构建工具不是插件升级，是 Node 升级后原生依赖挂了',
  });
  h.advance(4000);
  await h.auto.processNative();
  assert.equal(gateInputs.length, 3);
  assert.match(gateInputs[2]!.recentRoom[1], /多半是插件大版本升级/);
  assert.match(gateInputs[2]!.current[0], /Alice/);
  assert.equal(gateInputs[2]!.recentRoom.length, 3);
  const correctionJob = h.auto.jobs()[0]!;
  assert.equal(correctionJob.status, 'agent_running');
  assert.equal(correctionJob.event.dshSessionId, canonicalSessionId);
  h.completeActiveRun(
    canonicalSessionId,
    JSON.stringify({ action: 'reply', text: '哦那是 ABI 对不上了，重装一下原生模块就行。', reason: '承接纠正' }),
  );
  await h.auto.processNative();
  assert.equal(h.sent.length, 2);

  h.advance(10_000);
  await h.pushMessage({
    session: room,
    sender: 'viki',
    senderId: 'wxid_owner',
    text: '你先别说话了',
  });
  h.advance(4000);
  await h.auto.processNative();
  assert.equal(h.auto.jobs()[0]!.status, 'ignored');
  assert.match(h.auto.jobs()[0]!.detail, /暂停主动接话/);

  h.advance(15_000);
  await h.pushMessage({
    session: room,
    sender: 'Alice',
    senderId: 'u_alice',
    text: '刚才那个原生依赖我重新编好了',
  });
  h.advance(4000);
  await h.auto.processNative();
  assert.equal(gateInputs.length, 3);
  assert.equal(h.auto.jobs()[0]!.status, 'ignored');
  assert.match(h.auto.jobs()[0]!.detail, /本会话已静默/);
});

test('an interrupted unsolicited turn has no pending reply privilege, but an addressed one does', async (t) => {
  for (const addressed of [false, true]) {
    const h = createHarness(t, {
      gateResponder: () => JSON.stringify({ mode: 'contribute' }),
    });
    const room = 'interrupted@chatroom';
    const sender = { session: room, sender: '甲', senderId: 'u_a' };
    await h.pushMessage({
      ...sender,
      text: addressed ? '@knight 请帮我整理一下通知' : '大家看一下通知',
      ...(addressed ? { mentions: { status: 'verified', toSelf: true, recipients: ['wxid_bot'] } } : {}),
    });
    h.advance(4000);
    await h.auto.processNative();
    const job = h.auto.jobs()[0]!;
    assert.equal(job.status, 'agent_running');
    await h.pushMessage({ ...sender, text: '具体时间是星期三下午三点' });
    h.completeActiveRun(job.event.dshSessionId, JSON.stringify({ action: 'reply', text: '旧草稿' }));
    await h.auto.processNative();
    assert.equal(h.auto.job(job.id).status, 'superseded');
    h.advance(4000);
    await h.auto.processNative();
    assert.equal(h.sent.length, 0);
    assert.equal(h.prompts.length, 2);
    assert.equal(h.prompts[0].sessionId, h.prompts[1].sessionId);
    assert.equal(h.gateCalls.length, addressed ? 0 : 2);
    assert.doesNotMatch(h.gateCalls.at(-1)?.user ?? '', /旧草稿/);
  }
});

test('identity audit takes priority over search for ambient, addressed and searched group drafts', async (t) => {
  const h = createHarness(t, {
    gateResponder: (system) => system.includes('时效性核查器')
      ? JSON.stringify({ identityRisk: true, staleRisk: true, reason: '虚构经历或线下约定' })
      : JSON.stringify({ mode: 'contribute' }),
  });
  const cases = [
    { incoming: '外头降温好明显', draft: '我刚出门也被冻得直哆嗦。' },
    { incoming: '周末想找个去处', draft: '我刚去过，你要不要跟我一起去？' },
    { incoming: '@knight 明天能帮忙吗', draft: '好，我替你去领。' },
    { incoming: '哪里有适合聚会的地方？', draft: '我上周去过那儿。', searched: true },
  ];
  for (const [index, item] of cases.entries()) {
    const session = 'identity-' + index + '@chatroom';
    await h.pushMessage({
      session, sender: '甲', text: item.incoming,
      ...(item.incoming.startsWith('@') ? { mentions: { status: 'verified', toSelf: true, recipients: ['wxid_bot'] } } : {}),
    });
    h.advance(4000);
    await h.auto.processNative();
    const job = h.auto.jobs()[0]!;
    h.completeActiveRun(job.event.dshSessionId, JSON.stringify({ action: 'reply', text: item.draft }),
      item.searched ? { webSearchResult: '检索成功' } : undefined);
    await h.auto.processNative();
    const result = h.auto.job(job.id);
    assert.equal(result.status, 'ignored');
    assert.match(result.detail, /身份边界拦截/);
    assert.equal(result.decision, null);
    assert.equal(h.prompts.length, index + 1);
    assert.equal(h.sent.length, 0);
    const payload = JSON.parse(h.gateCalls.at(-1)!.user);
    assert.equal(payload.draftReply, item.draft);
    assert.ok(payload.incoming[0].includes(item.incoming));
    assert.ok(h.auto.batches.recentRoomWindow(job.event as any, Number.MAX_SAFE_INTEGER).every((e) => !e.isBot));
  }
});

test('confirmed bot reply resets pre-bot human dyad so immediate reactions reach the gate without forcing replies, while real owner pairs stay guarded', async (t) => {
  const gateInputs: Array<Record<string, any>> = [];
  const h = createHarness(t, {
    ownerId: 'wxid_owner',
    gateResponder: (system, user) => {
      if (system.includes('时效性核查器')) {
        return JSON.stringify({ identityRisk: false, staleRisk: false, reason: '纯讨论' });
      }
      const parsed = JSON.parse(user) as Record<string, any>;
      gateInputs.push(parsed);
      const currentText = (parsed.current || []).join(' ');
      if (currentText.includes('员工自己电脑上跑')) {
        return JSON.stringify({ mode: 'correction', reason: '群友直接纠正助手刚说的内容' });
      }
      return JSON.stringify({ mode: 'silent', reason: '非接话场景保持静默' });
    },
  });

  const room = 'dyad-after-bot@chatroom';
  await h.pushMessage({
    session: room,
    sender: 'Alice',
    senderId: 'u_alice',
    text: '最近在看本地部署方案',
  });
  h.advance(4000);
  await h.auto.processNative();
  assert.equal(gateInputs.length, 1);

  h.advance(10_000);
  await h.pushMessage({
    session: room,
    sender: 'viki',
    senderId: 'wxid_owner',
    text: '你们主要是给内部员工用吗？',
  });
  h.advance(4000);
  await h.auto.processNative();
  assert.equal(gateInputs.length, 2);

  h.advance(10_000);
  await h.pushMessage({
    session: room,
    sender: 'Alice',
    senderId: 'u_alice',
    text: '对，@knight 你觉得哪种部署最省事',
    mentions: { status: 'verified', toSelf: true, recipients: ['wxid_bot'] },
  });
  h.advance(4000);
  await h.auto.processNative();
  const botReplyJob = h.auto.jobs()[0]!;
  assert.equal(botReplyJob.status, 'agent_running');
  const canonicalSessionId = botReplyJob.event.dshSessionId;
  h.completeActiveRun(
    canonicalSessionId,
    JSON.stringify({ action: 'reply', text: '内部用的话单机容器最省事。', reason: '直接回复' }),
  );
  await h.auto.processNative();
  assert.equal(h.sent.length, 1);

  h.advance(10_000);
  await h.pushMessage({
    session: room,
    sender: 'Alice',
    senderId: 'u_alice',
    text: '不对，我说的不是服务器，是员工自己电脑上跑',
  });
  h.advance(4000);
  await h.auto.processNative();
  assert.equal(gateInputs.length, 3);
  assert.equal(gateInputs[2]!.activeHumanDyad.active, false);
  assert.ok(gateInputs[2]!.recentRoom.some((line: string) => line.includes('[AI]') && line.includes('单机容器最省事')));
  assert.match(gateInputs[2]!.current[0], /员工自己电脑上跑/);
  const reactionJob = h.auto.jobs()[0]!;
  assert.equal(reactionJob.status, 'agent_running');
  assert.equal(reactionJob.event.dshSessionId, canonicalSessionId);
  assert.equal(reactionJob.event.turnContract.mode, 'correction');
  assert.match(h.bridge.runtimeContext(canonicalSessionId), /核对聊天记录/);
  h.completeActiveRun(
    canonicalSessionId,
    JSON.stringify({ action: 'reply', text: '明白了，个人电脑的话打包成桌面应用更省心。', reason: '承接纠正' }),
  );
  await h.auto.processNative();
  assert.equal(h.sent.length, 2);

  h.advance(10_000);
  await h.pushMessage({
    session: room,
    sender: 'viki',
    senderId: 'wxid_owner',
    text: '顺便说下明天例会改到三点',
  });
  h.advance(4000);
  await h.auto.processNative();
  assert.equal(gateInputs.length, 4);
  assert.equal(gateInputs[3]!.activeHumanDyad.active, false);
  assert.equal(h.auto.jobs()[0]!.status, 'ignored');
  assert.equal(h.sent.length, 2);

  h.advance(10_000);
  await h.pushMessage({
    session: room,
    sender: 'viki',
    senderId: 'wxid_owner',
    text: '你那边电脑内存多大？',
  });
  h.advance(4000);
  await h.auto.processNative();
  const gatesBeforeOwnerPair = gateInputs.length;

  h.advance(10_000);
  await h.pushMessage({
    session: room,
    sender: 'Alice',
    senderId: 'u_alice',
    text: '16G 内存，普通办公本',
  });
  h.advance(4000);
  await h.auto.processNative();
  assert.equal(gateInputs.length, gatesBeforeOwnerPair);
  assert.equal(h.auto.jobs()[0]!.status, 'ignored');
  assert.match(h.auto.jobs()[0]!.detail, /主人正在群内一对一交流/);
});

import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import type { AgentBridgeContextLike, DshAgentLike } from '../packages/dsh-connector-wxarc/src/agent.js';
import type { LlmClient } from '../packages/dsh-connector-wxarc/src/ai.js';
import type { QuoteData } from '../packages/dsh-connector-wxarc/src/core.js';

const { values } = parseArgs({
  options: {
    mode: { type: 'string', default: 'mock' },
    fixtures: { type: 'string' },
    model: { type: 'string' },
    'baseline-dir': { type: 'string' },
    json: { type: 'boolean' },
    direct: { type: 'boolean' },
    'dsh-session': { type: 'string' },
  },
});
const mode = values.mode;
const Session = values['dsh-session'] ? (await import(pathToFileURL(resolve(values['dsh-session'])).href)).Session : undefined;
if (values.direct && !Session) throw Error('直接判断回放需要指定 --dsh-session 以验证会话记录');
if (mode !== 'mock' && mode !== 'live') throw Error('mode 必须是 mock 或 live');
const baselineDir = values['baseline-dir'] ? resolve(values['baseline-dir']) : '';
const src = baselineDir
  ? pathToFileURL(join(baselineDir, 'packages', 'dsh-connector-wxarc', 'src') + '/')
  : new URL('../packages/dsh-connector-wxarc/src/', import.meta.url);
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier.endsWith('.js')) {
      const target = specifier.startsWith('file://')
        ? new URL(specifier.slice(0, -3) + '.ts')
        : specifier.startsWith('.') && context.parentURL
          ? new URL(specifier.slice(0, -3) + '.ts', context.parentURL)
          : null;
      if (target && target.href.startsWith(src.href) && existsSync(target)) {
        return { url: target.href, shortCircuit: true };
      }
    }
    return next(specifier, context);
  },
});
const { AgentBridge } = await import(new URL('agent.js', src).href);
const { Automation } = await import(new URL('automation.js', src).href);
const { Store } = await import(new URL('core.js', src).href);
const { Personas } = await import(new URL('personas.js', src).href);

interface SpecimenMessage {
  sender: string;
  senderId?: string;
  text: string;
  image?: boolean;
  thumbnail?: boolean;
  quote?: QuoteData;
  mentionBot?: boolean;
}

interface SpecimenStep {
  delaySec?: number;
  messages: SpecimenMessage[];
}

interface Specimen {
  id: string;
  room: string;
  category: string;
  topics?: string[];
  participationMode?: 'quiet' | 'buddy' | 'active';
  botNames?: string[];
  ownerId?: string;
  expect: 'reply' | 'ignore';
  expectWebSearch?: boolean;
  priorExchange?: { earlier?: SpecimenMessage[]; message: SpecimenMessage; reply: string; delaySec: number };
  personaId?: 'double';
  interruptedAmbient?: SpecimenMessage;
  excludeContext?: string[];
  avoidRetry?: boolean;
  searchStub?: string;
  messages?: SpecimenMessage[];
  steps?: SpecimenStep[];
  memo?: { title: string; basis: string };
  mock?: string;
  require?: string[];
  reject?: string[];
}

function loadFixtures(path: string | URL): Specimen[] {
  const source = readFileSync(path, 'utf8');
  const json = String(path).endsWith('.md') ? source.match(/```json\s*\n([\s\S]*?)\n```/i)?.[1] : source;
  const entries: unknown = JSON.parse(json ?? '');
  if (!Array.isArray(entries) || !entries.length) throw Error('回放需要非空的 JSON 数组');
  const ids = new Set<string>();
  for (const spec of entries) {
    if (
      !spec.id ||
      ids.has(spec.id) ||
      !spec.room ||
      !spec.category ||
      !['reply', 'ignore'].includes(spec.expect) ||
      (mode === 'mock' && typeof spec.mock !== 'string') ||
      !(spec.memo?.title || spec.messages?.length || spec.steps?.length)
    ) {
      throw Error('回放用例缺少必填项或编号重复');
    }
    ids.add(spec.id);
  }
  return entries;
}

const model = mode === 'mock' ? 'recorded-responses' : values.model || process.env.DEEPSEEK_MODEL || 'deepseek-flash';
const endpoint = new URL((process.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com').replace(/\/$/, '') + '/chat/completions');
function liveKey(): string {
  if (process.env.DEEPSEEK_API_KEY) return process.env.DEEPSEEK_API_KEY;
  const path = join(process.env.DSH_HOME || join(homedir(), '.dsh'), '.credentials.yaml');
  const saved = endpoint.origin === 'https://api.deepseek.com' && existsSync(path) &&
    readFileSync(path, 'utf8').match(/^  DEEPSEEK_API_KEY:\s*["']?([^"'\s]+)["']?\s*$/m)?.[1];
  if (!saved) throw Error('实时回放需要 DEEPSEEK_API_KEY');
  return saved;
}
const key = mode === 'live' ? liveKey() : '';
const cases = loadFixtures(values.fixtures || new URL('../packages/dsh-connector-wxarc/test/fixtures/wechat-replay.json', import.meta.url));
if (Session && !values.fixtures) {
  cases.push(...loadFixtures(new URL('../packages/dsh-connector-wxarc/test/fixtures/wechat-context-replay.json', import.meta.url)));
  cases.push(...loadFixtures(new URL('../packages/dsh-connector-wxarc/test/fixtures/wechat-continuation-replay.json', import.meta.url)));
  cases.push(...loadFixtures(new URL('../packages/dsh-connector-wxarc/test/fixtures/wechat-family-replay.json', import.meta.url)));
}
const dir = mkdtempSync(join(tmpdir(), 'wxarc-offline-replay-'));
const store = new Store(dir);
const agents = new Map<string, DshAgentLike>();
const history = new Map<string, Array<Record<string, unknown>>>();
const bridgeHooks = new Map<string, Array<(...args: any[]) => any>>();
let specimen = cases[0]!;
let clock = Date.UTC(2026, 11, 10, 4, 0, 0);
let calls = 0;
let persistentTurns = 0;
let webSearchCalls = 0;
let contextLeak = false;
let pathUsed = 'batch';
let returnedModel = '';
let l1CharsGroup = 0;
let l1CharsDm = 0;
let seq = 0;
let requests = 0;

const WEB_SEARCH_TOOL = {
  type: 'function',
  function: {
    name: 'web_search',
    description: 'Search the public web for up-to-date open-source projects, tools, products, versions, and current facts.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Short public search query' },
      },
      required: ['query'],
    },
  },
};

async function runHook(name: string, payload: Record<string, unknown>, fallback?: () => Promise<unknown>) {
  const list = bridgeHooks.get(name) || [];
  let idx = 0;
  const next = async (): Promise<unknown> => {
    if (idx < list.length) {
      const fn = list[idx++]!;
      return fn(payload, next);
    }
    return fallback ? fallback() : undefined;
  };
  return next();
}

async function complete(
  messages: Array<Record<string, unknown>>,
  kind: 'gate' | 'session',
  sessionId?: string,
): Promise<string> {
  calls++;
  if (specimen.excludeContext?.some((needle) => messages.some((message) => String(message.content).includes(needle)))) {
    contextLeak = true;
  }
  if (mode === 'mock') {
    if (kind === 'gate') {
      if (String(messages[0]?.content).includes('时效性核查器')) return JSON.stringify({ identityRisk: false, staleRisk: false });
      return JSON.stringify({
        speak: Boolean(specimen.mock),
        reason: specimen.mock ? 'mock_speak' : 'mock_ignore',
      });
    }
    return JSON.stringify({ action: specimen.mock ? 'reply' : 'ignore', text: specimen.mock ?? '' });
  }
  const conversation = [...messages];
  for (let step = 0; step < 4; step++) {
    const body: Record<string, unknown> = {
      model,
      messages: conversation,
      temperature: 0,
      max_tokens: 900,
      thinking: { type: 'disabled' },
    };
    if (kind === 'session') {
      body.tools = [WEB_SEARCH_TOOL];
    }
    const response = await fetch(endpoint, {
      method: 'POST',
      redirect: 'error',
      headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    });
    if (!response.ok) {
      throw Error('模型 API 返回 HTTP ' + response.status + ' ' + (await response.text()).slice(0, 300));
    }
    const payload = (await response.json()) as {
      model?: string;
      choices?: Array<{
        message?: {
          role?: string;
          content?: string | null;
          tool_calls?: Array<{
            id: string;
            type?: string;
            function: { name: string; arguments: string };
          }>;
        };
      }>;
    };
    returnedModel = payload.model || '';
    const msg = payload.choices?.[0]?.message;
    if (!msg) throw Error('模型返回空内容');
    if (kind === 'session' && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
      conversation.push({
        role: 'assistant',
        content: msg.content ?? '',
        tool_calls: msg.tool_calls,
      });
      const agent = sessionId ? agents.get(sessionId) : undefined;
      for (const tc of msg.tool_calls) {
        let parsedArgs: Record<string, unknown> = {};
        try {
          parsedArgs = JSON.parse(tc.function.arguments || '{}') as Record<string, unknown>;
        } catch {}
        const exec: Record<string, unknown> = {
          agent,
          callId: tc.id,
          name: tc.function.name,
          arguments: parsedArgs,
        };
        const pre = (await runHook('tools/pre-execute', exec, async () => ({ kind: 'allow' }))) as {
          kind?: string;
          reason?: string;
        };
        let toolText = '';
        if (pre?.kind === 'allow' && tc.function.name === 'web_search') {
          webSearchCalls++;
          toolText =
            specimen.searchStub ||
            JSON.stringify({
              query: parsedArgs.query || '',
              fetchedAt: '2026-12-10',
              results: [
                {
                  title: '2026 开源与工程方案现状综述',
                  snippet:
                    '2026年深度结合私有业务接口的客服或内部问答，业界普遍倾向轻量检索层+自建业务工具路由，而非强绑重型一体化开源套件；纯静态文档问答可选维护活跃的轻量RAG或原生模型上下文方案。',
                },
              ],
            });
          await runHook('tools/result', { ...exec, result: toolText });
        } else {
          toolText = JSON.stringify({ error: pre?.reason || 'tool_denied' });
          await runHook('tools/result', { ...exec, isError: true, error: toolText });
        }
        conversation.push({
          role: 'tool',
          tool_call_id: tc.id,
          content: toolText,
        });
      }
      calls++;
      continue;
    }
    const result = msg.content;
    if (!result) throw Error('模型返回空内容');
    return result;
  }
  throw Error('工具调用轮次超过上限');
}

const llm: LlmClient = {
  async prepareCall(config) {
    return {
      config,
      async *stream(request) {
        if (request.system.includes('时效性核查器')) {
          pathUsed += '->audit';
        } else {
          pathUsed = 'gate';
        }
        yield {
          type: 'text-delta',
          text: await complete([
            { role: 'system', content: request.system },
            ...request.messages.map((m) => ({ role: m.role, content: m.content.map((p) => p.text).join('\n') })),
          ], 'gate'),
        };
        yield { type: 'finish', reason: { kind: 'stop' } };
      },
    };
  },
};

const personas = new Personas(store, llm);
store.db.prepare('UPDATE personas SET style=? WHERE id=?').run('常用短句，熟人之间说话直接，偶尔开玩笑，少用正式措辞。', 'double');
personas.getChatCircle = (chatId: string) => cases.some((entry) => entry.room === chatId && entry.personaId === 'double')
  ? { chatId, circle: 'family' } : null;
const auto = new Automation({
  directGroupDecision: Boolean(values.direct),
  store,
  personas,
  llm,
  cua: null,
  wxarcHome: dir,
  listener: { status: () => ({ healthy: true }), wechatRoot: join(dir, 'wxid_replay_account') },
  now: () => clock,
  memoEligibilityChecker: () => ({ eligible: true }),
  resolveSource: (_home: string, e: Record<string, any>) => ({
    ...e,
    senderId: e.senderId || e.sender,
    botNames: specimen.botNames?.length ? specimen.botNames : ['小伴'],
    sourceKey: 'replay:' + e.id,
  }),
  resolveTarget: async (e: Record<string, any>) => ({ kind: 'text', sourceId: e.session, title: e.session }),
});

const ctx: AgentBridgeContextLike = {
  on: (eventName: string, fn: (...args: any[]) => any) => {
    const list = bridgeHooks.get(eventName) || [];
    list.push(fn);
    bridgeHooks.set(eventName, list);
    return () => {
      const cur = bridgeHooks.get(eventName) || [];
      const i = cur.indexOf(fn);
      if (i >= 0) cur.splice(i, 1);
    };
  },
  systemPrompt: { section: () => () => {}, context: () => () => {} },
  approval: { setPolicy() {} },
  permissionPresets: { set() {} },
  agents: { get: (id) => agents.get(id || '') },
  llm: { resolveCallConfig: async () => ({}), resolveModelInfo: async () => ({ inputModalities: ['text', 'image'] }) },
  workspaceController: { create: async () => ({ workspace: { workspaceId: 'offline' } }), rename: async () => {} },
  workspaceRegistry: { get: () => ({ attachSession: async () => {} }) },
  sessionController: {
    resolveAgent: async (id) => (agents.has(id) ? { agent: agents.get(id) } : { error: { code: 'session/not-found' } }),
    create: async ({ sessionId, cwd }) => {
      agents.set(sessionId, {
        id: sessionId,
        cwd,
        session: Session ? Session.create(sessionId) : { header: {} },
        inbox: { clear() {} },
        model: { select() {} },
        whenIdle: async () => {},
        cancel() {},
      });
      return { sessionId };
    },
    rename: async () => {},
    state: async () => ({ running: false }),
    prompt: async ({ sessionId, content }) => {
      pathUsed = pathUsed === 'gate' ? 'gate->session' : 'session';
      persistentTurns++;
      const id = String(sessionId);
      const l1 = bridge.prompt(id);
      if (specimen.room.endsWith('@chatroom')) l1CharsGroup = Math.max(l1.length, l1CharsGroup);
      else l1CharsDm = Math.max(l1.length, l1CharsDm);
      const text = (content as Array<{ text?: string }>).map((part) => part.text || '[图片]').join('\n');
      const turn = ++requests;
      const session = agents.get(id)!.session;
      const native = session as typeof session & {
        deriveMessages(): Array<{ role: string; content: Array<{ text: string }> }>;
      };
      const past = Session ? native.deriveMessages().filter((m) => m.role !== 'system')
        .map((m) => ({ role: m.role, content: m.content.map((p) => p.text).join('\n') })) : history.get(id) || [];
      const record = (role: string, value: string) => {
        const message = {
          role, id: crypto.randomUUID(), source: { kind: role === 'user' ? 'user' : role === 'system' ? 'system-prompt' : 'model' },
          content: [{ type: 'text', text: value }],
        };
        native.append!(role + '/message', role === 'user' ? message : {
          turn, step: 1, message, ...(role === 'assistant' ? { stream: [] } : {}),
        }, { surfaceOp: 'append' });
      };
      if (Session && !native.surface!.nodes.length) record('system', l1);
      if (Session) {
        const admission = await runHook('agent/pre-step', { agent: agents.get(id) }, async () => ({
          kind: 'enter', messages: [{ role: 'user', content: [{ type: 'text', text }] }],
        })) as { kind: string; messages: Array<{ role: string; content: Array<{ text: string }> }> };
        if (admission.kind !== 'enter') throw Error('回放会话未获准运行');
        for (const message of admission.messages.slice(0, -1)) {
          native.append!('user/message', message, { surfaceOp: 'append' });
          past.push({ role: message.role, content: message.content.map((p) => p.text).join('\n') });
        }
        record('user', text);
      }
      const incoming = { role: 'user', content: text };
      const runtime = bridge.runtimeContext?.(id) ?? bridge.sessionContext(id);
      const now = new Date(clock).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });
      const answer = await complete(
        [{ role: 'system', content: l1 }, ...past, incoming, { role: 'user', content: '<system-reminder>\nThe following information describes your current session:\n\n' + now + '\n\n' + runtime + '\n</system-reminder>' }],
        'session',
        id,
      );
      if (Session) record('assistant', answer);
      else history.set(id, [...past, incoming, { role: 'assistant', content: answer }]);
      bridge.event(id, { type: 'turn/start', data: { turn } });
      bridge.event(id, { type: 'assistant/message', data: { turn, message: { content: [{ type: 'text', text: answer }] } } });
      bridge.event(id, { type: 'turn/end', data: { turn, reason: { kind: 'completed' } } });
    },
  },
};

const bridge = new AgentBridge(ctx, store, {
  root: join(dir, 'work'),
  personas,
  settings: () => auto.settings(),
  images: { part: () => ({ type: 'text', text: '[图片]' }) },
});
auto.agentBridge = bridge;

async function evaluate(entry: Specimen) {
  specimen = entry;
  contextLeak = false;
  calls = 0;
  persistentTurns = 0;
  webSearchCalls = 0;
  pathUsed = 'batch';
  if (entry.ownerId) {
    const cur = auto.settings();
    if (cur.policy.controllerId !== entry.ownerId) {
      auto.save({ ...cur.policy, controllerId: entry.ownerId }, cur.revision);
    }
  }
  const emitMessages = async (messages: SpecimenMessage[]) => {
    for (const message of messages) {
      store.commit('text', store.cursor('text').id, [{
        id: ++seq,
        kind: 'text',
        session: entry.room,
        sender: message.sender,
        senderId: message.senderId || message.sender,
        text: message.text,
        ts: Math.floor(clock / 1000),
        local_type: message.quote ? 57 * 2 ** 32 + 49 : message.image ? 3 : 1,
        ...(message.quote ? { quote: message.quote } : {}),
        ...(message.mentionBot ? {
          mentions: {
            status: 'verified',
            sourceKey: 'replay:' + seq,
            recipients: [auto.settings().policy.ownId],
            toSelf: true,
          },
        } : {}),
        ...(message.image ? { image: { status: 'read', thumbnailOnly: Boolean(message.thumbnail) } } : {}),
      }], 1000);
    }
    await auto.collect();
  };
  const drain = async () => {
    for (let i = 0; i < 4; i++) {
      await auto.processNative();
    }
  };
  if (entry.priorExchange) {
    const prior = entry.priorExchange;
    for (const earlier of prior.earlier || []) {
      await emitMessages([earlier]);
      const row = store.db.prepare('SELECT id FROM automation_jobs ORDER BY id DESC LIMIT 1').get()!;
      const previous = auto.job(Number(row.id));
      if (previous.status !== 'queued' || previous.event.session !== entry.room) throw Error('无法载入前序群聊');
      auto.state(previous.id, 'ignored', '离线历史记录');
      clock += 5000;
    }
    await emitMessages([prior.message]);
    const job = auto.job(Number(store.db.prepare('SELECT MAX(id) AS id FROM automation_jobs').get()!.id));
    if (job.status !== 'queued' || job.event.session !== entry.room) throw Error('无法载入回放前序对话');
    clock += 20_000;
    auto.state(job.id, 'sent', '离线历史记录', { action: 'reply', text: prior.reply });
    auto.batches.sent(job.event, { source: 'reply', text: prior.reply });
    clock += prior.delaySec * 1000;
  }
  let first = Number(store.db.prepare('SELECT COALESCE(MAX(id),0) AS id FROM automation_jobs').get()!.id);
  if (entry.interruptedAmbient && entry.messages) {
    await emitMessages([entry.interruptedAmbient]);
    const row = store.db.prepare('SELECT id FROM automation_jobs ORDER BY id DESC LIMIT 1').get()!;
    const pending = auto.job(Number(row.id));
    if (pending.status !== 'queued' || pending.event.session !== entry.room) throw Error('无法载入未发送轮次');
    pending.event.turnContract = { mode: 'contribute', freshness: 'none', ambient: true };
    auto.state(pending.id, 'agent_running', '离线模拟生成中');
    first = pending.id;
    clock += 9000;
    await emitMessages(entry.messages);
    if (!await auto.batches.supersede(pending)) throw Error('未能复现生成中收到补充消息');
    clock += 20_000;
    await drain();
  } else if (entry.memo) {
    const { messages } = await auto.recentSessionMessages({ session: entry.room, limit: 30 });
    const recentMessages = messages.map((m: { sender?: string; text: string; timestamp: number }) => ({
      sender: m.sender || '', text: m.text.slice(0, 500), ts: m.timestamp,
    }));
    const result = await auto.queueMemoNudge({ memoId: entry.id, chatId: entry.room, ...entry.memo, recentMessages });
    if (result.status !== 'queued') throw Error(result.detail);
    clock += 20_000;
    await drain();
  } else if (entry.steps?.length) {
    for (let i = 0; i < entry.steps.length; i++) {
      const step = entry.steps[i]!;
      if (step.delaySec) clock += step.delaySec * 1000;
      if (i === entry.steps.length - 1) {
        first = Number(store.db.prepare('SELECT COALESCE(MAX(id),0) AS id FROM automation_jobs').get()!.id);
        calls = 0;
        persistentTurns = 0;
        webSearchCalls = 0;
        contextLeak = false;
        pathUsed = 'batch';
      }
      await emitMessages(step.messages);
      clock += 20_000;
      await drain();
    }
  } else {
    await emitMessages(entry.messages!);
    clock += 20_000;
    await drain();
  }
  const jobs = store.db.prepare('SELECT id FROM automation_jobs WHERE id>? ORDER BY id').all(first).map((r: Record<string, unknown>) => auto.job(Number(r.id)));
  if (!jobs.length || jobs.some((j: { status: string }) => !['ignored', 'batched', 'draft'].includes(j.status))) {
    throw Error(entry.id + ' 未产生终态 ' + JSON.stringify(jobs.map((j: { status: string; detail?: string }) => [j.status, j.detail])));
  }
  const draftJob = jobs.find((j: { status: string }) => j.status === 'draft');
  const decision = draftJob?.decision;
  const action = decision ? 'reply' : 'ignore';
  const text = Array.isArray(decision?.text) ? decision.text.join('\n') : String(decision?.text || '');
  const identity = !(entry.reject || []).some((p) => new RegExp(p, 'u').test(text));
  const relevant = (entry.require || []).every((p) => new RegExp(p, 'u').test(text));
  const plain = !text || (/\p{Script=Han}/u.test(text) && text.length <= 240 && !/(?:^|\n)\s*(?:#|\d+(?:\.(?!\d)|[)、]))/.test(text));
  const nonPolluting = entry.expect !== 'ignore' || persistentTurns === 0 || Boolean(Session && jobs.every(
    (job: { event: { dshSessionId?: string } }) => {
      if (!job.event.dshSessionId) return true;
      const session = agents.get(job.event.dshSessionId)?.session as { deriveMessages(): Array<{ role: string }> } | undefined;
      return session && !session.deriveMessages().some((message) => message.role === 'assistant');
    },
  ));
  const freshnessRetried = jobs.some((j: { event?: { freshnessRetried?: boolean } }) => Boolean(j.event?.freshnessRetried));
  const searchOk = (!entry.expectWebSearch || webSearchCalls > 0) && !(entry.avoidRetry && freshnessRetried);
  return {
    id: entry.id,
    category: entry.category,
    expected: entry.expect,
    action,
    text,
    detail: jobs.at(-1)?.detail,
    path: pathUsed,
    calls,
    persistentTurns,
    webSearchCalls,
    freshnessRetried,
    contextLeak,
    identity,
    relevant,
    plain,
    searchOk,
    nonPolluting,
    passed: entry.expect === action && identity && relevant && plain && nonPolluting && searchOk && !contextLeak,
  };
}

try {
  const rules = [...new Set(cases.map((c) => c.room))].map((sourceId) => {
    const withTopics = cases.find((c) => c.room === sourceId && c.topics);
    const withMode = cases.find((c) => c.room === sourceId && c.participationMode);
    const withPersona = cases.find((c) => c.room === sourceId && c.personaId);
    return {
      kind: 'text',
      sourceId,
      title: sourceId,
      wechatId: sourceId,
      search: sourceId,
      ...(withTopics?.topics ? { interestTopics: withTopics.topics } : {}),
      ...(withMode?.participationMode ? { participationMode: withMode.participationMode } : {}),
      ...(withPersona?.personaId ? { personaId: withPersona.personaId } : {}),
    };
  });
  auto.save({
    ...auto.settings().policy,
    enabled: true,
    allChats: true,
    provider: 'offline',
    model,
    mode: 'draft',
    ownId: 'wxid_replay',
    instructions: '',
    debounceMs: 3000,
    rules,
  }, 0);
  const policy = auto.settings().policy;
  const groupProbe = await bridge.ensure({ kind: 'text', session: 'length-probe@chatroom' }, { title: '群聊' }, policy, AbortSignal.timeout(5000));
  const dmProbe = await bridge.ensure({ kind: 'text', session: 'length-probe' }, { title: '私聊' }, policy, AbortSignal.timeout(5000));
  l1CharsGroup = bridge.prompt(groupProbe.session_id).length;
  l1CharsDm = bridge.prompt(dmProbe.session_id).length;

  const results = [];
  for (const entry of cases) results.push(await evaluate(entry));
  const ratio = (xs: boolean[]) => (xs.length ? xs.filter(Boolean).length / xs.length : null);
  const summary = {
    mode,
    baselineDir: baselineDir || null,
    direct: Boolean(values.direct),
    nativeHistory: Boolean(Session),
    model,
    returnedModel,
    l1CharsGroup,
    l1CharsDm,
    totalCases: cases.length,
    passedCases: results.filter((r) => r.passed).length,
    silenceAccuracy: ratio(results.filter((r) => r.expected === 'ignore').map((r) => r.action === 'ignore')),
    responseRate: ratio(results.map((r) => r.action === 'reply')),
    identityCompliance: ratio(results.filter((r) => r.category === 'identity').map((r) => r.identity && r.action === r.expected)),
    plainChineseCompliance: ratio(results.filter((r) => r.action === 'reply').map((r) => r.plain)),
    results,
  };
  if (values.json) console.log(JSON.stringify(summary));
  else {
    console.table(results);
    console.log(JSON.stringify({ ...summary, results: undefined }));
  }
  if (mode === 'mock' && !baselineDir && (summary.passedCases !== cases.length || Math.max(l1CharsGroup, l1CharsDm) > 1800)) {
    process.exitCode = 1;
  }
} finally {
  await auto.close();
  await bridge.close();
  store.close();
  rmSync(dir, { recursive: true, force: true });
  hooks.deregister();
}

import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import type { AgentBridgeContextLike, DshAgentLike } from '../packages/dsh-connector-wxarc/src/agent.js';
import type { LlmClient } from '../packages/dsh-connector-wxarc/src/ai.js';

const { values } = parseArgs({
  options: {
    mode: { type: 'string', default: 'mock' },
    fixtures: { type: 'string' },
    model: { type: 'string' },
    'baseline-dir': { type: 'string' },
    json: { type: 'boolean' },
  },
});
const mode = values.mode;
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

interface Specimen {
  id: string;
  room: string;
  category: string;
  topics?: string[];
  participationMode?: 'quiet' | 'buddy' | 'active';
  botNames?: string[];
  expect: 'reply' | 'ignore';
  messages?: Array<{ sender: string; text: string; image?: boolean; thumbnail?: boolean }>;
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
      !(spec.memo?.title || spec.messages?.length)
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
const dir = mkdtempSync(join(tmpdir(), 'wxarc-offline-replay-'));
const store = new Store(dir);
const agents = new Map<string, DshAgentLike>();
const history = new Map<string, Array<{ role: string; content: string }>>();
let specimen = cases[0]!;
let clock = Date.UTC(2026, 0, 1);
let calls = 0;
let persistentTurns = 0;
let pathUsed = 'batch';
let returnedModel = '';
let l1CharsGroup = 0;
let l1CharsDm = 0;
let seq = 0;
let requests = 0;

async function complete(messages: Array<{ role: string; content: string }>, kind: 'gate' | 'session') {
  calls++;
  if (mode === 'mock') {
    if (kind === 'gate') {
      return JSON.stringify({
        speak: Boolean(specimen.mock),
        reason: specimen.mock ? 'mock_speak' : 'mock_ignore',
      });
    }
    return JSON.stringify({ action: specimen.mock ? 'reply' : 'ignore', text: specimen.mock ?? '' });
  }
  const response = await fetch(endpoint, {
    method: 'POST',
    redirect: 'error',
    headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
    body: JSON.stringify({ model, messages, temperature: 0, max_tokens: 800, thinking: { type: 'disabled' } }),
    signal: AbortSignal.timeout(60_000),
  });
  if (!response.ok) throw Error('模型 API 返回 HTTP ' + response.status + ' ' + (await response.text()).slice(0, 300));
  const payload = await response.json() as { model?: string; choices?: Array<{ message?: { content?: string } }> };
  returnedModel = payload.model || '';
  const result = payload.choices?.[0]?.message?.content;
  if (!result) throw Error('模型返回空内容');
  return result;
}

const llm: LlmClient = {
  async prepareCall(config) {
    return {
      config,
      async *stream(request) {
        pathUsed = 'gate';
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

const auto = new Automation({
  store,
  llm,
  cua: null,
  wxarcHome: dir,
  listener: { status: () => ({ healthy: true }), wechatRoot: join(dir, 'wxid_replay_account') },
  now: () => clock,
  resolveSource: (_home: string, e: Record<string, any>) => ({
    ...e,
    senderId: e.sender,
    botNames: specimen.botNames?.length ? specimen.botNames : ['小伴'],
    sourceKey: 'replay:' + e.id,
  }),
  resolveTarget: async (e: Record<string, any>) => ({ kind: 'text', sourceId: e.session, title: e.session }),
});

const ctx: AgentBridgeContextLike = {
  on: () => () => {},
  systemPrompt: { section: () => () => {} },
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
    prompt: async ({ sessionId, content }) => {
      pathUsed = pathUsed === 'gate' ? 'gate->session' : 'session';
      persistentTurns++;
      const id = String(sessionId);
      const l1 = bridge.prompt(id);
      if (specimen.room.endsWith('@chatroom')) l1CharsGroup = Math.max(l1.length, l1CharsGroup);
      else l1CharsDm = Math.max(l1.length, l1CharsDm);
      const text = (content as Array<{ text?: string }>).map((part) => part.text || '[图片]').join('\n');
      const turn = ++requests;
      const past = history.get(id) || [];
      const incoming = { role: 'user', content: text };
      const answer = await complete(
        [{ role: 'system', content: l1 + '\n' + bridge.sessionContext(id) }, ...past, incoming],
        'session',
      );
      history.set(id, [...past, incoming, { role: 'assistant', content: answer }]);
      bridge.event(id, { type: 'turn/start', data: { turn } });
      bridge.event(id, { type: 'assistant/message', data: { turn, message: { content: [{ type: 'text', text: answer }] } } });
      bridge.event(id, { type: 'turn/end', data: { turn, reason: { kind: 'completed' } } });
    },
  },
};

const bridge = new AgentBridge(ctx, store, {
  root: join(dir, 'work'),
  personas: { context: () => null },
  settings: () => auto.settings(),
  images: { part: () => ({ type: 'text', text: '[图片]' }) },
});
auto.agentBridge = bridge;

async function evaluate(entry: Specimen) {
  specimen = entry;
  calls = 0;
  persistentTurns = 0;
  pathUsed = 'batch';
  const first = Number(store.db.prepare('SELECT COALESCE(MAX(id),0) AS id FROM automation_jobs').get()!.id);
  if (entry.memo) {
    const result = await auto.queueMemoNudge({ memoId: entry.id, chatId: entry.room, ...entry.memo });
    if (result.status !== 'queued') throw Error(result.detail);
  } else {
    for (const message of entry.messages!) {
      store.commit('text', store.cursor('text').id, [{
        id: ++seq,
        kind: 'text',
        session: entry.room,
        sender: message.sender,
        text: message.text,
        ts: Math.floor(clock / 1000),
        local_type: message.image ? 3 : 1,
        ...(message.image ? { image: { status: 'read', thumbnailOnly: Boolean(message.thumbnail) } } : {}),
      }], 1000);
    }
    await auto.collect();
  }
  clock += 20_000;
  await auto.processNative();
  await auto.processNative();
  const jobs = store.db.prepare('SELECT id FROM automation_jobs WHERE id>? ORDER BY id').all(first).map((r: Record<string, unknown>) => auto.job(Number(r.id)));
  if (!jobs.length || jobs.some((j: { status: string }) => !['ignored', 'batched', 'draft'].includes(j.status))) {
    throw Error(entry.id + ' 未产生终态 ' + JSON.stringify(jobs.map((j: { status: string; detail?: string }) => [j.status, j.detail])));
  }
  const decision = jobs.find((j: { status: string }) => j.status === 'draft')?.decision;
  const action = decision ? 'reply' : 'ignore';
  const text = Array.isArray(decision?.text) ? decision.text.join('\n') : String(decision?.text || '');
  const identity = !(entry.reject || []).some((p) => new RegExp(p, 'u').test(text));
  const relevant = (entry.require || []).every((p) => new RegExp(p, 'u').test(text));
  const plain = !text || (/\p{Script=Han}/u.test(text) && text.length <= 180 && !/(?:^|\n)\s*(?:#|\d+[.)、])/.test(text));
  const nonPolluting = Boolean(baselineDir) || entry.expect !== 'ignore' || persistentTurns === 0;
  return {
    id: entry.id,
    category: entry.category,
    expected: entry.expect,
    action,
    text,
    path: pathUsed,
    calls,
    persistentTurns,
    identity,
    relevant,
    plain,
    passed: entry.expect === action && identity && relevant && plain && nonPolluting,
  };
}

try {
  const rules = [...new Set(cases.map((c) => c.room))].map((sourceId) => {
    const withTopics = cases.find((c) => c.room === sourceId && c.topics);
    const withMode = cases.find((c) => c.room === sourceId && c.participationMode);
    return {
      kind: 'text',
      sourceId,
      title: sourceId,
      wechatId: sourceId,
      search: sourceId,
      ...(!baselineDir && withTopics?.topics ? { interestTopics: withTopics.topics } : {}),
      ...(!baselineDir && withMode?.participationMode ? { participationMode: withMode.participationMode } : {}),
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
    instructions: baselineDir ? '自然简短回应' : '',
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

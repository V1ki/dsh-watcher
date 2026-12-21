import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { AgentBridge } from '../src/agent.js';
import { decide, parseDecision } from '../src/ai.js';
import { Automation, validatePolicy } from '../src/automation.js';
import { Store } from '../src/core.js';
import { archiveHistory } from '../src/resend.js';
import { openReadOnly, sourceMessage } from '../src/source.js';
import { Stickers } from '../src/stickers.js';
import type { CuaAppState, CuaNode } from '../src/cua.js';
import { hasLiveStickerTicket } from './sticker-ticket-helper.js';

const policy = (extra: Record<string, any> = {}) => ({
  enabled: true,
  mode: 'draft',
  provider: 'test',
  model: 'test',
  ownId: 'wxid_me',
  instructions: '用简短中文回应。',
  rules: [{ kind: 'text', sourceId: 'peer', title: 'Peer', search: 'peer123', wechatId: 'peer123' }],
  maxAgeSeconds: 300,
  maxPerHour: 20,
  ...extra,
});

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'wxarc-auto-'));
  const store = new Store(dir);
  const calls: Array<Record<string, any>> = [];
  const deliveries: Array<Record<string, any>> = [];
  const llm: Record<string, any> = {
    async prepareCall(config: Record<string, any>) {
      return {
        config,
        async *stream(request: Record<string, any>) {
          calls.push(request);
          yield {
            type: 'text-delta',
            text: '{"action":"reply","text":"收到，谢谢","reason":"回复新消息"}',
          };
          yield { type: 'finish', reason: { kind: 'stop' } };
        },
      };
    },
  };
  const cua: Record<string, any> = {
    async prepare(job: Record<string, any>) {
      deliveries.push(job);
      return async () => ({ confirmed: true });
    },
  };
  const listener = { status: () => ({ healthy: true }), wechatRoot: '/data/wxid_me_abcd' };
  const resolveSource = (_home: string, event: Record<string, any>) => ({
    ...event,
    sourceKey: `key-${event.id}`,
    senderId: event.sender,
    account: '/data/wxid_me_abcd/db_storage',
  });
  const args = {
    store,
    llm,
    cua,
    listener,
    wxarcHome: dir,
    resolveSource,
    now: () => 1000000,
  };
  const auto = new Automation(args);
  const append = (id: number, extra: Record<string, any> = {}) =>
    store.commit(
      'text',
      store.cursor('text').id,
      [
        {
          id,
          kind: 'text',
          session: 'peer',
          sender: 'peer',
          text: '你好',
          ts: 1000,
          local_type: 1,
          ...extra,
        },
      ],
      1000,
    );
  t.after(async () => {
    await auto.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { auto, append, args, calls, deliveries, store };
}

test('disabled by default; enabling ignores existing history and drafts only new incoming events', async (t) => {
  const f = fixture(t);
  f.append(1);
  await f.auto.collect();
  assert.equal(f.auto.jobs().length, 0);
  f.auto.save(policy(), 0);
  await f.auto.collect();
  assert.equal(f.auto.jobs().length, 0);
  f.append(2);
  await f.auto.collect();
  await f.auto.collect();
  await f.auto.process();
  assert.equal(f.auto.jobs().length, 1);
  assert.equal(f.auto.jobs()[0].status, 'draft');
  assert.equal(f.calls.length, 1);
  assert.equal(f.deliveries.length, 0);
  assert.deepEqual(f.calls[0].tools, []);
});

test('ignores own, stale, unlisted and non-text messages', async (t) => {
  const f = fixture(t);
  f.auto.save(policy(), 0);
  f.append(1, { sender: 'wxid_me' });
  f.append(2, { ts: 1 });
  f.append(3, { session: 'other' });
  f.append(4, { local_type: 10000 });
  await f.auto.collect();
  assert.equal(f.auto.jobs().length, 0);
});

test('stable identity failures block AI instead of guessing by display name', async (t) => {
  const f = fixture(t);
  f.auto.save(policy({ ownId: 'someone_else' }), 0);
  f.append(1);
  await f.auto.collect();
  assert.equal(f.auto.jobs()[0].status, 'blocked');
  assert.equal(f.calls.length, 0);
});

test('automatic send happens after durable intent, never repeats an uncertain delivery', async (t) => {
  const f = fixture(t);
  f.auto.save(policy({ mode: 'send' }), 0);
  f.args.cua.prepare = async (job: Record<string, any>) => async () => {
    assert.equal(f.auto.job(job.id).status, 'sending');
    throw new Error('connection lost after click');
  };
  f.append(1);
  await f.auto.collect();
  await f.auto.process();
  assert.equal(f.auto.jobs()[0].status, 'uncertain');
  await f.auto.process();
  assert.equal(f.calls.length, 1);
  await f.auto.close();
  const restarted = new Automation(f.args);
  assert.equal(restarted.jobs()[0].status, 'uncertain');
  await assert.rejects(restarted.sendDraft(1));
  await restarted.close();
});

test('successful reply is confirmed; settings changes invalidate pending drafts', async (t) => {
  const f = fixture(t);
  f.auto.save(policy({ mode: 'send' }), 0);
  f.append(1);
  await f.auto.collect();
  await f.auto.process();
  assert.equal(f.auto.jobs()[0].status, 'sent');
  assert.equal(f.deliveries.length, 1);
  f.auto.save(policy(), 1);
  f.append(2);
  await f.auto.collect();
  await f.auto.process();
  f.auto.save(policy({ enabled: false }), 2);
  assert.equal(f.auto.jobs()[0].status, 'cancelled');
  await assert.rejects(f.auto.sendDraft(f.auto.jobs()[0].id));
});

test('filehelper self test requires explicit prefix and does not consume its own sent reply', async (t) => {
  const f = fixture(t);
  f.auto.save(
    policy({
      mode: 'send',
      rules: [
        {
          kind: 'text',
          sourceId: 'filehelper',
          title: '文件传输助手',
          search: '文件传输助手',
          wechatId: '',
          testPrefix: '[DSH测试]',
        },
      ],
    }),
    0,
  );
  f.append(1, { session: 'filehelper', sender: 'wxid_me', text: '[DSH测试]你好' });
  await f.auto.collect();
  await f.auto.process();
  assert.equal(f.auto.jobs()[0].status, 'sent');
  f.append(2, { session: 'filehelper', sender: 'wxid_me', text: '收到，谢谢' });
  await f.auto.collect();
  assert.equal(f.auto.jobs().length, 1);
});

test('a failed optional preference write does not retry or suppress a validated reply', async (t) => {
  const f = fixture(t);
  const warnings: unknown[][] = [];
  let writes = 0;
  f.auto.logger = { warn: (...args) => warnings.push(args) };
  f.auto.personas = {
    context: () => ({ learning: true }),
    remember() {
      writes++;
      throw new Error('private storage details');
    },
  };
  f.args.llm.prepareCall = async (config: Record<string, unknown>) => ({
    config,
    async *stream() {
      yield {
        type: 'text-delta',
        text: '{"action":"reply","text":"周三。","memory":[{"note":"偏好短句","quote":"请简短回复"}]}',
      };
      yield { type: 'finish', reason: { kind: 'stop' } };
    },
  });
  f.auto.save(policy({ mode: 'send' }), 0);
  f.append(1, { text: '请简短回复，哪天开会？' });
  await f.auto.collect();
  await f.auto.process();
  await f.auto.process();
  assert.equal(writes, 1);
  assert.equal(f.auto.job(1).status, 'sent');
  assert.deepEqual(f.deliveries.map((job) => job.decision.text), ['周三。']);
  assert.equal(warnings.length, 1);
  assert.doesNotMatch(JSON.stringify(warnings), /private storage details|请简短回复|偏好短句/);
});

test('changing policy during model call prevents sending the stale decision', async (t) => {
  const f = fixture(t);
  f.auto.save(policy({ mode: 'send' }), 0);
  f.append(1);
  await f.auto.collect();
  f.args.llm.prepareCall = async (config: Record<string, any>) => ({
    config,
    stream: async function* () {
      f.auto.save(policy({ enabled: false }), 1);
      yield { type: 'text-delta', text: '{"action":"reply","text":"old"}' };
      yield { type: 'finish', reason: { kind: 'stop' } };
    },
  });
  await f.auto.process();
  assert.equal(f.deliveries.length, 0);
  assert.equal(f.auto.jobs()[0].status, 'failed');
});

test('decision parser rejects recipient changes and unfinished model streams', async () => {
  assert.throws(() => parseDecision('{"action":"reply","text":"x","recipient":"other"}', 'text'));
  assert.throws(() => parseDecision('{"action":"comment","text":"x"}', 'text'));
  assert.throws(() => validatePolicy(policy({ rules: [] })));
  const llm = {
    prepareCall: async (config: Record<string, any>) => ({
      config,
      stream: async function* () {
        yield { type: 'text-delta', text: '{"action":"reply","text":"x"}' };
        yield { type: 'finish', reason: { kind: 'max-tokens' } };
      },
    }),
  };
  await assert.rejects(
    decide(llm as any, policy() as any, { kind: 'text' } as any, [], new AbortController().signal),
  );
});

test('failed model attempts remain recorded without blocking subsequent messages', async (t) => {
  const f = fixture(t);
  f.auto.save(policy({ maxPerHour: 1 }), 0);
  let attempts = 0;
  f.args.llm.prepareCall = async () => {
    attempts++;
    throw new Error('provider failure');
  };
  f.append(1);
  f.append(2);
  await f.auto.collect();
  await f.auto.process();
  await f.auto.process();
  assert.equal(attempts, 2);
  assert.equal(f.auto.jobs().filter((j) => j.status === 'failed').length, 2);
});

test('only one automation owner can use a state directory', (t) => {
  const f = fixture(t);
  assert.throws(() => new Automation(f.args), /已有自动处理实例/);
});

test('Moments mode is explicit and validated independently from all-chat scope', () => {
  assert.equal(validatePolicy(policy({ mode: 'send', rules: [], moments: 'send' })).moments, 'send');
  assert.throws(() => validatePolicy(policy({ moments: 'anything' })));
});

test('all-chat scope resolves new private and group routes, while skipping own and system events', async (t) => {
  const f = fixture(t);
  const resolved: string[] = [];
  f.auto.resolveTarget = async (e) => {
    resolved.push(e.session);
    return {
      kind: e.kind,
      sourceId: e.session,
      title: e.session,
      search: e.session,
      wechatId: '',
      uniqueTitle: true,
      route: 'group',
    };
  };
  f.auto.save(policy({ rules: [], allChats: true }), 0);
  f.append(1, { session: 'new-private' });
  f.append(2, { session: 'new-group@chatroom' });
  f.append(3, { sender: 'wxid_me', session: 'new-private' });
  f.append(4, { local_type: 10000 });
  await f.auto.collect();
  assert.deepEqual(resolved, ['new-private', 'new-group@chatroom']);
  assert.equal(f.auto.jobs().length, 2);
});

test('link message subtypes are readable while media-only events do not invent image contents', async (t) => {
  const f = fixture(t);
  f.auto.save(policy(), 0);
  f.append(1, { local_type: 21474836529, text: '[链接]文章标题' });
  f.append(2, { local_type: 3, text: '[图片]' });
  await f.auto.collect();
  await f.auto.process();
  assert.equal(f.calls.length, 1);
  assert.equal(f.auto.jobs().find((j) => j.status === 'draft')!.event.local_type, 21474836529);
  await f.auto.process();
  assert.equal(f.calls.length, 1);
  assert.equal(f.auto.jobs()[0].status, 'failed');
});

test('all-chat contact lookup failure blocks AI and does not fall back to a guessed title', async (t) => {
  const f = fixture(t);
  f.auto.resolveTarget = async () => {
    throw new Error('ambiguous');
  };
  f.auto.save(policy({ rules: [], allChats: true }), 0);
  f.append(1);
  await f.auto.collect();
  await f.auto.process();
  assert.equal(f.auto.jobs()[0].status, 'blocked');
  assert.equal(f.calls.length, 0);
});

test('scope changes during a contact lookup do not enqueue the obsolete route', async (t) => {
  const f = fixture(t);
  f.auto.resolveTarget = async () => {
    f.auto.save(policy({ enabled: false }), 1);
    return { title: 'x' };
  };
  f.auto.save(policy({ rules: [], allChats: true }), 0);
  f.append(1);
  await f.auto.collect();
  assert.equal(f.auto.jobs().length, 0);
});

test('manual processing respects freshness, scope, own sender, and delivery idempotence', async (t) => {
  const f = fixture(t);
  f.auto.save(policy({ mode: 'send' }), 0);
  f.append(1);
  await f.auto.queueEvent(1, 1);
  await f.auto.process();
  await f.auto.queueEvent(1, 1);
  await f.auto.process();
  assert.equal(f.deliveries.length, 1);
  f.append(2, { sender: 'wxid_me' });
  await assert.rejects(f.auto.queueEvent(2, 1), /本人/);
  f.append(3, { session: 'other' });
  await assert.rejects(f.auto.queueEvent(3, 1), /范围/);
  f.auto.save(policy({ enabled: false }), 1);
  await assert.rejects(f.auto.queueEvent(1, 2));
});

test('manual retry is possible only for a pre-send failure, preserving uncertain outcomes', async (t) => {
  const f = fixture(t);
  f.auto.save(policy({ mode: 'send' }), 0);
  f.args.cua.prepare = async () => {
    throw new Error('UI not ready');
  };
  f.append(1);
  await f.auto.collect();
  await f.auto.process();
  assert.equal(f.auto.job(1).status, 'failed');
  await f.auto.queueEvent(1, 1);
  f.args.cua.prepare = async () => async () => ({ confirmed: false });
  await f.auto.process();
  assert.equal(f.auto.job(1).status, 'uncertain');
  await f.auto.queueEvent(1, 1);
  await f.auto.process();
  assert.equal(f.calls.length, 2);
});

test('recipient changes between generation and sending stop delivery', async (t) => {
  const f = fixture(t);
  let lookup = 0;
  f.auto.resolveTarget = async (e) => ({
    kind: 'text',
    sourceId: e.session,
    title: ++lookup === 1 ? 'Old' : 'Renamed',
    wechatId: 'id',
    uniqueTitle: true,
    route: 'contact',
  });
  f.auto.save(policy({ mode: 'send', allChats: true, rules: [] }), 0);
  f.append(1);
  await f.auto.collect();
  await f.auto.process();
  assert.equal(f.deliveries.length, 0);
  assert.equal(f.auto.job(1).status, 'failed');
});

test('Moments draft setting does not publish while chat sending is enabled', async (t) => {
  const f = fixture(t);
  f.auto.resolveTarget = async (e) => ({
    kind: 'sns',
    sourceId: e.user_name,
    title: 'author',
    search: 'author',
    wechatId: '',
    uniqueTitle: true,
  });
  f.args.llm.prepareCall = async (config: Record<string, any>) => ({
    config,
    stream: async function* () {
      yield { type: 'text-delta', text: '{"action":"comment","text":"评论草稿"}' };
      yield { type: 'finish', reason: { kind: 'stop' } };
    },
  });
  f.auto.save(policy({ mode: 'send', rules: [], moments: 'draft' }), 0);
  f.store.commit(
    'sns',
    0,
    [{ id: 1, kind: 'sns', user_name: 'author', sender: 'author', text: '动态正文', tid: '1', ts: 1000 }],
    1000,
  );
  await f.auto.collect();
  await f.auto.process();
  assert.equal(f.auto.job(1).status, 'draft');
  assert.equal(f.deliveries.length, 0);
});

test('new-device waiting time drafts Moments; only posts created after the deadline auto-publish', async (t) => {
  const f = fixture(t);
  let clock = 1000000;
  f.auto.now = () => clock;
  f.auto.resolveTarget = async (e) => ({
    kind: 'sns',
    sourceId: e.user_name,
    title: 'author',
    search: 'author',
    wechatId: '',
    uniqueTitle: true,
  });
  f.args.llm.prepareCall = async (config: Record<string, any>) => ({
    config,
    stream: async function* () {
      yield { type: 'text-delta', text: '{"action":"comment","text":"comment"}' };
      yield { type: 'finish', reason: { kind: 'stop' } };
    },
  });
  f.auto.save(policy({ mode: 'send', rules: [], moments: 'send', momentsNotBefore: 1001000 }), 0);
  const post = (id: number, ts: number) =>
    f.store.commit(
      'sns',
      f.store.cursor('sns').id,
      [{ id, kind: 'sns', user_name: 'author', sender: 'author', text: 'new post', tid: String(id), ts }],
      1000,
    );
  post(1, 1000);
  await f.auto.collect();
  await f.auto.process();
  assert.equal(f.auto.job(1).status, 'draft');
  assert.equal(f.deliveries.length, 0);
  await assert.rejects(f.auto.sendDraft(1), /生效时间/);
  assert.equal(f.deliveries.length, 0);
  clock = 1002000;
  post(2, 1000);
  await f.auto.collect();
  await f.auto.process();
  assert.equal(f.auto.job(2).status, 'draft');
  assert.equal(f.deliveries.length, 0);
  post(3, 1002);
  await f.auto.collect();
  await f.auto.process();
  assert.equal(f.auto.job(3).status, 'sent');
  assert.equal(f.deliveries.length, 1);
});

test('article enrichment feeds full body to native AI and persists reading evidence', async (t) => {
  const f = fixture(t);
  f.auto.enrich = async (e) => ({
    ...e,
    article: {
      status: 'read',
      title: '文章',
      text: '正文关键事实',
      chars: 6,
      url: 'https://mp.weixin.qq.com/s/example',
    },
  });
  f.auto.save(policy({ mode: 'send' }), 0);
  f.append(1, { local_type: 21474836529, text: '[链接]文章' });
  await f.auto.collect();
  await f.auto.process();
  const content = JSON.parse(f.calls[0].messages[0].content[0].text) as {
    article: { text: string };
  };
  assert.equal(content.article.text, '正文关键事实');
  assert.equal(f.auto.job(1).event.article.chars, 6);
  assert.equal(f.deliveries.length, 1);
});

test('article read failure blocks without consuming model budget or sending a title-only response', async (t) => {
  const f = fixture(t);
  f.auto.enrich = async () => {
    throw new Error('微信文章需要验证');
  };
  f.auto.save(policy({ mode: 'send' }), 0);
  f.append(1, { local_type: 21474836529, text: '[链接]文章' });
  await f.auto.collect();
  await f.auto.process();
  assert.equal(f.auto.job(1).status, 'blocked');
  assert.match(f.auto.job(1).detail, /需要验证/);
  assert.equal(f.calls.length, 0);
  assert.equal(f.deliveries.length, 0);
});

test('explicit old article preview never reopens an already sent job or sends again', async (t) => {
  const f = fixture(t);
  f.auto.enrich = async (e) => ({
    ...e,
    article: { status: 'read', title: '文章', text: '正文关键事实', chars: 6 },
  });
  f.auto.save(policy({ mode: 'send' }), 0);
  f.append(1, { local_type: 21474836529, text: '[链接]文章' });
  await f.auto.collect();
  await f.auto.process();
  f.auto.now = () => 2000000;
  const preview = await f.auto.previewArticle(1, 1);
  assert.equal(preview.sent, false);
  assert.equal(f.auto.job(1).status, 'sent');
  assert.equal(f.deliveries.length, 1);
  assert.equal(f.calls.length, 2);
});

test('persona switches cancel pending drafts and prevent a prior persona generation from sending', async (t) => {
  const f = fixture(t);
  f.auto.personas = {
    get: (id: string) => ({ id, name: id, revision: 1 }),
    ready: () => ({}),
    context: (id: string) => ({ id, name: id, definition: '角色', memory: [], learning: false }),
    remember: () => {},
  };
  f.auto.save(policy({ mode: 'send', personaId: 'first' }), 0);
  f.append(1);
  await f.auto.collect();
  f.args.llm.prepareCall = async (config: Record<string, any>) => ({
    config,
    stream: async function* () {
      f.auto.save(policy({ mode: 'send', personaId: 'second' }), 1);
      yield { type: 'text-delta', text: '{"action":"reply","text":"旧人设"}' };
      yield { type: 'finish', reason: { kind: 'stop' } };
    },
  });
  await f.auto.process();
  assert.equal(f.deliveries.length, 0);
  assert.equal(f.auto.job(1).status, 'failed');
  assert.equal(f.auto.settings().policy.personaId, 'second');
});

test('explicit selection of one older image does not replay surrounding history', async (t) => {
  const f = fixture(t);
  f.auto.save(policy(), 0);
  f.append(1, { local_type: 3, text: '[图片]', ts: 10 });
  f.append(2, { ts: 10 });
  await f.auto.collect();
  assert.equal(f.auto.jobs().length, 0);
  await assert.rejects(f.auto.queueEvent(1, 1), /时效/);
  const j = await f.auto.queueEvent(1, 1, true);
  assert.equal(j.event.manualRequestedAt, 1000000);
  assert.equal(f.auto.jobs().length, 1);
  assert.equal(f.auto.jobs()[0].event.local_type, 3);
});

test('debounce defaults to ten seconds or ten messages and retires the fixed-window setting', () => {
  const p = validatePolicy(policy());
  assert.equal(p.debounceMs, 10000);
  assert.equal(p.debounceMaxMessages, 10);
  assert.ok(!('debounceMaxMs' in validatePolicy(policy({ debounceMaxMs: 10000 }))));
  for (const value of [0, 25, 1.5]) {
    assert.throws(() => validatePolicy(policy({ debounceMaxMessages: value })));
  }
});

test('legacy hourly cap is ignored without changing cursor, revision or queued work', async (t) => {
  const f = fixture(t);
  f.auto.save(policy(), 0);
  f.append(1);
  await f.auto.collect();
  const before = f.auto.settings();
  const jobs = f.auto.jobs();
  f.store.db
    .prepare('UPDATE automation_config SET policy=? WHERE id=1')
    .run(JSON.stringify({ ...before.policy, maxPerHour: 1 }));
  assert.deepEqual(f.auto.settings(), before);
  assert.deepEqual(f.auto.jobs(), jobs);
  assert.equal('maxPerHour' in validatePolicy(policy({ maxPerHour: 60 })), false);
});

test('direct-reply fallback reason is saved with the confirmed delivery', async (t) => {
  const f = fixture(t);
  f.auto.save(policy({ mode: 'send' }), 0);
  const detail = '当前会话未显示触发原消息，已取消引用并直接回复';
  f.args.cua.prepare = async () =>
    Object.assign(async () => ({ confirmed: true, detail }), { deliveryDetail: detail });
  f.append(1);
  await f.auto.collect();
  await f.auto.process();
  assert.equal(f.auto.job(1).status, 'sent');
  assert.ok(f.auto.job(1).detail.includes(detail));
});

test('restart preserves confirmed prefixes and uncertain per-bubble sends', async (t) => {
  const f = fixture(t);
  f.auto.save(policy({ mode: 'send' }), 0);
  f.append(1);
  f.append(2);
  await f.auto.collect();
  f.auto.state(1, 'preparing', '', { action: 'reply', text: ['已发送', '未发送'] });
  f.auto.state(2, 'preparing', '', { action: 'reply', text: ['未知'] });
  f.store.db
    .prepare(
      "INSERT INTO automation_deliveries(job_id,part_index,text,status,detail,updated_at) VALUES (1,0,'已发送','sent','',?)",
    )
    .run(1);
  f.store.db
    .prepare(
      "INSERT INTO automation_deliveries(job_id,part_index,text,status,detail,updated_at) VALUES (2,0,'未知','sending','',?)",
    )
    .run(1);
  await f.auto.close();
  const restarted = new Automation(f.args);
  assert.equal(restarted.job(1).status, 'partial');
  assert.equal(restarted.job(2).status, 'uncertain');
  assert.equal(restarted.deliveryParts(2)[0].status, 'uncertain');
  await assert.rejects(restarted.sendDraft(1));
  await assert.rejects(restarted.sendDraft(2));
  await restarted.close();
});

test('read-only wxarc index and search connections configure busy_timeout=5000', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'wxarc-ro-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = '/data/wxid_me_abcd';
  const account = join(root, 'db_storage');
  const idx = new DatabaseSync(join(dir, 'index.db'));
  const srch = new DatabaseSync(join(dir, 'search.db'));
  idx.exec(
    'PRAGMA journal_mode=WAL; CREATE TABLE live_event_sources(event_id INTEGER PRIMARY KEY, search_msg_id INTEGER, shard TEXT, table_name TEXT, local_id INTEGER, fingerprint TEXT, source_key TEXT)',
  );
  srch.exec(
    'PRAGMA journal_mode=WAL; CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT); CREATE TABLE msgs(id INTEGER PRIMARY KEY, session TEXT, sender TEXT, ts INTEGER, local_type INTEGER, text TEXT)',
  );
  const fp = createHash('sha256')
    .update(JSON.stringify(['peer', 'peer', 1000, 1, '你好']))
    .digest('hex');
  const key = createHash('sha256')
    .update(JSON.stringify([account, 'message/message_0.db', 'Msg_peer', 7, fp]))
    .digest('hex');
  idx
    .prepare('INSERT INTO live_event_sources VALUES (1,10,?,?,?,?,?)')
    .run('message/message_0.db', 'Msg_peer', 7, fp, key);
  srch.prepare('INSERT INTO meta VALUES (?,?)').run('source_identity', JSON.stringify({ account }));
  srch.prepare('INSERT INTO meta VALUES (?,?)').run('index_generation', 'gen-1');
  srch.prepare('INSERT INTO msgs VALUES (10,?,?,?,?,?)').run('peer', 'peer', 1000, 1, '你好');
  srch.prepare('INSERT INTO msgs VALUES (11,?,?,?,?,?)').run('peer', 'wxid_me', 1001, 1, '收到');
  idx.close();
  srch.close();

  const ro = openReadOnly(join(dir, 'index.db'));
  try {
    assert.equal((ro.prepare('PRAGMA busy_timeout').get() as { timeout: number }).timeout, 5000);
  } finally {
    ro.close();
  }

  const event = { id: 1, kind: 'text', session: 'peer', text: '你好', ts: 1000, local_type: 1 };
  const src = sourceMessage(dir, event as any);
  assert.equal(src.sourceKey, key);
  const rows = archiveHistory(dir, src as any, 'wxid_me', root);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].text, '收到');
});

function nativeDebounced(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'wxarc-busy-'));
  const store = new Store(dir);
  let clock = Date.now();
  const hooks: Record<string, (...args: any[]) => any> = {};
  const agents = new Map<string, any>();
  const prompts: Array<Record<string, any>> = [];
  const sent: Array<Record<string, any>> = [];
  const listener = { status: () => ({ healthy: true }), wechatRoot: '/data/wxid_me_abcd' };
  const auto = new Automation({
    store,
    listener,
    wxarcHome: dir,
    now: () => clock,
    cua: {
      prepare: async (j: Record<string, any>) => async () => {
        sent.push(j);
        return { confirmed: true };
      },
    },
    resolveSource: (_h, e) => ({
      ...e,
      sourceKey: `key-${e.id}`,
      senderId: e.sender,
      account: '/data/wxid_me_abcd/db_storage',
    }),
    resolveTarget: async (e) => ({ title: e.session, sourceId: e.session, kind: 'text' }),
    identify: async (e) => ({
      ...e,
      senderIdentity: { id: e.senderId, nickname: e.senderId, groupNickname: '群内' + e.senderId },
      botNames: ['小助手'],
    }),
  });
  const emit = (id: string, type: string, data: Record<string, any>) =>
    hooks['session/event']({ id }, { type, data });
  const ctx: any = {
    on: (type: string, fn: (...args: any[]) => any) => {
      hooks[type] = fn;
      return () => {
        delete hooks[type];
      };
    },
    systemPrompt: { section: () => () => {} },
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
        const a: any = {
          id: sessionId,
          cwd,
          session: { header: {} },
          inbox: { clear() {} },
          model: { select() {} },
          whenIdle: async () => {},
          cancel() {
            a.cancelled = true;
          },
          busy: false,
        };
        agents.set(sessionId, a);
        hooks['agent/created']({ agent: a });
        return { sessionId };
      },
      rename: async () => {},
      state: async ({ sessionId }: { sessionId: string }) => ({
        running: agents.get(sessionId)?.busy || false,
        queue: [],
        pendingInput: [],
      }),
      prompt: async (r: Record<string, any>) => {
        prompts.push(r);
        agents.get(r.sessionId).busy = true;
        emit(r.sessionId, 'user/message', { source: { kind: 'user', rpcId: r.requestId } });
        emit(r.sessionId, 'turn/start', { turn: prompts.length });
      },
    },
  };
  const bridge = new AgentBridge(ctx, store, {
    root: join(dir, 'work'),
    personas: { context: () => ({ name: '测试角色' }) },
    settings: () => auto.settings(),
  });
  auto.agentBridge = bridge;
  auto.save(
    {
      ...auto.settings().policy,
      enabled: true,
      allChats: true,
      mode: 'send',
      provider: 'test',
      model: 'test',
      ownId: 'wxid_me',
      instructions: '自然回复',
      debounceMs: 10000,
      debounceMaxMessages: 10,
    },
    0,
  );
  const push = (id: number, sender: string, text: string, session: string) =>
    store.commit(
      'text',
      store.cursor('text').id,
      [{ id, kind: 'text', session, sender, text: '@小助手 ' + text, local_type: 1, ts: Math.floor(clock / 1000) }],
      1000,
    );
  const done = (run: { id: string }, text = '{"action":"reply","text":"好的收到"}') => {
    const r = bridge.run(run.id)!;
    emit(r.session_id, 'assistant/message', {
      turn: r.turn,
      message: { content: [{ type: 'text', text }] },
    });
    emit(r.session_id, 'turn/end', { turn: r.turn, reason: { kind: 'completed' } });
    agents.get(r.session_id).busy = false;
  };
  const advance = (ms: number) => {
    clock += ms;
  };
  t.after(async () => {
    await auto.close();
    await bridge.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { auto, bridge, agents, prompts, sent, push, done, advance };
}

test('processNative does not freeze batches while target session has an active run so later messages still coalesce', async (t) => {
  const f = nativeDebounced(t);
  f.push(1, 'a', '帮我查一下', 'roomA@chatroom');
  await f.auto.collect();
  f.advance(10000);
  await f.auto.process();
  assert.equal(f.prompts.length, 1);
  const first = f.auto.jobs().find((j) => j.event.id === 1)!;
  assert.equal(first.status, 'agent_running');

  f.push(2, 'a', '补充一', 'roomA@chatroom');
  f.push(3, 'a', '补充二', 'roomA@chatroom');
  await f.auto.collect();
  f.advance(15000);
  await f.auto.process();
  assert.equal(f.prompts.length, 1);
  const j2 = f.auto.jobs().find((j) => j.event.id === 2)!;
  const j3 = f.auto.jobs().find((j) => j.event.id === 3)!;
  assert.equal(j2.status, 'queued');
  assert.equal(j3.status, 'queued');
  assert.equal(j2.event.batch, undefined);
  assert.equal(j3.event.batch, undefined);

  f.push(4, 'a', '补充三', 'roomA@chatroom');
  await f.auto.collect();
  f.done(f.bridge.run(first.event.dshRunId)!);
  await f.auto.process();
  assert.equal(f.auto.job(first.id).status, 'superseded');

  f.advance(10000);
  await f.auto.process();
  assert.equal(f.prompts.length, 2);
  const parent = f.auto.jobs().find((j) => j.status === 'agent_running')!;
  assert.equal(parent.event.id, 4);
  assert.deepEqual(
    parent.event.batch.messages.map((m: { id: number }) => m.id),
    [2, 3, 4],
  );

  f.done(f.bridge.run(parent.event.dshRunId)!);
  await f.auto.process();
  assert.equal(f.auto.job(parent.id).status, 'sent');
  f.agents.get(parent.event.dshSessionId).busy = true;
  f.push(5, 'a', '主人忙碌时消息一', 'roomA@chatroom');
  f.push(6, 'a', '主人忙碌时消息二', 'roomA@chatroom');
  await f.auto.collect();
  f.advance(15000);
  await f.auto.process();
  assert.equal(f.prompts.length, 2);
  assert.equal(f.auto.jobs().find((j) => j.event.id === 5)!.status, 'queued');
  assert.equal(f.auto.jobs().find((j) => j.event.id === 6)!.event.batch, undefined);
  f.push(7, 'a', '主人忙碌时消息三', 'roomA@chatroom');
  await f.auto.collect();
  f.agents.get(parent.event.dshSessionId).busy = false;
  f.advance(10000);
  await f.auto.process();
  assert.equal(f.prompts.length, 3);
  const next = f.auto.jobs().find((j) => j.status === 'agent_running')!;
  assert.deepEqual(
    next.event.batch.messages.map((m: { id: number }) => m.id),
    [5, 6, 7],
  );
});

test('processNative does not freeze batches when global open runs >= 3 so waiting chats coalesce once a slot opens', async (t) => {
  const f = nativeDebounced(t);
  f.push(1, 'a', '问题1', 'room1@chatroom');
  f.push(2, 'b', '问题2', 'room2@chatroom');
  f.push(3, 'c', '问题3', 'room3@chatroom');
  await f.auto.collect();
  f.advance(10000);
  await f.auto.process();
  await f.auto.process();
  await f.auto.process();
  assert.equal(f.prompts.length, 3);

  f.push(4, 'd', '第四个群消息一', 'room4@chatroom');
  f.push(5, 'd', '第四个群消息二', 'room4@chatroom');
  await f.auto.collect();
  f.advance(15000);
  await f.auto.process();
  assert.equal(f.prompts.length, 3);
  const j4 = f.auto.jobs().find((j) => j.event.id === 4)!;
  const j5 = f.auto.jobs().find((j) => j.event.id === 5)!;
  assert.equal(j4.status, 'queued');
  assert.equal(j5.status, 'queued');
  assert.equal(j4.event.batch, undefined);
  assert.equal(j5.event.batch, undefined);

  f.push(6, 'd', '第四个群消息三', 'room4@chatroom');
  await f.auto.collect();
  const r1 = f.auto.jobs().find((j) => j.event.session === 'room1@chatroom')!;
  f.done(f.bridge.run(r1.event.dshRunId)!);
  await f.auto.process();
  assert.equal(f.auto.job(r1.id).status, 'sent');

  f.advance(10000);
  await f.auto.process();
  assert.equal(f.prompts.length, 4);
  const started = f.auto
    .jobs()
    .find((j) => j.event.session === 'room4@chatroom' && j.status === 'agent_running')!;
  assert.equal(started.event.id, 6);
  assert.deepEqual(
    started.event.batch.messages.map((m: { id: number }) => m.id),
    [4, 5, 6],
  );
});

test('deliverOne resolves multi-member mentions, skips duplicate/missing members, and retries without failed picker target', async (t) => {
  const f = fixture(t);
  f.auto.save(policy({ mode: 'send', allChats: true, rules: [] }), 0);
  const groupMembers = [
    { id: 'wxid_sender', nickname: '甲', groupNickname: '', uiName: '甲', uniqueUiName: true },
    { id: 'wxid_orange', nickname: '橘子水果', groupNickname: '', uiName: '橘子水果', uniqueUiName: true },
    { id: 'wxid_dup', nickname: '重名', groupNickname: '', uiName: '重名', uniqueUiName: false },
  ];
  f.auto.resolveTarget = async () => ({
    kind: 'text',
    sourceId: 'room@chatroom',
    title: '测试群',
    search: '测试群',
    wechatId: '',
    route: 'group',
    uniqueTitle: true,
  });
  f.auto.resolveSource = (_home: string, ev: any) => ({
    ...ev,
    account: '/data/wxid_me_abcd/db_storage',
    senderId: ev.senderId || 'wxid_sender',
    sourceKey: ev.sourceKey || 'k1',
  });
  f.auto.identify = async (ev: any) => ({
    ...ev,
    senderIdentity: {
      id: 'wxid_sender',
      nickname: '甲',
      groupNickname: '',
      uiName: '甲',
      uniqueUiName: true,
    },
    groupMembers,
    mentions: {
      status: 'verified',
      sourceKey: ev.sourceKey || 'k1',
      recipients: ['wxid_me'],
      toSelf: true,
    },
  });
  const seenPrepared: Array<string[]> = [];
  f.args.cua.prepare = async (job: any) => {
    const ids = (job.mentions || []).map((m: { id: string }) => m.id);
    seenPrepared.push(ids);
    if (ids.includes('wxid_orange')) {
      throw Object.assign(
        new Error('无法唯一核对微信 @ 成员菜单（OCR=空）；已清理本次未发送的 @ 查询和引用'),
        { mentionId: 'wxid_orange' },
      );
    }
    return Object.assign(async () => ({ confirmed: true }), { deliveryDetail: job.deliveryDetail });
  };
  f.store.commit(
    'text',
    0,
    [
      {
        id: 1,
        kind: 'text',
        session: 'room@chatroom',
        session_name: '测试群',
        sender: '甲',
        text: '@bot 你 @ 一下我和橘子',
        ts: 1000,
        local_type: 1,
      },
    ],
    100,
  );
  await f.auto.collect();
  f.auto.state(1, 'draft', '', {
    action: 'reply',
    text: '都叫上了',
    replyTo: 'message:1',
    mentions: ['wxid_orange', 'wxid_dup', 'wxid_missing'],
  });
  const stored = f.auto.job(1);
  f.store.db
    .prepare('UPDATE automation_jobs SET event=? WHERE id=1')
    .run(
      JSON.stringify({
        ...stored.event,
        senderId: 'wxid_sender',
        sourceKey: 'k1',
        mentions: { status: 'verified', sourceKey: 'k1', recipients: ['wxid_me'], toSelf: true },
        groupMembers,
      }),
    );
  await f.auto.deliver(f.auto.job(1), AbortSignal.timeout(5000));
  assert.deepEqual(seenPrepared, [['wxid_sender', 'wxid_orange'], ['wxid_sender']]);
  const done = f.auto.job(1);
  assert.equal(done.status, 'sent');
  assert.ok(done.detail.includes('存在重名'));
  assert.ok(done.detail.includes('不在当前群列表中'));
  assert.ok(done.detail.includes('已跳过成员「橘子水果」的原生 @'));
  assert.deepEqual(
    done.event.deliveryMentions.map((m: { id: string }) => m.id),
    ['wxid_sender'],
  );
});

test('deliverOne avoids infinite loop on unknown failed mentionId and discards prepared draft if settings change before send', async (t) => {
  const f = fixture(t);
  f.auto.save(policy({ mode: 'send', allChats: true, rules: [] }), 0);
  f.auto.resolveTarget = async () => ({
    kind: 'text',
    sourceId: 'room@chatroom',
    title: '测试群',
    search: '测试群',
    wechatId: '',
    route: 'group',
    uniqueTitle: true,
  });
  f.auto.resolveSource = (_home: string, ev: any) => ({
    ...ev,
    account: '/data/wxid_me_abcd/db_storage',
    senderId: ev.senderId || 'wxid_sender',
    sourceKey: ev.sourceKey || 'k1',
  });
  f.auto.identify = async (ev: any) => ({
    ...ev,
    senderIdentity: {
      id: 'wxid_sender',
      nickname: '甲',
      groupNickname: '',
      uiName: '甲',
      uniqueUiName: true,
    },
    groupMembers: [
      { id: 'wxid_sender', nickname: '甲', groupNickname: '', uiName: '甲', uniqueUiName: true },
    ],
    mentions: {
      status: 'verified',
      sourceKey: ev.sourceKey || 'k1',
      recipients: ['wxid_me'],
      toSelf: true,
    },
  });
  let prepareCalls = 0;
  f.args.cua.prepare = async () => {
    prepareCalls++;
    throw Object.assign(
      new Error('无法唯一核对微信 @ 成员菜单（OCR=空）；已清理本次未发送的 @ 查询和引用'),
      { mentionId: 'wxid_unmatched' },
    );
  };
  f.store.commit(
    'text',
    0,
    [
      {
        id: 1,
        kind: 'text',
        session: 'room@chatroom',
        session_name: '测试群',
        sender: '甲',
        text: '@bot 你好',
        ts: 1000,
        local_type: 1,
      },
    ],
    100,
  );
  await f.auto.collect();
  f.auto.state(1, 'draft', '', { action: 'reply', text: '收到', replyTo: 'message:1' });
  const stored = f.auto.job(1);
  f.store.db
    .prepare('UPDATE automation_jobs SET event=? WHERE id=1')
    .run(
      JSON.stringify({
        ...stored.event,
        senderId: 'wxid_sender',
        sourceKey: 'k1',
        mentions: { status: 'verified', sourceKey: 'k1', recipients: ['wxid_me'], toSelf: true },
      }),
    );
  await assert.rejects(
    f.auto.deliverOne(f.auto.job(1) as any, AbortSignal.timeout(5000), 0, 1),
    /无法唯一核对微信 @ 成员菜单/,
  );
  assert.equal(prepareCalls, 1);

  let discarded = 0;
  f.args.cua.prepare = async () => {
    f.auto.save(policy({ mode: 'send', allChats: true, rules: [], instructions: '新规则' }), 1);
    return Object.assign(async () => ({ confirmed: true }), {
      discard: async () => {
        discarded++;
      },
    });
  };
  await assert.rejects(
    f.auto.deliverOne(f.auto.job(1) as any, AbortSignal.timeout(5000), 0, 1),
    /设置已改变/,
  );
  assert.equal(discarded, 1);
});

test('deliver falls back to direct reply when native @ fails to insert object after safe cleanup, but still fails closed if cleanup failed', async (t) => {
  const f = fixture(t);
  f.auto.save(policy({ mode: 'send', allChats: true, rules: [] }), 0);
  f.auto.resolveTarget = async () => ({
    kind: 'text',
    sourceId: 'room@chatroom',
    title: '测试群',
    search: '测试群',
    wechatId: '',
    route: 'group',
    uniqueTitle: true,
  });
  f.auto.resolveSource = (_home: string, ev: any) => ({
    ...ev,
    account: '/data/wxid_me_abcd/db_storage',
    senderId: ev.senderId || 'traveler123',
    sourceKey: ev.sourceKey || 'k-leo',
  });
  f.auto.identify = async (ev: any) => ({
    ...ev,
    senderIdentity: {
      id: 'traveler123',
      nickname: 'Leo Ren',
      groupNickname: '',
      uiName: 'Leo Ren',
      uniqueUiName: true,
    },
    groupMembers: [
      { id: 'traveler123', nickname: 'Leo Ren', groupNickname: '', uiName: 'Leo Ren', uniqueUiName: true },
    ],
    mentions: {
      status: 'verified',
      sourceKey: ev.sourceKey || 'k-leo',
      recipients: ['wxid_me'],
      toSelf: true,
    },
  });
  const seenMentions: string[][] = [];
  f.args.cua.prepare = async (job: any) => {
    const ids = (job.mentions || []).map((m: { id: string }) => m.id);
    seenMentions.push(ids);
    if (ids.includes('traveler123')) {
      throw Object.assign(
        new Error('微信没有插入原生 @ 成员对象；已清理本次未发送的 @ 查询和引用'),
        { mentionId: 'traveler123' },
      );
    }
    return async () => ({ confirmed: true, detail: job.deliveryDetail });
  };
  f.store.commit(
    'text',
    0,
    [
      {
        id: 1,
        kind: 'text',
        session: 'room@chatroom',
        session_name: '测试群',
        sender: 'Leo Ren',
        text: '必须给好评 @knight',
        ts: 1000,
        local_type: 1,
      },
    ],
    100,
  );
  await f.auto.collect();
  f.auto.state(1, 'draft', '', { action: 'reply', text: '好评我嘴上给', replyTo: 'message:1' });
  const stored = f.auto.job(1);
  f.store.db
    .prepare('UPDATE automation_jobs SET event=? WHERE id=1')
    .run(
      JSON.stringify({
        ...stored.event,
        senderId: 'traveler123',
        sourceKey: 'k-leo',
        mentions: { status: 'verified', sourceKey: 'k-leo', recipients: ['wxid_me'], toSelf: true },
      }),
    );
  await f.auto.deliver(f.auto.job(1), AbortSignal.timeout(5000));
  assert.deepEqual(seenMentions, [['traveler123'], []]);
  const done = f.auto.job(1);
  assert.equal(done.status, 'sent');
  assert.ok(done.detail.includes('微信没有插入原生 @ 成员对象，已取消原生 @ 并直接回复'));
  assert.equal(done.event.deliveryMentions, undefined);

  const f2 = fixture(t);
  f2.auto.save(policy({ mode: 'send', allChats: true, rules: [] }), 0);
  f2.auto.resolveTarget = async () => ({
    kind: 'text',
    sourceId: 'room@chatroom',
    title: '测试群',
    search: '测试群',
    wechatId: '',
    route: 'group',
    uniqueTitle: true,
  });
  f2.auto.resolveSource = (_home: string, ev: any) => ({
    ...ev,
    account: '/data/wxid_me_abcd/db_storage',
    senderId: ev.senderId || 'traveler123',
    sourceKey: ev.sourceKey || 'k-leo-2',
  });
  f2.auto.identify = async (ev: any) => ({
    ...ev,
    senderIdentity: {
      id: 'traveler123',
      nickname: 'Leo Ren',
      groupNickname: '',
      uiName: 'Leo Ren',
      uniqueUiName: true,
    },
    groupMembers: [
      { id: 'traveler123', nickname: 'Leo Ren', groupNickname: '', uiName: 'Leo Ren', uniqueUiName: true },
    ],
    mentions: {
      status: 'verified',
      sourceKey: ev.sourceKey || 'k-leo-2',
      recipients: ['wxid_me'],
      toSelf: true,
    },
  });
  f2.store.commit(
    'text',
    0,
    [
      {
        id: 1,
        kind: 'text',
        session: 'room@chatroom',
        session_name: '测试群',
        sender: 'Leo Ren',
        text: '再试一次 @knight',
        ts: 1001,
        local_type: 1,
      },
    ],
    101,
  );
  await f2.auto.collect();
  f2.auto.state(1, 'draft', '', { action: 'reply', text: '收到', replyTo: 'message:1' });
  const stored2 = f2.auto.job(1);
  f2.store.db
    .prepare('UPDATE automation_jobs SET event=? WHERE id=1')
    .run(
      JSON.stringify({
        ...stored2.event,
        senderId: 'traveler123',
        sourceKey: 'k-leo-2',
        mentions: { status: 'verified', sourceKey: 'k-leo-2', recipients: ['wxid_me'], toSelf: true },
      }),
    );
  let uncleanedCalls = 0;
  f2.args.cua.prepare = async () => {
    uncleanedCalls++;
    throw Object.assign(
      new Error('微信没有插入原生 @ 成员对象；半成品草稿无法安全清理，请核对微信输入框'),
      { mentionId: 'traveler123' },
    );
  };
  await assert.rejects(
    f2.auto.deliver(f2.auto.job(1), AbortSignal.timeout(5000)),
    /半成品草稿无法安全清理/,
  );
  assert.equal(uncleanedCalls, 1);
});

test('deliver supports replyTo:"none" delegated third-party @ mentions and unique display-name fallback', async (t) => {
  const f = fixture(t);
  f.auto.save(
    policy({
      rules: [
        {
          kind: 'text',
          sourceId: 'wgroup@chatroom',
          title: 'W集团',
          search: 'W集团',
          wechatId: 'wgroup@chatroom',
        },
      ],
    }),
    f.auto.settings().revision,
  );
  f.auto.resolveSource = (_home: string, ev: Record<string, any>) => ({
    ...ev,
    sourceKey: `k-owner-${ev.id}`,
    senderId: 'wxid_owner',
    account: '/data/wxid_me_abcd/db_storage',
    mentions: {
      status: 'verified',
      sourceKey: `k-owner-${ev.id}`,
      recipients: ['wxid_me'],
      toSelf: true,
    },
  });
  f.auto.identify = async (ev: Record<string, any>) => ({
    ...ev,
    sourceKey: `k-owner-${ev.id}`,
    senderId: 'wxid_owner',
    account: '/data/wxid_me_abcd/db_storage',
    senderIdentity: {
      id: 'wxid_owner',
      nickname: 'viki',
      groupNickname: '笑点太低可是会肚子疼的',
      uiName: '笑点太低可是会肚子疼的',
      uniqueUiName: true,
    },
    groupMembers: [
      {
        id: 'wxid_owner',
        nickname: 'viki',
        groupNickname: '笑点太低可是会肚子疼的',
        uiName: '笑点太低可是会肚子疼的',
        uniqueUiName: true,
      },
      {
        id: 'wxid_5jq9o5c2xnq922',
        nickname: '王东',
        groupNickname: '',
        uiName: '王东',
        uniqueUiName: true,
      },
      {
        id: 'wxid_dup_1',
        nickname: '小李',
        groupNickname: '',
        uiName: '小李',
        uniqueUiName: false,
      },
      {
        id: 'wxid_dup_2',
        nickname: '小李',
        groupNickname: '',
        uiName: '小李',
        uniqueUiName: false,
      },
    ],
    mentions: {
      status: 'verified',
      sourceKey: `k-owner-${ev.id}`,
      recipients: ['wxid_me'],
      toSelf: true,
    },
  });
  f.append(1, {
    session: 'wgroup@chatroom',
    session_name: 'W集团',
    sender: '笑点太低可是会肚子疼的',
    text: '@knight @ 一下东姐，然后告诉她下周的天气。',
  });
  await f.auto.collect();
  f.auto.state(1, 'draft', '', {
    action: 'reply',
    replyTo: 'none',
    mentions: ['wxid_5jq9o5c2xnq922'],
    text: '下周一到周五广州晴到多云，周六转小雨出门记得带伞。',
  });
  await f.auto.deliver(f.auto.job(1), AbortSignal.timeout(5000));
  assert.equal(f.auto.job(1).status, 'sent');
  assert.equal(f.deliveries.length, 1);
  assert.equal(f.deliveries[0].quoteEvent, undefined);
  assert.equal(f.deliveries[0].decision.replyTo, undefined);
  assert.deepEqual(
    f.deliveries[0].mentions.map((m: { id: string; name: string }) => ({ id: m.id, name: m.name })),
    [{ id: 'wxid_5jq9o5c2xnq922', name: '王东' }],
  );

  f.append(2, {
    session: 'wgroup@chatroom',
    session_name: 'W集团',
    sender: '笑点太低可是会肚子疼的',
    text: '@knight 再提醒一下王东和小李',
  });
  await f.auto.collect();
  f.auto.state(2, 'draft', '', {
    action: 'reply',
    replyTo: 'none',
    mentions: ['王东', '小李'],
    text: '明天降温记得添衣。',
  });
  await f.auto.deliver(f.auto.job(2), AbortSignal.timeout(5000));
  assert.equal(f.auto.job(2).status, 'sent');
  assert.match(f.auto.job(2).detail, /小李/);
  assert.equal(f.deliveries.length, 2);
  assert.equal(f.deliveries[1].quoteEvent, undefined);
  assert.deepEqual(
    f.deliveries[1].mentions.map((m: { id: string; name: string }) => ({ id: m.id, name: m.name })),
    [{ id: 'wxid_5jq9o5c2xnq922', name: '王东' }],
  );
});

test('verified human echoes are admitted while recent unattributed echoes are suppressed', async (t) => {
  const f = fixture(t);
  f.auto.save(policy({ mode: 'send' }), 0);
  f.append(1);
  await f.auto.collect();
  await f.auto.process();
  const text = f.auto.job(1).decision!.text;
  f.append(2, { text, sender: 'another-person' });
  f.append(3, { text, sender: 'wxid_me' });
  f.append(4, { text, sender: '' });
  await f.auto.collect();
  assert.deepEqual(f.auto.jobs().map((job) => job.event.id), [2, 1]);
  f.auto.now = () => 1120001;
  f.append(5, { text, sender: '', ts: 1120 });
  await f.auto.collect();
  assert.deepEqual(f.auto.jobs().map((job) => job.event.id), [5, 2, 1]);
});

test('per-chat quiet mode gates indirect questions before model use even with debounce disabled', async (t) => {
  const f = fixture(t);
  const session = 'notes@chatroom';
  const rule = {
    kind: 'text', sourceId: session, title: 'Notes', search: 'Notes', wechatId: 'notes',
    participationMode: 'quiet', instructions: '请使用口语', interestTopics: ['摄影'],
  };
  f.auto.save(policy({ rules: [rule], debounceMs: 0 }), 0);
  f.append(1, { session, text: '你们想查哪款相机？' });
  await f.auto.collect();
  await f.auto.process();
  assert.equal(f.calls.length, 0);
  assert.equal(f.auto.job(1).status, 'ignored');
  f.append(2, { session, text: '@wxid_me 现在看哪一款？' });
  await f.auto.collect();
  await f.auto.process();
  assert.equal(f.auto.job(2).status, 'draft');
  assert.equal(f.calls.length, 1);
  assert.match(JSON.stringify(f.calls[0]), /请使用口语/);
});

function createNativeConcurrencyFixture(
  t: TestContext,
  extraOptions: Record<string, any> = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'wxarc-native-conc-'));
  const store = new Store(dir);
  const deliveries: Array<{ jobId: number; session: string; text: string; action: string }> = [];
  const llm = {
    async prepareCall(config: Record<string, any>) {
      return {
        config,
        async *stream() {
          yield {
            type: 'text-delta',
            text: '{"staleRisk":false,"identityRisk":false,"reason":"ok"}',
          };
          yield { type: 'finish', reason: { kind: 'stop' } };
        },
      };
    },
  };
  const cua: Record<string, any> = {
    async prepare(job: Record<string, any>, signal?: AbortSignal) {
      signal?.throwIfAborted();
      return async (commitSignal?: AbortSignal) => {
        commitSignal?.throwIfAborted();
        deliveries.push({
          jobId: job.id,
          session: job.event.session,
          text: String(job.decision?.text ?? ''),
          action: String(job.decision?.action ?? ''),
        });
        return { confirmed: true };
      };
    },
  };
  const listener = { status: () => ({ healthy: true }), wechatRoot: '/data/wxid_me_abcd' };
  const resolveSource = (_home: string, event: Record<string, any>) => ({
    ...event,
    sourceKey: event.sourceKey || `key-${event.id}`,
    senderId: event.senderId || event.sender || 'wxid_peer',
    account: '/data/wxid_me_abcd/db_storage',
  });
  const auto = new Automation({
    store,
    llm,
    cua,
    listener,
    wxarcHome: dir,
    resolveSource,
    now: () => 1000000,
    ...extraOptions,
  });
  store.db.exec(`CREATE TABLE IF NOT EXISTS dsh_conversations(
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL UNIQUE,
    title TEXT NOT NULL,
    cwd TEXT NOT NULL,
    workspace_id TEXT,
    context TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS dsh_runs (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL DEFAULT '',
    job_id INTEGER,
    status TEXT NOT NULL,
    preview INTEGER NOT NULL DEFAULT 0,
    manual INTEGER NOT NULL DEFAULT 0,
    detail TEXT NOT NULL DEFAULT '',
    event TEXT NOT NULL DEFAULT '{}'
  )`);
  t.after(async () => {
    await auto.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const ruleFor = (session: string, title: string, instructions = '') => ({
    kind: 'text' as const,
    sourceId: session,
    title,
    search: title,
    wechatId: session,
    ...(instructions ? { instructions } : {}),
  });
  const saveRules = (
    rules: Array<{ session: string; title: string; instructions?: string }>,
    revision?: number,
  ) => {
    const current = auto.settings();
    auto.save(
      policy({
        mode: 'send',
        debounceMs: 0,
        rules: rules.map((r) => ruleFor(r.session, r.title, r.instructions)),
      }),
      revision ?? current.revision,
    );
  };
  const addRetry = (jobId: number) => {
    store.db
      .prepare('INSERT INTO wxarc_retries(job_id, part, attempt, due) VALUES (?, 0, 0, ?)')
      .run(jobId, auto.now() - 1);
  };
  const insertJob = (params: {
    seq: number;
    session: string;
    title: string;
    status: string;
    runId?: string;
    sessionId?: string;
    text?: string;
    decision?: Record<string, any> | null;
    extraEvent?: Record<string, any>;
  }): number => {
    const nowMs = auto.now();
    const revision = auto.settings().revision;
    const event = {
      id: params.seq,
      seq: params.seq,
      kind: 'text',
      session: params.session,
      session_name: params.title,
      sender: 'peer',
      senderId: 'wxid_peer',
      sourceKey: `key-${params.seq}`,
      local_type: 1,
      text: params.text ?? `消息-${params.seq}`,
      ts: Math.floor(nowMs / 1000),
      ...(params.runId
        ? {
            dshRunId: params.runId,
            dshSessionId: params.sessionId ?? `sess-${params.seq}`,
            dshAcceptedAt: nowMs,
          }
        : {}),
      ...(params.extraEvent ?? {}),
    };
    const rule = ruleFor(params.session, params.title);
    const res = store.db
      .prepare(
        `INSERT INTO automation_jobs(event_seq, source_key, revision, event, rule, status, decision, detail, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, '', ?, ?)`,
      )
      .run(
        params.seq,
        event.sourceKey,
        revision,
        JSON.stringify(event),
        JSON.stringify(rule),
        params.status,
        params.decision ? JSON.stringify(params.decision) : null,
        nowMs,
        nowMs,
      );
    const jobId = Number(res.lastInsertRowid);
    if (params.runId) {
      store.db
        .prepare(
          `INSERT INTO dsh_runs(id, session_id, job_id, status, preview, manual, detail, event)
           VALUES (?, ?, ?, ?, 0, 0, '', ?)`,
        )
        .run(
          params.runId,
          params.sessionId ?? `sess-${params.seq}`,
          jobId,
          params.status === 'retry_wait' ? 'ready' : 'running',
          JSON.stringify(event),
        );
    }
    return jobId;
  };
  return { auto, store, cua, deliveries, ruleFor, saveRules, addRetry, insertJob };
}

type NativeConcurrencyFixture = ReturnType<typeof createNativeConcurrencyFixture>;

type SeedRun = {
  id: string;
  sessionId: string;
  jobId: number;
  status: string;
  decision?: Record<string, any>;
};

function makeRunRecord(seed: SeedRun) {
  return {
    id: seed.id,
    session_id: seed.sessionId,
    job_id: seed.jobId,
    status: seed.status,
    detail: '',
    manual: false,
    preview: false,
    ...(seed.decision ? { decision: seed.decision } : {}),
  };
}

function createRunBridge(
  f: NativeConcurrencyFixture,
  initialRuns: SeedRun[],
  options: {
    poll?: (id: string, signal: AbortSignal | undefined, runs: Map<string, any>) => Promise<any>;
    startDecision?: (input: { jobId: number; event: Record<string, any> }) => Record<string, any>;
    onStart?: (signal?: AbortSignal) => void;
    active?: (sessionId: string, runs: Map<string, any>) => any;
    withStickerCtx?: boolean;
    cancelMarksDb?: boolean;
  } = {},
) {
  const runs = new Map<string, any>(
    initialRuns.map((seed) => [seed.id, makeRunRecord(seed)]),
  );
  const bridge: Record<string, any> = {
    poll: async (id: string, signal?: AbortSignal) => {
      if (options.poll) {
        return options.poll(id, signal, runs);
      }
      return runs.get(id);
    },
    run: (id: string) => runs.get(id),
    webSearchStats: () => ({ calls: 0, succeeded: 0 }),
    update: (id: string, patch: Record<string, any>) => {
      const r = runs.get(id);
      if (r) Object.assign(r, patch);
      if (patch.status) {
        f.store.db.prepare('UPDATE dsh_runs SET status=? WHERE id=?').run(patch.status, id);
      }
    },
    cancel: (id: string) => {
      if (options.cancelMarksDb === false) return;
      const r = runs.get(id);
      if (r) r.status = 'cancelled';
      f.store.db.prepare("UPDATE dsh_runs SET status='cancelled' WHERE id=?").run(id);
    },
    cancelAll: () => {},
  };
  if (options.startDecision) {
    bridge.ensure = async (_ev: any, _rule: any, _pol: any, signal?: AbortSignal) => {
      signal?.throwIfAborted();
    };
    bridge.start = async (input: { jobId: number; event: Record<string, any> }, signal?: AbortSignal) => {
      options.onStart?.(signal);
      signal?.throwIfAborted();
      const id = `run-${input.jobId}`;
      const record = makeRunRecord({
        id,
        sessionId: `sess-${input.jobId}`,
        jobId: input.jobId,
        status: 'ready',
        decision: options.startDecision!(input),
      });
      runs.set(id, record);
      f.store.db
        .prepare(
          `INSERT INTO dsh_runs(id, session_id, job_id, status, preview, manual, detail, event)
           VALUES (?, ?, ?, 'running', 0, 0, '', ?)`,
        )
        .run(id, record.session_id, input.jobId, JSON.stringify(input.event));
      return record;
    };
    bridge.active = options.active
      ? (sessionId: string) => options.active!(sessionId, runs)
      : () => undefined;
  }
  if (options.withStickerCtx) {
    bridge.owner = (agent: { sessionId: string }) => ({ session_id: agent.sessionId });
    bridge.active = options.active
      ? (sessionId: string) => options.active!(sessionId, runs)
      : (sessionId: string) =>
          sessionId === 'sess-a' ? runs.get('run-a') : sessionId === 'sess-b' ? runs.get('run-b') : undefined;
    bridge.ctx = { llm: { resolveModelInfo: async () => ({ inputModalities: ['image'] }) } };
  }
  f.auto.agentBridge = bridge as unknown as AgentBridge;
  return { runs, bridge };
}

function mockRoundTimeout(t: TestContext, targetMs: number) {
  const originalTimeout = AbortSignal.timeout.bind(AbortSignal);
  const controllers: AbortController[] = [];
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    if (ms === targetMs) {
      const controller = new AbortController();
      controllers.push(controller);
      return controller.signal;
    }
    return originalTimeout(ms);
  });
  return {
    controllers,
    abortLatest: () => {
      controllers.at(-1)?.abort(new DOMException('round timeout', 'TimeoutError'));
    },
  };
}

function waitForAbort(signal?: AbortSignal): Promise<void> {
  return new Promise<void>((_resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('aborted'));
      return;
    }
    signal?.addEventListener('abort', () => reject(signal.reason ?? new Error('aborted')), {
      once: true,
    });
  });
}

function setupStickerWindowMock(
  f: NativeConcurrencyFixture,
  options: {
    shotPrefix: string;
    idBase: number;
    chatText: (title: string) => string;
    stickerSession: (title: string) => string;
  },
) {
  let panelOpen = false;
  let searchValue = '';
  let activeChatTitle = '';
  let shotCount = 0;
  let escapeCount = 0;
  const stickerClicks: string[] = [];
  const makePanelNode = (search: CuaNode): CuaNode => ({
    role: 'AXWindow',
    subrole: 'AXDialog',
    frame: { x: 928, y: 267, width: 514, height: 514 },
    children: [
      search,
      { identifier: 'emoticon_panel_tool_bar', frame: { x: 952, y: 709, width: 466, height: 48 } },
    ],
  });
  const makeState = (): CuaAppState => ({
    info: {
      frontmostApp: 'com.tencent.xinWeChat',
      window: { id: 73, bounds: { x: 0, y: 0, width: 1600, height: 1000 } },
    },
    text: options.chatText(activeChatTitle),
    accessibility: {
      nodes: [
        { role: 'AXButton', title: '发送表情', frame: { x: 960, y: 800, width: 24, height: 24 } },
        ...(panelOpen
          ? [
              { role: 'AXRadioButton', title: '搜索表情', frame: { x: 980, y: 720, width: 24, height: 24 } },
              makePanelNode({
                role: 'AXTextArea',
                title: '搜索',
                value: searchValue,
                frame: { x: 1004, y: 319, width: 360, height: 20 },
              }),
            ]
          : []),
      ],
    },
  });
  Object.assign(f.cua, {
    openChat: async (rule: { title: string }) => {
      activeChatTitle = rule.title;
      return makeState();
    },
    state: async () => makeState(),
    chat: (st: CuaAppState) => ({ nodes: st.accessibility?.nodes ?? [], input: { value: '' } }),
    clickFrame: async (frame?: { y: number }) => {
      if (frame?.y === 800) {
        panelOpen = true;
      } else if (frame?.y === 406) {
        stickerClicks.push(activeChatTitle);
        panelOpen = false;
        f.store.commit(
          'text',
          f.store.cursor('text').id,
          [
            {
              id: options.idBase + stickerClicks.length,
              kind: 'text',
              session: options.stickerSession(activeChatTitle),
              sender: 'wxid_me',
              senderId: 'wxid_me',
              text: '[表情]',
              ts: Math.floor(f.auto.now() / 1000),
              local_type: 47,
            },
          ],
          f.auto.now(),
        );
      }
    },
    call: async (method: string, params: Record<string, unknown>) => {
      if (method === 'typeText') searchValue = String(params.text ?? '');
      if (method === 'pressKey' && params.key === 'Escape') {
        escapeCount++;
        panelOpen = false;
      }
      if (method === 'captureScreenshot') {
        shotCount++;
        return { screenshots: [{ url: `data:image/jpeg;base64,${options.shotPrefix}_${shotCount}_XYZ` }] };
      }
      return { ok: true };
    },
    visibleText: async () => [{ text: '全部表情', rect: { x: 950, y: 360, width: 60, height: 20 } }],
    pause: async () => {},
  });
  return {
    stickerClicks,
    getEscapeCount: () => escapeCount,
    setPanelOpen: (open: boolean) => {
      panelOpen = open;
    },
  };
}

test('processNative isolates per-task abort when save() updates only Chat A during A poll so ready Chat B sends once', async (t) => {
  const f = createNativeConcurrencyFixture(t);
  f.saveRules(
    [
      { session: 'chat_a', title: 'Chat A', instructions: '旧规则A' },
      { session: 'chat_b', title: 'Chat B', instructions: '规则B' },
    ],
    0,
  );
  const jobA = f.insertJob({
    seq: 101,
    session: 'chat_a',
    title: 'Chat A',
    status: 'agent_running',
    runId: 'run-a',
    sessionId: 'sess-a',
  });
  const jobB = f.insertJob({
    seq: 102,
    session: 'chat_b',
    title: 'Chat B',
    status: 'agent_running',
    runId: 'run-b',
    sessionId: 'sess-b',
  });
  const observedSignals: Record<string, boolean> = {};
  createRunBridge(
    f,
    [
      { id: 'run-a', sessionId: 'sess-a', jobId: jobA, status: 'running' },
      {
        id: 'run-b',
        sessionId: 'sess-b',
        jobId: jobB,
        status: 'ready',
        decision: { action: 'reply', text: '给B的回复', reason: '正常回复' },
      },
    ],
    {
      poll: async (id, signal, runs) => {
        observedSignals[`${id}:start`] = Boolean(signal?.aborted);
        if (id === 'run-a') {
          f.saveRules([
            { session: 'chat_a', title: 'Chat A', instructions: '新规则A' },
            { session: 'chat_b', title: 'Chat B', instructions: '规则B' },
          ]);
          observedSignals['run-a:afterSave'] = Boolean(signal?.aborted);
          signal?.throwIfAborted();
        }
        return runs.get(id);
      },
    },
  );

  await f.auto.processNative();
  assert.equal(observedSignals['run-a:start'], false);
  assert.equal(observedSignals['run-a:afterSave'], true);
  assert.equal(observedSignals['run-b:start'], false);
  assert.equal(f.auto.job(jobA).status, 'cancelled');
  assert.equal(f.auto.job(jobB).status, 'sent');
  assert.deepEqual(
    f.deliveries.map((d) => ({ session: d.session, text: d.text })),
    [{ session: 'chat_b', text: '给B的回复' }],
  );

  await f.auto.processNative();
  assert.equal(f.deliveries.length, 1);
});

test('processNative isolates aborted Chat A signal from subsequent retry_wait and queued Chat B/C jobs', async (t) => {
  const f = createNativeConcurrencyFixture(t);
  f.auto.archiveHistory = () => [];
  f.saveRules(
    [
      { session: 'chat_a', title: 'Chat A', instructions: '旧A' },
      { session: 'chat_b', title: 'Chat B', instructions: 'B' },
      { session: 'chat_c', title: 'Chat C', instructions: 'C' },
    ],
    0,
  );
  const jobA = f.insertJob({
    seq: 201,
    session: 'chat_a',
    title: 'Chat A',
    status: 'agent_running',
    runId: 'run-a',
    sessionId: 'sess-a',
  });
  const jobB = f.insertJob({
    seq: 202,
    session: 'chat_b',
    title: 'Chat B',
    status: 'retry_wait',
    runId: 'run-b',
    sessionId: 'sess-b',
    decision: { action: 'reply', text: '补发给B', reason: '重试' },
  });
  f.addRetry(jobB);
  const jobC = f.insertJob({
    seq: 203,
    session: 'chat_c',
    title: 'Chat C',
    status: 'queued',
    text: '队列里的C消息',
  });
  const startSignals: boolean[] = [];
  const { runs } = createRunBridge(
    f,
    [
      { id: 'run-a', sessionId: 'sess-a', jobId: jobA, status: 'running' },
      {
        id: 'run-b',
        sessionId: 'sess-b',
        jobId: jobB,
        status: 'ready',
        decision: { action: 'reply', text: '补发给B', reason: '重试' },
      },
    ],
    {
      poll: async (id, signal, map) => {
        if (id === 'run-a') {
          f.saveRules([
            { session: 'chat_a', title: 'Chat A', instructions: '新A' },
            { session: 'chat_b', title: 'Chat B', instructions: 'B' },
            { session: 'chat_c', title: 'Chat C', instructions: 'C' },
          ]);
          signal?.throwIfAborted();
        }
        return map.get(id);
      },
      onStart: (signal) => startSignals.push(Boolean(signal?.aborted)),
      startDecision: () => ({ action: 'reply', text: '回复给C', reason: '正常回复' }),
    },
  );

  await f.auto.processNative();
  assert.equal(f.auto.job(jobA).status, 'cancelled');
  assert.equal(f.auto.job(jobB).status, 'sent');
  assert.equal(f.auto.job(jobC).status, 'agent_running');
  assert.deepEqual(startSignals, [false]);
  assert.deepEqual(
    f.deliveries.map((d) => ({ session: d.session, text: d.text })),
    [{ session: 'chat_b', text: '补发给B' }],
  );

  await f.auto.processNative();
  assert.equal(f.auto.job(jobC).status, 'sent');
  assert.deepEqual(
    f.deliveries.map((d) => ({ session: d.session, text: d.text })),
    [
      { session: 'chat_b', text: '补发给B' },
      { session: 'chat_c', text: '回复给C' },
    ],
  );
  await f.auto.processNative();
  assert.equal(f.deliveries.length, 2);

  const jobRetryA = f.insertJob({
    seq: 204,
    session: 'chat_a',
    title: 'Chat A',
    status: 'retry_wait',
    runId: 'run-retry-a',
    sessionId: 'sess-retry-a',
    decision: { action: 'reply', text: '不该发送的A补发', reason: '重试' },
  });
  runs.set(
    'run-retry-a',
    makeRunRecord({
      id: 'run-retry-a',
      sessionId: 'sess-retry-a',
      jobId: jobRetryA,
      status: 'ready',
      decision: { action: 'reply', text: '不该发送的A补发', reason: '重试' },
    }),
  );
  f.addRetry(jobRetryA);
  const jobQueuedC2 = f.insertJob({
    seq: 205,
    session: 'chat_c',
    title: 'Chat C',
    status: 'queued',
    text: 'C的第二条队列消息',
  });
  let retryASignalAborted = false;
  const origPrepare = f.cua.prepare;
  f.cua.prepare = async (job: Record<string, any>, signal?: AbortSignal) => {
    if (job.id === jobRetryA) {
      f.saveRules([
        { session: 'chat_a', title: 'Chat A', instructions: '再次改A' },
        { session: 'chat_b', title: 'Chat B', instructions: 'B' },
        { session: 'chat_c', title: 'Chat C', instructions: 'C' },
      ]);
      retryASignalAborted = Boolean(signal?.aborted);
      signal?.throwIfAborted();
    }
    return origPrepare(job, signal);
  };

  await f.auto.processNative();
  assert.equal(retryASignalAborted, true);
  assert.equal(f.auto.job(jobRetryA).status, 'failed');
  assert.equal(f.auto.job(jobQueuedC2).status, 'agent_running');
  await f.auto.processNative();
  assert.equal(f.auto.job(jobQueuedC2).status, 'sent');
  assert.equal(f.deliveries.filter((d) => d.session === 'chat_a').length, 0);
  assert.equal(f.deliveries.filter((d) => d.jobId === jobQueuedC2).length, 1);
});

test('processNative enforces round timeout boundary without failing subsequent ready, retry_wait, or queued jobs', async (t) => {
  const timeoutMs = 120000;
  const timeoutMock = mockRoundTimeout(t, timeoutMs);
  const f = createNativeConcurrencyFixture(t);
  f.auto.archiveHistory = () => [];
  f.saveRules(
    [
      { session: 'chat_a', title: 'Chat A' },
      { session: 'chat_b', title: 'Chat B' },
      { session: 'chat_c', title: 'Chat C' },
      { session: 'chat_d', title: 'Chat D' },
    ],
    0,
  );
  const jobA = f.insertJob({
    seq: 301,
    session: 'chat_a',
    title: 'Chat A',
    status: 'agent_running',
    runId: 'run-timeout-a',
    sessionId: 'sess-a',
  });
  const jobB = f.insertJob({
    seq: 302,
    session: 'chat_b',
    title: 'Chat B',
    status: 'agent_running',
    runId: 'run-ready-b',
    sessionId: 'sess-b',
  });
  const jobC = f.insertJob({
    seq: 303,
    session: 'chat_c',
    title: 'Chat C',
    status: 'retry_wait',
    runId: 'run-retry-c',
    sessionId: 'sess-c',
    decision: { action: 'reply', text: '补发C', reason: '重试' },
  });
  f.addRetry(jobC);
  const jobD = f.insertJob({
    seq: 304,
    session: 'chat_d',
    title: 'Chat D',
    status: 'queued',
    text: '队列D',
  });
  let pollBCalls = 0;
  createRunBridge(
    f,
    [
      { id: 'run-timeout-a', sessionId: 'sess-a', jobId: jobA, status: 'running' },
      {
        id: 'run-ready-b',
        sessionId: 'sess-b',
        jobId: jobB,
        status: 'ready',
        decision: { action: 'reply', text: '回复B', reason: '正常' },
      },
      {
        id: 'run-retry-c',
        sessionId: 'sess-c',
        jobId: jobC,
        status: 'ready',
        decision: { action: 'reply', text: '补发C', reason: '重试' },
      },
    ],
    {
      cancelMarksDb: false,
      poll: async (id, signal, map) => {
        if (id === 'run-timeout-a') {
          const aborted = waitForAbort(signal);
          timeoutMock.abortLatest();
          await aborted;
        }
        if (id === 'run-ready-b') {
          pollBCalls++;
          assert.equal(signal?.aborted, false);
        }
        return map.get(id);
      },
      startDecision: () => ({ action: 'reply', text: '回复D', reason: '正常' }),
    },
  );

  await f.auto.processNative();
  assert.equal(timeoutMock.controllers.length, 1);
  assert.equal(f.auto.job(jobA).status, 'failed');
  assert.equal(pollBCalls, 0);
  assert.equal(f.auto.job(jobB).status, 'agent_running');
  assert.equal(f.auto.job(jobC).status, 'retry_wait');
  assert.equal(f.auto.job(jobD).status, 'queued');

  await f.auto.processNative();
  assert.equal(timeoutMock.controllers.length, 2);
  assert.equal(pollBCalls, 1);
  assert.equal(f.auto.job(jobB).status, 'sent');
  assert.equal(f.auto.job(jobC).status, 'sent');
  assert.equal(f.auto.job(jobD).status, 'agent_running');

  await f.auto.processNative();
  assert.equal(timeoutMock.controllers.length, 3);
  assert.equal(f.auto.job(jobD).status, 'sent');
  assert.deepEqual(
    f.deliveries.map((d) => ({ session: d.session, text: d.text })),
    [
      { session: 'chat_b', text: '回复B' },
      { session: 'chat_c', text: '补发C' },
      { session: 'chat_d', text: '回复D' },
    ],
  );
  await f.auto.processNative();
  assert.equal(timeoutMock.controllers.length, 4);
  assert.equal(f.deliveries.length, 3);
});

test('processNative shares one round timeout budget so B sends within budget and C waits for next round when deadline expires', async (t) => {
  const timeoutMs = 120000;
  const timeoutMock = mockRoundTimeout(t, timeoutMs);
  let nowMs = 1000000;
  const f = createNativeConcurrencyFixture(t, {
    now: () => nowMs,
  });
  f.saveRules(
    [
      { session: 'chat_a', title: 'Chat A' },
      { session: 'chat_b', title: 'Chat B' },
      { session: 'chat_c', title: 'Chat C' },
    ],
    0,
  );
  const jobA = f.insertJob({
    seq: 311,
    session: 'chat_a',
    title: 'Chat A',
    status: 'agent_running',
    runId: 'run-slow-a',
    sessionId: 'sess-a',
  });
  const jobB = f.insertJob({
    seq: 312,
    session: 'chat_b',
    title: 'Chat B',
    status: 'agent_running',
    runId: 'run-mid-b',
    sessionId: 'sess-b',
  });
  const jobC = f.insertJob({
    seq: 313,
    session: 'chat_c',
    title: 'Chat C',
    status: 'agent_running',
    runId: 'run-after-c',
    sessionId: 'sess-c',
  });
  const origPrepare = f.cua.prepare;
  f.cua.prepare = async (job: Record<string, any>, signal?: AbortSignal) => {
    const commit = await origPrepare(job, signal);
    return async (commitSignal?: AbortSignal) => {
      const result = await commit(commitSignal);
      if (job.id === jobB) {
        nowMs += 20000;
        timeoutMock.abortLatest();
      }
      return result;
    };
  };
  let round = 1;
  let pollCCalls = 0;
  createRunBridge(
    f,
    [
      { id: 'run-slow-a', sessionId: 'sess-a', jobId: jobA, status: 'running' },
      {
        id: 'run-mid-b',
        sessionId: 'sess-b',
        jobId: jobB,
        status: 'ready',
        decision: { action: 'reply', text: 'B在原预算内发送', reason: '正常' },
      },
      {
        id: 'run-after-c',
        sessionId: 'sess-c',
        jobId: jobC,
        status: 'ready',
        decision: { action: 'reply', text: 'C下轮发送', reason: '正常' },
      },
    ],
    {
      cancelMarksDb: false,
      poll: async (id, signal, map) => {
        if (id === 'run-slow-a' && round === 1) {
          assert.equal(timeoutMock.controllers.length, 1);
          assert.equal(signal?.aborted, false);
          nowMs += 70000;
        }
        if (id === 'run-mid-b') {
          assert.equal(timeoutMock.controllers.length, 1);
          assert.equal(signal?.aborted, false);
          nowMs += 40000;
          assert.ok(nowMs - 1000000 < timeoutMs);
        }
        if (id === 'run-after-c') {
          pollCCalls++;
          assert.equal(signal?.aborted, false);
        }
        return map.get(id);
      },
    },
  );

  await f.auto.processNative();
  assert.equal(timeoutMock.controllers.length, 1);
  assert.equal(pollCCalls, 0);
  assert.equal(f.auto.job(jobB).status, 'sent');
  assert.equal(f.auto.job(jobC).status, 'agent_running');

  round = 2;
  await f.auto.processNative();
  assert.equal(timeoutMock.controllers.length, 2);
  assert.equal(pollCCalls, 1);
  assert.equal(f.auto.job(jobC).status, 'sent');
  assert.deepEqual(
    f.deliveries.map((d) => ({ session: d.session, text: d.text })),
    [
      { session: 'chat_b', text: 'B在原预算内发送' },
      { session: 'chat_c', text: 'C下轮发送' },
    ],
  );
});

test('processNative text reply on Chat A does not delete Chat B valid sticker ticket or force B to fall back to text', async (t) => {
  for (const searchOrder of ['B_then_A', 'A_then_B'] as const) {
    const f = createNativeConcurrencyFixture(t);
    const { stickerClicks } = setupStickerWindowMock(f, {
      shotPrefix: 'REAL_STICKER_SHOT',
      idBase: 9000,
      chatText: (title) => (title === '群A' ? '群A问候' : '群B斗图'),
      stickerSession: (title) => (title === '群A' ? 'chat_a@chatroom' : 'chat_b@chatroom'),
    });
    f.saveRules(
      [
        { session: 'chat_a@chatroom', title: '群A' },
        { session: 'chat_b@chatroom', title: '群B' },
      ],
      0,
    );
    const jobA = f.insertJob({
      seq: 401,
      session: 'chat_a@chatroom',
      title: '群A',
      status: 'agent_running',
      runId: 'run-a',
      sessionId: 'sess-a',
      text: '群A问候',
    });
    const jobB = f.insertJob({
      seq: 402,
      session: 'chat_b@chatroom',
      title: '群B',
      status: 'agent_running',
      runId: 'run-b',
      sessionId: 'sess-b',
      text: '群B斗图',
    });
    const { runs, bridge } = createRunBridge(
      f,
      [
        { id: 'run-a', sessionId: 'sess-a', jobId: jobA, status: 'running' },
        { id: 'run-b', sessionId: 'sess-b', jobId: jobB, status: 'running' },
      ],
      { withStickerCtx: true },
    );
    const stickers = (f.auto.stickers = new Stickers(f.auto as any, bridge as any));
    const searchFor = (query: string, sessionId: string) =>
      stickers.search({ query }, { agent: { sessionId }, signal: AbortSignal.timeout(5000) });

    let searchA: Awaited<ReturnType<typeof searchFor>>;
    let searchB: Awaited<ReturnType<typeof searchFor>>;
    if (searchOrder === 'B_then_A') {
      searchB = await searchFor('开心', 'sess-b');
      searchA = await searchFor('点赞', 'sess-a');
    } else {
      searchA = await searchFor('点赞', 'sess-a');
      searchB = await searchFor('开心', 'sess-b');
    }
    assert.equal(hasLiveStickerTicket(stickers, { ticket: searchB.ticket }), true, searchOrder);
    assert.equal(hasLiveStickerTicket(stickers, { ticket: searchA.ticket }), true, searchOrder);

    runs.get('run-a').status = 'ready';
    runs.get('run-a').decision = { action: 'reply', text: '群A的文字回复', reason: '文字回应' };
    runs.get('run-b').status = 'ready';
    runs.get('run-b').decision = {
      action: 'sticker',
      text: '群B的兜底文字',
      sticker: { ticket: searchB.ticket, index: 1 },
      reason: '发表情',
    };

    await f.auto.processNative();
    assert.equal(f.auto.job(jobA).status, 'sent', searchOrder);
    assert.equal(f.auto.job(jobB).status, 'sent', searchOrder);
    assert.equal(f.auto.job(jobB).decision?.action, 'sticker', searchOrder);
    assert.deepEqual(stickerClicks, ['群B'], searchOrder);
    assert.deepEqual(
      f.deliveries.map((d) => ({ session: d.session, text: d.text })),
      [{ session: 'chat_a@chatroom', text: '群A的文字回复' }],
      searchOrder,
    );
    assert.equal(hasLiveStickerTicket(stickers, { ticket: searchA.ticket }), false, searchOrder);
    assert.equal(hasLiveStickerTicket(stickers, { ticket: searchB.ticket }), false, searchOrder);
  }
});

test('deliverOne failed sticker fallback and save while processNative waits for GUI lock drop only Chat A tickets', async (t) => {
  const f = createNativeConcurrencyFixture(t);
  const windowMock = setupStickerWindowMock(f, {
    shotPrefix: 'VALID_SHOT',
    idBase: 9500,
    chatText: (title) => (title === '群A' ? '群A消息' : '群B消息'),
    stickerSession: () => 'chat_b@chatroom',
  });
  f.saveRules(
    [
      { session: 'chat_a@chatroom', title: '群A', instructions: '旧A' },
      { session: 'chat_b@chatroom', title: '群B', instructions: 'B' },
    ],
    0,
  );
  const jobA = f.insertJob({
    seq: 501,
    session: 'chat_a@chatroom',
    title: '群A',
    status: 'agent_running',
    runId: 'run-a',
    sessionId: 'sess-a',
    text: '群A消息',
  });
  const jobB = f.insertJob({
    seq: 502,
    session: 'chat_b@chatroom',
    title: '群B',
    status: 'agent_running',
    runId: 'run-b',
    sessionId: 'sess-b',
    text: '群B消息',
  });
  const polledRunIds: string[] = [];
  const { runs, bridge } = createRunBridge(
    f,
    [
      { id: 'run-a', sessionId: 'sess-a', jobId: jobA, status: 'running' },
      { id: 'run-b', sessionId: 'sess-b', jobId: jobB, status: 'running' },
    ],
    {
      withStickerCtx: true,
      cancelMarksDb: false,
      poll: async (id, _signal, map) => {
        polledRunIds.push(id);
        return map.get(id);
      },
    },
  );
  const stickers = (f.auto.stickers = new Stickers(f.auto as any, bridge as any));

  const searchB = await stickers.search(
    { query: '开心' },
    { agent: { sessionId: 'sess-b' }, signal: AbortSignal.timeout(5000) },
  );
  const searchA = await stickers.search(
    { query: '疑问' },
    { agent: { sessionId: 'sess-a' }, signal: AbortSignal.timeout(5000) },
  );

  f.auto.state(jobA, 'draft', '', {
    action: 'sticker',
    text: 'A表情失败后的文字兜底',
    sticker: { ticket: '00000000-0000-0000-0000-000000000000', index: 1 },
  });
  await f.auto.deliver(f.auto.job(jobA), AbortSignal.timeout(5000));
  assert.equal(f.auto.job(jobA).status, 'sent');
  assert.equal(hasLiveStickerTicket(stickers, { ticket: searchA.ticket }), false);
  assert.equal(hasLiveStickerTicket(stickers, { ticket: searchB.ticket }), true);

  const jobA2 = f.insertJob({
    seq: 503,
    session: 'chat_a@chatroom',
    title: '群A',
    status: 'agent_running',
    runId: 'run-a2',
    sessionId: 'sess-a',
    text: '群A消息',
  });
  runs.set(
    'run-a2',
    makeRunRecord({ id: 'run-a2', sessionId: 'sess-a', jobId: jobA2, status: 'running' }),
  );
  bridge.active = (sessionId: string) =>
    sessionId === 'sess-a' ? runs.get('run-a2') : sessionId === 'sess-b' ? runs.get('run-b') : undefined;
  const searchA2 = await stickers.search(
    { query: '微笑' },
    { agent: { sessionId: 'sess-a' }, signal: AbortSignal.timeout(5000) },
  );
  runs.get('run-a2').status = 'ready';
  runs.get('run-a2').decision = { action: 'reply', text: 'A2改发文字', reason: '文字' };
  runs.get('run-b').status = 'ready';
  runs.get('run-b').decision = {
    action: 'sticker',
    text: 'B兜底文字',
    sticker: { ticket: searchB.ticket, index: 1 },
    reason: '发表情',
  };

  windowMock.setPanelOpen(true);
  (stickers as any).panelOpen = true;
  (stickers as any).panelOwner = { runId: 'run-a2', jobId: jobA2, ticket: searchA2.ticket, query: '微笑' };
  let releaseGuiHolder!: () => void;
  let guiHolderEntered!: () => void;
  const guiHolderReady = new Promise<void>((resolve) => {
    guiHolderEntered = resolve;
  });
  let resolveWaitingForGuiLock!: () => void;
  const waitingForGuiLock = new Promise<void>((resolve) => {
    resolveWaitingForGuiLock = resolve;
  });
  let notifyNextGuiLock = false;
  let processWaiting = false;
  let processEnteredGuiTask = false;
  const origWithGuiLock = f.auto.withGuiLock.bind(f.auto);
  f.auto.withGuiLock = <T>(
    options: Parameters<typeof origWithGuiLock>[0],
    task: (abort: AbortController) => Promise<T>,
  ): Promise<T> => {
    if (!notifyNextGuiLock) {
      return origWithGuiLock(options, task);
    }
    notifyNextGuiLock = false;
    const promise = origWithGuiLock(options, (abort) => {
      processEnteredGuiTask = true;
      return task(abort);
    });
    processWaiting = true;
    resolveWaitingForGuiLock();
    return promise;
  };
  const guiHolder = origWithGuiLock({}, async () => {
    guiHolderEntered();
    await new Promise<void>((resolve) => {
      releaseGuiHolder = resolve;
    });
  });
  await guiHolderReady;

  const escapesBefore = windowMock.getEscapeCount();
  let procPromise: Promise<void> | undefined;
  let holderReleased = false;
  try {
    notifyNextGuiLock = true;
    procPromise = f.auto.processNative();
    assert.equal(processWaiting, true);
    await waitingForGuiLock;
    assert.equal(processEnteredGuiTask, false);
    assert.equal(f.auto.job(jobA2).status, 'agent_running');
    assert.equal(runs.get('run-a2').status, 'ready');
    assert.equal(polledRunIds.includes('run-a2'), false);
    assert.equal(hasLiveStickerTicket(stickers, { ticket: searchA2.ticket }), true);
    assert.equal(hasLiveStickerTicket(stickers, { ticket: searchB.ticket }), true);

    f.saveRules([
      { session: 'chat_a@chatroom', title: '群A', instructions: '改A触发中止' },
      { session: 'chat_b@chatroom', title: '群B', instructions: 'B' },
    ]);
    assert.equal(processEnteredGuiTask, false);
    assert.equal(f.auto.job(jobA2).status, 'cancelled');
    assert.equal(runs.get('run-a2').status, 'ready');
    assert.equal(polledRunIds.includes('run-a2'), false);
    assert.equal(hasLiveStickerTicket(stickers, { ticket: searchA2.ticket }), false);
    assert.equal(hasLiveStickerTicket(stickers, { ticket: searchB.ticket }), true);

    windowMock.setPanelOpen(false);
    (stickers as any).panelOpen = false;
    (stickers as any).panelOwner = null;
    holderReleased = true;
    releaseGuiHolder();
    await guiHolder;
    await procPromise;
  } finally {
    f.auto.withGuiLock = origWithGuiLock;
    if (!holderReleased) {
      releaseGuiHolder();
      await guiHolder;
      await procPromise?.catch(() => {});
    }
  }

  assert.equal(processEnteredGuiTask, true);
  assert.equal(polledRunIds.includes('run-a2'), false);
  assert.equal(windowMock.getEscapeCount(), escapesBefore);
  assert.equal(f.auto.job(jobA2).status, 'cancelled');
  assert.equal(hasLiveStickerTicket(stickers, { ticket: searchA2.ticket }), false);
  assert.equal(f.auto.job(jobB).status, 'sent');
  assert.equal(f.auto.job(jobB).decision?.action, 'sticker');
  assert.deepEqual(windowMock.stickerClicks, ['群B']);
});

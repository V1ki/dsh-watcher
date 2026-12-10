import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createDoorGuard, createHubService, openHubDb } from '@local/dsh-hub';
import { Automation } from '../src/automation.js';
import { createWxarcBridge } from '../src/bridge.js';
import { Store } from '../src/core.js';
import { SwiftCua, type CuaJob } from '../src/cua.js';
import { createNativeCompose, isNotifyAllMention, parseNativeComposeOutput, type NativeComposeFn, type NativeComposeRequest } from '../src/native-compose.js';
import { Config } from '../src/index.js';
import { createWechatSendSink, registerWechatSendTool, type WechatToolDefinition } from '../src/send-sink.js';
import { sourceMessage } from '../src/source.js';
import { DualModeWechatTransport } from '../src/transport.js';

function createCuaHarness(opts: { quoteTitle?: string; nativeCompose?: NativeComposeFn }) {
  let input = '';
  let quoted = false;
  let sent = false;
  let copiedText = '';
  let clipCount = 1;
  const nativeCalls: NativeComposeRequest[] = [];
  const nativeFn: NativeComposeFn | undefined = opts.nativeCompose
    ? async (req, signal) => {
        nativeCalls.push(req);
        const res = await opts.nativeCompose!(req, signal);
        if (res.ok) {
          if (res.quoteApplied) quoted = true;
          if (res.mentionsApplied > 0 && req.mentions?.length) {
            input = '\uFFFC'.repeat(res.mentionsApplied);
            copiedText = req.mentions.map((m) => `\u2005@${m.name}\u2005`).join('');
          }
        }
        return res;
      }
    : undefined;
  const runner = async (_path: string, args: string[]) => {
    const method = args.at(-2) ?? '';
    const p = JSON.parse(args.at(-1) ?? '{}') as Record<string, unknown>;
    if (method === 'typeText') {
      const text = String(p.text ?? '');
      input += text;
      copiedText += text;
    }
    if (method === 'pressKey' && p.key === 'Cmd+c') clipCount += 1;
    if (method === 'click' && p.x === 620 && p.y === 562) {
      input = '';
      quoted = false;
      sent = true;
    }
    if (method !== 'getAppState') return { stdout: JSON.stringify({}) };
    return {
      stdout: JSON.stringify({
        state: {
          info: { frontmostApp: 'com.tencent.xinWeChat', permissions: { accessibility: true }, window: { id: 73, bounds: { x: 100, y: 100, width: 600, height: 500 } } },
          accessibility: {
            nodes: [
              { identifier: 'current_chat_name_label', value: '项目群' },
              { index: 1, identifier: 'chat_input_field', value: input, frame: { x: 300, y: 450, width: 350, height: 40 }, states: ['focused'] },
              { identifier: 'chat_message_list', frame: { x: 300, y: 200, width: 350, height: 220 } },
              ...(quoted
                ? [
                    { role: 'AXGroup', title: opts.quoteTitle ?? '引用 张总-难搞甲方 的消息 : [图片]', frame: { x: 300, y: 500, width: 280, height: 26 } },
                    { role: 'AXButton', title: '删除引用消息', frame: { x: 590, y: 502, width: 16, height: 16 } },
                  ]
                : []),
              { role: 'AXButton', title: '发送', frame: { x: 600, y: 550, width: 40, height: 24 } },
              ...(sent ? [{ identifier: 'chat_bubble_item_view', title: `${copiedText}\n${opts.quoteTitle ?? ''}` }] : []),
            ],
          },
        },
      }),
    };
  };
  const pasteboard = async (req: { action: string }) =>
    req.action === 'read' ? { count: clipCount, text: copiedText } : { count: clipCount, items: [] };
  const cua = new SwiftCua('/bin/cua', runner as any, async () => {}, pasteboard as any, nativeFn);
  return { cua, nativeCalls };
}

test('native compose quotes off-screen non-text message, bypasses quoteUnique=false, and never leaks private remark', async () => {
  const { cua, nativeCalls } = createCuaHarness({
    quoteTitle: '引用 张总-难搞甲方 的消息 : [图片]',
    nativeCompose: async (req) => ({ ok: true, code: 'ok', quoteApplied: Boolean(req.quoteServerId), mentionsApplied: req.mentions?.length ?? 0 }),
  });
  const commit = await cua.prepare(
    {
      event: {
        kind: 'text',
        session: 'room1@chatroom',
        local_type: 3,
        sender: '张总',
        senderId: 'wxid_zhang',
        text: '[图片]',
        serverId: '987654321012345',
        senderIdentity: { id: 'wxid_zhang', uiName: '张总-难搞甲方', groupNickname: '老张', nickname: 'Zhang', uniqueUiName: false },
      },
      quoteUnique: false,
      rule: { title: '项目群', sourceId: 'room1@chatroom' },
      decision: { action: 'reply', text: '收到这张图了', replyTo: 'current' },
      mentions: [
        { id: 'wxid_zhang', name: '张总-难搞甲方', groupNickname: '老张', nickname: 'Zhang', uniqueUiName: false },
        { id: 'wxid_remark_only', name: '秘密备注', groupNickname: '', nickname: '', uniqueUiName: true },
      ],
    },
    AbortSignal.timeout(5000),
  );
  assert.equal(nativeCalls.length, 1);
  assert.equal(nativeCalls[0].quoteServerId, '987654321012345');
  assert.deepEqual(nativeCalls[0].mentions, [{ wxid: 'wxid_zhang', name: '老张' }]);
  assert.equal(JSON.stringify(nativeCalls[0]).includes('张总-难搞甲方'), false);
  assert.equal(JSON.stringify(nativeCalls[0]).includes('秘密备注'), false);
  assert.equal((await commit(AbortSignal.timeout(5000))).confirmed, true);
});

test('recalled message cancels quote in sourceMessage and SwiftCua.prepare', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wxarc-recall-'));
  try {
    const account = join(root, 'wxid_bot_1234', 'db_storage');
    mkdirSync(join(account, 'message'), { recursive: true });
    const search = new DatabaseSync(join(root, 'search.db'));
    search.exec('CREATE TABLE msgs(id INTEGER PRIMARY KEY, session TEXT, sender TEXT, ts INTEGER, local_type INTEGER, text TEXT); CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT);');
    search.prepare('INSERT INTO msgs VALUES(10,?,?,?,?,?)').run('room1@chatroom', 'wxid_a', 1700000100, 1, '撤回前');
    search.prepare('INSERT INTO meta VALUES(?,?)').run('source_identity', JSON.stringify({ account }));
    search.prepare('INSERT INTO meta VALUES(?,?)').run('index_generation', 'gen1');
    search.close();
    const table = 'Msg_0123456789abcdef0123456789abcdef';
    const fp = createHash('sha256').update(JSON.stringify(['room1@chatroom', 'wxid_a', 1700000100, 1, '撤回前'])).digest('hex');
    const sourceKey = createHash('sha256').update(JSON.stringify([account, 'message/message_0.db', table, 7, fp])).digest('hex');
    const index = new DatabaseSync(join(root, 'index.db'));
    index.exec('CREATE TABLE live_event_sources(event_id INTEGER PRIMARY KEY, search_msg_id INTEGER, shard TEXT, table_name TEXT, local_id INTEGER, fingerprint TEXT, source_key TEXT);');
    index.prepare('INSERT INTO live_event_sources VALUES(1,10,?,?,?,?,?)').run('message/message_0.db', table, 7, fp, sourceKey);
    index.close();
    const quotes = new DatabaseSync(join(root, 'quotes.db'));
    quotes.exec('CREATE TABLE nodes(msg_id INTEGER, session TEXT, server_id TEXT);');
    quotes.prepare('INSERT INTO nodes VALUES(10,?,?)').run('room1@chatroom', '445566778899');
    quotes.close();
    const shard = new DatabaseSync(join(account, 'message', 'message_0.db'));
    shard.exec(`CREATE TABLE "${table}"(local_id INTEGER PRIMARY KEY, local_type INTEGER, server_id INTEGER);`);
    shard.prepare(`INSERT INTO "${table}" VALUES(7, 10000, 445566778899)`).run();
    shard.close();

    const verified = sourceMessage(root, { id: 1, kind: 'text', session: 'room1@chatroom', ts: 1700000100, local_type: 1, text: '撤回前' });
    assert.equal(verified.serverId, '445566778899');
    assert.equal(verified.recalled, true);

    const { cua, nativeCalls } = createCuaHarness({
      nativeCompose: async () => ({ ok: true, code: 'ok', quoteApplied: true, mentionsApplied: 0 }),
    });
    const commit = await cua.prepare(
      { event: { ...verified, sender: 'Alice' }, rule: { title: '项目群', sourceId: 'room1@chatroom' }, decision: { action: 'reply', text: '直接回你', replyTo: 'current' } },
      AbortSignal.timeout(5000),
    );
    assert.equal(nativeCalls.length, 0);
    assert.match(commit.deliveryDetail ?? '', /原消息已撤回/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('unsupported_build, frida_unavailable, Config default, WXARC_NATIVE_COMPOSE=0, and case-insensitive notify@all guard', async () => {
  assert.equal((Config({}) as { nativeComposeEnabled?: boolean }).nativeComposeEnabled, true);
  assert.equal(isNotifyAllMention('@NOTIFY@ALL'), true);
  const prevEnv = process.env.WXARC_NATIVE_COMPOSE;
  process.env.WXARC_NATIVE_COMPOSE = '0';
  try {
    const disabled = await createNativeCompose({ pythonPath: '/usr/bin/python3', helperPath: '/tmp/h.py' })({ session: 'room1@chatroom', quoteServerId: '123' });
    assert.equal(disabled.code, 'not_configured');
  } finally {
    if (prevEnv === undefined) delete process.env.WXARC_NATIVE_COMPOSE;
    else process.env.WXARC_NATIVE_COMPOSE = prevEnv;
  }
  assert.equal(parseNativeComposeOutput('', 'sudo: a password is required', 1).code, 'frida_unavailable');
  assert.equal(parseNativeComposeOutput('{"ok":false,"code":"unsupported_build","quoteApplied":false,"mentionsApplied":0}', '', 0).code, 'unsupported_build');
  for (const code of ['unsupported_build', 'frida_unavailable'] as const) {
    const { cua, nativeCalls } = createCuaHarness({
      nativeCompose: async () => ({ ok: false, code, quoteApplied: false, mentionsApplied: 0 }),
    });
    const commit = await cua.prepare(
      {
        event: { kind: 'text', session: 'room1@chatroom', local_type: 1, sender: 'Bob', text: '不在屏幕里', serverId: '1234567890' },
        quoteUnique: false,
        rule: { title: '项目群', sourceId: 'room1@chatroom' },
        decision: { action: 'reply', text: '降级普通回复', replyTo: 'current' },
        mentions: [{ id: 'wxid_dup', name: '重名', nickname: '重名', uniqueUiName: false }],
      },
      AbortSignal.timeout(5000),
    );
    assert.equal(nativeCalls.length, 1);
    assert.match(commit.deliveryDetail ?? '', /取消引用/);
    assert.match(commit.deliveryDetail ?? '', /跳过重名/);
  }
});

test('wxarc_proactive_send mentions rejects DM and notify@all, stages in DoorGuard, replays on approval, and applies @ on segment 0 only', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wxarc-proactive-mentions-'));
  const hubDb = openHubDb({ inMemory: true });
  const hub = createHubService({}, { db: hubDb, guard: createDoorGuard() });
  const store = new Store(dir);
  const prepareCalls: CuaJob[] = [];
  const automation = new Automation({
    store,
    listener: { status: () => ({ healthy: true }), wechatRoot: join(dir, 'wxid_bot_0001') },
    cua: {
      hasNativeCompose: () => true,
      prepare: async (job: CuaJob) => {
        prepareCalls.push(job);
        return async () => ({ confirmed: true });
      },
    },
    wxarcHome: dir,
    resolveTarget: async (ev) => ({ kind: 'text', sourceId: ev.session, title: '项目群', search: '项目群', wechatId: '', route: 'group' }),
    resolveGroupMembers: async () => [
      { id: 'wxid_alice', nickname: 'AliceNick', groupNickname: '爱丽丝', uiName: '绝密备注A', publicMentionName: '爱丽丝', uniqueUiName: false },
      { id: 'wxid_bot', nickname: 'Bot', groupNickname: 'Bot', uiName: 'Bot', publicMentionName: 'Bot', uniqueUiName: true },
    ],
  });
  automation.save({ ...automation.settings().policy, ownId: 'wxid_bot' }, 0);
  const bridge = createWxarcBridge({ automation, listener: { status: () => ({ healthy: true }) } });
  const transport = new DualModeWechatTransport({ localBridge: bridge, config: { mode: 'cordis' } });
  hub.registerSink(createWechatSendSink({ transport, config: { ownId: 'wxid_bot' }, db: hubDb }));
  let toolDef: WechatToolDefinition | undefined;
  registerWechatSendTool({ hub, tools: { register: (def) => { toolDef = def; } } }, { config: { ownId: 'wxid_bot' } });
  const exec = { agent: { id: 'owner-root', session: { id: 'owner-root', header: { delegationDepth: 0 } } } };

  try {
    const dmRes = await toolDef!.execute({ chatId: 'wxid_bob', text: 'hi', mentions: ['wxid_alice'] }, exec);
    assert.equal(dmRes.status, 'failed');
    assert.match(dmRes.detail ?? '', /@chatroom/);

    const allRes = await toolDef!.execute({ chatId: 'room1@chatroom', text: 'hi', mentions: ['@NOTIFY@ALL'] }, exec);
    assert.equal(allRes.status, 'failed');
    assert.match(allRes.detail ?? '', /notify@all/);

    const direct = await toolDef!.execute(
      { chatId: 'room1@chatroom', text: ['第一段直发', '第二段补充'], mentions: ['wxid_alice'], reason: 'group_ping_direct' },
      exec,
    );
    assert.equal(direct.status, 'executed');
    assert.equal(prepareCalls.length, 2);
    assert.equal(prepareCalls[0].mentions?.length, 1);
    assert.equal(prepareCalls[0].mentions?.[0].id, 'wxid_alice');
    assert.equal(prepareCalls[0].mentions?.[0].publicMentionName, '爱丽丝');
    assert.equal(prepareCalls[1].mentions, undefined);

    prepareCalls.length = 0;
    const staged = await toolDef!.execute(
      { chatId: 'room1@chatroom', text: ['第一段通知', '第二段补充'], mentions: ['wxid_alice'], reason: 'group_ping', stageOnly: true },
      exec,
    );
    assert.equal(staged.status, 'staged');
    const row = hubDb.db.prepare('SELECT payload_json, preview_text FROM staged_drafts WHERE id = ?').get(staged.draftId!) as { payload_json: string; preview_text: string };
    assert.deepEqual(JSON.parse(row.payload_json).mentions, ['wxid_alice']);
    assert.match(row.preview_text, /\[WeChat -> room1@chatroom @wxid_alice\]/);

    const approved = await hub.approveDraft(staged.draftId!);
    assert.equal(approved.status, 'executed');
    assert.equal(prepareCalls.length, 2);
    assert.equal(prepareCalls[0].mentions?.length, 1);
    assert.equal(prepareCalls[0].mentions?.[0].id, 'wxid_alice');
    assert.equal(prepareCalls[0].mentions?.[0].publicMentionName, '爱丽丝');
    assert.equal(prepareCalls[1].mentions, undefined);
  } finally {
    await automation.stop();
    store.close();
    hubDb.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

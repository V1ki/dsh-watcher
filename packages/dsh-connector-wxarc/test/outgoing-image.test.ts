import test from 'node:test';
import assert from 'node:assert/strict';
import {
  chmodSync,
  mkdtempSync,
  mkdirSync,
  rmSync,
  writeFileSync,
  symlinkSync,
  linkSync,
  realpathSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nativeReply } from '../src/agent.js';
import { outgoingImage, prepareImage } from '../src/outgoing-image.js';
import { Automation } from '../src/automation.js';
import { Store } from '../src/core.js';

test('image replies are chat-only, one relative image and optional caption', () => {
  assert.equal(nativeReply('{"action":"image","image":"设计稿.jpg"}', 'text').text, '');
  for (const [name, kind] of [
    ['../secret.png', 'text'],
    ['x.png', 'sns'],
    ['https://x/a.png', 'text'],
    ['x.svg', 'text'],
  ] as const) {
    assert.throws(() => nativeReply(JSON.stringify({ action: 'image', image: name }), kind));
  }
});

test('bind images to one workspace, reject links and changed content', (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'wxpic-')));
  const cwd = join(root, 'a'.repeat(20));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(cwd);
  const p = join(cwd, 'a.png');
  const data = Buffer.from('89504e470d0a1a0a', 'hex');
  writeFileSync(p, data);
  const h = outgoingImage(root, cwd, 'a.png').hash;
  writeFileSync(p, Buffer.concat([data, data]));
  assert.notEqual(outgoingImage(root, cwd, 'a.png').hash, h);
  symlinkSync(p, join(cwd, 'sym.png'));
  assert.throws(() => outgoingImage(root, cwd, 'sym.png'));
  linkSync(p, join(cwd, 'hard.png'));
  assert.throws(() => outgoingImage(root, cwd, 'hard.png'));
  assert.throws(() => outgoingImage(root, tmpdir(), 'a.png'));
});

test('reject unbound image before delivering even its caption', async () => {
  const auto = {
    agentBridge: { run: () => null },
    deliverOne: () => assert.fail('delivery called'),
  };
  await assert.rejects(
    Automation.prototype.deliver.call(
      auto as unknown as Automation,
      { id: 1, event: {}, decision: { action: 'image', text: '看图' } } as never,
      new AbortController().signal,
    ),
    /所属会话/,
  );
});

test('native image decision delivers exact bytes, with @ carried by the first bubble only', async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'wxdeliver-')));
  const cwd = join(root, 'b'.repeat(20));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(cwd);
  const name = 'chart.png';
  const data = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64',
  );
  writeFileSync(join(cwd, name), data);
  const decision = {
    action: 'image',
    text: '',
    image: name,
    imageHash: outgoingImage(root, cwd, name).hash,
  };
  const event: {
    kind: string;
    session: string;
    sourceKey: string;
    senderId: string;
    dshRunId: string;
    dshSessionId: string;
    mentions?: { status: string; sourceKey: string; recipients: string[] };
  } = {
    kind: 'text',
    session: 'a@chatroom',
    sourceKey: 'q',
    senderId: 'peer',
    dshRunId: 'run',
    dshSessionId: 'dsh',
  };
  const bridge = {
    root,
    run: () => ({ job_id: 13, session_id: 'dsh', event }),
    conversation: () => ({ cwd }),
  };
  const calls: Array<{ decision: { action: string }; imageBytes?: { bytes: Buffer } }> = [];
  const auto = {
    outgoingPython: process.env.WXARC_TEST_PYTHON || 'python3',
    agentBridge: bridge,
    settings: () => ({ policy: { ownId: 'me' } }),
    job: () => ({ event }),
    deliveryParts: () => [],
    deliverOne: async (p: { decision: { action: string }; imageBytes?: { bytes: Buffer } }) => {
      calls.push(p);
      return true;
    },
  };
  const invoke = () =>
    Automation.prototype.deliver.call(
      auto as unknown as Automation,
      { id: 13, event, decision } as never,
      new AbortController().signal,
    );
  await invoke();
  assert.deepEqual(
    calls.map((p) => p.decision.action),
    ['image'],
  );
  assert.deepEqual(calls[0].imageBytes?.bytes, data);
  calls.length = 0;
  event.mentions = { status: 'verified', sourceKey: 'q', recipients: ['me'] };
  await invoke();
  assert.deepEqual(
    calls.map((p) => p.decision.action),
    ['reply', 'image'],
  );
  writeFileSync(join(cwd, name), Buffer.concat([data, data]));
  calls.length = 0;
  await assert.rejects(invoke(), /已修改/);
  assert.equal(calls.length, 0);
});

test('proactive image pre-click failure cleans draft, keeps clicked_at null, marks failed, and does not block subsequent approval notice', async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'wxarc-proactive-img-cleanup-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir);
  t.after(() => store.close());

  const fakePy = join(dir, 'fake-python.sh');
  writeFileSync(fakePy, '#!/bin/sh\necho deadbeef\n');
  chmodSync(fakePy, 0o755);

  const pngPath = join(dir, 'pelican-icc.png');
  const pngBytes = Buffer.from(
    '89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c49444154789c63f8cfc000000301010018dd8db00000000049454e44ae426082',
    'hex',
  );
  writeFileSync(pngPath, pngBytes);

  let draftText = '';
  let sendButtonEnabled = false;
  let blockNextImage = true;
  let sendClicks = 0;
  let clipCount = 10;
  const pasteboardActions: string[] = [];
  const pressedKeys: string[] = [];
  const session = 'wxid_owner_clean';

  const makeState = () => ({
    info: {
      frontmostApp: 'com.tencent.xinWeChat',
      window: { id: 77, title: '微信', bounds: { x: 0, y: 0, width: 1000, height: 700 } },
    },
    accessibility: { nodes: [] },
    nativeUi: {
      session,
      windowBounds: { x: 0, y: 0, width: 1000, height: 700 },
      sessionWxid: session,
      chatTitle: '主人',
      chatCount: 1,
      inputVisible: true,
      inputFocused: true,
      draftText,
      hasRefer: false,
      referText: '',
      referCloseRect: null,
      inputRect: { x: 300, y: 600, width: 600, height: 60 },
      sendButtonRect: { x: 860, y: 640, width: 80, height: 30 },
      sendButtonEnabled,
    },
  });

  const cua: any = {
    runner: async () => ({ stdout: '{}' }),
    pause: async () => {},
    beforeClickSend: () =>
      blockNextImage ? { allow: false, reason: '发送前被拦截' } : { allow: true },
    pasteboard: async (req: { action: string }) => {
      pasteboardActions.push(req.action);
      if (req.action === 'snapshot') return { count: clipCount, items: [] };
      if (req.action === 'setImage') {
        clipCount += 1;
        return { count: clipCount };
      }
      if (req.action === 'count') return { count: clipCount };
      if (req.action === 'restore') return { count: clipCount };
      throw new Error(`unexpected pasteboard action: ${req.action}`);
    },
    nativeUi: async (req: { action: string }) => {
      if (req.action === 'read_input') {
        return {
          ok: true,
          code: 'ok',
          detail: '',
          windowBounds: { x: 0, y: 0, width: 1000, height: 700 },
          sessionWxid: session,
          chatTitle: '主人',
          chatCount: 1,
          inputVisible: true,
          inputFocused: true,
          draftText,
          hasRefer: false,
          referText: '',
          referCloseRect: null,
          inputRect: { x: 300, y: 600, width: 600, height: 60 },
          sendButtonRect: { x: 860, y: 640, width: 80, height: 30 },
          sendButtonEnabled,
        };
      }
      throw new Error(`unexpected nativeUi action: ${req.action}`);
    },
    openChat: async () => {
      if (draftText.length > 0) {
        throw new Error('微信中已有未发送草稿或引用，暂停自动操作');
      }
      return makeState();
    },
    focusInput: async () => makeState(),
    state: async () => makeState(),
    chat: () => ({ nodes: [], input: { value: draftText, states: ['focused'] } }),
    call: async (method: string, params: Record<string, unknown>) => {
      if (method === 'pressKey') {
        pressedKeys.push(String(params.key));
        if (params.key === 'Cmd+v') {
          draftText = '\uFFFC';
          sendButtonEnabled = true;
        } else if (params.key === 'Backspace') {
          draftText = '';
          sendButtonEnabled = false;
        }
      } else if (method === 'click') {
        sendClicks += 1;
        draftText = '';
        sendButtonEnabled = false;
        store.commit(
          'text',
          store.cursor('text').id,
          [
            {
              id: 900 + sendClicks,
              kind: 'text',
              session,
              sender: 'wxid_bot',
              senderId: 'wxid_bot',
              text: '[图片]',
              ts: Math.floor(Date.now() / 1000),
              local_type: 3,
            },
          ],
          1000,
        );
      }
      return {};
    },
    prepare: async (job: Record<string, any>) => {
      if (draftText.length > 0) {
        throw new Error('微信中已有未发送草稿或引用，暂停自动操作');
      }
      draftText = String(job.decision?.text ?? '');
      sendButtonEnabled = draftText.length > 0;
      const commit: any = async (_s: AbortSignal, opts?: { onBeforeClick?: () => Promise<void> | void }) => {
        await opts?.onBeforeClick?.();
        sendClicks += 1;
        draftText = '';
        sendButtonEnabled = false;
        return { confirmed: true, detail: 'text sent' };
      };
      commit.supportsBeforeClickCallback = true;
      return commit;
    },
  };

  const auto = new Automation({
    store,
    listener: { status: () => ({ healthy: true }), wechatRoot: join(dir, 'wxid_bot_abcd') },
    cua,
    wxarcHome: dir,
    resolveSource: (_h, e) => ({
      ...e,
      senderId: e.senderId ?? e.sender,
      sourceKey: `key-${e.id}`,
      account: join(dir, 'wxid_bot_abcd', 'db_storage'),
    }),
    resolveTarget: async () => ({
      kind: 'text',
      sourceId: session,
      title: '主人',
      search: '主人',
      wechatId: session,
      uniqueTitle: true,
    }),
    prepareOutgoingImage: prepareImage,
  });
  auto.outgoingPython = fakePy;
  t.after(() => auto.close());
  auto.save(
    {
      ...auto.settings().policy,
      enabled: true,
      mode: 'send',
      provider: 'p',
      model: 'm',
      ownId: 'wxid_bot',
      controllerId: session,
      instructions: 'hi',
      allChats: true,
    },
    0,
  );

  const aborted = await auto.sendProactive({
    idempotencyKey: 'pro-img-preclick-abort',
    session,
    text: '',
    imagePath: pngPath,
  });
  assert.equal(aborted.status, 'failed');
  assert.match(aborted.detail ?? '', /aborted before click/);
  assert.equal(sendClicks, 0);
  assert.equal(draftText, '');
  assert.equal(sendButtonEnabled, false);
  assert.equal(pasteboardActions.includes('image'), false);
  assert.equal(pressedKeys.includes('Cmd+c'), false);
  assert.ok(pressedKeys.includes('Cmd+a'));
  assert.ok(pressedKeys.includes('Backspace'));
  const abortedRow = store.db
    .prepare('SELECT status, clicked_at FROM proactive_deliveries WHERE idempotency_key = ?')
    .get('pro-img-preclick-abort') as { status: string; clicked_at: number | null };
  assert.equal(abortedRow.status, 'failed');
  assert.equal(abortedRow.clicked_at, null);

  blockNextImage = false;
  let disableSendOnCommitCheck = false;
  const origNativeUi = cua.nativeUi;
  let readInputCallsAfterPaste = 0;
  cua.nativeUi = async (req: { action: string }) => {
    const res = await origNativeUi(req);
    if (disableSendOnCommitCheck && req.action === 'read_input' && draftText === '\uFFFC') {
      readInputCallsAfterPaste += 1;
      if (readInputCallsAfterPaste === 2) {
        return { ...res, sendButtonEnabled: false };
      }
    }
    return res;
  };
  disableSendOnCommitCheck = true;
  const missingBtn = await auto.sendProactive({
    idempotencyKey: 'pro-img-missing-send-btn',
    session,
    text: '',
    imagePath: pngPath,
  });
  disableSendOnCommitCheck = false;
  assert.equal(missingBtn.status, 'failed');
  assert.match(missingBtn.detail ?? '', /aborted before click/);
  assert.equal(sendClicks, 0);
  assert.equal(draftText, '');
  assert.equal(sendButtonEnabled, false);
  const missingBtnRow = store.db
    .prepare('SELECT status, clicked_at FROM proactive_deliveries WHERE idempotency_key = ?')
    .get('pro-img-missing-send-btn') as { status: string; clicked_at: number | null };
  assert.equal(missingBtnRow.status, 'failed');
  assert.equal(missingBtnRow.clicked_at, null);
  blockNextImage = true;

  const noticeAfterAbort = await auto.sendProactive({
    idempotencyKey: 'approval-notice-after-abort',
    session,
    text: '需要确认操作，回复 确认 902AF9EA',
    reason: 'router_approval_request',
  });
  assert.equal(noticeAfterAbort.status, 'sent');
  assert.equal(sendClicks, 1);
  assert.equal(draftText, '');

  blockNextImage = false;
  const succeeded = await auto.sendProactive({
    idempotencyKey: 'pro-img-succeed',
    session,
    text: '',
    imagePath: pngPath,
  });
  assert.equal(succeeded.status, 'sent');
  assert.equal(sendClicks, 2);
  assert.equal(draftText, '');
  assert.equal(pasteboardActions.includes('image'), false);
  assert.equal(pressedKeys.includes('Cmd+c'), false);
  const succeededRow = store.db
    .prepare('SELECT status, clicked_at FROM proactive_deliveries WHERE idempotency_key = ?')
    .get('pro-img-succeed') as { status: string; clicked_at: number | null };
  assert.equal(succeededRow.status, 'sent');
  assert.ok(typeof succeededRow.clicked_at === 'number' && succeededRow.clicked_at > 0);
});

test('reactive image pre-click failure cleans draft and records no sending/clicked_at delivery row', async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'wxarc-reactive-img-cleanup-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir);
  t.after(() => store.close());

  const fakePy = join(dir, 'fake-python.sh');
  writeFileSync(fakePy, '#!/bin/sh\necho deadbeef\n');
  chmodSync(fakePy, 0o755);

  const pngBytes = Buffer.from(
    '89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c49444154789c63f8cfc000000301010018dd8db00000000049454e44ae426082',
    'hex',
  );
  const session = 'wxid_peer_reactive';
  let draftText = '';
  let sendButtonEnabled = false;
  let sendClicks = 0;
  let clipCount = 5;

  const makeState = () => ({
    info: {
      frontmostApp: 'com.tencent.xinWeChat',
      window: { id: 88, title: '微信', bounds: { x: 0, y: 0, width: 1000, height: 700 } },
    },
    accessibility: { nodes: [] },
    nativeUi: {
      session,
      windowBounds: { x: 0, y: 0, width: 1000, height: 700 },
      sessionWxid: session,
      chatTitle: '好友',
      chatCount: 1,
      inputVisible: true,
      inputFocused: true,
      draftText,
      hasRefer: false,
      referText: '',
      referCloseRect: null,
      inputRect: { x: 300, y: 600, width: 600, height: 60 },
      sendButtonRect: { x: 860, y: 640, width: 80, height: 30 },
      sendButtonEnabled,
    },
  });

  const cua: any = {
    runner: async () => ({ stdout: '{}' }),
    pause: async () => {},
    beforeClickSend: () => ({ allow: false, reason: '响应式发送前拦截' }),
    pasteboard: async (req: { action: string }) => {
      if (req.action === 'snapshot') return { count: clipCount, items: [] };
      if (req.action === 'setImage') {
        clipCount += 1;
        return { count: clipCount };
      }
      if (req.action === 'count') return { count: clipCount };
      if (req.action === 'restore') return { count: clipCount };
      throw new Error(`unexpected pasteboard action: ${req.action}`);
    },
    nativeUi: async () => ({
      ok: true,
      code: 'ok',
      detail: '',
      windowBounds: { x: 0, y: 0, width: 1000, height: 700 },
      sessionWxid: session,
      chatTitle: '好友',
      chatCount: 1,
      inputVisible: true,
      inputFocused: true,
      draftText,
      hasRefer: false,
      referText: '',
      referCloseRect: null,
      inputRect: { x: 300, y: 600, width: 600, height: 60 },
      sendButtonRect: { x: 860, y: 640, width: 80, height: 30 },
      sendButtonEnabled,
    }),
    openChat: async () => makeState(),
    focusInput: async () => makeState(),
    state: async () => makeState(),
    chat: () => ({ nodes: [], input: { value: draftText, states: ['focused'] } }),
    call: async (method: string, params: Record<string, unknown>) => {
      if (method === 'pressKey') {
        if (params.key === 'Cmd+v') {
          draftText = '\uFFFC';
          sendButtonEnabled = true;
        } else if (params.key === 'Backspace') {
          draftText = '';
          sendButtonEnabled = false;
        }
      } else if (method === 'click') {
        sendClicks += 1;
      }
      return {};
    },
  };

  const auto = new Automation({
    store,
    listener: { status: () => ({ healthy: true }), wechatRoot: join(dir, 'wxid_bot_abcd') },
    cua,
    wxarcHome: dir,
    resolveSource: (_h, e) => e,
    resolveTarget: async () => ({
      kind: 'text',
      sourceId: session,
      title: '好友',
      search: '好友',
      wechatId: session,
      uniqueTitle: true,
    }),
  });
  auto.outgoingPython = fakePy;
  t.after(() => auto.close());
  auto.save(
    {
      ...auto.settings().policy,
      enabled: true,
      mode: 'send',
      provider: 'p',
      model: 'm',
      ownId: 'wxid_bot',
      instructions: 'hi',
      allChats: true,
    },
    0,
  );
  const rev = auto.settings().revision;
  const now = Date.now();
  const jobId = Number(
    store.db
      .prepare(
        "INSERT INTO automation_jobs(event_seq,source_key,revision,rule,event,status,decision,detail,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
      )
      .run(
        1,
        'reactive-img-source-1',
        rev,
        JSON.stringify({ kind: 'text', sourceId: session, title: '好友', search: '好友', wechatId: session }),
        JSON.stringify({ id: 1, kind: 'text', session, senderId: session, text: '发图' }),
        'preparing',
        JSON.stringify({ action: 'image', image: 'chart.png', text: '' }),
        '',
        now,
        now,
      ).lastInsertRowid,
  );

  await assert.rejects(
    auto.deliverOne(
      {
        id: jobId,
        event_seq: 1,
        revision: rev,
        rule: { kind: 'text', sourceId: session, title: '好友', search: '好友', wechatId: session },
        event: { id: 1, kind: 'text', session, senderId: session, text: '发图' },
        status: 'preparing',
        decision: { action: 'image', image: 'chart.png', text: '' },
        imageBytes: { bytes: pngBytes, mime: 'image/png', hash: 'h' },
      } as any,
      new AbortController().signal,
      0,
      1,
    ),
    /响应式发送前拦截/,
  );

  assert.equal(sendClicks, 0);
  assert.equal(draftText, '');
  assert.equal(sendButtonEnabled, false);
  assert.equal(auto.deliveryParts(jobId).length, 0);
});

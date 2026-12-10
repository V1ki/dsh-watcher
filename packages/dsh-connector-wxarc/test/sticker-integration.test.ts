import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createDoorGuard, createHubService, openHubDb } from '@local/dsh-hub';
import { parseDecision } from '../src/ai.js';
import { Automation } from '../src/automation.js';
import { createWxarcBridge } from '../src/bridge.js';
import { Store } from '../src/core.js';
import { apply, attachWatcherBridge, StickerLibrary } from '../src/index.js';
import { taskReusable } from '../src/task-permissions.js';

function makeGif(width = 16, height = 16, frames = 2, tag = 0): Buffer {
  const header = Buffer.alloc(19);
  header.write('GIF89a', 0, 6, 'ascii');
  header.writeUInt16LE(width, 6);
  header.writeUInt16LE(height, 8);
  header[10] = 0x80;
  header.set([tag & 0xff, 0, 0, 255, 255, 255], 13);
  const parts: Buffer[] = [header];
  for (let i = 0; i < frames; i++) {
    parts.push(Buffer.from([0x21, 0xf9, 0x04, 0x00, 0x0a, 0x00, 0x00, 0x00]));
    parts.push(Buffer.from([0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0, 0x02, 0x02, 0x44, 0x01, 0x00]));
  }
  parts.push(Buffer.from([0x3b]));
  return Buffer.concat(parts);
}

test('auto-harvest on inbound type=47: harvests animated & static stickers, skips blocked chats, retries after transient unavailable', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'wxarc-sticker-harvest-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir);
  t.after(() => store.close());
  const library = new StickerLibrary({ dir: join(dir, 'stickers') });
  t.after(() => library.close());

  const gifNormal = makeGif(32, 32, 2, 1);
  const gifStatic = makeGif(32, 32, 1, 2);
  const gifXmlNoDesc = makeGif(32, 32, 2, 4);
  const gifDm = makeGif(32, 32, 2, 5);
  const gifRetry = makeGif(36, 36, 3, 6);
  const readCalls: number[] = [];
  const scheduledAutoTags: string[] = [];
  const auto = new Automation({
    store: store as any,
    listener: { status: () => ({ healthy: true }), wechatRoot: '' },
    cua: {},
    wxarcHome: dir,
    stickerLibrary: library,
    stickerAutoTagger: {
      schedule: (id: string) => {
        scheduledAutoTags.push(id);
        return true;
      },
      stop: () => {},
      flush: async () => {},
    } as any,
    resolveChatCircle: (chatId) => (chatId === 'secret@chatroom' ? 'blocked' : 'external'),
    stickerReader: {
      readOnDemand: async (ev) => {
        readCalls.push(ev.id);
        if (ev.id === 108) {
          return { status: 'unavailable', error: 'wxarc 尚未提供可核对的图片，等待图片同步' };
        }
        const bytes = ev.id === 102 ? gifNormal : ev.id === 105 ? gifXmlNoDesc : ev.id === 107 ? gifDm : gifStatic;
        const preview = ev.id === 103 ? 'static' : 'animated';
        const hex = ev.id === 102 ? 'a' : ev.id === 105 ? 'd' : ev.id === 107 ? 'e' : 'b';
        return {
          status: 'ok',
          bytes,
          image: {
            path: '', hash: String(ev.id), mediaType: 'image/gif', bytes: bytes.length,
            source: '/emoji/' + hex.repeat(32), status: 'read', sticker: true, preview,
          },
        };
      },
    },
  });
  t.after(async () => auto.close());
  const cur = auto.settings();
  auto.save({ ...cur.policy, enabled: true, mode: 'send', provider: 'p', model: 'm', ownId: 'wxid_bot', instructions: 'hi', allChats: true }, cur.revision);
  const ts = Math.floor(Date.now() / 1000);
  const addEv = (ev: Record<string, unknown>) =>
    store.db
      .prepare('INSERT INTO events(kind,event_id,payload,received_at) VALUES (?,?,?,?)')
      .run('text', Number(ev.id), JSON.stringify(ev), new Date().toISOString());
  addEv({ id: 101, kind: 'text', session: 'fun@chatroom', session_name: '摸鱼群', sender: '张三', senderId: 'wxid_zs', text: '哈哈哈笑死我了', ts, local_type: 1 });
  addEv({ id: 102, kind: 'text', session: 'fun@chatroom', session_name: '摸鱼群', sender: '张三', senderId: 'wxid_zs', text: '<emoji desc="爆笑"/>', ts, local_type: 47 });
  addEv({ id: 103, kind: 'text', session: 'fun@chatroom', session_name: '摸鱼群', sender: '李四', senderId: 'wxid_ls', text: '[动画表情]', ts, local_type: 47 });
  addEv({ id: 104, kind: 'text', session: 'secret@chatroom', session_name: '机密群', sender: '王五', senderId: 'wxid_ww', text: '[动画表情]', ts, local_type: 47 });
  addEv({ id: 105, kind: 'text', session: 'fun@chatroom', session_name: '摸鱼群', sender: '李四', senderId: 'wxid_ls', text: 'custom_id_99:\n<?xml version="1.0"?><msg><emoji md5="dddddddddddddddddddddddddddddddd"/></msg>', ts, local_type: 47 });
  addEv({ id: 106, kind: 'text', session: 'alice_dm', session_name: '私聊对象', sender: 'Alice', senderId: 'alice_dm', text: '机密口令绝密信息', ts, local_type: 1 });
  addEv({ id: 107, kind: 'text', session: 'alice_dm', session_name: '私聊对象', sender: 'Alice', senderId: 'alice_dm', text: '<emoji desc="晚安"/>', ts, local_type: 47 });

  await auto.collect();
  await auto.flushStickerHarvests();

  assert.deepEqual(readCalls, [102, 103, 105, 107]);
  const items = library.list();
  assert.equal(items.length, 4);
  const first = items.find((i) => i.wechatMd5 === 'a'.repeat(32))!;
  assert.equal(first.caption, '爆笑');
  assert.equal(first.animated, true);
  assert.ok(first.tags.includes('爆笑') && first.tags.some((tag) => tag.includes('笑死')));
  assert.ok(!first.tags.some((tag) => tag.includes('摸鱼群') || tag.includes('wxid_') || tag.includes('张三')));
  const staticItem = items.find((i) => i.wechatMd5 === 'b'.repeat(32))!;
  assert.ok(staticItem);
  assert.equal(staticItem.animated, false);
  const xmlItem = items.find((i) => i.wechatMd5 === 'd'.repeat(32))!;
  assert.equal(xmlItem.caption, '');
  assert.ok(!xmlItem.tags.some((tag) => tag.includes('custom_id_99')));
  const dmItem = items.find((i) => i.wechatMd5 === 'e'.repeat(32))!;
  assert.equal(dmItem.caption, '晚安');
  assert.ok(!dmItem.tags.some((tag) => tag.includes('机密口令')));

  const retryInsert = addEv({ id: 108, kind: 'text', session: 'fun@chatroom', session_name: '摸鱼群', sender: '张三', senderId: 'wxid_zs', text: '<emoji desc="延迟加载"/>', ts, local_type: 47 });
  const retrySeq = Number(retryInsert.lastInsertRowid);
  await auto.collect();
  await auto.flushStickerHarvests();
  assert.deepEqual(readCalls, [102, 103, 105, 107, 108]);
  assert.equal(library.list().find((i) => i.wechatMd5 === 'f'.repeat(32)), undefined);

  const retryGifPath = join(dir, 'retry-anim.gif');
  writeFileSync(retryGifPath, gifRetry);
  await auto.harvestEnrichedSticker({
    seq: retrySeq,
    id: 108,
    kind: 'text',
    session: 'fun@chatroom',
    text: '<emoji desc="延迟加载"/>',
    ts,
    local_type: 47,
    image: {
      path: retryGifPath,
      hash: 'retry108',
      mediaType: 'image/gif',
      bytes: gifRetry.length,
      source: '/emoji/' + 'f'.repeat(32),
      status: 'read',
      sticker: true,
      preview: 'unknown',
    },
  });
  const retryItem = library.list().find((i) => i.wechatMd5 === 'f'.repeat(32));
  assert.ok(retryItem);
  assert.equal(retryItem.animated, true);
  assert.equal(retryItem.caption, '延迟加载');
  assert.equal(scheduledAutoTags.length, 5);
  assert.ok(scheduledAutoTags.includes(retryItem.id));

  const upgradedAnimPath = join(dir, 'upgrade-static.gif');
  writeFileSync(upgradedAnimPath, makeGif(32, 32, 3, 2));
  await auto.harvestEnrichedSticker({
    seq: retrySeq + 1,
    id: 109,
    kind: 'text',
    session: 'fun@chatroom',
    text: '[动画表情]',
    ts,
    local_type: 47,
    image: {
      path: upgradedAnimPath,
      hash: 'upgrade109',
      mediaType: 'image/gif',
      bytes: makeGif(32, 32, 3, 2).length,
      source: '/emoji/' + 'b'.repeat(32),
      status: 'read',
      sticker: true,
      preview: 'unknown',
    },
  });
  assert.equal(scheduledAutoTags.length, 6);
  assert.equal(scheduledAutoTags[5], staticItem.id);
});

test('unified wxarc_sticker_search (library-first vs panel fallback) and owner-gated wxarc_sticker_library', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'wxarc-sticker-tools-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = openHubDb({ inMemory: true });
  t.after(() => db.close());
  const hub = createHubService({}, { db, guard: createDoorGuard() });
  hub.registerSessionPrincipal({ sessionId: 'owner-sess', role: 'owner_session', tier: 3, trustLevel: 'owner' });
  hub.registerSessionPrincipal({ sessionId: 'ext-sess', role: 'external_chat', tier: 0, trustLevel: 'untrusted', boundRoomKey: 'wechat:g@chatroom' });

  const tools = new Map<string, { def: Record<string, any>; opts?: Record<string, any> }>();
  const disposers: Array<() => unknown> = [];
  let attSeq = 0;
  const ctx: any = {
    hub,
    watcher: hub,
    attachments: {
      saveImage: async (input: { data: Buffer; mediaType: string; name?: string }) => ({
        attachmentId: `att_${++attSeq}`, mediaType: input.mediaType,
        bytes: input.data.length, width: 16, height: 16, name: input.name,
      }),
    },
    tools: {
      register: (def: Record<string, any>, opts?: Record<string, any>) => {
        tools.set(def.name, { def, opts });
        return () => tools.delete(def.name);
      },
    },
    on: () => () => {},
    provide: () => {},
    systemPrompt: { section: () => () => {} },
    agents: { get: () => undefined },
    get: (name: string) =>
      ({ hub, watcher: hub, tools: ctx.tools, webServer: ctx.webServer } as Record<string, unknown>)[name],
    effect: (fn: () => (() => void) | void) => { const d = fn(); if (typeof d === 'function') disposers.push(d); },
    inject: (_deps: string[], cb: (child: any) => void) => cb(ctx),
    webServer: { host: '127.0.0.1', port: 19997, register: () => () => {} },
    connection: { requestRejection: () => undefined },
    llm: { prepareCall: async () => ({ config: {}, stream: async function* () {} }) },
    logger: { warn: () => {}, info: () => {} },
  };
  t.after(async () => { for (const d of disposers.reverse()) await d(); });

  apply(ctx, { stateDir: dir, url: 'http://127.0.0.1:28765', pollMs: 60_000, retain: 100, wxarcHome: dir, stickerLibraryDir: join(dir, 'stickers') });
  const searchTool = tools.get('wxarc_sticker_search')!;
  const libraryTool = tools.get('wxarc_sticker_library')!;

  assert.equal(libraryTool.opts?.when?.({ agent: { id: 'ext-sess' } }), false);
  assert.equal(libraryTool.opts?.when?.({ agent: { id: 'owner-sess' } }), true);
  assert.equal(searchTool.opts?.when?.({ agent: { id: 'owner-sess' } }), true);
  assert.equal(taskReusable({ name: 'wxarc_sticker_library', arguments: { action: 'search' } }), true);
  assert.equal(taskReusable({ name: 'wxarc_sticker_library', arguments: { action: 'remove' } }), false);
  await assert.rejects(() => libraryTool.def.execute({ action: 'list' }, { agent: { id: 'ext-sess' } }), /OWNER_TOOL_FORBIDDEN|仅允许/);
  await assert.rejects(
    () => searchTool.def.execute({ query: '猫猫' }, { agent: { id: 'ext-sess' }, signal: AbortSignal.timeout(5000) }),
    /OWNER_TOOL_FORBIDDEN|仅允许/,
  );
  await assert.rejects(
    () => searchTool.def.execute({ query: '猫猫' }, { agent: { id: 'owner-sess', session: { header: { delegationDepth: 1 } } }, signal: AbortSignal.timeout(5000) }),
    /OWNER_TOOL_FORBIDDEN|仅允许/,
  );

  const gifFile = join(dir, 'cat.gif');
  writeFileSync(gifFile, makeGif(24, 24, 2, 7));
  const imported = await libraryTool.def.execute({ action: 'import', filePath: gifFile, tags: ['猫猫', '开心'], caption: '开心小猫' }, { agent: { id: 'owner-sess' } });
  assert.equal(imported.ok, true);
  const stickerId = imported.item.stickerId as string;

  const hit = await searchTool.def.execute({ query: '猫猫' }, { agent: { id: 'owner-sess' }, signal: AbortSignal.timeout(5000) });
  assert.equal(hit.source, 'library');
  assert.equal(hit.items[0].stickerId, stickerId);
  assert.equal(hit.images.length, 1);
  const rendered = searchTool.def.output.render({}, hit);
  assert.ok(!rendered[0].text.includes('"images"') && rendered[1].type === 'image');

  const missOwner = await searchTool.def.execute({ query: '完全不存在' }, { agent: { id: 'owner-sess' }, signal: AbortSignal.timeout(5000) });
  assert.equal(missOwner.source, 'library');
  assert.equal(missOwner.items.length, 0);
  await assert.rejects(
    () => searchTool.def.execute({ query: '测试', source: 'panel' }, { agent: { id: 'owner-sess' }, signal: AbortSignal.timeout(5000) }),
    /仅支持在微信自动回复/,
  );

  const tagged = await libraryTool.def.execute({ action: 'tag', stickerId, tags: ['猫猫', '点赞'], caption: '点赞猫' }, { agent: { id: 'owner-sess' } });
  assert.equal(tagged.ok, true);
  assert.equal((await libraryTool.def.execute({ action: 'search', query: '点赞' }, { agent: { id: 'owner-sess' } })).images.length, 1);
  assert.equal((await libraryTool.def.execute({ action: 'remove', stickerId }, { agent: { id: 'owner-sess' } })).ok, true);
  assert.equal((await libraryTool.def.execute({ action: 'stats' }, { agent: { id: 'owner-sess' } })).count, 0);
});

test('2-bubble [Text] -> [Sticker] reply combo and proactive stickerId DoorGuard staging -> approveDraft replay', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'wxarc-sticker-combo-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir);
  t.after(() => store.close());
  const library = new StickerLibrary({ dir: join(dir, 'stickers') });
  t.after(() => library.close());
  const seeded = await library.harvest({ bytes: makeGif(20, 20, 2, 9), mime: 'image/gif', tags: ['收到'], caption: '收到表情', source: 'manual' });
  const stickerId = seeded.item!.id;

  const combo = parseDecision(JSON.stringify({ action: 'reply', text: '收到啦', stickerId, reason: 'combo' }), 'text', false, true);
  assert.equal(combo.stickerId, stickerId);
  const solo = parseDecision(JSON.stringify({ action: 'sticker', stickerId, reason: 'solo' }), 'text', false, true);
  assert.equal(solo.text, '');
  assert.equal(solo.stickerId, stickerId);

  const sequence: string[] = [];
  const auto = new Automation({
    store: store as any,
    listener: { status: () => ({ healthy: true }), wechatRoot: '' },
    cua: {
      prepare: async (job: any) => {
        sequence.push(`text:${job.decision.text}`);
        return async () => ({ confirmed: true, detail: 'ok' });
      },
    },
    wxarcHome: dir,
    stickerLibrary: library,
    outgoingStickerSender: {
      prepare: async (job: any) => {
        sequence.push(`sticker:${job.label}`);
        return async () => ({ confirmed: true, detail: 'sticker ok' });
      },
    } as any,
    resolveTarget: async (ev) => ({ kind: 'text', sourceId: ev.session, title: '产品群', search: '产品群', wechatId: ev.session }),
  });
  t.after(async () => auto.close());
  const cur = auto.settings();
  auto.save({ ...cur.policy, enabled: true, mode: 'send', provider: 'p', model: 'm', ownId: 'wxid_bot', instructions: 'hi', allChats: true }, cur.revision);
  const ts = Math.floor(Date.now() / 1000);
  store.db
    .prepare("INSERT INTO automation_jobs(event_seq,source_key,revision,event,rule,status,decision,detail,created_at,updated_at) VALUES (1,'k1',?,?,?,'draft',?,'',?,?)")
    .run(cur.revision + 1, JSON.stringify({ kind: 'text', session: 'team@chatroom', senderId: 'wxid_u', text: '辛苦了', ts, local_type: 1 }), JSON.stringify({ kind: 'text', sourceId: 'team@chatroom', title: '产品群' }), JSON.stringify(combo), Date.now(), Date.now());
  await auto.deliver(auto.job(1), AbortSignal.timeout(5000));
  assert.deepEqual(sequence, ['text:收到啦', 'sticker:收到表情']);
  assert.equal(library.get(stickerId)?.useCount, 1);

  sequence.length = 0;
  const hubDb = openHubDb({ inMemory: true });
  t.after(() => hubDb.close());
  const hub = createHubService({}, { db: hubDb, guard: createDoorGuard() });
  hub.registerSessionPrincipal({ sessionId: 'owner-root', role: 'owner_session', tier: 3, trustLevel: 'owner' });
  const regTools = new Map<string, any>();
  const wxBridge = createWxarcBridge({ automation: auto, listener: { status: () => ({ healthy: true }) } });
  attachWatcherBridge(
    { hub, tools: { register: (def) => { regTools.set(def.name, def); return () => regTools.delete(def.name); } } },
    hub,
    { mode: 'cordis', ownId: 'wxid_bot', allowedTargets: ['team@chatroom'], requireApprovalByDefault: true, resolveSticker: (id) => library.get(id) },
    wxBridge,
  );
  const sendTool = regTools.get('wxarc_proactive_send');
  assert.equal((await sendTool.execute({ chatId: 'team@chatroom', stickerId: 'missing1234' }, { agent: { id: 'owner-root' } })).status, 'failed');

  const direct = await sendTool.execute(
    { chatId: 'team@chatroom', text: '直接开会提醒', stickerId, idempotencyKey: 'pro-stk-direct' },
    { agent: { id: 'owner-root' } },
  );
  assert.equal(direct.status, 'executed');
  assert.deepEqual(sequence, ['text:直接开会提醒', 'sticker:收到表情']);
  assert.equal(library.get(stickerId)?.useCount, 2);

  sequence.length = 0;
  const staged = await sendTool.execute(
    { chatId: 'team@chatroom', text: '下午开会啦', stickerId, idempotencyKey: 'pro-stk-1', stageOnly: true },
    { agent: { id: 'owner-root' } },
  );
  assert.equal(staged.status, 'staged');
  const draft = hub.listDrafts({ status: 'pending_approval' }).find((d) => d.id === staged.draftId)!;
  assert.ok(draft.previewText.includes(`[表情包: ${stickerId}]`));
  assert.equal(draft.payload.stickerId, stickerId);

  const approved = await hub.approveDraft(draft.id);
  assert.equal(approved.status, 'executed');
  assert.deepEqual(sequence, ['text:下午开会啦', 'sticker:收到表情']);
  assert.equal(library.get(stickerId)?.useCount, 3);

  const liveListener: { status: () => { healthy: boolean }; wechatRoot?: string } = { status: () => ({ healthy: true }), wechatRoot: undefined };
  let failSticker = false;
  const soloSeq: string[] = [];
  const soloDir = mkdtempSync(join(tmpdir(), 'wxarc-sticker-solo-'));
  t.after(() => rmSync(soloDir, { recursive: true, force: true }));
  const soloStore = new Store(soloDir);
  t.after(() => soloStore.close());
  const soloAuto = new Automation({
    store: soloStore as any,
    listener: liveListener,
    cua: { prepare: async (j: any) => { soloSeq.push(`text:${j.decision.text}`); return async () => ({ confirmed: true }); } },
    wxarcHome: dir,
    stickerLibrary: library,
    resolveTarget: async (ev) => ({ kind: 'text', sourceId: ev.session, title: '产品群', search: '产品群', wechatId: ev.session }),
  });
  t.after(async () => soloAuto.close());
  liveListener.wechatRoot = '/tmp/dynamic-wechat-root';
  assert.equal((soloAuto.outgoingStickerSender as any).confirm.wechatRoot, '/tmp/dynamic-wechat-root');
  soloAuto.outgoingStickerSender = {
    prepare: async (job: any) => {
      if (failSticker) throw new Error('paste boom');
      soloSeq.push(`sticker:${job.label}`);
      return async () => ({ confirmed: true, detail: 'ok' });
    },
  } as any;
  const sc = soloAuto.settings();
  soloAuto.save({ ...sc.policy, enabled: true, mode: 'send', provider: 'p', model: 'm', ownId: 'wxid_bot', instructions: 'hi', allChats: true }, sc.revision);
  const atEvent = { kind: 'text', session: 'team@chatroom', senderId: 'wxid_u', text: '@bot 哈哈', ts, local_type: 1, mentions: { status: 'resolved', atMe: true, mentions: [{ id: 'wxid_bot' }] } };
  soloStore.db
    .prepare("INSERT INTO automation_jobs(event_seq,source_key,revision,event,rule,status,decision,detail,created_at,updated_at) VALUES (1,'s1',?,?,?,'draft',?,'',?,?)")
    .run(sc.revision + 1, JSON.stringify(atEvent), JSON.stringify({ kind: 'text', sourceId: 'team@chatroom', title: '产品群' }), JSON.stringify(solo), Date.now(), Date.now());
  await soloAuto.deliver(soloAuto.job(1), AbortSignal.timeout(5000));
  assert.deepEqual(soloSeq, ['sticker:收到表情']);
  assert.equal(library.get(stickerId)?.useCount, 4);

  soloSeq.length = 0;
  failSticker = true;
  soloStore.db
    .prepare("INSERT INTO automation_jobs(event_seq,source_key,revision,event,rule,status,decision,detail,created_at,updated_at) VALUES (2,'s2',?,?,?,'draft',?,'',?,?)")
    .run(sc.revision + 1, JSON.stringify(atEvent), JSON.stringify({ kind: 'text', sourceId: 'team@chatroom', title: '产品群' }), JSON.stringify(solo), Date.now(), Date.now());
  await assert.rejects(() => soloAuto.deliver(soloAuto.job(2), AbortSignal.timeout(5000)), /paste boom/);
  assert.deepEqual(soloSeq, []);

  const httpHubDb = openHubDb({ inMemory: true });
  t.after(() => httpHubDb.close());
  const httpHub = createHubService({}, { db: httpHubDb, guard: createDoorGuard() });
  httpHub.registerSessionPrincipal({ sessionId: 'http-owner', role: 'owner_session', tier: 3, trustLevel: 'owner' });
  const httpTools = new Map<string, any>();
  const httpDisposers: Array<() => unknown> = [];
  const httpDir = mkdtempSync(join(tmpdir(), 'wxarc-sticker-http-'));
  t.after(() => rmSync(httpDir, { recursive: true, force: true }));
  const httpCtx: any = {
    hub: httpHub,
    watcher: httpHub,
    on: () => () => {},
    provide: () => {},
    systemPrompt: { section: () => () => {} },
    agents: { get: () => undefined },
    tools: { register: (def: any) => { httpTools.set(def.name, def); return () => httpTools.delete(def.name); } },
    get: (n: string) => ({ hub: httpHub, watcher: httpHub, tools: httpCtx.tools, webServer: httpCtx.webServer } as Record<string, unknown>)[n],
    effect: (fn: () => (() => void) | void) => { const d = fn(); if (typeof d === 'function') httpDisposers.push(d); },
    inject: (_deps: string[], cb: (child: any) => void) => cb(httpCtx),
    webServer: { host: '127.0.0.1', port: 19996, register: () => () => {} },
    connection: { requestRejection: () => undefined },
    llm: { prepareCall: async () => ({ config: {}, stream: async function* () {} }) },
    logger: { warn: () => {}, info: () => {} },
  };
  t.after(async () => { for (const d of httpDisposers.reverse()) await d(); });
  apply(httpCtx, {
    stateDir: httpDir,
    url: 'http://127.0.0.1:28765',
    pollMs: 60_000,
    retain: 100,
    wxarcHome: httpDir,
    mode: 'http',
    allowedTargets: ['team@chatroom'],
    requireApprovalByDefault: true,
  });
  const httpSend = httpTools.get('wxarc_proactive_send');
  const remoteStaged = await httpSend.execute(
    { chatId: 'team@chatroom', stickerId: 'remote1234567890', idempotencyKey: 'http-stk-1', stageOnly: true },
    { agent: { id: 'http-owner' } },
  );
  assert.equal(remoteStaged.status, 'staged');
});

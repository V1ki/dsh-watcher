import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createDoorGuard, createHubService, openHubDb } from '@local/dsh-hub';
import { Automation } from '../src/automation.js';
import { createWxarcBridge } from '../src/bridge.js';
import { Store } from '../src/core.js';
import { apply, attachWatcherBridge, StickerLibrary } from '../src/index.js';
import { loadLocalImage } from '../src/outgoing-image.js';
import type { WechatToolDefinition } from '../src/send-sink.js';

function makeStaticGif(width = 24, height = 24): Buffer {
  const header = Buffer.alloc(19);
  header.write('GIF89a', 0, 6, 'ascii');
  header.writeUInt16LE(width, 6);
  header.writeUInt16LE(height, 8);
  header[10] = 0x80;
  header.set([0, 0, 0, 255, 255, 255], 13);
  const frame = Buffer.from([
    0x21, 0xf9, 0x04, 0x00, 0x0a, 0x00, 0x00, 0x00,
    0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0, 0x02, 0x02, 0x44, 0x01, 0x00,
    0x3b,
  ]);
  return Buffer.concat([header, frame]);
}

function makeTinyPng(): Buffer {
  return Buffer.from(
    '89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de' +
      '0000000c49444154789c63f8cfc000000301010018dd8db00000000049454e44ae426082',
    'hex',
  );
}

test('wxarc_proactive_send aligns default target to controllerId, executes directly for verified tier-3 root sessions across all targets, and honors explicit stageOnly + imagePath/stickerId validation', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'wxarc-proactive-media-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir);
  t.after(() => store.close());
  const library = new StickerLibrary({ dir: join(dir, 'stickers') });
  t.after(() => library.close());

  const seeded = await library.harvest({
    bytes: makeStaticGif(),
    mime: 'image/gif',
    tags: ['中', '猫'],
    caption: '简笔画白猫举拳中',
    source: 'manual',
  });
  const stickerId = seeded.item!.id;
  const pngPath = join(dir, 'report-shot.png');
  writeFileSync(pngPath, makeTinyPng());
  const fakePngPath = join(dir, 'fake.png');
  writeFileSync(fakePngPath, Buffer.from('not-a-png'));

  const sentEvents: string[] = [];
  const auto = new Automation({
    store: store as any,
    listener: { status: () => ({ healthy: true }), wechatRoot: '' },
    cua: {
      prepare: async (job: any) => {
        sentEvents.push(`text:${job.event.session}:${job.decision.text}`);
        return async () => ({ confirmed: true, detail: 'ok' });
      },
    },
    wxarcHome: dir,
    stickerLibrary: library,
    prepareOutgoingImage: async (_auto: any, job: any) => {
      sentEvents.push(`image:${job.event.session}:${job.decision.image}`);
      return async () => ({ confirmed: true, detail: 'image ok' });
    },
    outgoingStickerSender: {
      prepare: async (job: any) => {
        sentEvents.push(`sticker:${job.session}:${job.label}`);
        return async () => ({ confirmed: true, detail: 'sticker ok' });
      },
    } as any,
    resolveTarget: async (ev) => ({
      kind: 'text',
      sourceId: ev.session,
      title: ev.session === 'wxid_owner_viki' ? 'viki' : '项目群',
      search: ev.session === 'wxid_owner_viki' ? 'viki' : '项目群',
      wechatId: ev.session,
      route: ev.session.endsWith('@chatroom') ? 'group' : 'dm',
    }),
  });
  t.after(async () => auto.close());

  const cur = auto.settings();
  auto.save(
    {
      ...cur.policy,
      enabled: true,
      mode: 'send',
      provider: 'p',
      model: 'm',
      ownId: 'wxid_bot_knight',
      controllerId: 'wxid_owner_viki',
      instructions: 'hi',
      allChats: true,
    },
    cur.revision,
  );

  const hubDb = openHubDb({ inMemory: true });
  t.after(() => hubDb.close());
  const hub = createHubService({}, { db: hubDb, guard: createDoorGuard() });
  hub.registerSessionPrincipal({
    sessionId: 'owner-root',
    role: 'owner_session',
    tier: 3,
    trustLevel: 'owner',
  });
  hub.markSessionTainted('owner-root', 'read_owner_vault');

  const regTools = new Map<string, WechatToolDefinition>();
  const wxBridge = createWxarcBridge({
    automation: auto,
    listener: { status: () => ({ healthy: true }) },
  });
  attachWatcherBridge(
    {
      hub,
      tools: {
        register: (def) => {
          regTools.set(def.name, def);
          return () => regTools.delete(def.name);
        },
      },
    },
    hub,
    {
      mode: 'cordis',
      ownId: 'wxid_bot_knight',
      defaultNotifyTarget: '',
      allowedTargets: [],
      requireApprovalByDefault: true,
      resolveControllerId: () => auto.settings().policy.controllerId || undefined,
      isTargetAllowed: (chatId) => {
        const policy = auto.settings().policy;
        if (chatId === 'filehelper' || chatId === policy.controllerId) return true;
        if (policy.allChats) return true;
        return policy.rules.some((r) => r.kind === 'text' && r.sourceId === chatId);
      },
      validateImagePath: (p) => {
        loadLocalImage(p);
      },
      resolveSticker: (id) => library.get(id),
    },
    wxBridge,
  );

  const sendTool = regTools.get('wxarc_proactive_send')!;
  const baseExec = { agent: { id: 'owner-root', session: { id: 'owner-root', header: { delegationDepth: 0 } } } };

  const directSticker = await sendTool.execute(
    { reason: '主人要求随便发一个表情包', stickerId, idempotencyKey: 'direct-sticker-1' },
    { ...baseExec, callId: 'call-sticker-1' },
  );
  assert.equal(directSticker.status, 'executed');
  assert.deepEqual(sentEvents, ['sticker:wxid_owner_viki:简笔画白猫举拳中']);
  assert.equal(library.get(stickerId)?.useCount, 1);

  const duplicateSticker = await sendTool.execute(
    { reason: '主人要求随便发一个表情包', stickerId, idempotencyKey: 'direct-sticker-1' },
    { ...baseExec, callId: 'call-sticker-dup' },
  );
  assert.equal(duplicateSticker.status, 'skipped');
  assert.equal(sentEvents.length, 1);

  const directContact = await sendTool.execute(
    { chatId: 'wxid_contact_alice', text: '好友直发测试', reason: 'contact dm' },
    { ...baseExec, callId: 'call-contact-1' },
  );
  assert.equal(directContact.status, 'executed');
  assert.equal(sentEvents[1], 'text:wxid_contact_alice:好友直发测试');

  const badExt = await sendTool.execute({ imagePath: join(dir, 'bad.txt') }, { ...baseExec, callId: 'call-bad-1' });
  assert.equal(badExt.status, 'failed');
  assert.match(badExt.detail ?? '', /\.png/);

  const badRel = await sendTool.execute({ imagePath: 'relative/foo.png' }, { ...baseExec, callId: 'call-bad-rel' });
  assert.equal(badRel.status, 'failed');
  assert.match(badRel.detail ?? '', /absolute/);

  const hugePngPath = join(dir, 'oversized.png');
  const hugeBuf = Buffer.alloc(8 * 1024 * 1024 + 1);
  makeTinyPng().copy(hugeBuf, 0);
  writeFileSync(hugePngPath, hugeBuf);
  const draftsBeforeBadImg = hub.listDrafts({ status: 'pending_approval' }).length;
  const badHuge = await sendTool.execute({ imagePath: hugePngPath }, { ...baseExec, callId: 'call-bad-huge' });
  assert.equal(badHuge.status, 'failed');
  assert.match(badHuge.detail ?? '', /8 MiB/);
  assert.equal(hub.listDrafts({ status: 'pending_approval' }).length, draftsBeforeBadImg);

  const badMagic = await sendTool.execute({ imagePath: fakePngPath }, { ...baseExec, callId: 'call-bad-2' });
  assert.equal(badMagic.status, 'failed');
  assert.equal(hub.listDrafts({ status: 'pending_approval' }).length, draftsBeforeBadImg);

  const stagedImg = await sendTool.execute(
    { chatId: 'wxid_owner_viki', imagePath: pngPath, reason: 'stage png', stageOnly: true },
    { ...baseExec, callId: 'call-img-stage' },
  );
  assert.equal(stagedImg.status, 'staged');
  const imgDraft = hub.listDrafts({ status: 'pending_approval' }).find((d) => d.id === stagedImg.draftId)!;
  assert.match(imgDraft.previewText, /\[图片: report-shot\.png\]/);
  assert.equal(imgDraft.payload.imagePath, pngPath);
  const approvedImg = await hub.approveDraft(imgDraft.id);
  assert.equal(approvedImg.status, 'executed');
  assert.equal(sentEvents[2], 'image:wxid_owner_viki:report-shot.png');

  const directCombo = await sendTool.execute(
    { chatId: 'team@chatroom', text: '看看截图', imagePath: pngPath, reason: 'group image' },
    { ...baseExec, callId: 'call-img-combo' },
  );
  assert.equal(directCombo.status, 'executed');
  assert.deepEqual(sentEvents.slice(3), [
    'text:team@chatroom:看看截图',
    'image:team@chatroom:report-shot.png',
  ]);

  const explicitStage = await sendTool.execute(
    { chatId: 'wxid_owner_viki', imagePath: pngPath, stageOnly: true },
    { ...baseExec, callId: 'call-explicit-stage' },
  );
  assert.equal(explicitStage.status, 'staged');

  hub.registerSessionPrincipal({
    sessionId: 'ext-room',
    role: 'external_chat',
    tier: 0,
    trustLevel: 'untrusted',
    boundRoomKey: 'team@chatroom',
  });
  hub.registerSessionPrincipal({
    sessionId: 'worker-t3',
    role: 'worker',
    tier: 3,
    trustLevel: 'owner',
  });
  await assert.rejects(
    () =>
      sendTool.execute(
        { chatId: 'wxid_owner_viki', text: 'nope' },
        { agent: { id: 'ext-room', session: { id: 'ext-room', header: { delegationDepth: 0 } } } },
      ),
    /tier-3/,
  );
  await assert.rejects(
    () =>
      sendTool.execute(
        { chatId: 'wxid_owner_viki', text: 'nope' },
        { agent: { id: 'worker-t3', session: { id: 'worker-t3', header: { delegationDepth: 0 } } } },
      ),
    /tier-3/,
  );
  await assert.rejects(
    () =>
      sendTool.execute(
        { chatId: 'wxid_owner_viki', text: 'nope' },
        {
          agent: {
            id: 'owner-sub',
            session: { id: 'owner-sub', header: { delegationDepth: 1, parentSessionId: 'owner-root', origin: 'subagent' } },
          },
        },
      ),
    /Subagents are not permitted/,
  );

  const latest = auto.settings();
  auto.save(
    {
      ...latest.policy,
      allChats: false,
      rules: [
        {
          kind: 'text',
          sourceId: 'allowed@chatroom',
          title: '允许群',
          search: '允许群',
          wechatId: 'allowed@chatroom',
        },
      ],
    },
    latest.revision,
  );
  const blockedRoom = await sendTool.execute(
    { chatId: 'unlisted@chatroom', text: 'nope' },
    { ...baseExec, callId: 'call-restricted' },
  );
  assert.equal(blockedRoom.status, 'skipped');
  assert.match(blockedRoom.detail ?? '', /allowedTargets/);
});

test('apply() default Config aligns omitted chatId to policy controllerId and allows controllerId without cordis.patch.yml overrides', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'wxarc-apply-default-target-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = openHubDb({ inMemory: true });
  t.after(() => db.close());
  const hub = createHubService({}, { db, guard: createDoorGuard() });
  hub.registerSessionPrincipal({
    sessionId: 'owner-apply',
    role: 'owner_session',
    tier: 3,
    trustLevel: 'owner',
  });

  const store = new Store(dir);
  const seedAuto = new Automation({
    store: store as any,
    listener: { status: () => ({ healthy: true }), wechatRoot: '' },
    cua: {},
    wxarcHome: dir,
  });
  const seedCur = seedAuto.settings();
  seedAuto.save(
    {
      ...seedCur.policy,
      enabled: true,
      mode: 'send',
      provider: 'p',
      model: 'm',
      ownId: 'wxid_bot_knight',
      controllerId: 'wxid_owner_live',
      instructions: 'hi',
      allChats: true,
      rules: [],
    },
    seedCur.revision,
  );
  await seedAuto.close();
  store.close();

  const tools = new Map<string, WechatToolDefinition>();
  const disposers: Array<() => unknown> = [];
  const ctx: any = {
    hub,
    watcher: hub,
    tools: {
      register: (def: WechatToolDefinition) => {
        tools.set(def.name, def);
        return () => tools.delete(def.name);
      },
    },
    on: () => () => {},
    provide: () => {},
    systemPrompt: { section: () => () => {} },
    agents: { get: () => undefined },
    get: (name: string) =>
      ({ hub, watcher: hub, tools: ctx.tools, webServer: ctx.webServer } as Record<string, unknown>)[name],
    effect: (fn: () => (() => void) | void) => {
      const d = fn();
      if (typeof d === 'function') disposers.push(d);
    },
    inject: (_deps: string[], cb: (child: any) => void) => cb(ctx),
    webServer: { host: '127.0.0.1', port: 19996, register: () => () => {} },
    connection: { requestRejection: () => undefined },
    llm: { prepareCall: async () => ({ config: {}, stream: async function* () {} }) },
    logger: { warn: () => {}, info: () => {} },
  };
  t.after(async () => {
    for (const d of disposers.reverse()) await d();
  });

  apply(ctx, {
    stateDir: dir,
    url: 'http://127.0.0.1:1',
    pollMs: 60_000,
    retain: 100,
    wxarcHome: dir,
    defaultNotifyTarget: '',
    allowedTargets: [],
  });

  const sendTool = tools.get('wxarc_proactive_send')!;
  const staged = await sendTool.execute(
    { text: '默认目标应指向主人私聊', stageOnly: true },
    { agent: { id: 'owner-apply', session: { id: 'owner-apply', header: { delegationDepth: 0 } } } },
  );
  assert.equal(staged.status, 'staged');
  const draft = hub.listDrafts({ status: 'pending_approval' }).find((d) => d.id === staged.draftId)!;
  assert.equal((draft.target as { chatId?: string }).chatId, 'wxid_owner_live');
});

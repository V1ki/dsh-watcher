import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  createDoorGuard,
  createHubService,
  openHubDb,
  type VaultVisibility,
} from '@local/dsh-hub';
import { AgentBridge } from '../src/agent.js';
import { Store } from '../src/core.js';
import {
  OWNER_GROUP_CROSS_READ_TOOLS,
  WxarcBridgeSecurityError,
  apply,
  assertOwnerToolAuthorized,
  isOwnerToolVisible,
} from '../src/index.js';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6dGAAAAAASUVORK5CYII=',
  'base64',
);
const HASH = 'a'.repeat(64);
const OWNER_SOURCE_KEY = 'b'.repeat(64);

test('wxarc_read_media tool wiring: saveImage + render stripping bytes, sticky taint vs external, and group readonly downgrade', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'wxarc-media-wiring-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const db = openHubDb({ inMemory: true });
  t.after(() => db.close());
  const hub = createHubService({}, { db, guard: createDoorGuard() });

  let postDownloadCalls = 0;
  const server = createServer((req, res) => {
    const url = req.url || '';
    if (url.startsWith('/api/downloads')) {
      if (req.method === 'POST') postDownloadCalls += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ worker_online: true, jobs: [] }));
      return;
    }
    if (url === '/api/sessions') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([]));
      return;
    }
    if (url === '/api/message/201') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 201,
          session: 'work@chatroom',
          sender: '同事',
          text: '[图片]',
          ts: 1700005001,
          local_type: 3,
          rich: { media: { status: 'available', url: `/media/${HASH}` } },
          original_available: false,
          can_download_original: true,
        }),
      );
      return;
    }
    if (url === '/api/message/202') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 202,
          session: 'ext@chatroom',
          sender: '群友',
          text: '[图片]',
          ts: 1700005002,
          local_type: 3,
          rich: { media: { status: 'available', url: `/media/${HASH}` } },
          original_available: true,
          can_download_original: false,
        }),
      );
      return;
    }
    if (url === `/media/${HASH}`) {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(PNG);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const savedCalls: Array<{ data: Buffer; mediaType: string; name?: string }> = [];
  const tools = new Map<string, { def: Record<string, any>; opts?: Record<string, any> }>();
  const disposers: Array<() => unknown> = [];
  const circles: Record<string, VaultVisibility> = {
    'ext@chatroom': 'external',
    'work@chatroom': 'work',
  };
  const registerTool = (def: Record<string, any>, opts?: Record<string, any>) => {
    tools.set(def.name, { def, opts });
    return () => tools.delete(def.name);
  };
  const ctx: any = {
    hub,
    watcher: hub,
    personaWardrobe: {
      resolveVaultVisibility: (roomKey: string): VaultVisibility =>
        circles[roomKey] ?? 'owner_private',
    },
    attachments: {
      saveImage: async (input: { data: Buffer; mediaType: string; name?: string }) => {
        savedCalls.push(input);
        return {
          attachmentId: `att_${savedCalls.length}`,
          mediaType: input.mediaType,
          bytes: input.data.length,
          name: input.name,
        };
      },
    },
    on: () => () => {},
    provide: () => {},
    systemPrompt: { section: () => () => {} },
    agents: { get: () => undefined },
    connection: { requestRejection: () => undefined },
    webServer: { host: '127.0.0.1', port: 19998, register: () => () => {} },
    effect: (fn: () => () => unknown) => disposers.push(fn()),
    inject: (keys: string[], fn: (child: any) => void) => {
      if (keys.includes('tools')) {
        fn({ effect: (ef: () => () => unknown) => disposers.push(ef()), tools: { register: registerTool } });
      }
      if (keys.includes('hub')) {
        fn({ hub, watcher: hub, effect: (ef: () => () => unknown) => disposers.push(ef()), tools: { register: registerTool } });
      }
    },
    logger: { info() {}, warn() {}, error() {} },
  };
  t.after(async () => {
    for (const d of disposers.reverse()) await d();
  });

  apply(ctx, {
    stateDir: dir,
    url: 'http://127.0.0.1:1',
    pollMs: 3000,
    retain: 1000,
    nasArchiveUrl: baseUrl,
    defaultNotifyTarget: 'filehelper',
    allowedTargets: ['filehelper'],
    requireApprovalByDefault: false,
  });

  const entry = tools.get('wxarc_read_media');
  assert.ok(entry);
  assert.equal(typeof entry.opts?.when, 'function');

  hub.registerSessionPrincipal({ sessionId: 'owner-ext', role: 'owner_session', tier: 3, trustLevel: 'owner' });
  hub.registerSessionPrincipal({ sessionId: 'owner-priv', role: 'owner_session', tier: 3, trustLevel: 'owner' });
  hub.registerSessionPrincipal({ sessionId: 'worker-1', role: 'worker', tier: 2, trustLevel: 'triage' });
  hub.registerSessionPrincipal({ sessionId: 'group-cross', role: 'external_chat', tier: 0, trustLevel: 'untrusted', boundRoomKey: '990002@chatroom' });

  const ownerExtAgent = { id: 'owner-ext', session: { header: { delegationDepth: 0 } } };
  const ownerPrivAgent = { id: 'owner-priv', session: { header: { delegationDepth: 0 } } };
  const workerAgent = { id: 'worker-1', session: { header: { delegationDepth: 0 } } };
  const subagent = { id: 'owner-ext', session: { header: { delegationDepth: 1, parentSession: 'owner-ext' } } };

  assert.equal(entry.opts!.when({ agent: ownerExtAgent }), true);
  assert.equal(entry.opts!.when({ agent: workerAgent }), false);
  assert.equal(entry.opts!.when({ agent: subagent }), false);

  const extOut = await entry.def.execute({ nasMessageIds: [202] }, { agent: ownerExtAgent });
  assert.equal(hub.isSessionTainted('owner-ext'), false);
  assert.equal(hub.isTurnPrivateRead('owner-ext'), false);
  assert.equal(savedCalls.length, 1);
  assert.deepEqual(savedCalls[0]?.data, PNG);
  assert.equal(extOut.items[0].attachmentId, 'att_1');
  assert.equal('bytes' in extOut.items[0], false);

  const rendered = entry.def.output.render({}, extOut);
  assert.equal(rendered.length, 2);
  assert.equal(rendered[0].type, 'text');
  assert.equal(rendered[1].type, 'image');
  assert.equal(rendered[1].attachment.attachmentId, 'att_1');
  const renderedDetails = JSON.parse(rendered[0].text) as Record<string, unknown>;
  assert.equal('images' in renderedDetails, false);
  assert.equal('bytes' in (renderedDetails.items as Array<Record<string, unknown>>)[0]!, false);

  await entry.def.execute({ nasMessageIds: [201] }, { agent: ownerPrivAgent });
  assert.equal(hub.isSessionTainted('owner-priv'), true);
  assert.equal(hub.isTurnPrivateRead('owner-priv'), true);

  hub.setSessionTurnOverride('group-cross', 3, 60_000);
  const groupAgent = { id: 'group-cross', session: { header: { delegationDepth: 0 } } };
  const groupOut = await entry.def.execute(
    { nasMessageIds: [201], downloadOriginal: true },
    { agent: groupAgent },
  );
  assert.equal(groupOut.items[0].downloadStatus, 'readonly_in_group_turn');
  assert.equal(postDownloadCalls, 0);
  assert.equal(hub.isSessionTainted('group-cross'), true);
  assert.equal(hub.isTurnPrivateRead('group-cross'), true);
});

test('agent.ts & index.ts: wxarc_read_media visibility, OWNER_GROUP_CROSS_READ_TOOLS, and ADMIN_ONLY_WXARC_TOOLS', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'wxarc-media-agent-'));
  const store = new Store(dir);
  const db = openHubDb({ inMemory: true });
  const hub = createHubService({}, { db, guard: createDoorGuard() });

  const hooks: Record<string, (...args: any[]) => any> = {};
  const agents = new Map<string, any>();
  const makeAgent = (id: string, cwd: string) => {
    const a: any = {
      id, cwd, session: { header: { delegationDepth: 0, origin: 'user' } },
      inbox: { clear() {} }, model: { select() {} }, whenIdle: async () => {}, cancel() {}, busy: false,
    };
    agents.set(id, a);
    return a;
  };
  const emit = (id: string, type: string, data: Record<string, any>) =>
    hooks['session/event']?.({ id }, { type, data });
  const ctx: any = {
    on: (type: string, fn: (...args: any[]) => any) => {
      hooks[type] = fn;
      return () => { delete hooks[type]; };
    },
    systemPrompt: { section: () => () => {} },
    agents: { get: (id: string) => agents.get(id) },
    approval: { setPolicy() {} },
    permissionPresets: { set() {} },
    llm: { resolveCallConfig: async () => ({}), resolveModelInfo: async () => ({ inputModalities: ['text'] }) },
    workspaceController: { create: async () => ({ created: false, workspace: { workspaceId: 'ws' } }) },
    workspaceRegistry: { get: () => ({ attachSession: async () => {} }) },
    sessionController: {
      resolveAgent: async (id: string) =>
        agents.has(id) ? { agent: agents.get(id) } : { error: { code: 'session/not-found' } },
      create: async ({ sessionId, cwd }: { sessionId: string; cwd: string }) => {
        const a = makeAgent(sessionId, cwd);
        hooks['agent/created']?.({ agent: a });
        return { sessionId };
      },
      rename: async () => {},
      state: async ({ sessionId }: { sessionId: string }) => ({ running: agents.get(sessionId)?.busy || false, queue: [], pendingInput: [] }),
      prompt: async (req: Record<string, any>) => {
        agents.get(req.sessionId).busy = true;
        emit(req.sessionId, 'user/message', { source: { kind: 'user', rpcId: req.requestId } });
        emit(req.sessionId, 'turn/start', { turn: 1 });
      },
    },
  };
  const policy = { ownId: 'wxid_bot', controllerId: 'wxid_owner', adminIds: [], provider: 'test', model: 'test', personaId: 'p1', instructions: '自然回复' };
  const bridge = new AgentBridge(ctx, store, {
    root: join(dir, 'work'),
    personas: { context: () => ({ name: '小助手', memory: [] }) },
    hub,
    isRouterManagedAdmin: () => true,
    settings: () => ({ revision: 1, policy }),
  });
  t.after(async () => {
    await bridge.close();
    store.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  assert.equal(OWNER_GROUP_CROSS_READ_TOOLS.has('wxarc_read_media'), true);
  const gate = hooks['tools/pre-execute'];

  const runOwnerGroup = await bridge.start(
    {
      event: {
        id: 100, kind: 'text', session: '990002@chatroom', session_name: '闲聊群',
        sender: '主人', senderId: 'wxid_owner', sourceKey: OWNER_SOURCE_KEY, local_type: 1,
        text: '@小助手\u2005 看看别的群发的截图',
        botNames: ['小助手'],
        mentions: { status: 'unavailable' },
        ts: Math.floor(Date.now() / 1000),
      },
      rule: { title: '闲聊群' },
      policy,
    },
    new AbortController().signal,
  );
  const groupAgent = agents.get(runOwnerGroup.session_id);
  assert.equal(isOwnerToolVisible('wxarc_read_media', groupAgent, hub, bridge), true);
  assert.equal(assertOwnerToolAuthorized('wxarc_read_media', { agent: groupAgent }, hub, bridge), runOwnerGroup.session_id);
  const allowDecision = await gate({ agent: groupAgent, name: 'wxarc_read_media', arguments: {} }, async () => ({ kind: 'ask' }));
  assert.equal(allowDecision.kind, 'allow');
  const webFetchAfter = await gate({ agent: groupAgent, name: 'web_fetch', arguments: { url: 'https://example.com' } }, async () => ({ kind: 'allow' }));
  assert.equal(webFetchAfter.kind, 'deny');

  const runOtherGroup = await bridge.start(
    {
      event: {
        id: 101, kind: 'text', session: '990003@chatroom', session_name: '外部群',
        sender: '路人', senderId: 'wxid_stranger', local_type: 1, text: '@小助手\u2005 看看图片',
      },
      rule: { title: '外部群' },
      policy,
    },
    new AbortController().signal,
  );
  const otherGroupAgent = agents.get(runOtherGroup.session_id);
  assert.equal(isOwnerToolVisible('wxarc_read_media', otherGroupAgent, hub, bridge), false);
  assert.throws(
    () => assertOwnerToolAuthorized('wxarc_read_media', { agent: otherGroupAgent }, hub, bridge),
    (err: unknown) => err instanceof WxarcBridgeSecurityError,
  );
  const denyGroup = await gate({ agent: otherGroupAgent, name: 'wxarc_read_media', arguments: {} }, async () => ({ kind: 'allow' }));
  assert.equal(denyGroup.kind, 'deny');

  const runNonAdminDm = await bridge.start(
    {
      event: {
        id: 102, kind: 'text', session: 'wxid_friend', session_name: '好友',
        sender: '好友', senderId: 'wxid_friend', local_type: 1, text: '帮我查张图',
      },
      rule: { title: '好友' },
      policy,
    },
    new AbortController().signal,
  );
  const friendDmAgent = agents.get(runNonAdminDm.session_id);
  assert.equal(isOwnerToolVisible('wxarc_read_media', friendDmAgent, hub, bridge), false);
  const denyDm = await gate({ agent: friendDmAgent, name: 'wxarc_read_media', arguments: {} }, async () => ({ kind: 'allow' }));
  assert.equal(denyDm.kind, 'deny');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type {
  HubMemoCreateInput,
  HubMemoEngineLike,
  HubMemoPlanCreateInput,
  InboxItem,
  MemoPlanRecord,
  MemoRecord,
  PersonaConfig,
  PersonaKind,
  PersonaMemoryRecord,
  PersonaRecord,
  PersonaWardrobe,
  StagedDraft,
  WorkstreamRecord,
} from '../src/contracts.js';
import { openWatcherDb } from '../src/db.js';
import { createDoorGuard } from '../src/guard.js';
import {
  checkLocalOwnerRequest,
  createWatcherHttpHandler,
  mountHttpRoutes,
  type WatcherHttpTarget,
} from '../src/http-routes.js';

const LOOPBACK_ORIGIN_PREFIX = 'http://127.0.0.1:';

function createMemoryWardrobe(): PersonaWardrobe {
  const personas = new Map<string, PersonaRecord>();
  const memories = new Map<string, PersonaMemoryRecord[]>();
  let nextMemId = 1;

  const seed: PersonaRecord = {
    id: 'double',
    kind: 'double',
    name: '我的分身',
    definition: '克制直接',
    learning: true,
    work: '',
    character: '',
    style: '简短直接',
    styleMeta: {},
    revision: 1,
    memoryCount: 1,
  };
  personas.set(seed.id, seed);
  memories.set(seed.id, [
    {
      id: nextMemId++,
      personaId: 'double',
      scope: 'text:room1',
      eventSeq: 1,
      note: '少用感叹号',
      quote: '别太浮夸',
      at: Date.now(),
      sourceKey: 's1',
      category: '聊天偏好',
      metadata: {},
    },
  ]);

  return {
    list: () => Array.from(personas.values()),
    get: (id: string) => {
      const found = personas.get(id);
      if (!found) throw new Error(`Persona not found: ${id}`);
      return found;
    },
    create: (kind: PersonaKind) => {
      const id = `${kind}-${personas.size + 1}`;
      const record: PersonaRecord = {
        id,
        kind,
        name: kind === 'fiction' ? '新角色' : '新人物',
        definition: '',
        learning: true,
        work: '',
        character: '',
        style: '',
        styleMeta: {},
        revision: 1,
        memoryCount: 0,
      };
      personas.set(id, record);
      memories.set(id, []);
      return record;
    },
    save: (value: PersonaConfig, revision: number) => {
      const cur = personas.get(value.id);
      if (!cur) throw new Error(`Persona not found: ${value.id}`);
      if (cur.revision !== revision) throw new Error('revision conflict');
      const next: PersonaRecord = {
        ...cur,
        ...value,
        style: value.style ?? cur.style,
        revision: cur.revision + 1,
      };
      personas.set(value.id, next);
      return next;
    },
    delete: (id: string) => personas.delete(id),
    getDynamicCard: () => null,
    recordTurnPreference: () => ({ recorded: 0 }),
    listMemories: (id: string, filter?: { scope?: string; limit?: number }) => {
      const list = memories.get(id) ?? [];
      const filtered = filter?.scope ? list.filter((m) => m.scope === filter.scope) : list;
      return filter?.limit ? filtered.slice(0, filter.limit) : filtered;
    },
    editMemory: (id: string, memoryId: number, note: string) => {
      const list = memories.get(id) ?? [];
      const hit = list.find((m) => m.id === memoryId);
      if (!hit) throw new Error('memory not found');
      hit.note = note;
    },
    clearMemories: (id: string, scope?: string) => {
      const list = memories.get(id) ?? [];
      const remaining = scope ? list.filter((m) => m.scope !== scope) : [];
      const deleted = list.length - remaining.length;
      memories.set(id, remaining);
      const cur = personas.get(id);
      if (cur) cur.memoryCount = remaining.length;
      return { deleted };
    },
    learnStyleFromSamples: async (id: string, revision: number) => {
      const cur = personas.get(id);
      if (!cur) throw new Error(`Persona not found: ${id}`);
      if (cur.revision !== revision) throw new Error('revision conflict');
      const next: PersonaRecord = { ...cur, style: '已从样本提炼的短句风格', revision: cur.revision + 1 };
      personas.set(id, next);
      return next;
    },
    previewChat: async (input) => ({
      reply: `[${input.personaId}] 收到：${input.message}`,
      personaId: input.personaId,
      dryRun: true,
      memoryMutated: false,
    }),
    importFromWxarcSqlite: (sourcePath: string) => ({
      personasImported: 0,
      memoriesImported: 0,
      sourcePath,
    }),
  };
}

function createStubWatcher() {
  const db = openWatcherDb({ inMemory: true });
  const guard = createDoorGuard();
  const wardrobe = createMemoryWardrobe();
  const now = new Date().toISOString();

  const inboxItems: InboxItem[] = [
    {
      id: 'ib-1',
      eventId: 'ev-1',
      source: 'github',
      type: 'issue_comment',
      entityKey: 'gh:example-owner/demo#1',
      workstreamId: 'ws-1',
      sessionId: 'sess-1',
      actor: 'alice',
      summary: 'Issue #1 has a new comment',
      tier: 'triage',
      preGateTags: ['external'],
      status: 'unread',
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'ib-2',
      eventId: 'ev-2',
      source: 'wechat',
      type: 'text',
      entityKey: 'wx:room1',
      workstreamId: null,
      sessionId: 'sess-2',
      actor: 'bob',
      summary: '周五演示准备好了吗',
      tier: 'inbox-only',
      preGateTags: [],
      status: 'unread',
      createdAt: now,
      updatedAt: now,
    },
  ];

  const workstreams: WorkstreamRecord[] = [
    {
      id: 'ws-1',
      source: 'github',
      workstreamKey: 'gh:example-owner/demo#1',
      primaryEntityKey: 'gh:example-owner/demo#1',
      entityKeys: ['gh:example-owner/demo#1'],
      workspacePath: '/tmp/demo',
      sessionId: 'sess-1',
      supersededBy: null,
      status: 'active',
      mode: 'repeat',
      trustMode: 'triage',
      deliveryCount: 1,
      maxWakeups: 5,
      ttlExpiresAt: now,
      lastWakeupAt: now,
      configRevision: 1,
      createdAt: now,
      updatedAt: now,
    },
  ];

  const drafts: StagedDraft[] = [
    {
      id: 'dr-1',
      sinkId: 'github.comment',
      action: 'comment',
      workstreamId: 'ws-1',
      sessionId: 'sess-1',
      target: { repo: 'example-owner/demo', number: 1 },
      payload: { body: 'Looks good' },
      previewText: 'Looks good',
      idempotencyKey: 'idem-1',
      status: 'pending_approval',
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'dr-2',
      sinkId: 'wechat.send',
      action: 'send',
      workstreamId: null,
      sessionId: 'sess-2',
      target: { chatId: 'room1' },
      payload: { text: '收到' },
      previewText: '收到',
      idempotencyKey: 'idem-2',
      status: 'uncertain',
      createdAt: now,
      updatedAt: now,
    },
  ];

  const polledSources: string[] = [];
  const connectors = new Map<string, { id: string; label: string; kind: string; panelId?: string; panelLabel?: string }>();
  const subscriptions = new Map<
    string,
    {
      id: string;
      source: string;
      threadKey: string;
      workstreamId: string | null;
      sessionId: string;
      personaId: string | null;
      owner: string;
      status: string;
      metadata: Record<string, unknown>;
      createdAt: string;
      updatedAt: string;
    }
  >();

  const watcher: WatcherHttpTarget = {
    configRevision: 1,
    wardrobe,
    getWardrobe: () => wardrobe,
    guard,
    db,
    registerConnector: (desc) => {
      connectors.set(desc.id, desc);
      return () => connectors.delete(desc.id);
    },
    listConnectors: () => [...connectors.values()],
    registerSubscription: (input) => {
      const key = `${input.source}::${input.threadKey}`;
      const sub = {
        id: `sub-${subscriptions.size + 1}`,
        source: input.source,
        threadKey: input.threadKey,
        workstreamId: input.workstreamId ?? null,
        sessionId: input.sessionId,
        personaId: input.personaId ?? null,
        owner: input.owner ?? 'manual',
        status: input.status ?? 'active',
        metadata: input.metadata ?? {},
        createdAt: now,
        updatedAt: now,
      };
      subscriptions.set(key, sub);
      return sub;
    },
    resolveSubscription: (source, threadKey) => subscriptions.get(`${source}::${threadKey}`) ?? null,
    removeSubscription: (source, threadKey) => subscriptions.delete(`${source}::${threadKey}`),
    listSubscriptions: (filter) =>
      [...subscriptions.values()].filter(
        (s) => (!filter?.source || s.source === filter.source) && (!filter?.status || s.status === filter.status),
      ),
    onUnclaimedEvent: () => () => {},
    registerSource: () => () => {},
    registerResolver: () => () => {},
    registerSink: () => () => {},
    registerRule: () => () => {},
    registerWechatTransport: () => () => {},
    getWechatTransport: () => null,
    ingest: async () => ({ accepted: true }),
    invokeSink: async () => ({ status: 'executed' }),
    approveDraft: async (draftId: string) => {
      const d = drafts.find((x) => x.id === draftId);
      if (!d) throw new Error('draft not found');
      d.status = 'executed';
      return { status: 'executed', draftId };
    },
    discardDraft: async (draftId: string) => {
      const d = drafts.find((x) => x.id === draftId);
      if (!d) throw new Error('draft not found');
      d.status = 'rejected';
    },
    listInbox: (filter) =>
      inboxItems.filter(
        (i) => (!filter?.source || i.source === filter.source) && (!filter?.status || i.status === filter.status),
      ),
    listWorkstreams: (filter) =>
      workstreams.filter(
        (w) =>
          (!filter?.sessionId || w.sessionId === filter.sessionId) &&
          (!filter?.status || w.status === filter.status),
      ),
    cancelWorkstream: (id: string) => {
      const ws = workstreams.find((w) => w.id === id);
      if (!ws) return false;
      ws.status = 'ended';
      return true;
    },
    listDrafts: (filter) => drafts.filter((d) => !filter?.status || d.status === filter.status),
    pollSourceNow: async (sourceId: string) => {
      polledSources.push(sourceId);
      return { polled: 1, events: 2 };
    },
    getStatus: () => ({
      sources: [{ id: 'github', label: 'GitHub' }],
      connectors: [...connectors.values()],
      sinks: [{ id: 'github.comment', label: 'GitHub Comment', kind: 'staged-draft' }],
      wechatTransportMode: 'unavailable',
      activeWorkstreams: workstreams.filter((w) => w.status === 'active').length,
      activeSubscriptions: subscriptions.size,
      unreadInbox: inboxItems.filter((i) => i.status === 'unread').length,
      pendingDrafts: drafts.filter((d) => d.status === 'pending_approval').length,
      autoSessionsThisHour: 0,
      configRevision: 1,
    }),
  };

  return { watcher, db, polledSources };
}

function sendRawRequest(
  port: number,
  method: string,
  reqPath: string,
  headers: Record<string, string> = {},
  body?: unknown,
): Promise<{ status: number; json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        method,
        path: reqPath,
        headers: {
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(payload)) } : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({ status: res.statusCode ?? 0, json: text ? (JSON.parse(text) as Record<string, unknown>) : {} });
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function createStubMemoEngine(
  db: ReturnType<typeof openWatcherDb>,
  checkedMemos: string[] = [],
): HubMemoEngineLike {
  let seq = 0;
  return {
    checkNow: async (memoId: string) => {
      checkedMemos.push(memoId);
      return { triggered: true };
    },
    createMemo: (input: HubMemoCreateInput): MemoRecord => {
      seq += 1;
      const now = new Date().toISOString();
      const id = input.id?.trim() || `stub-memo-${seq}`;
      const timeMode = input.timeMode === 'exact' ? 'exact' : 'window';
      const intent = input.intent ?? (input.kind === 'news_followup' ? 'ambient' : 'explicit');
      const metadata = { ...(input.metadata ?? {}), intent };
      db.db
        .prepare(
          `INSERT INTO memos (
             id, kind, room_key, target_session_id, target_chat_id, source, title, basis,
             window_start, window_end, random_fire_at, interval_hours, expires_at,
             keywords_json, known_facts_json, accept_criteria, official_domains_json,
             status, last_checked_at, next_check_at, notify_wechat_chat_id, result_summary,
             metadata_json, time_mode, target_at, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', NULL, ?, ?, NULL, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.kind,
          input.roomKey,
          input.targetSessionId ?? null,
          input.targetChatId ?? null,
          input.source ?? 'ui',
          input.title ?? input.basis.slice(0, 60),
          input.basis,
          input.windowStart ?? null,
          input.windowEnd ?? null,
          input.randomFireAt ?? null,
          input.intervalHours ?? null,
          input.expiresAt ?? null,
          JSON.stringify(input.keywords ?? []),
          JSON.stringify(input.knownFacts ?? []),
          input.acceptCriteria ?? null,
          JSON.stringify(input.officialDomains ?? []),
          input.nextCheckAt ?? input.targetAt ?? input.windowStart ?? now,
          input.notifyWechatChatId ?? null,
          JSON.stringify(metadata),
          timeMode,
          input.targetAt ?? null,
          now,
          now,
        );
      return {
        id,
        kind: input.kind,
        intent,
        roomKey: input.roomKey,
        targetSessionId: input.targetSessionId ?? null,
        targetChatId: input.targetChatId ?? null,
        source: input.source ?? 'ui',
        title: input.title ?? input.basis.slice(0, 60),
        basis: input.basis,
        windowStart: input.windowStart ?? null,
        windowEnd: input.windowEnd ?? null,
        randomFireAt: input.randomFireAt ?? null,
        intervalHours: input.intervalHours ?? null,
        expiresAt: input.expiresAt ?? null,
        keywords: input.keywords ?? [],
        knownFacts: input.knownFacts ?? [],
        acceptCriteria: input.acceptCriteria ?? null,
        officialDomains: input.officialDomains ?? [],
        status: 'active',
        lastCheckedAt: null,
        nextCheckAt: input.nextCheckAt ?? input.targetAt ?? input.windowStart ?? now,
        notifyWechatChatId: input.notifyWechatChatId ?? null,
        resultSummary: null,
        metadata,
        timeMode,
        targetAt: input.targetAt ?? null,
        createdAt: now,
        updatedAt: now,
      };
    },
    cancelMemo: (memoId: string, reason = 'cancelled_by_ui') => {
      const now = new Date().toISOString();
      const res = db.db
        .prepare("UPDATE memos SET status = 'torn', reason_code = ?, updated_at = ? WHERE id = ? AND status = 'active'")
        .run(reason, now, memoId);
      if (Number(res.changes ?? 0) === 0) return null;
      const row = db.db
        .prepare('SELECT id, kind, room_key, title, basis, status, created_at, updated_at FROM memos WHERE id = ?')
        .get(memoId) as {
        id: string;
        kind: MemoRecord['kind'];
        room_key: string;
        title: string;
        basis: string;
        status: MemoRecord['status'];
        created_at: string;
        updated_at: string;
      };
      return {
        id: row.id,
        kind: row.kind,
        intent: 'explicit',
        roomKey: row.room_key,
        targetSessionId: null,
        targetChatId: null,
        source: 'ui',
        title: row.title,
        basis: row.basis,
        windowStart: null,
        windowEnd: null,
        randomFireAt: null,
        intervalHours: null,
        expiresAt: null,
        keywords: [],
        knownFacts: [],
        acceptCriteria: null,
        officialDomains: [],
        status: row.status,
        lastCheckedAt: null,
        nextCheckAt: null,
        notifyWechatChatId: null,
        resultSummary: null,
        metadata: {},
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      };
    },
  };
}

test('HTTP routes serve status, inbox, workstreams, drafts, memos, personas, source poll, and reject non-loopback requests', async () => {
  const { watcher, db, polledSources } = createStubWatcher();
  const checkedMemos: string[] = [];
  const handler = createWatcherHttpHandler(watcher, {
    memoEngine: createStubMemoEngine(db, checkedMemos),
  });

  const server = http.createServer((req, res) => {
    void handler(req, res);
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const baseUrl = LOOPBACK_ORIGIN_PREFIX + String(port);

  try {
    const statusRes = await fetch(baseUrl + '/local-watcher/status');
    assert.equal(statusRes.status, 200);
    const statusJson = (await statusRes.json()) as Record<string, unknown>;
    assert.equal(statusJson.activeWorkstreams, 1);
    assert.equal(statusJson.unreadInbox, 2);
    assert.equal(statusJson.pendingDrafts, 1);

    const inboxRes = await fetch(baseUrl + '/local-watcher/inbox?source=github');
    const inboxJson = (await inboxRes.json()) as { items: InboxItem[] };
    assert.equal(inboxJson.items.length, 1);
    assert.equal(inboxJson.items[0].source, 'github');

    const wsCancel = await sendRawRequest(port, 'POST', '/local-watcher/workstreams/ws-1/cancel', {}, {});
    assert.equal(wsCancel.status, 200);
    assert.equal(wsCancel.json.ok, true);

    const draftsRes = await fetch(baseUrl + '/local-watcher/drafts');
    const draftsJson = (await draftsRes.json()) as { drafts: StagedDraft[] };
    assert.equal(draftsJson.drafts.length, 2);

    const approveRes = await sendRawRequest(port, 'POST', '/local-watcher/drafts/dr-1/approve', {}, {});
    assert.equal(approveRes.status, 200);
    assert.equal(approveRes.json.status, 'executed');

    const discardRes = await sendRawRequest(port, 'POST', '/local-watcher/drafts/dr-2/discard', {}, { reason: 'stale' });
    assert.equal(discardRes.status, 200);
    assert.equal(discardRes.json.ok, true);

    const createMemoRes = await sendRawRequest(port, 'POST', '/local-watcher/memos', {}, {
      kind: 'long_watch',
      roomKey: 'gh:example-owner/demo#223',
      targetSessionId: 'sess-223',
      title: '蹲官方 ACP 发布',
      basis: '等官方正式发布文档后提醒',
      keywords: ['ACP', 'release'],
    });
    assert.equal(createMemoRes.status, 201);
    const createdMemo = createMemoRes.json.memo as { id: string; kind: string; status: string };
    assert.equal(createdMemo.kind, 'long_watch');
    assert.equal(createdMemo.status, 'active');

    const listMemosRes = await fetch(baseUrl + '/local-watcher/memos?status=active');
    const listMemosJson = (await listMemosRes.json()) as { memos: Array<{ id: string }> };
    assert.equal(listMemosJson.memos.length, 1);

    const checkMemoRes = await sendRawRequest(port, 'POST', `/local-watcher/memos/${createdMemo.id}/check`, {}, {});
    assert.equal(checkMemoRes.status, 200);
    assert.equal(checkMemoRes.json.checked, true);
    assert.deepEqual(checkedMemos, [createdMemo.id]);

    const cancelMemoRes = await sendRawRequest(port, 'POST', `/local-watcher/memos/${createdMemo.id}/cancel`, {}, {});
    assert.equal(cancelMemoRes.status, 200);
    assert.equal((cancelMemoRes.json.memo as { status: string }).status, 'torn');

    const personasRes = await fetch(baseUrl + '/local-watcher/personas');
    const personasJson = (await personasRes.json()) as { personas: PersonaRecord[] };
    assert.equal(personasJson.personas.length, 1);

    const createdPersonaRes = await sendRawRequest(port, 'POST', '/local-watcher/personas', {}, { kind: 'fiction' });
    assert.equal(createdPersonaRes.status, 201);
    const newPersona = createdPersonaRes.json.persona as PersonaRecord;

    const updatedPersonaRes = await sendRawRequest(port, 'PUT', `/local-watcher/personas/${newPersona.id}`, {}, {
      revision: newPersona.revision,
      persona: { ...newPersona, name: '星野', work: '测试作品', character: '星野' },
    });
    assert.equal(updatedPersonaRes.status, 200);
    assert.equal((updatedPersonaRes.json.persona as PersonaRecord).name, '星野');

    const memoriesRes = await fetch(baseUrl + '/local-watcher/personas/double/memories');
    const memoriesJson = (await memoriesRes.json()) as { memories: PersonaMemoryRecord[] };
    assert.equal(memoriesJson.memories.length, 1);

    const editMemRes = await sendRawRequest(port, 'PUT', '/local-watcher/personas/double/memories/1', {}, {
      note: '更简短',
    });
    assert.equal(editMemRes.status, 200);
    assert.equal(editMemRes.json.note, '更简短');

    const learnRes = await sendRawRequest(port, 'POST', '/local-watcher/personas/double/learn-style', {}, {});
    assert.equal(learnRes.status, 200);
    assert.equal((learnRes.json.persona as PersonaRecord).style, '已从样本提炼的短句风格');

    const previewRes = await sendRawRequest(port, 'POST', '/local-watcher/personas/double/preview', {}, {
      message: '明天去不去？',
    });
    assert.equal(previewRes.status, 200);
    assert.equal(previewRes.json.dryRun, true);
    assert.equal(previewRes.json.memoryMutated, false);

    const delMemRes = await sendRawRequest(port, 'DELETE', '/local-watcher/personas/double/memories');
    assert.equal(delMemRes.status, 200);
    assert.equal(delMemRes.json.deleted, 1);

    const pollRes = await sendRawRequest(port, 'POST', '/local-watcher/sources/github/poll', {}, {});
    assert.equal(pollRes.status, 200);
    assert.deepEqual(polledSources, ['github']);

    const badHost = await sendRawRequest(port, 'GET', '/local-watcher/status', { Host: 'evil.example.com' });
    assert.equal(badHost.status, 403);
    assert.equal(badHost.json.error, 'loopback_host_only');

    const crossSite = await sendRawRequest(port, 'GET', '/local-watcher/status', {
      'Sec-Fetch-Site': 'cross-site',
    });
    assert.equal(crossSite.status, 403);
    assert.equal(crossSite.json.error, 'cross_site_blocked');

    const remoteGate = await checkLocalOwnerRequest(
      {
        socket: { remoteAddress: '203.0.113.10' },
        headers: { host: '127.0.0.1' },
      } as unknown as http.IncomingMessage,
    );
    assert.equal(remoteGate.ok, false);
    assert.equal(remoteGate.status, 403);

    const connGate = await checkLocalOwnerRequest(
      {
        socket: { remoteAddress: '127.0.0.1' },
        headers: { host: '127.0.0.1' },
      } as unknown as http.IncomingMessage,
      { requestRejection: () => 'denied' },
    );
    assert.equal(connGate.ok, false);
    assert.equal(connGate.status, 403);
    assert.equal(connGate.error, 'connection_rejected');

    const registered: string[] = [];
    const dispose = mountHttpRoutes(
      {
        webServer: {
          register: (method, routePath) => {
            registered.push(`${method} ${routePath}`);
            return () => {};
          },
        },
      },
      watcher,
    );
    assert.ok(registered.includes('GET /local-watcher/status'));
    assert.ok(registered.includes('POST /local-watcher/memos'));
    assert.ok(registered.includes('POST /local-watcher/personas/:id/preview'));
    assert.ok(!registered.includes('GET /local-watcher/github/config'));
    dispose();
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
  }
});

test('HTTP routes normalize /local-hub/* and /local-watcher/*, serve connectors & subscriptions, and return 503 without personaWardrobe', async () => {
  const { watcher, db } = createStubWatcher();
  watcher.registerConnector({
    id: 'github',
    label: 'GitHub',
    kind: 'connector',
    panelId: 'dsh-github-panel',
    panelLabel: 'GitHub',
  });
  const noWardrobeHub: WatcherHttpTarget = {
    ...watcher,
    wardrobe: null,
    getWardrobe: () => null,
  };

  const mountedPrefixes: string[] = [];
  const disposeMounted = mountHttpRoutes(
    {
      webServer: {
        register: (route: { path: string }) => {
          mountedPrefixes.push(route.path);
          return () => {};
        },
      },
    },
    noWardrobeHub,
  );
  assert.deepEqual(mountedPrefixes, ['/local-hub', '/local-watcher']);
  disposeMounted();

  const handler = createWatcherHttpHandler(noWardrobeHub, {
    memoEngine: createStubMemoEngine(db),
  });
  const server = http.createServer((req, res) => {
    void handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const hubStatus = await sendRawRequest(port, 'GET', '/local-hub/status');
    assert.equal(hubStatus.status, 200);
    assert.equal(Array.isArray(hubStatus.json.connectors), true);

    const connRes = await sendRawRequest(port, 'GET', '/local-hub/connectors');
    assert.equal(connRes.status, 200);
    assert.equal((connRes.json.connectors as unknown[]).length, 1);

    const createdSub = await sendRawRequest(port, 'POST', '/local-hub/subscriptions', {}, {
      source: 'github',
      threadKey: 'github:example-owner/demo#9',
      sessionId: 'sess-9',
      owner: 'manual',
    });
    assert.equal(createdSub.status, 201);
    assert.equal((createdSub.json.subscription as { sessionId: string }).sessionId, 'sess-9');

    const listedSub = await sendRawRequest(port, 'GET', '/local-watcher/subscriptions?source=github');
    assert.equal(listedSub.status, 200);
    assert.equal((listedSub.json.subscriptions as unknown[]).length, 1);

    const delSub = await sendRawRequest(
      port,
      'DELETE',
      '/local-hub/subscriptions?source=github&threadKey=' + encodeURIComponent('github:example-owner/demo#9'),
    );
    assert.equal(delSub.status, 200);
    assert.equal(delSub.json.ok, true);

    const persona503 = await sendRawRequest(port, 'GET', '/local-hub/personas');
    assert.equal(persona503.status, 503);
    assert.equal(persona503.json.error, 'persona_service_unavailable');

    const explicitMemo = await sendRawRequest(port, 'POST', '/local-hub/memos', {}, {
      kind: 'time_nudge',
      basis: '提醒下午交材料',
      roomKey: 'wechat:wxid_demo',
    });
    assert.equal(explicitMemo.status, 201);
    assert.equal((explicitMemo.json.memo as { intent?: string }).intent, 'explicit');

    const ambientMemo = await sendRawRequest(port, 'POST', '/local-hub/memos', {}, {
      kind: 'news_followup',
      basis: '关注官方动态',
      roomKey: 'wechat:wxid_demo',
    });
    assert.equal(ambientMemo.status, 201);
    assert.equal((ambientMemo.json.memo as { intent?: string }).intent, 'ambient');

    const overrideMemo = await sendRawRequest(port, 'POST', '/local-hub/memos', {}, {
      kind: 'time_nudge',
      intent: 'ambient',
      basis: '随缘聊聊',
      roomKey: 'wechat:wxid_demo',
    });
    assert.equal(overrideMemo.status, 201);
    assert.equal((overrideMemo.json.memo as { intent?: string }).intent, 'ambient');

    const listedMemos = await sendRawRequest(port, 'GET', '/local-hub/memos?roomKey=' + encodeURIComponent('wechat:wxid_demo'));
    assert.equal(listedMemos.status, 200);
    assert.equal((listedMemos.json.memos as Array<{ intent?: string }>).every((m) => m.intent === 'explicit' || m.intent === 'ambient'), true);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
  }
});

test('dsh 0.3.0-rc.2 peer auth, legacy 0.2.x fallback, and fail-closed mountHttpRoutes behavior', async () => {
  const { watcher, db } = createStubWatcher();
  const mounted: Array<{
    path: string;
    auth?: string;
    handler: (
      req: http.IncomingMessage,
      res: http.ServerResponse,
      peer?: { principal?: { kind?: string }; signal?: { aborted?: boolean } },
    ) => unknown;
  }> = [];
  let admitThrowCalls = 0;
  let currentConnection:
    | {
        requestRejection?: (req: http.IncomingMessage) => unknown;
        admit?: (req: http.IncomingMessage) => unknown;
      }
    | undefined = {
    admit: () => {
      admitThrowCalls += 1;
      throw new Error('cannot get property "connection.authentication" without inject');
    },
  };

  const webServer = {
    register: (route: (typeof mounted)[number]) => {
      mounted.push(route);
      return () => {};
    },
  };

  const dispose = mountHttpRoutes(
    {
      get: (name: string) => {
        if (name === 'webServer') return webServer;
        if (name === 'connection') return currentConnection;
        return undefined;
      },
    },
    watcher,
  );

  assert.equal(mounted.length, 2);
  assert.equal(mounted[0].path, '/local-hub');
  assert.equal(mounted[0].auth, 'required');
  assert.equal(mounted[1].path, '/local-watcher');
  assert.equal(mounted[1].auth, 'required');

  let activePeer: { principal?: { kind?: string }; signal?: { aborted?: boolean } } | undefined = {
    principal: { kind: 'owner' },
    signal: { aborted: false },
  };
  const server = http.createServer((req, res) => {
    void mounted[0].handler(req, res, activePeer);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const ownerRes = await sendRawRequest(port, 'GET', '/local-hub/status');
    assert.equal(ownerRes.status, 200);
    assert.equal(admitThrowCalls, 0);

    const wrongOriginRes = await sendRawRequest(port, 'GET', '/local-hub/status', {
      origin: 'http://evil.example',
    });
    assert.equal(wrongOriginRes.status, 403);
    assert.equal(wrongOriginRes.json.error, 'origin_not_loopback');

    activePeer = { principal: { kind: 'guest' }, signal: { aborted: false } };
    const guestRes = await sendRawRequest(port, 'GET', '/local-hub/status');
    assert.equal(guestRes.status, 403);
    assert.equal(guestRes.json.error, 'owner_required');

    activePeer = { principal: { kind: 'owner' }, signal: { aborted: true } };
    const abortedRes = await sendRawRequest(port, 'GET', '/local-hub/status');
    assert.equal(abortedRes.status, 401);
    assert.equal(abortedRes.json.error, 'peer_aborted');

    activePeer = undefined;
    const throwingAdmitRes = await sendRawRequest(port, 'GET', '/local-hub/status');
    assert.equal(throwingAdmitRes.status, 401);
    assert.equal(throwingAdmitRes.json.error, 'connection_auth_failed');
    assert.equal(admitThrowCalls, 1);

    currentConnection = { admit: () => ({ rejection: 401 }) };
    const rejectedAdmitRes = await sendRawRequest(port, 'GET', '/local-hub/status');
    assert.equal(rejectedAdmitRes.status, 401);
    assert.equal(rejectedAdmitRes.json.error, 'connection_rejected');

    currentConnection = {};
    const emptyConnRes = await sendRawRequest(port, 'GET', '/local-hub/status');
    assert.equal(emptyConnRes.status, 401);
    assert.equal(emptyConnRes.json.error, 'connection_auth_unavailable');

    currentConnection = undefined;
    const missingConnRes = await sendRawRequest(port, 'GET', '/local-hub/status');
    assert.equal(missingConnRes.status, 401);
    assert.equal(missingConnRes.json.error, 'connection_auth_unavailable');

    currentConnection = {
      requestRejection: (req) => (req.headers.cookie === 'ok=1' ? undefined : 401),
    };
    const legacyDenied = await sendRawRequest(port, 'GET', '/local-hub/status');
    assert.equal(legacyDenied.status, 401);
    const legacyAllowed = await sendRawRequest(port, 'GET', '/local-hub/status', {
      cookie: 'ok=1',
    });
    assert.equal(legacyAllowed.status, 200);
  } finally {
    dispose();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
  }
});

test('HTTP routes resolve late-registered memoEngine dynamically, preserve all active memos beyond 100 history rows, and serve memo-plans routes', async () => {
  const { watcher, db } = createStubWatcher();
  const mounted: Array<{
    path: string;
    handler: (
      req: http.IncomingMessage,
      res: http.ServerResponse,
      peer?: { principal?: { kind?: string }; signal?: { aborted?: boolean } },
    ) => unknown;
  }> = [];

  const dispose = mountHttpRoutes(
    {
      webServer: {
        register: (route: (typeof mounted)[number]) => {
          mounted.push(route);
          return () => {};
        },
      },
    },
    watcher,
  );

  const ownerPeer = { principal: { kind: 'owner' }, signal: { aborted: false } };
  const server = http.createServer((req, res) => {
    void mounted[0].handler(req, res, ownerPeer);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const oldTs = '2026-11-01T00:00:00.000Z';
    db.db
      .prepare(
        `INSERT INTO memos (
           id, kind, room_key, title, basis, status, next_check_at, created_at, updated_at
         ) VALUES ('old-active-lw', 'long_watch', 'gh:org/repo#223', '蹲官方发布', '盯 Issue #223', 'active', ?, ?, ?)`,
      )
      .run(oldTs, oldTs, oldTs);

    const insertHistory = db.db.prepare(
      `INSERT INTO memos (
         id, kind, room_key, title, basis, status, created_at, updated_at
       ) VALUES (?, 'time_nudge', 'wechat:room-hist', '历史便签', '历史提醒', 'fired', ?, ?)`,
    );
    for (let i = 0; i < 120; i += 1) {
      const ts = new Date(Date.UTC(2026, 11, 1, 0, i, 0)).toISOString();
      insertHistory.run(`hist-${i}`, ts, ts);
    }

    const listAll = await sendRawRequest(port, 'GET', '/local-hub/memos');
    assert.equal(listAll.status, 200);
    const listedMemos = listAll.json.memos as MemoRecord[];
    assert.equal(listedMemos.some((m) => m.id === 'old-active-lw'), true);
    assert.equal(listedMemos.length, 101);

    const checkUnavailable = await sendRawRequest(port, 'POST', '/local-hub/memos/old-active-lw/check', {}, {});
    assert.equal(checkUnavailable.status, 503);
    assert.equal(checkUnavailable.json.ok, false);
    assert.equal(checkUnavailable.json.checked, false);
    assert.equal(checkUnavailable.json.error, 'memo_engine_unavailable');
    const afterFailedCheck = db.db
      .prepare("SELECT last_checked_at FROM memos WHERE id = 'old-active-lw'")
      .get() as { last_checked_at: string | null };
    assert.equal(afterFailedCheck.last_checked_at, null);

    const now = new Date().toISOString();
    db.db
      .prepare(
        `INSERT INTO memo_plans (
           id, room_key, title, basis, schedule_kind, time_mode, status, next_due_at, created_at, updated_at
         ) VALUES ('plan-db-1', 'wechat:room-1', '八段锦', '每天傍晚做八段锦', 'daily', 'window', 'active', ?, ?, ?)`,
      )
      .run(now, now, now);

    const dbPlansRes = await sendRawRequest(port, 'GET', '/local-hub/memo-plans');
    assert.equal(dbPlansRes.status, 200);
    assert.equal((dbPlansRes.json.plans as MemoPlanRecord[]).length, 1);
    assert.equal((dbPlansRes.json.plans as MemoPlanRecord[])[0].id, 'plan-db-1');

    const pauseUnavailable = await sendRawRequest(port, 'POST', '/local-hub/memo-plans/plan-db-1/pause', {}, {});
    assert.equal(pauseUnavailable.status, 503);
    assert.equal(pauseUnavailable.json.error, 'memo_engine_unavailable');

    const badAction = await sendRawRequest(port, 'POST', '/local-hub/memo-plans/plan-db-1/delete', {}, {});
    assert.equal(badAction.status, 400);
    assert.equal(badAction.json.error, 'invalid_plan_action');

    const lateCalls: string[] = [];
    const planState: MemoPlanRecord = {
      id: 'plan-db-1',
      roomKey: 'wechat:room-1',
      targetSessionId: null,
      targetChatId: 'room-1',
      accountId: null,
      source: 'manual',
      title: '八段锦',
      basis: '每天傍晚做八段锦',
      intent: 'explicit',
      scheduleKind: 'daily',
      timeMode: 'window',
      timezone: 'Asia/Shanghai',
      rule: { windowStartTime: '17:30', windowEndTime: '18:30' },
      override: null,
      status: 'active',
      pausedUntil: null,
      occurrenceSeq: 1,
      nextDueAt: now,
      lastTriggeredAt: null,
      lastCompletedAt: null,
      unansweredStreak: 0,
      revision: 1,
      notifyWechatChatId: null,
      metadata: {},
      createdAt: now,
      updatedAt: now,
    };

    const lateEngine: HubMemoEngineLike = {
      checkNow: async (memoId: string) => {
        lateCalls.push(`check:${memoId}`);
        return { action: 'deferred', reason: 'late_engine_ok' };
      },
      createMemo: (input) => {
        lateCalls.push(`create:${input.title}`);
        const createdAt = new Date().toISOString();
        db.db
          .prepare(
            `INSERT INTO memos (id, kind, room_key, title, basis, status, time_mode, target_at, created_at, updated_at)
             VALUES ('engine-created-1', ?, ?, ?, ?, 'active', ?, ?, ?, ?)`,
          )
          .run(
            input.kind,
            input.roomKey,
            input.title ?? '',
            input.basis,
            input.timeMode ?? 'window',
            input.targetAt ?? null,
            createdAt,
            createdAt,
          );
        return {
          id: 'engine-created-1',
          kind: input.kind,
          intent: input.intent ?? 'explicit',
          roomKey: input.roomKey,
          targetSessionId: input.targetSessionId ?? null,
          targetChatId: input.targetChatId ?? null,
          source: input.source ?? 'ui',
          title: input.title ?? '',
          basis: input.basis,
          windowStart: input.windowStart ?? null,
          windowEnd: input.windowEnd ?? null,
          randomFireAt: input.randomFireAt ?? null,
          intervalHours: input.intervalHours ?? null,
          expiresAt: input.expiresAt ?? null,
          keywords: input.keywords ?? [],
          knownFacts: input.knownFacts ?? [],
          acceptCriteria: input.acceptCriteria ?? null,
          officialDomains: input.officialDomains ?? [],
          status: 'active',
          lastCheckedAt: null,
          nextCheckAt: input.nextCheckAt ?? null,
          notifyWechatChatId: input.notifyWechatChatId ?? null,
          resultSummary: null,
          metadata: input.metadata ?? {},
          timeMode: input.timeMode ?? 'window',
          targetAt: input.targetAt ?? null,
          createdAt,
          updatedAt: createdAt,
        };
      },
      cancelMemo: (memoId, reason) => {
        lateCalls.push(`cancel:${memoId}:${reason ?? ''}`);
        const res = db.db
          .prepare("UPDATE memos SET status = 'torn', reason_code = ? WHERE id = ? AND status = 'active'")
          .run(reason ?? 'cancelled_by_ui', memoId);
        if (Number(res.changes ?? 0) === 0) return null;
        return {
          id: memoId,
          kind: 'time_nudge',
          intent: 'explicit',
          roomKey: 'wechat:room-1',
          targetSessionId: null,
          targetChatId: null,
          source: 'ui',
          title: '准点吃药',
          basis: '16:00 准点提醒',
          windowStart: null,
          windowEnd: null,
          randomFireAt: null,
          intervalHours: null,
          expiresAt: null,
          keywords: [],
          knownFacts: [],
          acceptCriteria: null,
          officialDomains: [],
          status: 'torn',
          lastCheckedAt: null,
          nextCheckAt: null,
          notifyWechatChatId: null,
          resultSummary: null,
          metadata: {},
          createdAt: now,
          updatedAt: now,
        };
      },
      listPlans: () => [planState],
      pausePlan: (planId, opts) => {
        if (planId !== planState.id) return null;
        lateCalls.push(`pause:${planId}:${opts?.reason ?? ''}`);
        planState.status = 'paused';
        planState.revision += 1;
        return { ...planState };
      },
      resumePlan: (planId) => {
        if (planId !== planState.id) return null;
        lateCalls.push(`resume:${planId}`);
        planState.status = 'active';
        planState.revision += 1;
        return { ...planState };
      },
      skipPlan: (planId) => {
        if (planId !== planState.id) return null;
        lateCalls.push(`skip:${planId}`);
        planState.occurrenceSeq += 1;
        return { ...planState };
      },
      cancelPlan: (planId) => {
        if (planId !== planState.id) return null;
        lateCalls.push(`cancelPlan:${planId}`);
        planState.status = 'cancelled';
        return { ...planState };
      },
    };
    watcher.memoEngine = lateEngine;

    const checkNowRes = await sendRawRequest(port, 'POST', '/local-hub/memos/old-active-lw/check', {}, {});
    assert.equal(checkNowRes.status, 200);
    assert.equal(checkNowRes.json.ok, true);
    assert.equal(checkNowRes.json.checked, true);
    assert.deepEqual(lateCalls, ['check:old-active-lw']);

    const createViaEngine = await sendRawRequest(port, 'POST', '/local-hub/memos', {}, {
      kind: 'time_nudge',
      title: '准点吃药',
      basis: '16:00 准点提醒',
      roomKey: 'wechat:room-1',
      timeMode: 'exact',
      targetAt: '2026-12-16T16:00:00+08:00',
    });
    assert.equal(createViaEngine.status, 201);
    assert.equal((createViaEngine.json.memo as MemoRecord).id, 'engine-created-1');
    assert.equal((createViaEngine.json.memo as MemoRecord).targetAt, '2026-12-16T16:00:00+08:00');

    const cancelViaEngine = await sendRawRequest(port, 'POST', '/local-hub/memos/engine-created-1/cancel', {}, {
      reason: 'manual_stop',
    });
    assert.equal(cancelViaEngine.status, 200);
    assert.equal((cancelViaEngine.json.memo as MemoRecord).status, 'torn');

    const pauseRes = await sendRawRequest(port, 'POST', '/local-hub/memo-plans/plan-db-1/pause', {}, {
      reason: 'on_vacation',
    });
    assert.equal(pauseRes.status, 200);
    assert.equal((pauseRes.json.plan as MemoPlanRecord).status, 'paused');

    const resumeRes = await sendRawRequest(port, 'POST', '/local-hub/memo-plans/plan-db-1/resume', {}, {});
    assert.equal(resumeRes.status, 200);
    assert.equal((resumeRes.json.plan as MemoPlanRecord).status, 'active');

    const skipRes = await sendRawRequest(port, 'POST', '/local-hub/memo-plans/plan-db-1/skip', {}, {});
    assert.equal(skipRes.status, 200);
    assert.equal((skipRes.json.plan as MemoPlanRecord).occurrenceSeq, 2);

    const cancelPlanRes = await sendRawRequest(port, 'POST', '/local-hub/memo-plans/plan-db-1/cancel', {}, {});
    assert.equal(cancelPlanRes.status, 200);
    assert.equal((cancelPlanRes.json.plan as MemoPlanRecord).status, 'cancelled');

    const missingPlanRes = await sendRawRequest(port, 'POST', '/local-hub/memo-plans/missing/pause', {}, {});
    assert.equal(missingPlanRes.status, 404);
    assert.equal(missingPlanRes.json.error, 'memo_plan_not_found');
  } finally {
    dispose();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
  }
});

test('HTTP mutating memo & plan routes require memoEngine (503), reject internal/mismatched fields, validate skip dates, support recurrence, and never hide active plans past 100 rows', async () => {
  const { watcher, db } = createStubWatcher();
  const handler = createWatcherHttpHandler(watcher);
  const server = http.createServer((req, res) => {
    void handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const now = new Date().toISOString();
    db.db
      .prepare(
        `INSERT INTO memos (id, kind, room_key, title, basis, status, created_at, updated_at)
         VALUES ('active-m1', 'time_nudge', 'wechat:room-1', '测试', '提醒喝水', 'active', ?, ?)`,
      )
      .run(now, now);

    const createNoEngine = await sendRawRequest(port, 'POST', '/local-hub/memos', {}, {
      kind: 'time_nudge',
      basis: '不应落库',
      roomKey: 'wechat:room-1',
    });
    assert.equal(createNoEngine.status, 503);
    assert.equal(createNoEngine.json.ok, false);
    assert.equal(createNoEngine.json.error, 'memo_engine_unavailable');

    const createRecurrenceNoEngine = await sendRawRequest(port, 'POST', '/local-hub/memos', {}, {
      kind: 'time_nudge',
      basis: '每天喝水',
      roomKey: 'wechat:room-1',
      recurrence: { scheduleKind: 'daily', time: '09:00' },
    });
    assert.equal(createRecurrenceNoEngine.status, 503);
    assert.equal(createRecurrenceNoEngine.json.error, 'memo_engine_unavailable');

    const cancelNoEngine = await sendRawRequest(port, 'POST', '/local-hub/memos/active-m1/cancel', {}, {});
    assert.equal(cancelNoEngine.status, 503);
    assert.equal(cancelNoEngine.json.ok, false);
    assert.equal(cancelNoEngine.json.error, 'memo_engine_unavailable');
    const stillActive = db.db.prepare("SELECT status FROM memos WHERE id = 'active-m1'").get() as { status: string };
    assert.equal(stillActive.status, 'active');

    const checkNoEngine = await sendRawRequest(port, 'POST', '/local-hub/memos/active-m1/check', {}, {});
    assert.equal(checkNoEngine.status, 503);
    assert.equal(checkNoEngine.json.error, 'memo_engine_unavailable');

    const skipNoEngine = await sendRawRequest(port, 'POST', '/local-hub/memo-plans/plan-1/skip', {}, {});
    assert.equal(skipNoEngine.status, 503);
    assert.equal(skipNoEngine.json.error, 'memo_engine_unavailable');

    const oldActiveTs = '2026-01-01T00:00:00.000Z';
    const oldPausedTs = '2026-01-02T00:00:00.000Z';
    const insertPlan = db.db.prepare(
      `INSERT INTO memo_plans (
         id, room_key, title, basis, schedule_kind, time_mode, status, next_due_at, created_at, updated_at
       ) VALUES (?, 'wechat:room-1', ?, '周期提醒', 'daily', 'window', ?, ?, ?, ?)`,
    );
    insertPlan.run('old-active-plan', '旧活跃计划', 'active', now, oldActiveTs, oldActiveTs);
    insertPlan.run('old-paused-plan', '旧暂停计划', 'paused', now, oldPausedTs, oldPausedTs);
    for (let i = 0; i < 120; i += 1) {
      const ts = new Date(Date.UTC(2026, 11, 1, 0, i, 0)).toISOString();
      insertPlan.run(`term-plan-${i}`, `历史计划-${i}`, i % 2 === 0 ? 'cancelled' : 'ended', null, ts, ts);
    }

    const dbPlansRes = await sendRawRequest(port, 'GET', '/local-hub/memo-plans');
    assert.equal(dbPlansRes.status, 200);
    const dbPlans = dbPlansRes.json.plans as MemoPlanRecord[];
    assert.equal(dbPlans.some((p) => p.id === 'old-active-plan'), true);
    assert.equal(dbPlans.some((p) => p.id === 'old-paused-plan'), true);
    assert.equal(dbPlans.length, 102);

    const createdPlans: HubMemoPlanCreateInput[] = [];
    const skippedDates: Array<string | undefined> = [];
    const baseEngine = createStubMemoEngine(db);
    watcher.memoEngine = {
      ...baseEngine,
      createPlan: (input: HubMemoPlanCreateInput) => {
        createdPlans.push(input);
        const plan: MemoPlanRecord = {
          id: 'created-plan-1',
          roomKey: input.roomKey,
          targetSessionId: input.targetSessionId ?? null,
          targetChatId: input.targetChatId ?? null,
          accountId: null,
          source: input.source ?? 'ui',
          title: input.title ?? '',
          basis: input.basis,
          intent: input.intent ?? 'explicit',
          scheduleKind: input.scheduleKind,
          timeMode: input.timeMode ?? 'window',
          timezone: input.timezone ?? 'Asia/Shanghai',
          rule: input.rule,
          override: null,
          status: 'active',
          pausedUntil: null,
          occurrenceSeq: 1,
          nextDueAt: now,
          lastTriggeredAt: null,
          lastCompletedAt: null,
          unansweredStreak: 0,
          revision: 1,
          notifyWechatChatId: input.notifyWechatChatId ?? null,
          metadata: input.metadata ?? {},
          createdAt: now,
          updatedAt: now,
        };
        return { plan, occurrence: null };
      },
      listPlans: (filter) => {
        const clauses: string[] = [];
        const params: Array<string | number> = [];
        if (filter?.status) {
          clauses.push('status = ?');
          params.push(String(filter.status));
        }
        const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
        const limit = Math.min(500, Math.max(1, Number(filter?.limit) || 100));
        const rows = db.db
          .prepare(`SELECT id, room_key, title, basis, schedule_kind, time_mode, status, created_at, updated_at FROM memo_plans ${where} ORDER BY created_at DESC LIMIT ?`)
          .all(...params, limit) as Array<{
          id: string;
          room_key: string;
          title: string;
          basis: string;
          schedule_kind: MemoPlanRecord['scheduleKind'];
          time_mode: MemoPlanRecord['timeMode'];
          status: MemoPlanRecord['status'];
          created_at: string;
          updated_at: string;
        }>;
        return rows.map((r) => ({
          id: r.id,
          roomKey: r.room_key,
          targetSessionId: null,
          targetChatId: null,
          accountId: null,
          source: 'ui',
          title: r.title,
          basis: r.basis,
          intent: 'explicit',
          scheduleKind: r.schedule_kind,
          timeMode: r.time_mode,
          timezone: 'Asia/Shanghai',
          rule: {},
          override: null,
          status: r.status,
          pausedUntil: null,
          occurrenceSeq: 1,
          nextDueAt: null,
          lastTriggeredAt: null,
          lastCompletedAt: null,
          unansweredStreak: 0,
          revision: 1,
          notifyWechatChatId: null,
          metadata: {},
          createdAt: r.created_at,
          updatedAt: r.updated_at,
        }));
      },
      skipPlan: (planId, opts) => {
        skippedDates.push(opts?.date);
        return {
          id: planId,
          roomKey: 'wechat:room-1',
          targetSessionId: null,
          targetChatId: null,
          accountId: null,
          source: 'ui',
          title: '旧活跃计划',
          basis: '周期提醒',
          intent: 'explicit',
          scheduleKind: 'daily',
          timeMode: 'window',
          timezone: 'Asia/Shanghai',
          rule: {},
          override: null,
          status: 'active',
          pausedUntil: null,
          occurrenceSeq: 2,
          nextDueAt: now,
          lastTriggeredAt: null,
          lastCompletedAt: null,
          unansweredStreak: 0,
          revision: 2,
          notifyWechatChatId: null,
          metadata: {},
          createdAt: now,
          updatedAt: now,
        };
      },
    };

    const enginePlansRes = await sendRawRequest(port, 'GET', '/local-hub/memo-plans');
    assert.equal(enginePlansRes.status, 200);
    const enginePlans = enginePlansRes.json.plans as MemoPlanRecord[];
    assert.equal(enginePlans.some((p) => p.id === 'old-active-plan'), true);
    assert.equal(enginePlans.some((p) => p.id === 'old-paused-plan'), true);
    assert.equal(enginePlans.length, 102);

    for (const forbidden of [
      { planId: 'plan-x' },
      { occurrenceSeq: 3 },
      { planRevision: 2 },
      { deliveryStatus: 'sent' },
      { wechatJobId: 99 },
      { attemptCount: 1 },
    ]) {
      const rejected = await sendRawRequest(port, 'POST', '/local-hub/memos', {}, {
        kind: 'time_nudge',
        basis: '注入内部字段',
        roomKey: 'wechat:room-1',
        ...forbidden,
      });
      assert.equal(rejected.status, 400);
      assert.equal(rejected.json.error, 'forbidden_internal_memo_field');
    }

    const mismatchRes = await sendRawRequest(port, 'POST', '/local-hub/memos', {}, {
      kind: 'time_nudge',
      basis: '目标不一致',
      roomKey: 'wechat:room-a',
      targetChatId: 'room-b',
    });
    assert.equal(mismatchRes.status, 400);
    assert.equal(mismatchRes.json.error, 'room_target_chat_mismatch');

    const consistentRes = await sendRawRequest(port, 'POST', '/local-hub/memos', {}, {
      kind: 'time_nudge',
      basis: '目标一致',
      roomKey: 'wechat:room-a',
      targetChatId: 'room-a',
      timeMode: 'exact',
      targetAt: '2026-12-20T08:00:00Z',
    });
    assert.equal(consistentRes.status, 201);
    assert.equal((consistentRes.json.memo as MemoRecord).targetAt, '2026-12-20T08:00:00Z');
    assert.equal((consistentRes.json.memo as MemoRecord).timeMode, 'exact');

    const recurrenceRes = await sendRawRequest(port, 'POST', '/local-hub/memos', {}, {
      kind: 'time_nudge',
      title: '喝水习惯',
      basis: '每小时提醒喝水',
      roomKey: 'wechat:room-a',
      targetChatId: 'room-a',
      recurrence: {
        scheduleKind: 'interval',
        timeMode: 'exact',
        intervalMinutes: 60,
        activeStartTime: '09:00',
        activeEndTime: '21:00',
      },
    });
    assert.equal(recurrenceRes.status, 201);
    assert.equal((recurrenceRes.json.plan as MemoPlanRecord).id, 'created-plan-1');
    assert.equal(createdPlans.length, 1);
    assert.equal(createdPlans[0].scheduleKind, 'interval');
    assert.equal(createdPlans[0].rule.intervalMinutes, 60);

    const cancelOk = await sendRawRequest(port, 'POST', '/local-hub/memos/active-m1/cancel', {}, {});
    assert.equal(cancelOk.status, 200);
    const cancelAgain = await sendRawRequest(port, 'POST', '/local-hub/memos/active-m1/cancel', {}, {});
    assert.equal(cancelAgain.status, 409);
    assert.equal(cancelAgain.json.error, 'memo_not_active');

    const badSkipFormat = await sendRawRequest(port, 'POST', '/local-hub/memo-plans/old-active-plan/skip', {}, {
      date: '2026/12/16',
    });
    assert.equal(badSkipFormat.status, 400);
    assert.equal(badSkipFormat.json.error, 'invalid_skip_date');

    const badSkipCalendar = await sendRawRequest(port, 'POST', '/local-hub/memo-plans/old-active-plan/skip', {}, {
      date: '2026-02-30',
    });
    assert.equal(badSkipCalendar.status, 400);
    assert.equal(badSkipCalendar.json.error, 'invalid_skip_date');

    const farFutureSkip = await sendRawRequest(port, 'POST', '/local-hub/memo-plans/old-active-plan/skip', {}, {
      date: '2099-12-31',
    });
    assert.equal(farFutureSkip.status, 400);
    assert.equal(farFutureSkip.json.error, 'skip_date_out_of_range');

    const farPastSkip = await sendRawRequest(port, 'POST', '/local-hub/memo-plans/old-active-plan/skip', {}, {
      date: '2020-01-01',
    });
    assert.equal(farPastSkip.status, 400);
    assert.equal(farPastSkip.json.error, 'skip_date_out_of_range');

    const todayDate = new Date();
    const validDate = `${todayDate.getFullYear()}-${String(todayDate.getMonth() + 1).padStart(2, '0')}-${String(todayDate.getDate()).padStart(2, '0')}`;
    const validSkip = await sendRawRequest(port, 'POST', '/local-hub/memo-plans/old-active-plan/skip', {}, {
      date: validDate,
    });
    assert.equal(validSkip.status, 200);
    assert.deepEqual(skippedDates, [validDate]);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
  }
});

test('HTTP memo routes strip metadata.idempotencyKey, reject reserved prefixes, forward raw timestamps & recurrence limits, and return 409 on concurrent cancel', async () => {
  const { watcher, db } = createStubWatcher();
  const capturedMemos: HubMemoCreateInput[] = [];
  const capturedPlans: HubMemoPlanCreateInput[] = [];
  const capturedPauseUntil: Array<string | undefined> = [];
  let forceCancelNull = false;

  const baseEngine = createStubMemoEngine(db);
  watcher.memoEngine = {
    ...baseEngine,
    createMemo: (input: HubMemoCreateInput) => {
      capturedMemos.push(input);
      return baseEngine.createMemo!(input);
    },
    createPlan: (input: HubMemoPlanCreateInput) => {
      capturedPlans.push(input);
      const now = new Date().toISOString();
      const plan: MemoPlanRecord = {
        id: 'plan-rec-1',
        roomKey: input.roomKey,
        targetSessionId: input.targetSessionId ?? null,
        targetChatId: input.targetChatId ?? null,
        accountId: null,
        source: input.source ?? 'ui',
        title: input.title ?? '',
        basis: input.basis,
        intent: input.intent ?? 'explicit',
        scheduleKind: input.scheduleKind,
        timeMode: input.timeMode ?? 'window',
        timezone: input.timezone ?? 'Asia/Shanghai',
        rule: input.rule,
        override: null,
        status: 'active',
        pausedUntil: null,
        occurrenceSeq: 1,
        nextDueAt: now,
        lastTriggeredAt: null,
        lastCompletedAt: null,
        unansweredStreak: 0,
        revision: 1,
        notifyWechatChatId: input.notifyWechatChatId ?? null,
        metadata: input.metadata ?? {},
        createdAt: now,
        updatedAt: now,
      };
      return { plan, occurrence: null };
    },
    cancelMemo: (memoId, reason, options) => {
      if (forceCancelNull) return null;
      return baseEngine.cancelMemo!(memoId, reason, options);
    },
    pausePlan: (planId, opts) => {
      capturedPauseUntil.push(opts?.until ?? undefined);
      const now = new Date().toISOString();
      return {
        id: planId,
        roomKey: 'wechat:room-1',
        targetSessionId: null,
        targetChatId: null,
        accountId: null,
        source: 'ui',
        title: '测试计划',
        basis: '每日提醒',
        intent: 'explicit',
        scheduleKind: 'daily',
        timeMode: 'window',
        timezone: 'Asia/Shanghai',
        rule: {},
        override: null,
        status: 'paused',
        pausedUntil: opts?.until ?? null,
        occurrenceSeq: 1,
        nextDueAt: null,
        lastTriggeredAt: null,
        lastCompletedAt: null,
        unansweredStreak: 0,
        revision: 2,
        notifyWechatChatId: null,
        metadata: {},
        createdAt: now,
        updatedAt: now,
      };
    },
  };

  const handler = createWatcherHttpHandler(watcher);
  const server = http.createServer((req, res) => {
    void handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const strippedOneShot = await sendRawRequest(port, 'POST', '/local-hub/memos', {}, {
      kind: 'time_nudge',
      basis: '测试剥离元数据键与纯日期透传',
      roomKey: 'wechat:room-1',
      timeMode: 'exact',
      targetAt: '2027-01-02',
      expiresAt: '2027-01-03',
      metadata: {
        idempotencyKey: 'plan:stolen:occ:1',
        idempotency_key: 'memo-nudge:stolen',
        keepNote: 'preserved',
      },
    });
    assert.equal(strippedOneShot.status, 201);
    assert.equal(capturedMemos.length, 1);
    assert.equal(capturedMemos[0].metadata?.idempotencyKey, undefined);
    assert.equal(capturedMemos[0].metadata?.idempotency_key, undefined);
    assert.equal(capturedMemos[0].metadata?.keepNote, 'preserved');
    assert.equal(capturedMemos[0].targetAt, '2027-01-02');
    assert.equal(capturedMemos[0].expiresAt, '2027-01-03');

    for (const reservedKey of [
      'plan:p1:occ:1',
      'PLAN:p2:occ:2',
      'memo-nudge:m1',
      'owner_memo:m2',
      'owner-memo:m3',
    ]) {
      const rejectedOneShot = await sendRawRequest(port, 'POST', '/local-hub/memos', {}, {
        kind: 'time_nudge',
        basis: '非法保留前缀',
        roomKey: 'wechat:room-1',
        idempotencyKey: reservedKey,
      });
      assert.equal(rejectedOneShot.status, 400);
      assert.equal(rejectedOneShot.json.error, 'reserved_idempotency_key');

      const rejectedPlan = await sendRawRequest(port, 'POST', '/local-hub/memos', {}, {
        kind: 'time_nudge',
        basis: '非法周期保留前缀',
        roomKey: 'wechat:room-1',
        idempotencyKey: reservedKey,
        recurrence: { scheduleKind: 'daily', time: '09:00' },
      });
      assert.equal(rejectedPlan.status, 400);
      assert.equal(rejectedPlan.json.error, 'reserved_idempotency_key');
    }

    const planWithLimits = await sendRawRequest(port, 'POST', '/local-hub/memos', {}, {
      kind: 'time_nudge',
      basis: '每周三提醒交周报',
      roomKey: 'wechat:room-1',
      idempotencyKey: 'custom-plan-key-1',
      metadata: {
        idempotencyKey: 'plan:injected:occ:9',
        origin: 'dashboard',
      },
      recurrence: {
        scheduleKind: 'weekly',
        weekdays: [3],
        time: '17:00',
        untilAt: '2027-06-30',
        maxOccurrences: 8,
      },
    });
    assert.equal(planWithLimits.status, 201);
    assert.equal(capturedPlans.length, 1);
    assert.equal(capturedPlans[0].idempotencyKey, 'custom-plan-key-1');
    assert.equal(capturedPlans[0].metadata?.idempotencyKey, undefined);
    assert.equal(capturedPlans[0].metadata?.origin, 'dashboard');
    assert.equal(capturedPlans[0].rule.untilAt, '2027-06-30');
    assert.equal(capturedPlans[0].rule.maxOccurrences, 8);

    for (const badMax of [0, -2, 1.5, 'abc']) {
      const rejectedMax = await sendRawRequest(port, 'POST', '/local-hub/memos', {}, {
        kind: 'time_nudge',
        basis: '非法次数上限',
        roomKey: 'wechat:room-1',
        recurrence: {
          scheduleKind: 'daily',
          time: '09:00',
          maxOccurrences: badMax,
        },
      });
      assert.equal(rejectedMax.status, 400);
      assert.equal(rejectedMax.json.error, 'invalid_max_occurrences');
    }

    const pauseRawDate = await sendRawRequest(port, 'POST', '/local-hub/memo-plans/plan-rec-1/pause', {}, {
      until: '2027-02-01',
    });
    assert.equal(pauseRawDate.status, 200);
    assert.deepEqual(capturedPauseUntil, ['2027-02-01']);

    const createdMemoId = (strippedOneShot.json.memo as MemoRecord).id;
    forceCancelNull = true;
    const concurrentCancel = await sendRawRequest(
      port,
      'POST',
      `/local-hub/memos/${createdMemoId}/cancel`,
      {},
      { reason: 'concurrent_click' },
    );
    assert.equal(concurrentCancel.status, 409);
    assert.equal(concurrentCancel.json.ok, false);
    assert.equal(concurrentCancel.json.error, 'memo_not_active');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
  }
});

test('POST /local-hub/memos and plan pause reject non-string timestamp fields with 400 invalid_timestamp_type', async () => {
  const { watcher, db } = createStubWatcher();
  const baseEngine = createStubMemoEngine(db);
  let createMemoCalls = 0;
  let createPlanCalls = 0;
  let pausePlanCalls = 0;
  watcher.memoEngine = {
    ...baseEngine,
    createMemo: (input: HubMemoCreateInput) => {
      createMemoCalls += 1;
      return baseEngine.createMemo!(input);
    },
    createPlan: (input: HubMemoPlanCreateInput) => {
      createPlanCalls += 1;
      const now = new Date().toISOString();
      return {
        plan: {
          id: 'plan-ts-1',
          roomKey: input.roomKey,
          targetSessionId: input.targetSessionId ?? null,
          targetChatId: input.targetChatId ?? null,
          accountId: null,
          source: input.source ?? 'ui',
          title: input.title ?? '',
          basis: input.basis,
          intent: input.intent ?? 'explicit',
          scheduleKind: input.scheduleKind,
          timeMode: input.timeMode ?? 'window',
          timezone: input.timezone ?? 'Asia/Shanghai',
          rule: input.rule,
          override: null,
          status: 'active',
          pausedUntil: null,
          occurrenceSeq: 1,
          nextDueAt: now,
          lastTriggeredAt: null,
          lastCompletedAt: null,
          unansweredStreak: 0,
          revision: 1,
          notifyWechatChatId: input.notifyWechatChatId ?? null,
          metadata: input.metadata ?? {},
          createdAt: now,
          updatedAt: now,
        },
        occurrence: null,
      };
    },
    pausePlan: () => {
      pausePlanCalls += 1;
      return null;
    },
  };

  const handler = createWatcherHttpHandler(watcher);
  const server = http.createServer((req, res) => {
    void handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const invalidValues: unknown[] = [1798761600000, true, { iso: '2027-01-01' }, ['2027-01-01']];
    const memoTimestampFields = [
      'windowStart',
      'windowEnd',
      'targetAt',
      'expiresAt',
      'nextCheckAt',
      'randomFireAt',
    ] as const;

    for (const field of memoTimestampFields) {
      for (const badVal of invalidValues) {
        const res = await sendRawRequest(port, 'POST', '/local-hub/memos', {}, {
          kind: 'time_nudge',
          basis: '非法时间戳类型',
          roomKey: 'wechat:room-ts',
          [field]: badVal,
        });
        assert.equal(res.status, 400);
        assert.equal(res.json.ok, false);
        assert.equal(res.json.error, 'invalid_timestamp_type');
      }
    }

    for (const badVal of invalidValues) {
      const recRes = await sendRawRequest(port, 'POST', '/local-hub/memos', {}, {
        kind: 'time_nudge',
        basis: '非法周期截止时间',
        roomKey: 'wechat:room-ts',
        recurrence: {
          scheduleKind: 'daily',
          time: '09:00',
          untilAt: badVal,
        },
      });
      assert.equal(recRes.status, 400);
      assert.equal(recRes.json.ok, false);
      assert.equal(recRes.json.error, 'invalid_timestamp_type');

      const recRuleRes = await sendRawRequest(port, 'POST', '/local-hub/memos', {}, {
        kind: 'time_nudge',
        basis: '非法规则截止时间',
        roomKey: 'wechat:room-ts',
        recurrence: {
          scheduleKind: 'daily',
          time: '09:00',
          rule: { untilAt: badVal },
        },
      });
      assert.equal(recRuleRes.status, 400);
      assert.equal(recRuleRes.json.ok, false);
      assert.equal(recRuleRes.json.error, 'invalid_timestamp_type');

      const pauseRes = await sendRawRequest(port, 'POST', '/local-hub/memo-plans/plan-ts-1/pause', {}, {
        until: badVal,
      });
      assert.equal(pauseRes.status, 400);
      assert.equal(pauseRes.json.ok, false);
      assert.equal(pauseRes.json.error, 'invalid_timestamp_type');
    }

    assert.equal(createMemoCalls, 0);
    assert.equal(createPlanCalls, 0);
    assert.equal(pausePlanCalls, 0);

    const nullMemoRes = await sendRawRequest(port, 'POST', '/local-hub/memos', {}, {
      kind: 'time_nudge',
      basis: '显式空时间戳允许通过',
      roomKey: 'wechat:room-ts',
      windowStart: null,
      windowEnd: null,
      targetAt: null,
      expiresAt: null,
      nextCheckAt: null,
      randomFireAt: null,
    });
    assert.equal(nullMemoRes.status, 201);
    assert.equal(createMemoCalls, 1);

    const nullRecRes = await sendRawRequest(port, 'POST', '/local-hub/memos', {}, {
      kind: 'time_nudge',
      basis: '显式空周期截止时间允许通过',
      roomKey: 'wechat:room-ts',
      recurrence: {
        scheduleKind: 'daily',
        time: '09:00',
        untilAt: null,
      },
    });
    assert.equal(nullRecRes.status, 201);
    assert.equal(createPlanCalls, 1);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
  }
});

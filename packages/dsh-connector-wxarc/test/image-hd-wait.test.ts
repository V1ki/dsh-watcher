import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { AdminWechatMessage } from '@local/dsh-hub/contracts';
import { Automation } from '../src/automation.js';
import { Store } from '../src/core.js';

function makePendingError(message = 'wxarc 当前仅有缩略图，等待大图同步'): Error & { code: string } {
  const err = new Error(message) as Error & { code: string };
  err.code = 'WXARC_IMAGE_PENDING';
  return err;
}

function createFixture(
  t: TestContext,
  options: {
    enrich: (event: Record<string, any>, rule: Record<string, any>, signal?: AbortSignal) => Promise<Record<string, any>>;
    debounceMs?: number;
    adminImagePendingPollMs?: number;
    adminImagePendingMaxWaitMs?: number;
    controllerId?: string;
    useRealClock?: boolean;
  },
) {
  const dir = mkdtempSync(join(tmpdir(), 'wxarc-hd-wait-'));
  const store = new Store(dir);
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS dsh_runs (
      id TEXT PRIMARY KEY,
      job_id INTEGER,
      event TEXT NOT NULL DEFAULT '{}',
      session_id TEXT NOT NULL,
      status TEXT NOT NULL,
      preview INTEGER NOT NULL DEFAULT 0,
      manual INTEGER NOT NULL DEFAULT 0,
      detail TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE IF NOT EXISTS dsh_conversations (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL
    );
  `);

  let clock = 1_700_000_000_000;
  const nowFn = options.useRealClock ? () => Date.now() : () => clock;
  const warnLogs: string[] = [];
  const startedRuns: Array<{ jobId: number; event: Record<string, any> }> = [];
  const ensuredEvents: Array<Record<string, any>> = [];
  let runSeq = 0;

  const auto = new Automation({
    store,
    listener: {
      status: () => ({ healthy: true }),
      wechatRoot: '/data/wxid_bot_1234',
    },
    cua: {
      prepare: async () => async () => ({ confirmed: true }),
    },
    wxarcHome: dir,
    resolveSource: (_h: string, e: Record<string, any>) => ({
      ...e,
      sourceKey: `key-${e.id}`,
      senderId: e.senderId ?? e.sender,
      account: '/data/wxid_bot_1234/db_storage',
    }),
    resolveTarget: async (e: Record<string, any>) => ({
      kind: 'text',
      sourceId: e.session,
      title: e.session_name || e.session,
      search: e.session,
      wechatId: e.session,
      uniqueTitle: true,
    }),
    identify: async (e: Record<string, any>) => ({
      ...e,
      botNames: ['小助手'],
    }),
    enrich: options.enrich,
    adminImagePendingPollMs: options.adminImagePendingPollMs ?? 10,
    adminImagePendingMaxWaitMs: options.adminImagePendingMaxWaitMs ?? 500,
    logger: {
      warn: (...args: unknown[]) => {
        warnLogs.push(args.map((x) => String(x)).join(' '));
      },
    },
    now: nowFn,
  });

  auto.agentBridge = {
    cancelAll() {},
    syncLoadedConversations() {},
    ensure: async (event: Record<string, any>) => {
      ensuredEvents.push(event);
    },
    start: async (input: { jobId: number; event: Record<string, any> }) => {
      runSeq += 1;
      const runId = `run-${runSeq}`;
      startedRuns.push({ jobId: input.jobId, event: input.event });
      store.db
        .prepare("INSERT INTO dsh_runs (id, job_id, session_id, status) VALUES (?, ?, ?, 'completed')")
        .run(runId, input.jobId, `sess-${input.event.session}`);
      return { id: runId, session_id: `sess-${input.event.session}` };
    },
    poll: async () => null,
    run: () => undefined,
    update() {},
  } as any;

  auto.save(
    {
      ...auto.settings().policy,
      enabled: true,
      mode: 'draft',
      provider: 'test',
      model: 'test',
      ownId: 'wxid_bot',
      controllerId: options.controllerId ?? 'wxid_owner',
      instructions: '自然回复',
      allChats: true,
      debounceMs: options.debounceMs ?? 5000,
      maxAgeSeconds: 300,
    },
    0,
  );

  let nextEventId = 100;
  const insertEvent = (ev: {
    id?: number;
    session: string;
    session_name?: string;
    sender: string;
    senderId?: string;
    text: string;
    local_type?: number;
    ts?: number;
  }): number => {
    const id = ev.id ?? (nextEventId += 1);
    const ts = ev.ts ?? Math.floor(nowFn() / 1000);
    const payload = {
      id,
      kind: 'text',
      session: ev.session,
      session_name: ev.session_name ?? ev.session,
      sender: ev.sender,
      senderId: ev.senderId ?? ev.sender,
      text: ev.text,
      local_type: ev.local_type ?? 1,
      ts,
    };
    const res = store.db
      .prepare('INSERT INTO events (kind, event_id, payload, received_at) VALUES (?, ?, ?, ?)')
      .run('text', id, JSON.stringify(payload), new Date(nowFn()).toISOString());
    return Number(res.lastInsertRowid);
  };

  t.after(async () => {
    await auto.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  return {
    dir,
    store,
    auto,
    warnLogs,
    startedRuns,
    ensuredEvents,
    insertEvent,
    getClock: () => clock,
    setClock: (v: number) => {
      clock = v;
    },
    advanceClock: (ms: number) => {
      clock += ms;
    },
  };
}

test('owner DM dispatchAdminMultimodalAsync retries WXARC_IMAGE_PENDING until HD arrives and brackets handler with pending notifier', async (t) => {
  let enrichCalls = 0;
  const timeline: string[] = [];
  const received: AdminWechatMessage[] = [];
  let releaseHandler!: () => void;
  const handlerReached = new Promise<void>((resolve) => {
    releaseHandler = resolve;
  });
  let finishHandler!: () => void;
  const handlerGate = new Promise<void>((resolve) => {
    finishHandler = resolve;
  });

  const f = createFixture(t, {
    useRealClock: true,
    adminImagePendingPollMs: 10,
    adminImagePendingMaxWaitMs: 2000,
    enrich: async (ev) => {
      enrichCalls += 1;
      if (enrichCalls < 3) {
        throw makePendingError();
      }
      return {
        ...ev,
        image: {
          path: '/tmp/owner-hd.jpg',
          hash: 'abc',
          mediaType: 'image/jpeg',
          bytes: 80_000,
          source: '/preview/901',
          status: 'read',
          variant: 'high',
          width: 1080,
          height: 1920,
        },
      };
    },
  });

  const holdEvents: Array<{ id: string; pending: boolean }> = [];
  f.auto.setAdminMediaPendingNotifier((id, pending) => {
    holdEvents.push({ id, pending });
    timeline.push(`hold:${pending}`);
  });
  f.auto.setAdminWechatHandler(async (msg) => {
    timeline.push('handler:start');
    received.push(msg);
    releaseHandler?.();
    await handlerGate;
    timeline.push('handler:end');
    return { handled: true };
  });

  f.insertEvent({
    id: 501,
    session: 'wxid_owner',
    sender: 'wxid_owner',
    text: '[图片]',
    local_type: 3,
  });

  await f.auto.collect();
  assert.equal(holdEvents.length, 1);
  assert.equal(holdEvents[0].pending, true);
  assert.ok(holdEvents[0].id.startsWith('owner-media:'));

  await handlerReached;
  assert.equal(enrichCalls, 3);
  assert.equal(holdEvents.length, 1);
  assert.equal(received.length, 1);
  assert.equal(received[0].imagePath, '/tmp/owner-hd.jpg');
  assert.equal(received[0].imageThumbnailOnly, undefined);

  finishHandler();
  await f.auto.close();

  assert.equal(holdEvents.length, 2);
  assert.equal(holdEvents[1].id, holdEvents[0].id);
  assert.equal(holdEvents[1].pending, false);
  assert.deepEqual(timeline, ['hold:true', 'handler:start', 'handler:end', 'hold:false']);
});

test('owner DM dispatchAdminMultimodalAsync passes imageThumbnailOnly: true after grace expiry and releases hold cleanly', async (t) => {
  const received: AdminWechatMessage[] = [];
  const holdEvents: Array<{ id: string; pending: boolean }> = [];
  let enrichCalls = 0;

  const f = createFixture(t, {
    useRealClock: true,
    adminImagePendingPollMs: 10,
    adminImagePendingMaxWaitMs: 2000,
    enrich: async (ev) => {
      enrichCalls += 1;
      if (enrichCalls === 1) {
        throw makePendingError();
      }
      return {
        ...ev,
        image: {
          path: '/tmp/owner-thumb.jpg',
          hash: 'def',
          mediaType: 'image/jpeg',
          bytes: 8_000,
          source: '/preview/902',
          status: 'read',
          variant: 'thumb',
          width: 180,
          height: 390,
          thumbnailOnly: true,
        },
      };
    },
  });

  f.auto.setAdminMediaPendingNotifier((id, pending) => {
    holdEvents.push({ id, pending });
  });
  let doneResolve!: () => void;
  const done = new Promise<void>((resolve) => {
    doneResolve = resolve;
  });
  f.auto.setAdminWechatHandler(async (msg) => {
    received.push(msg);
    doneResolve();
    return { handled: true };
  });

  f.insertEvent({
    id: 502,
    session: 'wxid_owner',
    sender: 'wxid_owner',
    text: '[图片]',
    local_type: 3,
  });

  await f.auto.collect();
  await done;
  await f.auto.close();

  assert.equal(enrichCalls, 2);
  assert.equal(received.length, 1);
  assert.equal(received[0].imagePath, '/tmp/owner-thumb.jpg');
  assert.equal(received[0].imageThumbnailOnly, true);
  assert.equal(holdEvents.length, 2);
  assert.equal(holdEvents[0].pending, true);
  assert.equal(holdEvents[1].pending, false);
  assert.equal(holdEvents[1].id, holdEvents[0].id);
});

test('group chat processNative keeps batch unfrozen during WXARC_IMAGE_PENDING so follow-up text merges once HD arrives', async (t) => {
  let hdReady = false;
  let imageEnrichCount = 0;

  const f = createFixture(t, {
    debounceMs: 5000,
    enrich: async (ev) => {
      if (ev.local_type === 3) {
        imageEnrichCount += 1;
        if (!hdReady) {
          throw makePendingError();
        }
        return {
          ...ev,
          image: {
            path: '/tmp/group-hd.jpg',
            hash: 'hd123',
            mediaType: 'image/jpeg',
            bytes: 120_000,
            source: '/preview/910',
            status: 'read',
            variant: 'high',
            width: 1080,
            height: 1920,
          },
        };
      }
      return ev;
    },
  });

  const groupId = 'room1@chatroom';
  f.insertEvent({
    id: 601,
    session: groupId,
    session_name: '测试群',
    sender: 'wxid_alice',
    text: '[图片]',
    local_type: 3,
  });
  await f.auto.collect();

  f.advanceClock(6_000);
  await f.auto.processNative();

  const jobsAfterPending = f.auto.jobs();
  assert.equal(jobsAfterPending.length, 1);
  assert.equal(jobsAfterPending[0].status, 'queued');
  assert.equal(jobsAfterPending[0].event.batch, undefined);
  assert.equal(f.ensuredEvents.length, 0);
  assert.equal(f.startedRuns.length, 0);
  assert.equal(imageEnrichCount, 1);

  f.advanceClock(4_000);
  f.insertEvent({
    id: 602,
    session: groupId,
    session_name: '测试群',
    sender: 'wxid_alice',
    text: '@小助手 帮我看看这张图里的价格是多少',
    local_type: 1,
  });
  await f.auto.collect();

  hdReady = true;
  f.advanceClock(6_000);
  await f.auto.processNative();

  assert.equal(f.ensuredEvents.length, 1);
  assert.equal(f.startedRuns.length, 1);
  assert.equal(imageEnrichCount, 2);

  const startedBatch = f.startedRuns[0].event.batch;
  assert.ok(startedBatch);
  assert.equal(startedBatch.messages.length, 2);
  assert.equal(startedBatch.messages[0].id, 601);
  assert.equal(startedBatch.messages[0].image?.path, '/tmp/group-hd.jpg');
  assert.equal(startedBatch.messages[1].id, 602);
  assert.equal(startedBatch.messages[1].text, '@小助手 帮我看看这张图里的价格是多少');
});

test('group chat processNative ignores standalone timed-out thumbnailOnly image with zero LLM calls', async (t) => {
  const f = createFixture(t, {
    debounceMs: 5000,
    enrich: async (ev) => ({
      ...ev,
      image: {
        path: '/tmp/group-thumb-only.jpg',
        hash: 'th1',
        mediaType: 'image/jpeg',
        bytes: 6_000,
        source: '/preview/920',
        status: 'read',
        variant: 'thumb',
        width: 180,
        height: 390,
        thumbnailOnly: true,
      },
    }),
  });

  f.insertEvent({
    id: 701,
    session: 'room2@chatroom',
    session_name: '测试群2',
    sender: 'wxid_alice',
    text: '[图片]',
    local_type: 3,
  });
  await f.auto.collect();

  f.advanceClock(6_000);
  await f.auto.processNative();

  const jobs = f.auto.jobs();
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].status, 'ignored');
  assert.equal(jobs[0].detail, '群聊图片等待原图超时（仅获取到低清缩略图），已忽略不回复');
  assert.equal(f.ensuredEvents.length, 0);
  assert.equal(f.startedRuns.length, 0);
});

test('group chat processNative ignores timed-out image + same-sender caption with zero LLM calls', async (t) => {
  const f = createFixture(t, {
    debounceMs: 5000,
    enrich: async (ev) => {
      if (ev.local_type === 3) {
        return {
          ...ev,
          image: {
            path: '/tmp/group-thumb-2.jpg',
            hash: 'th2',
            mediaType: 'image/jpeg',
            bytes: 6_000,
            source: '/preview/921',
            status: 'read',
            thumbnailOnly: true,
          },
        };
      }
      return ev;
    },
  });

  const groupId = 'room3@chatroom';
  f.insertEvent({
    id: 711,
    session: groupId,
    session_name: '测试群3',
    sender: 'wxid_alice',
    text: '[图片]',
    local_type: 3,
  });
  f.insertEvent({
    id: 712,
    session: groupId,
    session_name: '测试群3',
    sender: 'wxid_alice',
    text: '你看这上面写的啥',
    local_type: 1,
  });
  await f.auto.collect();

  f.advanceClock(6_000);
  await f.auto.processNative();

  const jobs = f.auto.jobs();
  assert.equal(jobs.length, 2);
  for (const job of jobs) {
    assert.equal(job.status, 'ignored');
    assert.equal(job.detail, '群聊图片等待原图超时（仅获取到低清缩略图），已忽略不回复');
  }
  assert.equal(f.ensuredEvents.length, 0);
  assert.equal(f.startedRuns.length, 0);
});

test('group chat processNative ignores timed-out image without swallowing another member message in the same window', async (t) => {
  const f = createFixture(t, {
    debounceMs: 5000,
    enrich: async (ev) => {
      if (ev.local_type === 3) {
        return {
          ...ev,
          image: {
            path: '/tmp/group-thumb-3.jpg',
            hash: 'th3',
            mediaType: 'image/jpeg',
            bytes: 6_000,
            source: '/preview/922',
            status: 'read',
            thumbnailOnly: true,
          },
        };
      }
      return ev;
    },
  });

  const groupId = 'room4@chatroom';
  f.insertEvent({
    id: 721,
    session: groupId,
    session_name: '测试群4',
    sender: 'wxid_alice',
    text: '[图片]',
    local_type: 3,
  });
  f.insertEvent({
    id: 722,
    session: groupId,
    session_name: '测试群4',
    sender: 'wxid_bob',
    text: '@小助手 明天几点开会？',
    local_type: 1,
  });
  await f.auto.collect();

  f.advanceClock(6_000);
  await f.auto.processNative();

  const jobsAfterFirstTick = f.auto.jobs();
  const aliceJob = jobsAfterFirstTick.find((j) => j.event.id === 721);
  const bobJob = jobsAfterFirstTick.find((j) => j.event.id === 722);
  assert.equal(aliceJob?.status, 'ignored');
  assert.equal(aliceJob?.detail, '群聊图片等待原图超时（仅获取到低清缩略图），已忽略不回复');
  assert.equal(bobJob?.status, 'queued');
  assert.equal(f.startedRuns.length, 0);

  await f.auto.processNative();

  assert.equal(f.startedRuns.length, 1);
  assert.equal(f.startedRuns[0].event.id, 722);
  assert.equal(f.startedRuns[0].event.senderId, 'wxid_bob');
  assert.equal(f.startedRuns[0].event.text, '@小助手 明天几点开会？');
});

test('1:1 DM thumbnailOnly image is not ignored and proceeds to agentBridge.start', async (t) => {
  const f = createFixture(t, {
    debounceMs: 5000,
    enrich: async (ev) => ({
      ...ev,
      image: {
        path: '/tmp/dm-thumb.jpg',
        hash: 'dm1',
        mediaType: 'image/jpeg',
        bytes: 6_000,
        source: '/preview/930',
        status: 'read',
        thumbnailOnly: true,
      },
    }),
  });

  f.insertEvent({
    id: 731,
    session: 'wxid_friend',
    session_name: '好友',
    sender: 'wxid_friend',
    text: '[图片]',
    local_type: 3,
  });
  await f.auto.collect();

  f.advanceClock(6_000);
  await f.auto.processNative();

  assert.equal(f.startedRuns.length, 1);
  assert.equal(f.startedRuns[0].event.image?.thumbnailOnly, true);
});

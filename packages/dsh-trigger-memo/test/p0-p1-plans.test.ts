import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createDoorGuard, createHubService, openHubDb } from '@local/dsh-hub';
import type {
  HubOwnerAlertInput,
  HubService,
  MemoPlanRecord,
  MemoRecord,
  NormalizedEvent,
  WechatAtmosphere,
  WechatMemoNudgeInput,
  WechatMemoNudgeResult,
  WechatTransport,
} from '@local/dsh-hub/contracts';
import {
  MemoAuthorizationError,
  MemoEngine,
  MemoRoomCapError,
  apply,
  parseTimestampToUtcIso,
  pickRandomFireAt,
  registerMemoTools,
  type MemoLogger,
  type MemoToolDefinition,
  type ToolExecutionContext,
  type WebSearchClient,
} from '../src/index.js';

interface HarnessOptions {
  atmosphere?: Partial<WechatAtmosphere>;
  nudgeHandler?: (
    input: WechatMemoNudgeInput,
    signal?: AbortSignal,
  ) => Promise<WechatMemoNudgeResult>;
}

function createSilentLogger(): MemoLogger {
  return {
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
    debug: () => undefined,
  };
}

function createTestHarness(opts: HarnessOptions = {}) {
  const db = openHubDb({ inMemory: true });
  const ingested: NormalizedEvent[] = [];
  const nudges: WechatMemoNudgeInput[] = [];
  const alerts: HubOwnerAlertInput[] = [];

  let atmosphere: WechatAtmosphere = {
    chatId: 'group@chatroom',
    healthy: true,
    paused: false,
    messageCount: 0,
    lastMessageAt: null,
    lastHumanMessageAt: null,
    secondsSinceLastMessage: 3600,
    ownSpokeSince: false,
    quiet: true,
    recentMessages: [],
    ...opts.atmosphere,
  };

  let nudgeHandler =
    opts.nudgeHandler ??
    (async (input: WechatMemoNudgeInput): Promise<WechatMemoNudgeResult> => ({
      status: 'queued',
      sessionId: input.targetSessionId ?? undefined,
    }));

  const transport: WechatTransport = {
    async send() {
      return { status: 'sent', deliveryId: 'del_1' };
    },
    async triggerMemoNudge(input, signal) {
      nudges.push(input);
      return nudgeHandler(input, signal);
    },
    async queryMemoJobStatus() {
      return { found: false };
    },
    async recentMessages() {
      return atmosphere.recentMessages;
    },
    async getAtmosphere(params) {
      return { ...atmosphere, chatId: params.chatId };
    },
    async status() {
      return { ok: true, mode: 'cordis', healthy: true, controllerId: 'wxid_owner' };
    },
  };

  const hub = createHubService(undefined, {
    db,
    guard: createDoorGuard(),
    wardrobe: null,
  });
  hub.registerWechatTransport(transport);
  hub.registerOwnerAlertHandler((alert) => {
    alerts.push(alert);
    return true;
  });

  const baseIngest = hub.ingest.bind(hub);
  (hub as unknown as { ingest: HubService['ingest'] }).ingest = async (event) => {
    ingested.push(event);
    return baseIngest(event);
  };

  return {
    db,
    hub,
    ingested,
    nudges,
    alerts,
    setAtmosphere(next: Partial<WechatAtmosphere>) {
      atmosphere = { ...atmosphere, ...next };
    },
    setNudgeHandler(
      fn: (input: WechatMemoNudgeInput, signal?: AbortSignal) => Promise<WechatMemoNudgeResult>,
    ) {
      nudgeHandler = fn;
    },
    close() {
      db.close();
    },
  };
}

function makeExec(
  sessionId: string,
  opts: { delegationDepth?: number; origin?: string } = {},
): ToolExecutionContext {
  return {
    agent: {
      id: sessionId,
      session: {
        header: {
          delegationDepth: opts.delegationDepth ?? 0,
          origin: opts.origin,
        },
      },
    },
  };
}

describe('P0 Reliability Fixes', () => {
  it('normalizes timestamps to strict UTC ISO and rejects invalid or past timestamps on creation', () => {
    assert.equal(
      parseTimestampToUtcIso('2026-12-20T08:30:00+08:00'),
      '2026-12-20T00:30:00.000Z',
    );
    assert.equal(
      parseTimestampToUtcIso('2026-12-20 08:30:00'),
      '2026-12-20T00:30:00.000Z',
    );
    assert.equal(
      parseTimestampToUtcIso('2026-12-20 08:30', 'UTC'),
      '2026-12-20T08:30:00.000Z',
    );
    assert.throws(() => parseTimestampToUtcIso('2026-02-31T10:00:00Z'), RangeError);
    assert.throws(() => parseTimestampToUtcIso('not-a-timestamp'), TypeError);

    const harness = createTestHarness();
    try {
      const now = new Date('2026-12-20T02:00:00.000Z');
      const engine = new MemoEngine({
        hub: harness.hub,
        now: () => now,
        logger: createSilentLogger(),
      });

      const created = engine.createMemo({
        kind: 'time_nudge',
        timeMode: 'exact',
        roomKey: 'wechat:wxid_owner',
        targetChatId: 'wxid_owner',
        basis: '十点半开会',
        targetAt: '2026-12-20T10:30:00+08:00',
      });
      assert.equal(created.targetAt, '2026-12-20T02:30:00.000Z');
      assert.equal(created.randomFireAt, '2026-12-20T02:30:00.000Z');
      assert.equal(created.nextCheckAt, '2026-12-20T02:30:00.000Z');
      assert.equal(created.expiresAt, '2026-12-20T02:45:00.000Z');

      assert.throws(
        () =>
          engine.createMemo({
            kind: 'time_nudge',
            timeMode: 'exact',
            roomKey: 'wechat:wxid_owner',
            basis: '过去的时间',
            targetAt: '2026-12-20T09:59:00+08:00',
          }),
        RangeError,
      );

      assert.throws(
        () =>
          engine.createMemo({
            kind: 'time_nudge',
            timeMode: 'window',
            roomKey: 'wechat:wxid_owner',
            basis: '已过期窗口',
            windowStart: '2026-12-20T08:00:00+08:00',
            windowEnd: '2026-12-20T09:30:00+08:00',
          }),
        RangeError,
      );
    } finally {
      harness.close();
    }
  });

  it('enforces exact vs window timeMode safety margin, grace expiry, and non-suicidal defer clamping', async () => {
    const start = '2026-12-20T10:00:00.000Z';
    const end = '2026-12-20T10:20:00.000Z';
    const picked = pickRandomFireAt(start, end, () => 0.999999, 60_000);
    assert.ok(Date.parse(picked) <= Date.parse(end) - 120_000);

    const harness = createTestHarness({
      atmosphere: { paused: true, quiet: true },
    });
    try {
      let now = new Date('2026-12-20T01:00:00.000Z');
      const engine = new MemoEngine({
        hub: harness.hub,
        now: () => now,
        rng: () => 0.99,
        logger: createSilentLogger(),
      });

      const exactMemo = engine.createMemo({
        kind: 'time_nudge',
        timeMode: 'exact',
        roomKey: 'wechat:team@chatroom',
        targetChatId: 'team@chatroom',
        basis: '准时出发',
        targetAt: '2026-12-20T01:10:00.000Z',
        graceMinutes: 10,
      });
      assert.equal(exactMemo.timeMode, 'exact');
      assert.equal(exactMemo.randomFireAt, '2026-12-20T01:10:00.000Z');
      assert.equal(exactMemo.expiresAt, '2026-12-20T01:20:00.000Z');

      now = new Date('2026-12-20T01:19:00.000Z');
      const deferred = await engine.tick();
      assert.equal(deferred.results[0].action, 'deferred');
      const stored = engine.store.getMemo(exactMemo.id);
      assert.ok(stored?.nextCheckAt);
      assert.ok(Date.parse(stored.nextCheckAt) <= Date.parse(exactMemo.expiresAt!) - 15_000);
      assert.equal(stored.nextCheckAt, '2026-12-20T01:19:45.000Z');

      harness.setAtmosphere({ paused: false, quiet: true });
      now = new Date('2026-12-20T01:19:45.000Z');
      const fired = await engine.tick();
      assert.equal(fired.results[0].action, 'fired');
    } finally {
      harness.close();
    }
  });

  it('extends early-morning group quiet_hours expiry and surfaces deferredByQuietHoursTo on creation', async () => {
    const harness = createTestHarness();
    try {
      let now = new Date('2026-12-20T22:00:00.000Z');
      const engine = new MemoEngine({
        hub: harness.hub,
        now: () => now,
        rng: () => 0,
        logger: createSilentLogger(),
      });

      const created = engine.createMemoWithIdempotency({
        kind: 'time_nudge',
        timeMode: 'exact',
        roomKey: 'wechat:family@chatroom',
        targetChatId: 'family@chatroom',
        title: '早安吃药提醒',
        basis: '早上 7:30 提醒群里吃药',
        targetAt: '2026-12-21T07:30:00+08:00',
      });
      assert.equal(created.deferredByQuietHoursTo, '2026-12-21T00:31:00.000Z');
      assert.equal(created.memo.expiresAt, '2026-12-20T23:45:00.000Z');

      now = new Date('2026-12-21T07:30:00+08:00');
      const quietDefer = await engine.tick();
      assert.equal(quietDefer.results[0].action, 'deferred');
      assert.equal(quietDefer.results[0].reason, 'quiet_hours');

      const afterDefer = engine.store.getMemo(created.memo.id);
      assert.equal(afterDefer?.nextCheckAt, '2026-12-21T00:31:00.000Z');
      assert.equal(afterDefer?.expiresAt, '2026-12-21T00:56:00.000Z');

      now = new Date('2026-12-21T08:31:00+08:00');
      const fired = await engine.tick();
      assert.equal(fired.results[0].action, 'fired');
      assert.equal(harness.nudges.length, 1);
    } finally {
      harness.close();
    }
  });

  it('aligns setTimeout wakeup to earliest next_check_at, runs cross-room concurrently, and isolates errors/timeouts', async () => {
    const harness = createTestHarness();
    try {
      let activeConcurrent = 0;
      let peakConcurrent = 0;
      harness.setNudgeHandler(async (input) => {
        if (input.chatId === 'hang@chatroom') {
          await new Promise(() => undefined);
        }
        activeConcurrent += 1;
        peakConcurrent = Math.max(peakConcurrent, activeConcurrent);
        await new Promise((r) => setTimeout(r, 40));
        activeConcurrent -= 1;
        return { status: 'queued' };
      });

      const baseMs = Date.parse('2026-12-20T04:00:00.000Z');
      const startedAt = Date.now();
      const daytimeNow = () => new Date(baseMs + (Date.now() - startedAt));

      const engine = new MemoEngine({
        hub: harness.hub,
        now: daytimeNow,
        config: { memoEvalTimeoutMs: 100, maxRoomConcurrency: 4 },
        logger: createSilentLogger(),
      });

      const soon = new Date(daytimeNow().getTime() + 20).toISOString();
      for (const chat of ['r1@chatroom', 'r2@chatroom', 'r3@chatroom']) {
        engine.createMemo({
          kind: 'time_nudge',
          timeMode: 'exact',
          roomKey: `wechat:${chat}`,
          targetChatId: chat,
          basis: `Concurrent ${chat}`,
          targetAt: soon,
        });
      }
      const hangMemo = engine.createMemo({
        kind: 'time_nudge',
        timeMode: 'exact',
        roomKey: 'wechat:hang@chatroom',
        targetChatId: 'hang@chatroom',
        basis: 'Hanging transport',
        targetAt: soon,
      });

      await new Promise((r) => setTimeout(r, 30));
      const tickRes = await engine.tick();
      assert.equal(tickRes.polled, 4);
      assert.ok(peakConcurrent >= 2);
      const hangRes = tickRes.results.find((r) => r.memoId === hangMemo.id);
      assert.equal(hangRes?.reason, 'evaluation_timeout');
      assert.equal(
        tickRes.results.filter((r) => r.action === 'fired').length,
        3,
      );

      const fastWake = new MemoEngine({
        hub: harness.hub,
        now: daytimeNow,
        config: { tickIntervalMs: 60_000, fallbackHeartbeatMs: 30_000 },
        logger: createSilentLogger(),
      });
      const ac = new AbortController();
      fastWake.start(ac.signal);
      try {
        const wakeMemo = fastWake.createMemo({
          kind: 'time_nudge',
          timeMode: 'exact',
          roomKey: 'wechat:wake@chatroom',
          targetChatId: 'wake@chatroom',
          basis: 'Exact wakeup timer',
          targetAt: new Date(daytimeNow().getTime() + 50).toISOString(),
        });
        await new Promise((r) => setTimeout(r, 250));
        assert.equal(fastWake.store.getMemo(wakeMemo.id)?.status, 'fired');
      } finally {
        ac.abort();
      }
    } finally {
      harness.close();
    }
  });

  it('resolves web client dynamically, checks pendingCandidate before web, backs off on web failure, and cleans up via ctx.effect', async () => {
    const harness = createTestHarness();
    try {
      let currentTime = new Date('2026-12-20T06:00:00.000Z');
      let webClient: WebSearchClient | undefined = undefined;
      let webInjectCb: ((subCtx: { get?: (name: string) => unknown; effect?: (cb: () => (() => void) | void) => void }) => void) | null = null;
      const effectCleanups: Array<() => void> = [];

      const applied = apply(
        {
          hub: harness.hub,
          logger: createSilentLogger(),
          get: (k) => (k === 'web' ? webClient : undefined),
          inject(deps, cb) {
            if (deps.includes('web')) {
              webInjectCb = cb as typeof webInjectCb;
            }
          },
          effect(cb) {
            const dispose = cb();
            if (typeof dispose === 'function') effectCleanups.push(dispose);
          },
        },
        { tickIntervalMs: 60_000 },
      );

      const engine = new MemoEngine({
        hub: harness.hub,
        getWebClient: () => webClient,
        now: () => currentTime,
        logger: createSilentLogger(),
      });

      const watch = engine.createMemo({
        kind: 'long_watch',
        roomKey: 'github:org/repo#1',
        basis: 'Watch official launch',
        keywords: ['launch'],
        officialDomains: ['example.org'],
      });

      const unavail1 = await engine.checkNow(watch.id);
      assert.equal(unavail1.reason, 'web_search_unavailable');
      assert.equal(engine.asWatchSource().health?.().ok, false);
      assert.equal(engine.asWatchSource().health?.().lastError, 'web_search_unavailable');
      const after1 = engine.store.getMemo(watch.id);
      assert.equal(after1?.nextCheckAt, '2026-12-20T06:30:00.000Z');

      currentTime = new Date('2026-12-20T06:30:00.000Z');
      webClient = {
        async search() {
          const err = new Error('rate limited') as Error & { code?: string };
          err.code = 'E_RATE_LIMIT';
          throw err;
        },
      };
      const fail2 = await engine.checkNow(watch.id);
      assert.equal(fail2.reason, 'web_search_failed');
      assert.match(String(engine.asWatchSource().health?.().lastError), /E_RATE_LIMIT/);
      const after2 = engine.store.getMemo(watch.id);
      assert.equal(after2?.nextCheckAt, '2026-12-20T07:30:00.000Z');

      engine.store.updateMemoSchedule(watch.id, {
        metadata: {
          pendingCandidate: {
            url: 'https://example.org/release',
            normalizedUrl: 'https://example.org/release',
            domain: 'example.org',
            title: 'Official Launch Announcement',
            snippet: 'Now available',
            publishedAt: currentTime.toISOString(),
            publishedMs: currentTime.getTime(),
            score: 100,
            reasons: ['official'],
          },
        },
        now: currentTime,
      });
      webClient = undefined;
      const deliveredFromCache = await engine.checkNow(watch.id);
      assert.equal(deliveredFromCache.action, 'completed');

      assert.ok(webInjectCb);
      for (const cleanup of effectCleanups) cleanup();
      applied.engine.stop();
    } finally {
      harness.close();
    }
  });

  it('rebinds terminal idempotency keys, blocks cancelling historical rows, separates room caps, and alerts owner', async () => {
    const harness = createTestHarness();
    try {
      let now = new Date('2026-12-20T04:00:00.000Z');
      const engine = new MemoEngine({
        hub: harness.hub,
        now: () => now,
        logger: createSilentLogger(),
      });

      const first = engine.createMemoWithIdempotency({
        kind: 'time_nudge',
        timeMode: 'exact',
        roomKey: 'wechat:wxid_owner',
        targetChatId: 'wxid_owner',
        idempotencyKey: 'reusable-key',
        basis: 'First occurrence',
        targetAt: '2026-12-20T04:10:00.000Z',
      });
      assert.equal(first.deduplicated, false);

      const dup = engine.createMemoWithIdempotency({
        kind: 'time_nudge',
        timeMode: 'exact',
        roomKey: 'wechat:wxid_owner',
        targetChatId: 'wxid_owner',
        idempotencyKey: 'reusable-key',
        basis: 'Duplicate while active',
        targetAt: '2026-12-20T04:10:00.000Z',
      });
      assert.equal(dup.deduplicated, true);
      assert.equal(dup.memo.id, first.memo.id);

      now = new Date('2026-12-20T04:10:00.000Z');
      await engine.tick();
      assert.equal(engine.store.getMemo(first.memo.id)?.status, 'fired');

      const cancelFired = engine.cancelMemo(first.memo.id, 'too late');
      assert.equal(cancelFired, null);
      assert.equal(engine.store.getMemo(first.memo.id)?.status, 'fired');

      const rebound = engine.createMemoWithIdempotency({
        kind: 'time_nudge',
        timeMode: 'exact',
        roomKey: 'wechat:wxid_owner',
        targetChatId: 'wxid_owner',
        idempotencyKey: 'reusable-key',
        basis: 'Rebound after terminal',
        targetAt: '2026-12-20T05:00:00.000Z',
      });
      assert.equal(rebound.deduplicated, false);
      assert.notEqual(rebound.memo.id, first.memo.id);

      for (let i = 0; i < 6; i += 1) {
        engine.createMemo({
          kind: 'time_nudge',
          intent: 'explicit',
          timeMode: 'exact',
          roomKey: 'wechat:cap@chatroom',
          basis: `Explicit ${i}`,
          targetAt: '2026-12-20T06:00:00.000Z',
        });
      }
      for (let i = 0; i < 5; i += 1) {
        engine.createMemo({
          kind: 'news_followup',
          intent: 'ambient',
          roomKey: 'wechat:cap@chatroom',
          basis: `Ambient ${i}`,
        });
      }
      assert.throws(
        () =>
          engine.createMemo({
            kind: 'news_followup',
            intent: 'ambient',
            roomKey: 'wechat:cap@chatroom',
            basis: 'Ambient 6 exceeds 5',
          }),
        MemoRoomCapError,
      );

      const expMemo = engine.createMemo({
        kind: 'time_nudge',
        intent: 'explicit',
        timeMode: 'exact',
        roomKey: 'wechat:wxid_owner',
        targetChatId: 'wxid_owner',
        title: '重要提醒',
        basis: '不能漏掉',
        targetAt: '2026-12-20T04:15:00.000Z',
      });
      now = new Date('2026-12-20T04:40:00.000Z');
      await engine.tick();
      assert.equal(engine.store.getMemo(expMemo.id)?.status, 'expired');
      assert.equal(harness.alerts.length, 1);
      assert.equal(harness.alerts[0].memoId, expMemo.id);
    } finally {
      harness.close();
    }
  });
});

describe('P1 Recurring Plans, Adaptive Controls, Done Facts & Delivery Receipts', () => {
  it('advances daily, weekly, and interval plans atomically with 1 active occurrence and overnight rollover', async () => {
    const harness = createTestHarness();
    try {
      let now = new Date('2026-12-21T08:00:00+08:00');
      const engine = new MemoEngine({
        hub: harness.hub,
        now: () => now,
        rng: () => 0.2,
        logger: createSilentLogger(),
      });

      const daily = engine.createPlan({
        roomKey: 'wechat:wxid_owner',
        targetChatId: 'wxid_owner',
        title: '每日吃维生素',
        basis: '每天上午 9 点吃维生素',
        scheduleKind: 'daily',
        timeMode: 'exact',
        timezone: 'Asia/Shanghai',
        rule: { targetLocal: '09:00', maxOccurrences: 2 },
      });
      assert.equal(daily.plan.occurrenceSeq, 1);
      assert.equal(daily.occurrence?.targetAt, '2026-12-21T01:00:00.000Z');
      assert.equal(daily.occurrence?.metadata.idempotencyKey, `plan:${daily.plan.id}:occ:1`);

      now = new Date('2026-12-21T09:00:00+08:00');
      await engine.tick();
      assert.equal(engine.store.getMemo(daily.occurrence!.id)?.status, 'fired');

      const activeDaily = engine.store.listMemos({ planId: daily.plan.id, status: 'active' });
      assert.equal(activeDaily.length, 1);
      assert.equal(activeDaily[0].occurrenceSeq, 2);
      assert.equal(activeDaily[0].targetAt, '2026-12-22T01:00:00.000Z');

      now = new Date('2026-12-22T09:00:00+08:00');
      await engine.tick();
      assert.equal(engine.getPlan(daily.plan.id)?.status, 'ended');
      assert.equal(engine.store.listMemos({ planId: daily.plan.id, status: 'active' }).length, 0);

      now = new Date('2026-12-21T08:00:00+08:00');
      const weekly = engine.createPlan({
        roomKey: 'wechat:wxid_owner',
        targetChatId: 'wxid_owner',
        title: '周一三五拉伸',
        basis: '每周一三五提醒拉伸',
        scheduleKind: 'weekly',
        timeMode: 'exact',
        timezone: 'Asia/Shanghai',
        rule: { targetLocal: '10:00', weekdays: [1, 3, 5] },
      });
      assert.equal(weekly.occurrence?.targetAt, '2026-12-21T02:00:00.000Z');

      now = new Date('2026-12-21T10:00:00+08:00');
      await engine.tick();
      const wedOcc = engine.store.getActiveOccurrenceForPlan(weekly.plan.id);
      assert.equal(wedOcc?.targetAt, '2026-12-23T02:00:00.000Z');

      now = new Date('2026-12-21T20:00:00+08:00');
      const interval = engine.createPlan({
        roomKey: 'wechat:wxid_owner',
        targetChatId: 'wxid_owner',
        title: '喝水提醒',
        basis: '每小时提醒喝水',
        scheduleKind: 'interval',
        timezone: 'Asia/Shanghai',
        rule: { everyMinutes: 60, activeStartLocal: '09:00', activeEndLocal: '21:30' },
      });
      assert.equal(interval.occurrence?.targetAt, '2026-12-21T13:00:00.000Z');

      now = new Date('2026-12-21T21:00:00+08:00');
      await engine.tick();
      const morningOcc = engine.store.getActiveOccurrenceForPlan(interval.plan.id);
      assert.equal(morningOcc?.targetAt, '2026-12-22T01:00:00.000Z');
    } finally {
      harness.close();
    }
  });

  it('supports temporary interval override auto-revert, pause/auto-resume, and unanswered streak backoff', async () => {
    const harness = createTestHarness();
    try {
      let now = new Date('2026-12-21T10:00:00+08:00');
      const engine = new MemoEngine({
        hub: harness.hub,
        now: () => now,
        logger: createSilentLogger(),
      });

      const water = engine.createPlan({
        roomKey: 'wechat:wxid_owner',
        targetChatId: 'wxid_owner',
        title: '喝水',
        basis: '每 60 分钟喝水',
        scheduleKind: 'interval',
        timezone: 'Asia/Shanghai',
        rule: {
          everyMinutes: 60,
          activeStartLocal: '09:00',
          activeEndLocal: '21:30',
          maxUnanswered: 2,
          backoffMaxMinutes: 180,
        },
      });

      const overridden = engine.updatePlanSchedule(water.plan.id, {
        action: 'temporary_override',
        everyMinutes: 45,
        expiresAt: '2026-12-21T23:59:59+08:00',
        reason: 'high_sodium_day',
      });
      assert.equal(overridden?.occurrence?.targetAt, '2026-12-21T02:45:00.000Z');

      now = new Date('2026-12-22T09:00:00+08:00');
      const reanchored = engine.updatePlanSchedule(water.plan.id, { action: 'reanchor' });
      assert.equal(reanchored?.plan.override, null);
      assert.equal(reanchored?.occurrence?.targetAt, '2026-12-22T02:00:00.000Z');

      now = new Date('2026-12-22T10:00:00+08:00');
      await engine.tick();
      assert.equal(engine.getPlan(water.plan.id)?.unansweredStreak, 0);

      harness.setAtmosphere({ lastHumanMessageAt: '2026-12-22T09:00:00+08:00' });
      now = new Date('2026-12-22T11:00:00+08:00');
      await engine.tick();
      assert.equal(engine.getPlan(water.plan.id)?.unansweredStreak, 1);

      now = new Date('2026-12-22T12:00:00+08:00');
      await engine.tick();
      assert.equal(engine.getPlan(water.plan.id)?.unansweredStreak, 2);
      const backedOffOcc = engine.store.getActiveOccurrenceForPlan(water.plan.id);
      assert.equal(backedOffOcc?.targetAt, '2026-12-22T06:00:00.000Z');

      harness.setAtmosphere({ lastHumanMessageAt: '2026-12-22T13:30:00+08:00' });
      now = new Date('2026-12-22T14:00:00+08:00');
      await engine.tick();
      assert.equal(engine.getPlan(water.plan.id)?.unansweredStreak, 0);
      assert.equal(
        engine.store.getActiveOccurrenceForPlan(water.plan.id)?.targetAt,
        '2026-12-22T07:00:00.000Z',
      );

      engine.pausePlan(water.plan.id, {
        until: '2026-12-23T09:00:00+08:00',
        reason: 'travel',
      });
      assert.equal(engine.getPlan(water.plan.id)?.status, 'paused');
      assert.equal(engine.store.getActiveOccurrenceForPlan(water.plan.id), null);

      now = new Date('2026-12-23T09:01:00+08:00');
      await engine.tick();
      assert.equal(engine.getPlan(water.plan.id)?.status, 'active');
      assert.equal(
        engine.store.getActiveOccurrenceForPlan(water.plan.id)?.targetAt,
        '2026-12-23T02:01:00.000Z',
      );
    } finally {
      harness.close();
    }
  });

  it('skips daily plans via memo_facts without waking LLM and re-anchors interval plans on recordPlanDone', async () => {
    const harness = createTestHarness();
    try {
      let now = new Date('2026-12-21T08:00:00+08:00');
      const engine = new MemoEngine({
        hub: harness.hub,
        now: () => now,
        logger: createSilentLogger(),
      });

      const exercise = engine.createPlan({
        roomKey: 'wechat:family@chatroom',
        targetChatId: 'family@chatroom',
        title: '八段锦',
        basis: '每天 17:30 做八段锦',
        scheduleKind: 'daily',
        timeMode: 'exact',
        timezone: 'Asia/Shanghai',
        rule: { targetLocal: '17:30', skipIfDone: true },
      });

      engine.store.recordFact({
        planId: exercise.plan.id,
        roomKey: exercise.plan.roomKey,
        factDate: '2026-12-21',
        factKind: 'done',
        note: '下午提前练完了',
        now,
      });

      now = new Date('2026-12-21T17:30:00+08:00');
      const tickRes = await engine.tick();
      assert.equal(tickRes.results[0].action, 'completed');
      assert.equal(tickRes.results[0].reason, 'fact_done');
      assert.equal(harness.nudges.length, 0);
      assert.equal(engine.store.getMemo(exercise.occurrence!.id)?.deliveryStatus, 'skipped');
      const tomorrow = engine.store.getActiveOccurrenceForPlan(exercise.plan.id);
      assert.equal(tomorrow?.targetAt, '2026-12-22T09:30:00.000Z');

      now = new Date('2026-12-21T14:00:00+08:00');
      const hydrate = engine.createPlan({
        roomKey: 'wechat:wxid_owner',
        targetChatId: 'wxid_owner',
        title: '喝水',
        basis: '每 60 分钟喝水',
        scheduleKind: 'interval',
        timezone: 'Asia/Shanghai',
        rule: { everyMinutes: 60, activeStartLocal: '09:00', activeEndLocal: '21:30' },
      });
      assert.equal(hydrate.occurrence?.targetAt, '2026-12-21T07:00:00.000Z');

      now = new Date('2026-12-21T14:50:00+08:00');
      const doneRes = engine.recordPlanDone(hydrate.occurrence!.id, {
        note: '刚喝了一大杯',
        allowCrossRoom: true,
      });
      assert.equal(doneRes?.fact.factKind, 'done');
      assert.equal(doneRes?.occurrence?.targetAt, '2026-12-21T07:50:00.000Z');
      assert.equal(engine.store.listMemos({ planId: hydrate.plan.id, status: 'active' }).length, 1);

      now = new Date('2026-12-21T15:00:00+08:00');
      assert.equal((await engine.tick()).polled, 0);
      assert.equal(harness.nudges.length, 0);
    } finally {
      harness.close();
    }
  });

  it('handles async jobId delivery receipts, eligibility gates, uncertain no-retry, and stale-queued watchdog', async () => {
    const harness = createTestHarness();
    let jobSeq = 100;
    harness.setNudgeHandler(async (input) => ({
      status: 'queued',
      jobId: ++jobSeq,
      sessionId: input.targetSessionId ?? 'sess-grp',
    }));

    try {
      let now = new Date('2026-12-21T10:00:00+08:00');
      const engine = new MemoEngine({
        hub: harness.hub,
        now: () => now,
        config: { staleQueuedTimeoutMs: 600_000 },
        logger: createSilentLogger(),
      });

      const planRes = engine.createPlan({
        roomKey: 'wechat:family@chatroom',
        targetChatId: 'family@chatroom',
        intent: 'ambient',
        title: '群提醒',
        basis: '每天 11 点问候',
        scheduleKind: 'daily',
        timeMode: 'exact',
        timezone: 'Asia/Shanghai',
        rule: { targetLocal: '11:00' },
      });

      now = new Date('2026-12-21T11:00:00+08:00');
      const q1 = await engine.tick();
      assert.equal(q1.results[0].action, 'queued');
      const occ1 = engine.store.getMemo(planRes.occurrence!.id)!;
      assert.equal(occ1.status, 'active');
      assert.equal(occ1.deliveryStatus, 'queued');
      assert.equal(occ1.wechatJobId, 101);
      assert.equal(engine.store.listProactiveBudget('wechat:family@chatroom').length, 0);

      const eligOk = engine.checkDeliveryEligibility(occ1.id, planRes.plan.id, planRes.plan.revision);
      assert.equal(eligOk.eligible, true);
      const eligBadRev = engine.checkDeliveryEligibility(occ1.id, planRes.plan.id, 999);
      assert.equal(eligBadRev.eligible, false);
      assert.equal(eligBadRev.reasonCode, 'plan_revision_mismatch');

      await engine.handleDeliveryOutcome({
        memoId: occ1.id,
        planId: planRes.plan.id,
        occurrenceSeq: occ1.occurrenceSeq,
        planRevision: occ1.planRevision,
        jobId: 101,
        outcome: 'sent',
        occurredAt: now.toISOString(),
      });
      assert.equal(engine.store.getMemo(occ1.id)?.status, 'fired');
      assert.equal(engine.store.getMemo(occ1.id)?.deliveryStatus, 'sent');
      assert.equal(engine.store.listProactiveBudget('wechat:family@chatroom').length, 1);

      const occ2 = engine.store.getActiveOccurrenceForPlan(planRes.plan.id)!;
      assert.equal(occ2.occurrenceSeq, 2);

      now = new Date('2026-12-22T11:00:00+08:00');
      await engine.tick();
      await engine.handleDeliveryOutcome({
        memoId: occ2.id,
        planId: planRes.plan.id,
        occurrenceSeq: occ2.occurrenceSeq,
        planRevision: occ2.planRevision,
        jobId: 102,
        outcome: 'ignored',
        detail: 'already_addressed',
        occurredAt: now.toISOString(),
      });
      assert.equal(engine.store.getMemo(occ2.id)?.status, 'completed');
      assert.equal(engine.store.getMemo(occ2.id)?.deliveryStatus, 'ignored');

      const occ3 = engine.store.getActiveOccurrenceForPlan(planRes.plan.id)!;
      now = new Date('2026-12-23T11:00:00+08:00');
      await engine.tick();
      await engine.handleDeliveryOutcome({
        memoId: occ3.id,
        planId: planRes.plan.id,
        occurrenceSeq: occ3.occurrenceSeq,
        planRevision: occ3.planRevision,
        jobId: 103,
        outcome: 'uncertain',
        detail: 'gui_click_timeout',
        occurredAt: now.toISOString(),
      });
      assert.equal(engine.store.getMemo(occ3.id)?.status, 'fired');
      assert.equal(engine.store.getMemo(occ3.id)?.deliveryStatus, 'uncertain');
      assert.equal(harness.alerts.some((a) => a.memoId === occ3.id && a.code === 'delivery_uncertain'), true);
      assert.equal(engine.store.getActiveOccurrenceForPlan(planRes.plan.id)?.occurrenceSeq, 4);

      const watchdogMemo = engine.createMemo({
        kind: 'time_nudge',
        timeMode: 'exact',
        roomKey: 'wechat:watchdog@chatroom',
        targetChatId: 'watchdog@chatroom',
        basis: 'Watchdog test',
        targetAt: '2026-12-23T11:05:00+08:00',
        graceMinutes: 30,
      });
      now = new Date('2026-12-23T11:05:00+08:00');
      await engine.tick();
      assert.equal(engine.store.getMemo(watchdogMemo.id)?.deliveryStatus, 'queued');

      now = new Date('2026-12-23T11:16:00+08:00');
      const recovered = await engine.tick();
      assert.equal(recovered.results[0].action, 'queued');
      assert.equal(engine.store.getMemo(watchdogMemo.id)?.wechatJobId, 105);

      await engine.handleDeliveryOutcome({
        memoId: watchdogMemo.id,
        jobId: 105,
        outcome: 'failed',
        detail: 'pre_send_transient',
        occurredAt: now.toISOString(),
      });
      const afterRetryableFail = engine.store.getMemo(watchdogMemo.id);
      assert.equal(afterRetryableFail?.status, 'active');
      assert.equal(afterRetryableFail?.deliveryStatus, 'failed');
      assert.equal(afterRetryableFail?.wechatJobId, null);
      assert.equal(afterRetryableFail?.nextCheckAt, '2026-12-23T03:18:00.000Z');

      harness.setNudgeHandler(async () => ({
        status: 'uncertain',
        detail: 'sync_owner_send_uncertain',
      }));
      const syncUncertain = engine.createMemo({
        kind: 'time_nudge',
        timeMode: 'exact',
        roomKey: 'wechat:wxid_owner',
        targetChatId: 'wxid_owner',
        title: '私聊同步提醒',
        basis: '测试同步 uncertain 不重试',
        targetAt: '2026-12-23T11:20:00+08:00',
      });
      now = new Date('2026-12-23T11:20:00+08:00');
      const syncRes = await engine.tick();
      const syncEntry = syncRes.results.find((r) => r.memoId === syncUncertain.id);
      assert.equal(syncEntry?.action, 'uncertain');
      assert.equal(engine.store.getMemo(syncUncertain.id)?.status, 'fired');
      assert.equal(engine.store.getMemo(syncUncertain.id)?.deliveryStatus, 'uncertain');
      assert.equal(
        harness.alerts.some((a) => a.memoId === syncUncertain.id && a.code === 'delivery_uncertain'),
        true,
      );
    } finally {
      harness.close();
    }
  });

  it('exposes Flash-friendly tools with scope enforcement and strict SessionPrincipal isolation', async () => {
    const harness = createTestHarness();
    try {
      const now = new Date('2026-12-21T08:00:00+08:00');
      const engine = new MemoEngine({
        hub: harness.hub,
        now: () => now,
        logger: createSilentLogger(),
      });

      harness.hub.registerSessionPrincipal({
        sessionId: 'sess-owner',
        role: 'owner_session',
        tier: 3,
        trustLevel: 'owner',
        boundRoomKey: 'wechat:wxid_owner',
      });
      harness.hub.registerSessionPrincipal({
        sessionId: 'sess-group-a',
        role: 'external_chat',
        tier: 1,
        trustLevel: 'untrusted',
        boundRoomKey: 'wechat:group-a@chatroom',
      });
      harness.hub.registerSessionPrincipal({
        sessionId: 'sess-group-b',
        role: 'external_chat',
        tier: 1,
        trustLevel: 'untrusted',
        boundRoomKey: 'wechat:group-b@chatroom',
      });
      harness.hub.registerSessionPrincipal({
        sessionId: 'sess-untrusted-worker',
        role: 'worker',
        tier: 1,
        trustLevel: 'untrusted',
        boundThreadKey: 'github:org/repo#9',
      });

      const tools = new Map<string, MemoToolDefinition>();
      registerMemoTools(
        {
          hub: harness.hub,
          tools: {
            register(def) {
              tools.set(def.name, def);
              return () => tools.delete(def.name);
            },
          },
        },
        engine,
      );

      const add = tools.get('watcher_memo_add')!;
      const list = tools.get('watcher_memo_list')!;
      const cancel = tools.get('watcher_memo_cancel')!;
      const recordDone = tools.get('watcher_memo_record_done')!;
      const planUpdate = tools.get('watcher_memo_plan_update')!;

      const created = (await add.execute(
        {
          kind: 'time_nudge',
          title: '每天喝水',
          basis: '每小时提醒喝水',
          recurrence: {
            kind: 'interval',
            everyMinutes: 60,
            activeStartLocal: '09:00',
            activeEndLocal: '21:30',
          },
        },
        makeExec('sess-group-a'),
      )) as { ok: true; plan: MemoPlanRecord; memo: MemoRecord };

      assert.equal(created.plan.roomKey, 'wechat:group-a@chatroom');
      assert.equal(created.memo.planId, created.plan.id);

      const listed = (await list.execute({}, makeExec('sess-group-a'))) as {
        ok: true;
        memos: MemoRecord[];
        plans: MemoPlanRecord[];
        planCount: number;
      };
      assert.equal(listed.planCount, 1);
      assert.equal(listed.plans[0].id, created.plan.id);

      const foreignCancel = (await cancel.execute(
        { memoId: created.memo.id },
        makeExec('sess-group-b'),
      )) as { ok: boolean; errorCode?: string; detail: string };
      assert.equal(foreignCancel.ok, false);
      assert.equal(foreignCancel.errorCode, undefined);

      const missingScope = (await cancel.execute(
        { memoId: created.memo.id },
        makeExec('sess-group-a'),
      )) as { ok: boolean; errorCode?: string; planId?: string };
      assert.equal(missingScope.ok, false);
      assert.equal(missingScope.errorCode, 'SCOPE_REQUIRED');
      assert.equal(missingScope.planId, created.plan.id);

      const doneForeign = (await recordDone.execute(
        { planId: created.plan.id },
        makeExec('sess-group-b'),
      )) as { ok: boolean };
      assert.equal(doneForeign.ok, false);

      await assert.rejects(
        () => recordDone.execute({ planId: created.plan.id }, makeExec('sess-untrusted-worker')),
        MemoAuthorizationError,
      );
      await assert.rejects(
        () =>
          planUpdate.execute(
            { planId: created.plan.id, action: 'pause' },
            makeExec('sess-owner', { delegationDepth: 1 }),
          ),
        MemoAuthorizationError,
      );

      const doneOwn = (await recordDone.execute(
        { memoId: created.memo.id, note: '喝完了' },
        makeExec('sess-group-a'),
      )) as { ok: boolean; plan: MemoPlanRecord };
      assert.equal(doneOwn.ok, true);
      assert.equal(doneOwn.plan.id, created.plan.id);

      const paused = (await planUpdate.execute(
        { planId: created.plan.id, action: 'pause', reason: 'out' },
        makeExec('sess-owner'),
      )) as { ok: boolean; plan: MemoPlanRecord };
      assert.equal(paused.ok, true);
      assert.equal(paused.plan.status, 'paused');

      const resumed = (await planUpdate.execute(
        { planId: created.plan.id, action: 'resume' },
        makeExec('sess-owner'),
      )) as { ok: boolean; plan: MemoPlanRecord; memo: MemoRecord };
      assert.equal(resumed.ok, true);
      assert.equal(resumed.plan.status, 'active');

      const cancelOcc = (await cancel.execute(
        { memoId: resumed.memo.id, scope: 'occurrence' },
        makeExec('sess-group-a'),
      )) as { ok: boolean; plan: MemoPlanRecord };
      assert.equal(cancelOcc.ok, true);
      assert.equal(cancelOcc.plan.status, 'active');

      const nextOcc = engine.store.getActiveOccurrenceForPlan(created.plan.id)!;
      const cancelSeries = (await cancel.execute(
        { memoId: nextOcc.id, scope: 'series' },
        makeExec('sess-group-a'),
      )) as { ok: boolean; plan: MemoPlanRecord };
      assert.equal(cancelSeries.ok, true);
      assert.equal(cancelSeries.plan.status, 'cancelled');
    } finally {
      harness.close();
    }
  });
});

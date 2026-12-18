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
  WechatMemoJobStatusQuery,
  WechatMemoJobStatusResult,
  WechatMemoNudgeInput,
  WechatMemoNudgeResult,
  WechatSendInput,
  WechatTransport,
} from '@local/dsh-hub/contracts';
import {
  MemoEngine,
  MemoIdempotencyConflictError,
  MemoStore,
  canonicalizeWechatRoomKey,
  computeNextOccurrence,
  localDateTimeToUtcMs,
  normalizePlanRule,
  parseTimestampToUtcIso,
  pickRandomFireAt,
  registerMemoTools,
  type MemoLogger,
  type MemoToolDefinition,
  type ToolExecutionContext,
  type WebSearchClient,
} from '../src/index.js';

function createSilentLogger(): MemoLogger {
  return {
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
    debug: () => undefined,
  };
}

interface HarnessOptions {
  atmosphere?: Partial<WechatAtmosphere>;
  atmosphereHandler?: (
    params: { chatId: string; sinceMinutes?: number; limit?: number; quietThresholdSeconds?: number },
    signal?: AbortSignal,
  ) => Promise<WechatAtmosphere>;
  nudgeHandler?: (
    input: WechatMemoNudgeInput,
    signal?: AbortSignal,
  ) => Promise<WechatMemoNudgeResult>;
  jobStatusHandler?: (
    input: WechatMemoJobStatusQuery,
    signal?: AbortSignal,
  ) => Promise<WechatMemoJobStatusResult | null>;
  ownerAlertHandler?: (alert: HubOwnerAlertInput) => Promise<boolean> | boolean;
}

function createHarness(opts: HarnessOptions = {}) {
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
  let atmosphereHandler = opts.atmosphereHandler;
  let jobStatusHandler = opts.jobStatusHandler;
  const jobStatusQueries: WechatMemoJobStatusQuery[] = [];
  const sentInputs: WechatSendInput[] = [];
  let ownerRevision: number | undefined;

  const transport: WechatTransport = {
    async send(input) {
      sentInputs.push(input);
      return { status: 'sent', deliveryId: 'del_1' };
    },
    async triggerMemoNudge(input, signal) {
      nudges.push(input);
      return nudgeHandler(input, signal);
    },
    async queryMemoJobStatus(input, signal) {
      jobStatusQueries.push(input);
      if (jobStatusHandler) {
        return jobStatusHandler(input, signal);
      }
      return { found: false };
    },
    async recentMessages() {
      return atmosphere.recentMessages;
    },
    async getAtmosphere(params, signal) {
      if (atmosphereHandler) {
        return atmosphereHandler(params, signal);
      }
      return { ...atmosphere, chatId: params.chatId };
    },
    async status() {
      return {
        ok: true,
        mode: 'cordis',
        healthy: true,
        controllerId: 'wxid_owner',
        ...(ownerRevision !== undefined ? { ownerRevision } : {}),
      };
    },
  };

  const hub = createHubService(undefined, {
    db,
    guard: createDoorGuard(),
    wardrobe: null,
  });
  hub.registerWechatTransport(transport);
  hub.registerOwnerAlertHandler(
    opts.ownerAlertHandler ??
      ((alert) => {
        alerts.push(alert);
        return true;
      }),
  );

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
    jobStatusQueries,
    sentInputs,
    setOwnerRevision(next?: number) {
      ownerRevision = next;
    },
    setAtmosphere(next: Partial<WechatAtmosphere>) {
      atmosphere = { ...atmosphere, ...next };
    },
    setAtmosphereHandler(
      fn?: (
        params: { chatId: string; sinceMinutes?: number; limit?: number; quietThresholdSeconds?: number },
        signal?: AbortSignal,
      ) => Promise<WechatAtmosphere>,
    ) {
      atmosphereHandler = fn;
    },
    setJobStatusHandler(
      fn?: (
        input: WechatMemoJobStatusQuery,
        signal?: AbortSignal,
      ) => Promise<WechatMemoJobStatusResult | null>,
    ) {
      jobStatusHandler = fn;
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

function makeExec(sessionId: string): ToolExecutionContext {
  return {
    agent: {
      id: sessionId,
      session: {
        header: { delegationDepth: 0 },
      },
    },
  };
}

describe('Trigger-Memo P0/P1/P2 Review Regression Suite', () => {
  it('P0-01: supersedes queued occurrence instead of mutating in-place, rejects stale receipts, handles transient/permanent skip, and reconciles stranded active plans', async () => {
    const harness = createHarness();
    let jobSeq = 100;
    harness.setNudgeHandler(async () => ({
      status: 'queued',
      jobId: ++jobSeq,
      sessionId: 'sess-grp',
    }));

    try {
      let now = new Date('2026-12-21T13:00:00+08:00');
      const engine = new MemoEngine({
        hub: harness.hub,
        now: () => now,
        logger: createSilentLogger(),
      });

      const hydrate = engine.createPlan({
        roomKey: 'wechat:family@chatroom',
        targetChatId: 'family@chatroom',
        title: '喝水提醒',
        basis: '每小时提醒喝水',
        scheduleKind: 'interval',
        timezone: 'Asia/Shanghai',
        rule: { everyMinutes: 60, activeStartLocal: '09:00', activeEndLocal: '21:30' },
      });
      const occ1 = hydrate.occurrence!;
      assert.equal(occ1.occurrenceSeq, 1);
      assert.equal(occ1.planRevision, 1);

      now = new Date('2026-12-21T14:00:00+08:00');
      const queuedTick = await engine.tick();
      assert.equal(queuedTick.results[0].action, 'queued');
      assert.equal(engine.store.getMemo(occ1.id)?.wechatJobId, 101);
      assert.equal(
        harness.nudges[0].idempotencyKey,
        `plan:${hydrate.plan.id}:occ:1:rev:1`,
      );

      now = new Date('2026-12-21T14:01:00+08:00');
      const doneRes = engine.recordPlanDone(hydrate.plan.id, {
        note: '刚喝过水',
        allowCrossRoom: true,
      });
      assert.ok(doneRes);
      const oldAfterDone = engine.store.getMemo(occ1.id)!;
      assert.equal(oldAfterDone.status, 'torn');
      assert.equal(oldAfterDone.reasonCode, 'superseded_by_update');
      assert.equal(oldAfterDone.deliveryStatus as string, 'cancelled');

      const occ2 = doneRes.occurrence!;
      assert.notEqual(occ2.id, occ1.id);
      assert.equal(occ2.status, 'active');
      assert.equal(occ2.occurrenceSeq, 2);
      assert.equal(occ2.planRevision, 2);
      assert.equal(occ2.targetAt, '2026-12-21T07:01:00.000Z');
      assert.equal(
        engine.store.listMemos({ planId: hydrate.plan.id, status: 'active' }).length,
        1,
      );

      await engine.handleDeliveryOutcome({
        memoId: occ1.id,
        planId: hydrate.plan.id,
        occurrenceSeq: 1,
        planRevision: 1,
        jobId: 101,
        roomKey: 'wechat:family@chatroom',
        outcome: 'skipped',
        reasonCode: 'plan_revision_mismatch',
        occurredAt: now.toISOString(),
      });
      assert.equal(engine.store.getMemo(occ2.id)?.status, 'active');

      now = new Date('2026-12-21T15:01:00+08:00');
      await engine.tick();
      assert.equal(engine.store.getMemo(occ2.id)?.wechatJobId, 102);

      await engine.handleDeliveryOutcome({
        memoId: occ2.id,
        planId: hydrate.plan.id,
        occurrenceSeq: 2,
        planRevision: 1,
        jobId: 102,
        roomKey: 'wechat:family@chatroom',
        outcome: 'sent',
        occurredAt: now.toISOString(),
      });
      assert.equal(engine.store.getMemo(occ2.id)?.status, 'active');

      await engine.handleDeliveryOutcome({
        memoId: occ2.id,
        planId: hydrate.plan.id,
        occurrenceSeq: 2,
        planRevision: 2,
        jobId: 999,
        roomKey: 'wechat:family@chatroom',
        outcome: 'sent',
        occurredAt: now.toISOString(),
      });
      assert.equal(engine.store.getMemo(occ2.id)?.status, 'active');

      await engine.handleDeliveryOutcome({
        memoId: occ2.id,
        planId: hydrate.plan.id,
        occurrenceSeq: 2,
        planRevision: 2,
        jobId: 102,
        roomKey: 'wechat:wrong@chatroom',
        outcome: 'sent',
        occurredAt: now.toISOString(),
      });
      assert.equal(engine.store.getMemo(occ2.id)?.status, 'active');

      const updatedFreq = engine.updatePlanSchedule(hydrate.plan.id, {
        action: 'set_interval',
        everyMinutes: 45,
        allowCrossRoom: true,
      });
      assert.ok(updatedFreq?.occurrence);
      assert.equal(engine.store.getMemo(occ2.id)?.status, 'torn');
      assert.equal(engine.store.getMemo(occ2.id)?.reasonCode, 'superseded_by_update');
      assert.equal(engine.store.getMemo(occ2.id)?.deliveryStatus as string, 'cancelled');
      const occ3 = updatedFreq.occurrence;
      assert.equal(occ3.occurrenceSeq, 3);
      assert.equal(occ3.planRevision, 3);

      now = new Date('2026-12-21T15:46:00+08:00');
      await engine.tick();
      assert.equal(engine.store.getMemo(occ3.id)?.wechatJobId, 103);

      await engine.handleDeliveryOutcome({
        memoId: occ3.id,
        planId: hydrate.plan.id,
        occurrenceSeq: 3,
        planRevision: 3,
        jobId: 103,
        roomKey: 'wechat:family@chatroom',
        outcome: 'skipped',
        reasonCode: 'chat_paused',
        occurredAt: now.toISOString(),
      });
      const afterPausedSkip = engine.store.getMemo(occ3.id)!;
      assert.equal(afterPausedSkip.status, 'active');
      assert.equal(afterPausedSkip.wechatJobId, null);
      assert.equal(afterPausedSkip.reasonCode, 'chat_paused');

      now = new Date('2026-12-21T15:48:00+08:00');
      await engine.tick();
      assert.equal(engine.store.getMemo(occ3.id)?.wechatJobId, 104);

      await engine.handleDeliveryOutcome({
        memoId: occ3.id,
        planId: hydrate.plan.id,
        occurrenceSeq: 3,
        planRevision: 3,
        jobId: 104,
        roomKey: 'wechat:family@chatroom',
        outcome: 'skipped',
        reasonCode: 'eligibility_checker_unavailable',
        occurredAt: now.toISOString(),
      });
      assert.equal(engine.store.getMemo(occ3.id)?.status, 'active');

      await engine.handleDeliveryOutcome({
        memoId: occ3.id,
        planId: hydrate.plan.id,
        occurrenceSeq: 3,
        planRevision: 3,
        roomKey: 'wechat:family@chatroom',
        outcome: 'skipped',
        reasonCode: 'chat_not_found',
        occurredAt: now.toISOString(),
      });
      assert.equal(engine.store.getMemo(occ3.id)?.status, 'torn');
      const occ4 = engine.store.getActiveOccurrenceForPlan(hydrate.plan.id);
      assert.ok(occ4);
      assert.equal(occ4.occurrenceSeq, 4);

      harness.db.db
        .prepare("UPDATE memos SET status = 'torn', updated_at = ? WHERE id = ?")
        .run(now.toISOString(), occ4.id);
      assert.equal(engine.store.getActiveOccurrenceForPlan(hydrate.plan.id), null);

      const repaired = engine.reconcileActivePlans(now);
      assert.equal(repaired, 1);
      const occ5 = engine.store.getActiveOccurrenceForPlan(hydrate.plan.id);
      assert.ok(occ5);
      assert.equal(occ5.occurrenceSeq, 5);
    } finally {
      harness.close();
    }
  });

  it('P0-02: separates creation idempotencyKey from downstream delivery key, deduplicates plan creation, rejects reserved prefixes, and hides foreign roomKey on conflict', async () => {
    const harness = createHarness();
    try {
      let now = new Date('2026-12-21T10:00:00+08:00');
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
        idempotencyKey: 'water',
        basis: '喝水 A',
        targetAt: '2026-12-21T10:05:00+08:00',
      });
      now = new Date('2026-12-21T10:05:00+08:00');
      await engine.tick();
      assert.equal(harness.nudges[0].idempotencyKey, `memo-nudge:${first.memo.id}`);

      const second = engine.createMemoWithIdempotency({
        kind: 'time_nudge',
        timeMode: 'exact',
        roomKey: 'wechat:wxid_owner',
        targetChatId: 'wxid_owner',
        idempotencyKey: 'water',
        basis: '喝水 B',
        targetAt: '2026-12-21T11:05:00+08:00',
      });
      assert.equal(second.deduplicated, false);
      assert.notEqual(second.memo.id, first.memo.id);

      now = new Date('2026-12-21T11:05:00+08:00');
      await engine.tick();
      assert.equal(harness.nudges.length, 2);
      assert.equal(harness.nudges[1].idempotencyKey, `memo-nudge:${second.memo.id}`);
      assert.notEqual(harness.nudges[0].idempotencyKey, harness.nudges[1].idempotencyKey);

      for (const badKey of [
        'plan:abc:occ:1',
        'memo-nudge:123',
        'owner_memo:foo',
        'owner-memo:bar',
      ]) {
        assert.throws(
          () =>
            engine.createMemoWithIdempotency({
              kind: 'time_nudge',
              timeMode: 'exact',
              roomKey: 'wechat:wxid_owner',
              idempotencyKey: badKey,
              basis: 'reserved prefix test',
              targetAt: '2026-12-21T12:00:00+08:00',
            }),
          TypeError,
        );
      }

      engine.createMemoWithIdempotency({
        kind: 'time_nudge',
        timeMode: 'exact',
        roomKey: 'wechat:secret-room-alpha@chatroom',
        idempotencyKey: 'shared-creation-key',
        basis: 'room alpha memo',
        targetAt: '2026-12-21T12:00:00+08:00',
      });
      assert.throws(
        () =>
          engine.createMemoWithIdempotency({
            kind: 'time_nudge',
            timeMode: 'exact',
            roomKey: 'wechat:room-beta@chatroom',
            idempotencyKey: 'shared-creation-key',
            basis: 'room beta memo',
            targetAt: '2026-12-21T12:00:00+08:00',
          }),
        (err: unknown) =>
          err instanceof MemoIdempotencyConflictError &&
          !err.message.includes('secret-room-alpha'),
      );

      harness.hub.registerSessionPrincipal({
        sessionId: 'sess-owner',
        role: 'owner_session',
        tier: 3,
        trustLevel: 'owner',
        boundRoomKey: 'wechat:wxid_owner',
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
      const p1 = (await add.execute(
        {
          kind: 'time_nudge',
          title: '每日拉伸',
          basis: '每天 18:00 拉伸',
          idempotencyKey: 'stretch-plan-req-1',
          recurrence: { kind: 'daily', timeMode: 'exact', targetLocal: '18:00' },
        },
        makeExec('sess-owner'),
      )) as { ok: true; plan: MemoPlanRecord; deduplicated: boolean };
      const p2 = (await add.execute(
        {
          kind: 'time_nudge',
          title: '每日拉伸',
          basis: '每天 18:00 拉伸',
          idempotencyKey: 'stretch-plan-req-1',
          recurrence: { kind: 'daily', timeMode: 'exact', targetLocal: '18:00' },
        },
        makeExec('sess-owner'),
      )) as { ok: true; plan: MemoPlanRecord; deduplicated: boolean };

      assert.equal(p1.deduplicated, false);
      assert.equal(p2.deduplicated, true);
      assert.equal(p2.plan.id, p1.plan.id);
      assert.equal(engine.listPlans({ roomKey: 'wechat:wxid_owner' }).length, 1);
    } finally {
      harness.close();
    }
  });

  it('P0-05: settles direct sent from triggerMemoNudge immediately and reconciles uncertain -> sent once without double advancing', async () => {
    const harness = createHarness();
    try {
      let now = new Date('2026-12-21T10:00:00+08:00');
      harness.setNudgeHandler(async () => ({
        status: 'sent',
        jobId: 501,
        sessionId: 'sess-grp',
        sentAt: now.toISOString(),
      }));
      const engine = new MemoEngine({
        hub: harness.hub,
        now: () => now,
        logger: createSilentLogger(),
      });

      const directPlan = engine.createPlan({
        roomKey: 'wechat:family@chatroom',
        targetChatId: 'family@chatroom',
        intent: 'ambient',
        title: '午安',
        basis: '每天 11 点问候',
        scheduleKind: 'daily',
        timeMode: 'exact',
        timezone: 'Asia/Shanghai',
        rule: { targetLocal: '11:00' },
      });

      now = new Date('2026-12-21T11:00:00+08:00');
      const res = await engine.tick();
      assert.equal(res.results[0].action, 'fired');
      assert.equal(engine.store.getMemo(directPlan.occurrence!.id)?.status, 'fired');
      assert.equal(engine.store.getMemo(directPlan.occurrence!.id)?.deliveryStatus, 'sent');
      assert.equal(engine.store.listProactiveBudget('wechat:family@chatroom').length, 1);
      assert.equal(engine.store.getActiveOccurrenceForPlan(directPlan.plan.id)?.occurrenceSeq, 2);

      harness.setNudgeHandler(async () => ({
        status: 'queued',
        jobId: 502,
        sessionId: 'sess-grp',
      }));
      const uncPlan = engine.createPlan({
        roomKey: 'wechat:uncertain@chatroom',
        targetChatId: 'uncertain@chatroom',
        intent: 'ambient',
        title: '不确定恢复',
        basis: '每天 12 点提醒',
        scheduleKind: 'daily',
        timeMode: 'exact',
        timezone: 'Asia/Shanghai',
        rule: { targetLocal: '12:00' },
      });
      const uncOcc1 = uncPlan.occurrence!;
      now = new Date('2026-12-21T12:00:00+08:00');
      await engine.tick();
      await engine.handleDeliveryOutcome({
        memoId: uncOcc1.id,
        planId: uncPlan.plan.id,
        occurrenceSeq: 1,
        planRevision: 1,
        jobId: 502,
        outcome: 'uncertain',
        detail: 'gui_click_unknown',
        occurredAt: now.toISOString(),
      });
      assert.equal(engine.store.getMemo(uncOcc1.id)?.status, 'fired');
      assert.equal(engine.store.getMemo(uncOcc1.id)?.deliveryStatus, 'uncertain');
      assert.equal(engine.store.listProactiveBudget('wechat:uncertain@chatroom').length, 0);
      const uncOcc2 = engine.store.getActiveOccurrenceForPlan(uncPlan.plan.id)!;
      assert.equal(uncOcc2.occurrenceSeq, 2);

      await engine.handleDeliveryOutcome({
        memoId: uncOcc1.id,
        planId: uncPlan.plan.id,
        occurrenceSeq: 1,
        planRevision: 1,
        jobId: 502,
        outcome: 'sent',
        detail: 'confirmed_by_poll',
        occurredAt: now.toISOString(),
      });
      assert.equal(engine.store.getMemo(uncOcc1.id)?.deliveryStatus, 'sent');
      assert.equal(engine.store.listProactiveBudget('wechat:uncertain@chatroom').length, 1);
      assert.equal(engine.store.getActiveOccurrenceForPlan(uncPlan.plan.id)?.id, uncOcc2.id);

      await engine.handleDeliveryOutcome({
        memoId: uncOcc1.id,
        planId: uncPlan.plan.id,
        occurrenceSeq: 1,
        planRevision: 1,
        jobId: 502,
        outcome: 'sent',
        occurredAt: now.toISOString(),
      });
      assert.equal(engine.store.listProactiveBudget('wechat:uncertain@chatroom').length, 1);
    } finally {
      harness.close();
    }
  });

  it('P1-07 & P1-08: cancels tomorrow occurrence atomically without regenerating tomorrow, and recovers yesterday overdue without skipping today', async () => {
    const harness = createHarness();
    try {
      let now = new Date('2026-12-21T20:00:00+08:00');
      const engine = new MemoEngine({
        hub: harness.hub,
        now: () => now,
        logger: createSilentLogger(),
      });

      const baduanjin = engine.createPlan({
        roomKey: 'wechat:family@chatroom',
        targetChatId: 'family@chatroom',
        title: '八段锦',
        basis: '每天 17:30 练八段锦',
        scheduleKind: 'daily',
        timeMode: 'exact',
        timezone: 'Asia/Shanghai',
        rule: { targetLocal: '17:30' },
      });
      const tomorrowOcc = baduanjin.occurrence!;
      assert.equal(tomorrowOcc.targetAt, '2026-12-22T09:30:00.000Z');

      const cancelled = engine.cancelMemo(tomorrowOcc.id, 'skip_tomorrow', {
        scope: 'occurrence',
        allowCrossRoom: true,
      });
      assert.equal(cancelled?.status, 'torn');
      const dayAfter = engine.store.getActiveOccurrenceForPlan(baduanjin.plan.id);
      assert.ok(dayAfter);
      assert.equal(dayAfter.targetAt, '2026-12-23T09:30:00.000Z');

      now = new Date('2026-12-20T10:00:00+08:00');
      const overduePlan = engine.createPlan({
        roomKey: 'wechat:wxid_owner',
        targetChatId: 'wxid_owner',
        title: '晚间拉伸',
        basis: '每天 17:30 拉伸',
        scheduleKind: 'daily',
        timeMode: 'exact',
        timezone: 'Asia/Shanghai',
        rule: { targetLocal: '17:30' },
      });
      assert.equal(overduePlan.occurrence?.targetAt, '2026-12-20T09:30:00.000Z');

      now = new Date('2026-12-21T08:00:00+08:00');
      const res = await engine.tick();
      assert.equal(res.results.find((r) => r.memoId === overduePlan.occurrence!.id)?.action, 'expired');
      const todayOcc = engine.store.getActiveOccurrenceForPlan(overduePlan.plan.id);
      assert.ok(todayOcc);
      assert.equal(todayOcc.targetAt, '2026-12-21T09:30:00.000Z');
    } finally {
      harness.close();
    }
  });

  it('P1-09: stages drafts into awaiting_confirmation excluded from due polling and 10m watchdog until expiry', async () => {
    const harness = createHarness();
    let jobSeq = 300;
    harness.setNudgeHandler(async () => ({
      status: 'queued',
      jobId: ++jobSeq,
    }));

    try {
      let now = new Date('2026-12-21T10:00:00+08:00');
      const engine = new MemoEngine({
        hub: harness.hub,
        now: () => now,
        config: { staleQueuedTimeoutMs: 600_000 },
        logger: createSilentLogger(),
      });

      const memo = engine.createMemo({
        kind: 'time_nudge',
        timeMode: 'exact',
        roomKey: 'wechat:draft@chatroom',
        targetChatId: 'draft@chatroom',
        basis: '草稿确认提醒',
        targetAt: '2026-12-21T10:05:00+08:00',
        expiresAt: '2026-12-21T12:00:00+08:00',
      });

      now = new Date('2026-12-21T10:05:00+08:00');
      await engine.tick();
      await engine.handleDeliveryOutcome({
        memoId: memo.id,
        jobId: 301,
        outcome: 'queued',
        reasonCode: 'staged_draft',
        occurredAt: now.toISOString(),
      });

      const staged = engine.store.getMemo(memo.id)!;
      assert.equal(staged.deliveryStatus, 'awaiting_confirmation');
      assert.equal(engine.store.listDueMemos(now).length, 0);
      assert.equal(engine.store.getEarliestWakeupAt(), '2026-12-21T04:00:00.000Z');
      assert.equal(engine.checkDeliveryEligibility(memo.id).eligible, true);

      now = new Date('2026-12-21T10:25:00+08:00');
      assert.equal((await engine.tick()).polled, 0);
      assert.equal(harness.nudges.length, 1);

      now = new Date('2026-12-21T12:00:00+08:00');
      const expired = await engine.tick();
      assert.equal(expired.results[0].action, 'expired');
    } finally {
      harness.close();
    }
  });

  it('P1-10 & P1-11: reserves ambient budget for in-flight queued/draft memos and emits owner alerts asynchronously outside inRoom', async () => {
    let resolveAlert!: () => void;
    let alertStarted = false;
    const alertGate = new Promise<boolean>((resolve) => {
      resolveAlert = () => resolve(true);
    });
    const harness = createHarness({
      ownerAlertHandler: async () => {
        alertStarted = true;
        return alertGate;
      },
    });
    let jobSeq = 400;
    harness.setNudgeHandler(async () => ({
      status: 'queued',
      jobId: ++jobSeq,
    }));

    try {
      let now = new Date('2026-12-21T10:00:00+08:00');
      const engine = new MemoEngine({
        hub: harness.hub,
        now: () => now,
        logger: createSilentLogger(),
      });

      const amb1 = engine.createMemo({
        kind: 'time_nudge',
        intent: 'ambient',
        timeMode: 'exact',
        roomKey: 'wechat:amb@chatroom',
        targetChatId: 'amb@chatroom',
        basis: 'Ambient 1',
        targetAt: '2026-12-21T10:05:00+08:00',
      });
      const amb2 = engine.createMemo({
        kind: 'time_nudge',
        intent: 'ambient',
        timeMode: 'exact',
        roomKey: 'wechat:amb@chatroom',
        targetChatId: 'amb@chatroom',
        basis: 'Ambient 2',
        targetAt: '2026-12-21T10:05:00+08:00',
      });

      now = new Date('2026-12-21T10:05:00+08:00');
      const tickRes = await engine.tick();
      const r1 = tickRes.results.find((r) => r.memoId === amb1.id);
      const r2 = tickRes.results.find((r) => r.memoId === amb2.id);
      assert.equal(r1?.action, 'queued');
      assert.equal(r2?.action, 'deferred');
      assert.equal(r2?.reason, 'proactive_budget_exhausted');
      assert.equal(harness.nudges.length, 1);
      assert.equal(engine.store.hasProactiveBudget('wechat:amb@chatroom', { now }), false);

      const handleDone = engine.handleDeliveryOutcome({
        memoId: amb1.id,
        jobId: 401,
        outcome: 'uncertain',
        detail: 'gui_blocked',
        occurredAt: now.toISOString(),
      });
      await handleDone;
      assert.equal(alertStarted, true);
      resolveAlert();
      await alertGate;
    } finally {
      harness.close();
    }
  });

  it('P1-12, P1-14 & P1-16: aligns grace deadline, preserves explicit expiresAt across quiet_hours, blocks premature checkNow, verifies room auth before scheduleKind, and fences stale runs on stop', async () => {
    const harness = createHarness();
    try {
      let now = new Date('2026-12-21T07:00:00+08:00');
      const engine = new MemoEngine({
        hub: harness.hub,
        now: () => now,
        rng: () => 0,
        logger: createSilentLogger(),
      });

      const hardDeadline = engine.createMemo({
        kind: 'time_nudge',
        timeMode: 'exact',
        roomKey: 'wechat:family@chatroom',
        targetChatId: 'family@chatroom',
        basis: '早班机提醒',
        targetAt: '2026-12-21T07:30:00+08:00',
        expiresAt: '2026-12-21T07:40:00+08:00',
      });
      now = new Date('2026-12-21T07:30:00+08:00');
      const qRes = await engine.tick();
      assert.equal(qRes.results[0].reason, 'quiet_hours');
      assert.equal(engine.store.getMemo(hardDeadline.id)?.expiresAt, '2026-12-20T23:40:00.000Z');

      const future2027 = engine.createMemo({
        kind: 'time_nudge',
        timeMode: 'exact',
        roomKey: 'wechat:wxid_owner',
        targetChatId: 'wxid_owner',
        basis: '2027年新年提醒',
        targetAt: '2027-01-01T10:00:00+08:00',
      });
      const safeInspect = await engine.checkNow(future2027.id);
      assert.equal(safeInspect.action, 'deferred');
      assert.equal(safeInspect.reason, 'before_next_check');
      assert.equal(harness.nudges.length, 0);

      const forced = await engine.checkNow(future2027.id, { forceSend: true });
      assert.equal(forced.action, 'fired');
      assert.equal(harness.nudges.length, 1);

      now = new Date('2026-12-21T10:00:00+08:00');
      const graceMemo = engine.store.createMemo(
        {
          kind: 'time_nudge',
          intent: 'explicit',
          timeMode: 'window',
          roomKey: 'wechat:wxid_owner',
          targetChatId: 'wxid_owner',
          basis: '首次宽限投递',
          windowStart: '2026-12-21T09:40:00+08:00',
          windowEnd: '2026-12-21T10:00:00+08:00',
          randomFireAt: '2026-12-21T09:55:00+08:00',
          expiresAt: '2026-12-21T10:00:00+08:00',
          nextCheckAt: '2026-12-21T09:55:00+08:00',
          metadata: { graceMinutes: 15 },
        },
        { now },
      );
      now = new Date('2026-12-21T10:05:00+08:00');
      const graceTick = await engine.tick();
      assert.equal(graceTick.results.find((r) => r.memoId === graceMemo.id)?.action, 'fired');
      const graceNudge = harness.nudges.find((n) => n.memoId === graceMemo.id);
      assert.equal(graceNudge?.expiresAt, '2026-12-21T02:15:00.000Z');

      const dailyRoomA = engine.createPlan({
        roomKey: 'wechat:room-a@chatroom',
        targetChatId: 'room-a@chatroom',
        basis: 'A群每日提醒',
        scheduleKind: 'daily',
        timeMode: 'exact',
        rule: { targetLocal: '12:00' },
      });
      const probe = engine.updatePlanSchedule(dailyRoomA.plan.id, {
        action: 'set_interval',
        everyMinutes: 30,
        roomKey: 'wechat:room-b@chatroom',
        allowCrossRoom: false,
      });
      assert.equal(probe, null);

      let releaseSlow!: () => void;
      harness.setNudgeHandler(
        () =>
          new Promise<WechatMemoNudgeResult>((resolve) => {
            releaseSlow = () => resolve({ status: 'sent' });
          }),
      );
      const fencedMemo = engine.createMemo({
        kind: 'time_nudge',
        timeMode: 'exact',
        roomKey: 'wechat:fence@chatroom',
        targetChatId: 'fence@chatroom',
        basis: 'Stop generation fence',
        targetAt: '2026-12-21T10:05:00+08:00',
      });
      const inflightTick = engine.tick();
      await new Promise((r) => setTimeout(r, 10));
      engine.stop();
      releaseSlow();
      await inflightTick;
      assert.equal(engine.store.getMemo(fencedMemo.id)?.status, 'active');
    } finally {
      harness.close();
    }
  });

  it('P1-17: counts unanswered_streak once per confirmed send with 2s tolerance despite deferrals', async () => {
    const harness = createHarness();
    try {
      let now = new Date('2026-12-21T10:00:00+08:00');
      const engine = new MemoEngine({
        hub: harness.hub,
        now: () => now,
        logger: createSilentLogger(),
      });

      const water = engine.createPlan({
        roomKey: 'wechat:busy@chatroom',
        targetChatId: 'busy@chatroom',
        title: '喝水',
        basis: '每小时喝水',
        scheduleKind: 'interval',
        timezone: 'Asia/Shanghai',
        rule: { everyMinutes: 60, activeStartLocal: '09:00', activeEndLocal: '21:30' },
      });

      let failNudge = true;
      harness.setNudgeHandler(async () =>
        failNudge ? { status: 'failed', detail: 'transient_err' } : { status: 'sent' },
      );

      now = new Date('2026-12-21T11:00:00+08:00');
      failNudge = false;
      await engine.tick();
      assert.equal(engine.getPlan(water.plan.id)?.unansweredStreak, 0);

      harness.setAtmosphere({
        quiet: true,
        secondsSinceLastMessage: 600,
        lastHumanMessageAt: '2026-12-21T10:00:00+08:00',
      });
      failNudge = true;
      now = new Date('2026-12-21T12:00:00+08:00');
      assert.equal((await engine.tick()).results[0].reason, 'wechat_delivery_failed');
      now = new Date('2026-12-21T12:02:00+08:00');
      assert.equal((await engine.tick()).results[0].reason, 'wechat_delivery_failed');
      now = new Date('2026-12-21T12:04:00+08:00');
      assert.equal((await engine.tick()).results[0].reason, 'wechat_delivery_failed');
      assert.equal(engine.getPlan(water.plan.id)?.unansweredStreak, 0);

      failNudge = false;
      now = new Date('2026-12-21T12:06:00+08:00');
      assert.equal((await engine.tick()).results[0].action, 'fired');
      assert.equal(engine.getPlan(water.plan.id)?.unansweredStreak, 1);

      harness.setAtmosphere({
        quiet: true,
        secondsSinceLastMessage: 600,
        lastHumanMessageAt: '2026-12-21T12:05:59+08:00',
      });
      now = new Date('2026-12-21T13:06:00+08:00');
      assert.equal((await engine.tick()).results[0].action, 'fired');
      assert.equal(engine.getPlan(water.plan.id)?.unansweredStreak, 0);
    } finally {
      harness.close();
    }
  });

  it('P1-18 & P2-23: parses date-only in defaultTz, handles DST spring-forward, re-checks override expiry, enforces fact expiry and skipIfDone=false, O(1) random window, and rejects bad maxOccurrences', () => {
    assert.equal(
      parseTimestampToUtcIso('2027-01-02', 'Asia/Shanghai'),
      '2027-01-01T16:00:00.000Z',
    );
    assert.equal(
      parseTimestampToUtcIso('2027-01-02T08:30:00+08:00', 'UTC'),
      '2027-01-02T00:30:00.000Z',
    );

    const nySpring = localDateTimeToUtcMs(
      { year: 2027, month: 3, day: 14, hour: 2, minute: 30, second: 0 },
      'America/New_York',
    );
    assert.equal(new Date(nySpring).toISOString(), '2027-03-14T07:00:00.000Z');

    const anchor = new Date('2026-12-21T14:00:00+08:00');
    const occ = computeNextOccurrence(
      {
        scheduleKind: 'interval',
        timeMode: 'exact',
        timezone: 'Asia/Shanghai',
        rule: { everyMinutes: 60, activeStartLocal: '09:00', activeEndLocal: '21:30' },
        override: { everyMinutes: 45, expiresAt: '2026-12-21T14:20:00+08:00' },
        unansweredStreak: 0,
        intent: 'explicit',
      },
      anchor,
      2,
      { anchorDate: anchor },
    );
    assert.equal(occ?.targetAt, '2026-12-21T07:00:00.000Z');
    assert.equal(occ?.effectiveEveryMinutes, 60);

    const t0 = Date.now();
    const widePick = pickRandomFireAt(
      '2026-01-01T00:00:00.000Z',
      '2036-01-01T00:00:00.000Z',
      () => 0.5,
      60_000,
    );
    assert.ok(Date.now() - t0 < 50);
    assert.equal(new Date(widePick).getUTCMinutes() % 2, 1);

    assert.throws(
      () => normalizePlanRule('daily', 'exact', { targetLocal: '09:00', maxOccurrences: 0 }),
      RangeError,
    );
    assert.throws(
      () => normalizePlanRule('daily', 'exact', { targetLocal: '09:00', maxOccurrences: 1.5 }),
      RangeError,
    );

    const harness = createHarness();
    try {
      const now = new Date('2026-12-21T08:00:00+08:00');
      const engine = new MemoEngine({
        hub: harness.hub,
        now: () => now,
        logger: createSilentLogger(),
      });

      const noSkipPlan = engine.createPlan({
        roomKey: 'wechat:wxid_owner',
        targetChatId: 'wxid_owner',
        title: '记录但不跳过',
        basis: '每天 18:00 依然提醒',
        scheduleKind: 'daily',
        timeMode: 'exact',
        timezone: 'Asia/Shanghai',
        rule: { targetLocal: '18:00', skipIfDone: false },
      });
      const occId = noSkipPlan.occurrence!.id;
      const done = engine.recordPlanDone(noSkipPlan.plan.id, {
        note: '先做了一遍',
        allowCrossRoom: true,
      });
      assert.equal(done?.fact.factKind, 'done');
      assert.equal(engine.store.getMemo(occId)?.status, 'active');

      engine.store.recordFact({
        planId: noSkipPlan.plan.id,
        roomKey: noSkipPlan.plan.roomKey,
        factDate: '2026-12-21',
        factKind: 'skip',
        expiresAt: '2026-12-21T07:59:00+08:00',
        now,
      });
      assert.equal(
        engine.store.hasFact(noSkipPlan.plan.id, '2026-12-21', ['skip'], now),
        null,
      );
      assert.ok(
        engine.store.hasFact(noSkipPlan.plan.id, '2026-12-21', ['done'], now),
      );
    } finally {
      harness.close();
    }
  });

  it('P2-24: preserves web health failure across empty backoff ticks until web search succeeds', async () => {
    const harness = createHarness();
    try {
      let now = new Date('2026-12-21T10:00:00.000Z');
      let shouldFail = true;
      const web: WebSearchClient = {
        async search() {
          if (shouldFail) {
            const err = new Error('upstream 503') as Error & { code?: string };
            err.code = 'E_WEB_503';
            throw err;
          }
          return { results: [] };
        },
      };

      const engine = new MemoEngine({
        hub: harness.hub,
        web,
        now: () => now,
        logger: createSilentLogger(),
      });

      const watch = engine.createMemo({
        kind: 'long_watch',
        roomKey: 'github:org/repo#223',
        basis: 'Watch official release',
        keywords: ['release'],
        officialDomains: ['example.org'],
      });

      await engine.checkNow(watch.id);
      const h1 = engine.asWatchSource().health!();
      assert.equal(h1.ok, false);
      assert.match(String(h1.lastError), /E_WEB_503/);

      now = new Date('2026-12-21T10:05:00.000Z');
      const emptyTick = await engine.tick();
      assert.equal(emptyTick.polled, 0);
      const h2 = engine.asWatchSource().health!();
      assert.equal(h2.ok, false);
      assert.match(String(h2.lastError), /E_WEB_503/);

      shouldFail = false;
      now = new Date('2026-12-21T10:35:00.000Z');
      await engine.tick();
      const h3 = engine.asWatchSource().health!();
      assert.equal(h3.ok, true);
      assert.equal(h3.lastError, undefined);
    } finally {
      harness.close();
    }
  });

  it('P0-01A & P0-01B: aborts mid-flight getAtmosphere race with zero writes/sends, fences SQLite writes by planRevision, and requires strict plan receipt identity', async () => {
    let releaseAtmos!: () => void;
    let atmosStarted!: () => void;
    const atmosReady = new Promise<void>((resolve) => {
      atmosStarted = resolve;
    });
    const harness = createHarness({
      atmosphereHandler: async (params) => {
        atmosStarted();
        await new Promise<void>((resolve) => {
          releaseAtmos = resolve;
        });
        return {
          chatId: params.chatId,
          healthy: true,
          paused: false,
          messageCount: 0,
          lastMessageAt: null,
          lastHumanMessageAt: null,
          secondsSinceLastMessage: 3600,
          ownSpokeSince: false,
          quiet: true,
          recentMessages: [],
        };
      },
      nudgeHandler: async () => ({
        status: 'queued',
        jobId: 701,
        sessionId: 'sess-race',
      }),
    });

    try {
      let now = new Date('2026-12-21T13:00:00+08:00');
      const engine = new MemoEngine({
        hub: harness.hub,
        now: () => now,
        logger: createSilentLogger(),
      });

      const planRes = engine.createPlan({
        roomKey: 'wechat:race@chatroom',
        targetChatId: 'race@chatroom',
        title: '喝水',
        basis: '每小时喝水',
        scheduleKind: 'interval',
        timezone: 'Asia/Shanghai',
        rule: { everyMinutes: 60, activeStartLocal: '09:00', activeEndLocal: '21:30' },
      });
      const occ = planRes.occurrence!;
      assert.equal(occ.planRevision, 1);

      now = new Date('2026-12-21T14:00:00+08:00');
      const tickPromise = engine.tick();
      await atmosReady;

      now = new Date('2026-12-21T14:02:00+08:00');
      const done = engine.recordPlanDone(planRes.plan.id, {
        note: '刚喝了',
        allowCrossRoom: true,
      });
      assert.ok(done?.occurrence);
      assert.equal(done.occurrence.id, occ.id);
      assert.equal(done.occurrence.planRevision, 2);
      const expectedTargetAt = done.occurrence.targetAt;

      releaseAtmos();
      const tickResult = await tickPromise;
      assert.equal(tickResult.results[0].reason, 'memo_mutated_mid_flight');
      assert.equal(harness.nudges.length, 0);

      const afterRace = engine.getMemo(occ.id)!;
      assert.equal(afterRace.status, 'active');
      assert.equal(afterRace.planRevision, 2);
      assert.equal(afterRace.attemptCount, 0);
      assert.equal(afterRace.deliveryStatus, null);
      assert.equal(afterRace.wechatJobId, null);
      assert.equal(afterRace.targetAt, expectedTargetAt);

      assert.equal(
        engine.store.incrementAttemptCount(occ.id, now, {
          onlyIfActive: true,
          expectedPlanId: planRes.plan.id,
          expectedOccurrenceSeq: occ.occurrenceSeq,
          expectedPlanRevision: 1,
        }),
        0,
      );
      assert.equal(
        engine.store.markMemoQueued(occ.id, {
          jobId: 999,
          nextCheckAt: new Date(now.getTime() + 600_000).toISOString(),
          expectedPlanId: planRes.plan.id,
          expectedOccurrenceSeq: occ.occurrenceSeq,
          expectedPlanRevision: 1,
          now,
        }),
        null,
      );
      assert.equal(
        engine.store.updateMemoSchedule(occ.id, {
          nextCheckAt: new Date(now.getTime() + 120_000).toISOString(),
          onlyIfActive: true,
          expectedPlanRevision: 1,
          now,
        }),
        null,
      );

      harness.setAtmosphereHandler(undefined);
      now = new Date('2026-12-21T15:02:00+08:00');
      const qRes = await engine.tick();
      assert.equal(qRes.results[0].action, 'queued');
      assert.equal(engine.getMemo(occ.id)?.wechatJobId, 701);

      await engine.handleDeliveryOutcome({
        memoId: occ.id,
        jobId: 701,
        outcome: 'sent',
        occurredAt: now.toISOString(),
      });
      assert.equal(engine.getMemo(occ.id)?.status, 'active');

      await engine.handleDeliveryOutcome({
        memoId: occ.id,
        planId: planRes.plan.id,
        occurrenceSeq: occ.occurrenceSeq,
        jobId: 701,
        outcome: 'sent',
        occurredAt: now.toISOString(),
      });
      assert.equal(engine.getMemo(occ.id)?.status, 'active');

      await engine.handleDeliveryOutcome({
        memoId: occ.id,
        planId: planRes.plan.id,
        occurrenceSeq: occ.occurrenceSeq,
        planRevision: 2,
        jobId: 701,
        deliveryKey: `plan:${planRes.plan.id}:occ:1:rev:1`,
        outcome: 'sent',
        occurredAt: now.toISOString(),
      });
      assert.equal(engine.getMemo(occ.id)?.status, 'active');

      await engine.handleDeliveryOutcome({
        memoId: occ.id,
        planId: planRes.plan.id,
        occurrenceSeq: occ.occurrenceSeq,
        planRevision: 2,
        outcome: 'sent',
        occurredAt: now.toISOString(),
      });
      assert.equal(engine.getMemo(occ.id)?.status, 'active');

      await engine.handleDeliveryOutcome({
        memoId: occ.id,
        planId: planRes.plan.id,
        occurrenceSeq: occ.occurrenceSeq,
        planRevision: 2,
        jobId: 701,
        deliveryKey: `plan:${planRes.plan.id}:occ:${occ.occurrenceSeq}:rev:2`,
        roomKey: 'wechat:race@chatroom',
        outcome: 'sent',
        occurredAt: now.toISOString(),
      });
      assert.equal(engine.getMemo(occ.id)?.status, 'fired');
    } finally {
      harness.close();
    }
  });

  it('P0-02A, P0-03B & P0-04B: strips reserved metadata keys on create/backfill, enforces strict planId in eligibility, exposes getMemo, and desensitizes alerts', async () => {
    const harness = createHarness();
    try {
      let now = new Date('2026-12-21T10:00:00+08:00');
      const engine = new MemoEngine({
        hub: harness.hub,
        now: () => now,
        logger: createSilentLogger(),
      });

      const external = engine.createMemoWithIdempotency({
        kind: 'time_nudge',
        timeMode: 'exact',
        roomKey: 'wechat:wxid_owner',
        targetChatId: 'wxid_owner',
        title: '私密体检报告',
        basis: '记得拿机密医院检查报告单',
        targetAt: '2026-12-21T10:05:00+08:00',
        expiresAt: '2026-12-21T10:06:00+08:00',
        metadata: {
          idempotencyKey: 'plan:victim_plan:occ:1',
          idempotency_key: 'memo-nudge:victim',
          harmless: 'keep-me',
        },
      });
      assert.equal(external.memo.metadata.idempotencyKey, undefined);
      assert.equal(external.memo.metadata.idempotency_key, undefined);
      assert.equal(external.memo.metadata.harmless, 'keep-me');
      assert.equal(engine.getMemo(external.memo.id)?.id, external.memo.id);
      assert.equal(engine.getMemo('memo_missing'), null);

      harness.db.db
        .prepare(
          `INSERT INTO memos (
             id, kind, room_key, source, title, basis, status,
             keywords_json, known_facts_json, official_domains_json,
             metadata_json, created_at, updated_at
           ) VALUES (?, 'time_nudge', 'wechat:wxid_owner', 'manual', '', 'legacy', 'active', '[]', '[]', '[]', ?, ?, ?)`,
        )
        .run(
          'memo_poisoned_meta',
          JSON.stringify({ idempotencyKey: 'plan:future_plan:occ:1' }),
          now.toISOString(),
          now.toISOString(),
        );
      harness.db.db
        .prepare(
          `INSERT INTO memo_idempotency (idempotency_key, room_key, memo_id, created_at)
           VALUES ('plan:future_plan:occ:1', 'wechat:wxid_owner', 'memo_poisoned_meta', ?)`,
        )
        .run(now.toISOString());

      new MemoStore(harness.db);
      const poisonedRow = harness.db.db
        .prepare("SELECT * FROM memo_idempotency WHERE idempotency_key = 'plan:future_plan:occ:1'")
        .get();
      assert.equal(poisonedRow, undefined);

      const oneShotWrongPlan = engine.checkDeliveryEligibility(external.memo.id, 'plan_wrong');
      assert.equal(oneShotWrongPlan.eligible, false);
      assert.equal(oneShotWrongPlan.reasonCode, 'plan_id_mismatch');
      assert.equal(engine.checkDeliveryEligibility(external.memo.id, null).eligible, true);

      const dailyPlan = engine.createPlan({
        roomKey: 'wechat:wxid_owner',
        targetChatId: 'wxid_owner',
        basis: '每日打卡',
        scheduleKind: 'daily',
        timeMode: 'exact',
        rule: { targetLocal: '12:00' },
      });
      const planOcc = dailyPlan.occurrence!;
      assert.equal(engine.checkDeliveryEligibility(planOcc.id, 'plan_other').reasonCode, 'plan_id_mismatch');
      assert.equal(engine.checkDeliveryEligibility(planOcc.id, null).reasonCode, 'plan_id_mismatch');
      assert.equal(engine.checkDeliveryEligibility(planOcc.id, dailyPlan.plan.id, 1).eligible, true);

      now = new Date('2026-12-21T10:30:00+08:00');
      await engine.tick();
      const alert = harness.alerts.find((a) => a.memoId === external.memo.id);
      assert.ok(alert);
      assert.equal(alert.title.includes('私密体检报告'), false);
      assert.equal(alert.title.includes('机密医院'), false);
      assert.equal(alert.message.includes('私密体检报告'), false);
      assert.equal(alert.message.includes('机密医院'), false);
      assert.equal(alert.title.includes(external.memo.id.slice(0, 12)), true);
    } finally {
      harness.close();
    }
  });

  it('P0-05B, P0-05C & R-06: throws retryable on disposed outcome, reconciles queued job status before expiry, and avoids 20Hz loop on expired queued memos', async () => {
    const harness = createHarness();
    let jobSeq = 800;
    harness.setNudgeHandler(async () => ({
      status: 'queued',
      jobId: ++jobSeq,
      sessionId: 'sess-q',
    }));

    try {
      let now = new Date('2026-12-21T10:00:00+08:00');
      const engine = new MemoEngine({
        hub: harness.hub,
        now: () => now,
        config: { staleQueuedTimeoutMs: 600_000 },
        logger: createSilentLogger(),
      });

      const planSent = engine.createPlan({
        roomKey: 'wechat:reconcile@chatroom',
        targetChatId: 'reconcile@chatroom',
        title: '对账测试',
        basis: '每小时提醒',
        scheduleKind: 'daily',
        timeMode: 'exact',
        timezone: 'Asia/Shanghai',
        rule: { targetLocal: '10:05', graceMinutes: 2 },
      });
      const occSent = planSent.occurrence!;
      now = new Date('2026-12-21T10:05:00+08:00');
      await engine.tick();
      assert.equal(engine.getMemo(occSent.id)?.deliveryStatus, 'queued');

      harness.setJobStatusHandler(async () => ({
        found: true,
        status: 'sent',
        jobId: 801,
        memoId: occSent.id,
        planId: planSent.plan.id,
        occurrenceSeq: occSent.occurrenceSeq,
        planRevision: occSent.planRevision,
        deliveryKey: `plan:${planSent.plan.id}:occ:${occSent.occurrenceSeq}:rev:${occSent.planRevision}`,
        roomKey: occSent.roomKey,
        sentAt: '2026-12-21T10:06:00+08:00',
      }));
      now = new Date('2026-12-21T10:16:00+08:00');
      const reconciled = await engine.tick();
      assert.equal(reconciled.results.find((r) => r.memoId === occSent.id)?.action, 'fired');
      assert.equal(engine.getMemo(occSent.id)?.status, 'fired');
      assert.equal(engine.getMemo(occSent.id)?.deliveryStatus, 'sent');
      assert.equal(harness.jobStatusQueries.length, 1);
      assert.equal(engine.store.getActiveOccurrenceForPlan(planSent.plan.id)?.occurrenceSeq, 2);

      const spinMemo = engine.createMemo({
        kind: 'time_nudge',
        timeMode: 'exact',
        roomKey: 'wechat:spin@chatroom',
        targetChatId: 'spin@chatroom',
        basis: '已过期但仍排队',
        targetAt: '2026-12-21T10:20:00+08:00',
        expiresAt: '2026-12-21T10:22:00+08:00',
      });
      now = new Date('2026-12-21T10:20:00+08:00');
      await engine.tick();
      assert.equal(engine.getMemo(spinMemo.id)?.deliveryStatus, 'queued');

      harness.setJobStatusHandler(async () => ({
        found: true,
        status: 'queued',
        jobId: 802,
      }));
      now = new Date('2026-12-21T10:22:00+08:00');
      const spinTick = await engine.tick();
      assert.equal(spinTick.results.find((r) => r.memoId === spinMemo.id)?.action, 'deferred');
      assert.equal(
        spinTick.results.find((r) => r.memoId === spinMemo.id)?.reason,
        'reconciliation_pending',
      );
      assert.equal(engine.store.listDueMemos(now).some((m) => m.id === spinMemo.id), false);
      const afterReconcile = engine.getMemo(spinMemo.id)!;
      assert.equal(afterReconcile.nextCheckAt, new Date(now.getTime() + 60_000).toISOString());
      const earliest = engine.store.getEarliestWakeupAt()!;
      assert.ok(Date.parse(earliest) >= now.getTime() + 60_000);

      let ingestStarted!: () => void;
      let releaseIngest!: () => void;
      const ingestGate = new Promise<void>((resolve) => {
        ingestStarted = resolve;
      });
      const baseIngest = harness.hub.ingest.bind(harness.hub);
      (harness.hub as unknown as { ingest: HubService['ingest'] }).ingest = async (ev) => {
        if (ev.payload?.memoId === spinMemo.id) {
          ingestStarted();
          await new Promise<void>((resolve) => {
            releaseIngest = resolve;
          });
        }
        return baseIngest(ev);
      };

      const outcomePromise = engine.handleDeliveryOutcome({
        memoId: spinMemo.id,
        jobId: 802,
        outcome: 'sent',
        occurredAt: now.toISOString(),
      });
      await ingestGate;
      engine.stop();
      releaseIngest();

      await assert.rejects(outcomePromise, /memo_engine_disposed_retryable/);
      assert.equal(engine.getMemo(spinMemo.id)?.status, 'active');

      await assert.rejects(
        engine.handleDeliveryOutcome({
          memoId: spinMemo.id,
          jobId: 802,
          outcome: 'sent',
          occurredAt: now.toISOString(),
        }),
        /memo_engine_disposed_retryable/,
      );
    } finally {
      harness.close();
    }
  });

  it('R-02A: treats quiet_hours, eligibility_check_failed, and memo_engine_unavailable as transient deferrals instead of torn', async () => {
    const harness = createHarness();
    let jobSeq = 900;
    harness.setNudgeHandler(async () => ({
      status: 'queued',
      jobId: ++jobSeq,
    }));

    try {
      let now = new Date('2026-12-21T22:55:00+08:00');
      const engine = new MemoEngine({
        hub: harness.hub,
        now: () => now,
        rng: () => 0,
        logger: createSilentLogger(),
      });

      const memo = engine.createMemo({
        kind: 'time_nudge',
        timeMode: 'exact',
        roomKey: 'wechat:night@chatroom',
        targetChatId: 'night@chatroom',
        basis: '跨静默期提醒',
        targetAt: '2026-12-21T22:59:00+08:00',
        expiresAt: '2026-12-22T12:00:00+08:00',
      });

      now = new Date('2026-12-21T22:59:00+08:00');
      await engine.tick();
      assert.equal(engine.getMemo(memo.id)?.wechatJobId, 901);

      now = new Date('2026-12-21T23:01:00+08:00');
      await engine.handleDeliveryOutcome({
        memoId: memo.id,
        jobId: 901,
        outcome: 'skipped',
        reasonCode: 'quiet_hours',
        occurredAt: now.toISOString(),
      });
      const afterQuiet = engine.getMemo(memo.id)!;
      assert.equal(afterQuiet.status, 'active');
      assert.equal(afterQuiet.wechatJobId, null);
      assert.equal(afterQuiet.nextCheckAt, '2026-12-22T00:31:00.000Z');

      now = new Date('2026-12-22T08:31:00+08:00');
      await engine.tick();
      assert.equal(engine.getMemo(memo.id)?.wechatJobId, 902);

      await engine.handleDeliveryOutcome({
        memoId: memo.id,
        jobId: 902,
        outcome: 'skipped',
        reasonCode: 'eligibility_check_failed',
        occurredAt: now.toISOString(),
      });
      const afterEligFail = engine.getMemo(memo.id)!;
      assert.equal(afterEligFail.status, 'active');
      assert.equal(afterEligFail.nextCheckAt, new Date(now.getTime() + 120_000).toISOString());

      now = new Date(now.getTime() + 120_000);
      await engine.tick();
      assert.equal(engine.getMemo(memo.id)?.wechatJobId, 903);

      await engine.handleDeliveryOutcome({
        memoId: memo.id,
        jobId: 903,
        outcome: 'skipped',
        reasonCode: 'memo_engine_unavailable',
        occurredAt: now.toISOString(),
      });
      const afterUnavail = engine.getMemo(memo.id)!;
      assert.equal(afterUnavail.status, 'active');
      assert.equal(afterUnavail.nextCheckAt, new Date(now.getTime() + 120_000).toISOString());
    } finally {
      harness.close();
    }
  });

  it('R-05: holds ambient budget on uncertain, retains pendingCandidate until confirmed sent, and dedupes budget by room+channel+memo', async () => {
    const harness = createHarness();
    let jobSeq = 950;
    harness.setNudgeHandler(async () => ({
      status: 'queued',
      jobId: ++jobSeq,
    }));

    try {
      let now = new Date('2026-12-21T10:00:00+08:00');
      const web: WebSearchClient = {
        async search() {
          return {
            results: [
              {
                title: 'Official Launch',
                url: 'https://official.example.org/launch',
                snippet: 'Official launch today',
                publishedAt: '2026-12-21T02:05:00.000Z',
              },
            ],
          };
        },
      };
      const engine = new MemoEngine({
        hub: harness.hub,
        web,
        now: () => now,
        rng: () => 0,
        logger: createSilentLogger(),
      });

      const news1 = engine.createMemo({
        kind: 'news_followup',
        intent: 'ambient',
        roomKey: 'wechat:news@chatroom',
        targetChatId: 'news@chatroom',
        title: '新闻1',
        basis: '追踪新闻1',
        keywords: ['Launch'],
        officialDomains: ['official.example.org'],
        nextCheckAt: '2026-12-21T10:00:00+08:00',
      });
      const news2 = engine.createMemo({
        kind: 'time_nudge',
        intent: 'ambient',
        timeMode: 'exact',
        roomKey: 'wechat:news@chatroom',
        targetChatId: 'news@chatroom',
        basis: '新闻2',
        targetAt: '2026-12-21T10:05:00+08:00',
      });

      await engine.checkNow(news1.id);
      assert.equal(engine.getMemo(news1.id)?.wechatJobId, 951);

      await engine.handleDeliveryOutcome({
        memoId: news1.id,
        jobId: 951,
        outcome: 'uncertain',
        occurredAt: now.toISOString(),
      });
      const unc1 = engine.getMemo(news1.id)!;
      assert.equal(unc1.deliveryStatus, 'uncertain');
      assert.ok(unc1.metadata.pendingCandidate);
      assert.equal(engine.store.hasProactiveBudget('wechat:news@chatroom', { now }), false);

      now = new Date('2026-12-21T10:05:00+08:00');
      const res2 = await engine.tick();
      assert.equal(res2.results.find((r) => r.memoId === news2.id)?.reason, 'proactive_budget_exhausted');

      await engine.handleDeliveryOutcome({
        memoId: news1.id,
        jobId: 951,
        outcome: 'sent',
        occurredAt: now.toISOString(),
      });
      assert.equal(engine.getMemo(news1.id)?.deliveryStatus, 'sent');
      assert.equal(engine.getMemo(news1.id)?.metadata.pendingCandidate, null);
      assert.equal(engine.store.listSeenUrls(news1.id).length, 1);

      const ghMemo = engine.createMemo({
        kind: 'long_watch',
        intent: 'ambient',
        roomKey: 'github:org/repo#99',
        basis: '跨渠道预算去重',
        keywords: ['Launch'],
        officialDomains: ['official.example.org'],
        notifyWechatChatId: 'wxid_owner',
        nextCheckAt: '2026-12-21T10:05:00+08:00',
      });
      harness.hub.registerSink({
        id: 'wxarc.send',
        label: 'wxarc send',
        kind: 'idempotent',
        invoke: async () => ({ status: 'executed', detail: 'ok' }),
      });
      await engine.checkNow(ghMemo.id);
      assert.equal(engine.store.listProactiveBudget('wechat:wxid_owner').length, 1);
      assert.equal(engine.store.listProactiveBudget('github:org/repo#99').length, 1);
    } finally {
      harness.close();
    }
  });

  it('R-08 & R-09#3: separates maxOccurrences business count from pause/resume, and future-date skipPlan preserves today occurrence', async () => {
    const harness = createHarness();
    harness.setNudgeHandler(async () => ({ status: 'sent' }));

    try {
      let now = new Date('2026-12-21T08:00:00+08:00');
      const engine = new MemoEngine({
        hub: harness.hub,
        now: () => now,
        logger: createSilentLogger(),
      });

      const limited = engine.createPlan({
        roomKey: 'wechat:wxid_owner',
        targetChatId: 'wxid_owner',
        title: '只提醒两次',
        basis: '每天 09:00 吃药',
        scheduleKind: 'daily',
        timeMode: 'exact',
        timezone: 'Asia/Shanghai',
        rule: { targetLocal: '09:00', maxOccurrences: 2 },
      });

      engine.pausePlan(limited.plan.id, { allowCrossRoom: true });
      engine.resumePlan(limited.plan.id, { allowCrossRoom: true });
      engine.pausePlan(limited.plan.id, { allowCrossRoom: true });
      engine.resumePlan(limited.plan.id, { allowCrossRoom: true });

      const planAfterPauseResume = engine.getPlan(limited.plan.id)!;
      assert.equal(planAfterPauseResume.status, 'active');
      assert.equal(planAfterPauseResume.occurrenceSeq, 3);
      assert.equal(planAfterPauseResume.metadata.completedOccurrences, 0);
      assert.ok(engine.store.getActiveOccurrenceForPlan(limited.plan.id));

      now = new Date('2026-12-21T09:00:00+08:00');
      await engine.tick();
      assert.equal(engine.getPlan(limited.plan.id)?.status, 'active');
      assert.equal(engine.getPlan(limited.plan.id)?.metadata.completedOccurrences, 1);

      now = new Date('2026-12-22T09:00:00+08:00');
      await engine.tick();
      assert.equal(engine.getPlan(limited.plan.id)?.status, 'ended');
      assert.equal(engine.getPlan(limited.plan.id)?.metadata.completedOccurrences, 2);

      now = new Date('2026-12-21T08:00:00+08:00');
      const daily = engine.createPlan({
        roomKey: 'wechat:future-skip@chatroom',
        targetChatId: 'future-skip@chatroom',
        title: '跳未来',
        basis: '每天 10:00 运动',
        scheduleKind: 'daily',
        timeMode: 'exact',
        timezone: 'Asia/Shanghai',
        rule: { targetLocal: '10:00' },
      });
      const todayOcc = daily.occurrence!;
      assert.equal(todayOcc.metadata.occurrenceLocalDate, '2026-12-21');

      engine.skipPlan(daily.plan.id, { date: '2026-12-23', allowCrossRoom: true });
      const stillToday = engine.getMemo(todayOcc.id)!;
      assert.equal(stillToday.status, 'active');
      assert.equal(engine.checkDeliveryEligibility(todayOcc.id, daily.plan.id, todayOcc.planRevision).eligible, true);
      assert.ok(engine.store.hasFact(daily.plan.id, '2026-12-23', ['skip'], now));

      now = new Date('2026-12-21T10:00:00+08:00');
      await engine.tick();
      const dec22 = engine.store.getActiveOccurrenceForPlan(daily.plan.id)!;
      assert.equal(dec22.metadata.occurrenceLocalDate, '2026-12-22');

      now = new Date('2026-12-22T10:00:00+08:00');
      await engine.tick();
      const dec24 = engine.store.getActiveOccurrenceForPlan(daily.plan.id)!;
      assert.equal(dec24.metadata.occurrenceLocalDate, '2026-12-24');
    } finally {
      harness.close();
    }
  });

  it('R-10, R-11, P1-12, P1-16 & P1-17: canonicalizes wxarc:, honors skip with skipIfDone=false, floors lengthened override, trusts atmosphere.quiet, protects window nextCheckAt, fences cross-channel budget, and does not advance streak on uncertain', async () => {
    const harness = createHarness();
    let jobSeq = 980;
    harness.setNudgeHandler(async () => ({
      status: 'queued',
      jobId: ++jobSeq,
    }));

    try {
      let now = new Date('2026-12-21T10:00:00+08:00');
      const engine = new MemoEngine({
        hub: harness.hub,
        now: () => now,
        logger: createSilentLogger(),
      });

      assert.equal(canonicalizeWechatRoomKey('wxarc:family@chatroom'), 'wechat:family@chatroom');
      const wxarcMemo = engine.createMemo({
        kind: 'time_nudge',
        timeMode: 'exact',
        roomKey: 'wxarc:alias@chatroom',
        targetAt: '2026-12-21T10:05:00+08:00',
        basis: '别名规范化',
      });
      assert.equal(wxarcMemo.roomKey, 'wechat:alias@chatroom');
      now = new Date('2026-12-21T10:05:00+08:00');
      await engine.tick();
      await engine.handleDeliveryOutcome({
        memoId: wxarcMemo.id,
        jobId: 981,
        roomKey: 'wxarc:alias@chatroom',
        outcome: 'sent',
        occurredAt: now.toISOString(),
      });
      assert.equal(engine.getMemo(wxarcMemo.id)?.status, 'fired');

      const noSkipDone = engine.createPlan({
        roomKey: 'wechat:wxid_owner',
        targetChatId: 'wxid_owner',
        basis: 'skipIfDone false 仍响应 skip',
        scheduleKind: 'daily',
        timeMode: 'exact',
        timezone: 'Asia/Shanghai',
        rule: { targetLocal: '18:00', skipIfDone: false },
      });
      engine.store.recordFact({
        planId: noSkipDone.plan.id,
        roomKey: noSkipDone.plan.roomKey,
        factDate: '2026-12-21',
        factKind: 'skip',
        expiresAt: '2026-12-22T00:00:00+08:00',
        now,
      });
      assert.equal(
        engine.checkDeliveryEligibility(noSkipDone.occurrence!.id, noSkipDone.plan.id, 1).reasonCode,
        'fact_skip',
      );
      now = new Date('2026-12-21T18:00:00+08:00');
      const skipEval = await engine.tick();
      assert.equal(skipEval.results.find((r) => r.memoId === noSkipDone.occurrence!.id)?.reason, 'fact_skip');

      const anchor = new Date('2026-12-21T14:00:00+08:00');
      const floored = computeNextOccurrence(
        {
          scheduleKind: 'interval',
          timeMode: 'exact',
          timezone: 'Asia/Shanghai',
          rule: { everyMinutes: 60, activeStartLocal: '09:00', activeEndLocal: '21:30' },
          override: { everyMinutes: 120, expiresAt: '2026-12-21T15:30:00+08:00' },
          unansweredStreak: 0,
          intent: 'explicit',
        },
        anchor,
        2,
        { anchorDate: anchor },
      );
      assert.equal(floored?.targetAt, '2026-12-21T07:30:00.000Z');

      now = new Date('2026-12-21T10:10:00+08:00');
      harness.setAtmosphere({ quiet: true, secondsSinceLastMessage: 100 });
      const quietTrustMemo = engine.createMemo({
        kind: 'time_nudge',
        timeMode: 'exact',
        roomKey: 'wechat:quiet-trust@chatroom',
        targetChatId: 'quiet-trust@chatroom',
        basis: '信任 atmosphere.quiet',
        targetAt: '2026-12-21T10:10:00+08:00',
      });
      const qtRes = await engine.tick();
      assert.equal(qtRes.results.find((r) => r.memoId === quietTrustMemo.id)?.action, 'queued');

      const winMemo = engine.createMemo({
        kind: 'time_nudge',
        timeMode: 'window',
        roomKey: 'wechat:wxid_owner',
        basis: '窗口不被提前 nextCheckAt 覆盖',
        windowStart: '2026-12-21T12:00:00+08:00',
        windowEnd: '2026-12-21T13:00:00+08:00',
        nextCheckAt: '2026-12-21T10:15:00+08:00',
      });
      assert.ok(Date.parse(winMemo.nextCheckAt!) >= Date.parse(winMemo.randomFireAt!));
      assert.ok(Date.parse(winMemo.nextCheckAt!) >= Date.parse('2026-12-21T12:00:00+08:00'));

      const intervalUnc = engine.createPlan({
        roomKey: 'wechat:unc-streak@chatroom',
        targetChatId: 'unc-streak@chatroom',
        basis: 'uncertain 不推进 unansweredStreak',
        scheduleKind: 'interval',
        timezone: 'Asia/Shanghai',
        rule: { everyMinutes: 60, activeStartLocal: '09:00', activeEndLocal: '21:30' },
      });
      now = new Date('2026-12-21T11:10:00+08:00');
      await engine.tick();
      const occUnc1 = intervalUnc.occurrence!;
      await engine.handleDeliveryOutcome({
        memoId: occUnc1.id,
        planId: intervalUnc.plan.id,
        occurrenceSeq: occUnc1.occurrenceSeq,
        planRevision: occUnc1.planRevision,
        jobId: engine.getMemo(occUnc1.id)!.wechatJobId!,
        outcome: 'sent',
        occurredAt: now.toISOString(),
      });
      const occUnc2 = engine.store.getActiveOccurrenceForPlan(intervalUnc.plan.id)!;
      now = new Date('2026-12-21T12:10:00+08:00');
      harness.setAtmosphere({
        quiet: true,
        secondsSinceLastMessage: 600,
        lastHumanMessageAt: '2026-12-21T10:00:00+08:00',
      });
      await engine.tick();
      await engine.handleDeliveryOutcome({
        memoId: occUnc2.id,
        planId: intervalUnc.plan.id,
        occurrenceSeq: occUnc2.occurrenceSeq,
        planRevision: occUnc2.planRevision,
        jobId: engine.getMemo(occUnc2.id)!.wechatJobId!,
        outcome: 'uncertain',
        occurredAt: now.toISOString(),
      });
      const planAfterUnc = engine.getPlan(intervalUnc.plan.id)!;
      assert.equal(planAfterUnc.unansweredStreak, 0);
      assert.equal(planAfterUnc.metadata.lastTriggeredSeq, 1);

      let receiptStarted!: () => void;
      let releaseReceipt!: () => void;
      const receiptGate = new Promise<void>((resolve) => {
        receiptStarted = resolve;
      });
      harness.hub.registerOwnerWechatHooks({
        memo: async () => null,
        receipt: async () => {
          receiptStarted();
          await new Promise<void>((resolve) => {
            releaseReceipt = resolve;
          });
          return true;
        },
      });
      harness.hub.registerSink({
        id: 'wxarc.send',
        label: 'wxarc send',
        kind: 'idempotent',
        invoke: async () => ({ status: 'executed', detail: 'ok' }),
      });
      const webEngine = new MemoEngine({
        hub: harness.hub,
        web: {
          async search() {
            return {
              results: [
                {
                  title: 'Stop Budget Fence',
                  url: 'https://official.example.org/fence',
                  snippet: 'Official update',
                  publishedAt: '2026-12-21T04:15:00.000Z',
                },
              ],
            };
          },
        },
        now: () => now,
        logger: createSilentLogger(),
      });
      const fencedWatch = webEngine.createMemo({
        kind: 'long_watch',
        intent: 'ambient',
        roomKey: 'github:org/repo#fence',
        basis: 'stop 后不写跨渠道预算',
        keywords: ['Fence'],
        officialDomains: ['official.example.org'],
        notifyWechatChatId: 'wxid_owner',
        nextCheckAt: now.toISOString(),
      });
      const checkPromise = webEngine.checkNow(fencedWatch.id);
      await receiptGate;
      webEngine.stop();
      releaseReceipt();
      await checkPromise;
      assert.equal(webEngine.store.listProactiveBudget('wechat:wxid_owner').length, 0);
    } finally {
      harness.close();
    }
  });

  it('P0-A (Pass-3): queryMemoJobStatus returning null or throwing past watchdog & expiry keeps wechatJobId and defers for both queued and awaiting_confirmation drafts', async () => {
    const harness = createHarness();
    let jobSeq = 1100;
    harness.setNudgeHandler(async () => ({
      status: 'queued',
      jobId: ++jobSeq,
    }));

    try {
      let now = new Date('2026-12-21T16:00:00+08:00');
      const engine = new MemoEngine({
        hub: harness.hub,
        now: () => now,
        config: { staleQueuedTimeoutMs: 600_000 },
        logger: createSilentLogger(),
      });

      const queuedMemo = engine.createMemo({
        kind: 'time_nudge',
        timeMode: 'exact',
        roomKey: 'wechat:p0a-queued@chatroom',
        targetChatId: 'p0a-queued@chatroom',
        basis: '查询不可用时不得清空任务编号或标记过期',
        targetAt: '2026-12-21T16:00:00+08:00',
        expiresAt: '2026-12-21T16:05:00+08:00',
      });

      const draftMemo = engine.createMemo({
        kind: 'time_nudge',
        timeMode: 'exact',
        roomKey: 'wechat:p0a-draft@chatroom',
        targetChatId: 'p0a-draft@chatroom',
        basis: '草稿到期但查询不可用时同样不得标记过期',
        targetAt: '2026-12-21T16:00:00+08:00',
        expiresAt: '2026-12-21T16:05:00+08:00',
      });

      await engine.tick();
      const queuedJobId = engine.getMemo(queuedMemo.id)!.wechatJobId!;
      const draftJobId = engine.getMemo(draftMemo.id)!.wechatJobId!;
      assert.ok(queuedJobId > 0);
      assert.ok(draftJobId > 0);

      await engine.handleDeliveryOutcome({
        memoId: draftMemo.id,
        jobId: draftJobId,
        outcome: 'queued',
        reasonCode: 'staged_draft',
        occurredAt: now.toISOString(),
      });
      assert.equal(engine.getMemo(draftMemo.id)?.deliveryStatus, 'awaiting_confirmation');

      harness.setJobStatusHandler(async () => null);
      now = new Date('2026-12-21T16:15:00+08:00');
      const tickNull = await engine.tick();
      const qRes = tickNull.results.find((r) => r.memoId === queuedMemo.id);
      const dRes = tickNull.results.find((r) => r.memoId === draftMemo.id);
      assert.equal(qRes?.action, 'deferred');
      assert.equal(qRes?.reason, 'reconciliation_pending');
      assert.equal(dRes?.action, 'deferred');
      assert.equal(dRes?.reason, 'reconciliation_pending');

      const qAfterNull = engine.getMemo(queuedMemo.id)!;
      const dAfterNull = engine.getMemo(draftMemo.id)!;
      assert.equal(qAfterNull.status, 'active');
      assert.equal(qAfterNull.deliveryStatus, 'queued');
      assert.equal(qAfterNull.wechatJobId, queuedJobId);
      assert.equal(qAfterNull.nextCheckAt, new Date(now.getTime() + 60_000).toISOString());
      assert.equal(dAfterNull.status, 'active');
      assert.equal(dAfterNull.deliveryStatus, 'awaiting_confirmation');
      assert.equal(dAfterNull.wechatJobId, draftJobId);
      assert.equal(dAfterNull.nextCheckAt, new Date(now.getTime() + 60_000).toISOString());

      assert.equal(engine.store.listDueMemos(now).length, 0);
      const nextWake = engine.store.getEarliestWakeupAt()!;
      assert.equal(nextWake, new Date(now.getTime() + 60_000).toISOString());

      harness.setJobStatusHandler(async () => {
        throw new Error('wxarc_http_timeout');
      });
      now = new Date('2026-12-21T16:16:00+08:00');
      const tickThrow = await engine.tick();
      assert.equal(
        tickThrow.results.find((r) => r.memoId === queuedMemo.id)?.reason,
        'reconciliation_pending',
      );
      assert.equal(
        tickThrow.results.find((r) => r.memoId === draftMemo.id)?.reason,
        'reconciliation_pending',
      );
      assert.equal(engine.getMemo(queuedMemo.id)?.wechatJobId, queuedJobId);
      assert.equal(engine.getMemo(draftMemo.id)?.wechatJobId, draftJobId);

      harness.setJobStatusHandler(async (query) => {
        if (query.jobId === queuedJobId) {
          return {
            found: true,
            status: 'sent',
            jobId: queuedJobId,
            memoId: queuedMemo.id,
            roomKey: queuedMemo.roomKey,
            deliveryKey: `memo-nudge:${queuedMemo.id}`,
            sentAt: '2026-12-21T16:01:00+08:00',
          };
        }
        return {
          found: true,
          status: 'sent',
          jobId: draftJobId,
          memoId: draftMemo.id,
          roomKey: draftMemo.roomKey,
          deliveryKey: `memo-nudge:${draftMemo.id}`,
          sentAt: '2026-12-21T16:03:00+08:00',
        };
      });
      now = new Date('2026-12-21T16:17:00+08:00');
      const tickRecovered = await engine.tick();
      assert.equal(tickRecovered.results.find((r) => r.memoId === queuedMemo.id)?.action, 'fired');
      assert.equal(tickRecovered.results.find((r) => r.memoId === draftMemo.id)?.action, 'fired');
      assert.equal(engine.getMemo(queuedMemo.id)?.status, 'fired');
      assert.equal(engine.getMemo(draftMemo.id)?.status, 'fired');
      assert.equal(engine.getMemo(queuedMemo.id)?.deliveryStatus, 'sent');
      assert.equal(engine.getMemo(draftMemo.id)?.deliveryStatus, 'sent');
    } finally {
      harness.close();
    }
  });

  it('P0-A & P0-1 (Pass-3): rejects remote status with mismatched planRevision or memoId and rejects unbound jobId receipts', async () => {
    const harness = createHarness();
    let jobSeq = 1200;
    harness.setNudgeHandler(async () => ({
      status: 'queued',
      jobId: ++jobSeq,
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
        roomKey: 'wechat:identity@chatroom',
        targetChatId: 'identity@chatroom',
        basis: '校验远端身份',
        scheduleKind: 'daily',
        timeMode: 'exact',
        timezone: 'Asia/Shanghai',
        rule: { targetLocal: '10:05', graceMinutes: 2 },
      });
      const occ = planRes.occurrence!;

      now = new Date('2026-12-21T10:05:00+08:00');
      await engine.tick();
      const jobId = engine.getMemo(occ.id)!.wechatJobId!;
      assert.equal(jobId, 1201);

      harness.setJobStatusHandler(async () => ({
        found: true,
        status: 'sent',
        jobId,
        memoId: occ.id,
        planId: planRes.plan.id,
        occurrenceSeq: occ.occurrenceSeq,
        planRevision: 99,
        roomKey: occ.roomKey,
        sentAt: '2026-12-21T10:06:00+08:00',
      }));
      now = new Date('2026-12-21T10:16:00+08:00');
      const badRevTick = await engine.tick();
      assert.equal(badRevTick.results.find((r) => r.memoId === occ.id)?.action, 'deferred');
      assert.equal(engine.getMemo(occ.id)?.status, 'active');
      assert.equal(engine.getMemo(occ.id)?.wechatJobId, jobId);

      harness.setJobStatusHandler(async () => ({
        found: true,
        status: 'sent',
        jobId,
        memoId: 'memo_someone_else',
        planId: planRes.plan.id,
        occurrenceSeq: occ.occurrenceSeq,
        planRevision: occ.planRevision,
        roomKey: occ.roomKey,
        sentAt: '2026-12-21T10:06:00+08:00',
      }));
      now = new Date('2026-12-21T10:17:00+08:00');
      const badMemoTick = await engine.tick();
      assert.equal(badMemoTick.results.find((r) => r.memoId === occ.id)?.action, 'deferred');
      assert.equal(engine.getMemo(occ.id)?.status, 'active');
      assert.equal(engine.getMemo(occ.id)?.wechatJobId, jobId);

      harness.setJobStatusHandler(async () => ({
        found: true,
        status: 'sent',
        jobId,
        sentAt: '2026-12-21T10:06:00+08:00',
      }));
      now = new Date('2026-12-21T10:18:00+08:00');
      const missingFieldsTick = await engine.tick();
      assert.equal(missingFieldsTick.results.find((r) => r.memoId === occ.id)?.action, 'deferred');
      assert.equal(engine.getMemo(occ.id)?.status, 'active');
      assert.equal(engine.getMemo(occ.id)?.wechatJobId, jobId);

      const ownerMemo = engine.createMemo({
        kind: 'time_nudge',
        timeMode: 'exact',
        roomKey: 'wechat:wxid_owner',
        targetChatId: 'wxid_owner',
        basis: '未绑定群 jobId 的主人便签',
        targetAt: '2026-12-21T11:00:00+08:00',
      });
      assert.equal(engine.getMemo(ownerMemo.id)?.wechatJobId, null);

      await engine.handleDeliveryOutcome({
        memoId: ownerMemo.id,
        jobId: 9999,
        deliveryKey: `memo-nudge:${ownerMemo.id}`,
        roomKey: 'wechat:wxid_owner',
        outcome: 'sent',
        occurredAt: now.toISOString(),
      });
      assert.equal(engine.getMemo(ownerMemo.id)?.status, 'active');

      await engine.handleDeliveryOutcome({
        memoId: ownerMemo.id,
        jobId: null,
        deliveryKey: '',
        roomKey: 'wechat:wxid_owner',
        outcome: 'sent',
        occurredAt: now.toISOString(),
      });
      assert.equal(engine.getMemo(ownerMemo.id)?.status, 'active');

      await engine.handleDeliveryOutcome({
        memoId: ownerMemo.id,
        jobId: null,
        deliveryKey: `memo-nudge:${ownerMemo.id}`,
        roomKey: 'wechat:other_user',
        outcome: 'sent',
        occurredAt: now.toISOString(),
      });
      assert.equal(engine.getMemo(ownerMemo.id)?.status, 'active');

      await engine.handleDeliveryOutcome({
        memoId: ownerMemo.id,
        jobId: null,
        deliveryKey: `memo-nudge:${ownerMemo.id}`,
        roomKey: 'wechat:wxid_owner',
        outcome: 'sent',
        reasonCode: 'recovered_owner_proactive',
        occurredAt: now.toISOString(),
      });
      assert.equal(engine.getMemo(ownerMemo.id)?.status, 'fired');
      assert.equal(engine.getMemo(ownerMemo.id)?.deliveryStatus, 'sent');
    } finally {
      harness.close();
    }
  });

  it('P0-C (Pass-3): cross-channel owner ping forwards requireOwnerId and ownerRevision in both wxarc.send sink and transport.send fallback', async () => {
    const harness = createHarness();
    const sinkPayloads: Array<Record<string, unknown>> = [];
    let sinkEnabled = true;

    try {
      const now = new Date('2026-12-21T14:00:00+08:00');
      harness.setOwnerRevision(7);
      harness.hub.registerSink({
        id: 'wxarc.send',
        label: 'wxarc send',
        kind: 'idempotent',
        invoke: async (input) => {
          if (!sinkEnabled) {
            return { status: 'failed', detail: 'sink_not_found:wxarc.send' };
          }
          sinkPayloads.push((input.payload ?? {}) as Record<string, unknown>);
          return { status: 'executed', detail: 'ok' };
        },
      });

      let searchSeq = 0;
      const engine = new MemoEngine({
        hub: harness.hub,
        web: {
          async search() {
            searchSeq += 1;
            return {
              results: [
                {
                  title: `DeepSeek Update ${searchSeq}`,
                  url: `https://official.example.org/deepseek-${searchSeq}`,
                  snippet: 'Official confirmed update',
                  publishedAt: now.toISOString(),
                },
              ],
            };
          },
        },
        now: () => now,
        logger: createSilentLogger(),
      });

      const sinkMemo = engine.createMemo({
        kind: 'long_watch',
        intent: 'explicit',
        roomKey: 'github:org/repo#p0c-sink',
        basis: '跨渠道 sink 通知带主人版本',
        keywords: ['DeepSeek'],
        officialDomains: ['official.example.org'],
        notifyWechatChatId: 'wxid_owner',
        nextCheckAt: now.toISOString(),
      });
      await engine.checkNow(sinkMemo.id);
      assert.equal(sinkPayloads.length, 1);
      assert.equal(sinkPayloads[0].requireOwnerId, 'wxid_owner');
      assert.equal(sinkPayloads[0].ownerRevision, 7);

      sinkEnabled = false;
      harness.setOwnerRevision(9);
      const fallbackMemo = engine.createMemo({
        kind: 'long_watch',
        intent: 'explicit',
        roomKey: 'github:org/repo#p0c-fallback',
        basis: '跨渠道降级直发带主人版本',
        keywords: ['DeepSeek'],
        officialDomains: ['official.example.org'],
        notifyWechatChatId: 'wxid_owner',
        nextCheckAt: now.toISOString(),
      });
      await engine.checkNow(fallbackMemo.id);
      assert.equal(harness.sentInputs.length, 1);
      assert.equal(harness.sentInputs[0].chatId, 'wxid_owner');
      assert.equal(harness.sentInputs[0].requireOwnerId, 'wxid_owner');
      assert.equal(harness.sentInputs[0].ownerRevision, 9);
    } finally {
      harness.close();
    }
  });

  it('P1-3 (Pass-3): future-date skipPlan on interval plan preserves today active occurrence and skips the future date', async () => {
    const harness = createHarness();
    try {
      const now = new Date('2026-12-21T10:00:00+08:00');
      const engine = new MemoEngine({
        hub: harness.hub,
        now: () => now,
        logger: createSilentLogger(),
      });

      const intervalPlan = engine.createPlan({
        roomKey: 'wechat:wxid_owner',
        targetChatId: 'wxid_owner',
        basis: '每2小时喝水',
        scheduleKind: 'interval',
        timeMode: 'exact',
        timezone: 'Asia/Shanghai',
        rule: { everyMinutes: 120, activeStartLocal: '09:00', activeEndLocal: '21:00' },
      });
      const todayOcc = intervalPlan.occurrence!;
      assert.equal(todayOcc.status, 'active');
      assert.equal(todayOcc.metadata.occurrenceLocalDate, '2026-12-21');

      const skippedFuture = engine.store.skipPlan(intervalPlan.plan.id, {
        date: '2026-12-22',
        reason: 'skip_tomorrow_only',
        roomKey: 'wechat:wxid_owner',
        now,
      });
      assert.ok(skippedFuture);
      assert.equal(skippedFuture.occurrence?.id, todayOcc.id);
      assert.equal(engine.getMemo(todayOcc.id)?.status, 'active');
      assert.equal(engine.getPlan(intervalPlan.plan.id)?.revision, intervalPlan.plan.revision);
      const tomorrowFact = engine.store.hasFact(
        intervalPlan.plan.id,
        '2026-12-22',
        ['skip'],
        now,
      );
      assert.ok(tomorrowFact);
      assert.equal(tomorrowFact.factKind, 'skip');

      const evening = new Date('2026-12-21T20:30:00+08:00');
      const settledEvening = engine.store.settleOccurrenceAndAdvancePlan({
        memoId: todayOcc.id,
        status: 'fired',
        deliveryStatus: 'sent',
        reasonCode: 'sent',
        resultSummary: 'sent',
        current: evening,
        advancePlan: true,
      });
      assert.equal(settledEvening.settled, true);
      assert.equal(settledEvening.nextOccurrence?.metadata.occurrenceLocalDate, '2026-12-23');
      assert.equal(settledEvening.nextOccurrence?.targetAt, '2026-12-23T01:00:00.000Z');
    } finally {
      harness.close();
    }
  });

  it('P0-B2 (Pass-4): reconciles attempted owner WeChat memos past expiresAt before settling expired', async () => {
    const harness = createHarness();
    try {
      let now = new Date('2026-12-21T16:50:00+08:00');
      const engine = new MemoEngine({
        hub: harness.hub,
        now: () => now,
        logger: createSilentLogger(),
      });

      const sentPlan = engine.createPlan({
        roomKey: 'wechat:wxid_owner',
        targetChatId: 'wxid_owner',
        title: '主人每日提醒',
        basis: '每天 17:00 提醒主人看体检报告',
        scheduleKind: 'daily',
        timeMode: 'exact',
        timezone: 'Asia/Shanghai',
        rule: { targetLocal: '17:00', graceMinutes: 15 },
      });
      const sentOcc = sentPlan.occurrence!;
      const sentDeliveryKey = `plan:${sentPlan.plan.id}:occ:${sentOcc.occurrenceSeq}:rev:${sentOcc.planRevision}`;

      now = new Date('2026-12-21T17:00:00+08:00');
      engine.store.incrementAttemptCount(sentOcc.id, now, {
        onlyIfActive: true,
        expectedPlanId: sentPlan.plan.id,
        expectedOccurrenceSeq: sentOcc.occurrenceSeq,
        expectedPlanRevision: sentOcc.planRevision,
      });
      const attemptedSent = engine.getMemo(sentOcc.id)!;
      assert.equal(attemptedSent.attemptCount, 1);
      assert.equal(attemptedSent.deliveryStatus, null);
      assert.equal(attemptedSent.wechatJobId, null);

      harness.setJobStatusHandler(async () => null);
      now = new Date('2026-12-21T17:20:00+08:00');
      const nullTick = await engine.tick();
      const nullRes = nullTick.results.find((r) => r.memoId === sentOcc.id);
      assert.equal(nullRes?.action, 'deferred');
      assert.equal(nullRes?.reason, 'reconciliation_pending');
      const afterNull = engine.getMemo(sentOcc.id)!;
      assert.equal(afterNull.status, 'active');
      assert.equal(afterNull.deliveryStatus, null);
      assert.equal(afterNull.reasonCode, 'reconciliation_pending');
      assert.equal(afterNull.nextCheckAt, new Date(now.getTime() + 60_000).toISOString());
      assert.equal(engine.store.listDueMemos(now).length, 0);
      assert.equal(
        engine.store.getEarliestWakeupAt(),
        new Date(now.getTime() + 60_000).toISOString(),
      );
      assert.equal(harness.jobStatusQueries.length, 1);
      assert.equal(harness.jobStatusQueries[0].jobId, null);
      assert.equal(harness.jobStatusQueries[0].memoId, sentOcc.id);
      assert.equal(harness.jobStatusQueries[0].idempotencyKey, sentDeliveryKey);

      harness.setJobStatusHandler(async () => ({
        found: true,
        status: 'sent',
        memoId: sentOcc.id,
        planId: sentPlan.plan.id,
        occurrenceSeq: sentOcc.occurrenceSeq,
        planRevision: sentOcc.planRevision,
        deliveryKey: sentDeliveryKey,
        roomKey: 'wechat:wxid_owner',
        sentAt: '2026-12-21T17:00:05+08:00',
        detail: 'sent',
      }));
      now = new Date('2026-12-21T17:21:00+08:00');
      const sentTick = await engine.tick();
      const sentRes = sentTick.results.find((r) => r.memoId === sentOcc.id);
      assert.equal(sentRes?.action, 'fired');
      assert.equal(sentRes?.reason, 'reconciled_sent');
      const settledSent = engine.getMemo(sentOcc.id)!;
      assert.equal(settledSent.status, 'fired');
      assert.equal(settledSent.deliveryStatus, 'sent');
      const nextAfterSent = engine.store.getActiveOccurrenceForPlan(sentPlan.plan.id)!;
      assert.equal(nextAfterSent.occurrenceSeq, 2);
      assert.equal(nextAfterSent.metadata.occurrenceLocalDate, '2026-12-22');
      assert.equal(engine.getPlan(sentPlan.plan.id)?.metadata.completedOccurrences, 1);

      const absentMemo = engine.createMemo({
        kind: 'time_nudge',
        timeMode: 'exact',
        roomKey: 'wechat:wxid_owner',
        targetChatId: 'wxid_owner',
        basis: '远端明确不存在时按过期结算',
        targetAt: '2026-12-21T17:30:00+08:00',
        expiresAt: '2026-12-21T17:35:00+08:00',
      });
      engine.store.incrementAttemptCount(absentMemo.id, new Date('2026-12-21T17:30:00+08:00'), {
        onlyIfActive: true,
        expectedPlanId: null,
        expectedOccurrenceSeq: null,
        expectedPlanRevision: null,
      });
      harness.setJobStatusHandler(async () => ({ found: false }));
      now = new Date('2026-12-21T17:40:00+08:00');
      const absentTick = await engine.tick();
      const absentRes = absentTick.results.find((r) => r.memoId === absentMemo.id);
      assert.equal(absentRes?.action, 'expired');
      assert.equal(engine.getMemo(absentMemo.id)?.status, 'expired');

      const pausedExpiredMemo = engine.createMemo({
        kind: 'time_nudge',
        timeMode: 'exact',
        roomKey: 'wechat:wxid_owner',
        targetChatId: 'wxid_owner',
        basis: '已过期且远端因临时暂停取消时直接过期不死循环',
        targetAt: '2026-12-21T17:50:00+08:00',
        expiresAt: '2026-12-21T17:55:00+08:00',
      });
      engine.store.incrementAttemptCount(
        pausedExpiredMemo.id,
        new Date('2026-12-21T17:50:00+08:00'),
        {
          onlyIfActive: true,
          expectedPlanId: null,
          expectedOccurrenceSeq: null,
          expectedPlanRevision: null,
        },
      );
      harness.setJobStatusHandler(async () => ({
        found: true,
        status: 'cancelled',
        memoId: pausedExpiredMemo.id,
        deliveryKey: `memo-nudge:${pausedExpiredMemo.id}`,
        roomKey: 'wechat:wxid_owner',
        detail: 'chat_paused',
      }));
      now = new Date('2026-12-21T18:00:00+08:00');
      const pausedTick = await engine.tick();
      const pausedRes = pausedTick.results.find((r) => r.memoId === pausedExpiredMemo.id);
      assert.equal(pausedRes?.action, 'expired');
      assert.equal(engine.getMemo(pausedExpiredMemo.id)?.status, 'expired');
      assert.equal(engine.getMemo(pausedExpiredMemo.id)?.reasonCode, 'chat_paused');
    } finally {
      harness.close();
    }
  });

  it('P0-A (Pass-4): settles untouched expired draft as expired, clears wechatJobId, and advances recurring plan to tomorrow', async () => {
    const harness = createHarness();
    let jobSeq = 1400;
    harness.setNudgeHandler(async () => ({
      status: 'queued',
      jobId: ++jobSeq,
    }));

    try {
      let now = new Date('2026-12-21T15:50:00+08:00');
      const engine = new MemoEngine({
        hub: harness.hub,
        now: () => now,
        logger: createSilentLogger(),
      });

      const viaQueryPlan = engine.createPlan({
        roomKey: 'wechat:draft-query@chatroom',
        targetChatId: 'draft-query@chatroom',
        title: '家庭群每天提醒',
        basis: '每天 16:00 家庭群提醒',
        scheduleKind: 'daily',
        timeMode: 'exact',
        timezone: 'Asia/Shanghai',
        rule: { targetLocal: '16:00', graceMinutes: 15 },
      });
      const occQuery = viaQueryPlan.occurrence!;

      const viaReceiptPlan = engine.createPlan({
        roomKey: 'wechat:draft-receipt@chatroom',
        targetChatId: 'draft-receipt@chatroom',
        title: '回执过期草稿提醒',
        basis: '每天 16:00 回执过期草稿',
        scheduleKind: 'daily',
        timeMode: 'exact',
        timezone: 'Asia/Shanghai',
        rule: { targetLocal: '16:00', graceMinutes: 15 },
      });
      const occReceipt = viaReceiptPlan.occurrence!;

      now = new Date('2026-12-21T16:00:00+08:00');
      await engine.tick();
      const queryJobId = engine.getMemo(occQuery.id)!.wechatJobId!;
      const receiptJobId = engine.getMemo(occReceipt.id)!.wechatJobId!;

      await engine.handleDeliveryOutcome({
        memoId: occQuery.id,
        planId: viaQueryPlan.plan.id,
        occurrenceSeq: occQuery.occurrenceSeq,
        planRevision: occQuery.planRevision,
        jobId: queryJobId,
        roomKey: occQuery.roomKey,
        outcome: 'queued',
        reasonCode: 'staged_draft',
        occurredAt: now.toISOString(),
      });
      await engine.handleDeliveryOutcome({
        memoId: occReceipt.id,
        planId: viaReceiptPlan.plan.id,
        occurrenceSeq: occReceipt.occurrenceSeq,
        planRevision: occReceipt.planRevision,
        jobId: receiptJobId,
        roomKey: occReceipt.roomKey,
        outcome: 'queued',
        reasonCode: 'staged_draft',
        occurredAt: now.toISOString(),
      });
      assert.equal(engine.getMemo(occQuery.id)?.deliveryStatus, 'awaiting_confirmation');
      assert.equal(engine.getMemo(occReceipt.id)?.deliveryStatus, 'awaiting_confirmation');

      now = new Date('2026-12-21T16:20:00+08:00');
      await engine.handleDeliveryOutcome({
        memoId: occReceipt.id,
        planId: viaReceiptPlan.plan.id,
        occurrenceSeq: occReceipt.occurrenceSeq,
        planRevision: occReceipt.planRevision,
        jobId: receiptJobId,
        roomKey: occReceipt.roomKey,
        deliveryKey: `plan:${viaReceiptPlan.plan.id}:occ:${occReceipt.occurrenceSeq}:rev:${occReceipt.planRevision}`,
        outcome: 'skipped',
        reasonCode: 'draft_expired_unconfirmed',
        detail: 'draft_expired_unconfirmed',
        occurredAt: now.toISOString(),
      });
      const settledReceiptOcc = engine.getMemo(occReceipt.id)!;
      assert.equal(settledReceiptOcc.status, 'expired');
      assert.equal(settledReceiptOcc.reasonCode, 'draft_expired_unconfirmed');
      assert.equal(settledReceiptOcc.wechatJobId, null);
      const tomorrowReceiptOcc = engine.store.getActiveOccurrenceForPlan(viaReceiptPlan.plan.id)!;
      assert.equal(tomorrowReceiptOcc.occurrenceSeq, 2);
      assert.equal(tomorrowReceiptOcc.metadata.occurrenceLocalDate, '2026-12-22');

      harness.setJobStatusHandler(async () => ({
        found: true,
        status: 'cancelled',
        jobId: queryJobId,
        memoId: occQuery.id,
        planId: viaQueryPlan.plan.id,
        occurrenceSeq: occQuery.occurrenceSeq,
        planRevision: occQuery.planRevision,
        deliveryKey: `plan:${viaQueryPlan.plan.id}:occ:${occQuery.occurrenceSeq}:rev:${occQuery.planRevision}`,
        roomKey: occQuery.roomKey,
        detail: 'draft_expired_unconfirmed',
      }));
      const queryExpiredTick = await engine.tick();
      const queryRes = queryExpiredTick.results.find((r) => r.memoId === occQuery.id);
      assert.equal(queryRes?.action, 'expired');
      assert.equal(queryRes?.reason, 'draft_expired_unconfirmed');
      const settledQueryOcc = engine.getMemo(occQuery.id)!;
      assert.equal(settledQueryOcc.status, 'expired');
      assert.equal(settledQueryOcc.reasonCode, 'draft_expired_unconfirmed');
      assert.equal(settledQueryOcc.wechatJobId, null);
      const tomorrowQueryOcc = engine.store.getActiveOccurrenceForPlan(viaQueryPlan.plan.id)!;
      assert.equal(tomorrowQueryOcc.occurrenceSeq, 2);
      assert.equal(tomorrowQueryOcc.metadata.occurrenceLocalDate, '2026-12-22');
    } finally {
      harness.close();
    }
  });

  it('P0-B3 (Pass-5): retains releasedWechatJobIds on transient skip and retryable failure so expired group memos reconcile cleanly while still rejecting unknown numeric jobIds', async () => {
    const harness = createHarness();
    let jobSeq = 1500;
    harness.setNudgeHandler(async () => ({
      status: 'queued',
      jobId: ++jobSeq,
    }));

    try {
      let now = new Date('2026-12-21T15:50:00+08:00');
      const engine = new MemoEngine({
        hub: harness.hub,
        now: () => now,
        logger: createSilentLogger(),
      });

      const forgedMemo = engine.createMemo({
        kind: 'time_nudge',
        timeMode: 'exact',
        roomKey: 'wechat:forged-release@chatroom',
        targetChatId: 'forged-release@chatroom',
        basis: '不允许外部预置 releasedWechatJobIds',
        targetAt: '2026-12-21T16:30:00+08:00',
        metadata: { releasedWechatJobIds: [9999] },
      });
      assert.equal(forgedMemo.metadata.releasedWechatJobIds, undefined);

      const pausedPlan = engine.createPlan({
        roomKey: 'wechat:p0b3-paused@chatroom',
        targetChatId: 'p0b3-paused@chatroom',
        title: '家庭群每日下午提醒',
        basis: '每天 16:00 提醒家庭群',
        scheduleKind: 'daily',
        timeMode: 'exact',
        timezone: 'Asia/Shanghai',
        rule: { targetLocal: '16:00', graceMinutes: 15 },
      });
      const pausedOcc1 = pausedPlan.occurrence!;
      const pausedDeliveryKey = `plan:${pausedPlan.plan.id}:occ:${pausedOcc1.occurrenceSeq}:rev:${pausedOcc1.planRevision}`;

      now = new Date('2026-12-21T16:00:00+08:00');
      await engine.tick();
      const firstJobId = engine.getMemo(pausedOcc1.id)!.wechatJobId!;
      assert.equal(firstJobId, 1501);

      await engine.handleDeliveryOutcome({
        memoId: pausedOcc1.id,
        planId: pausedPlan.plan.id,
        occurrenceSeq: pausedOcc1.occurrenceSeq,
        planRevision: pausedOcc1.planRevision,
        jobId: firstJobId,
        deliveryKey: pausedDeliveryKey,
        roomKey: pausedOcc1.roomKey,
        outcome: 'skipped',
        reasonCode: 'chat_paused',
        detail: 'chat_paused',
        occurredAt: now.toISOString(),
      });
      const afterFirstPause = engine.getMemo(pausedOcc1.id)!;
      assert.equal(afterFirstPause.status, 'active');
      assert.equal(afterFirstPause.wechatJobId, null);
      assert.deepEqual(afterFirstPause.metadata.releasedWechatJobIds, [firstJobId]);

      await engine.handleDeliveryOutcome({
        memoId: pausedOcc1.id,
        planId: pausedPlan.plan.id,
        occurrenceSeq: pausedOcc1.occurrenceSeq,
        planRevision: pausedOcc1.planRevision,
        jobId: firstJobId + 999,
        deliveryKey: pausedDeliveryKey,
        roomKey: pausedOcc1.roomKey,
        outcome: 'sent',
        occurredAt: now.toISOString(),
      });
      assert.equal(engine.getMemo(pausedOcc1.id)?.status, 'active');

      now = new Date('2026-12-21T16:02:00+08:00');
      await engine.tick();
      const secondJobId = engine.getMemo(pausedOcc1.id)!.wechatJobId!;
      assert.equal(secondJobId, 1502);

      await engine.handleDeliveryOutcome({
        memoId: pausedOcc1.id,
        planId: pausedPlan.plan.id,
        occurrenceSeq: pausedOcc1.occurrenceSeq,
        planRevision: pausedOcc1.planRevision,
        jobId: firstJobId,
        deliveryKey: pausedDeliveryKey,
        roomKey: pausedOcc1.roomKey,
        outcome: 'sent',
        occurredAt: now.toISOString(),
      });
      assert.equal(engine.getMemo(pausedOcc1.id)?.status, 'active');
      assert.equal(engine.getMemo(pausedOcc1.id)?.wechatJobId, secondJobId);

      await engine.handleDeliveryOutcome({
        memoId: pausedOcc1.id,
        planId: pausedPlan.plan.id,
        occurrenceSeq: pausedOcc1.occurrenceSeq,
        planRevision: pausedOcc1.planRevision,
        jobId: secondJobId,
        deliveryKey: pausedDeliveryKey,
        roomKey: pausedOcc1.roomKey,
        outcome: 'skipped',
        reasonCode: 'chat_paused',
        detail: 'chat_paused',
        occurredAt: now.toISOString(),
      });
      const afterSecondPause = engine.getMemo(pausedOcc1.id)!;
      assert.equal(afterSecondPause.wechatJobId, null);
      assert.deepEqual(afterSecondPause.metadata.releasedWechatJobIds, [firstJobId, secondJobId]);

      now = new Date('2026-12-21T16:20:00+08:00');
      harness.setJobStatusHandler(async () => ({
        found: true,
        status: 'cancelled',
        jobId: secondJobId + 999,
        memoId: pausedOcc1.id,
        planId: pausedPlan.plan.id,
        occurrenceSeq: pausedOcc1.occurrenceSeq,
        planRevision: pausedOcc1.planRevision,
        deliveryKey: pausedDeliveryKey,
        roomKey: pausedOcc1.roomKey,
        detail: 'chat_paused',
      }));
      const unknownJobTick = await engine.tick();
      assert.equal(
        unknownJobTick.results.find((r) => r.memoId === pausedOcc1.id)?.reason,
        'reconciliation_pending',
      );
      assert.equal(engine.getMemo(pausedOcc1.id)?.status, 'active');

      now = new Date('2026-12-21T16:22:00+08:00');
      harness.setJobStatusHandler(async () => ({
        found: true,
        status: 'cancelled',
        jobId: secondJobId,
        memoId: pausedOcc1.id,
        planId: pausedPlan.plan.id,
        occurrenceSeq: pausedOcc1.occurrenceSeq,
        planRevision: pausedOcc1.planRevision,
        deliveryKey: pausedDeliveryKey,
        roomKey: pausedOcc1.roomKey,
        detail: 'chat_paused',
      }));
      const reconciledPausedTick = await engine.tick();
      const pausedRes = reconciledPausedTick.results.find((r) => r.memoId === pausedOcc1.id);
      assert.equal(pausedRes?.action, 'expired');
      assert.equal(pausedRes?.reason, 'chat_paused');
      const settledPausedOcc1 = engine.getMemo(pausedOcc1.id)!;
      assert.equal(settledPausedOcc1.status, 'expired');
      assert.equal(settledPausedOcc1.wechatJobId, null);
      const pausedOcc2 = engine.store.getActiveOccurrenceForPlan(pausedPlan.plan.id)!;
      assert.equal(pausedOcc2.occurrenceSeq, 2);
      assert.equal(pausedOcc2.metadata.occurrenceLocalDate, '2026-12-22');
      assert.equal(pausedOcc2.metadata.releasedWechatJobIds, undefined);

      const failedPlan = engine.createPlan({
        roomKey: 'wechat:p0b3-failed@chatroom',
        targetChatId: 'p0b3-failed@chatroom',
        title: '群里晚间打卡',
        basis: '每天 17:00 群里提醒打卡',
        scheduleKind: 'daily',
        timeMode: 'exact',
        timezone: 'Asia/Shanghai',
        rule: { targetLocal: '17:00', graceMinutes: 15 },
      });
      const failedOcc1 = failedPlan.occurrence!;
      const failedDeliveryKey = `plan:${failedPlan.plan.id}:occ:${failedOcc1.occurrenceSeq}:rev:${failedOcc1.planRevision}`;

      now = new Date('2026-12-21T17:00:00+08:00');
      await engine.tick();
      const failedJobId = engine.getMemo(failedOcc1.id)!.wechatJobId!;
      assert.equal(failedJobId, 1503);

      await engine.handleDeliveryOutcome({
        memoId: failedOcc1.id,
        planId: failedPlan.plan.id,
        occurrenceSeq: failedOcc1.occurrenceSeq,
        planRevision: failedOcc1.planRevision,
        jobId: failedJobId,
        deliveryKey: failedDeliveryKey,
        roomKey: failedOcc1.roomKey,
        outcome: 'failed',
        reasonCode: 'wechat_prepare_failed',
        detail: 'wechat_prepare_failed',
        occurredAt: now.toISOString(),
      });
      const afterRetryFail = engine.getMemo(failedOcc1.id)!;
      assert.equal(afterRetryFail.status, 'active');
      assert.equal(afterRetryFail.deliveryStatus, 'failed');
      assert.equal(afterRetryFail.wechatJobId, null);
      assert.deepEqual(afterRetryFail.metadata.releasedWechatJobIds, [failedJobId]);

      now = new Date('2026-12-21T17:20:00+08:00');
      harness.setJobStatusHandler(async () => ({
        found: true,
        status: 'failed',
        jobId: failedJobId,
        memoId: failedOcc1.id,
        planId: failedPlan.plan.id,
        occurrenceSeq: failedOcc1.occurrenceSeq,
        planRevision: failedOcc1.planRevision,
        deliveryKey: failedDeliveryKey,
        roomKey: failedOcc1.roomKey,
        detail: 'wechat_prepare_failed',
      }));
      const reconciledFailedTick = await engine.tick();
      const failedRes = reconciledFailedTick.results.find((r) => r.memoId === failedOcc1.id);
      assert.equal(failedRes?.action, 'expired');
      assert.equal(failedRes?.reason, 'reconciled_failed');
      assert.equal(engine.getMemo(failedOcc1.id)?.status, 'expired');
      const failedOcc2 = engine.store.getActiveOccurrenceForPlan(failedPlan.plan.id)!;
      assert.equal(failedOcc2.occurrenceSeq, 2);
      assert.equal(failedOcc2.metadata.occurrenceLocalDate, '2026-12-22');
      assert.equal(failedOcc2.metadata.releasedWechatJobIds, undefined);
    } finally {
      harness.close();
    }
  });

  it('P0-B4 (Pass-6): persists 2-phase pendingDispatch token across dropped triggerMemoNudge response, binds active remote jobs before expiry, settles expired/sent jobs once, and rejects missing/mismatched fields', async () => {
    const harness = createHarness();
    const warnings: Array<{ event: string; payload: Record<string, unknown> }> = [];
    const logger = {
      info: () => undefined,
      debug: () => undefined,
      error: () => undefined,
      warn: (event: unknown, payload?: unknown) => {
        warnings.push({
          event: String(event),
          payload: (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>,
        });
      },
    };

    try {
      let now = new Date('2026-12-21T15:50:00+08:00');
      const engine = new MemoEngine({
        hub: harness.hub,
        now: () => now,
        logger,
      });

      const forgedMemo = engine.createMemo({
        kind: 'time_nudge',
        timeMode: 'exact',
        roomKey: 'wechat:p0b4-forged@chatroom',
        targetChatId: 'p0b4-forged@chatroom',
        basis: '不允许外部预置 pendingDispatch',
        targetAt: '2026-12-21T16:30:00+08:00',
        metadata: {
          pendingDispatch: {
            deliveryKey: 'memo-nudge:forged',
            memoId: 'forged',
            planId: null,
            occurrenceSeq: null,
            planRevision: null,
            roomKey: 'wechat:p0b4-forged@chatroom',
          },
        },
      });
      assert.equal(forgedMemo.metadata.pendingDispatch, undefined);

      const forgedPlan = engine.createPlan({
        roomKey: 'wechat:p0b4-forged-plan@chatroom',
        targetChatId: 'p0b4-forged-plan@chatroom',
        title: '测试剥离伪造 pendingDispatch',
        basis: '每天 16:30 测试计划剥离',
        scheduleKind: 'daily',
        timeMode: 'exact',
        timezone: 'Asia/Shanghai',
        rule: { targetLocal: '16:30', graceMinutes: 15 },
        metadata: {
          pendingDispatch: {
            deliveryKey: 'plan:forged:occ:1:rev:1',
            memoId: 'forged',
            planId: 'forged',
            occurrenceSeq: 1,
            planRevision: 1,
            roomKey: 'wechat:p0b4-forged-plan@chatroom',
          },
        },
      });
      assert.equal(forgedPlan.plan.metadata.pendingDispatch, undefined);
      assert.equal(forgedPlan.occurrence?.metadata.pendingDispatch, undefined);

      const forgedOcc = forgedPlan.occurrence!;
      const forgedOccKey = `plan:${forgedPlan.plan.id}:occ:${forgedOcc.occurrenceSeq}:rev:${forgedOcc.planRevision}`;
      await engine.handleDeliveryOutcome({
        memoId: forgedOcc.id,
        planId: forgedPlan.plan.id,
        occurrenceSeq: forgedOcc.occurrenceSeq,
        planRevision: forgedOcc.planRevision,
        jobId: 9101,
        deliveryKey: forgedOccKey,
        roomKey: forgedOcc.roomKey,
        outcome: 'sent',
        occurredAt: now.toISOString(),
      });
      assert.equal(engine.getMemo(forgedOcc.id)?.status, 'active');
      assert.equal(warnings.at(-1)?.payload.reason, 'wechat_job_id_mismatch');

      harness.setNudgeHandler(async () => ({
        status: 'skipped',
        detail: 'chat_paused',
      }));
      const cleanSkipMemo = engine.createMemo({
        kind: 'time_nudge',
        timeMode: 'exact',
        roomKey: 'wechat:p0b4-clean-skip@chatroom',
        targetChatId: 'p0b4-clean-skip@chatroom',
        basis: '同步跳过应清空 pendingDispatch',
        targetAt: '2026-12-21T15:55:00+08:00',
      });
      now = new Date('2026-12-21T15:55:00+08:00');
      await engine.tick();
      assert.equal(engine.getMemo(cleanSkipMemo.id)?.metadata.pendingDispatch, null);

      const bindPlan = engine.createPlan({
        roomKey: 'wechat:p0b4-bind@chatroom',
        targetChatId: 'p0b4-bind@chatroom',
        title: '过期前绑定活跃任务',
        basis: '每天 16:00 提醒群里开会',
        scheduleKind: 'daily',
        timeMode: 'exact',
        timezone: 'Asia/Shanghai',
        rule: { targetLocal: '16:00', graceMinutes: 15 },
      });
      const bindOcc1 = bindPlan.occurrence!;
      const bindDeliveryKey = `plan:${bindPlan.plan.id}:occ:${bindOcc1.occurrenceSeq}:rev:${bindOcc1.planRevision}`;
      let bindNudgeCalls = 0;
      harness.setNudgeHandler(async (input) => {
        if (input.memoId === bindOcc1.id) {
          bindNudgeCalls += 1;
          throw new Error('simulated_response_drop_after_commit');
        }
        return { status: 'skipped', detail: 'chat_paused' };
      });

      now = new Date('2026-12-21T16:00:00+08:00');
      await engine.tick();
      assert.equal(bindNudgeCalls, 1);
      const afterDropBind = engine.getMemo(bindOcc1.id)!;
      assert.equal(afterDropBind.status, 'active');
      assert.equal(afterDropBind.wechatJobId, null);
      assert.deepEqual(afterDropBind.metadata.pendingDispatch, {
        deliveryKey: bindDeliveryKey,
        memoId: bindOcc1.id,
        planId: bindPlan.plan.id,
        occurrenceSeq: bindOcc1.occurrenceSeq,
        planRevision: bindOcc1.planRevision,
        roomKey: bindOcc1.roomKey,
      });

      await engine.handleDeliveryOutcome({
        memoId: bindOcc1.id,
        planId: bindPlan.plan.id,
        occurrenceSeq: bindOcc1.occurrenceSeq,
        planRevision: bindOcc1.planRevision,
        jobId: 2104,
        roomKey: bindOcc1.roomKey,
        outcome: 'sent',
        occurredAt: now.toISOString(),
      });
      assert.equal(engine.getMemo(bindOcc1.id)?.status, 'active');
      assert.equal(warnings.at(-1)?.payload.reason, 'wechat_job_id_mismatch');

      await engine.handleDeliveryOutcome({
        memoId: bindOcc1.id,
        planId: bindPlan.plan.id,
        occurrenceSeq: bindOcc1.occurrenceSeq,
        planRevision: bindOcc1.planRevision,
        jobId: 2104,
        deliveryKey: bindDeliveryKey,
        roomKey: 'wechat:other-room@chatroom',
        outcome: 'sent',
        occurredAt: now.toISOString(),
      });
      assert.equal(engine.getMemo(bindOcc1.id)?.status, 'active');
      assert.equal(warnings.at(-1)?.payload.reason, 'wechat_job_id_mismatch');

      await engine.handleDeliveryOutcome({
        memoId: bindOcc1.id,
        planId: bindPlan.plan.id,
        occurrenceSeq: bindOcc1.occurrenceSeq,
        planRevision: bindOcc1.planRevision,
        jobId: 2104,
        deliveryKey: bindDeliveryKey,
        outcome: 'sent',
        occurredAt: now.toISOString(),
      });
      assert.equal(engine.getMemo(bindOcc1.id)?.status, 'active');
      assert.equal(warnings.at(-1)?.payload.reason, 'wechat_job_id_mismatch');

      now = new Date('2026-12-21T16:02:00+08:00');
      harness.setJobStatusHandler(async (query) => {
        if (query.memoId === bindOcc1.id) {
          return {
            found: true,
            status: 'queued',
            jobId: 2104,
            memoId: bindOcc1.id,
            planId: bindPlan.plan.id,
            occurrenceSeq: bindOcc1.occurrenceSeq,
            planRevision: bindOcc1.planRevision,
            deliveryKey: bindDeliveryKey,
            roomKey: bindOcc1.roomKey,
          };
        }
        return { found: false };
      });
      const bindTick = await engine.tick();
      const bindTickRes = bindTick.results.find((r) => r.memoId === bindOcc1.id);
      assert.equal(bindTickRes?.action, 'queued');
      assert.equal(bindNudgeCalls, 1);
      const boundMemo = engine.getMemo(bindOcc1.id)!;
      assert.equal(boundMemo.wechatJobId, 2104);
      assert.equal(boundMemo.deliveryStatus, 'queued');
      assert.equal(boundMemo.metadata.pendingDispatch, null);

      await engine.handleDeliveryOutcome({
        memoId: bindOcc1.id,
        planId: bindPlan.plan.id,
        occurrenceSeq: bindOcc1.occurrenceSeq,
        planRevision: bindOcc1.planRevision,
        jobId: 2104,
        deliveryKey: bindDeliveryKey,
        roomKey: bindOcc1.roomKey,
        outcome: 'sent',
        occurredAt: now.toISOString(),
      });
      assert.equal(engine.getMemo(bindOcc1.id)?.status, 'fired');
      assert.equal(engine.store.getActiveOccurrenceForPlan(bindPlan.plan.id)?.occurrenceSeq, 2);

      const expiredPlan = engine.createPlan({
        roomKey: 'wechat:p0b4-expired@chatroom',
        targetChatId: 'p0b4-expired@chatroom',
        title: '二次重排响应丢失后过期对账',
        basis: '每天 17:00 提醒家庭群收衣服',
        scheduleKind: 'daily',
        timeMode: 'exact',
        timezone: 'Asia/Shanghai',
        rule: { targetLocal: '17:00', graceMinutes: 15 },
      });
      const expOcc1 = expiredPlan.occurrence!;
      const expDeliveryKey = `plan:${expiredPlan.plan.id}:occ:${expOcc1.occurrenceSeq}:rev:${expOcc1.planRevision}`;
      let expAttempt = 0;
      harness.setNudgeHandler(async (input) => {
        if (input.memoId === expOcc1.id) {
          expAttempt += 1;
          if (expAttempt === 1) {
            return { status: 'queued', jobId: 3103 };
          }
          throw new Error('simulated_drop_before_mark_queued_for_3104');
        }
        return { status: 'skipped', detail: 'chat_paused' };
      });

      now = new Date('2026-12-21T17:00:00+08:00');
      await engine.tick();
      assert.equal(engine.getMemo(expOcc1.id)?.wechatJobId, 3103);

      await engine.handleDeliveryOutcome({
        memoId: expOcc1.id,
        planId: expiredPlan.plan.id,
        occurrenceSeq: expOcc1.occurrenceSeq,
        planRevision: expOcc1.planRevision,
        jobId: 3103,
        deliveryKey: expDeliveryKey,
        roomKey: expOcc1.roomKey,
        outcome: 'skipped',
        reasonCode: 'chat_paused',
        detail: 'chat_paused',
        occurredAt: now.toISOString(),
      });
      assert.equal(engine.getMemo(expOcc1.id)?.wechatJobId, null);
      assert.deepEqual(engine.getMemo(expOcc1.id)?.metadata.releasedWechatJobIds, [3103]);

      now = new Date('2026-12-21T17:02:00+08:00');
      await engine.tick();
      assert.equal(expAttempt, 2);
      const afterSecondDrop = engine.getMemo(expOcc1.id)!;
      assert.equal(afterSecondDrop.wechatJobId, null);
      assert.deepEqual(afterSecondDrop.metadata.releasedWechatJobIds, [3103]);
      assert.ok(afterSecondDrop.metadata.pendingDispatch);

      now = new Date('2026-12-21T17:20:00+08:00');
      harness.setJobStatusHandler(async (query) => {
        if (query.memoId === expOcc1.id) {
          return {
            found: true,
            status: 'cancelled',
            jobId: 3104,
            memoId: expOcc1.id,
            planId: expiredPlan.plan.id,
            occurrenceSeq: expOcc1.occurrenceSeq,
            planRevision: expOcc1.planRevision,
            deliveryKey: expDeliveryKey,
            roomKey: expOcc1.roomKey,
            detail: 'memo_expired',
          };
        }
        return { found: false };
      });
      const expReconcileTick = await engine.tick();
      const expRes = expReconcileTick.results.find((r) => r.memoId === expOcc1.id);
      assert.equal(expRes?.action, 'expired');
      assert.equal(expAttempt, 2);
      const settledExpOcc1 = engine.getMemo(expOcc1.id)!;
      assert.equal(settledExpOcc1.status, 'expired');
      assert.equal(settledExpOcc1.metadata.pendingDispatch, null);
      const expOcc2 = engine.store.getActiveOccurrenceForPlan(expiredPlan.plan.id)!;
      assert.equal(expOcc2.occurrenceSeq, 2);
      assert.equal(expOcc2.metadata.occurrenceLocalDate, '2026-12-22');
      assert.equal(expOcc2.metadata.pendingDispatch, undefined);

      const absentPlan = engine.createPlan({
        roomKey: 'wechat:p0b4-absent@chatroom',
        targetChatId: 'p0b4-absent@chatroom',
        title: '远端确认不存在时清理 pendingDispatch',
        basis: '每天 18:00 提醒核对账单',
        scheduleKind: 'daily',
        timeMode: 'exact',
        timezone: 'Asia/Shanghai',
        rule: { targetLocal: '18:00', graceMinutes: 15 },
      });
      const absentOcc1 = absentPlan.occurrence!;
      harness.setNudgeHandler(async () => ({ status: 'failed', detail: 'network_down' }));
      now = new Date('2026-12-21T18:00:00+08:00');
      await engine.tick();
      assert.ok(engine.getMemo(absentOcc1.id)?.metadata.pendingDispatch);

      now = new Date('2026-12-21T18:20:00+08:00');
      harness.setJobStatusHandler(async () => ({ found: false }));
      const absentTick = await engine.tick();
      assert.equal(absentTick.results.find((r) => r.memoId === absentOcc1.id)?.action, 'expired');
      assert.equal(engine.getMemo(absentOcc1.id)?.status, 'expired');
      assert.equal(engine.getMemo(absentOcc1.id)?.metadata.pendingDispatch, null);
      assert.equal(engine.store.getActiveOccurrenceForPlan(absentPlan.plan.id)?.occurrenceSeq, 2);
    } finally {
      harness.close();
    }
  });

  it('P0-B4 residual (Pass-7): ignores delayed async receipts for releasedWechatJobIds while pendingDispatch is active (and when idle) without clearing pendingDispatch or mutating schedule, while preserving active reconciliation P0-B3 recovery', async () => {
    const harness = createHarness();
    const warnings: Array<{ event: string; payload: Record<string, unknown> }> = [];
    const logger = {
      info: () => undefined,
      debug: () => undefined,
      error: () => undefined,
      warn: (event: unknown, payload?: unknown) => {
        warnings.push({
          event: String(event),
          payload: (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>,
        });
      },
    };

    try {
      let now = new Date('2026-12-21T15:50:00+08:00');
      const engine = new MemoEngine({
        hub: harness.hub,
        now: () => now,
        logger,
      });

      const skipPlan = engine.createPlan({
        roomKey: 'wechat:p0b4-pass7-skip@chatroom',
        targetChatId: 'p0b4-pass7-skip@chatroom',
        title: '家庭群下午收衣服',
        basis: '每天 16:00 提醒家庭群收衣服',
        scheduleKind: 'daily',
        timeMode: 'exact',
        timezone: 'Asia/Shanghai',
        rule: { targetLocal: '16:00', graceMinutes: 15 },
      });
      const skipOcc1 = skipPlan.occurrence!;
      const skipDeliveryKey = `plan:${skipPlan.plan.id}:occ:${skipOcc1.occurrenceSeq}:rev:${skipOcc1.planRevision}`;
      let skipAttempt = 0;
      harness.setNudgeHandler(async (input) => {
        if (input.memoId === skipOcc1.id) {
          skipAttempt += 1;
          if (skipAttempt === 1) {
            return { status: 'queued', jobId: 4103 };
          }
          throw new Error('simulated_http_drop_after_commit_4104');
        }
        return { status: 'skipped', detail: 'chat_paused' };
      });

      now = new Date('2026-12-21T16:00:00+08:00');
      await engine.tick();
      assert.equal(engine.getMemo(skipOcc1.id)?.wechatJobId, 4103);

      now = new Date('2026-12-21T16:10:30+08:00');
      harness.setJobStatusHandler(async (query) => {
        if (query.memoId === skipOcc1.id) {
          return {
            found: true,
            status: 'cancelled',
            jobId: 4103,
            memoId: skipOcc1.id,
            planId: skipPlan.plan.id,
            occurrenceSeq: skipOcc1.occurrenceSeq,
            planRevision: skipOcc1.planRevision,
            deliveryKey: skipDeliveryKey,
            roomKey: skipOcc1.roomKey,
            detail: 'chat_paused',
          };
        }
        return { found: false };
      });
      const activeUnbindTick = await engine.tick();
      assert.equal(activeUnbindTick.results.find((r) => r.memoId === skipOcc1.id)?.action, 'deferred');
      const afterActiveUnbind = engine.getMemo(skipOcc1.id)!;
      assert.equal(afterActiveUnbind.wechatJobId, null);
      assert.deepEqual(afterActiveUnbind.metadata.releasedWechatJobIds, [4103]);
      assert.equal(afterActiveUnbind.metadata.pendingDispatch, null);

      const idleNextCheckBeforeDup = afterActiveUnbind.nextCheckAt;
      await engine.handleDeliveryOutcome({
        memoId: skipOcc1.id,
        planId: skipPlan.plan.id,
        occurrenceSeq: skipOcc1.occurrenceSeq,
        planRevision: skipOcc1.planRevision,
        jobId: 4103,
        deliveryKey: skipDeliveryKey,
        roomKey: skipOcc1.roomKey,
        outcome: 'skipped',
        reasonCode: 'chat_paused',
        detail: 'chat_paused',
        occurredAt: '2026-12-21T16:00:05+08:00',
      });
      assert.equal(warnings.at(-1)?.payload.reason, 'stale_released_job_receipt_ignored');
      assert.equal(engine.getMemo(skipOcc1.id)?.nextCheckAt, idleNextCheckBeforeDup);

      now = new Date('2026-12-21T16:12:30+08:00');
      await engine.tick();
      assert.equal(skipAttempt, 2);
      const afterDrop4104 = engine.getMemo(skipOcc1.id)!;
      assert.equal(afterDrop4104.status, 'active');
      assert.equal(afterDrop4104.wechatJobId, null);
      assert.deepEqual(afterDrop4104.metadata.releasedWechatJobIds, [4103]);
      const expectedPendingToken = {
        deliveryKey: skipDeliveryKey,
        memoId: skipOcc1.id,
        planId: skipPlan.plan.id,
        occurrenceSeq: skipOcc1.occurrenceSeq,
        planRevision: skipOcc1.planRevision,
        roomKey: skipOcc1.roomKey,
      };
      assert.deepEqual(afterDrop4104.metadata.pendingDispatch, expectedPendingToken);
      const nextCheckBeforeStale = afterDrop4104.nextCheckAt;
      const reasonBeforeStale = afterDrop4104.reasonCode;
      const attemptCountBeforeStale = afterDrop4104.attemptCount;

      const stalePayloads: Array<Parameters<typeof engine.handleDeliveryOutcome>[0]> = [
        {
          memoId: skipOcc1.id,
          planId: skipPlan.plan.id,
          occurrenceSeq: skipOcc1.occurrenceSeq,
          planRevision: skipOcc1.planRevision,
          jobId: 4103,
          deliveryKey: skipDeliveryKey,
          roomKey: skipOcc1.roomKey,
          outcome: 'skipped',
          reasonCode: 'chat_paused',
          detail: 'chat_paused',
          occurredAt: '2026-12-21T16:00:05+08:00',
        },
        {
          memoId: skipOcc1.id,
          planId: skipPlan.plan.id,
          occurrenceSeq: skipOcc1.occurrenceSeq,
          planRevision: skipOcc1.planRevision,
          jobId: 4103,
          deliveryKey: skipDeliveryKey,
          roomKey: skipOcc1.roomKey,
          outcome: 'skipped',
          reasonCode: 'chat_paused',
          detail: 'chat_paused',
          occurredAt: '2026-12-21T16:20:00+08:00',
        },
        {
          memoId: skipOcc1.id,
          planId: skipPlan.plan.id,
          occurrenceSeq: skipOcc1.occurrenceSeq,
          planRevision: skipOcc1.planRevision,
          jobId: 4103,
          deliveryKey: skipDeliveryKey,
          roomKey: skipOcc1.roomKey,
          outcome: 'failed',
          reasonCode: 'wechat_prepare_failed',
          detail: 'wechat_prepare_failed',
          occurredAt: '2026-12-21T16:00:05+08:00',
        },
        {
          memoId: skipOcc1.id,
          planId: skipPlan.plan.id,
          occurrenceSeq: skipOcc1.occurrenceSeq,
          planRevision: skipOcc1.planRevision,
          jobId: 4103,
          deliveryKey: skipDeliveryKey,
          roomKey: skipOcc1.roomKey,
          outcome: 'failed',
          reasonCode: 'wechat_prepare_failed',
          detail: 'wechat_prepare_failed',
          occurredAt: '2026-12-21T16:20:00+08:00',
        },
        {
          memoId: skipOcc1.id,
          planId: skipPlan.plan.id,
          occurrenceSeq: skipOcc1.occurrenceSeq,
          planRevision: skipOcc1.planRevision,
          jobId: 4103,
          deliveryKey: skipDeliveryKey,
          roomKey: skipOcc1.roomKey,
          outcome: 'queued',
          occurredAt: '2026-12-21T16:00:01+08:00',
        },
        {
          memoId: skipOcc1.id,
          planId: skipPlan.plan.id,
          occurrenceSeq: skipOcc1.occurrenceSeq,
          planRevision: skipOcc1.planRevision,
          jobId: 4103,
          deliveryKey: skipDeliveryKey,
          roomKey: skipOcc1.roomKey,
          outcome: 'sent',
          occurredAt: '2026-12-21T16:20:00+08:00',
        },
      ];

      for (const stalePayload of stalePayloads) {
        await engine.handleDeliveryOutcome(stalePayload);
        assert.equal(warnings.at(-1)?.payload.reason, 'stale_released_job_receipt_ignored');
        const unchanged = engine.getMemo(skipOcc1.id)!;
        assert.equal(unchanged.status, 'active');
        assert.equal(unchanged.wechatJobId, null);
        assert.deepEqual(unchanged.metadata.pendingDispatch, expectedPendingToken);
        assert.equal(unchanged.nextCheckAt, nextCheckBeforeStale);
        assert.equal(unchanged.reasonCode, reasonBeforeStale);
        assert.equal(unchanged.attemptCount, attemptCountBeforeStale);
      }

      await engine.handleDeliveryOutcome({
        memoId: skipOcc1.id,
        planId: skipPlan.plan.id,
        occurrenceSeq: skipOcc1.occurrenceSeq,
        planRevision: skipOcc1.planRevision,
        jobId: null,
        deliveryKey: skipDeliveryKey,
        roomKey: skipOcc1.roomKey,
        outcome: 'skipped',
        reasonCode: 'chat_paused',
        occurredAt: '2026-12-21T16:00:05+08:00',
      });
      assert.equal(warnings.at(-1)?.payload.reason, 'wechat_job_id_mismatch');
      assert.deepEqual(engine.getMemo(skipOcc1.id)?.metadata.pendingDispatch, expectedPendingToken);

      await engine.handleDeliveryOutcome({
        memoId: skipOcc1.id,
        planId: skipPlan.plan.id,
        occurrenceSeq: skipOcc1.occurrenceSeq,
        planRevision: skipOcc1.planRevision,
        jobId: 0,
        deliveryKey: skipDeliveryKey,
        roomKey: skipOcc1.roomKey,
        outcome: 'skipped',
        reasonCode: 'chat_paused',
        occurredAt: '2026-12-21T16:00:05+08:00',
      });
      assert.equal(warnings.at(-1)?.payload.reason, 'wechat_job_id_mismatch');
      assert.deepEqual(engine.getMemo(skipOcc1.id)?.metadata.pendingDispatch, expectedPendingToken);

      now = new Date('2026-12-21T16:20:00+08:00');
      harness.setJobStatusHandler(async (query) => {
        if (query.memoId === skipOcc1.id) {
          return {
            found: true,
            status: 'cancelled',
            jobId: 4104,
            memoId: skipOcc1.id,
            planId: skipPlan.plan.id,
            occurrenceSeq: skipOcc1.occurrenceSeq,
            planRevision: skipOcc1.planRevision,
            deliveryKey: skipDeliveryKey,
            roomKey: skipOcc1.roomKey,
            detail: 'memo_expired',
          };
        }
        return { found: false };
      });
      const reconcile4104Tick = await engine.tick();
      assert.equal(
        reconcile4104Tick.results.find((r) => r.memoId === skipOcc1.id)?.action,
        'expired',
      );
      assert.equal(skipAttempt, 2);
      assert.equal(engine.getMemo(skipOcc1.id)?.status, 'expired');
      assert.equal(engine.getMemo(skipOcc1.id)?.metadata.pendingDispatch, null);
      assert.equal(engine.store.getActiveOccurrenceForPlan(skipPlan.plan.id)?.occurrenceSeq, 2);

      const failPlan = engine.createPlan({
        roomKey: 'wechat:p0b4-pass7-fail@chatroom',
        targetChatId: 'p0b4-pass7-fail@chatroom',
        title: '家庭群傍晚喝水',
        basis: '每天 17:00 提醒家庭群喝水',
        scheduleKind: 'daily',
        timeMode: 'exact',
        timezone: 'Asia/Shanghai',
        rule: { targetLocal: '17:00', graceMinutes: 15 },
      });
      const failOcc1 = failPlan.occurrence!;
      const failDeliveryKey = `plan:${failPlan.plan.id}:occ:${failOcc1.occurrenceSeq}:rev:${failOcc1.planRevision}`;
      let failAttempt = 0;
      harness.setNudgeHandler(async (input) => {
        if (input.memoId === failOcc1.id) {
          failAttempt += 1;
          if (failAttempt === 1) {
            return { status: 'queued', jobId: 4203 };
          }
          throw new Error('simulated_http_drop_after_commit_4204');
        }
        return { status: 'skipped', detail: 'chat_paused' };
      });

      now = new Date('2026-12-21T17:00:00+08:00');
      await engine.tick();
      assert.equal(engine.getMemo(failOcc1.id)?.wechatJobId, 4203);

      now = new Date('2026-12-21T17:10:30+08:00');
      harness.setJobStatusHandler(async (query) => {
        if (query.memoId === failOcc1.id) {
          return {
            found: true,
            status: 'failed',
            jobId: 4203,
            memoId: failOcc1.id,
            planId: failPlan.plan.id,
            occurrenceSeq: failOcc1.occurrenceSeq,
            planRevision: failOcc1.planRevision,
            deliveryKey: failDeliveryKey,
            roomKey: failOcc1.roomKey,
            detail: 'wechat_prepare_failed',
          };
        }
        return { found: false };
      });
      await engine.tick();
      assert.equal(engine.getMemo(failOcc1.id)?.wechatJobId, null);
      assert.deepEqual(engine.getMemo(failOcc1.id)?.metadata.releasedWechatJobIds, [4203]);

      now = new Date('2026-12-21T17:12:30+08:00');
      await engine.tick();
      assert.equal(failAttempt, 2);
      assert.ok(engine.getMemo(failOcc1.id)?.metadata.pendingDispatch);

      await engine.handleDeliveryOutcome({
        memoId: failOcc1.id,
        planId: failPlan.plan.id,
        occurrenceSeq: failOcc1.occurrenceSeq,
        planRevision: failOcc1.planRevision,
        jobId: 4203,
        deliveryKey: failDeliveryKey,
        roomKey: failOcc1.roomKey,
        outcome: 'failed',
        reasonCode: 'wechat_prepare_failed',
        detail: 'wechat_prepare_failed',
        occurredAt: '2026-12-21T17:00:10+08:00',
      });
      assert.equal(warnings.at(-1)?.payload.reason, 'stale_released_job_receipt_ignored');
      assert.ok(engine.getMemo(failOcc1.id)?.metadata.pendingDispatch);

      await engine.handleDeliveryOutcome({
        memoId: failOcc1.id,
        planId: failPlan.plan.id,
        occurrenceSeq: failOcc1.occurrenceSeq,
        planRevision: failOcc1.planRevision,
        jobId: 4204,
        deliveryKey: failDeliveryKey,
        roomKey: failOcc1.roomKey,
        outcome: 'sent',
        occurredAt: '2026-12-21T17:12:35+08:00',
      });
      assert.equal(engine.getMemo(failOcc1.id)?.status, 'fired');
      assert.equal(engine.getMemo(failOcc1.id)?.wechatJobId, 4204);
      assert.equal(engine.getMemo(failOcc1.id)?.metadata.pendingDispatch, null);
      assert.equal(engine.store.getActiveOccurrenceForPlan(failPlan.plan.id)?.occurrenceSeq, 2);

      const p0b3Plan = engine.createPlan({
        roomKey: 'wechat:p0b4-pass7-p0b3@chatroom',
        targetChatId: 'p0b4-pass7-p0b3@chatroom',
        title: '保留主动对账兜底',
        basis: '每天 18:00 提醒家庭群关窗',
        scheduleKind: 'daily',
        timeMode: 'exact',
        timezone: 'Asia/Shanghai',
        rule: { targetLocal: '18:00', graceMinutes: 15 },
      });
      const p0b3Occ1 = p0b3Plan.occurrence!;
      const p0b3DeliveryKey = `plan:${p0b3Plan.plan.id}:occ:${p0b3Occ1.occurrenceSeq}:rev:${p0b3Occ1.planRevision}`;
      let p0b3Attempt = 0;
      harness.setNudgeHandler(async (input) => {
        if (input.memoId === p0b3Occ1.id) {
          p0b3Attempt += 1;
          if (p0b3Attempt === 1) {
            return { status: 'queued', jobId: 4303 };
          }
          throw new Error('simulated_network_failure_before_wxarc_commit');
        }
        return { status: 'skipped', detail: 'chat_paused' };
      });

      now = new Date('2026-12-21T18:00:00+08:00');
      await engine.tick();
      assert.equal(engine.getMemo(p0b3Occ1.id)?.wechatJobId, 4303);

      await engine.handleDeliveryOutcome({
        memoId: p0b3Occ1.id,
        planId: p0b3Plan.plan.id,
        occurrenceSeq: p0b3Occ1.occurrenceSeq,
        planRevision: p0b3Occ1.planRevision,
        jobId: 4303,
        deliveryKey: p0b3DeliveryKey,
        roomKey: p0b3Occ1.roomKey,
        outcome: 'skipped',
        reasonCode: 'chat_paused',
        detail: 'chat_paused',
        occurredAt: now.toISOString(),
      });
      assert.equal(engine.getMemo(p0b3Occ1.id)?.wechatJobId, null);
      assert.deepEqual(engine.getMemo(p0b3Occ1.id)?.metadata.releasedWechatJobIds, [4303]);

      now = new Date('2026-12-21T18:02:00+08:00');
      await engine.tick();
      assert.equal(p0b3Attempt, 2);
      assert.ok(engine.getMemo(p0b3Occ1.id)?.metadata.pendingDispatch);

      await engine.handleDeliveryOutcome({
        memoId: p0b3Occ1.id,
        planId: p0b3Plan.plan.id,
        occurrenceSeq: p0b3Occ1.occurrenceSeq,
        planRevision: p0b3Occ1.planRevision,
        jobId: 4303,
        deliveryKey: p0b3DeliveryKey,
        roomKey: p0b3Occ1.roomKey,
        outcome: 'skipped',
        reasonCode: 'chat_paused',
        detail: 'chat_paused',
        occurredAt: '2026-12-21T18:00:05+08:00',
      });
      assert.equal(warnings.at(-1)?.payload.reason, 'stale_released_job_receipt_ignored');
      assert.ok(engine.getMemo(p0b3Occ1.id)?.metadata.pendingDispatch);

      now = new Date('2026-12-21T18:20:00+08:00');
      harness.setJobStatusHandler(async (query) => {
        if (query.memoId === p0b3Occ1.id) {
          return {
            found: true,
            status: 'cancelled',
            jobId: 4303,
            memoId: p0b3Occ1.id,
            planId: p0b3Plan.plan.id,
            occurrenceSeq: p0b3Occ1.occurrenceSeq,
            planRevision: p0b3Occ1.planRevision,
            deliveryKey: p0b3DeliveryKey,
            roomKey: p0b3Occ1.roomKey,
            detail: 'chat_paused',
          };
        }
        return { found: false };
      });
      const p0b3RecoverTick = await engine.tick();
      const p0b3Res = p0b3RecoverTick.results.find((r) => r.memoId === p0b3Occ1.id);
      assert.equal(p0b3Res?.action, 'expired');
      assert.equal(p0b3Res?.reason, 'chat_paused');
      assert.equal(engine.getMemo(p0b3Occ1.id)?.status, 'expired');
      assert.equal(engine.getMemo(p0b3Occ1.id)?.metadata.pendingDispatch, null);
      assert.equal(engine.store.getActiveOccurrenceForPlan(p0b3Plan.plan.id)?.occurrenceSeq, 2);
    } finally {
      harness.close();
    }
  });

  it('defers owner_session_busy cleanly without consecutiveErrors, clears pendingDispatch, preserves pendingCandidate, and delivers once idle', async () => {
    let now = new Date('2026-12-21T10:00:00+08:00');
    const harness = createHarness();
    let ownerBusy = true;
    let searchCalls = 0;

    try {
      const engine = new MemoEngine({
        hub: harness.hub,
        web: {
          async search() {
            searchCalls += 1;
            return {
              results: [
                {
                  title: 'Official Busy Release Note',
                  url: 'https://official.example.org/busy-release',
                  snippet: 'Official update ready while owner session was busy',
                  publishedAt: '2026-12-21T02:00:00.000Z',
                },
              ],
            };
          },
        },
        now: () => now,
        rng: () => 0.1,
        logger: createSilentLogger(),
      });

      const windowMemo = engine.createMemo({
        roomKey: 'wechat:wxid_owner',
        targetChatId: 'wxid_owner',
        kind: 'time_nudge',
        title: '午饭前拉伸',
        basis: '10:00 到 10:30 提醒我拉伸一下',
        windowStart: '2026-12-21T10:00:00+08:00',
        windowEnd: '2026-12-21T10:30:00+08:00',
        expiresAt: '2026-12-21T10:45:00+08:00',
        timeMode: 'window',
      });
      engine.store.updateMemoSchedule(windowMemo.id, {
        nextCheckAt: '2026-12-21T10:00:00+08:00',
        now,
      });

      const newsMemo = engine.createMemo({
        roomKey: 'wechat:wxid_owner',
        targetChatId: 'wxid_owner',
        kind: 'news_followup',
        title: '版本发布跟进',
        basis: '有官方 release 说明就告诉我',
        keywords: ['Busy', 'Release'],
        officialDomains: ['official.example.org'],
        acceptCriteria: '官方发布说明',
        expiresAt: '2026-12-22T10:00:00+08:00',
      });
      engine.store.updateMemoSchedule(newsMemo.id, {
        nextCheckAt: '2026-12-21T10:00:00+08:00',
        now,
      });

      harness.setNudgeHandler(async (input) => {
        if (ownerBusy) {
          return { status: 'skipped', detail: 'owner_session_busy' };
        }
        return {
          status: 'sent',
          sentAt: now.toISOString(),
          sessionId: input.targetSessionId ?? 'owner-session',
        };
      });

      const busyTick = await engine.tick();
      const windowBusyRes = busyTick.results.find((r) => r.memoId === windowMemo.id);
      const newsBusyRes = busyTick.results.find((r) => r.memoId === newsMemo.id);
      assert.equal(windowBusyRes?.action, 'deferred');
      assert.equal(windowBusyRes?.status, 'active');
      assert.equal(windowBusyRes?.reason, 'owner_session_busy');
      assert.equal(newsBusyRes?.action, 'deferred');
      assert.equal(newsBusyRes?.status, 'active');
      assert.equal(newsBusyRes?.reason, 'owner_session_busy');

      assert.equal(engine.asWatchSource().health?.().consecutiveErrors, 0);
      assert.equal(searchCalls, 1);

      const windowAfterBusy = engine.getMemo(windowMemo.id)!;
      assert.equal(windowAfterBusy.status, 'active');
      assert.equal(windowAfterBusy.reasonCode, 'owner_session_busy');
      assert.equal(windowAfterBusy.metadata.pendingDispatch, null);
      assert.equal(
        Date.parse(windowAfterBusy.nextCheckAt!) - now.getTime(),
        120_000,
      );

      const newsAfterBusy = engine.getMemo(newsMemo.id)!;
      assert.equal(newsAfterBusy.status, 'active');
      assert.equal(newsAfterBusy.reasonCode, 'owner_session_busy');
      assert.equal(newsAfterBusy.metadata.pendingDispatch, null);
      assert.equal(
        (newsAfterBusy.metadata.pendingCandidate as { url?: string } | null)?.url,
        'https://official.example.org/busy-release',
      );

      ownerBusy = false;
      now = new Date('2026-12-21T10:02:00+08:00');
      const retryTick = await engine.tick();
      const windowSentRes = retryTick.results.find((r) => r.memoId === windowMemo.id);
      const newsSentRes = retryTick.results.find((r) => r.memoId === newsMemo.id);
      assert.equal(windowSentRes?.action, 'fired');
      assert.equal(newsSentRes?.action, 'completed');
      assert.equal(searchCalls, 1);
      assert.equal(engine.getMemo(windowMemo.id)?.status, 'fired');
      assert.equal(engine.getMemo(windowMemo.id)?.deliveryStatus, 'sent');
      assert.equal(engine.getMemo(windowMemo.id)?.metadata.pendingDispatch, null);
      assert.equal(engine.getMemo(newsMemo.id)?.status, 'completed');
      assert.equal(engine.getMemo(newsMemo.id)?.deliveryStatus, 'sent');
      assert.equal(engine.getMemo(newsMemo.id)?.metadata.pendingDispatch, null);
      assert.equal(engine.asWatchSource().health?.().consecutiveErrors, 0);
    } finally {
      harness.close();
    }
  });

  it('settles direct sent from triggerMemoNudge once and advances recurring plan while forwarding per-eval AbortSignal', async () => {
    let now = new Date('2026-12-21T09:31:00+08:00');
    const harness = createHarness();
    const observedSignals: Array<AbortSignal | undefined> = [];
    let sendCalls = 0;

    try {
      const engine = new MemoEngine({
        hub: harness.hub,
        now: () => now,
        rng: () => 0.1,
        config: { memoEvalTimeoutMs: 80 },
        logger: createSilentLogger(),
      });

      const created = engine.createPlan({
        roomKey: 'wechat:wxid_owner',
        targetChatId: 'wxid_owner',
        title: '喝水',
        basis: '每天 09:31 提醒我喝水',
        scheduleKind: 'daily',
        timeMode: 'exact',
        timezone: 'Asia/Shanghai',
        rule: { targetLocal: '09:31', graceMinutes: 15 },
      });
      const occ1 = created.occurrence!;
      const sentIso = '2026-12-21T01:31:02.000Z';

      harness.setNudgeHandler(async (_input, signal) => {
        observedSignals.push(signal);
        sendCalls += 1;
        return {
          status: 'sent',
          sentAt: sentIso,
          sessionId: 'owner-session',
          detail: 'owner_busy_direct_sent',
        };
      });

      const firstTick = await engine.tick();
      const firstRes = firstTick.results.find((r) => r.memoId === occ1.id);
      assert.equal(firstRes?.action, 'fired');
      assert.equal(firstRes?.status, 'fired');
      assert.equal(sendCalls, 1);
      assert.ok(observedSignals[0] instanceof AbortSignal);
      assert.equal(observedSignals[0]?.aborted, false);

      const settledOcc1 = engine.getMemo(occ1.id)!;
      assert.equal(settledOcc1.status, 'fired');
      assert.equal(settledOcc1.deliveryStatus, 'sent');
      assert.equal(settledOcc1.metadata.pendingDispatch, null);

      const nextOcc = engine.store.getActiveOccurrenceForPlan(created.plan.id)!;
      assert.ok(nextOcc);
      assert.equal(nextOcc.occurrenceSeq, 2);
      assert.notEqual(nextOcc.id, occ1.id);
      assert.equal(engine.getPlan(created.plan.id)?.metadata.completedOccurrences, 1);

      now = new Date('2026-12-21T09:35:00+08:00');
      const followTick = await engine.tick();
      assert.equal(followTick.polled, 0);
      assert.equal(sendCalls, 1);
      assert.equal(engine.store.getActiveOccurrenceForPlan(created.plan.id)?.occurrenceSeq, 2);

      const timeoutMemo = engine.createMemo({
        roomKey: 'wechat:wxid_owner',
        targetChatId: 'wxid_owner',
        kind: 'time_nudge',
        title: '超时信号测试',
        basis: '测试评估超时 abort signal 传递',
        windowStart: '2026-12-21T09:35:00+08:00',
        windowEnd: '2026-12-21T10:00:00+08:00',
        expiresAt: '2026-12-21T10:15:00+08:00',
        timeMode: 'exact',
        targetAt: '2026-12-21T09:35:00+08:00',
      });
      let evalSignal: AbortSignal | undefined;
      harness.setNudgeHandler(
        (_input, signal) =>
          new Promise<WechatMemoNudgeResult>((resolve) => {
            evalSignal = signal;
            signal?.addEventListener(
              'abort',
              () => {
                resolve({ status: 'failed', detail: 'aborted' });
              },
              { once: true },
            );
          }),
      );

      const timeoutRes = await engine.checkNow(timeoutMemo.id);
      assert.equal(timeoutRes.action, 'deferred');
      assert.equal(timeoutRes.reason, 'evaluation_timeout');
      assert.ok(evalSignal instanceof AbortSignal);
      assert.equal(evalSignal?.aborted, true);
    } finally {
      harness.close();
    }
  });
});

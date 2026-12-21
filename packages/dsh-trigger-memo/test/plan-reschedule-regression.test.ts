import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { MemoEngine } from '../src/index.js';
import { resolveOccurrenceLocalDate } from '../src/plans.js';
import { createPlanTestHarness, createSilentLogger } from './helpers.js';

describe('Daily/Weekly Window Plan Rescheduling & Settled-Date Regression Suite', () => {
  it('schedules tomorrow on manual resume and auto-resume after a daily window sends in the same Shanghai window', async () => {
    const harness = createPlanTestHarness({
      nudgeHandler: async () => ({ status: 'sent' }),
    });
    try {
      let now = new Date('2026-12-21T09:00:00+08:00');
      const engine = new MemoEngine({
        hub: harness.hub,
        now: () => now,
        rng: () => 0,
        logger: createSilentLogger(),
      });

      const created = engine.createPlan({
        roomKey: 'wechat:wxid_owner',
        targetChatId: 'wxid_owner',
        title: '上午时段提醒',
        basis: '每天 10:00-12:00 提醒喝水',
        scheduleKind: 'daily',
        timeMode: 'window',
        timezone: 'Asia/Shanghai',
        rule: { windowStartLocal: '10:00', windowEndLocal: '12:00' },
      });
      const occ1 = created.occurrence!;
      assert.equal(occ1.metadata.occurrenceLocalDate, '2026-12-21');
      assert.equal(occ1.randomFireAt, '2026-12-21T02:01:05.000Z');

      now = new Date('2026-12-21T10:01:05+08:00');
      const firstTick = await engine.tick();
      assert.equal(firstTick.results.length, 1);
      assert.equal(firstTick.results[0].action, 'fired');
      assert.equal(harness.nudges.length, 1);
      assert.equal(engine.store.getMemo(occ1.id)?.status, 'fired');

      now = new Date('2026-12-21T10:15:00+08:00');
      const paused = engine.pausePlan(created.plan.id, {
        reason: '临时暂停',
        allowCrossRoom: true,
      });
      assert.equal(paused?.status, 'paused');
      assert.equal(engine.store.getActiveOccurrenceForPlan(created.plan.id), null);

      now = new Date('2026-12-21T10:20:00+08:00');
      const resumed = engine.resumePlan(created.plan.id, { allowCrossRoom: true });
      assert.equal(resumed?.status, 'active');
      const afterResume = engine.store.getActiveOccurrenceForPlan(created.plan.id)!;
      assert.equal(afterResume.metadata.occurrenceLocalDate, '2026-12-22');
      assert.equal(afterResume.windowStart, '2026-12-22T02:00:00.000Z');
      assert.equal(afterResume.windowEnd, '2026-12-22T04:00:00.000Z');

      now = new Date('2026-12-21T11:55:00+08:00');
      const sameDayTick = await engine.tick();
      assert.equal(sameDayTick.polled, 0);
      assert.equal(harness.nudges.length, 1);

      now = new Date('2026-12-21T10:25:00+08:00');
      engine.pausePlan(created.plan.id, {
        until: '2026-12-21T10:30:00+08:00',
        allowCrossRoom: true,
      });
      now = new Date('2026-12-21T10:31:00+08:00');
      const autoResumeTick = await engine.tick();
      assert.equal(autoResumeTick.polled, 0);
      assert.equal(harness.nudges.length, 1);
      const afterAutoResume = engine.store.getActiveOccurrenceForPlan(created.plan.id)!;
      assert.equal(afterAutoResume.metadata.occurrenceLocalDate, '2026-12-22');

      now = new Date('2026-12-22T10:02:00+08:00');
      const nextDayTick = await engine.tick();
      assert.equal(nextDayTick.results.length, 1);
      assert.equal(nextDayTick.results[0].action, 'fired');
      assert.equal(harness.nudges.length, 2);
      assert.equal(
        engine.store.getActiveOccurrenceForPlan(created.plan.id)?.metadata.occurrenceLocalDate,
        '2026-12-23',
      );
    } finally {
      harness.close();
    }
  });

  it('advances weekly window plan to the next eligible weekday on resume after sending today', async () => {
    const harness = createPlanTestHarness({
      nudgeHandler: async () => ({ status: 'sent' }),
    });
    try {
      let now = new Date('2026-12-21T09:00:00+08:00');
      const engine = new MemoEngine({
        hub: harness.hub,
        now: () => now,
        rng: () => 0,
        logger: createSilentLogger(),
      });

      const weekly = engine.createPlan({
        roomKey: 'wechat:wxid_owner',
        targetChatId: 'wxid_owner',
        title: '周一三五复盘',
        basis: '每周一三五 10:00-12:00 复盘',
        scheduleKind: 'weekly',
        timeMode: 'window',
        timezone: 'Asia/Shanghai',
        rule: { windowStartLocal: '10:00', windowEndLocal: '12:00', weekdays: [1, 3, 5] },
      });
      assert.equal(weekly.occurrence?.metadata.occurrenceLocalDate, '2026-12-21');

      now = new Date('2026-12-21T10:01:05+08:00');
      await engine.tick();
      assert.equal(harness.nudges.length, 1);

      now = new Date('2026-12-21T10:15:00+08:00');
      engine.pausePlan(weekly.plan.id, { allowCrossRoom: true });

      now = new Date('2026-12-21T10:20:00+08:00');
      engine.resumePlan(weekly.plan.id, { allowCrossRoom: true });
      const nextOcc = engine.store.getActiveOccurrenceForPlan(weekly.plan.id)!;
      assert.equal(nextOcc.metadata.occurrenceLocalDate, '2026-12-23');

      now = new Date('2026-12-21T11:50:00+08:00');
      await engine.tick();
      assert.equal(harness.nudges.length, 1);
    } finally {
      harness.close();
    }
  });

  it('still schedules today when paused and resumed without having sent (both untouched and queued-unconfirmed)', async () => {
    const harness = createPlanTestHarness({
      nudgeHandler: async () => ({ status: 'sent' }),
    });
    try {
      let now = new Date('2026-12-21T09:00:00+08:00');
      const engine = new MemoEngine({
        hub: harness.hub,
        now: () => now,
        rng: () => 0.8,
        logger: createSilentLogger(),
      });

      const unsent = engine.createPlan({
        roomKey: 'wechat:wxid_owner',
        targetChatId: 'wxid_owner',
        title: '未发送暂停测试',
        basis: '每天 10:00-12:00 提醒',
        scheduleKind: 'daily',
        timeMode: 'window',
        timezone: 'Asia/Shanghai',
        rule: { windowStartLocal: '10:00', windowEndLocal: '12:00' },
      });
      assert.equal(unsent.occurrence?.metadata.occurrenceLocalDate, '2026-12-21');

      now = new Date('2026-12-21T10:15:00+08:00');
      engine.pausePlan(unsent.plan.id, { reason: '暂时外出', allowCrossRoom: true });

      now = new Date('2026-12-21T10:20:00+08:00');
      engine.resumePlan(unsent.plan.id, { allowCrossRoom: true });
      const resumedToday = engine.store.getActiveOccurrenceForPlan(unsent.plan.id)!;
      assert.equal(resumedToday.metadata.occurrenceLocalDate, '2026-12-21');
      assert.ok(Date.parse(resumedToday.randomFireAt!) >= now.getTime());
      assert.ok(Date.parse(resumedToday.randomFireAt!) < Date.parse('2026-12-21T12:00:00+08:00'));

      now = new Date(Date.parse(resumedToday.randomFireAt!) + 1_000);
      await engine.tick();
      assert.equal(harness.nudges.length, 1);

      let jobSeq = 500;
      harness.setNudgeHandler(async () => ({ status: 'queued', jobId: ++jobSeq }));
      now = new Date('2026-12-21T09:00:00+08:00');
      const engineQueued = new MemoEngine({
        hub: harness.hub,
        now: () => now,
        rng: () => 0,
        logger: createSilentLogger(),
      });
      const queuedPlan = engineQueued.createPlan({
        roomKey: 'wechat:queued-unsent@chatroom',
        targetChatId: 'queued-unsent@chatroom',
        title: '排队未发出暂停',
        basis: '每天 10:00-12:00 提醒',
        scheduleKind: 'daily',
        timeMode: 'window',
        timezone: 'Asia/Shanghai',
        rule: { windowStartLocal: '10:00', windowEndLocal: '12:00' },
      });

      now = new Date('2026-12-21T10:01:05+08:00');
      const queuedTick = await engineQueued.tick();
      assert.equal(queuedTick.results[0].action, 'queued');

      now = new Date('2026-12-21T10:05:00+08:00');
      engineQueued.pausePlan(queuedPlan.plan.id, { allowCrossRoom: true });
      assert.equal(engineQueued.store.getMemo(queuedPlan.occurrence!.id)?.status, 'torn');

      now = new Date('2026-12-21T10:10:00+08:00');
      engineQueued.resumePlan(queuedPlan.plan.id, { allowCrossRoom: true });
      const resumedQueued = engineQueued.store.getActiveOccurrenceForPlan(queuedPlan.plan.id)!;
      assert.equal(resumedQueued.metadata.occurrenceLocalDate, '2026-12-21');
    } finally {
      harness.close();
    }
  });

  it('covers similar rescheduling paths: reanchor, rule update, stranded reconcile, inconsistent active resume, and early forceSend exact plan', async () => {
    const harness = createPlanTestHarness({
      nudgeHandler: async () => ({ status: 'sent' }),
    });
    try {
      let now = new Date('2026-12-21T09:00:00+08:00');
      const engine = new MemoEngine({
        hub: harness.hub,
        now: () => now,
        rng: () => 0,
        logger: createSilentLogger(),
      });

      const plan = engine.createPlan({
        roomKey: 'wechat:wxid_owner',
        targetChatId: 'wxid_owner',
        title: '重排路径测试',
        basis: '每天 10:00-12:00 打卡',
        scheduleKind: 'daily',
        timeMode: 'window',
        timezone: 'Asia/Shanghai',
        rule: { windowStartLocal: '10:00', windowEndLocal: '12:00' },
      });

      now = new Date('2026-12-21T10:01:05+08:00');
      await engine.tick();
      assert.equal(harness.nudges.length, 1);

      now = new Date('2026-12-21T10:20:00+08:00');
      const reanchored = engine.updatePlanSchedule(plan.plan.id, {
        action: 'reanchor',
        allowCrossRoom: true,
      });
      assert.equal(reanchored?.occurrence?.metadata.occurrenceLocalDate, '2026-12-22');

      const ruleUpdated = engine.store.updatePlanSchedule(plan.plan.id, {
        rule: { windowStartLocal: '10:00', windowEndLocal: '13:00' },
        allowCrossRoom: true,
        now,
        rng: () => 0,
      });
      assert.equal(ruleUpdated?.occurrence?.metadata.occurrenceLocalDate, '2026-12-22');
      assert.equal(ruleUpdated?.occurrence?.windowEnd, '2026-12-22T05:00:00.000Z');

      const occToStrand = engine.store.getActiveOccurrenceForPlan(plan.plan.id)!;
      harness.db.db
        .prepare("UPDATE memos SET status = 'torn', updated_at = ? WHERE id = ?")
        .run(now.toISOString(), occToStrand.id);
      assert.equal(engine.store.getActiveOccurrenceForPlan(plan.plan.id), null);

      const repaired = engine.reconcileActivePlans(now);
      assert.equal(repaired, 1);
      const reconciledOcc = engine.store.getActiveOccurrenceForPlan(plan.plan.id)!;
      assert.equal(reconciledOcc.metadata.occurrenceLocalDate, '2026-12-22');

      harness.db.db
        .prepare(
          `UPDATE memos
           SET metadata_json = json_set(metadata_json, '$.occurrenceLocalDate', '2026-12-21'),
               updated_at = ?
           WHERE id = ?`,
        )
        .run(now.toISOString(), reconciledOcc.id);
      engine.resumePlan(plan.plan.id, { allowCrossRoom: true });
      const repairedOnResume = engine.store.getActiveOccurrenceForPlan(plan.plan.id)!;
      assert.equal(repairedOnResume.metadata.occurrenceLocalDate, '2026-12-22');

      now = new Date('2026-12-21T09:00:00+08:00');
      const exactPlan = engine.createPlan({
        roomKey: 'wechat:exact-early@chatroom',
        targetChatId: 'exact-early@chatroom',
        title: '准点提前触发',
        basis: '每天 10:00 准点提醒',
        scheduleKind: 'daily',
        timeMode: 'exact',
        timezone: 'Asia/Shanghai',
        rule: { targetLocal: '10:00' },
      });
      now = new Date('2026-12-21T09:30:00+08:00');
      const forced = await engine.checkNow(exactPlan.occurrence!.id, { forceSend: true });
      assert.equal(forced.action, 'fired');

      now = new Date('2026-12-21T09:40:00+08:00');
      engine.pausePlan(exactPlan.plan.id, { allowCrossRoom: true });
      now = new Date('2026-12-21T09:45:00+08:00');
      engine.resumePlan(exactPlan.plan.id, { allowCrossRoom: true });
      assert.equal(
        engine.store.getActiveOccurrenceForPlan(exactPlan.plan.id)?.metadata.occurrenceLocalDate,
        '2026-12-22',
      );
    } finally {
      harness.close();
    }
  });

  it('blocks today on resume for completed (ignored), uncertain, expired, and legacy settled rows without lastTriggeredAt', async () => {
    let jobSeq = 200;
    const harness = createPlanTestHarness({
      nudgeHandler: async () => ({ status: 'queued', jobId: ++jobSeq }),
    });
    try {
      let now = new Date('2026-12-21T09:00:00+08:00');
      const engine = new MemoEngine({
        hub: harness.hub,
        now: () => now,
        rng: () => 0,
        logger: createSilentLogger(),
      });

      const makeWindowPlan = (roomKey: string) =>
        engine.createPlan({
          roomKey,
          targetChatId: roomKey.slice('wechat:'.length),
          title: '状态覆盖测试',
          basis: '每天 10:00-12:00 提醒',
          scheduleKind: 'daily',
          timeMode: 'window',
          timezone: 'Asia/Shanghai',
          rule: { windowStartLocal: '10:00', windowEndLocal: '12:00' },
        });

      const ignoredPlan = makeWindowPlan('wechat:ignored@chatroom');
      const uncertainPlan = makeWindowPlan('wechat:uncertain@chatroom');
      const expiredPlan = makeWindowPlan('wechat:expired@chatroom');
      const legacyPlan = makeWindowPlan('wechat:legacy@chatroom');

      now = new Date('2026-12-21T10:01:05+08:00');
      await engine.tick();

      const ignoredOcc = engine.store.getMemo(ignoredPlan.occurrence!.id)!;
      await engine.handleDeliveryOutcome({
        memoId: ignoredOcc.id,
        planId: ignoredPlan.plan.id,
        occurrenceSeq: ignoredOcc.occurrenceSeq,
        planRevision: ignoredOcc.planRevision,
        jobId: ignoredOcc.wechatJobId,
        roomKey: ignoredOcc.roomKey,
        outcome: 'ignored',
        reasonCode: 'already_addressed',
        occurredAt: now.toISOString(),
      });
      assert.equal(engine.getPlan(ignoredPlan.plan.id)?.lastTriggeredAt, null);

      const uncertainOcc = engine.store.getMemo(uncertainPlan.occurrence!.id)!;
      await engine.handleDeliveryOutcome({
        memoId: uncertainOcc.id,
        planId: uncertainPlan.plan.id,
        occurrenceSeq: uncertainOcc.occurrenceSeq,
        planRevision: uncertainOcc.planRevision,
        jobId: uncertainOcc.wechatJobId,
        roomKey: uncertainOcc.roomKey,
        outcome: 'uncertain',
        reasonCode: 'delivery_uncertain',
        occurredAt: now.toISOString(),
      });
      assert.equal(engine.getPlan(uncertainPlan.plan.id)?.lastTriggeredAt, null);

      const expiredOcc = engine.store.getMemo(expiredPlan.occurrence!.id)!;
      await engine.handleDeliveryOutcome({
        memoId: expiredOcc.id,
        planId: expiredPlan.plan.id,
        occurrenceSeq: expiredOcc.occurrenceSeq,
        planRevision: expiredOcc.planRevision,
        jobId: expiredOcc.wechatJobId,
        roomKey: expiredOcc.roomKey,
        outcome: 'skipped',
        reasonCode: 'draft_expired_unconfirmed',
        occurredAt: now.toISOString(),
      });
      assert.equal(engine.getPlan(expiredPlan.plan.id)?.lastTriggeredAt, null);

      const legacyOcc = engine.store.getMemo(legacyPlan.occurrence!.id)!;
      await engine.handleDeliveryOutcome({
        memoId: legacyOcc.id,
        planId: legacyPlan.plan.id,
        occurrenceSeq: legacyOcc.occurrenceSeq,
        planRevision: legacyOcc.planRevision,
        jobId: legacyOcc.wechatJobId,
        roomKey: legacyOcc.roomKey,
        outcome: 'sent',
        occurredAt: now.toISOString(),
      });
      harness.db.db
        .prepare("UPDATE memos SET metadata_json = '{}', updated_at = ? WHERE id = ?")
        .run(now.toISOString(), legacyOcc.id);
      assert.equal(
        resolveOccurrenceLocalDate(engine.store.getMemo(legacyOcc.id)!, 'Asia/Shanghai'),
        '2026-12-21',
      );

      for (const p of [ignoredPlan.plan, uncertainPlan.plan, expiredPlan.plan, legacyPlan.plan]) {
        now = new Date('2026-12-21T10:15:00+08:00');
        engine.pausePlan(p.id, { allowCrossRoom: true });
        now = new Date('2026-12-21T10:20:00+08:00');
        engine.resumePlan(p.id, { allowCrossRoom: true });
        const next = engine.store.getActiveOccurrenceForPlan(p.id)!;
        assert.equal(next.metadata.occurrenceLocalDate, '2026-12-22');
      }
    } finally {
      harness.close();
    }
  });

  it('handles cross-day windows and delayed cross-day receipts without misjudging via global lastTriggeredAt', async () => {
    const harness = createPlanTestHarness({
      nudgeHandler: async () => ({ status: 'sent' }),
    });
    try {
      let now = new Date('2026-12-21T22:00:00+08:00');
      const engineBeforeMidnight = new MemoEngine({
        hub: harness.hub,
        now: () => now,
        rng: () => 0,
        logger: createSilentLogger(),
      });

      const crossBefore = engineBeforeMidnight.createPlan({
        roomKey: 'wechat:wxid_owner',
        targetChatId: 'wxid_owner',
        title: '夜间跨日窗-零点前发',
        basis: '每天 23:00-02:00 提醒',
        scheduleKind: 'daily',
        timeMode: 'window',
        timezone: 'Asia/Shanghai',
        rule: { windowStartLocal: '23:00', windowEndLocal: '02:00' },
      });
      assert.equal(crossBefore.occurrence?.metadata.occurrenceLocalDate, '2026-12-21');

      now = new Date('2026-12-21T23:05:00+08:00');
      await engineBeforeMidnight.tick();
      assert.equal(engineBeforeMidnight.store.getMemo(crossBefore.occurrence!.id)?.status, 'fired');

      now = new Date('2026-12-21T23:15:00+08:00');
      engineBeforeMidnight.pausePlan(crossBefore.plan.id, { allowCrossRoom: true });
      now = new Date('2026-12-21T23:20:00+08:00');
      engineBeforeMidnight.resumePlan(crossBefore.plan.id, { allowCrossRoom: true });
      assert.equal(
        engineBeforeMidnight.store.getActiveOccurrenceForPlan(crossBefore.plan.id)?.metadata
          .occurrenceLocalDate,
        '2026-12-22',
      );

      now = new Date('2026-12-21T22:00:00+08:00');
      const engineAfterMidnight = new MemoEngine({
        hub: harness.hub,
        now: () => now,
        rng: () => 0.7,
        logger: createSilentLogger(),
      });
      const crossAfter = engineAfterMidnight.createPlan({
        roomKey: 'wechat:wxid_owner',
        targetChatId: 'wxid_owner',
        title: '夜间跨日窗-零点后发',
        basis: '每天 23:00-02:00 提醒',
        scheduleKind: 'daily',
        timeMode: 'window',
        timezone: 'Asia/Shanghai',
        rule: { windowStartLocal: '23:00', windowEndLocal: '02:00' },
      });
      const afterOcc1 = crossAfter.occurrence!;
      assert.equal(afterOcc1.metadata.occurrenceLocalDate, '2026-12-21');
      assert.ok(Date.parse(afterOcc1.randomFireAt!) >= Date.parse('2026-12-22T00:00:00+08:00'));

      now = new Date(Date.parse(afterOcc1.randomFireAt!) + 1_000);
      await engineAfterMidnight.tick();
      assert.equal(engineAfterMidnight.store.getMemo(afterOcc1.id)?.status, 'fired');
      const lastTrig = engineAfterMidnight.getPlan(crossAfter.plan.id)?.lastTriggeredAt;
      assert.ok(lastTrig && Date.parse(lastTrig) >= Date.parse('2026-12-22T00:00:00+08:00'));

      now = new Date(now.getTime() + 5 * 60_000);
      engineAfterMidnight.pausePlan(crossAfter.plan.id, { allowCrossRoom: true });
      now = new Date(now.getTime() + 5 * 60_000);
      engineAfterMidnight.resumePlan(crossAfter.plan.id, { allowCrossRoom: true });
      const resumedTonight = engineAfterMidnight.store.getActiveOccurrenceForPlan(
        crossAfter.plan.id,
      )!;
      assert.equal(resumedTonight.metadata.occurrenceLocalDate, '2026-12-22');

      let delayedJobSeq = 700;
      harness.setNudgeHandler(async () => ({ status: 'queued', jobId: ++delayedJobSeq }));
      now = new Date('2026-12-21T09:00:00+08:00');
      const engineDelayed = new MemoEngine({
        hub: harness.hub,
        now: () => now,
        rng: () => 0,
        logger: createSilentLogger(),
      });
      const delayedPlan = engineDelayed.createPlan({
        roomKey: 'wechat:delayed-receipt@chatroom',
        targetChatId: 'delayed-receipt@chatroom',
        title: '跨日延迟回执',
        basis: '每天 10:00-12:00 提醒',
        scheduleKind: 'daily',
        timeMode: 'window',
        timezone: 'Asia/Shanghai',
        rule: { windowStartLocal: '10:00', windowEndLocal: '12:00' },
      });
      now = new Date('2026-12-21T10:01:05+08:00');
      await engineDelayed.tick();
      const delayedOcc1 = engineDelayed.store.getMemo(delayedPlan.occurrence!.id)!;

      now = new Date('2026-12-22T10:05:00+08:00');
      await engineDelayed.handleDeliveryOutcome({
        memoId: delayedOcc1.id,
        planId: delayedPlan.plan.id,
        occurrenceSeq: delayedOcc1.occurrenceSeq,
        planRevision: delayedOcc1.planRevision,
        jobId: delayedOcc1.wechatJobId,
        roomKey: delayedOcc1.roomKey,
        outcome: 'sent',
        occurredAt: now.toISOString(),
      });
      assert.equal(
        engineDelayed.getPlan(delayedPlan.plan.id)?.lastTriggeredAt,
        '2026-12-22T02:05:00.000Z',
      );
      assert.equal(
        engineDelayed.store.getActiveOccurrenceForPlan(delayedPlan.plan.id)?.metadata
          .occurrenceLocalDate,
        '2026-12-22',
      );

      now = new Date('2026-12-22T10:10:00+08:00');
      engineDelayed.pausePlan(delayedPlan.plan.id, { allowCrossRoom: true });
      now = new Date('2026-12-22T10:15:00+08:00');
      engineDelayed.resumePlan(delayedPlan.plan.id, { allowCrossRoom: true });
      assert.equal(
        engineDelayed.store.getActiveOccurrenceForPlan(delayedPlan.plan.id)?.metadata
          .occurrenceLocalDate,
        '2026-12-22',
      );
    } finally {
      harness.close();
    }
  });

  it('enforces maxOccurrences and untilAt limits without resending today on pause/resume or rule update', async () => {
    const harness = createPlanTestHarness({
      nudgeHandler: async () => ({ status: 'sent' }),
    });
    try {
      let now = new Date('2026-12-21T09:00:00+08:00');
      const engine = new MemoEngine({
        hub: harness.hub,
        now: () => now,
        rng: () => 0,
        logger: createSilentLogger(),
      });

      const capped = engine.createPlan({
        roomKey: 'wechat:wxid_owner',
        targetChatId: 'wxid_owner',
        title: '两次上限窗口计划',
        basis: '每天 10:00-12:00 提醒，最多两次',
        scheduleKind: 'daily',
        timeMode: 'window',
        timezone: 'Asia/Shanghai',
        rule: { windowStartLocal: '10:00', windowEndLocal: '12:00', maxOccurrences: 2 },
      });

      now = new Date('2026-12-21T10:01:05+08:00');
      await engine.tick();
      assert.equal(engine.getPlan(capped.plan.id)?.metadata.completedOccurrences, 1);

      now = new Date('2026-12-21T10:15:00+08:00');
      engine.pausePlan(capped.plan.id, { allowCrossRoom: true });
      now = new Date('2026-12-21T10:20:00+08:00');
      engine.resumePlan(capped.plan.id, { allowCrossRoom: true });
      assert.equal(engine.getPlan(capped.plan.id)?.status, 'active');
      assert.equal(engine.getPlan(capped.plan.id)?.metadata.completedOccurrences, 1);
      assert.equal(
        engine.store.getActiveOccurrenceForPlan(capped.plan.id)?.metadata.occurrenceLocalDate,
        '2026-12-22',
      );

      now = new Date('2026-12-22T10:02:00+08:00');
      await engine.tick();
      assert.equal(engine.getPlan(capped.plan.id)?.status, 'ended');
      assert.equal(engine.getPlan(capped.plan.id)?.metadata.completedOccurrences, 2);
      assert.equal(engine.store.getActiveOccurrenceForPlan(capped.plan.id), null);
      assert.equal(harness.nudges.length, 2);

      now = new Date('2026-12-21T09:00:00+08:00');
      const boundedUntil = engine.createPlan({
        roomKey: 'wechat:until-bound@chatroom',
        targetChatId: 'until-bound@chatroom',
        title: '截止时间上限测试',
        basis: '每天 10:00-12:00 提醒',
        scheduleKind: 'daily',
        timeMode: 'window',
        timezone: 'Asia/Shanghai',
        rule: {
          windowStartLocal: '10:00',
          windowEndLocal: '12:00',
          untilAt: '2026-12-22T23:59:59+08:00',
        },
      });
      now = new Date('2026-12-21T10:01:05+08:00');
      await engine.tick();

      now = new Date('2026-12-21T10:15:00+08:00');
      engine.pausePlan(boundedUntil.plan.id, { allowCrossRoom: true });
      engine.store.updatePlanSchedule(boundedUntil.plan.id, {
        rule: {
          windowStartLocal: '10:00',
          windowEndLocal: '12:00',
          untilAt: '2026-12-21T23:59:59+08:00',
        },
        allowCrossRoom: true,
        now,
      });

      now = new Date('2026-12-21T10:20:00+08:00');
      const endedOnResume = engine.resumePlan(boundedUntil.plan.id, { allowCrossRoom: true });
      assert.equal(endedOnResume?.status, 'ended');
      assert.equal(engine.store.getActiveOccurrenceForPlan(boundedUntil.plan.id), null);

      now = new Date('2026-12-21T09:00:00+08:00');
      const loweredCap = engine.createPlan({
        roomKey: 'wechat:lower-cap@chatroom',
        targetChatId: 'lower-cap@chatroom',
        title: '调低次数上限测试',
        basis: '每天 10:00-12:00 提醒',
        scheduleKind: 'daily',
        timeMode: 'window',
        timezone: 'Asia/Shanghai',
        rule: { windowStartLocal: '10:00', windowEndLocal: '12:00', maxOccurrences: 3 },
      });
      now = new Date('2026-12-21T10:01:05+08:00');
      await engine.tick();

      now = new Date('2026-12-21T10:20:00+08:00');
      const updatedToCap = engine.store.updatePlanSchedule(loweredCap.plan.id, {
        rule: { windowStartLocal: '10:00', windowEndLocal: '12:00', maxOccurrences: 1 },
        allowCrossRoom: true,
        now,
      });
      assert.equal(updatedToCap?.plan.status, 'ended');
      assert.equal(updatedToCap?.occurrence, null);
    } finally {
      harness.close();
    }
  });

  it('keeps interval plans unaffected on same-day pause/resume, reanchor, and reconcile while honoring future skip facts on recordPlanDone', async () => {
    const harness = createPlanTestHarness({
      nudgeHandler: async () => ({ status: 'sent' }),
    });
    try {
      let now = new Date('2026-12-21T09:00:00+08:00');
      const engine = new MemoEngine({
        hub: harness.hub,
        now: () => now,
        logger: createSilentLogger(),
      });

      const interval = engine.createPlan({
        roomKey: 'wechat:wxid_owner',
        targetChatId: 'wxid_owner',
        title: '每小时喝水',
        basis: '每 60 分钟提醒喝水',
        scheduleKind: 'interval',
        timezone: 'Asia/Shanghai',
        rule: { everyMinutes: 60, activeStartLocal: '09:00', activeEndLocal: '21:30' },
      });
      assert.equal(interval.occurrence?.targetAt, '2026-12-21T02:00:00.000Z');

      now = new Date('2026-12-21T10:00:00+08:00');
      await engine.tick();
      assert.equal(harness.nudges.length, 1);

      now = new Date('2026-12-21T10:15:00+08:00');
      engine.pausePlan(interval.plan.id, { allowCrossRoom: true });

      now = new Date('2026-12-21T10:20:00+08:00');
      engine.resumePlan(interval.plan.id, { allowCrossRoom: true });
      const resumedInterval = engine.store.getActiveOccurrenceForPlan(interval.plan.id)!;
      assert.equal(resumedInterval.metadata.occurrenceLocalDate, '2026-12-21');
      assert.equal(resumedInterval.targetAt, '2026-12-21T03:20:00.000Z');

      now = new Date('2026-12-21T10:30:00+08:00');
      const reanchored = engine.updatePlanSchedule(interval.plan.id, {
        action: 'reanchor',
        allowCrossRoom: true,
      });
      assert.equal(reanchored?.occurrence?.metadata.occurrenceLocalDate, '2026-12-21');
      assert.equal(reanchored?.occurrence?.targetAt, '2026-12-21T03:30:00.000Z');

      harness.db.db
        .prepare("UPDATE memos SET status = 'torn', updated_at = ? WHERE id = ?")
        .run(now.toISOString(), reanchored!.occurrence!.id);
      assert.equal(engine.reconcileActivePlans(now), 1);
      const reconciledInterval = engine.store.getActiveOccurrenceForPlan(interval.plan.id)!;
      assert.equal(reconciledInterval.metadata.occurrenceLocalDate, '2026-12-21');
      assert.equal(reconciledInterval.targetAt, '2026-12-21T03:30:00.000Z');

      engine.skipPlan(interval.plan.id, { date: '2026-12-22', allowCrossRoom: true });
      now = new Date('2026-12-21T21:00:00+08:00');
      const doneLate = engine.recordPlanDone(interval.plan.id, { allowCrossRoom: true });
      assert.equal(doneLate?.occurrence?.metadata.occurrenceLocalDate, '2026-12-23');
      assert.equal(doneLate?.occurrence?.targetAt, '2026-12-23T01:00:00.000Z');
    } finally {
      harness.close();
    }
  });

  it('handles DST fall-back midnight cutoff, mismatched metadata date, and corrupt metadata_json without throwing', async () => {
    const harness = createPlanTestHarness({
      nudgeHandler: async () => ({ status: 'sent' }),
    });
    try {
      let now = new Date('2026-11-01T00:00:00-04:00');
      const engine = new MemoEngine({
        hub: harness.hub,
        now: () => now,
        rng: () => 0,
        logger: createSilentLogger(),
      });

      const dstPlan = engine.createPlan({
        roomKey: 'wechat:wxid_owner',
        targetChatId: 'wxid_owner',
        title: '夏令时回拨早期窗口',
        basis: '每天 00:15-00:45 提醒',
        scheduleKind: 'daily',
        timeMode: 'window',
        timezone: 'America/New_York',
        rule: { windowStartLocal: '00:15', windowEndLocal: '00:45' },
      });
      const dstOcc1 = dstPlan.occurrence!;
      assert.equal(dstOcc1.metadata.occurrenceLocalDate, '2026-11-01');
      assert.equal(dstOcc1.windowStart, '2026-11-01T04:15:00.000Z');

      now = new Date('2026-11-01T00:20:00-04:00');
      await engine.tick();
      assert.equal(engine.store.getMemo(dstOcc1.id)?.status, 'fired');

      harness.db.db
        .prepare("UPDATE memos SET metadata_json = '{}', updated_at = ? WHERE id = ?")
        .run(now.toISOString(), dstOcc1.id);

      const storeInternal = engine.store as unknown as {
        getSettledLocalDates: (
          plan: NonNullable<ReturnType<typeof engine.getPlan>>,
          currentNow: Date,
          anchorDate?: Date,
        ) => Set<string>;
      };
      const lateNextDay = new Date('2026-11-02T23:50:00-05:00');
      const settledOver48h = storeInternal.getSettledLocalDates(
        engine.getPlan(dstPlan.plan.id)!,
        lateNextDay,
      );
      assert.equal(settledOver48h.has('2026-11-01'), true);

      now = new Date('2026-11-01T00:50:00-04:00');
      const repeatHourPlan = engine.createPlan({
        roomKey: 'wechat:dst-repeat@chatroom',
        targetChatId: 'dst-repeat@chatroom',
        title: '夏令时重复小时测试',
        basis: '每天 01:15-01:45 提醒',
        scheduleKind: 'daily',
        timeMode: 'window',
        timezone: 'America/New_York',
        rule: { windowStartLocal: '01:15', windowEndLocal: '01:45' },
      });
      now = new Date('2026-11-01T01:20:00-04:00');
      await engine.tick();
      assert.equal(engine.store.getMemo(repeatHourPlan.occurrence!.id)?.status, 'fired');

      now = new Date('2026-11-01T01:18:00-05:00');
      engine.pausePlan(repeatHourPlan.plan.id, { allowCrossRoom: true });
      now = new Date('2026-11-01T01:22:00-05:00');
      engine.resumePlan(repeatHourPlan.plan.id, { allowCrossRoom: true });
      assert.equal(
        engine.store.getActiveOccurrenceForPlan(repeatHourPlan.plan.id)?.metadata
          .occurrenceLocalDate,
        '2026-11-02',
      );

      now = new Date('2026-12-21T09:00:00+08:00');
      const mismatchPlan = engine.createPlan({
        roomKey: 'wechat:mismatch-meta@chatroom',
        targetChatId: 'mismatch-meta@chatroom',
        title: '元数据与时间列不一致',
        basis: '每天 10:00-12:00 提醒',
        scheduleKind: 'daily',
        timeMode: 'window',
        timezone: 'Asia/Shanghai',
        rule: { windowStartLocal: '10:00', windowEndLocal: '12:00' },
      });
      now = new Date('2026-12-21T10:01:05+08:00');
      await engine.tick();
      const mismatchOcc = mismatchPlan.occurrence!;
      harness.db.db
        .prepare(
          `UPDATE memos
           SET window_start = '2026-12-01T02:00:00.000Z',
               target_at = '2026-12-01T02:00:00.000Z',
               random_fire_at = '2026-12-01T02:01:05.000Z',
               created_at = '2026-12-01T01:00:00.000Z',
               metadata_json = '{"occurrenceLocalDate":" 2026-12-21 "}',
               updated_at = ?
           WHERE id = ?`,
        )
        .run(now.toISOString(), mismatchOcc.id);

      now = new Date('2026-12-21T10:15:00+08:00');
      engine.pausePlan(mismatchPlan.plan.id, { allowCrossRoom: true });
      now = new Date('2026-12-21T10:20:00+08:00');
      engine.resumePlan(mismatchPlan.plan.id, { allowCrossRoom: true });
      assert.equal(
        engine.store.getActiveOccurrenceForPlan(mismatchPlan.plan.id)?.metadata
          .occurrenceLocalDate,
        '2026-12-22',
      );

      now = new Date('2026-12-21T09:00:00+08:00');
      const corruptPlan = engine.createPlan({
        roomKey: 'wechat:corrupt-json@chatroom',
        targetChatId: 'corrupt-json@chatroom',
        title: '坏JSON旧行测试',
        basis: '每天 10:00-12:00 提醒',
        scheduleKind: 'daily',
        timeMode: 'window',
        timezone: 'Asia/Shanghai',
        rule: { windowStartLocal: '10:00', windowEndLocal: '12:00' },
      });
      now = new Date('2026-12-21T10:01:05+08:00');
      await engine.tick();
      const corruptOcc = corruptPlan.occurrence!;
      harness.db.db
        .prepare("UPDATE memos SET metadata_json = '{corrupt-json', updated_at = ? WHERE id = ?")
        .run(now.toISOString(), corruptOcc.id);

      const insertLegacySettled = harness.db.db.prepare(
        `INSERT INTO memos (
          id, kind, room_key, target_chat_id, source, title, basis,
          window_start, window_end, random_fire_at, status, metadata_json,
          plan_id, occurrence_seq, plan_revision, time_mode, target_at,
          created_at, updated_at
        ) VALUES (?, 'time_nudge', ?, ?, 'plan', '旧行', 'basis', ?, ?, ?, 'fired', ?, ?, ?, 1, 'window', NULL, ?, ?)`,
      );
      insertLegacySettled.run(
        'legacy-bad-json-old',
        'wechat:corrupt-json@chatroom',
        'corrupt-json@chatroom',
        '2026-12-01T02:00:00.000Z',
        '2026-12-01T04:00:00.000Z',
        '2026-12-01T02:01:05.000Z',
        '{broken',
        corruptPlan.plan.id,
        901,
        '2026-12-01T01:00:00.000Z',
        now.toISOString(),
      );
      insertLegacySettled.run(
        'legacy-array-json',
        'wechat:corrupt-json@chatroom',
        'corrupt-json@chatroom',
        '2026-12-02T02:00:00.000Z',
        '2026-12-02T04:00:00.000Z',
        '2026-12-02T02:01:05.000Z',
        '[]',
        corruptPlan.plan.id,
        902,
        '2026-12-02T01:00:00.000Z',
        now.toISOString(),
      );
      insertLegacySettled.run(
        'legacy-non-text-date',
        'wechat:corrupt-json@chatroom',
        'corrupt-json@chatroom',
        '2026-12-03T02:00:00.000Z',
        '2026-12-03T04:00:00.000Z',
        '2026-12-03T02:01:05.000Z',
        '{"occurrenceLocalDate":20261221}',
        corruptPlan.plan.id,
        903,
        '2026-12-03T01:00:00.000Z',
        now.toISOString(),
      );

      now = new Date('2026-12-21T10:15:00+08:00');
      engine.pausePlan(corruptPlan.plan.id, { allowCrossRoom: true });
      now = new Date('2026-12-21T10:20:00+08:00');
      engine.resumePlan(corruptPlan.plan.id, { allowCrossRoom: true });
      assert.equal(
        engine.store.getActiveOccurrenceForPlan(corruptPlan.plan.id)?.metadata
          .occurrenceLocalDate,
        '2026-12-22',
      );
    } finally {
      harness.close();
    }
  });
});

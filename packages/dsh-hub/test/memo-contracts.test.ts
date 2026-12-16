import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  HubMemoEngineLike,
  HubOwnerAlertInput,
  MemoDeliveryOutcomeInput,
  MemoDeliveryStatus,
  MemoPlanRecord,
  MemoRecord,
  WechatMemoJobStatusResult,
  WechatMemoNudgeResult,
  WechatSendInput,
  WechatSendMemoRef,
  WechatTransport,
} from '../src/contracts.js';
import { openHubDb } from '../src/db.js';
import { createDoorGuard } from '../src/guard.js';
import { createHubService } from '../src/service.js';

test('HubDb migrates legacy memos, dedupes active plan rows, enforces idx_memos_one_active_per_plan, and normalizes UTC timestamps', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hub-memo-mig-'));
  const stateDir = path.join(tmpDir, 'state');
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const dbPath = path.join(stateDir, 'state.sqlite');

  const legacy = new DatabaseSync(dbPath);
  legacy.exec(`
    CREATE TABLE memos (
      id                    TEXT PRIMARY KEY,
      kind                  TEXT NOT NULL CHECK (kind IN ('time_nudge', 'news_followup', 'long_watch')),
      room_key              TEXT NOT NULL,
      target_session_id     TEXT,
      target_chat_id        TEXT,
      source                TEXT NOT NULL DEFAULT 'manual',
      title                 TEXT NOT NULL DEFAULT '',
      basis                 TEXT NOT NULL,
      window_start          TEXT,
      window_end            TEXT,
      random_fire_at        TEXT,
      interval_hours        REAL,
      expires_at            TEXT,
      keywords_json         TEXT NOT NULL DEFAULT '[]',
      known_facts_json      TEXT NOT NULL DEFAULT '[]',
      accept_criteria       TEXT,
      official_domains_json TEXT NOT NULL DEFAULT '[]',
      status                TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'fired', 'torn', 'completed', 'expired')),
      last_checked_at       TEXT,
      next_check_at         TEXT,
      notify_wechat_chat_id TEXT,
      result_summary        TEXT,
      metadata_json         TEXT NOT NULL DEFAULT '{}',
      plan_id               TEXT,
      occurrence_seq        INTEGER,
      target_at             TEXT,
      created_at            TEXT NOT NULL,
      updated_at            TEXT NOT NULL
    ) STRICT;
    CREATE TABLE proactive_budget (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      room_key     TEXT NOT NULL,
      channel      TEXT NOT NULL DEFAULT 'wechat',
      memo_id      TEXT,
      sent_at      TEXT NOT NULL,
      summary      TEXT NOT NULL DEFAULT ''
    ) STRICT;
  `);
  legacy
    .prepare(
      `INSERT INTO memos (
         id, kind, room_key, title, basis,
         window_start, window_end, random_fire_at, target_at, expires_at,
         next_check_at, last_checked_at, status, created_at, updated_at
       ) VALUES (?, 'time_nudge', 'wechat:room-1', '旧便签', '下午四点问医院', ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
    )
    .run(
      'memo-legacy-1',
      '2026-12-15T15:50:00+08:00',
      '2026-12-15T16:10:00+08:00',
      '2026-12-15T16:01:15+08:00',
      '2026-12-15T08:00:00Z',
      '2026-12-15T16:10:00+08:00',
      '2027-01-01T08:00:00Z',
      '2026-12-15T15:00:00+08:00',
      '2026-12-15T07:00:00.000Z',
      '2026-12-15T07:00:00.000Z',
    );
  legacy
    .prepare(
      `INSERT INTO memos (
         id, kind, room_key, title, basis, status, plan_id, occurrence_seq, created_at, updated_at
       ) VALUES
         ('dup-occ-1', 'time_nudge', 'wechat:room-1', '喝水1', '喝水', 'active', 'plan-dup', 1, '2026-12-15T06:00:00.000Z', '2026-12-15T06:00:00.000Z'),
         ('dup-occ-2', 'time_nudge', 'wechat:room-1', '喝水2', '喝水', 'active', 'plan-dup', 2, '2026-12-15T07:00:00.000Z', '2026-12-15T07:00:00.000Z')`,
    )
    .run();
  legacy
    .prepare(
      `INSERT INTO proactive_budget (room_key, channel, memo_id, sent_at, summary) VALUES
         ('wechat:room-1', 'wechat', 'memo-b1', '2026-12-15T16:00:00+08:00', 'offset'),
         ('wechat:room-1', 'wechat', 'memo-b2', '2026-12-15T08:00:00Z', 'no-ms'),
         ('wechat:room-1', 'wechat', 'memo-b3', 'not-a-timestamp', 'unparseable')`,
    )
    .run();
  legacy.close();

  const migrated = openHubDb({ stateDir, acquireLease: false });
  try {
    const tables = migrated.listTables();
    assert.ok(tables.includes('memo_plans'));
    assert.ok(tables.includes('memo_facts'));

    const memoCols = (migrated.db.prepare('PRAGMA table_info(memos)').all() as Array<{ name: string }>).map(
      (c) => c.name,
    );
    for (const expectedCol of [
      'plan_id',
      'occurrence_seq',
      'plan_revision',
      'time_mode',
      'target_at',
      'attempt_count',
      'delivery_status',
      'wechat_job_id',
      'reason_code',
    ]) {
      assert.ok(memoCols.includes(expectedCol), `missing migrated column ${expectedCol}`);
    }

    const row = migrated.db
      .prepare(
        `SELECT window_start, window_end, random_fire_at, target_at, expires_at, next_check_at, last_checked_at, time_mode, attempt_count
         FROM memos WHERE id = 'memo-legacy-1'`,
      )
      .get() as Record<string, unknown>;
    assert.equal(row.window_start, '2026-12-15T07:50:00.000Z');
    assert.equal(row.window_end, '2026-12-15T08:10:00.000Z');
    assert.equal(row.random_fire_at, '2026-12-15T08:01:15.000Z');
    assert.equal(row.target_at, '2026-12-15T08:00:00.000Z');
    assert.equal(row.expires_at, '2026-12-15T08:10:00.000Z');
    assert.equal(row.next_check_at, '2027-01-01T08:00:00.000Z');
    assert.equal(row.last_checked_at, '2026-12-15T07:00:00.000Z');
    assert.equal(row.time_mode, 'window');
    assert.equal(row.attempt_count, 0);

    const budgetRows = (
      migrated.db
        .prepare('SELECT memo_id, sent_at FROM proactive_budget ORDER BY id ASC')
        .all() as Array<{ memo_id: string; sent_at: string }>
    ).map((r) => ({ memo_id: r.memo_id, sent_at: r.sent_at }));
    assert.deepEqual(budgetRows, [
      { memo_id: 'memo-b1', sent_at: '2026-12-15T08:00:00.000Z' },
      { memo_id: 'memo-b2', sent_at: '2026-12-15T08:00:00.000Z' },
      { memo_id: 'memo-b3', sent_at: 'not-a-timestamp' },
    ]);

    const dup1 = migrated.db
      .prepare("SELECT status, reason_code FROM memos WHERE id = 'dup-occ-1'")
      .get() as { status: string; reason_code: string | null };
    const dup2 = migrated.db
      .prepare("SELECT status, reason_code FROM memos WHERE id = 'dup-occ-2'")
      .get() as { status: string; reason_code: string | null };
    assert.equal(dup1.status, 'torn');
    assert.equal(dup1.reason_code, 'deduped_active_plan_occurrence');
    assert.equal(dup2.status, 'active');

    const now = new Date().toISOString();
    assert.throws(() => {
      migrated.db
        .prepare(
          `INSERT INTO memos (id, kind, room_key, title, basis, status, plan_id, occurrence_seq, created_at, updated_at)
           VALUES ('dup-occ-3', 'time_nudge', 'wechat:room-1', '喝水3', '喝水', 'active', 'plan-dup', 3, ?, ?)`,
        )
        .run(now, now);
    });

    migrated.db
      .prepare(
        `INSERT INTO memos (id, kind, room_key, title, basis, status, plan_id, occurrence_seq, created_at, updated_at)
         VALUES ('dup-occ-fired', 'time_nudge', 'wechat:room-1', '喝水历史', '喝水', 'fired', 'plan-dup', 0, ?, ?)`,
      )
      .run(now, now);

    migrated.db
      .prepare(
        `INSERT INTO memos (id, kind, room_key, title, basis, status, plan_id, occurrence_seq, created_at, updated_at)
         VALUES ('m-p1', 'time_nudge', 'wechat:room-1', 't1', 'b1', 'active', 'plan-1', 1, ?, ?)`,
      )
      .run(now, now);
    assert.throws(() => {
      migrated.db
        .prepare(
          `INSERT INTO memos (id, kind, room_key, title, basis, status, plan_id, occurrence_seq, created_at, updated_at)
           VALUES ('m-p1-dup', 'time_nudge', 'wechat:room-1', 't2', 'b2', 'active', 'plan-1', 1, ?, ?)`,
        )
        .run(now, now);
    });

    migrated.db
      .prepare(
        `INSERT INTO memo_facts (id, plan_id, room_key, fact_date, fact_kind, note, created_at)
         VALUES ('f-1', 'plan-1', 'wechat:room-1', '2026-12-16', 'done', '已完成八段锦', ?)`,
      )
      .run(now);
    assert.throws(() => {
      migrated.db
        .prepare(
          `INSERT INTO memo_facts (id, plan_id, room_key, fact_date, fact_kind, note, created_at)
           VALUES ('f-2', 'plan-1', 'wechat:room-1', '2026-12-16', 'done', '重复记录', ?)`,
        )
        .run(now);
    });
  } finally {
    migrated.close();
  }

  const reopened = openHubDb({ stateDir, acquireLease: false });
  try {
    const row = reopened.db
      .prepare("SELECT next_check_at, target_at FROM memos WHERE id = 'memo-legacy-1'")
      .get() as { next_check_at: string; target_at: string };
    assert.equal(row.next_check_at, '2027-01-01T08:00:00.000Z');
    assert.equal(row.target_at, '2026-12-15T08:00:00.000Z');
  } finally {
    reopened.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('HubRuntime fails closed on checkMemoDeliveryEligibility, rejects reportMemoDeliveryOutcome without memoEngine, and delegates when bound', async () => {
  const db = openHubDb({ inMemory: true });
  const service = createHubService(undefined, { db, guard: createDoorGuard() });
  const now = new Date().toISOString();
  const future = new Date(Date.now() + 3600_000).toISOString();
  const past = new Date(Date.now() - 60_000).toISOString();

  try {
    const awaitingStatus: MemoDeliveryStatus = 'awaiting_confirmation';
    const sentNudgeResult: WechatMemoNudgeResult = { status: 'sent', sentAt: now, jobId: 7 };
    const memoRef: WechatSendMemoRef = {
      memoId: 'memo-a',
      planId: 'plan-a',
      occurrenceSeq: 1,
      planRevision: 2,
      expiresAt: future,
      ownerRevision: 3,
    };
    const sendWithMemoRef: WechatSendInput = {
      chatId: 'wxid_owner',
      text: '该喝水啦',
      idempotencyKey: 'send:memo-a',
      memoRef,
      requireOwnerId: 'wxid_owner',
      ownerRevision: 3,
    };
    assert.equal(awaitingStatus, 'awaiting_confirmation');
    assert.equal(sentNudgeResult.status, 'sent');
    assert.equal(sendWithMemoRef.memoRef?.memoId, 'memo-a');
    assert.equal(sendWithMemoRef.requireOwnerId, 'wxid_owner');
    assert.equal(sendWithMemoRef.ownerRevision, 3);

    const jobStatusQuery: WechatTransport['queryMemoJobStatus'] = async (): Promise<WechatMemoJobStatusResult> => ({
      found: true,
      status: 'sent',
      jobId: 7,
      sentAt: now,
    });
    const queried = await jobStatusQuery({ jobId: 7, memoId: 'memo-a' });
    assert.equal(queried?.found, true);
    assert.equal(queried?.status, 'sent');

    db.db
      .prepare(
        `INSERT INTO memo_plans (
           id, room_key, title, basis, schedule_kind, time_mode, status, revision, next_due_at, created_at, updated_at
         ) VALUES ('plan-a', 'wechat:room-1', '八段锦', '每天傍晚提醒', 'daily', 'window', 'active', 2, ?, ?, ?)`,
      )
      .run(future, now, now);

    db.db
      .prepare(
        `INSERT INTO memos (
           id, kind, room_key, title, basis, status, plan_id, occurrence_seq, plan_revision,
           time_mode, expires_at, delivery_status, created_at, updated_at
         ) VALUES ('memo-a', 'time_nudge', 'wechat:room-1', '八段锦', '今天做八段锦', 'active', 'plan-a', 1, 2, 'window', ?, 'queued', ?, ?)`,
      )
      .run(future, now, now);

    const eligibleOk = service.checkMemoDeliveryEligibility('memo-a', 'plan-a', 2);
    assert.equal(eligibleOk.eligible, true);
    assert.equal(eligibleOk.planStatus, 'active');
    assert.equal(eligibleOk.currentPlanRevision, 2);

    const missingMemo = service.checkMemoDeliveryEligibility('memo-missing');
    assert.equal(missingMemo.eligible, false);
    assert.equal(missingMemo.reasonCode, 'memo_not_found');

    const wrongPlan = service.checkMemoDeliveryEligibility('memo-a', 'plan-other', 2);
    assert.equal(wrongPlan.eligible, false);
    assert.equal(wrongPlan.reasonCode, 'plan_id_mismatch');

    const nullPlanForPlanMemo = service.checkMemoDeliveryEligibility('memo-a', null, 2);
    assert.equal(nullPlanForPlanMemo.eligible, false);
    assert.equal(nullPlanForPlanMemo.reasonCode, 'plan_id_mismatch');

    const staleRev = service.checkMemoDeliveryEligibility('memo-a', 'plan-a', 1);
    assert.equal(staleRev.eligible, false);
    assert.equal(staleRev.reasonCode, 'plan_revision_mismatch');
    assert.equal(staleRev.currentPlanRevision, 2);

    db.db.prepare("UPDATE memos SET delivery_status = 'uncertain' WHERE id = 'memo-a'").run();
    const uncertainMemo = service.checkMemoDeliveryEligibility('memo-a', 'plan-a', 2);
    assert.equal(uncertainMemo.eligible, false);
    assert.equal(uncertainMemo.reasonCode, 'memo_already_settled');

    db.db.prepare("UPDATE memos SET delivery_status = 'awaiting_confirmation' WHERE id = 'memo-a'").run();
    const awaitingMemo = service.checkMemoDeliveryEligibility('memo-a', 'plan-a', 2);
    assert.equal(awaitingMemo.eligible, true);

    db.db.prepare("UPDATE memos SET status = 'fired', delivery_status = 'queued' WHERE id = 'memo-a'").run();
    const firedMemo = service.checkMemoDeliveryEligibility('memo-a', 'plan-a', 2);
    assert.equal(firedMemo.eligible, false);
    assert.equal(firedMemo.reasonCode, 'memo_fired');

    db.db.prepare("UPDATE memos SET status = 'active', delivery_status = 'queued' WHERE id = 'memo-a'").run();
    db.db.prepare("UPDATE memo_plans SET status = 'paused' WHERE id = 'plan-a'").run();
    const pausedPlan = service.checkMemoDeliveryEligibility('memo-a');
    assert.equal(pausedPlan.eligible, false);
    assert.equal(pausedPlan.reasonCode, 'plan_paused');

    db.db.prepare("UPDATE memo_plans SET status = 'active' WHERE id = 'plan-a'").run();
    db.db.prepare("UPDATE memos SET expires_at = ? WHERE id = 'memo-a'").run(past);
    const expiredMemo = service.checkMemoDeliveryEligibility('memo-a');
    assert.equal(expiredMemo.eligible, false);
    assert.equal(expiredMemo.reasonCode, 'memo_expired');

    db.db.prepare("UPDATE memos SET expires_at = ?, status = 'torn', delivery_status = 'skipped' WHERE id = 'memo-a'").run(future);
    await assert.rejects(
      () =>
        service.reportMemoDeliveryOutcome({
          memoId: 'memo-a',
          planId: 'plan-a',
          occurrenceSeq: 1,
          planRevision: 2,
          roomKey: 'wechat:room-1',
          deliveryKey: 'deliv-1',
          jobId: 42,
          outcome: 'sent',
          reasonCode: 'delivered_ok',
          detail: 'should_not_mutate_without_engine',
          retryable: true,
          at: now,
        }),
      /memo_engine_unavailable/,
    );
    const untouchedRow = db.db
      .prepare("SELECT status, delivery_status, wechat_job_id, reason_code, result_summary FROM memos WHERE id = 'memo-a'")
      .get() as Record<string, unknown>;
    assert.equal(untouchedRow.status, 'torn');
    assert.equal(untouchedRow.delivery_status, 'skipped');
    assert.equal(untouchedRow.wechat_job_id, null);
    assert.equal(untouchedRow.reason_code, null);
    assert.equal(untouchedRow.result_summary, null);

    const delegatedOutcomes: MemoDeliveryOutcomeInput[] = [];
    const engine: HubMemoEngineLike = {
      handleDeliveryOutcome: async (input) => {
        delegatedOutcomes.push(input);
      },
      checkDeliveryEligibility: (memoId) => ({
        eligible: memoId === 'memo-override',
        reasonCode: memoId === 'memo-override' ? undefined : 'custom_engine_block',
      }),
      getPlan: (): MemoPlanRecord | null => null,
      getMemo: (): MemoRecord | null => null,
    };
    const disposeEngine = service.registerMemoEngine(engine);
    assert.equal(service.getMemoEngine(), engine);

    await service.reportMemoDeliveryOutcome({
      memoId: 'memo-b',
      planId: 'plan-a',
      occurrenceSeq: 2,
      planRevision: 2,
      roomKey: 'wechat:room-1',
      deliveryKey: 'deliv-2',
      outcome: 'awaiting_confirmation',
      reasonCode: 'staged_draft',
      retryable: false,
      at: now,
    });
    assert.equal(delegatedOutcomes.length, 1);
    assert.equal(delegatedOutcomes[0].outcome, 'awaiting_confirmation');
    assert.equal(delegatedOutcomes[0].deliveryKey, 'deliv-2');
    assert.equal(delegatedOutcomes[0].planRevision, 2);
    assert.equal(service.checkMemoDeliveryEligibility('memo-override').eligible, true);
    assert.equal(service.checkMemoDeliveryEligibility('memo-a').reasonCode, 'custom_engine_block');
    disposeEngine();
    assert.equal(service.getMemoEngine(), null);

    assert.equal(
      await service.emitOwnerAlert({ source: 'trigger-memo', title: '未注册', message: '无处理器' }),
      false,
    );

    const receivedAlerts: HubOwnerAlertInput[] = [];
    const offThrowing = service.registerOwnerAlertHandler(() => {
      throw new Error('handler crashed');
    });
    const offFallback = service.registerOwnerAlertHandler(() => false);
    const offPrimary = service.registerOwnerAlertHandler((alert) => {
      receivedAlerts.push(alert);
      return true;
    });

    const delivered = await service.emitOwnerAlert({
      source: 'trigger-memo',
      severity: 'warn',
      code: 'delivery_uncertain',
      title: '提醒发送结果待核实',
      message: '便签 memo-b 发出状态不确定',
      memoId: 'memo-b',
    });
    assert.equal(delivered, true);
    assert.equal(receivedAlerts.length, 1);
    assert.equal(receivedAlerts[0].code, 'delivery_uncertain');

    offPrimary();
    offFallback();
    offThrowing();
    assert.equal(
      await service.emitOwnerAlert({ source: 'trigger-memo', title: '已注销', message: '无处理器' }),
      false,
    );
  } finally {
    db.close();
  }
});

function localTodayInZone(timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date());
  const year = parts.find((p) => p.type === 'year')?.value ?? '2026';
  const month = parts.find((p) => p.type === 'month')?.value ?? '01';
  const day = parts.find((p) => p.type === 'day')?.value ?? '01';
  return `${year.padStart(4, '0')}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
}

test('HubRuntime fallback checkMemoDeliveryEligibility enforces plan_id_mismatch and memo_facts (skip always, done on daily/weekly unless skipIfDone=false)', () => {
  const db = openHubDb({ inMemory: true });
  const service = createHubService(undefined, { db, guard: createDoorGuard() });
  const now = new Date().toISOString();
  const future = new Date(Date.now() + 3600_000).toISOString();
  const past = new Date(Date.now() - 60_000).toISOString();
  const shanghaiToday = localTodayInZone('Asia/Shanghai');

  try {
    db.db
      .prepare(
        `INSERT INTO memos (
           id, kind, room_key, title, basis, status, plan_id, expires_at, created_at, updated_at
         ) VALUES ('memo-oneshot', 'time_nudge', 'wechat:room-1', '单次', '单次提醒', 'active', NULL, ?, ?, ?)`,
      )
      .run(future, now, now);

    assert.equal(service.checkMemoDeliveryEligibility('memo-oneshot').eligible, true);
    assert.equal(service.checkMemoDeliveryEligibility('memo-oneshot', null).eligible, true);
    const oneshotWithPlan = service.checkMemoDeliveryEligibility('memo-oneshot', 'plan-daily');
    assert.equal(oneshotWithPlan.eligible, false);
    assert.equal(oneshotWithPlan.reasonCode, 'plan_id_mismatch');

    db.db
      .prepare(
        `INSERT INTO memo_plans (
           id, room_key, title, basis, schedule_kind, time_mode, timezone, rule_json, status, revision, next_due_at, created_at, updated_at
         ) VALUES
           ('plan-daily', 'wechat:room-1', '每日打卡', '每日提醒', 'daily', 'window', 'Asia/Shanghai', '{}', 'active', 1, ?, ?, ?),
           ('plan-daily-noskip', 'wechat:room-1', '不因打卡跳过', '每日提醒', 'daily', 'window', 'Asia/Shanghai', '{"skipIfDone":false}', 'active', 1, ?, ?, ?),
           ('plan-interval', 'wechat:room-1', '喝水间隔', '每小时提醒', 'interval', 'exact', 'Asia/Shanghai', '{"intervalMinutes":60}', 'active', 1, ?, ?, ?)`,
      )
      .run(future, now, now, future, now, now, future, now, now);

    db.db
      .prepare(
        `INSERT INTO memos (
           id, kind, room_key, title, basis, status, plan_id, occurrence_seq, plan_revision,
           time_mode, expires_at, delivery_status, created_at, updated_at
         ) VALUES
           ('memo-daily', 'time_nudge', 'wechat:room-1', '每日打卡', '每日提醒', 'active', 'plan-daily', 1, 1, 'window', ?, 'queued', ?, ?),
           ('memo-daily-noskip', 'time_nudge', 'wechat:room-1', '不因打卡跳过', '每日提醒', 'active', 'plan-daily-noskip', 1, 1, 'window', ?, 'queued', ?, ?),
           ('memo-interval', 'time_nudge', 'wechat:room-1', '喝水间隔', '每小时提醒', 'active', 'plan-interval', 1, 1, 'exact', ?, 'queued', ?, ?)`,
      )
      .run(future, now, now, future, now, now, future, now, now);

    const missingPlanArg = service.checkMemoDeliveryEligibility('memo-daily', null, 1);
    assert.equal(missingPlanArg.eligible, false);
    assert.equal(missingPlanArg.reasonCode, 'plan_id_mismatch');

    db.db
      .prepare(
        `INSERT INTO memo_facts (id, plan_id, room_key, fact_date, fact_kind, note, expires_at, created_at)
         VALUES ('fact-done-expired', 'plan-daily', 'wechat:room-1', ?, 'done', '已过期打卡', ?, ?)`,
      )
      .run(shanghaiToday, past, now);
    assert.equal(service.checkMemoDeliveryEligibility('memo-daily', 'plan-daily', 1).eligible, true);

    db.db
      .prepare("UPDATE memo_facts SET expires_at = ? WHERE id = 'fact-done-expired'")
      .run(future);
    const doneBlocked = service.checkMemoDeliveryEligibility('memo-daily', 'plan-daily', 1);
    assert.equal(doneBlocked.eligible, false);
    assert.equal(doneBlocked.reasonCode, 'fact_done');

    db.db
      .prepare(
        `INSERT INTO memo_facts (id, plan_id, room_key, fact_date, fact_kind, note, expires_at, created_at)
         VALUES ('fact-done-noskip', 'plan-daily-noskip', 'wechat:room-1', ?, 'done', '今天已做', ?, ?)`,
      )
      .run(shanghaiToday, future, now);
    assert.equal(
      service.checkMemoDeliveryEligibility('memo-daily-noskip', 'plan-daily-noskip', 1).eligible,
      true,
    );

    db.db
      .prepare(
        `INSERT INTO memo_facts (id, plan_id, room_key, fact_date, fact_kind, note, expires_at, created_at)
         VALUES ('fact-skip-noskip', 'plan-daily-noskip', 'wechat:room-1', ?, 'skip', '今天明确跳过', ?, ?)`,
      )
      .run(shanghaiToday, future, now);
    const skipAlwaysBlocks = service.checkMemoDeliveryEligibility(
      'memo-daily-noskip',
      'plan-daily-noskip',
      1,
    );
    assert.equal(skipAlwaysBlocks.eligible, false);
    assert.equal(skipAlwaysBlocks.reasonCode, 'fact_skip');

    db.db
      .prepare(
        `INSERT INTO memo_facts (id, plan_id, room_key, fact_date, fact_kind, note, expires_at, created_at)
         VALUES ('fact-done-interval', 'plan-interval', 'wechat:room-1', ?, 'done', '刚喝过水', ?, ?)`,
      )
      .run(shanghaiToday, future, now);
    assert.equal(
      service.checkMemoDeliveryEligibility('memo-interval', 'plan-interval', 1).eligible,
      true,
    );

    db.db
      .prepare(
        `INSERT INTO memo_facts (id, plan_id, room_key, fact_date, fact_kind, note, expires_at, created_at)
         VALUES ('fact-skip-interval', 'plan-interval', 'wechat:room-1', ?, 'skip', '今天暂停喝水提醒', ?, ?)`,
      )
      .run(shanghaiToday, future, now);
    const intervalSkipBlocked = service.checkMemoDeliveryEligibility(
      'memo-interval',
      'plan-interval',
      1,
    );
    assert.equal(intervalSkipBlocked.eligible, false);
    assert.equal(intervalSkipBlocked.reasonCode, 'fact_skip');

    db.db
      .prepare("UPDATE memo_facts SET expires_at = ? WHERE id = 'fact-skip-interval'")
      .run(past);
    assert.equal(
      service.checkMemoDeliveryEligibility('memo-interval', 'plan-interval', 1).eligible,
      true,
    );
  } finally {
    db.close();
  }
});

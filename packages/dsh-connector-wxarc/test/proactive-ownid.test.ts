import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { verifyExpectedOwnId } from '../src/automation.js';
import { createWxarcHostBridge } from '../src/host-side-bridge.js';

test('verifyExpectedOwnId handles match, mismatch, missing, and newly-bound transitions', () => {
  assert.deepEqual(verifyExpectedOwnId('wxid_A', 'wxid_A'), {
    ok: true,
    currentOwnId: 'wxid_A',
    expectedOwnId: 'wxid_A',
  });
  assert.deepEqual(verifyExpectedOwnId('', 'wxid_A'), {
    ok: true,
    currentOwnId: 'wxid_A',
    expectedOwnId: '',
  });
  const mismatch = verifyExpectedOwnId('wxid_A', 'wxid_B');
  assert.equal(mismatch.ok, false);
  assert.match(mismatch.detail, /Account ownId mismatch: expected "wxid_A", bridge bound to "wxid_B"/);

  const missing = verifyExpectedOwnId('wxid_A', '');
  assert.equal(missing.ok, false);
  assert.match(missing.detail, /no configured ownId \(expected "wxid_A"\)/);

  const newlyBoundAllowed = verifyExpectedOwnId('', 'wxid_B');
  assert.equal(newlyBoundAllowed.ok, true);

  const newlyBoundRejected = verifyExpectedOwnId('', 'wxid_B', { rejectNewlyBound: true });
  assert.equal(newlyBoundRejected.ok, false);
  assert.match(newlyBoundRejected.detail, /changed while queued/);
});

test('WxarcHostBridge re-verifies ownId after queue wait, before send, and before every click', async (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());

  let liveOwnId = 'wxid_A';
  let firstStarted!: () => void;
  let releaseFirst!: () => void;
  const firstGateStarted = new Promise<void>((resolve) => {
    firstStarted = resolve;
  });
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });

  const delivered: string[] = [];
  const bridge = createWxarcHostBridge({
    db,
    ownId: () => liveOwnId,
    verifyTarget: async (session) => {
      if (session === 'switch-after-verify') {
        liveOwnId = 'wxid_B';
      }
    },
    prepareSend: async (ctx) => {
      if (ctx.session === 'switch-after-prepare') {
        liveOwnId = 'wxid_B';
      }
    },
    deliverParts: async (ctx) => {
      if (ctx.session === 'blocker') {
        await ctx.onBeforeClick(0);
        firstStarted();
        await firstGate;
        delivered.push('blocker');
        return { confirmed: true, sentParts: 1 };
      }
      if (ctx.session === 'switch-before-click-0') {
        liveOwnId = 'wxid_B';
        await ctx.onBeforeClick(0);
        delivered.push('should-not-send');
        return { confirmed: true, sentParts: 1 };
      }
      if (ctx.session === 'switch-before-click-1') {
        await ctx.onBeforeClick(0);
        delivered.push(ctx.parts[0]);
        liveOwnId = 'wxid_B';
        await ctx.onBeforeClick(1);
        delivered.push(ctx.parts[1]);
        return { confirmed: true, sentParts: 2 };
      }
      if (ctx.session === 'switch-after-click-0') {
        await ctx.onBeforeClick(0);
        liveOwnId = 'wxid_B';
        delivered.push(ctx.parts[0]);
        return { confirmed: true, sentParts: 1 };
      }
      await ctx.onBeforeClick(0);
      delivered.push(ctx.parts[0]);
      return { confirmed: true, sentParts: 1 };
    },
  });

  const p1 = bridge.send({
    chatId: 'blocker',
    text: '占用队列',
    idempotencyKey: 'host-own-1',
    expectedOwnId: 'wxid_A',
  });
  await firstGateStarted;

  const p2 = bridge.send({
    chatId: 'room-queued',
    text: '等待期间换号',
    idempotencyKey: 'host-own-2',
    expectedOwnId: 'wxid_A',
  });
  const p3 = bridge.send({
    chatId: 'room-queued-implicit',
    text: '未传 expectedOwnId 等待期间换号',
    idempotencyKey: 'host-own-3',
  });

  liveOwnId = 'wxid_B';
  releaseFirst();

  const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
  assert.equal(r1.status, 'sent');
  assert.equal(r2.status, 'failed');
  assert.match(r2.detail || '', /ownId mismatch.*wxid_A.*wxid_B/);
  assert.equal(r3.status, 'failed');
  assert.match(r3.detail || '', /ownId mismatch.*wxid_A.*wxid_B/);

  const row1 = db
    .prepare('SELECT status, own_id FROM proactive_deliveries WHERE idempotency_key = ?')
    .get('host-own-1') as { status: string; own_id: string | null };
  assert.equal(row1.status, 'sent');
  assert.equal(row1.own_id, 'wxid_A');

  for (const key of ['host-own-2', 'host-own-3']) {
    const row = db
      .prepare('SELECT status, clicked_at, own_id FROM proactive_deliveries WHERE idempotency_key = ?')
      .get(key) as { status: string; clicked_at: number | null; own_id: string | null };
    assert.equal(row.status, 'failed');
    assert.equal(row.clicked_at, null);
    assert.equal(row.own_id, null);
  }

  liveOwnId = 'wxid_A';
  const afterVerify = await bridge.send({
    chatId: 'switch-after-verify',
    text: 'verifyTarget 后换号',
    idempotencyKey: 'host-own-verify',
    expectedOwnId: 'wxid_A',
  });
  assert.equal(afterVerify.status, 'failed');
  assert.match(afterVerify.detail || '', /ownId mismatch/);

  liveOwnId = 'wxid_A';
  const afterPrepare = await bridge.send({
    chatId: 'switch-after-prepare',
    text: 'prepareSend 后换号',
    idempotencyKey: 'host-own-prepare',
    expectedOwnId: 'wxid_A',
  });
  assert.equal(afterPrepare.status, 'failed');
  assert.match(afterPrepare.detail || '', /ownId mismatch/);

  liveOwnId = 'wxid_A';
  const beforeClick0 = await bridge.send({
    chatId: 'switch-before-click-0',
    text: '点击第 1 段前换号',
    idempotencyKey: 'host-own-click-0',
    expectedOwnId: 'wxid_A',
  });
  assert.equal(beforeClick0.status, 'failed');
  assert.match(beforeClick0.detail || '', /ownId mismatch/);

  liveOwnId = 'wxid_A';
  const beforeClick1 = await bridge.send({
    chatId: 'switch-before-click-1',
    text: ['第一段发出', '第二段点击前换号'],
    idempotencyKey: 'host-own-click-1',
    expectedOwnId: 'wxid_A',
  });
  assert.equal(beforeClick1.status, 'uncertain');
  assert.match(beforeClick1.detail || '', /before part 2\/2.*ownId mismatch/);
  const partialRow = db
    .prepare('SELECT status, clicked_at, own_id FROM proactive_deliveries WHERE idempotency_key = ?')
    .get('host-own-click-1') as { status: string; clicked_at: number | null; own_id: string | null };
  assert.equal(partialRow.status, 'uncertain');
  assert.ok(typeof partialRow.clicked_at === 'number' && partialRow.clicked_at > 0);
  assert.equal(partialRow.own_id, null);

  const partialReplay = await bridge.send({
    chatId: 'switch-before-click-1',
    text: ['第一段发出', '第二段点击前换号'],
    idempotencyKey: 'host-own-click-1',
    expectedOwnId: 'wxid_B',
  });
  assert.equal(partialReplay.status, 'uncertain');

  liveOwnId = 'wxid_A';
  const afterClick0 = await bridge.send({
    chatId: 'switch-after-click-0',
    text: '点击后换号仍记原账号',
    idempotencyKey: 'host-own-after-click-0',
    expectedOwnId: 'wxid_A',
  });
  assert.equal(afterClick0.status, 'sent');
  const afterClickRow = db
    .prepare('SELECT status, own_id FROM proactive_deliveries WHERE idempotency_key = ?')
    .get('host-own-after-click-0') as { status: string; own_id: string | null };
  assert.equal(afterClickRow.status, 'sent');
  assert.equal(afterClickRow.own_id, 'wxid_A');
  assert.deepEqual(delivered, ['blocker', '第一段发出', '点击后换号仍记原账号']);
});

test('WxarcHostBridge avoids redundant memo eligibility checks when verifyTarget or prepareSend are absent', async (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());

  let eligibilityCalls = 0;
  const minimalBridge = createWxarcHostBridge({
    db,
    ownId: 'wxid_A',
    controllerId: 'wxid_owner',
    ownerRevision: 1,
    memoEligibilityChecker: () => {
      eligibilityCalls += 1;
      return { eligible: true };
    },
    deliverParts: async (ctx) => {
      await ctx.onBeforeClick(0);
      return { confirmed: true, sentParts: 1 };
    },
  });

  const minimalRes = await minimalBridge.send({
    chatId: 'wxid_owner',
    text: '无 verifyTarget/prepareSend 不应重复查资格',
    idempotencyKey: 'host-elig-minimal',
    memoRef: { memoId: 'm_elig_1', ownerRevision: 1 },
    requireOwnerId: 'wxid_owner',
    ownerRevision: 1,
  });
  assert.equal(minimalRes.status, 'sent');
  assert.equal(eligibilityCalls, 2);

  eligibilityCalls = 0;
  const withVerifyOnly = createWxarcHostBridge({
    db,
    ownId: 'wxid_A',
    controllerId: 'wxid_owner',
    ownerRevision: 1,
    memoEligibilityChecker: () => {
      eligibilityCalls += 1;
      return { eligible: true };
    },
    verifyTarget: async () => undefined,
    deliverParts: async (ctx) => {
      await ctx.onBeforeClick(0);
      return { confirmed: true, sentParts: 1 };
    },
  });

  const verifyOnlyRes = await withVerifyOnly.send({
    chatId: 'wxid_owner',
    text: '仅 verifyTarget 不应额外查资格',
    idempotencyKey: 'host-elig-verify-only',
    memoRef: { memoId: 'm_elig_2', ownerRevision: 1 },
    requireOwnerId: 'wxid_owner',
    ownerRevision: 1,
  });
  assert.equal(verifyOnlyRes.status, 'sent');
  assert.equal(eligibilityCalls, 2);

  eligibilityCalls = 0;
  const withVerifyAndPrepare = createWxarcHostBridge({
    db,
    ownId: 'wxid_A',
    controllerId: 'wxid_owner',
    ownerRevision: 1,
    memoEligibilityChecker: () => {
      eligibilityCalls += 1;
      return { eligible: true };
    },
    verifyTarget: async () => undefined,
    prepareSend: async () => undefined,
    deliverParts: async (ctx) => {
      await ctx.onBeforeClick(0);
      return { confirmed: true, sentParts: 1 };
    },
  });

  const bothRes = await withVerifyAndPrepare.send({
    chatId: 'wxid_owner',
    text: 'verifyTarget + prepareSend 仅在准备后多复核一次',
    idempotencyKey: 'host-elig-both',
    memoRef: { memoId: 'm_elig_3', ownerRevision: 1 },
    requireOwnerId: 'wxid_owner',
    ownerRevision: 1,
  });
  assert.equal(bothRes.status, 'sent');
  assert.equal(eligibilityCalls, 3);
});

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { apply as applyHub } from '@local/dsh-hub';
import type { WechatSendInput, WechatSendResult } from '@local/dsh-hub/contracts';
import {
  createRouterRuntime,
  hasMutatingCuaCommand,
  isReadOnlyBash,
  needsOperationConfirmation,
  openRouterDb,
  type CordisRouterContext,
} from '../src/index.js';

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await delay(10);
  }
  assert.equal(predicate(), true, 'Timed out waiting for condition');
}

describe('cua bash guard for owner_session', () => {
  it('detects mutating cua forms while preserving read-only inspection and non-cua commands', () => {
    const blocked = [
      'cua',
      'cua press-key cmd+w',
      "cua click-text '相亲相爱'",
      'cua type "hello"',
      '/usr/local/bin/cua click 100 200',
      '/Applications/SwiftCUA.app/Contents/MacOS/cua press-key cmd+w',
      '~/Applications/SwiftCUA.app/Contents/MacOS/cua click-text foo',
      '"/Applications/SwiftCUA.app/Contents/MacOS/cua" press-key cmd+w',
      "'cua' click 1 2",
      '\\cua press-key cmd+w',
      'c\\ua press-key cmd+w',
      '/Applications/SwiftCUA.app/Contents/MacOS/CUA click 10 20',
      'foo && cua type hi',
      'echo ok; cua press-key cmd+w',
      'false || cua click 1 2',
      'printf x | /usr/local/bin/cua type',
      'echo ok &\ncua press-key cmd+w',
      '(cua press-key cmd+w)',
      '{ cua click 1 2; }',
      'echo "$(cua press-key cmd+w)"',
      'echo `cua click-text foo`',
      'FOO=1 cua press-key cmd+w',
      'env FOO=1 /Applications/SwiftCUA.app/Contents/MacOS/cua click 1 2',
      'env -i -u BAR cua type hi',
      'env -S "cua press-key cmd+w"',
      'command cua press-key cmd+w',
      'command -p cua click 1 2',
      'exec cua press-key cmd+w',
      'nohup cua click 1 2',
      'nice -n 5 cua click 1 2',
      'timeout 5 cua type hi',
      'sudo cua click 1 2',
      'xargs -n 1 cua click',
      "eval 'cua press-key cmd+w'",
      "bash -lc 'cua click-text 相亲相爱'",
      'sh -c "cua press-key cmd+w"',
      '/bin/zsh -ec "cua type ok"',
      '>/dev/null cua press-key cmd+w',
      'cua windows && cua press-key cmd+w',
      'cua --unknown-flag',
      "# let's check\ncua press-key cmd+w",
      "cat <<EOF\nlet's\nEOF\ncua press-key cmd+w",
      "cat <<EOF\n$(cua press-key cmd+w)\nEOF",
      "bash <<'EOF'\ncua press-key cmd+w\nEOF",
      "env -u FOO bash <<'EOF'\ncua press-key cmd+w\nEOF",
      "bash <<< 'cua press-key cmd+w'",
      'CUA=~/Applications/SwiftCUA.app/Contents/MacOS/cua\n"$CUA" press-key cmd+w',
      'BIN=cua; ${BIN} click 1 2',
      'SUB=press-key; cua $SUB cmd+w',
      "$'cua' press-key cmd+w",
      "$'\\x63ua' click 1 2",
      '$"cua" press-key cmd+w',
      'cua state --activate --app com.tencent.xinWeChat',
      'cua windows --activate',
      'cua state --activate=true',
      'env -iS "cua press-key cmd+w"',
      'env -S"cua click 1 2"',
      'find . -maxdepth 0 -exec cua press-key cmd+w \\;',
      'find . -maxdepth 0 -execdir /usr/local/bin/cua click 1 2 +',
      'ls &>>/tmp/out && cua click 1 2',
    ];
    for (const cmd of blocked) {
      assert.equal(hasMutatingCuaCommand(cmd), true, `expected blocked: ${cmd}`);
      assert.equal(
        needsOperationConfirmation({ name: 'bash', arguments: { command: cmd } }),
        true,
        `expected confirmation flag: ${cmd}`,
      );
    }

    const allowed = [
      'cua --help',
      'cua ping',
      'cua permissions',
      'cua apps',
      'cua windows',
      'cua state --app com.tencent.xinWeChat',
      '/Applications/SwiftCUA.app/Contents/MacOS/cua windows',
      '/Applications/SwiftCUA.app/Contents/MacOS/cua state --app com.tencent.xinWeChat',
      'cua windows && echo done',
      'command -v cua',
      'command -V cua',
      'echo "cua press-key cmd+w"',
      "printf '%s\\n' 'cua click-text foo'",
      'rg cua packages/',
      'ls /Applications/SwiftCUA.app/Contents/MacOS/cua',
      'git log --grep cua -n 5',
      'echo "$(echo ok)"',
      '# note: (cua click)',
      "# don't use `cua click`",
      "cat <<'EOF'\ncua press-key cmd+w\nEOF",
      "python3 - <<'PY'\n# cua click\nPY",
      'ls &>/tmp/out cua',
      'find . -maxdepth 0 -exec cua windows \\;',
      'echo foo#bar',
      '',
    ];
    for (const cmd of allowed) {
      assert.equal(hasMutatingCuaCommand(cmd), false, `expected allowed: ${cmd}`);
    }

    assert.equal(
      isReadOnlyBash('/Applications/SwiftCUA.app/Contents/MacOS/cua windows'),
      true,
    );
    assert.equal(
      isReadOnlyBash('/Applications/SwiftCUA.app/Contents/MacOS/cua state --app com.tencent.xinWeChat'),
      true,
    );
    assert.equal(
      isReadOnlyBash('/Applications/SwiftCUA.app/Contents/MacOS/cua press-key cmd+w'),
      false,
    );
    assert.equal(
      isReadOnlyBash('/Applications/SwiftCUA.app/Contents/MacOS/cua state --activate --app com.tencent.xinWeChat'),
      false,
    );
    assert.equal(
      isReadOnlyBash('/Applications/SwiftCUA.app/Contents/MacOS/cua windows --activate'),
      false,
    );
  });

  it('denies mutating cua in tools/pre-execute for owner_session even under danger-full-access', async (t) => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-router-cua-guard-'));
    const hub = applyHub({}, { inMemory: true, tickIntervalMs: 0 });
    const db = openRouterDb({ inMemory: true });
    const listeners = new Map<string, Array<(...args: any[]) => any>>();
    const ownerSession = { id: 'owner-sess-1' };

    const ctx: CordisRouterContext = {
      hub,
      on: (event: string, listener: (...args: any[]) => any) => {
        const list = listeners.get(event) ?? [];
        list.push(listener);
        listeners.set(event, list);
        return () => {};
      },
      permissionPresets: {
        current: (session: unknown) => (session === ownerSession ? 'danger-full-access' : 'workspace-write'),
      },
      sandboxPolicy: {
        overrideOf: (session: unknown) => (session === ownerSession ? 'danger-full-access' : 'workspace-write'),
      },
      sessionController: {
        create: async () => ({ sessionId: ownerSession.id }),
        resolveAgent: async () => ({
          agent: { id: ownerSession.id, session: ownerSession },
        }),
      },
    };

    const router = createRouterRuntime({ hub, db, ctx, homeDir, llm: null });
    t.after(() => {
      router.dispose();
      db.close();
      fs.rmSync(homeDir, { recursive: true, force: true });
    });

    hub.registerSessionPrincipal?.({
      sessionId: ownerSession.id,
      role: 'owner_session',
      tier: 3,
      trustLevel: 'owner',
      boundRoomKey: 'wechat:wxid_owner',
    });

    const preExecute = listeners.get('tools/pre-execute')?.[0];
    assert.equal(typeof preExecute, 'function');

    const run = (command: string) =>
      preExecute!(
        {
          agent: { id: ownerSession.id, session: ownerSession },
          name: 'bash',
          arguments: { command },
        },
        async () => ({ kind: 'allow' }),
      );

    for (const cmd of [
      'cua press-key cmd+w',
      "cua click-text '相亲相爱'",
      '/usr/local/bin/cua click 10 20',
      'echo hi && cua type test',
      "bash -lc 'cua click-text 相亲相爱'",
    ]) {
      const verdict = await run(cmd);
      assert.equal(verdict.kind, 'deny', `expected deny for: ${cmd}`);
      assert.match(String(verdict.reason ?? ''), /wxarc_proactive_send/);
    }

    const readWin = await run('/Applications/SwiftCUA.app/Contents/MacOS/cua windows');
    assert.equal(readWin.kind, 'allow');

    const readState = await run('/Applications/SwiftCUA.app/Contents/MacOS/cua state --app com.tencent.xinWeChat');
    assert.equal(readState.kind, 'allow');

    const bareReadWin = await run('cua windows');
    assert.equal(bareReadWin.kind, 'allow');

    const normalBash = await run('echo hello');
    assert.equal(normalBash.kind, 'allow');
  });
});

describe('owner alert non-WeChat fallback and finalizeTurn pre-send failure', () => {
  it('migrates legacy NOT NULL router_notifications.decision_id to nullable while preserving rows and FK integrity', (t) => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-router-notif-mig-'));
    t.after(() => {
      fs.rmSync(stateDir, { recursive: true, force: true });
    });

    const dbPath = path.join(stateDir, 'state.sqlite');
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE router_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
      CREATE TABLE router_decisions (
        id TEXT PRIMARY KEY,
        inbox_id TEXT NOT NULL,
        event_id TEXT NOT NULL,
        source TEXT NOT NULL,
        thread_key TEXT NOT NULL,
        actor TEXT NOT NULL,
        level TEXT NOT NULL,
        summary TEXT NOT NULL,
        reason TEXT NOT NULL,
        question TEXT,
        options_json TEXT NOT NULL DEFAULT '[]',
        recommended_index INTEGER,
        answered_option TEXT,
        status TEXT NOT NULL,
        destination TEXT NOT NULL,
        worker_session_id TEXT,
        subscription_id TEXT,
        triage_restored INTEGER NOT NULL DEFAULT 0,
        raw_url TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
      CREATE TABLE router_notifications (
        id TEXT PRIMARY KEY,
        decision_id TEXT NOT NULL,
        channel TEXT NOT NULL,
        target TEXT NOT NULL,
        title TEXT NOT NULL,
        summary TEXT NOT NULL,
        reason TEXT NOT NULL,
        raw_url TEXT,
        status TEXT NOT NULL,
        due_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (decision_id) REFERENCES router_decisions(id) ON DELETE CASCADE
      ) STRICT;
      INSERT INTO router_decisions (
        id, inbox_id, event_id, source, thread_key, actor, level, summary, reason,
        status, destination, created_at, updated_at
      ) VALUES (
        'dec-1', 'in-1', 'ev-1', 'github', 'org/repo#1', 'alice', 'inform', 'sum', 'why',
        'notified', 'web', '2026-12-18T00:00:00.000Z', '2026-12-18T00:00:00.000Z'
      );
      INSERT INTO router_notifications (
        id, decision_id, channel, target, title, summary, reason, status, created_at, updated_at
      ) VALUES
        ('n-1', 'dec-1', 'web', 'web', 'legacy title 1', 'legacy summary 1', 'why', 'delivered',
         '2026-12-18T00:00:00.000Z', '2026-12-18T00:00:00.000Z'),
        ('n-2', 'dec-1', 'web', 'web', 'legacy title 2', 'legacy summary 2', 'why', 'delivered',
         '2026-12-18T00:00:00.000Z', '2026-12-18T00:00:00.000Z');
    `);
    legacy.close();

    const db = openRouterDb({ stateDir });
    t.after(() => db.close());

    const cols = db.db.prepare('PRAGMA table_info(router_notifications)').all() as Array<{
      name?: string;
      notnull?: number;
    }>;
    const decisionCol = cols.find((c) => c.name === 'decision_id');
    assert.equal(Number(decisionCol?.notnull ?? 1), 0);

    const existing = db.getNotification('n-1');
    assert.equal(existing?.decisionId, 'dec-1');
    assert.equal(existing?.title, 'legacy title 1');
    const orderedLegacy = db.listNotifications({ decisionId: 'dec-1' });
    assert.deepEqual(orderedLegacy.map((n) => n.id), ['n-2', 'n-1']);

    db.upsertNotification({
      id: 'owner-alert:test:1',
      decisionId: null,
      channel: 'web',
      target: 'web',
      title: '[router] 私聊回复发送失败',
      summary: 'fallback body',
      reason: 'wechat down',
      rawUrl: null,
      status: 'failed',
      dueAt: null,
      createdAt: '2026-12-19T06:00:00.000Z',
      updatedAt: '2026-12-19T06:00:00.000Z',
    });
    assert.equal(db.getNotification('owner-alert:test:1')?.decisionId, null);
    assert.equal(db.countUnreadNotifications(), 3);

    assert.throws(() => {
      db.upsertNotification({
        id: 'bad-fk',
        decisionId: 'missing-decision',
        channel: 'web',
        target: 'web',
        title: 'bad',
        summary: 'bad',
        reason: 'bad',
        rawUrl: null,
        status: 'failed',
        dueAt: null,
        createdAt: '2026-12-19T06:00:00.000Z',
        updatedAt: '2026-12-19T06:00:00.000Z',
      });
    });
  });

  it('persists deduped unread fallback alerts on WeChat transport failures, missing transport, invalid owner, and throws, but not staged', async (t) => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-router-alert-fallback-'));
    const hub = applyHub({}, { inMemory: true, tickIntervalMs: 0 });
    const db = openRouterDb({ inMemory: true });
    let nowMs = Date.parse('2026-12-19T06:00:00.000Z');
    let controllerId = 'wxid_owner';
    let sendImpl: (input: WechatSendInput) => Promise<WechatSendResult> = async () => ({
      status: 'failed',
      detail: 'Pre-send prepare failed: 无法确定微信搜索框',
    });

    const unregister = hub.registerWechatTransport({
      send: (input) => sendImpl(input),
      recentMessages: async () => [],
      getAtmosphere: async ({ chatId }) => ({
        chatId,
        healthy: true,
        paused: false,
        messageCount: 0,
        lastMessageAt: null,
        secondsSinceLastMessage: null,
        ownSpokeSince: false,
        quiet: true,
        recentMessages: [],
      }),
      status: async () => ({
        ok: true,
        mode: 'cordis',
        healthy: true,
        controllerId,
        ownerRevision: 1,
      }),
    });

    const router = createRouterRuntime({
      hub,
      db,
      homeDir,
      llm: null,
      now: () => new Date(nowMs),
      ownerAlertDedupeWindowMs: 10 * 60_000,
    });
    t.after(() => {
      router.dispose();
      db.close();
      fs.rmSync(homeDir, { recursive: true, force: true });
    });

    const failAlert = {
      source: 'router',
      severity: 'error' as const,
      code: 'owner_reply_send_failed',
      title: '私聊回复发送失败',
      message: '助理已生成回复，但发送到微信私聊时失败。',
      dedupeKey: 'alert-search-box',
    };

    assert.equal(await hub.emitOwnerAlert?.(failAlert), false);
    assert.equal(await hub.emitOwnerAlert?.(failAlert), false);
    let rows = router.listNotifications({ channel: 'web' });
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.decisionId, null);
    assert.equal(rows[0]!.status, 'failed');
    assert.equal(rows[0]!.title, '[router] 私聊回复发送失败');
    assert.match(rows[0]!.reason, /无法确定微信搜索框/);
    assert.equal(router.db.countUnreadNotifications(), 1);

    router.markNotificationRead(rows[0]!.id);
    assert.equal(router.db.countUnreadNotifications(), 0);
    assert.equal(await hub.emitOwnerAlert?.(failAlert), false);
    assert.equal(router.db.getNotification(rows[0]!.id)?.status, 'read');

    sendImpl = async () => ({ status: 'staged', detail: 'draft queued' });
    assert.equal(
      await hub.emitOwnerAlert?.({ ...failAlert, dedupeKey: 'alert-staged' }),
      false,
    );
    assert.equal(router.listNotifications({ channel: 'web' }).length, 1);

    sendImpl = async () => {
      throw new Error('socket hang up');
    };
    assert.equal(
      await hub.emitOwnerAlert?.({ ...failAlert, dedupeKey: 'alert-throw' }),
      false,
    );
    assert.equal(router.listNotifications({ channel: 'web' }).length, 2);

    controllerId = 'filehelper';
    assert.equal(
      await hub.emitOwnerAlert?.({ ...failAlert, dedupeKey: 'alert-bad-owner' }),
      false,
    );
    const badOwnerRow = router.listNotifications({ channel: 'web' }).find((r) => r.reason.includes('主人账号'));
    assert.ok(badOwnerRow);
    assert.equal(router.listNotifications({ channel: 'web' }).length, 3);

    unregister();
    assert.equal(
      await hub.emitOwnerAlert?.({ ...failAlert, dedupeKey: 'alert-no-transport' }),
      false,
    );
    rows = router.listNotifications({ channel: 'web' });
    assert.ok(rows.some((r) => r.reason.includes('微信通道未连接')));
    assert.equal(rows.length, 4);
    assert.equal(router.db.countUnreadNotifications(), 3);

    const tickResult = await router.tickDeferred();
    assert.equal(tickResult.processed, 0);

    nowMs += 11 * 60_000;
    assert.equal(await hub.emitOwnerAlert?.(failAlert), false);
    const newBucketRows = router.listNotifications({ channel: 'web' });
    assert.equal(newBucketRows.length, 5);
    const retryRow = newBucketRows[0]!;
    assert.equal(retryRow.status, 'failed');

    const reRegister = hub.registerWechatTransport({
      send: async () => ({ status: 'sent', deliveryId: 'recovered-1' }),
      recentMessages: async () => [],
      getAtmosphere: async ({ chatId }) => ({
        chatId,
        healthy: true,
        paused: false,
        messageCount: 0,
        lastMessageAt: null,
        secondsSinceLastMessage: null,
        ownSpokeSince: false,
        quiet: true,
        recentMessages: [],
      }),
      status: async () => ({
        ok: true,
        mode: 'cordis',
        healthy: true,
        controllerId: 'wxid_owner',
        ownerRevision: 1,
      }),
    });
    t.after(reRegister);
    assert.equal(await hub.emitOwnerAlert?.(failAlert), true);
    assert.equal(router.db.getNotification(retryRow.id)?.status, 'read');
    assert.match(router.db.getNotification(retryRow.id)?.reason ?? '', /重试已送达/);
  });

  it('routes finalizeTurn pre-send failures to fallback notification without duplicate sends on uncertain', async (t) => {
    const runScenario = async (
      status: 'failed' | 'skipped' | 'uncertain',
      detail: string,
      expectFallback: boolean,
    ) => {
      const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), `dsh-router-finalize-${status}-`));
      const hub = applyHub({}, { inMemory: true, tickIntervalMs: 0 });
      const db = openRouterDb({ inMemory: true });
      const listeners = new Map<string, Array<(...args: any[]) => any>>();
      const sentCalls: WechatSendInput[] = [];
      let turnCounter = 0;

      hub.registerWechatTransport({
        send: async (input) => {
          sentCalls.push(input);
          return { status, detail };
        },
        recentMessages: async () => [],
        getAtmosphere: async ({ chatId }) => ({
          chatId,
          healthy: true,
          paused: false,
          messageCount: 0,
          lastMessageAt: null,
          secondsSinceLastMessage: null,
          ownSpokeSince: false,
          quiet: true,
          recentMessages: [],
        }),
        status: async () => ({
          ok: true,
          mode: 'cordis',
          healthy: true,
          controllerId: 'wxid_owner',
          ownerRevision: 1,
        }),
      });

      const emitSessionEvent = (sessionId: string, event: Record<string, unknown>) => {
        for (const fn of listeners.get('session/event') ?? []) {
          fn({ id: sessionId }, event);
        }
      };

      const ctx: CordisRouterContext = {
        hub,
        on: (event: string, listener: (...args: any[]) => any) => {
          const list = listeners.get(event) ?? [];
          list.push(listener);
          listeners.set(event, list);
          return () => {};
        },
        sessionController: {
          create: async () => ({ sessionId: `sess-${status}` }),
          resolveAgent: async (sessionId: string) => ({
            agent: { id: sessionId, session: { id: sessionId } },
          }),
          prompt: async (input: Record<string, unknown>) => {
            turnCounter += 1;
            const turn = turnCounter;
            const reqId = String(input.requestId ?? '');
            const sid = String(input.sessionId ?? '');
            queueMicrotask(() => {
              emitSessionEvent(sid, {
                seq: 1,
                type: 'turn/start',
                data: { turn, requestId: reqId },
              });
              emitSessionEvent(sid, {
                seq: 2,
                type: 'user/message',
                data: { turn, source: { kind: 'user', rpcId: reqId } },
              });
              emitSessionEvent(sid, {
                seq: 3,
                type: 'assistant/message',
                data: { turn, message: { content: [{ type: 'text', text: '这是助理回复' }] } },
              });
              emitSessionEvent(sid, {
                seq: 4,
                type: 'turn/end',
                data: { turn, reason: { kind: 'completed' } },
              });
              emitSessionEvent(sid, {
                seq: 5,
                type: 'turn/end',
                data: { turn, reason: { kind: 'completed' } },
              });
            });
            return { turn };
          },
        },
      };

      const router = createRouterRuntime({
        hub,
        db,
        ctx,
        homeDir,
        llm: null,
        ownerDebounceMs: 10,
      });
      t.after(() => {
        router.dispose();
        db.close();
        fs.rmSync(homeDir, { recursive: true, force: true });
      });

      await router.handleAdminWechatMessage({
        sourceKey: `src-${status}`,
        session: 'wxid_owner',
        senderId: 'wxid_owner',
        text: '测试一下',
        timestamp: Math.floor(Date.now() / 1000),
        localType: 1,
      });

      await waitFor(() =>
        expectFallback
          ? router.listNotifications({ channel: 'web' }).length === 1
          : sentCalls.some((c) => c.reason === 'owner_session_reply'),
      );
      await delay(50);

      const replySends = sentCalls.filter((c) => c.reason === 'owner_session_reply');
      assert.equal(replySends.length, 1);

      const fallbackRows = router.listNotifications({ channel: 'web' });
      if (expectFallback) {
        assert.equal(fallbackRows.length, 1);
        assert.equal(fallbackRows[0]!.decisionId, null);
        assert.equal(fallbackRows[0]!.status, 'failed');
        assert.equal(fallbackRows[0]!.title, '[router] 私聊回复发送失败');
        assert.equal(router.db.countUnreadNotifications(), 1);
      } else {
        assert.equal(fallbackRows.length, 0);
      }
    };

    await runScenario('failed', 'Pre-send prepare failed: 无法确定微信搜索框', true);
    await runScenario('skipped', 'Automation GUI busy; skipped proactive send', true);
    await runScenario('uncertain', 'Post-click timeout', false);
  });
});

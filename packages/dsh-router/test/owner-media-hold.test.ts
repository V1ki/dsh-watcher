import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { apply as applyHub } from '@local/dsh-hub';
import {
  createRouterRuntime,
  formatOwnerMessage,
  openRouterDb,
  type CordisRouterContext,
  type RouterDecisionRecord,
} from '../src/index.js';

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createHarness(options: {
  ownerDebounceMs?: number;
  ownerMediaCaptionDebounceMs?: number;
  pendingMediaHoldMaxMs?: number;
} = {}) {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-router-media-hold-'));
  const hub = applyHub({}, { inMemory: true, tickIntervalMs: 0 });
  const db = openRouterDb({ inMemory: true });
  const prompts: Array<{ sessionId: string; text: string }> = [];
  const followups: Array<{ sessionId: string; text: string }> = [];
  const wechatSent: Array<{ chatId: string; text: string | string[] }> = [];
  const listeners = new Map<string, Array<(...args: any[]) => any>>();

  hub.registerWechatTransport({
    send: async (input) => {
      wechatSent.push({ chatId: input.chatId, text: input.text });
      return { status: 'sent', deliveryId: `del-${wechatSent.length}` };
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
    }),
  });

  let createdCount = 0;
  const ctx: CordisRouterContext = {
    hub,
    on: (event: string, listener: (...args: any[]) => any) => {
      const list = listeners.get(event) ?? [];
      list.push(listener);
      listeners.set(event, list);
      return () => {
        const cur = listeners.get(event) ?? [];
        const idx = cur.indexOf(listener);
        if (idx >= 0) cur.splice(idx, 1);
      };
    },
    sessionController: {
      create: async (input) => {
        createdCount += 1;
        return { sessionId: input.sessionId ?? `sess-${createdCount}` };
      },
      resolveAgent: async (sessionId: string) => ({
        agent: {
          id: sessionId,
          session: { id: sessionId },
          followup: (message: unknown) => {
            const msg = message as { content?: Array<{ text?: string }> };
            const text = (msg.content ?? []).map((p) => p.text ?? '').join('\n');
            followups.push({ sessionId, text });
          },
          inject: () => {},
        },
      }),
      prompt: async (input: Record<string, unknown>) => {
        const content = (input.content ?? []) as Array<{ text?: string }>;
        const text = content.map((p) => p.text ?? '').join('\n');
        prompts.push({ sessionId: String(input.sessionId ?? ''), text });
        return { text: '收到' };
      },
    },
  };

  const router = createRouterRuntime({
    hub,
    db,
    ctx,
    homeDir,
    ownerDebounceMs: options.ownerDebounceMs ?? 40,
    ownerMediaCaptionDebounceMs: options.ownerMediaCaptionDebounceMs,
    pendingMediaHoldMaxMs: options.pendingMediaHoldMaxMs ?? 1000,
    llm: null,
  });

  const cleanup = (): void => {
    router.dispose();
    db.close();
    fs.rmSync(homeDir, { recursive: true, force: true });
  };

  return { hub, db, router, prompts, followups, wechatSent, cleanup };
}

describe('OwnerSessionBridge pending media hold and formatting', () => {
  it('defers ordinary owner text flush until pending media hold releases and merges photo + text sorted by seq into one turn', async () => {
    const h = createHarness({ ownerDebounceMs: 30, pendingMediaHoldMaxMs: 5000 });
    try {
      h.hub.notifyAdminMediaPending?.('wx:100', true);

      const textRes = await h.hub.dispatchAdminWechatMessage?.({
        session: 'wxid_owner',
        senderId: 'wxid_owner',
        text: '帮我看看这张截图里的数字',
        seq: 101,
      });
      assert.equal(textRes?.handled, true);

      await delay(90);
      assert.equal(h.prompts.length, 0);

      const photoRes = await h.hub.dispatchAdminWechatMessage?.({
        session: 'wxid_owner',
        senderId: 'wxid_owner',
        text: '',
        imagePath: '/tmp/hd-photo-100.jpg',
        seq: 100,
      });
      assert.equal(photoRes?.handled, true);

      await delay(70);
      assert.equal(h.prompts.length, 0);

      h.hub.notifyAdminMediaPending?.('wx:100', false);
      await delay(90);

      assert.equal(h.prompts.length, 1);
      assert.equal(
        h.prompts[0]?.text,
        '[图片路径] /tmp/hd-photo-100.jpg\n帮我看看这张截图里的数字',
      );
    } finally {
      h.cleanup();
    }
  });

  it('holds a memo and inbound question as separate FIFO turns while media is pending', async () => {
    const h = createHarness({ ownerDebounceMs: 5 });
    try {
      h.hub.notifyAdminMediaPending?.('photo', true);
      const owner = 'wxid_owner';
      const delivery = h.hub.dispatchOwnerMemoNudge!({
        chatId: owner,
        memoId: 'schedule',
        title: '清单',
        basis: '核对',
      }, owner);
      h.router.ownerSession.enqueueMessage({ session: owner, senderId: owner, text: '哪份？' });
      await delay(15);
      assert.equal(h.prompts.length, 0);
      h.hub.notifyAdminMediaPending?.('photo', false);
      await delay(20);
      assert.equal((await delivery)?.status, 'queued');
      assert.equal(h.prompts.length, 2);
      assert.equal(h.prompts[0].sessionId, h.prompts[1].sessionId);
      assert.ok(h.prompts[0].text.includes('清单'));
      assert.equal(h.prompts[1].text, '哪份？');
    } finally {
      h.cleanup();
    }
  });

  it('keeps text held when multiple media holds exist until all holds release and preserves non-seq arrival order', async () => {
    const h = createHarness({ ownerDebounceMs: 25, pendingMediaHoldMaxMs: 5000 });
    try {
      h.router.ownerSession.holdPendingMedia('m1');
      h.router.ownerSession.holdPendingMedia('m2');

      h.router.ownerSession.enqueueMessage({
        session: 'wxid_owner',
        senderId: 'wxid_owner',
        text: '补充文字',
        seq: 202,
      });
      h.router.ownerSession.enqueueMessage({
        session: 'wxid_owner',
        senderId: 'wxid_owner',
        text: '无序号备注',
      });
      h.router.ownerSession.enqueueMessage({
        session: 'wxid_owner',
        senderId: 'wxid_owner',
        text: '',
        imagePath: '/tmp/photo-200.jpg',
        seq: 200,
      });

      h.router.ownerSession.releasePendingMedia('m1');
      await delay(70);
      assert.equal(h.prompts.length, 0);

      h.router.ownerSession.releasePendingMedia('m2');
      await delay(80);
      assert.equal(h.prompts.length, 1);
      assert.equal(
        h.prompts[0]?.text,
        '[图片路径] /tmp/photo-200.jpg\n无序号备注\n补充文字',
      );
    } finally {
      h.cleanup();
    }
  });

  it('executes approvals, list commands, #id prefix, and quoted task card replies immediately while a media hold is active', async () => {
    const h = createHarness({ ownerDebounceMs: 30, pendingMediaHoldMaxMs: 5000 });
    try {
      const nowIso = new Date().toISOString();
      const decision: RouterDecisionRecord = {
        id: 'dec-media-hold-42',
        inboxId: 'inbox-42',
        eventId: 'evt-42',
        source: 'github',
        threadKey: 'org/repo#42',
        actor: 'alice',
        eventType: 'github.pr_review_requested',
        eventOccurredAt: nowIso,
        level: 'prepare',
        summary: 'PR #42 等待确认',
        reason: 'review',
        question: null,
        options: [],
        recommendedIndex: null,
        answeredOption: null,
        status: 'notified',
        destination: 'wechat',
        workerSessionId: 'worker-42',
        subscriptionId: null,
        triageRestored: false,
        rawUrl: null,
        trustLevel: 'triage',
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      h.db.upsertDecision(decision);

      h.hub.notifyAdminMediaPending?.('wx:hold-urgent', true);

      await h.hub.dispatchAdminWechatMessage?.({
        session: 'wxid_owner',
        senderId: 'wxid_owner',
        text: '普通闲聊先等图片',
        seq: 301,
      });

      const listRes = await h.hub.dispatchAdminWechatMessage?.({
        session: 'wxid_owner',
        senderId: 'wxid_owner',
        text: '列表',
        seq: 302,
      });
      assert.equal(listRes?.handled, true);
      assert.match(listRes?.replyText ?? '', /\[#42\]/);

      const viewRes = await h.hub.dispatchAdminWechatMessage?.({
        session: 'wxid_owner',
        senderId: 'wxid_owner',
        text: '#42',
        seq: 303,
      });
      assert.equal(viewRes?.handled, true);
      assert.match(viewRes?.replyText ?? '', /PR #42 等待确认/);

      const quoteRes = await h.hub.dispatchAdminWechatMessage?.({
        session: 'wxid_owner',
        senderId: 'wxid_owner',
        text: '按方案一改',
        quotedText: '[#42] PR #42 等待确认',
        seq: 304,
      });
      assert.equal(quoteRes?.handled, true);
      assert.equal(h.followups.length, 1);
      assert.equal(h.followups[0]?.sessionId, 'worker-42');
      assert.match(h.followups[0]?.text ?? '', /按方案一改/);

      const execObj = {
        callId: 'call-1',
        name: 'bash',
        arguments: { command: 'rm -rf /tmp/demo' },
        agent: { id: 'owner-sess-1' },
      };
      h.router.approvals.capture(execObj);
      h.router.approvals.eligible(execObj, false);
      const approvalPromise = h.router.approvals.request(
        {
          callId: 'call-1',
          toolName: 'bash',
          agent: { id: 'owner-sess-1' },
          arguments: { command: 'rm -rf /tmp/demo' },
        },
        () => new Promise<string>(() => {}),
        { id: 'run-1' },
      );
      await delay(20);
      const pending = h.router.approvals.listPending();
      assert.equal(pending.length, 1);
      const code = pending[0]!.code;

      const approveRes = await h.hub.dispatchAdminWechatMessage?.({
        session: 'wxid_owner',
        senderId: 'wxid_owner',
        text: `确认 ${code}`,
        seq: 305,
      });
      assert.equal(approveRes?.handled, true);
      assert.equal(await approvalPromise, 'allowed-once');

      await delay(70);
      assert.equal(h.prompts.length, 0);

      h.hub.notifyAdminMediaPending?.('wx:hold-urgent', false);
      await delay(80);
      assert.equal(h.prompts.length, 1);
      assert.equal(h.prompts[0]?.text, '普通闲聊先等图片');
    } finally {
      h.cleanup();
    }
  });

  it('auto-releases stuck pending media holds after pendingMediaHoldMaxMs safety timeout', async () => {
    const h = createHarness({ ownerDebounceMs: 25, pendingMediaHoldMaxMs: 90 });
    try {
      h.hub.notifyAdminMediaPending?.('wx:stuck-1', true);
      await h.hub.dispatchAdminWechatMessage?.({
        session: 'wxid_owner',
        senderId: 'wxid_owner',
        text: '超时后应该自动放行',
        seq: 401,
      });

      await delay(50);
      assert.equal(h.prompts.length, 0);

      await delay(120);
      assert.equal(h.prompts.length, 1);
      assert.equal(h.prompts[0]?.text, '超时后应该自动放行');
    } finally {
      h.cleanup();
    }
  });

  it('appends thumbnail degradation notice in formatOwnerMessage and owner prompts only when imageThumbnailOnly is true', async () => {
    const notice =
      '（已等待原图同步超时，当前仅获取到低清缩略图，细节可能不清；如看不清小字请如实说明，必要时可调用 wxarc_read_media 静默拉取原图）';

    const degraded = formatOwnerMessage({
      session: 'wxid_owner',
      senderId: 'wxid_owner',
      text: '看看这个表',
      imagePath: ' /tmp/thumb.jpg ',
      imageThumbnailOnly: true,
    });
    assert.equal(degraded, `看看这个表\n[图片路径] /tmp/thumb.jpg${notice}`);

    const normal = formatOwnerMessage({
      session: 'wxid_owner',
      senderId: 'wxid_owner',
      text: '',
      imagePath: '/tmp/hd.jpg',
    });
    assert.equal(normal, '[图片路径] /tmp/hd.jpg');

    const explicitFalse = formatOwnerMessage({
      session: 'wxid_owner',
      senderId: 'wxid_owner',
      text: '',
      imagePath: '/tmp/hd2.jpg',
      imageThumbnailOnly: false,
    });
    assert.equal(explicitFalse, '[图片路径] /tmp/hd2.jpg');

    const h = createHarness({ ownerDebounceMs: 25, pendingMediaHoldMaxMs: 5000 });
    try {
      await h.hub.dispatchAdminWechatMessage?.({
        session: 'wxid_owner',
        senderId: 'wxid_owner',
        text: '',
        imagePath: '/tmp/thumb-only.jpg',
        imageThumbnailOnly: true,
        seq: 500,
      });
      await delay(80);
      assert.equal(h.prompts.length, 1);
      assert.equal(h.prompts[0]?.text, `[图片路径] /tmp/thumb-only.jpg${notice}`);
    } finally {
      h.cleanup();
    }
  });

  it('holds media-only owner batch for caption grace window and merges delayed caption into one single turn', async () => {
    const h = createHarness({
      ownerDebounceMs: 30,
      ownerMediaCaptionDebounceMs: 180,
      pendingMediaHoldMaxMs: 5000,
    });
    try {
      await h.hub.dispatchAdminWechatMessage?.({
        session: 'wxid_owner',
        senderId: 'wxid_owner',
        text: '[图片]',
        imagePath: '/tmp/lunch.jpg',
        seq: 601,
      });

      await delay(90);
      assert.equal(h.prompts.length, 0);

      await h.hub.dispatchAdminWechatMessage?.({
        session: 'wxid_owner',
        senderId: 'wxid_owner',
        text: '牛肉，青菜，米饭',
        seq: 602,
      });

      await delay(70);
      assert.equal(h.prompts.length, 1);
      assert.match(h.prompts[0]?.text ?? '', /\[图片路径\] \/tmp\/lunch\.jpg/);
      assert.match(h.prompts[0]?.text ?? '', /牛肉，青菜，米饭/);
    } finally {
      h.cleanup();
    }
  });
});

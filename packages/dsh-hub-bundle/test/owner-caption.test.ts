import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { apply as applyHub } from '@local/dsh-hub';
import { createWechatTransport } from '@local/dsh-connector-wxarc';
import { createRouterRuntime, openRouterDb } from '@local/dsh-router';

test('late owner caption replaces a pending photo answer and the next question sees the only sent reply', { timeout: 5000 }, async (t) => {
  const homeDir = mkdtempSync(join(tmpdir(), 'owner-caption-'));
  const hub = applyHub({}, { inMemory: true, tickIntervalMs: 0 });
  const db = openRouterDb({ inMemory: true });
  const owner = 'wxid_controller';
  const sent: string[] = [];
  const history: string[] = [];
  const sessions = new Set<string>();
  const first = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const delivered = Promise.withResolvers<void>();
  const draft = '照片里是两件衣服，想比较什么？';
  const caption = '这两件外套哪件更适合面试？';
  const answer = '第二件深蓝色的更合适。';
  const followup = '哪一件？';
  const transport = createWechatTransport({
    hub,
    config: { mode: 'http', bridgeToken: 'test' },
    fetchImpl: async (url, init) => {
      const path = new URL(url).pathname;
      let data: unknown;
      if (path.endsWith('/status')) data = { ok: true, healthy: true, controllerId: owner };
      else if (path.endsWith('/recent')) data = { healthy: true, messages: [] };
      else if (path.endsWith('/send')) {
        const payload = JSON.parse(String(init?.body));
        sent.push(payload.text);
        if (payload.text === answer) delivered.resolve();
        data = { status: 'sent' };
      } else throw Error(path);
      return { ok: true, status: 200, json: async () => data };
    },
  });
  hub.registerWechatTransport(transport);
  const router = createRouterRuntime({
    hub, db, homeDir, llm: null, ownerDebounceMs: 10,
    ctx: {
      on: () => () => {},
      sessionController: {
        create: async ({ sessionId }) => {
          assert.ok(sessionId);
          return { sessionId };
        },
        resolveAgent: async (sessionId) => ({ agent: { id: sessionId } }),
        prompt: async (input: Record<string, unknown>) => {
          sessions.add(String(input.sessionId));
          const text = (input.content as Array<{ text: string }>).map((p) => p.text).join('\n');
          const previous = history.at(-1);
          history.push(text);
          if (text === followup) return { text: previous === answer ? '深蓝色那件。' : '不清楚。' };
          if (text.includes(caption)) {
            history.push(answer);
            return { text: answer };
          }
          first.resolve();
          await release.promise;
          history.push(draft);
          return { text: draft };
        },
      },
    },
  });
  t.after(() => {
    release.resolve();
    router.dispose();
    db.close();
    rmSync(homeDir, { recursive: true, force: true });
  });
  const send = async (seq: number, text: string, imagePath?: string) => {
    const result = await hub.dispatchAdminWechatMessage({ session: owner, senderId: owner, text, seq, imagePath });
    assert.equal(result.handled, true);
  };
  await send(1, '[图片]', '/tmp/first.png');
  await send(2, '[图片]', '/tmp/second.png');
  const processing = router.ownerSession.flushPendingMessages();
  await first.promise;
  await send(3, caption);
  release.resolve();
  await processing;
  await delivered.promise;
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.match(history[0]!, /first\.png[\s\S]*second\.png/);
  assert.deepEqual(sent, [answer]);
  await send(4, followup);
  await router.ownerSession.flushPendingMessages();
  assert.deepEqual(sent, [answer, '深蓝色那件。']);
  assert.deepEqual([...sessions], [router.ownerSession.getSessionId()]);
});

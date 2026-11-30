import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Store } from '../src/core.js';
import { ImageReader } from '../src/images.js';
import {
  LOCAL_PHOTO_URL_RE,
  LOCAL_STICKER_URL_RE,
  NAS_PHOTO_URL_RE,
  NAS_STICKER_URL_RE,
  createWechatVaultProvider,
  formatNasSearchToolOutput,
  readWechatMedia,
  searchNasArchive,
} from '../src/index.js';
import { fetchNasJsonWithAuth, resolveNasAuthContext } from '../src/nas-search.js';
import type { FetchLike } from '../src/transport.js';

const THUMB_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6dGAAAAAASUVORK5CYII=',
  'base64',
);

function makeJpeg(width: number, height: number, fillByte = 0x22): Buffer {
  const soi = Buffer.from([0xff, 0xd8]);
  const app0 = Buffer.from([
    0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01,
    0x00, 0x00,
  ]);
  const sof0 = Buffer.alloc(13);
  sof0[0] = 0xff;
  sof0[1] = 0xc0;
  sof0.writeUInt16BE(11, 2);
  sof0[4] = 8;
  sof0.writeUInt16BE(height, 5);
  sof0.writeUInt16BE(width, 7);
  sof0[9] = 1;
  sof0[10] = 1;
  sof0[11] = 0x11;
  sof0[12] = 0;
  return Buffer.concat([soi, app0, sof0, Buffer.from([fillByte]), Buffer.from([0xff, 0xd9])]);
}

const HD_JPG_A = makeJpeg(800, 600, 0x11);
const HD_JPG_B = makeJpeg(800, 600, 0x33);
const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);
const HASH_HD = 'c'.repeat(64);

function jsonRes(body: unknown, status = 200, setCookie?: string) {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: {
      get: (k: string) => (setCookie && k.toLowerCase() === 'set-cookie' ? setCookie : null),
    },
    text: async () => JSON.stringify(body),
    json: async () => body,
  };
}

function bytesRes(buf: Buffer, status = 200) {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: () => null },
    arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
    text: async () => '',
    json: async () => ({}),
  };
}

test('nas-search: preserves compact media metadata only on media rows and reuses/refreshes login cookie on 401', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'wxarc-nas-meta-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, '访问密码.txt'), '访问密码：secret-pw\n');

  let loginCalls = 0;
  let expireOnce = false;
  const rows = [
    { id: 15, session: 'g@chatroom', sender: 'u1', text: '普通纯文本', ts: 1700000015, local_type: 1 },
    {
      id: 14, session: 'g@chatroom', sender: 'u1', text: '[图片]', ts: 1700000014, local_type: 3,
      rich: { media: { status: 'available' } }, original_available: false, can_download_original: true,
    },
    {
      id: 13, session: 'g@chatroom', sender: 'u1', text: '[动画表情]', ts: 1700000013, local_type: 47,
      media: { status: 'available' },
    },
    { id: 12, session: 'g@chatroom', sender: 'u1', text: '[语音]', ts: 1700000012, local_type: 34, media_status: 'missing' },
    { id: 11, session: 'g@chatroom', sender: 'u1', text: '[视频]', ts: 1700000011, local_type: 43, media_status: 'available' },
  ];

  const fetcher: FetchLike = async (url, init) => {
    if (url.endsWith('/api/login')) {
      loginCalls += 1;
      return jsonRes({ ok: true }, 200, `sid=tok${loginCalls}; Path=/`);
    }
    const cookie = (init?.headers as Record<string, string> | undefined)?.Cookie;
    if (expireOnce && cookie === 'sid=tok1') {
      expireOnce = false;
      return jsonRes({ error: 'expired' }, 401);
    }
    if (url.includes('/api/messages')) return jsonRes({ messages: rows });
    if (url.endsWith('/api/ping')) return jsonRes({ ok: true, cookie });
    throw new Error(`unexpected ${url}`);
  };

  const baseUrl = 'http://127.0.0.1:19801';
  const res = await searchNasArchive({ session: 'g@chatroom', limit: 10 }, { baseUrl, archivePath: dir, fetcher });
  const compact = formatNasSearchToolOutput(res);
  assert.equal(loginCalls, 1);

  const byId = new Map(compact.items.map((it) => [it.id, it]));
  const plain = byId.get(15)!;
  assert.equal('mediaKind' in plain, false);
  assert.equal('mediaStatus' in plain, false);
  assert.equal('originalAvailable' in plain, false);
  assert.equal('canDownloadOriginal' in plain, false);

  assert.deepEqual(
    {
      mediaKind: byId.get(14)?.mediaKind,
      mediaStatus: byId.get(14)?.mediaStatus,
      originalAvailable: byId.get(14)?.originalAvailable,
      canDownloadOriginal: byId.get(14)?.canDownloadOriginal,
    },
    { mediaKind: 'image', mediaStatus: 'available', originalAvailable: false, canDownloadOriginal: true },
  );
  assert.equal(byId.get(13)?.mediaKind, 'sticker');
  assert.equal(byId.get(12)?.mediaKind, 'voice');
  assert.equal(byId.get(12)?.mediaStatus, 'missing');
  assert.equal(byId.get(11)?.mediaKind, 'video');

  const auth = resolveNasAuthContext({ baseUrl, archivePath: dir, fetcher });
  const reused = (await fetchNasJsonWithAuth(`${baseUrl}/api/ping`, {}, auth)) as { cookie: string };
  assert.equal(loginCalls, 1);
  assert.equal(reused.cookie, 'sid=tok1');

  expireOnce = true;
  const refreshed = (await fetchNasJsonWithAuth(`${baseUrl}/api/ping`, {}, auth)) as { cookie: string };
  assert.equal(loginCalls, 2);
  assert.equal(refreshed.cookie, 'sid=tok2');
});

test('vault-provider: WechatVaultProvider.context preserves seq, eventId, and localType metadata', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'wxarc-vault-meta-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir);
  t.after(() => store.close());

  store.commit(
    'text',
    0,
    [
      { id: 501, kind: 'text', session: 'room@chatroom', sender: '甲', text: '前文', ts: 1700000100, local_type: 1 },
      { id: 502, kind: 'text', session: 'room@chatroom', sender: '乙', text: '[图片]', ts: 1700000101, local_type: 3 },
    ],
    1000,
  );
  const provider = createWechatVaultProvider({ db: store.db });
  const ctx = await provider.context?.('seq:2', { before: 1, after: 0 }, {
    allowedCircles: ['owner_private'],
    sessionId: 'owner',
    rootSessionId: 'owner',
    role: 'owner_session',
    tier: 3,
  });
  assert.ok(ctx);
  assert.equal(ctx.items.length, 2);
  assert.deepEqual(ctx.items[0]?.metadata, { seq: 1, eventId: 501, localType: 1 });
  assert.deepEqual(ctx.items[1]?.metadata, { seq: 2, eventId: 502, localType: 3 });
});

test('images: readOnDemand returns <35s thumbnail immediately without throwing and supports kind=message', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'wxarc-ondemand-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const paths: string[] = [];
  const nowSec = 1700001000;
  const recentEvent = { id: 88, kind: 'message', session: 'room@chatroom', text: '[图片]', ts: nowSec - 5, local_type: 3 };

  const reader = new ImageReader({
    dir,
    now: () => nowSec * 1000,
    listener: {
      base: 'http://127.0.0.1:28765',
      get: async (p: string) => {
        paths.push(p);
        return [{ ...recentEvent, media: { kind: 'image', status: 'available', url: '/preview/88', variant: 'thumb' } }];
      },
    },
    fetcher: async () => new Response(new Uint8Array(THUMB_PNG)),
  });

  const read = await reader.readOnDemand(recentEvent, new AbortController().signal);
  assert.equal(paths[0], '/ui/refresh?kind=message&ids=88');
  assert.equal(read.status, 'ok');
  assert.equal(read.thumbnailOnly, true);
  assert.equal(read.variant, 'thumb');
  assert.deepEqual(read.bytes, THUMB_PNG);
});

test('media-lookup: auto routing, index mode, sticker/hdOnly filters, SHA-256 dedupe, and strict URL allowlist', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'wxarc-media-route-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir);
  t.after(() => store.close());

  store.commit(
    'text',
    0,
    [
      { id: 10, kind: 'text', session: 'local@chatroom', sender: '甲', text: '[图片]', ts: 1700002001, local_type: 3 },
      { id: 11, kind: 'text', session: 'local@chatroom', sender: '甲', text: '[动画表情]', ts: 1700002002, local_type: 47 },
      { id: 12, kind: 'text', session: 'local@chatroom', sender: '乙', text: '[图片]', ts: 1700002003, local_type: 3 },
    ],
    1000,
  );

  let readCalls = 0;
  const mockImages: Pick<ImageReader, 'readOnDemand' | 'dir'> = {
    dir,
    readOnDemand: async (ev) => {
      readCalls += 1;
      const isThumb = ev.id === 10;
      const buf = isThumb ? THUMB_PNG : HD_JPG_A;
      return {
        status: 'ok',
        thumbnailOnly: isThumb,
        bytes: buf,
        image: { path: join(dir, `${ev.id}.jpg`), hash: isThumb ? 'h_thumb' : 'h_hd', mediaType: isThumb ? 'image/png' : 'image/jpeg', bytes: buf.length, source: `/preview/${ev.id}`, status: 'read', thumbnailOnly: isThumb },
      };
    },
  };

  let nasCalls = 0;
  const nasFetcher: FetchLike = async (url) => {
    nasCalls += 1;
    if (url.endsWith('/api/sessions')) return jsonRes([]);
    if (url.includes('/api/messages')) {
      return jsonRes({
        messages: [
          { id: 301, session: 'nas@chatroom', sender: 'u1', text: '[图片]', ts: 1700002100, local_type: 3, rich: { media: { status: 'available', url: `/media/${HASH_A}` } }, original_available: true },
          { id: 302, session: 'nas@chatroom', sender: 'u1', text: '[图片]', ts: 1700002101, local_type: 3, rich: { media: { status: 'available', url: `/media/${HASH_B}` } }, original_available: true },
          { id: 303, session: 'nas@chatroom', sender: 'u1', text: '[图片]', ts: 1700002102, local_type: 3, rich: { media: { status: 'available', url: 'https://evil.example/x.jpg' } }, original_available: true },
        ],
      });
    }
    if (url.endsWith(`/media/${HASH_A}`) || url.endsWith(`/media/${HASH_B}`)) return bytesRes(HD_JPG_A);
    throw new Error(`blocked fetch ${url}`);
  };

  const deps = { store, images: mockImages, nas: { baseUrl: 'http://127.0.0.1:19802', fetcher: nasFetcher } };

  const localHit = await readWechatMedia(deps, { session: 'local@chatroom', hdOnly: true });
  assert.equal(localHit.sourceUsed, 'local');
  assert.equal(nasCalls, 0);
  assert.equal(localHit.items.length, 1);
  assert.equal(localHit.items[0]?.eventId, 12);

  const beforeIdx = readCalls;
  const idxOnly = await readWechatMedia(deps, { session: 'local@chatroom', maxImages: 0 });
  assert.equal(readCalls, beforeIdx);
  assert.equal(idxOnly.returnedImageCount, 0);
  assert.equal(idxOnly.items.length, 2);
  assert.equal(idxOnly.items.every((i) => i.mediaKind === 'image' && i.bytes === undefined), true);

  const nasFallthrough = await readWechatMedia(deps, { session: 'nas@chatroom' });
  assert.equal(nasFallthrough.sourceUsed, 'nas');
  assert.ok(nasCalls > 0);
  assert.equal(nasFallthrough.returnedImageCount, 1);
  assert.equal(nasFallthrough.items.some((i) => i.nasMessageId === 303 && i.status === 'error'), true);
  assert.equal(LOCAL_PHOTO_URL_RE.test('/preview/12'), true);
  assert.equal(LOCAL_STICKER_URL_RE.test(`/emoji/${'a'.repeat(32)}`), true);
  assert.equal(NAS_PHOTO_URL_RE.test(`/media/${HASH_A}`), true);
  assert.equal(NAS_STICKER_URL_RE.test('/emoji/99'), true);
  assert.equal(NAS_PHOTO_URL_RE.test('https://evil.example/x.jpg'), false);
});

test('media-lookup-nas: enforces all 6 downloadOriginal guardrails, polling happy path, fallbacks, and readonly downgrade', async () => {
  let nowMs = 1_000_000;
  let workerOnline = true;
  let pollMode: 'complete' | 'failed' | 'timeout' = 'complete';
  let pollStep = 0;
  const ops: Array<{ method: string; url: string }> = [];

  const msgMap: Record<number, Record<string, unknown>> = {
    401: { id: 401, session: 's@chatroom', sender: 'u', text: '[图片]', ts: 1700003001, local_type: 3, rich: { media: { status: 'available', url: `/media/${HASH_A}` } }, original_available: true, can_download_original: false },
    402: { id: 402, session: 's@chatroom', sender: 'u', text: '[图片]', ts: 1700003002, local_type: 3, rich: { media: { status: 'available', url: `/media/${HASH_A}` } }, original_available: false, can_download_original: false },
    403: { id: 403, session: 's@chatroom', sender: 'u', text: '[图片]', ts: 1700003003, local_type: 3, rich: { media: { status: 'available', url: `/media/${HASH_A}` } }, original_available: false, can_download_original: true },
  };

  const fetcher: FetchLike = async (url, init) => {
    const method = init?.method ?? 'GET';
    ops.push({ method, url });
    if (url.endsWith('/api/sessions')) return jsonRes([]);
    const msgMatch = url.match(/\/api\/message\/(\d+)$/);
    if (msgMatch) return jsonRes(msgMap[Number(msgMatch[1])]!);
    if (url.includes('/api/downloads') && method === 'GET') {
      if (pollStep === 0) return jsonRes({ worker_online: workerOnline, jobs: [] });
      if (pollMode === 'complete') {
        return jsonRes({ worker_online: true, jobs: [{ message_id: 403, status: 'completed', result: { url: `/media/${HASH_HD}` } }] });
      }
      if (pollMode === 'failed') {
        return jsonRes({ worker_online: true, jobs: [{ message_id: 403, status: 'failed', error: 'expired_on_wechat' }] });
      }
      return jsonRes({ worker_online: true, jobs: [{ message_id: 403, status: 'running' }] });
    }
    if (url.endsWith('/api/downloads') && method === 'POST') {
      pollStep += 1;
      return jsonRes({ job: { message_id: 403, status: 'queued' } });
    }
    if (url.endsWith(`/media/${HASH_A}`)) return bytesRes(THUMB_PNG);
    if (url.endsWith(`/media/${HASH_HD}`)) return bytesRes(HD_JPG_B);
    throw new Error(`unexpected ${method} ${url}`);
  };

  const deps = {
    nas: { baseUrl: 'http://127.0.0.1:19803', fetcher },
    now: () => nowMs,
    pollIntervalMs: 100,
    downloadTimeoutMs: 250,
    sleep: async (ms: number) => {
      nowMs += ms;
    },
  };

  await assert.rejects(() => readWechatMedia(deps, { session: 's@chatroom', downloadOriginal: true }), /1–2 个 nasMessageIds/);
  await assert.rejects(() => readWechatMedia(deps, { nasMessageIds: [401, 402, 403], downloadOriginal: true }), /最多支持 2 个/);
  await assert.rejects(() => readWechatMedia(deps, { source: 'local', nasMessageIds: [403], downloadOriginal: true }), /NAS/);

  const already = await readWechatMedia(deps, { nasMessageIds: [401], downloadOriginal: true });
  assert.equal(already.items[0]?.downloadStatus, 'already_available');

  const unsupported = await readWechatMedia(deps, { nasMessageIds: [402], downloadOriginal: true });
  assert.equal(unsupported.items[0]?.downloadStatus, 'not_supported');

  workerOnline = false;
  const offline = await readWechatMedia(deps, { nasMessageIds: [403], downloadOriginal: true });
  assert.equal(offline.items[0]?.downloadStatus, 'worker_offline');
  assert.equal(offline.items[0]?.thumbnailOnly, true);
  assert.equal(ops.some((o) => o.method === 'POST'), false);

  workerOnline = true;
  pollStep = 0;
  pollMode = 'complete';
  const okDl = await readWechatMedia(deps, { nasMessageIds: [403], downloadOriginal: true });
  assert.equal(okDl.items[0]?.downloadStatus, 'downloaded');
  assert.equal(okDl.items[0]?.originalAvailable, true);
  assert.equal(okDl.items[0]?.thumbnailOnly, false);

  pollStep = 0;
  pollMode = 'failed';
  const failDl = await readWechatMedia(deps, { nasMessageIds: [403], downloadOriginal: true });
  assert.equal(failDl.items[0]?.downloadStatus, 'failed');
  assert.equal(failDl.items[0]?.status, 'ok');
  assert.equal(failDl.items[0]?.thumbnailOnly, true);

  pollStep = 0;
  pollMode = 'timeout';
  const timeoutDl = await readWechatMedia(deps, { nasMessageIds: [403], downloadOriginal: true });
  assert.equal(timeoutDl.items[0]?.downloadStatus, 'timed_out');
  assert.equal(timeoutDl.items[0]?.status, 'ok');
  assert.equal(timeoutDl.items[0]?.thumbnailOnly, true);
  assert.equal(ops.some((o) => o.method === 'DELETE' || o.url.includes('cancel')), false);

  const postCountBeforeReadonly = ops.filter((o) => o.method === 'POST').length;
  const readonlyDl = await readWechatMedia(
    deps,
    { nasMessageIds: [403], downloadOriginal: true },
    { allowDownloadOriginal: false },
  );
  assert.equal(readonlyDl.items[0]?.downloadStatus, 'readonly_in_group_turn');
  assert.equal(ops.filter((o) => o.method === 'POST').length, postCountBeforeReadonly);
});

test('media-lookup-nas: open-ended desc query stops early without FTS, paginates cleanly past window cap, switches to FTS on deep skip, and never loops on stalled cursor', async () => {
  const totalPages = 20;
  const pageByCursor = new Map<string, { messages: Array<Record<string, unknown>>; next: string | null }>();
  const mediaBytes = new Map<string, Buffer>();
  let nextId = 2000;
  let nextTs = 1700100000;
  const expectedIds: number[] = [];

  for (let p = 0; p < totalPages; p += 1) {
    const key = p === 0 ? '' : `p${p}`;
    const messages: Array<Record<string, unknown>> = [];
    if (p === 18) {
      messages.push({ id: nextId, session: 'open@chatroom', sender: 'u1', text: '纯文本', ts: nextTs, local_type: 1 });
      nextId -= 1;
      nextTs -= 10;
    } else {
      const countOnPage = p === 19 ? 1 : 2;
      for (let j = 0; j < countOnPage; j += 1) {
        const id = nextId;
        const hash = id.toString(16).padStart(64, '0');
        mediaBytes.set(`/media/${hash}`, makeJpeg(640, 480, id & 0xff));
        expectedIds.push(id);
        messages.push({
          id,
          session: 'open@chatroom',
          sender: 'u1',
          text: '[图片]',
          ts: nextTs,
          local_type: 3,
          rich: { media: { status: 'available', url: `/media/${hash}` } },
          original_available: true,
        });
        nextId -= 1;
        nextTs -= 10;
      }
    }
    pageByCursor.set(key, { messages, next: p + 1 < totalPages ? `p${p + 1}` : null });
  }

  const seenUrls: string[] = [];
  const fetcher: FetchLike = async (url) => {
    seenUrls.push(url);
    if (url.endsWith('/api/sessions')) return jsonRes([]);
    if (url.includes('/api/messages')) {
      const parsed = new URL(url);
      const before = parsed.searchParams.get('before') ?? '';
      return jsonRes(pageByCursor.get(before) ?? { messages: [], next: null });
    }
    const mediaPath = new URL(url).pathname;
    const buf = mediaBytes.get(mediaPath);
    if (buf) return bytesRes(buf);
    throw new Error(`unexpected ${url}`);
  };

  const deps = { nas: { baseUrl: 'http://127.0.0.1:19804', fetcher } };

  const first = await readWechatMedia(deps, {
    source: 'nas',
    session: 'open@chatroom',
    order: 'desc',
    maxImages: 2,
  });
  const firstMsgCalls = seenUrls.filter((u) => u.includes('/api/messages'));
  assert.ok(firstMsgCalls.length >= 1 && firstMsgCalls.length <= 2);
  assert.equal(firstMsgCalls.some((u) => u.includes('q=')), false);
  assert.equal(first.items.length, 2);
  assert.equal(first.hasMore, true);
  assert.ok(first.nextCursor);

  const collectedIds: number[] = first.items.map((i) => i.nasMessageId!);
  let cursor: string | undefined = first.nextCursor;
  let hops = 0;
  while (cursor) {
    hops += 1;
    assert.ok(hops <= 30, 'pagination loop exceeded expected hops');
    const page = await readWechatMedia(deps, {
      source: 'nas',
      session: 'open@chatroom',
      order: 'desc',
      maxImages: 2,
      cursor,
    });
    for (const item of page.items) {
      collectedIds.push(item.nasMessageId!);
    }
    if (!page.hasMore) {
      assert.equal(page.nextCursor, undefined);
      cursor = undefined;
    } else {
      assert.ok(page.nextCursor);
      cursor = page.nextCursor;
    }
  }
  assert.deepEqual(collectedIds, expectedIds);

  const deepUrls: string[] = [];
  let skipCall = 0;
  const deepFetcher: FetchLike = async (url) => {
    deepUrls.push(url);
    if (url.endsWith('/api/sessions')) return jsonRes([]);
    if (url.includes('/api/messages')) {
      skipCall += 1;
      const parsed = new URL(url);
      if (parsed.searchParams.get('q') === '[图片]') {
        return jsonRes({
          messages: [
            {
              id: 500,
              session: 'deep@chatroom',
              sender: 'u1',
              text: '[图片]',
              ts: 1700000100,
              local_type: 3,
              rich: { media: { status: 'available', url: `/media/${HASH_A}` } },
              original_available: true,
            },
          ],
          next: null,
        });
      }
      return jsonRes({
        messages: [
          {
            id: 9000 - skipCall,
            session: 'deep@chatroom',
            sender: 'u1',
            text: '较新消息',
            ts: 1700200000 - skipCall * 60,
            local_type: 1,
          },
        ],
        next: `skip${skipCall}`,
      });
    }
    if (url.endsWith(`/media/${HASH_A}`)) return bytesRes(HD_JPG_A);
    throw new Error(`unexpected ${url}`);
  };
  const deepRes = await readWechatMedia(
    { nas: { baseUrl: 'http://127.0.0.1:19805', fetcher: deepFetcher } },
    { source: 'nas', session: 'deep@chatroom', until: '2023-11-15', maxImages: 2 },
  );
  const deepMsgUrls = deepUrls.filter((u) => u.includes('/api/messages'));
  assert.equal(deepMsgUrls.slice(0, 6).some((u) => u.includes('q=')), false);
  assert.equal(deepMsgUrls.some((u) => new URL(u).searchParams.get('q') === '[图片]'), true);
  assert.equal(deepRes.items.length, 1);
  assert.equal(deepRes.items[0]?.nasMessageId, 500);

  const stalledFetcher: FetchLike = async (url) => {
    if (url.endsWith('/api/sessions')) return jsonRes([]);
    if (url.includes('/api/messages')) {
      return jsonRes({
        messages: [{ id: 1, session: 'stalled@chatroom', sender: 'u1', text: '文本', ts: 1700000500, local_type: 1 }],
        next: 'stuck_cursor',
      });
    }
    throw new Error(`unexpected ${url}`);
  };
  const stalledRes = await readWechatMedia(
    { nas: { baseUrl: 'http://127.0.0.1:19806', fetcher: stalledFetcher } },
    { source: 'nas', session: 'stalled@chatroom', maxImages: 2 },
  );
  assert.equal(stalledRes.items.length, 0);
  assert.equal(stalledRes.hasMore, false);
  assert.equal(stalledRes.nextCursor, undefined);
});

test('media-lookup: rejects empty selector-less arguments to prevent unbounded global scans', async () => {
  await assert.rejects(() => readWechatMedia({}, {}), /至少需要提供一个定位条件/);
  await assert.rejects(() => readWechatMedia({}, { source: 'auto', maxImages: 2 }), /至少需要提供一个定位条件/);
});

test('media-lookup: source=auto with hdOnly=true falls through to NAS when local only has thumbnails', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'wxarc-hd-fallthrough-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir);
  t.after(() => store.close());

  store.commit(
    'text',
    0,
    [
      { id: 701, kind: 'text', session: 'shared@chatroom', sender: '甲', text: '[图片]', ts: 1700005001, local_type: 3 },
      { id: 702, kind: 'text', session: 'shared@chatroom', sender: '乙', text: '[图片]', ts: 1700005002, local_type: 3 },
    ],
    1000,
  );

  const mockImages: Pick<ImageReader, 'readOnDemand' | 'dir'> = {
    dir,
    readOnDemand: async (ev) => ({
      status: 'ok',
      thumbnailOnly: true,
      bytes: THUMB_PNG,
      image: {
        path: join(dir, `${ev.id}.png`),
        hash: `thumb_${ev.id}`,
        mediaType: 'image/png',
        bytes: THUMB_PNG.length,
        source: `/preview/${ev.id}`,
        status: 'read',
        thumbnailOnly: true,
      },
    }),
  };

  let nasQueries = 0;
  const nasFetcher: FetchLike = async (url) => {
    if (url.endsWith('/api/sessions')) return jsonRes([]);
    if (url.includes('/api/messages')) {
      nasQueries += 1;
      return jsonRes({
        messages: [
          {
            id: 901,
            session: 'shared@chatroom',
            sender: '甲',
            text: '[图片]',
            ts: 1700005001,
            local_type: 3,
            rich: { media: { status: 'available', url: `/media/${HASH_HD}` } },
            original_available: true,
          },
        ],
      });
    }
    if (url.endsWith(`/media/${HASH_HD}`)) return bytesRes(HD_JPG_B);
    throw new Error(`unexpected ${url}`);
  };

  const deps = { store, images: mockImages, nas: { baseUrl: 'http://127.0.0.1:19807', fetcher: nasFetcher } };

  const localOnly = await readWechatMedia(deps, { source: 'local', session: 'shared@chatroom', hdOnly: true });
  assert.equal(localOnly.totalMatchedImages, 0);
  assert.equal(localOnly.sourceUsed, 'none');
  assert.equal(localOnly.items.length, 0);

  const autoRes = await readWechatMedia(deps, { source: 'auto', session: 'shared@chatroom', hdOnly: true });
  assert.equal(nasQueries, 1);
  assert.equal(autoRes.sourceUsed, 'nas');
  assert.equal(autoRes.items.length, 1);
  assert.equal(autoRes.items[0]?.nasMessageId, 901);
  assert.equal(autoRes.items[0]?.originalAvailable, true);
  assert.equal(autoRes.items[0]?.thumbnailOnly, false);
});

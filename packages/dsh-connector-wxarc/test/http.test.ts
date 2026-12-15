import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { allowed, apply, checkWxarcRequestAuth, type WxarcPeerLike } from '../src/index.js';

test('browser trust fence accepts same origin, rejects foreign Origin, Host and fetch metadata', () => {
  const req = (headers: Record<string, string | undefined>) => ({ headers });
  assert.equal(allowed(req({ host: '127.0.0.1:3080' }), 3080), true);
  assert.equal(
    allowed(req({ host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3080' }), 3080),
    true,
  );
  assert.equal(allowed(req({ host: 'evil.test:3080' }), 3080), false);
  assert.equal(allowed(req({ host: '127.0.0.1:3080', origin: 'http://evil.test' }), 3080), false);
  assert.equal(
    allowed(req({ host: '127.0.0.1:3080', 'sec-fetch-site': 'same-site' }), 3080),
    false,
  );
});

test('mounted plugin exposes read-only HTTP and tools, reports unavailable source, disposes cleanly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wxarc-http-'));
  const disposers: Array<() => unknown> = [];
  const definitions: Array<Record<string, any>> = [];
  let handler!: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void;
  const server = createServer((req, res) => {
    void handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  let llmAutoTagCalls = 0;
  let visionModalities = ['text', 'image'];
  const ctx = {
    on: () => () => {},
    systemPrompt: { section: () => () => {} },
    agents: { get: () => undefined },
    attachments: {
      saveImage: async (input: { data: Buffer; mediaType: string; name?: string }) => ({
        attachmentId: `att_${llmAutoTagCalls + 1}`,
        mediaType: input.mediaType,
        bytes: input.data.length,
        width: 224,
        height: 224,
        name: input.name,
      }),
    },
    llm: {
      listProviders: () => [{ id: 'openai', name: 'OpenAI' }],
      resolveModelInfo: async () => ({ inputModalities: visionModalities }),
      prepareCall: async () => {
        llmAutoTagCalls += 1;
        return {
          config: {},
          stream: async function* () {
            yield {
              type: 'text-delta',
              text: JSON.stringify({ caption: 'AI识别小猫', tags: ['AI标签', '可爱猫'] }),
            };
            yield { type: 'finish', reason: { kind: 'stop' } };
          },
        };
      },
    },
    connection: {
      requestRejection: (req: IncomingMessage) =>
        req.headers.cookie === 'test-auth=yes' ? undefined : 401,
    },
    webServer: {
      host: '127.0.0.1',
      port,
      register: (route: { handler: typeof handler }) => {
        handler = route.handler;
        return () => {};
      },
    },
    effect: (fn: () => () => unknown) => disposers.push(fn()),
    inject: (_keys: string[], fn: (child: any) => void) =>
      fn({
        effect: (effectFn: () => () => unknown) => disposers.push(effectFn()),
        tools: {
          register: (tool: Record<string, any>) => {
            definitions.push(tool);
            return () => {};
          },
        },
      }),
    logger: { info() {} },
  };
  try {
    apply(ctx, { stateDir: dir, url: 'http://127.0.0.1:1', pollMs: 3000, retain: 1000 });
    const get = (path: string, opts: RequestInit = {}) =>
      fetch(`http://127.0.0.1:${port}/wxarc/${path}`, {
        ...opts,
        headers: { Cookie: 'test-auth=yes', ...(opts.headers as Record<string, string>) },
      });
    const status = (await (await get('status')).json()) as { healthy: boolean };
    assert.equal(status.healthy, false);
    assert.equal((await get('events')).status, 200);
    assert.equal((await get('events', { headers: { Cookie: '' } })).status, 401);
    assert.equal((await get('events?limit=-1')).status, 400);
    assert.equal((await get('status', { method: 'POST' })).status, 405);
    assert.equal((await get('status', { headers: { Origin: 'http://evil.test' } })).status, 403);
    assert.equal((await get('missing')).status, 404);
    const people = (await (await get('personas')).json()) as {
      personas: Array<Record<string, any>>;
    };
    assert.equal(people.personas.length, 3);
    assert.equal((await get('personas', { headers: { Cookie: '' } })).status, 401);
    const post = (path: string, value: unknown, method = 'POST') =>
      get(path, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(value),
      });
    const fiction = people.personas.find((p) => p.id === 'fiction')!;
    assert.equal(
      (await post('personas/fiction', { persona: { ...fiction, character: '' }, revision: 1 }, 'PUT'))
        .status,
      200,
    );
    assert.equal(
      (await post('personas/fiction/activate', { revision: 0, personaRevision: 2 })).status,
      409,
    );
    const original = people.personas.find((p) => p.id === 'original')!;
    assert.equal(
      (
        await post(
          'personas/original',
          { persona: { ...original, name: '测试人物' }, revision: 1 },
          'PUT',
        )
      ).status,
      200,
    );
    assert.equal(
      (await post('personas/original', { persona: original, revision: 1 }, 'PUT')).status,
      409,
    );
    assert.equal(
      (await post('personas/original/activate', { revision: 0, personaRevision: 2 })).status,
      200,
    );
    assert.equal(
      ((await (await get('automation')).json()) as { policy: { personaId: string } }).policy
        .personaId,
      'original',
    );
    assert.equal(
      (await post('personas/original/preview', { text: '测试', kind: 'text', revision: 2 })).status,
      409,
    );
    assert.deepEqual(
      definitions.map((d) => d.name),
      [
        'wxarc_sticker_search',
        'wxarc_sticker_library',
        'wxarc_status',
        'wxarc_messages',
        'wxarc_targets',
        'wxarc_nas_search',
        'wxarc_read_media',
      ],
    );
    await assert.rejects(
      () => definitions.find((d) => d.name === 'wxarc_status')!.execute({}),
      /NAS_SEARCH_FORBIDDEN|OWNER_TOOL_FORBIDDEN|仅允许/,
    );
    await assert.rejects(
      () => definitions.find((d) => d.name === 'wxarc_messages')!.execute({}),
      /NAS_SEARCH_FORBIDDEN|OWNER_TOOL_FORBIDDEN|仅允许/,
    );
    const rendered = definitions
      .find((d) => d.name === 'wxarc_sticker_search')!
      .output.render(
        {},
        {
          ticket: 'test',
          image: {
            attachmentId: 'image-id',
            mediaType: 'image/jpeg',
            bytes: 100,
            width: 424,
            height: 160,
          },
        },
      );
    assert.equal(rendered[1].attachment.attachmentId, 'image-id');
    assert.equal(rendered[1].data, undefined);
  } finally {
    for (const dispose of disposers.reverse()) {
      await dispose();
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('/wxarc/automation caches targets by text max_seq and refreshes when new text events arrive', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wxarc-http-targets-'));
  const disposers: Array<() => unknown> = [];
  let handler!: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void;
  const server = createServer((req, res) => {
    void handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  let llmAutoTagCalls = 0;
  let visionModalities = ['text', 'image'];
  const ctx = {
    on: () => () => {},
    systemPrompt: { section: () => () => {} },
    agents: { get: () => undefined },
    attachments: {
      saveImage: async (input: { data: Buffer; mediaType: string; name?: string }) => ({
        attachmentId: `att_${llmAutoTagCalls + 1}`,
        mediaType: input.mediaType,
        bytes: input.data.length,
        width: 224,
        height: 224,
        name: input.name,
      }),
    },
    llm: {
      listProviders: () => [{ id: 'openai', name: 'OpenAI' }],
      resolveModelInfo: async () => ({ inputModalities: visionModalities }),
      prepareCall: async () => {
        llmAutoTagCalls += 1;
        return {
          config: {},
          stream: async function* () {
            yield {
              type: 'text-delta',
              text: JSON.stringify({ caption: 'AI识别小猫', tags: ['AI标签', '可爱猫'] }),
            };
            yield { type: 'finish', reason: { kind: 'stop' } };
          },
        };
      },
    },
    connection: {
      requestRejection: (req: IncomingMessage) =>
        req.headers.cookie === 'test-auth=yes' ? undefined : 401,
    },
    webServer: {
      host: '127.0.0.1',
      port,
      register: (route: { handler: typeof handler }) => {
        handler = route.handler;
        return () => {};
      },
    },
    effect: (fn: () => () => unknown) => disposers.push(fn()),
    inject: (_keys: string[], fn: (child: any) => void) =>
      fn({
        effect: (effectFn: () => () => unknown) => disposers.push(effectFn()),
        tools: { register: () => () => {} },
      }),
    logger: { info() {} },
  };
  try {
    apply(ctx, { stateDir: dir, url: 'http://127.0.0.1:1', pollMs: 3000, retain: 1000 });
    const getTargets = async () =>
      (
        (await (
          await fetch(`http://127.0.0.1:${port}/wxarc/automation`, {
            headers: { Cookie: 'test-auth=yes' },
          })
        ).json()) as { targets: Array<{ id: string; title: string }> }
      ).targets;
    assert.deepEqual(await getTargets(), []);
    const db = new DatabaseSync(join(dir, 'events.sqlite'));
    try {
      db.prepare("INSERT INTO events(kind,event_id,payload,received_at) VALUES ('text',1,?,?)").run(
        JSON.stringify({
          id: 1,
          kind: 'text',
          session: 'peer1',
          session_name: 'Alice',
          text: 'hi',
          ts: 1000,
        }),
        new Date().toISOString(),
      );
      assert.deepEqual(await getTargets(), [{ id: 'peer1', title: 'Alice' }]);
      db.prepare("UPDATE events SET payload=? WHERE kind='text' AND event_id=1").run(
        JSON.stringify({
          id: 1,
          kind: 'text',
          session: 'peer1',
          session_name: 'Mutated',
          text: 'hi',
          ts: 1000,
        }),
      );
      db.prepare("INSERT INTO events(kind,event_id,payload,received_at) VALUES ('sns',1,?,?)").run(
        JSON.stringify({
          id: 1,
          kind: 'sns',
          user_name: 'author',
          text: 'post',
          ts: 1001,
        }),
        new Date().toISOString(),
      );
      assert.deepEqual(await getTargets(), [{ id: 'peer1', title: 'Alice' }]);
      db.prepare("INSERT INTO events(kind,event_id,payload,received_at) VALUES ('text',2,?,?)").run(
        JSON.stringify({
          id: 2,
          kind: 'text',
          session: 'peer2',
          session_name: 'Bob',
          text: 'yo',
          ts: 1002,
        }),
        new Date().toISOString(),
      );
      const refreshed = (await getTargets()).sort((a, b) => a.id.localeCompare(b.id));
      assert.deepEqual(refreshed, [
        { id: 'peer1', title: 'Mutated' },
        { id: 'peer2', title: 'Bob' },
      ]);
    } finally {
      db.close();
    }
  } finally {
    for (const dispose of disposers.reverse()) {
      await dispose();
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTestGif(width = 24, height = 24, frames = 2, seed = 1): Buffer {
  const header = Buffer.alloc(19);
  header.write('GIF89a', 0, 6, 'ascii');
  header.writeUInt16LE(width, 6);
  header.writeUInt16LE(height, 8);
  header[10] = 0x80;
  header.set([seed & 0xff, (seed * 7) & 0xff, 0, 255, 255, 255], 13);
  const parts: Buffer[] = [header];
  for (let i = 0; i < frames; i++) {
    parts.push(Buffer.from([0x21, 0xf9, 0x04, 0x00, 0x0a, 0x00, 0x00, 0x00]));
    parts.push(Buffer.from([0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0, 0x02, 0x02, 0x44, 0x01, 0x00]));
  }
  parts.push(Buffer.from([0x3b]));
  return Buffer.concat(parts);
}

test('/wxarc/stickers* HTTP endpoints support import, browse, search, image, patch, delete, and validation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wxarc-http-stickers-'));
  const disposers: Array<() => unknown> = [];
  let handler!: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void;
  const server = createServer((req, res) => {
    void handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  let llmAutoTagCalls = 0;
  let visionModalities = ['text', 'image'];
  const ctx = {
    on: () => () => {},
    systemPrompt: { section: () => () => {} },
    agents: { get: () => undefined },
    attachments: {
      saveImage: async (input: { data: Buffer; mediaType: string; name?: string }) => ({
        attachmentId: `att_${llmAutoTagCalls + 1}`,
        mediaType: input.mediaType,
        bytes: input.data.length,
        width: 224,
        height: 224,
        name: input.name,
      }),
    },
    llm: {
      listProviders: () => [{ id: 'openai', name: 'OpenAI' }],
      resolveModelInfo: async () => ({ inputModalities: visionModalities }),
      prepareCall: async () => {
        llmAutoTagCalls += 1;
        return {
          config: {},
          stream: async function* () {
            yield {
              type: 'text-delta',
              text: JSON.stringify({ caption: 'AI识别小猫', tags: ['AI标签', '可爱猫'] }),
            };
            yield { type: 'finish', reason: { kind: 'stop' } };
          },
        };
      },
    },
    connection: {
      requestRejection: (req: IncomingMessage) =>
        req.headers.cookie === 'test-auth=yes' ? undefined : 401,
    },
    webServer: {
      host: '127.0.0.1',
      port,
      register: (route: { handler: typeof handler }) => {
        handler = route.handler;
        return () => {};
      },
    },
    effect: (fn: () => () => unknown) => disposers.push(fn()),
    inject: (_keys: string[], fn: (child: any) => void) =>
      fn({
        effect: (effectFn: () => () => unknown) => disposers.push(effectFn()),
        tools: { register: () => () => {} },
      }),
    logger: { info() {} },
  };
  try {
    apply(ctx, { stateDir: dir, url: 'http://127.0.0.1:1', pollMs: 3000, retain: 1000 });
    const req = (path: string, opts: RequestInit = {}) =>
      fetch(`http://127.0.0.1:${port}${path}`, {
        ...opts,
        headers: { Cookie: 'test-auth=yes', ...(opts.headers as Record<string, string>) },
      });
    const reqJson = (path: string, method: string, payload: unknown) =>
      req(path, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });

    assert.equal((await req('/wxarc/stickers', { headers: { Cookie: '' } })).status, 401);
    assert.equal(
      (await req('/wxarc/stickers', { headers: { Origin: 'http://evil.test' } })).status,
      403,
    );
    assert.equal((await req('/wxarc/stickers', { method: 'POST' })).status, 405);
    assert.equal((await req('/wxarc/stickers?limit=0')).status, 400);
    assert.equal((await req('/wxarc/stickers?limit=101')).status, 400);
    assert.equal((await req('/wxarc/stickers?offset=-1')).status, 400);
    assert.equal((await req('/wxarc/stickers?source=unknown')).status, 400);

    const emptyRes = (await (await req('/wxarc/stickers')).json()) as Record<string, any>;
    assert.deepEqual(emptyRes.items, []);
    assert.equal(emptyRes.total, 0);
    assert.equal(emptyRes.hasMore, false);
    assert.equal(emptyRes.stats.count, 0);
    assert.equal(emptyRes.stats.totalCount, 0);

    const animGif = makeTestGif(32, 32, 2, 11);
    const staticGif = makeTestGif(40, 40, 1, 22);
    const uploadRes = await reqJson('/wxarc/stickers/import', 'POST', {
      dataBase64: `data:image/gif;base64,${animGif.toString('base64')}`,
      filename: 'cat.gif',
      mime: 'image/gif',
      tags: ['猫猫', '开心'],
      caption: '开心小猫',
    });
    assert.equal(uploadRes.status, 200);
    const uploaded = (await uploadRes.json()) as Record<string, any>;
    assert.equal(uploaded.ok, true);
    assert.equal(uploaded.added, true);
    assert.equal(uploaded.duplicate, false);
    assert.equal(uploaded.item.caption, '开心小猫');
    assert.deepEqual(uploaded.item.tags, ['猫猫', '开心']);
    assert.equal(uploaded.item.animated, true);
    assert.equal(
      uploaded.item.imageUrl,
      `/wxarc/stickers/${encodeURIComponent(uploaded.item.id)}/image`,
    );

    const dupRes = (await (
      await reqJson('/wxarc/stickers/import', 'POST', {
        dataBase64: animGif.toString('base64'),
        tags: ['哈哈'],
      })
    ).json()) as Record<string, any>;
    assert.equal(dupRes.ok, true);
    assert.equal(dupRes.added, false);
    assert.equal(dupRes.duplicate, true);
    assert.deepEqual(dupRes.item.tags, ['猫猫', '开心', '哈哈']);

    const localGifPath = join(dir, 'static-local.gif');
    writeFileSync(localGifPath, staticGif);
    const pathRes = await reqJson('/wxarc/stickers/import', 'POST', {
      filePath: localGifPath,
      tags: ['猫猫', '发呆'],
      caption: '静态发呆猫',
    });
    assert.equal(pathRes.status, 200);
    const pathImported = (await pathRes.json()) as Record<string, any>;
    assert.equal(pathImported.ok, true);
    assert.equal(pathImported.added, true);
    assert.equal(pathImported.item.animated, false);

    assert.equal(
      (await reqJson('/wxarc/stickers/import', 'POST', { filePath: 'relative.gif' })).status,
      400,
    );
    assert.equal(
      (
        await reqJson('/wxarc/stickers/import', 'POST', {
          dataBase64: Buffer.from('not-an-image').toString('base64'),
          filename: 'fake.gif',
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await reqJson('/wxarc/stickers/import', 'POST', {
          dataBase64: animGif.toString('base64'),
          filename: 'bad.txt',
        })
      ).status,
      400,
    );
    assert.equal((await reqJson('/wxarc/stickers/import', 'POST', {})).status, 400);

    const listPage1 = (await (await req('/wxarc/stickers?limit=1&offset=0')).json()) as Record<
      string,
      any
    >;
    assert.equal(listPage1.total, 2);
    assert.equal(listPage1.items.length, 1);
    assert.equal(listPage1.hasMore, true);
    assert.equal(listPage1.stats.count, 2);
    assert.equal(listPage1.stats.totalCount, 2);
    assert.equal(listPage1.stats.animatedCount, 1);
    assert.equal(listPage1.stats.bySource.manual, 2);

    const searchAnim = (await (
      await req('/wxarc/stickers?query=%E7%8C%AB%E7%8C%AB&animatedOnly=1&source=manual')
    ).json()) as Record<string, any>;
    assert.equal(searchAnim.total, 1);
    assert.equal(searchAnim.items[0].id, uploaded.item.id);
    assert.equal(searchAnim.hasMore, false);

    const imgResp = await req(uploaded.item.imageUrl);
    assert.equal(imgResp.status, 200);
    assert.equal(imgResp.headers.get('content-type'), 'image/gif');
    assert.equal(imgResp.headers.get('cache-control'), 'private, max-age=3600');
    const imgBuf = Buffer.from(await imgResp.arrayBuffer());
    assert.deepEqual(imgBuf, animGif);
    assert.equal((await req('/wxarc/stickers/missing1234/image')).status, 404);
    assert.equal((await req('/wxarc/stickers/bad!id/image')).status, 400);

    assert.equal(
      (await reqJson(`/wxarc/stickers/${uploaded.item.id}`, 'PATCH', { tags: 'not-array' })).status,
      400,
    );
    assert.equal(
      (await reqJson('/wxarc/stickers/missing1234', 'PATCH', { caption: 'nope' })).status,
      404,
    );
    const patchRes = await reqJson(`/wxarc/stickers/${uploaded.item.id}`, 'PATCH', {
      tags: ['猫猫', '点赞'],
      caption: '点赞小猫',
    });
    assert.equal(patchRes.status, 200);
    const patched = (await patchRes.json()) as Record<string, any>;
    assert.equal(patched.ok, true);
    assert.equal(patched.item.caption, '点赞小猫');
    assert.deepEqual(patched.item.tags, ['猫猫', '点赞']);
    assert.equal(patched.item.imageUrl, uploaded.item.imageUrl);

    const delRes = await req(`/wxarc/stickers/${uploaded.item.id}`, { method: 'DELETE' });
    assert.equal(delRes.status, 200);
    assert.deepEqual(await delRes.json(), { ok: true, id: uploaded.item.id });
    assert.equal((await req(uploaded.item.imageUrl)).status, 404);
    assert.equal((await req(`/wxarc/stickers/${uploaded.item.id}`, { method: 'DELETE' })).status, 404);

    assert.equal((await req('/wxarc/stickers/auto-tag-missing', { method: 'GET' })).status, 405);
    assert.equal(
      (await reqJson('/wxarc/stickers/missing1234/auto-tag', 'POST', {})).status,
      404,
    );
    assert.equal(
      (await reqJson(`/wxarc/stickers/${pathImported.item.id}/auto-tag`, 'POST', { overwrite: 'yes' }))
        .status,
      400,
    );
    assert.equal(
      (await reqJson(`/wxarc/stickers/${pathImported.item.id}/auto-tag`, 'POST', {})).status,
      503,
    );
    assert.equal(
      (await reqJson('/wxarc/stickers/auto-tag-missing', 'POST', { limit: 5 })).status,
      503,
    );

    const autoSettings = (await (await req('/wxarc/automation')).json()) as {
      policy: Record<string, any>;
      revision: number;
    };
    const saveModelRes = await reqJson('/wxarc/automation', 'PUT', {
      policy: { ...autoSettings.policy, provider: 'openai', model: 'gpt-4o' },
      revision: autoSettings.revision,
    });
    assert.equal(saveModelRes.status, 200);

    visionModalities = ['text'];
    assert.equal(
      (await reqJson(`/wxarc/stickers/${pathImported.item.id}/auto-tag`, 'POST', {})).status,
      503,
    );
    visionModalities = ['text', 'image'];

    if (process.platform === 'darwin') {
      const untaggedGif = makeTestGif(30, 30, 2, 33);
      const untaggedImport = (await (
        await reqJson('/wxarc/stickers/import', 'POST', {
          dataBase64: untaggedGif.toString('base64'),
          filename: 'untagged.gif',
        })
      ).json()) as Record<string, any>;
      assert.equal(untaggedImport.ok, true);

      const singleTagRes = await reqJson(
        `/wxarc/stickers/${pathImported.item.id}/auto-tag`,
        'POST',
        { overwrite: true },
      );
      assert.equal(singleTagRes.status, 200);
      const singleTagged = (await singleTagRes.json()) as Record<string, any>;
      assert.equal(singleTagged.ok, true);
      assert.equal(singleTagged.item.caption, 'AI识别小猫');
      assert.deepEqual(singleTagged.item.tags, ['AI标签', '可爱猫']);
      assert.deepEqual(singleTagged.generated, {
        caption: 'AI识别小猫',
        tags: ['AI标签', '可爱猫'],
      });

      const blankGif = makeTestGif(28, 28, 1, 44);
      const blankImport = (await (
        await reqJson('/wxarc/stickers/import', 'POST', {
          dataBase64: blankGif.toString('base64'),
          tags: ['临时'],
        })
      ).json()) as Record<string, any>;
      assert.equal(blankImport.ok, true);
      const batchRes = await reqJson('/wxarc/stickers/auto-tag-missing', 'POST', { limit: 10 });
      assert.equal(batchRes.status, 200);
      const batchBody = (await batchRes.json()) as Record<string, any>;
      assert.equal(batchBody.ok, true);
      assert.ok(batchBody.tagged >= 1);
      assert.equal(batchBody.failed, 0);
      assert.ok(batchBody.items.some((it: Record<string, any>) => it.id === blankImport.item.id));
    }
  } finally {
    for (const dispose of disposers.reverse()) {
      await dispose();
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('dsh 0.3.0-rc.2 peer auth, dynamic bridge auth rule, and fail-closed fallback on /wxarc/*', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wxarc-http-v03-'));
  const disposers: Array<() => unknown> = [];
  let registeredRoute!: {
    kind: string;
    path: string;
    auth?: (req: { url?: URL }) => string;
    handler: (
      req: IncomingMessage,
      res: ServerResponse,
      peer?: WxarcPeerLike,
    ) => Promise<void> | void;
  };
  let nextPeer: WxarcPeerLike | undefined = {
    principal: { kind: 'owner' },
    signal: { aborted: false },
  };
  let admitThrowCalls = 0;

  const server = createServer((req, res) => {
    void registeredRoute.handler(req, res, nextPeer);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;

  const ctx = {
    on: () => () => {},
    systemPrompt: { section: () => () => {} },
    agents: { get: () => undefined },
    attachments: { saveImage: async () => ({ id: 'att-1' }) },
    llm: {
      listProviders: () => [],
      listModels: async () => [],
    },
    connection: {
      admit: () => {
        admitThrowCalls += 1;
        throw new Error('cannot get property "connection.authentication" without inject');
      },
    },
    webServer: {
      host: '127.0.0.1',
      port,
      protocol: 'http:',
      register: (route: typeof registeredRoute) => {
        registeredRoute = route;
        return () => {};
      },
    },
    effect: (fn: () => () => unknown) => disposers.push(fn()),
    inject: (_keys: string[], fn: (child: any) => void) =>
      fn({
        effect: (effectFn: () => () => unknown) => disposers.push(effectFn()),
        tools: { register: () => () => {} },
      }),
    logger: { info() {} },
  };

  try {
    apply(ctx, {
      stateDir: dir,
      url: 'http://127.0.0.1:1',
      pollMs: 3000,
      retain: 1000,
      bridgeToken: 'bridge-secret-token',
    });

    assert.equal(typeof registeredRoute.auth, 'function');
    assert.equal(
      registeredRoute.auth!({ url: new URL('http://127.0.0.1/wxarc/status') }),
      'required',
    );
    assert.equal(
      registeredRoute.auth!({ url: new URL('http://127.0.0.1/wxarc/bridge/status') }),
      'anonymous',
    );

    const ownerOk = await fetch(`http://127.0.0.1:${port}/wxarc/status`);
    assert.equal(ownerOk.status, 200);
    assert.equal(admitThrowCalls, 0);

    const foreignOrigin = await fetch(`http://127.0.0.1:${port}/wxarc/status`, {
      headers: { Origin: 'http://evil.test' },
    });
    assert.equal(foreignOrigin.status, 403);

    nextPeer = { principal: { kind: 'guest' }, signal: { aborted: false } };
    const guestRes = await fetch(`http://127.0.0.1:${port}/wxarc/status`);
    assert.equal(guestRes.status, 403);

    nextPeer = { principal: { kind: 'owner' }, signal: { aborted: true } };
    const abortedRes = await fetch(`http://127.0.0.1:${port}/wxarc/status`);
    assert.equal(abortedRes.status, 401);

    nextPeer = undefined;
    const noPeerThrowingAdmit = await fetch(`http://127.0.0.1:${port}/wxarc/status`);
    assert.equal(noPeerThrowingAdmit.status, 401);
    assert.equal(admitThrowCalls, 1);

    const bridgeUnauth = await fetch(`http://127.0.0.1:${port}/wxarc/bridge/status`);
    assert.equal(bridgeUnauth.status, 401);
    const bridgeAuth = await fetch(`http://127.0.0.1:${port}/wxarc/bridge/status`, {
      headers: { Authorization: 'Bearer bridge-secret-token' },
    });
    assert.equal(bridgeAuth.status, 200);

    const fakeReq = { headers: { host: `127.0.0.1:${port}` } } as unknown as IncomingMessage;
    assert.equal(
      (await checkWxarcRequestAuth(fakeReq, undefined, undefined))?.status,
      401,
    );
    assert.equal(
      (await checkWxarcRequestAuth(fakeReq, {}, undefined))?.status,
      401,
    );
    assert.equal(
      (await checkWxarcRequestAuth(fakeReq, { admit: () => ({ rejection: 403 }) }, undefined))
        ?.status,
      403,
    );
    assert.equal(
      await checkWxarcRequestAuth(
        fakeReq,
        { admit: () => ({ peer: { principal: { kind: 'owner' }, signal: { aborted: false } } }) },
        undefined,
      ),
      null,
    );
    assert.equal(
      await checkWxarcRequestAuth(
        fakeReq,
        { requestRejection: () => undefined },
        undefined,
      ),
      null,
    );
    assert.equal(
      (await checkWxarcRequestAuth(fakeReq, { requestRejection: () => 401 }, undefined))?.status,
      401,
    );
  } finally {
    for (const dispose of disposers.reverse()) {
      await dispose();
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

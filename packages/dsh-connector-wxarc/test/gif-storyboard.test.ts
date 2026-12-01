import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createDoorGuard, createHubService, openHubDb } from '@local/dsh-hub';
import { AgentBridge } from '../src/agent.js';
import { Automation } from '../src/automation.js';
import { batchContent } from '../src/batch.js';
import { Store } from '../src/core.js';
import {
  formatGifStoryboardPromptNote,
  inspectGifTimeline,
  planGifStoryboard,
  renderGifStoryboard,
  tryRenderGifStoryboard,
} from '../src/gif-storyboard.js';
import { ImageReader } from '../src/images.js';
import { apply, StickerLibrary } from '../src/index.js';

function encodeLzwSolid(width: number, height: number, colorIdx: number): Buffer {
  const bits: number[] = [];
  const push = (val: number, bitWidth: number): void => {
    for (let b = 0; b < bitWidth; b++) {
      bits.push((val >> b) & 1);
    }
  };
  const total = width * height;
  push(4, 3);
  let count = 0;
  for (let i = 0; i < total; i++) {
    push(colorIdx, 3);
    count += 1;
    if (count === 2) {
      push(4, 3);
      count = 0;
    }
  }
  push(5, 3);
  const raw: number[] = [];
  for (let i = 0; i < bits.length; i += 8) {
    let byte = 0;
    for (let b = 0; b < Math.min(8, bits.length - i); b++) {
      byte |= bits[i + b] << b;
    }
    raw.push(byte);
  }
  const out: number[] = [2];
  for (let pos = 0; pos < raw.length; pos += 255) {
    const chunk = raw.slice(pos, pos + 255);
    out.push(chunk.length, ...chunk);
  }
  out.push(0);
  return Buffer.from(out);
}

interface SyntheticGifFrame {
  x: number;
  y: number;
  w: number;
  h: number;
  colorIdx: number;
  disposal?: number;
  delayCs?: number;
  transparentIdx?: number;
}

function makeRichGif(
  width: number,
  height: number,
  palette: Array<[number, number, number]>,
  frames: SyntheticGifFrame[],
): Buffer {
  const header = Buffer.alloc(13);
  header.write('GIF89a', 0, 6, 'ascii');
  header.writeUInt16LE(width, 6);
  header.writeUInt16LE(height, 8);
  header[10] = 0x91;
  header[11] = 0x00;
  header[12] = 0x00;
  const gct = Buffer.alloc(12);
  for (let i = 0; i < Math.min(4, palette.length); i++) {
    gct[i * 3] = palette[i][0];
    gct[i * 3 + 1] = palette[i][1];
    gct[i * 3 + 2] = palette[i][2];
  }
  const parts: Buffer[] = [header, gct];
  for (const f of frames) {
    const disposal = f.disposal ?? 1;
    const delayCs = f.delayCs ?? 10;
    const hasTransp = f.transparentIdx !== undefined;
    const packed = ((disposal & 0x07) << 2) | (hasTransp ? 0x01 : 0x00);
    const gce = Buffer.from([
      0x21,
      0xf9,
      0x04,
      packed,
      delayCs & 0xff,
      (delayCs >> 8) & 0xff,
      f.transparentIdx ?? 0,
      0x00,
    ]);
    const desc = Buffer.alloc(10);
    desc[0] = 0x2c;
    desc.writeUInt16LE(f.x, 1);
    desc.writeUInt16LE(f.y, 3);
    desc.writeUInt16LE(f.w, 5);
    desc.writeUInt16LE(f.h, 7);
    desc[9] = 0x00;
    parts.push(gce, desc, encodeLzwSolid(f.w, f.h, f.colorIdx));
  }
  parts.push(Buffer.from([0x3b]));
  return Buffer.concat(parts);
}

function sampleImagePixelsMac(
  imagePath: string,
  points: Array<[number, number]>,
): Array<[number, number, number, number]> {
  const script = `
ObjC.import('Foundation');
ObjC.import('ImageIO');
ObjC.import('AppKit');
function run(argv) {
  const url = $.NSURL.fileURLWithPath($(argv[0]));
  const src = $.CGImageSourceCreateWithURL(url, null);
  const img = $.CGImageSourceCreateImageAtIndex(src, 0, null);
  const rep = $.NSBitmapImageRep.alloc.initWithCGImage(img);
  const pts = JSON.parse(argv[1]);
  const out = pts.map(([x, y]) => {
    const c = rep.colorAtXY(x, y);
    return [
      Math.round(c.redComponent * 255),
      Math.round(c.greenComponent * 255),
      Math.round(c.blueComponent * 255),
      Math.round(c.alphaComponent * 255),
    ];
  });
  return JSON.stringify(out);
}
`;
  const stdout = execFileSync(
    '/usr/bin/osascript',
    ['-l', 'JavaScript', '-e', script, imagePath, JSON.stringify(points)],
    { encoding: 'utf8' },
  );
  return JSON.parse(stdout) as Array<[number, number, number, number]>;
}

const PNG_4X4 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAYAAACp8Z5+AAAAF0lEQVR42mP8z8BQz0AEYBxVSF+FAAJ+BgH9P0o1AAAAAElFTkSuQmCC',
  'base64',
);

test('inspectGifTimeline & planGifStoryboard select accurate layouts, durations, and strictly increasing indices', () => {
  const palette: Array<[number, number, number]> = [
    [0, 0, 0],
    [255, 0, 0],
    [0, 255, 0],
    [0, 0, 255],
  ];
  const single = makeRichGif(16, 16, palette, [{ x: 0, y: 0, w: 16, h: 16, colorIdx: 1, delayCs: 12 }]);
  const t1 = inspectGifTimeline(single);
  assert.equal(t1.valid, true);
  assert.equal(t1.frameCount, 1);
  assert.equal(t1.durationMs, 120);
  assert.equal(planGifStoryboard(1), null);
  assert.equal(inspectGifTimeline(PNG_4X4).valid, false);

  assert.deepEqual(planGifStoryboard(2), { indices: [0, 1], gridCols: 2, gridRows: 1 });
  assert.deepEqual(planGifStoryboard(3), { indices: [0, 1, 2], gridCols: 2, gridRows: 2 });
  assert.deepEqual(planGifStoryboard(4), { indices: [0, 1, 2, 3], gridCols: 2, gridRows: 2 });
  assert.deepEqual(planGifStoryboard(5), { indices: [0, 1, 2, 3, 4], gridCols: 3, gridRows: 2 });

  const plan26 = planGifStoryboard(26);
  assert.ok(plan26);
  assert.equal(plan26.gridCols, 3);
  assert.equal(plan26.gridRows, 2);
  assert.equal(plan26.indices.length, 6);
  assert.equal(plan26.indices[0], 0);
  assert.equal(plan26.indices[5], 25);
  for (let i = 1; i < plan26.indices.length; i++) {
    assert.ok(plan26.indices[i] > plan26.indices[i - 1]);
  }

  const unevenDelays = [50, 50, 50, 50, 50, 50, 50, 50, 800, 800];
  const unevenPlan = planGifStoryboard(10, unevenDelays);
  assert.ok(unevenPlan);
  assert.equal(unevenPlan.indices[0], 0);
  assert.equal(unevenPlan.indices[5], 9);
  assert.equal(new Set(unevenPlan.indices).size, 6);
});

test('renderGifStoryboard composites partial-rect frames, disposal 1/2/3 & transparency accurately on macOS and fails gracefully on corrupt input', async (t) => {
  const palette: Array<[number, number, number]> = [
    [0, 0, 0],
    [255, 0, 0],
    [0, 255, 0],
    [0, 0, 255],
  ];
  const singleGif = makeRichGif(20, 20, palette, [{ x: 0, y: 0, w: 20, h: 20, colorIdx: 1 }]);
  assert.equal(await renderGifStoryboard(singleGif), null);
  assert.equal(await renderGifStoryboard(PNG_4X4), null);
  assert.equal(await tryRenderGifStoryboard(Buffer.from('GIF89a-corrupt-payload')), null);

  const gif4 = makeRichGif(40, 40, palette, [
    { x: 0, y: 0, w: 40, h: 40, colorIdx: 1, disposal: 1, delayCs: 10, transparentIdx: 0 },
    { x: 15, y: 15, w: 10, h: 10, colorIdx: 2, disposal: 3, delayCs: 20, transparentIdx: 0 },
    { x: 0, y: 0, w: 10, h: 10, colorIdx: 3, disposal: 2, delayCs: 30, transparentIdx: 0 },
    { x: 30, y: 30, w: 10, h: 10, colorIdx: 2, disposal: 1, delayCs: 40, transparentIdx: 0 },
  ]);

  const fallback = await tryRenderGifStoryboard(gif4, {
    renderer: async () => {
      throw new Error('simulated renderer failure');
    },
  });
  assert.equal(fallback, null);

  if (process.platform === 'darwin') {
    const dir = mkdtempSync(join(tmpdir(), 'wxarc-storyboard-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const board = await renderGifStoryboard(gif4, { cellSize: 120, padding: 8, gap: 8 });
    assert.ok(board);
    assert.equal(board.mediaType, 'image/png');
    assert.equal(board.frameCount, 4);
    assert.equal(board.sampledFrames, 4);
    assert.equal(board.durationMs, 1000);
    assert.equal(board.gridCols, 2);
    assert.equal(board.gridRows, 2);
    assert.equal(board.width, 8 * 2 + 120 * 2 + 8);
    assert.equal(board.height, 8 * 2 + 120 * 2 + 8);
    assert.ok(board.bytes.length < 512 * 1024);

    const outPath = join(dir, 'board.png');
    writeFileSync(outPath, board.bytes);
    const cellPoint = (row: number, col: number, fx: number, fy: number): [number, number] => {
      const tileX = 8 + col * (120 + 8);
      const tileY = 8 + row * (120 + 8);
      const imgOriginX = tileX + 4;
      const imgOriginY = tileY + 4;
      const side = 120 - 8;
      return [
        Math.round(imgOriginX + (fx / 40) * side),
        Math.round(imgOriginY + (fy / 40) * side),
      ];
    };
    const [
      f0Center,
      f1Center,
      f2CenterAfterDisposal3,
      f3TopLeftTransparentOverLightBg,
      f3BottomRightGreen,
    ] = sampleImagePixelsMac(outPath, [
      cellPoint(0, 0, 20, 20),
      cellPoint(0, 1, 20, 20),
      cellPoint(1, 0, 20, 20),
      cellPoint(1, 1, 5, 5),
      cellPoint(1, 1, 35, 35),
    ]);
    assert.ok(f0Center[0] > 200 && f0Center[1] < 40 && f0Center[2] < 40);
    assert.ok(f1Center[1] > 200 && f1Center[0] < 40 && f1Center[2] < 40);
    assert.ok(
      f2CenterAfterDisposal3[0] > 200 &&
        f2CenterAfterDisposal3[1] < 40 &&
        f2CenterAfterDisposal3[2] < 40,
    );
    assert.ok(
      f3TopLeftTransparentOverLightBg[0] > 235 &&
        f3TopLeftTransparentOverLightBg[1] > 235 &&
        f3TopLeftTransparentOverLightBg[2] > 235,
    );
    assert.ok(f3BottomRightGreen[1] > 200 && f3BottomRightGreen[0] < 40 && f3BottomRightGreen[2] < 40);
  }
});

test('ImageReader.enrich preserves raw animated GIF for StickerLibrary while ImageReader.part serves storyboard to LLM and batch/single prompts describe it', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'wxarc-img-storyboard-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const palette: Array<[number, number, number]> = [
    [0, 0, 0],
    [255, 0, 0],
    [0, 255, 0],
    [0, 0, 255],
  ];
  const animGif = makeRichGif(32, 32, palette, [
    { x: 0, y: 0, w: 32, h: 32, colorIdx: 1, delayCs: 15 },
    { x: 0, y: 0, w: 32, h: 32, colorIdx: 2, delayCs: 15 },
    { x: 0, y: 0, w: 32, h: 32, colorIdx: 3, delayCs: 20 },
  ]);
  const staticGif = makeRichGif(32, 32, palette, [
    { x: 0, y: 0, w: 32, h: 32, colorIdx: 1, delayCs: 10 },
  ]);
  const animMd5 = 'a'.repeat(32);
  const staticMd5 = 'b'.repeat(32);

  const reader = new ImageReader({
    dir: join(dir, 'images'),
    listener: {
      base: 'http://127.0.0.1:28765',
      get: async (path: string) => {
        if (path.includes('ids=201')) {
          return [
            {
              id: 201,
              session: 'fun@chatroom',
              text: '[动画表情]',
              ts: 1_700_000_000,
              local_type: 47,
              emoji_status: 'available',
              emoji_url: `/emoji/${animMd5}`,
            },
          ];
        }
        return [
          {
            id: 202,
            session: 'fun@chatroom',
            text: '[动画表情]',
            ts: 1_700_000_010,
            local_type: 47,
            emoji_status: 'available',
            emoji_url: `/emoji/${staticMd5}`,
            emoji_preview: 'static',
          },
        ];
      },
    },
    fetcher: async (url: string) =>
      new Response(new Uint8Array(url.endsWith(animMd5) ? animGif : staticGif), { status: 200 }),
    storyboardRenderer: async (req) => ({
      bytes: PNG_4X4,
      mediaType: 'image/png',
      width: 472,
      height: 472,
      frameCount: 3,
      sampledFrames: req.indices.length,
    }),
  });

  const enrichedAnim = await reader.enrich(
    {
      id: 201,
      kind: 'text',
      session: 'fun@chatroom',
      text: '[动画表情]',
      ts: 1_700_000_000,
      local_type: 47,
    },
    {},
    AbortSignal.timeout(5000),
  );
  assert.ok(enrichedAnim.image?.storyboard);
  assert.equal(enrichedAnim.image.storyboard.frameCount, 3);
  assert.equal(enrichedAnim.image.storyboard.sampledFrames, 3);
  assert.equal(enrichedAnim.image.storyboard.durationMs, 500);
  assert.equal(enrichedAnim.image.mediaType, 'image/gif');
  assert.deepEqual(readFileSync(enrichedAnim.image.path), animGif);

  const partForLlm = reader.part(enrichedAnim);
  assert.equal(partForLlm.mediaType, 'image/png');
  assert.match(partForLlm.name, /^微信动图关键帧-201\.png$/);
  assert.deepEqual(Buffer.from(partForLlm.data, 'base64'), PNG_4X4);

  const store = new Store(dir);
  t.after(() => store.close());
  const library = new StickerLibrary({ dir: join(dir, 'stickers') });
  t.after(() => library.close());
  const auto = new Automation({
    store: store as any,
    listener: { status: () => ({ healthy: true }), wechatRoot: '' },
    cua: {},
    wxarcHome: dir,
    stickerLibrary: library,
  });
  t.after(async () => auto.close());
  await auto.harvestEnrichedSticker({ ...enrichedAnim, seq: 1 });
  const harvested = library.list();
  assert.equal(harvested.length, 1);
  assert.equal(harvested[0].animated, true);
  assert.deepEqual(readFileSync(harvested[0].filePath), animGif);

  const enrichedStatic = await reader.enrich(
    {
      id: 202,
      kind: 'text',
      session: 'fun@chatroom',
      text: '[动画表情]',
      ts: 1_700_000_010,
      local_type: 47,
    },
    {},
    AbortSignal.timeout(5000),
  );
  assert.equal(enrichedStatic.image?.storyboard, undefined);
  assert.equal(reader.part(enrichedStatic).mediaType, 'image/gif');

  const note = formatGifStoryboardPromptNote(enrichedAnim.image.storyboard, true);
  assert.match(note, /微信动图表情包（共 3 帧，约 0\.5 秒）/);
  assert.match(note, /编号 1–3 的关键帧拼图/);
  assert.match(note, /不要把拼图误认为多张静态图/);

  const batchParts = batchContent(
    {
      id: 201,
      kind: 'text',
      session: 'fun@chatroom',
      batch: {
        messages: [
          { ...enrichedAnim, sender: 'Alice' } as any,
          { ...enrichedStatic, sender: 'Bob' } as any,
        ],
      },
    } as any,
    { part: (e) => reader.part(e as any) as any },
  );
  const textBlocks = batchParts.filter((p) => p.type === 'text').map((p) => p.text ?? '');
  assert.ok(textBlocks[0].includes('微信动图表情包（共 3 帧，约 0.5 秒）'));
  assert.ok(!textBlocks[0].includes('不能声称看过完整动画'));
  assert.ok(textBlocks[1].includes('表情可能只有静态预览，不能声称看过完整动画'));
});

test('wxarc_sticker_search, wxarc_sticker_library, and wxarc_read_media render storyboards for animated GIFs', async (t) => {
  if (process.platform !== 'darwin') {
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), 'wxarc-tools-storyboard-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = openHubDb({ inMemory: true });
  t.after(() => db.close());
  const hub = createHubService({}, { db, guard: createDoorGuard() });
  hub.registerSessionPrincipal({ sessionId: 'owner-sess', role: 'owner_session', tier: 3, trustLevel: 'owner' });

  const tools = new Map<string, { def: Record<string, any> }>();
  const disposers: Array<() => unknown> = [];
  const savedAttachments: Array<{ mediaType: string; name?: string; bytes: number }> = [];
  let seq = 0;
  const ctx: any = {
    hub,
    watcher: hub,
    attachments: {
      saveImage: async (input: { data: Buffer; mediaType: string; name?: string }) => {
        savedAttachments.push({ mediaType: input.mediaType, name: input.name, bytes: input.data.length });
        return {
          attachmentId: `att_${++seq}`,
          mediaType: input.mediaType,
          bytes: input.data.length,
          width: 472,
          height: 240,
          name: input.name,
        };
      },
    },
    tools: {
      register: (def: Record<string, any>) => {
        tools.set(def.name, { def });
        return () => tools.delete(def.name);
      },
    },
    on: () => () => {},
    provide: () => {},
    systemPrompt: { section: () => () => {} },
    agents: { get: () => undefined },
    get: (name: string) =>
      ({ hub, watcher: hub, tools: ctx.tools, webServer: ctx.webServer } as Record<string, unknown>)[name],
    effect: (fn: () => (() => void) | void) => {
      const d = fn();
      if (typeof d === 'function') disposers.push(d);
    },
    inject: (_deps: string[], cb: (child: any) => void) => cb(ctx),
    webServer: { host: '127.0.0.1', port: 19995, register: () => () => {} },
    connection: { requestRejection: () => undefined },
    llm: { prepareCall: async () => ({ config: {}, stream: async function* () {} }) },
    logger: { warn: () => {}, info: () => {} },
  };
  t.after(async () => {
    for (const d of disposers.reverse()) await d();
  });

  apply(ctx, {
    stateDir: dir,
    url: 'http://127.0.0.1:28765',
    pollMs: 60_000,
    retain: 100,
    wxarcHome: dir,
    stickerLibraryDir: join(dir, 'stickers'),
  });

  const palette: Array<[number, number, number]> = [
    [0, 0, 0],
    [255, 0, 0],
    [0, 255, 0],
    [0, 0, 255],
  ];
  const animGifPath = join(dir, 'dance.gif');
  writeFileSync(
    animGifPath,
    makeRichGif(32, 32, palette, [
      { x: 0, y: 0, w: 32, h: 32, colorIdx: 1, delayCs: 10 },
      { x: 0, y: 0, w: 32, h: 32, colorIdx: 2, delayCs: 10 },
      { x: 0, y: 0, w: 32, h: 32, colorIdx: 3, delayCs: 10 },
    ]),
  );

  const libraryTool = tools.get('wxarc_sticker_library')!.def;
  const searchTool = tools.get('wxarc_sticker_search')!.def;
  const imported = await libraryTool.execute(
    { action: 'import', filePath: animGifPath, tags: ['跳舞', '动图'], caption: '跳舞动图' },
    { agent: { id: 'owner-sess' } },
  );
  assert.equal(imported.ok, true);

  const searchRes = await searchTool.execute(
    { query: '跳舞' },
    { agent: { id: 'owner-sess' }, signal: AbortSignal.timeout(10_000) },
  );
  assert.equal(searchRes.source, 'library');
  assert.ok(searchRes.storyboardNote);
  assert.equal(searchRes.items[0].storyboard.frameCount, 3);
  assert.equal(searchRes.items[0].storyboard.sampledFrames, 3);
  assert.equal(savedAttachments.at(-1)?.mediaType, 'image/png');
  assert.match(savedAttachments.at(-1)?.name ?? '', /^表情库动图拼图-/);

  const listRes = await libraryTool.execute(
    { action: 'list', limit: 6 },
    { agent: { id: 'owner-sess' } },
  );
  assert.ok(listRes.storyboardNote);
  assert.equal(listRes.items[0].storyboard.frameCount, 3);

  const animGifBytes = readFileSync(animGifPath);
  const emojiHash = 'c'.repeat(32);
  const nasServer = createServer((req, res) => {
    const reqUrl = req.url || '';
    if (reqUrl === '/api/message/301') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 301,
          session: 'fun@chatroom',
          sender: '群友',
          text: '[动画表情]',
          ts: 1700006001,
          local_type: 47,
          rich: { media: { status: 'available', url: '/emoji/301' } },
        }),
      );
      return;
    }
    if (reqUrl === '/emoji/301') {
      res.writeHead(200, { 'Content-Type': 'image/gif' });
      res.end(animGifBytes);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => nasServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => nasServer.close(() => resolve())));
  const nasPort = (nasServer.address() as AddressInfo).port;

  const dir2 = mkdtempSync(join(tmpdir(), 'wxarc-readmedia-sb-'));
  t.after(() => rmSync(dir2, { recursive: true, force: true }));
  const tools2 = new Map<string, { def: Record<string, any> }>();
  const disposers2: Array<() => unknown> = [];
  const saved2: Array<{ mediaType: string; name?: string }> = [];
  let seq2 = 0;
  const ctx2: any = {
    hub,
    watcher: hub,
    attachments: {
      saveImage: async (input: { data: Buffer; mediaType: string; name?: string }) => {
        saved2.push({ mediaType: input.mediaType, name: input.name });
        return {
          attachmentId: `m_${++seq2}`,
          mediaType: input.mediaType,
          bytes: input.data.length,
          width: 472,
          height: 472,
          name: input.name,
        };
      },
    },
    tools: {
      register: (def: Record<string, any>) => {
        tools2.set(def.name, { def });
        return () => tools2.delete(def.name);
      },
    },
    on: () => () => {},
    provide: () => {},
    systemPrompt: { section: () => () => {} },
    agents: { get: () => undefined },
    get: (name: string) =>
      ({ hub, watcher: hub, tools: ctx2.tools, webServer: ctx2.webServer } as Record<string, unknown>)[name],
    effect: (fn: () => (() => void) | void) => {
      const d = fn();
      if (typeof d === 'function') disposers2.push(d);
    },
    inject: (_deps: string[], cb: (child: any) => void) => cb(ctx2),
    webServer: { host: '127.0.0.1', port: 19994, register: () => () => {} },
    connection: { requestRejection: () => undefined },
    llm: { prepareCall: async () => ({ config: {}, stream: async function* () {} }) },
    logger: { warn: () => {}, info: () => {} },
  };
  t.after(async () => {
    for (const d of disposers2.reverse()) await d();
  });
  apply(ctx2, {
    stateDir: dir2,
    url: 'http://127.0.0.1:28765',
    pollMs: 60_000,
    retain: 100,
    wxarcHome: dir2,
    nasArchiveUrl: `http://127.0.0.1:${nasPort}`,
  });
  const readMediaTool = tools2.get('wxarc_read_media')!.def;
  const mediaRes = await readMediaTool.execute(
    { source: 'nas', nasMessageIds: [301], includeStickers: true },
    { agent: { id: 'owner-sess' }, signal: AbortSignal.timeout(10_000) },
  );
  assert.equal(mediaRes.ok, true);
  assert.ok(mediaRes.storyboardNote);
  assert.equal(mediaRes.items[0].storyboard.frameCount, 3);
  assert.equal(saved2[0].mediaType, 'image/png');
  assert.match(saved2[0].name ?? '', /^微信动图关键帧-/);

  const prompts: Array<Record<string, any>> = [];
  const store3 = new Store(dir2);
  const imgReader3 = new ImageReader({
    dir: join(dir2, 'agent-imgs'),
    listener: {
      base: 'http://127.0.0.1:28765',
      get: async () => [
        {
          id: 401,
          session: 'alice_dm',
          text: '[动画表情]',
          ts: 1_700_000_000,
          local_type: 47,
          emoji_status: 'available',
          emoji_url: `/emoji/${emojiHash}`,
        },
      ],
    },
    fetcher: async () => new Response(new Uint8Array(animGifBytes), { status: 200 }),
  });
  const enrichedSingle = await imgReader3.enrich(
    {
      id: 401,
      kind: 'text',
      session: 'alice_dm',
      text: '[动画表情]',
      ts: 1_700_000_000,
      local_type: 47,
    },
    {},
    AbortSignal.timeout(10_000),
  );
  const hooks: Record<string, (...args: any[]) => any> = {};
  const agentsMap = new Map<string, any>();
  const fakeAgentCtx: any = {
    on: (type: string, fn: (...args: any[]) => any) => {
      hooks[type] = fn;
      return () => {
        delete hooks[type];
      };
    },
    systemPrompt: { section: () => () => {} },
    llm: {
      resolveModelInfo: async () => ({ inputModalities: ['text', 'image'] }),
      resolveCallConfig: async () => ({}),
    },
    approval: { setPolicy() {} },
    permissionPresets: { set() {} },
    workspaceController: {
      create: async () => ({ created: false, workspace: { workspaceId: 'ws-1' } }),
    },
    workspaceRegistry: {
      get: () => ({ attachSession: async () => {} }),
    },
    sessionController: {
      resolveAgent: async (id: string) =>
        agentsMap.has(id) ? { agent: agentsMap.get(id) } : { error: { code: 'session/not-found' } },
      create: async ({ sessionId, cwd }: { sessionId: string; cwd: string }) => {
        const a = {
          id: sessionId,
          cwd,
          session: { header: {} },
          inbox: { clear() {} },
          model: { select() {} },
          whenIdle: async () => {},
          cancel() {},
        };
        agentsMap.set(sessionId, a);
        hooks['agent/created']?.({ agent: a });
        return { sessionId };
      },
      rename: async () => {},
      state: async () => ({ running: false, queue: [], pendingInput: [] }),
      prompt: async (input: Record<string, any>) => {
        prompts.push(input);
      },
    },
    agents: { get: (id: string) => agentsMap.get(id) },
    logger: { warn: () => {}, info: () => {} },
  };
  const bridge = new AgentBridge(fakeAgentCtx, store3 as any, {
    root: join(dir2, 'dsh-ws'),
    personas: {
      context: () => null,
      getChatCircle: (chatId: string) => ({ chatId, circle: 'external' }),
    },
    images: imgReader3 as any,
    settings: () => ({
      policy: { provider: 'p', model: 'm', personaId: 'default', instructions: 'hi' },
    }),
  });
  t.after(async () => {
    await bridge.close();
    store3.close();
  });
  await bridge.start(
    {
      event: enrichedSingle,
      rule: { title: 'Alice' },
      policy: { provider: 'p', model: 'm', personaId: 'default', instructions: 'hi' },
    },
    AbortSignal.timeout(10_000),
  );
  assert.equal(prompts.length, 1);
  const singleText = prompts[0].content[0].text as string;
  assert.match(singleText, /微信动图表情包（共 3 帧，约 0\.3 秒）/);
  assert.match(singleText, /编号 1–3 的关键帧拼图/);
  assert.ok(!singleText.includes('不能声称看到了完整动画'));
  assert.equal(prompts[0].content[1].mediaType, 'image/png');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { isNonBlankShot, Stickers, stickerLayout } from '../src/stickers.js';
import type { StickerJob, StickerSentInfo, StickersAutomation, StickersBridge, StickersOptions } from '../src/stickers.js';
import type { CuaAppState, CuaNode } from '../src/cua.js';
import { nativeReply } from '../src/agent.js';
import { hasLiveStickerTicket } from './sticker-ticket-helper.js';

const ticket = '12345678-1234-1234-1234-123456789012';
const signal = (): AbortSignal => new AbortController().signal;

function makePanelNode(
  search: CuaNode,
  panelFrame = { x: 928, y: 267, width: 514, height: 514 },
  barFrame = { x: 952, y: 709, width: 466, height: 48 },
): CuaNode {
  return {
    role: 'AXWindow',
    subrole: 'AXDialog',
    frame: panelFrame,
    children: [
      search,
      { identifier: 'emoticon_panel_tool_bar', frame: barFrame },
    ],
  };
}

function fixture(options?: StickersOptions) {
  const search: CuaNode = {
    role: 'AXTextArea',
    title: '搜索',
    value: '烧烤',
    frame: { x: 1004, y: 319, width: 360, height: 20 },
  };
  let panelOpen = true;
  const makeState = (): CuaAppState => ({
    info: {
      frontmostApp: 'com.tencent.xinWeChat',
      window: { id: 73, bounds: { x: 0, y: 0, width: 1600, height: 1000 } },
    },
    accessibility: {
      nodes: panelOpen ? [makePanelNode(search)] : [],
    },
  });
  let clicked = 0;
  let escaped = 0;
  let shot = 'data:image/jpeg;base64,ORIGINAL_FRAME_1';
  let rows: Array<{ payload: string }> = [];
  const auto: StickersAutomation = {
    cua: {
      state: async () => makeState(),
      chat: () => ({ input: { value: '' } }),
      call: async (method, params) => {
        if (method === 'pressKey' && params.key === 'Escape') {
          escaped++;
          panelOpen = false;
          return { ok: true };
        }
        return { screenshots: [{ url: shot }] };
      },
      clickFrame: async () => {
        clicked++;
        panelOpen = false;
      },
      pause: async () => {},
    },
    tail: () => 20,
    settings: () => ({ policy: { ownId: 'wxid_me' } }),
    listener: { wechatRoot: '/data/wxid_me_abcd' },
    store: { db: { prepare: () => ({ all: () => rows }) } },
    resolveSource: (_h, e) => e as { session?: string; senderId?: string; local_type?: number; account?: string },
  };
  const service = new Stickers(auto, {}, options);
  const layout = stickerLayout(makeState(), '烧烤');
  service.lease = {
    ticket,
    runId: 'run',
    jobId: 1,
    query: '烧烤',
    layout,
    windowId: 73,
    stable: [1],
    candidates: [1],
    expires: Date.now() + 90000,
  };
  const job: StickerJob = {
    id: 1,
    event: { session: 'group', dshRunId: 'run' },
    rule: { title: 'group' },
    decision: { action: 'sticker', text: '饿了', sticker: { ticket, index: 1 } },
  };
  return {
    service,
    job,
    search,
    clicked: () => clicked,
    escaped: () => escaped,
    isPanelOpen: () => panelOpen,
    setShot: (v: string) => {
      shot = v;
    },
    setRows: (v: Array<Record<string, unknown>>) => {
      rows = v.map((e) => ({ payload: JSON.stringify(e) }));
    },
  };
}

test('sticker protocol never accepts arbitrary coordinates, recipients or Moments sends', () => {
  const value = { action: 'sticker', text: '饿了', sticker: { ticket, index: 1 } };
  assert.equal(nativeReply(JSON.stringify(value), 'text').action, 'sticker');
  for (const bad of [
    { ...value, recipient: 'other' },
    { ...value, sticker: { ticket, index: 11 } },
    { ...value, sticker: { ticket, index: 1, x: 100 } },
  ]) {
    assert.throws(() => nativeReply(JSON.stringify(bad), 'text'));
  }
  assert.throws(() => nativeReply(JSON.stringify(value), 'sns'));
});

test('sticker preparation never sends and requires matching run, non-blank preview, and query', async () => {
  const f = fixture();
  await f.service.prepare(f.job, signal());
  assert.equal(f.clicked(), 0);
  await assert.rejects(f.service.prepare({ ...f.job, id: 2 }, signal()));
  await assert.rejects(
    f.service.prepare({ ...f.job, event: { ...f.job.event, dshRunId: 'other' } }, signal()),
  );
  f.setShot('data:image/jpeg;base64,AAAAAAAAAAAA');
  await assert.rejects(f.service.prepare(f.job, signal()), /空白/);
  assert.equal(f.isPanelOpen(), false);
  const f2 = fixture();
  f2.search.value = '其他';
  await assert.rejects(f2.service.prepare(f2.job, signal()), /搜索词/);
  assert.equal(f.clicked(), 0);
  assert.equal(f2.clicked(), 0);
});

test('one click is confirmed only by an outgoing sticker from this account in the intended chat', async () => {
  const f = fixture();
  const commit = await f.service.prepare(f.job, signal());
  f.setRows([
    { session: 'group', senderId: 'wxid_me', local_type: 47, account: '/data/wxid_me_abcd/db_storage' },
  ]);
  assert.deepEqual(await commit(signal()), { confirmed: true });
  assert.equal(f.clicked(), 1);
  assert.equal(f.service.lease, null);
  assert.equal(f.service.hasActiveLease(), false);
  await assert.rejects(commit(signal()), /不能重复点击/);
  assert.equal(f.clicked(), 1);
  const g = fixture();
  const send = await g.service.prepare(g.job, signal());
  g.setRows([
    { session: 'other', senderId: 'wxid_me', local_type: 47 },
    { session: 'group', senderId: 'peer', local_type: 47 },
    { session: 'group', senderId: 'wxid_me', local_type: 1 },
  ]);
  assert.equal((await send(signal())).confirmed, false);
  assert.equal(g.clicked(), 1);
});

test('animated stickers with changing frames succeed and blank candidates never get clicked', async (t) => {
  const previewDir = mkdtempSync(join(tmpdir(), 'wxsticker-prev-'));
  t.after(() => rmSync(previewDir, { recursive: true, force: true }));
  const sentEvents: StickerSentInfo[] = [];
  const f = fixture({ previewDir, onSent: (info) => sentEvents.push(info) });
  const commit = await f.service.prepare(f.job, signal());
  f.setShot('data:image/jpeg;base64,ANIMATED_FRAME_2_DIFFERENT_BYTES');
  f.setRows([
    { session: 'group', senderId: 'wxid_me', local_type: 47, account: '/data/wxid_me_abcd/db_storage' },
  ]);
  assert.deepEqual(await commit(signal()), { confirmed: true });
  assert.equal(f.clicked(), 1);
  assert.equal(sentEvents.length, 1);
  assert.equal(sentEvents[0].query, '烧烤');
  assert.equal(sentEvents[0].index, 1);
  assert.equal(existsSync(sentEvents[0].previewPath), true);

  const g = fixture();
  const commitBlank = await g.service.prepare(g.job, signal());
  g.setShot('data:image/jpeg;base64,AAAAAAAA');
  await assert.rejects(commitBlank(signal()), /空白/);
  assert.equal(g.clicked(), 0);
});

test('stickerLayout keeps exact standard 514 coords and supports scaled 560x440 panel bounds', () => {
  const stdSearch: CuaNode = {
    role: 'AXTextArea',
    title: '搜索',
    value: '开心',
    frame: { x: 1004, y: 319, width: 360, height: 20 },
  };
  const std = stickerLayout({ accessibility: { nodes: [makePanelNode(stdSearch)] } }, '开心');
  assert.deepEqual(std.cells[0], { x: 972, y: 406, width: 72, height: 72 });
  assert.deepEqual(std.grid, { x: 972, y: 406, width: 424, height: 160 });

  const scaledSearch: CuaNode = {
    role: 'AXTextArea',
    title: '搜索',
    value: '开心',
    frame: { x: 160, y: 145, width: 380, height: 22 },
  };
  const scaledPanel = { x: 100, y: 100, width: 560, height: 440 };
  const scaledBar = { x: 124, y: 470, width: 512, height: 48 };
  const scaled = stickerLayout(
    { accessibility: { nodes: [makePanelNode(scaledSearch, scaledPanel, scaledBar)] } },
    '开心',
  );
  assert.equal(scaled.cells.length, 10);
  assert.ok(scaled.cells[0].width > 72);
  assert.ok(scaled.grid.y > scaledSearch.frame!.y);
  assert.ok(scaled.grid.y + scaled.grid.height <= scaledBar.y + 4);
  assert.ok(scaled.grid.x + scaled.grid.width <= scaledBar.x + scaledBar.width + 4);
});

test('search closes emoji panel immediately, releases active lease, and re-opens on send', async () => {
  let panelOpen = false;
  let searchValue = '';
  let shotCount = 0;
  let escapeCount = 0;
  let clicked = 0;
  const searchNode = (): CuaNode => ({
    role: 'AXTextArea',
    title: '搜索',
    value: searchValue,
    frame: { x: 1004, y: 319, width: 360, height: 20 },
  });
  const makeState = (): CuaAppState => ({
    info: {
      frontmostApp: 'com.tencent.xinWeChat',
      window: { id: 73, bounds: { x: 0, y: 0, width: 1600, height: 1000 } },
    },
    text: '今晚吃烧烤',
    accessibility: {
      nodes: [
        { role: 'AXButton', title: '发送表情', frame: { x: 960, y: 800, width: 24, height: 24 } },
        ...(panelOpen
          ? [
              { role: 'AXRadioButton', title: '搜索表情', frame: { x: 980, y: 720, width: 24, height: 24 } },
              makePanelNode(searchNode()),
            ]
          : []),
      ],
    },
  });
  const job: StickerJob = {
    id: 9,
    event: { kind: 'text', session: 'group', dshRunId: 'run-9', text: '今晚吃烧烤' },
    rule: { title: 'group' },
  };
  const auto: StickersAutomation = {
    cua: {
      openChat: async () => makeState(),
      state: async () => makeState(),
      chat: (st) => ({ nodes: st.accessibility?.nodes ?? [], input: { value: '' } }),
      clickFrame: async (frame) => {
        if (frame?.y === 800) panelOpen = true;
        else if (frame?.y === 406) {
          clicked++;
          panelOpen = false;
        }
      },
      call: async (method, params) => {
        if (method === 'typeText') searchValue = String(params.text ?? '');
        if (method === 'pressKey' && params.key === 'Escape') {
          escapeCount++;
          panelOpen = false;
        }
        if (method === 'captureScreenshot') {
          shotCount++;
          return { screenshots: [{ url: `data:image/jpeg;base64,ANIM_FRAME_${shotCount}_XYZ` }] };
        }
        return { ok: true };
      },
      visibleText: async () => [{ text: '全部表情', rect: { x: 950, y: 360, width: 60, height: 20 } }],
      pause: async () => {},
    },
    tail: () => 5,
    job: () => job,
    settings: () => ({ policy: { ownId: 'wxid_me' } }),
    listener: { wechatRoot: '/data/wxid_me_abcd' },
    store: {
      db: {
        prepare: () => ({
          all: () => [
            {
              payload: JSON.stringify({
                session: 'group',
                senderId: 'wxid_me',
                local_type: 47,
                account: '/data/wxid_me_abcd/db_storage',
              }),
            },
          ],
        }),
      },
    },
    resolveSource: (_h, e) => e as { session?: string; senderId?: string; local_type?: number; account?: string },
  };
  const bridge: StickersBridge = {
    owner: () => ({ session_id: 's1' }),
    active: () => ({ id: 'run-9', job_id: 9 }),
    ctx: { llm: { resolveModelInfo: async () => ({ inputModalities: ['image'] }) } },
  };
  const service = new Stickers(auto, bridge);
  const found = await service.search({ query: '烧烤' }, { agent: {}, signal: signal() });
  assert.equal(found.selectable.length, 10);
  assert.equal(shotCount, 11);
  assert.equal(escapeCount, 1);
  assert.equal(panelOpen, false);
  assert.equal(service.hasActiveLease(), false);

  job.decision = { action: 'sticker', text: '饿了', sticker: { ticket: found.ticket, index: 1 } };
  const receipt = await service.send(job, signal());
  assert.deepEqual(receipt, { confirmed: true });
  assert.equal(clicked, 1);
  assert.equal(service.hasActiveLease(), false);
});

test('beforeClickSend returning allow=false aborts cleanly before clicking and closes panel', async () => {
  const f = fixture();
  const receipt = await f.service.send(f.job, signal(), {
    beforeClickSend: async () => ({ allow: false, reason: 'doorguard_staged' }),
  });
  assert.deepEqual(receipt, { confirmed: false, detail: 'doorguard_staged' });
  assert.equal(f.clicked(), 0);
  assert.equal(f.escaped(), 1);
  assert.equal(f.isPanelOpen(), false);
  assert.equal(f.service.hasActiveLease(), false);
});

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const head = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head, data])), 0);
  return Buffer.concat([len, head, data, crc]);
}

function makeSolidOrTwoColorPng(
  bg: [number, number, number],
  fg?: [number, number, number],
): string {
  const w = 72;
  const h = 72;
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const raw = Buffer.alloc(h * (1 + w * 3));
  for (let y = 0; y < h; y++) {
    const row = y * (1 + w * 3);
    raw[row] = 0;
    for (let x = 0; x < w; x++) {
      const useFg = fg && x >= 16 && x < 56 && y >= 16 && y < 56;
      const [r, g, b] = useFg ? fg : bg;
      const off = row + 1 + x * 3;
      raw[off] = r;
      raw[off + 1] = g;
      raw[off + 2] = b;
    }
  }
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
  return `data:image/png;base64,${png.toString('base64')}`;
}

test('isNonBlankShot rejects real 72x72 solid PNG/JPEG blanks and accepts two-color stickers; queryForTicket works', () => {
  assert.equal(isNonBlankShot({ url: makeSolidOrTwoColorPng([255, 255, 255]) }), false);
  assert.equal(isNonBlankShot({ url: makeSolidOrTwoColorPng([30, 30, 30]) }), false);
  assert.equal(isNonBlankShot({ url: makeSolidOrTwoColorPng([255, 255, 255], [220, 40, 40]) }), true);
  if (process.platform === 'darwin') {
    const gen = [
      "ObjC.import('AppKit');ObjC.import('Foundation');",
      'function mk(fg){const r=$.NSBitmapImageRep.alloc.initWithBitmapDataPlanesPixelsWidePixelsHighBitsPerSampleSamplesPerPixelHasAlphaIsPlanarColorSpaceNameBytesPerRowBitsPerPixel(null,72,72,8,4,true,false,$.NSCalibratedRGBColorSpace,0,0);',
      'const c=$.NSGraphicsContext.graphicsContextWithBitmapImageRep(r);$.NSGraphicsContext.saveGraphicsState;$.NSGraphicsContext.setCurrentContext(c);',
      '$.NSColor.whiteColor.setFill;$.NSBezierPath.fillRect($.NSMakeRect(0,0,72,72));',
      'if(fg){$.NSColor.redColor.setFill;$.NSBezierPath.fillRect($.NSMakeRect(16,16,40,40));}',
      '$.NSGraphicsContext.restoreGraphicsState;',
      'return ObjC.unwrap(r.representationUsingTypeProperties($.NSBitmapImageFileTypeJPEG,$({NSImageCompressionFactor:0.85})).base64EncodedStringWithOptions(0));}',
      'function run(){return JSON.stringify({blank:mk(false),sticker:mk(true)});}',
    ].join('');
    const { blank, sticker } = JSON.parse(
      execFileSync('/usr/bin/osascript', ['-l', 'JavaScript', '-e', gen], { encoding: 'utf8' }),
    ) as { blank: string; sticker: string };
    assert.equal(isNonBlankShot({ url: `data:image/jpeg;base64,${blank}` }), false);
    assert.equal(isNonBlankShot({ url: `data:image/jpeg;base64,${sticker}` }), true);
  }
  const f = fixture();
  assert.equal(f.service.queryForTicket(ticket), '烧烤');
  assert.equal(f.service.queryForTicket('other'), '烧烤');
});

test('Tier-2 Stickers panel fails fast cleanly in nativeUi mode without touching drafts or leaving active lease', async () => {
  let escapePressed = false;
  let clicked = false;
  const nativeState: CuaAppState = {
    info: {
      frontmostApp: 'com.tencent.xinWeChat',
      window: { id: 1225, title: '微信', bounds: { x: 520, y: 28, width: 880, height: 1024 } },
    },
    accessibility: {
      nodes: [
        { identifier: 'current_chat_name_label', value: '测试群' },
        { identifier: 'chat_input_field', role: 'AXTextArea', value: '', states: ['focused'] },
      ],
    },
    nativeUi: {
      session: 'room1@chatroom',
      windowBounds: { x: 520, y: 28, width: 880, height: 1024 },
      sessionWxid: 'room1@chatroom',
      chatTitle: '测试群',
      chatCount: '(4)',
      inputVisible: true,
      inputFocused: true,
      draftText: '',
      hasRefer: false,
      referText: '',
      referCloseRect: null,
      inputRect: { x: 840, y: 754, width: 540, height: 238 },
      sendButtonRect: { x: 1320, y: 999, width: 56, height: 34 },
      sendButtonEnabled: false,
    },
  };
  const job: StickerJob = {
    id: 19,
    event: { kind: 'text', session: 'room1@chatroom', dshRunId: 'run-19', text: '斗图' },
    rule: { sourceId: 'room1@chatroom', title: '测试群' },
  };
  const auto: StickersAutomation = {
    cua: {
      openChat: async () => nativeState,
      state: async () => nativeState,
      chat: (st) => ({ nodes: st.accessibility?.nodes ?? [], input: (st.accessibility?.nodes ?? [])[1] }),
      clickFrame: async () => {
        clicked = true;
      },
      call: async (method, params) => {
        if (method === 'pressKey' && params.key === 'Escape') escapePressed = true;
        return { ok: true };
      },
      pause: async () => {},
    },
    tail: () => 0,
    job: () => job,
    settings: () => ({ policy: { ownId: 'wxid_me' } }),
    listener: { wechatRoot: '' },
    store: { db: { prepare: () => ({ all: () => [] }) } },
    resolveSource: () => ({}),
  };
  const bridge: StickersBridge = {
    owner: () => ({ session_id: 's19' }),
    active: () => ({ id: 'run-19', job_id: 19 }),
    ctx: { llm: { resolveModelInfo: async () => ({ inputModalities: ['image'] }) } },
  };
  const service = new Stickers(auto, bridge);
  await assert.rejects(
    service.search({ query: '开心' }, { agent: {}, signal: signal() }),
    /无障碍降级模式/,
  );
  assert.equal(clicked, false);
  assert.equal(escapePressed, false);
  assert.equal(service.hasActiveLease(), false);
});

function multiChatStickerFixture() {
  let panelOpen = false;
  let searchValue = '';
  let shotCount = 0;
  let escapeCount = 0;
  let openChatCount = 0;
  const clickedChats: string[] = [];
  let activeChatTitle = '';
  const searchNode = (): CuaNode => ({
    role: 'AXTextArea',
    title: '搜索',
    value: searchValue,
    frame: { x: 1004, y: 319, width: 360, height: 20 },
  });
  const makeState = (): CuaAppState => ({
    info: {
      frontmostApp: 'com.tencent.xinWeChat',
      window: { id: 73, bounds: { x: 0, y: 0, width: 1600, height: 1000 } },
    },
    text: activeChatTitle === '群A' ? '群A触发消息' : '群B触发消息',
    accessibility: {
      nodes: [
        { role: 'AXButton', title: '发送表情', frame: { x: 960, y: 800, width: 24, height: 24 } },
        ...(panelOpen
          ? [
              { role: 'AXRadioButton', title: '搜索表情', frame: { x: 980, y: 720, width: 24, height: 24 } },
              makePanelNode(searchNode()),
            ]
          : []),
      ],
    },
  });
  const jobs = new Map<number, StickerJob>([
    [
      1,
      {
        id: 1,
        status: 'agent_running',
        event: { kind: 'text', session: 'chat_a@chatroom', dshRunId: 'run-a', text: '群A触发消息' },
        rule: { title: '群A' },
      },
    ],
    [
      2,
      {
        id: 2,
        status: 'agent_running',
        event: { kind: 'text', session: 'chat_b@chatroom', dshRunId: 'run-b', text: '群B触发消息' },
        rule: { title: '群B' },
      },
    ],
  ]);
  const runs = new Map<string, { id: string; job_id: number; status: string; manual?: boolean; preview?: boolean }>([
    ['run-a', { id: 'run-a', job_id: 1, status: 'running' }],
    ['run-b', { id: 'run-b', job_id: 2, status: 'running' }],
  ]);
  const activeBySession = new Map<string, string>([
    ['sess-a', 'run-a'],
    ['sess-b', 'run-b'],
  ]);
  let guiLockChain = Promise.resolve();
  let nextOutboundRows: Array<{ payload: string }> = [];
  const auto: StickersAutomation = {
    cua: {
      openChat: async (rule) => {
        openChatCount++;
        activeChatTitle = rule.title;
        return makeState();
      },
      state: async () => makeState(),
      chat: (st) => ({ nodes: st.accessibility?.nodes ?? [], input: { value: '' } }),
      clickFrame: async (frame) => {
        if (frame?.y === 800) {
          panelOpen = true;
        } else if (frame?.y === 406) {
          clickedChats.push(activeChatTitle);
          panelOpen = false;
          nextOutboundRows = [
            {
              payload: JSON.stringify({
                session: activeChatTitle === '群A' ? 'chat_a@chatroom' : 'chat_b@chatroom',
                senderId: 'wxid_me',
                local_type: 47,
                account: '/data/wxid_me_abcd/db_storage',
              }),
            },
          ];
        }
      },
      call: async (method, params) => {
        if (method === 'typeText') searchValue = String(params.text ?? '');
        if (method === 'pressKey' && params.key === 'Escape') {
          escapeCount++;
          panelOpen = false;
        }
        if (method === 'captureScreenshot') {
          shotCount++;
          return { screenshots: [{ url: `data:image/jpeg;base64,FRAME_${shotCount}_NONBLANK_XYZ` }] };
        }
        return { ok: true };
      },
      visibleText: async () => [{ text: '全部表情', rect: { x: 950, y: 360, width: 60, height: 20 } }],
      pause: async () => {},
    },
    withGuiLock: async <T>(
      _options: { event?: Record<string, unknown>; signal?: AbortSignal; waitTimeoutMs?: number },
      task: (abort: AbortController) => Promise<T>,
    ): Promise<T> => {
      const prev = guiLockChain;
      let release!: () => void;
      guiLockChain = new Promise<void>((resolve) => {
        release = resolve;
      });
      await prev;
      try {
        return await task(new AbortController());
      } finally {
        release();
      }
    },
    tail: () => 5,
    job: (id: number) => jobs.get(id)!,
    settings: () => ({ policy: { ownId: 'wxid_me' } }),
    listener: { wechatRoot: '/data/wxid_me_abcd' },
    store: { db: { prepare: () => ({ all: () => nextOutboundRows }) } },
    resolveSource: (_h, e) => e as { session?: string; senderId?: string; local_type?: number; account?: string },
  };
  const bridge: StickersBridge = {
    owner: (agent) => ({ session_id: String((agent as { sessionId: string }).sessionId) }),
    active: (sessionId) => {
      const runId = activeBySession.get(sessionId);
      return runId ? runs.get(runId) : undefined;
    },
    run: (id) => runs.get(id),
    ctx: { llm: { resolveModelInfo: async () => ({ inputModalities: ['image'] }) } },
  };
  const service = new Stickers(auto, bridge);
  return {
    service,
    auto,
    jobs,
    runs,
    activeBySession,
    clickedChats,
    getEscapeCount: () => escapeCount,
    getOpenChatCount: () => openChatCount,
    isPanelOpen: () => panelOpen,
    setPanelOpen: (v: boolean) => {
      panelOpen = v;
    },
    setActiveChatTitle: (v: string) => {
      activeChatTitle = v;
    },
    setSearchValue: (v: string) => {
      searchValue = v;
    },
  };
}

test('scoped release deletes only owning run/job/ticket and preserves other chat valid tickets', async () => {
  const f = multiChatStickerFixture();
  const resB = await f.service.search({ query: '开心' }, { agent: { sessionId: 'sess-b' }, signal: signal() });
  const resA = await f.service.search({ query: '大笑' }, { agent: { sessionId: 'sess-a' }, signal: signal() });
  assert.equal(hasLiveStickerTicket(f.service, { runId: 'run-b', jobId: 2 }), true);
  assert.equal(hasLiveStickerTicket(f.service, { runId: 'run-a', jobId: 1 }), true);

  await f.service.release(signal(), {});
  assert.equal(hasLiveStickerTicket(f.service, { runId: 'run-a', jobId: 1 }), true);
  assert.equal(hasLiveStickerTicket(f.service, { runId: 'run-b', jobId: 2 }), true);

  await f.service.release(signal(), { runId: 'run-a-old', jobId: 1 });
  assert.equal(hasLiveStickerTicket(f.service, { runId: 'run-a', jobId: 1 }), true);
  assert.equal(hasLiveStickerTicket(f.service, { runId: 'run-b', jobId: 2 }), true);
  assert.equal(f.service.lease?.ticket, resA.ticket);

  const escapesBefore = f.getEscapeCount();
  await f.service.release(signal(), { runId: 'run-a', jobId: 1 });
  assert.equal(hasLiveStickerTicket(f.service, { runId: 'run-a', jobId: 1 }), false);
  assert.equal(hasLiveStickerTicket(f.service, { runId: 'run-b', jobId: 2 }), true);
  assert.equal(f.service.lease?.ticket, resB.ticket);
  assert.equal(f.getEscapeCount(), escapesBefore);

  const resA2 = await f.service.search({ query: '赞' }, { agent: { sessionId: 'sess-a' }, signal: signal() });
  await f.service.release(signal(), { ticket: resA2.ticket });
  assert.equal(hasLiveStickerTicket(f.service, { ticket: resA2.ticket }), false);
  assert.equal(hasLiveStickerTicket(f.service, { ticket: resB.ticket }), true);
  assert.equal(f.service.lease?.ticket, resB.ticket);

  const jobB = f.jobs.get(2)!;
  jobB.decision = { action: 'sticker', text: '兜底文字', sticker: { ticket: resB.ticket, index: 1 } };
  const receipt = await f.service.send(jobB, signal());
  assert.deepEqual(receipt, { confirmed: true });
  assert.deepEqual(f.clickedChats, ['群B']);
  assert.equal(f.service.lease, null);

  await f.service.search({ query: '晚安' }, { agent: { sessionId: 'sess-a' }, signal: signal() });
  assert.equal(hasLiveStickerTicket(f.service, { runId: 'run-a', jobId: 1 }), true);
  await f.service.release(signal());
  assert.equal(hasLiveStickerTicket(f.service, { runId: 'run-a', jobId: 1 }), false);
  assert.equal(f.service.lease, null);
  assert.ok(resA.ticket.length > 0);
});

test('search re-validates live run/job state after waiting for GUI lock and exception branches preserve other chats', async () => {
  const f = multiChatStickerFixture();
  const resB = await f.service.search({ query: '开心' }, { agent: { sessionId: 'sess-b' }, signal: signal() });
  const openCountBefore = f.getOpenChatCount();

  let releaseHolder!: () => void;
  let holderEntered!: () => void;
  const holderReady = new Promise<void>((resolve) => {
    holderEntered = resolve;
  });
  const holder = f.auto.withGuiLock!({}, async () => {
    holderEntered();
    await new Promise<void>((resolve) => {
      releaseHolder = resolve;
    });
  });
  await holderReady;

  const searchPromise = f.service.search({ query: '猫猫' }, { agent: { sessionId: 'sess-a' }, signal: signal() });
  await new Promise((r) => setTimeout(r, 15));
  f.runs.set('run-a', { id: 'run-a', job_id: 1, status: 'cancelled' });
  f.jobs.get(1)!.status = 'cancelled';
  releaseHolder();
  await holder;

  await assert.rejects(searchPromise, /已取消或变更/);
  assert.equal(f.getOpenChatCount(), openCountBefore);
  assert.equal(hasLiveStickerTicket(f.service, { runId: 'run-b', jobId: 2 }), true);
  assert.equal(f.service.lease?.ticket, resB.ticket);

  f.runs.set('run-a', { id: 'run-a', job_id: 1, status: 'running' });
  f.jobs.get(1)!.status = 'agent_running';
  f.setActiveChatTitle('群B');
  f.setSearchValue('开心');
  f.setPanelOpen(true);
  (f.service as any).panelOpen = true;
  (f.service as any).panelOwner = { runId: 'run-b', jobId: 2, ticket: resB.ticket, query: '开心' };
  const escapesBefore = f.getEscapeCount();
  await assert.rejects(
    f.service.search({ query: '狗狗' }, { agent: { sessionId: 'sess-a' }, signal: signal() }),
    /另一个聊天正在选择表情/,
  );
  assert.equal(f.getEscapeCount(), escapesBefore);
  assert.equal(f.service.hasActiveLease(), true);
  assert.equal(hasLiveStickerTicket(f.service, { ticket: resB.ticket }), true);
  assert.equal(f.service.needsGuiRelease({ runId: 'run-a', jobId: 1 }), false);
  assert.equal(f.service.needsGuiRelease({ runId: 'run-b', jobId: 2 }), true);

  await f.service.release(signal(), { runId: 'run-a', jobId: 1 });
  assert.equal(f.service.hasActiveLease(), true);
  assert.equal(f.getEscapeCount(), escapesBefore);
  assert.equal(hasLiveStickerTicket(f.service, { ticket: resB.ticket }), true);

  await f.service.release(signal(), { runId: 'run-b', jobId: 2 });
  assert.equal(f.service.hasActiveLease(), false);
  assert.equal(f.getEscapeCount(), escapesBefore + 1);
});

test('reconcile removes only dead run tickets and dead panels while keeping active run tickets intact', async () => {
  const f = multiChatStickerFixture();
  const resB = await f.service.search({ query: '开心' }, { agent: { sessionId: 'sess-b' }, signal: signal() });
  const resA = await f.service.search({ query: '再见' }, { agent: { sessionId: 'sess-a' }, signal: signal() });
  f.runs.set('run-a', { id: 'run-a', job_id: 1, status: 'completed' });
  f.runs.set('run-b', { id: 'run-b', job_id: 2, status: 'ready' });
  f.setActiveChatTitle('群A');
  f.setSearchValue('再见');
  f.setPanelOpen(true);
  (f.service as any).panelOpen = true;
  (f.service as any).panelOwner = { runId: 'run-a', jobId: 1, ticket: resA.ticket, query: '再见' };
  const escapesBefore = f.getEscapeCount();

  await f.service.reconcile(signal());
  assert.equal(hasLiveStickerTicket(f.service, { ticket: resA.ticket }), false);
  assert.equal(hasLiveStickerTicket(f.service, { ticket: resB.ticket }), true);
  assert.equal(f.service.lease?.ticket, resB.ticket);
  assert.equal(f.service.hasActiveLease(), false);
  assert.equal(f.getEscapeCount(), escapesBefore + 1);

  const jobB = f.jobs.get(2)!;
  jobB.decision = { action: 'sticker', text: '兜底文字', sticker: { ticket: resB.ticket, index: 1 } };
  const receipt = await f.service.send(jobB, signal());
  assert.deepEqual(receipt, { confirmed: true });
  assert.deepEqual(f.clickedChats, ['群B']);
});

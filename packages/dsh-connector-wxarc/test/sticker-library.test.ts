import test from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setFileUrl } from '../src/clipboard.js';
import type { ClipboardRequest } from '../src/clipboard.js';
import { OutgoingStickerSender } from '../src/outgoing-sticker.js';
import type { OutgoingStickerCua } from '../src/outgoing-sticker.js';
import { inspectGifHeader, normalizeStickerGif, stageStickerForWechat } from '../src/sticker-gif.js';
import { StickerLibrary } from '../src/sticker-library.js';
import { sanitizeStickerCaption } from '../src/sticker-library-query.js';

function makeGif(opts: { version?: 'GIF89a' | 'GIF87a'; width?: number; height?: number; frames?: number; pad?: number } = {}): Buffer {
  const ver = opts.version ?? 'GIF89a';
  const header = Buffer.alloc(19);
  header.write(ver, 0, 6, 'ascii');
  header.writeUInt16LE(opts.width ?? 16, 6);
  header.writeUInt16LE(opts.height ?? 16, 8);
  header[10] = 0x80;
  header.set([0, 0, 0, 255, 255, 255], 13);
  const parts: Buffer[] = [header];
  for (let i = 0; i < (opts.frames ?? 1); i++) {
    if (ver === 'GIF89a') parts.push(Buffer.from([0x21, 0xf9, 0x04, 0x00, 0x0a, 0x00, 0x00, 0x00]));
    parts.push(Buffer.from([0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0, 0x02, 0x02, 0x44, 0x01, 0x00]));
  }
  if (opts.pad && opts.pad > 0) {
    parts.push(Buffer.from([0x21, 0xfe]));
    for (let left = opts.pad; left > 0; left -= Math.min(255, left)) {
      const chunk = Math.min(255, left);
      parts.push(Buffer.from([chunk]), Buffer.alloc(chunk, 0x41 + (left % 26)));
    }
    parts.push(Buffer.from([0x00]));
  }
  parts.push(Buffer.from([0x3b]));
  return Buffer.concat(parts);
}

const PNG_4X4 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAYAAACp8Z5+AAAAF0lEQVR42mP8z8BQz0AEYBxVSF+FAAJ+BgH9P0o1AAAAAElFTkSuQmCC',
  'base64',
);

test('inspectGifHeader parses GIF89a animated, GIF87a static, and rejects non-GIF', () => {
  const anim = inspectGifHeader(makeGif({ version: 'GIF89a', width: 240, height: 180, frames: 2 }));
  assert.deepEqual(
    { valid: anim.valid, ver: anim.version, w: anim.width, h: anim.height, f: anim.frameCount, a: anim.animated },
    { valid: true, ver: 'GIF89a', w: 240, h: 180, f: 2, a: true },
  );
  const stat = inspectGifHeader(makeGif({ version: 'GIF87a', width: 64, height: 64, frames: 1 }));
  assert.deepEqual(
    { valid: stat.valid, ver: stat.version, f: stat.frameCount, a: stat.animated },
    { valid: true, ver: 'GIF87a', f: 1, a: false },
  );
  assert.equal(inspectGifHeader(PNG_4X4).valid, false);
});

test('normalizeStickerGif passes through valid GIF, encodes PNG via JXA on macOS, rejects oversized', async () => {
  const validGif = makeGif({ width: 128, height: 128, frames: 2 });
  const pass = await normalizeStickerGif({ bytes: validGif });
  assert.equal(pass.reencoded, false);
  assert.deepEqual(pass.bytes, validGif);
  assert.equal(pass.animated, true);
  if (process.platform === 'darwin') {
    const encoded = await normalizeStickerGif({ bytes: PNG_4X4, mime: 'image/png' });
    assert.equal(encoded.reencoded, true);
    assert.equal(encoded.version, 'GIF89a');
    assert.equal(encoded.width, 4);
    assert.equal(encoded.height, 4);
    assert.equal(inspectGifHeader(encoded.bytes).valid, true);
  }
  await assert.rejects(
    () => normalizeStickerGif({ bytes: PNG_4X4 }, { maxBytes: 120, encoder: async () => makeGif({ pad: 300 }) }),
    /超过上限/,
  );
});

test('stageStickerForWechat prefers container tmp dir, falls back to downloads, and cleans up', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'wxstage-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const srcGif = join(root, 'src.gif');
  const bytes = makeGif({ width: 32, height: 32 });
  writeFileSync(srcGif, bytes);
  const containerTmp = join(root, 'container-tmp');
  const downloads = join(root, 'downloads');
  mkdirSync(containerTmp);
  const primary = stageStickerForWechat(srcGif, { containerTmpDir: containerTmp, downloadsDir: downloads });
  assert.ok(primary.stagedPath.startsWith(containerTmp));
  assert.match(basename(primary.stagedPath), /^dsh-sticker-.*\.gif$/);
  assert.deepEqual(readFileSync(primary.stagedPath), bytes);
  primary.cleanup();
  assert.equal(existsSync(primary.stagedPath), false);
  const fallback = stageStickerForWechat(srcGif, { containerTmpDir: join(root, 'missing'), downloadsDir: downloads });
  assert.ok(fallback.stagedPath.startsWith(downloads));
  assert.match(basename(fallback.stagedPath), /^\.dsh-sticker-.*\.gif$/);
  fallback.cleanup();
  assert.equal(existsSync(fallback.stagedPath), false);
});

test('StickerLibrary handles harvest dedupe, static preview harvest & animated upgrade, tag sanitization, ranked search, queryPage, LRU, remove', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'wxlibrary-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let clock = 1_700_000_000_000;
  const library = new StickerLibrary({
    dbPath: join(root, 'library.sqlite'),
    dir: join(root, 'blobs'),
    maxCount: 2,
    now: () => (clock += 1000),
  });
  t.after(() => library.close());
  const staticMd5 = 'c'.repeat(32);
  const staticHarvest = await library.harvest({
    bytes: makeGif({ width: 40, height: 40, frames: 1 }),
    preview: 'static',
    wechatMd5: staticMd5,
    tags: ['静图'],
    caption: '静图猫',
  });
  assert.equal(staticHarvest.ok, true);
  assert.equal(staticHarvest.added, true);
  assert.equal(staticHarvest.item?.animated, false);
  const oldStaticPath = staticHarvest.item!.filePath;
  const animatedBytes = makeGif({ width: 40, height: 40, frames: 3 });
  const upgraded = await library.harvest({
    bytes: animatedBytes,
    wechatMd5: staticMd5,
    tags: ['动图'],
  });
  assert.equal(upgraded.ok, true);
  assert.equal(upgraded.duplicate, true);
  assert.equal(upgraded.item?.id, staticHarvest.item!.id);
  assert.equal(upgraded.item?.animated, true);
  assert.deepEqual(upgraded.item?.tags, ['静图', '动图']);
  assert.equal(upgraded.item?.caption, '静图猫');
  assert.deepEqual(readFileSync(upgraded.item!.filePath), animatedBytes);
  assert.equal(existsSync(oldStaticPath), false);
  const noDowngrade = await library.harvest({
    bytes: makeGif({ width: 40, height: 40, frames: 1 }),
    preview: 'static',
    wechatMd5: staticMd5,
    tags: ['补充'],
  });
  assert.equal(noDowngrade.ok, true);
  assert.equal(noDowngrade.duplicate, true);
  assert.equal(noDowngrade.item?.animated, true);
  assert.equal(library.remove(staticHarvest.item!.id), true);

  const gifA = makeGif({ width: 48, height: 48, frames: 2 });
  const h1 = await library.harvest({
    bytes: gifA,
    sourceChat: '家庭群',
    tags: ['开心', 'wxid_secret123', '12345@chatroom', '家庭群', '老王备注', 'laugh'],
    caption: 'wxid_secret123 开心大笑',
    blockedTerms: ['老王备注'],
  });
  assert.equal(h1.added, true);
  assert.deepEqual(readFileSync(h1.item!.filePath), gifA);
  assert.deepEqual(h1.item?.tags, ['开心', 'laugh']);
  assert.equal(h1.item?.caption, '开心大笑');
  const h1Dup = await library.harvest({ bytes: gifA, tags: ['哈哈', '开心'] });
  assert.equal(h1Dup.duplicate, true);
  assert.deepEqual(h1Dup.item?.tags, ['开心', 'laugh', '哈哈']);
  const manualFile = join(root, 'manual.gif');
  writeFileSync(manualFile, makeGif({ width: 50, height: 50, frames: 1 }));
  const h2 = await library.importFile(manualFile, { tags: ['开心', '鼓掌'], caption: '欢迎鼓掌' });
  assert.equal(h2.item?.source, 'manual');
  library.recordUse(h2.item!.id);
  assert.equal(library.search({ query: '开心鼓掌', limit: 5 })[0].id, h2.item!.id);
  assert.equal(library.search({ query: '开心', animatedOnly: true }).length, 1);

  const page1 = library.queryPage({ query: '开心', limit: 1, offset: 0 });
  assert.equal(page1.total, 2);
  assert.equal(page1.items.length, 1);
  assert.equal(page1.hasMore, true);
  const page2 = library.queryPage({ query: '开心', limit: 1, offset: 1 });
  assert.equal(page2.total, 2);
  assert.equal(page2.items.length, 1);
  assert.equal(page2.hasMore, false);
  const animOnlyPage = library.queryPage({ animatedOnly: true, limit: 10, offset: 0 });
  assert.equal(animOnlyPage.total, 1);
  assert.equal(animOnlyPage.items[0].id, h1.item!.id);

  assert.equal((await library.harvest({ bytes: makeGif({ width: 52, height: 52, frames: 2 }), tags: ['摸鱼'] })).added, true);
  assert.equal(library.stats().count, 2);
  assert.equal(library.get(h1.item!.id), null);
  assert.equal(existsSync(h1.item!.filePath), false);
  assert.equal(library.remove(h2.item!.id), true);
  assert.equal(existsSync(h2.item!.filePath), false);
  assert.equal(library.list().length, 1);

  assert.equal(sanitizeStickerCaption('Alice：你好世界', ['alice']), '你好世界');
  await assert.rejects(() => library.importFile('relative.gif'), /绝对路径/);
  const badExt = join(root, 'note.txt');
  writeFileSync(badExt, 'hello');
  await assert.rejects(() => library.importFile(badExt), /仅支持/);
  const symGif = join(root, 'sym.gif');
  symlinkSync(manualFile, symGif);
  await assert.rejects(() => library.importFile(symGif));
  const bigGif = join(root, 'big.gif');
  writeFileSync(bigGif, makeGif());
  truncateSync(bigGif, 16 * 1024 * 1024 + 1);
  await assert.rejects(() => library.importFile(bigGif), /16 MiB/);
});

test('StickerLibrary automatically migrates legacy wardrobe.sqlite and sticker_wardrobe table', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'wxlibrary-migrate-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const legacyDbPath = join(root, 'wardrobe.sqlite');
  const gifPath = join(root, 'legacy-sha256.gif');
  const gifBytes = makeGif({ width: 64, height: 64, frames: 2 });
  writeFileSync(gifPath, gifBytes);

  const legacyDb = new DatabaseSync(legacyDbPath);
  legacyDb.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE sticker_wardrobe (
      id TEXT PRIMARY KEY,
      sha256 TEXT NOT NULL UNIQUE,
      wechat_md5 TEXT,
      file_path TEXT NOT NULL,
      width INTEGER NOT NULL,
      height INTEGER NOT NULL,
      bytes INTEGER NOT NULL,
      animated INTEGER NOT NULL,
      source TEXT NOT NULL,
      source_chat TEXT,
      source_circle TEXT,
      tags_json TEXT NOT NULL,
      caption TEXT NOT NULL,
      use_count INTEGER NOT NULL DEFAULT 0,
      last_used_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX idx_sticker_wardrobe_lru ON sticker_wardrobe(COALESCE(last_used_at, created_at) ASC, updated_at ASC);
    CREATE INDEX idx_sticker_wardrobe_md5 ON sticker_wardrobe(wechat_md5);
  `);
  legacyDb
    .prepare(
      `INSERT INTO sticker_wardrobe (
        id, sha256, wechat_md5, file_path, width, height, bytes, animated,
        source, source_chat, source_circle, tags_json, caption, use_count,
        last_used_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      'legacy0123456789',
      'legacy-sha256',
      'a'.repeat(32),
      gifPath,
      64,
      64,
      gifBytes.length,
      1,
      'harvest',
      'fun@chatroom',
      'external',
      JSON.stringify(['老表情', '开心']),
      '旧衣柜迁移表情',
      5,
      1_700_000_005_000,
      1_700_000_001_000,
      1_700_000_005_000,
    );
  legacyDb.close();

  const migrated = new StickerLibrary({ dir: root });
  t.after(() => migrated.close());
  assert.equal(migrated.dbPath, join(root, 'library.sqlite'));
  assert.equal(existsSync(join(root, 'library.sqlite')), true);
  assert.equal(existsSync(legacyDbPath), false);
  const item = migrated.get('legacy0123456789');
  assert.ok(item);
  assert.equal(item.caption, '旧衣柜迁移表情');
  assert.deepEqual(item.tags, ['老表情', '开心']);
  assert.equal(item.useCount, 5);
  assert.equal(migrated.stats().count, 1);
  assert.equal(migrated.search({ query: '老表情' }).length, 1);
});

test('clipboard setFileUrl wires exact request and rejects relative path', async () => {
  const seen: ClipboardRequest[] = [];
  const res = await setFileUrl('/tmp/demo.gif', {
    count: 7,
    pasteboard: async (req) => (seen.push(req), { count: 8 }),
  });
  assert.equal(res.count, 8);
  assert.deepEqual(seen, [{ action: 'setFileUrl', path: '/tmp/demo.gif', count: 7 }]);
  await assert.rejects(() => setFileUrl('relative.gif'), /绝对路径/);
});

test('OutgoingStickerSender verifies U+FFFC, enabled send button, discard, clipboard restore & cleanup', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'wxsender-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const gifPath = join(root, 'wave.gif');
  writeFileSync(gifPath, makeGif({ width: 96, height: 96, frames: 2 }));
  const containerTmp = join(root, 'container-tmp');
  mkdirSync(containerTmp);
  const winBounds = { x: 0, y: 0, width: 900, height: 700 };

  let lazyRoot: string | undefined;
  const runScenario = async (mode: 'send' | 'discard' | 'failAfterPaste') => {
    let inputValue = '';
    let stagedSeen = '';
    let pbCount = 10;
    const pbActions: string[] = [];
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const makeState = () => ({
      info: { frontmostApp: 'com.tencent.xinWeChat', window: { id: 42, bounds: winBounds } },
      accessibility: {
        nodes: [
          { role: 'AXTextArea', value: inputValue, states: ['enabled', 'focused'] },
          {
            role: 'AXButton',
            title: '发送',
            index: 7,
            frame: { x: 780, y: 620, width: 80, height: 32 },
            states: mode !== 'failAfterPaste' && inputValue === '\uFFFC' ? ['enabled'] : ['disabled'],
          },
        ],
      },
    });
    const cua: OutgoingStickerCua = {
      runner: async () => ({ stdout: JSON.stringify({ bounds: winBounds, usable: [winBounds], covers: [] }) }),
      pause: async () => {},
      pasteboard: async (req) => {
        pbActions.push(req.action);
        if (req.action === 'snapshot') return { count: pbCount, items: [{ 'public.utf8-plain-text': 'aGk=' }] };
        if (req.action === 'setFileUrl') {
          stagedSeen = req.path;
          assert.equal(existsSync(req.path), true);
          return { count: ++pbCount };
        }
        if (req.action === 'restore') {
          if (mode === 'failAfterPaste') throw new Error('restore transient fail');
          return { restored: true };
        }
        return { count: pbCount };
      },
      openChat: async () => makeState(),
      focusInput: async () => makeState(),
      state: async () => makeState(),
      chat: (st) => ({ nodes: st.accessibility?.nodes ?? [], input: (st.accessibility?.nodes ?? [])[0] }),
      call: async (method, params) => {
        calls.push({ method, params });
        if (method === 'pressKey' && params.key === 'Cmd+v') inputValue = '\uFFFC';
        if ((method === 'pressKey' && params.key === 'Backspace') || method === 'click') inputValue = '';
        return { ok: true };
      },
    };
    const sender = new OutgoingStickerSender({
      cua,
      staging: { containerTmpDir: containerTmp },
      pastePauseMs: 0,
      confirmAttempts: 2,
      confirmIntervalMs: 0,
      confirm:
        mode === 'send'
          ? {
              wxarcHome: root,
              wechatRoot: () => lazyRoot,
              tail: () => 5,
              ownId: () => 'wxid_bot',
              store: {
                db: {
                  prepare: () => ({
                    all: () => [{ payload: JSON.stringify({ session: 'grp@chatroom', senderId: 'wxid_bot', local_type: 47 }) }],
                  }),
                },
              },
              resolveSource: (_h, ev) => ev as { session?: string; senderId?: string; local_type?: number },
            }
          : undefined,
    });
    if (mode === 'failAfterPaste') {
      await assert.rejects(
        () => sender.prepare({ rule: { title: '测试群' }, gifPath }, new AbortController().signal),
        /按钮不可核实/,
      );
      return { res: { confirmed: false }, pbActions, calls, stagedSeen, inputValue };
    }
    if (mode === 'send') lazyRoot = join(root, 'wxid_bot_acc');
    const commit = await sender.prepare(
      { rule: { title: '测试群' }, gifPath, session: 'grp@chatroom', commit: mode },
      new AbortController().signal,
    );
    if (mode === 'discard') {
      await commit.discard?.(new AbortController().signal);
      await commit.discard?.(new AbortController().signal);
      return { res: { confirmed: false, discarded: true }, pbActions, calls, stagedSeen, inputValue };
    }
    const res: { confirmed: boolean; discarded?: boolean } = await commit(new AbortController().signal);
    return { res, pbActions, calls, stagedSeen, inputValue };
  };

  const sent = await runScenario('send');
  assert.equal(sent.res.confirmed, true);
  assert.deepEqual(sent.pbActions, ['snapshot', 'setFileUrl', 'count', 'restore']);
  assert.equal(sent.calls[0].params.key, 'Cmd+v');
  assert.equal(sent.calls[0].params.windowId, 42);
  assert.equal(sent.calls[1].method, 'click');
  assert.equal(existsSync(sent.stagedSeen), false);

  const discarded = await runScenario('discard');
  assert.equal(discarded.res.discarded, true);
  assert.deepEqual(discarded.pbActions, ['snapshot', 'setFileUrl', 'count', 'restore']);
  assert.equal(discarded.calls.filter((c) => c.params.key === 'Backspace').length, 1);
  assert.equal(existsSync(discarded.stagedSeen), false);

  const failed = await runScenario('failAfterPaste');
  assert.equal(failed.inputValue, '');
  assert.equal(failed.calls.some((c) => c.params.key === 'Backspace'), true);
  assert.equal(existsSync(failed.stagedSeen), false);
});

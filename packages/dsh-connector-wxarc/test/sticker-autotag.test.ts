import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  StickerAutoTagger,
  parseStickerAutoTagOutput,
  type StickerAutoTagAttachmentRef,
  type StickerAutoTagLlm,
} from '../src/sticker-autotag.js';
import { StickerLibrary } from '../src/sticker-library.js';

function makeGif(width = 24, height = 24, frames = 1, seed = 1): Buffer {
  const header = Buffer.alloc(19);
  header.write('GIF89a', 0, 6, 'ascii');
  header.writeUInt16LE(width, 6);
  header.writeUInt16LE(height, 8);
  header[10] = 0x80;
  header.set([seed & 0xff, (seed * 13) & 0xff, 0, 255, 255, 255], 13);
  const parts: Buffer[] = [header];
  for (let i = 0; i < frames; i++) {
    parts.push(Buffer.from([0x21, 0xf9, 0x04, 0x00, 0x0a, 0x00, 0x00, 0x00]));
    parts.push(Buffer.from([0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0, 0x02, 0x02, 0x44, 0x01, 0x00]));
  }
  parts.push(Buffer.from([0x3b]));
  return Buffer.concat(parts);
}

const PNG_4X4 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAYAAACp8Z5+AAAAF0lEQVR42mP8z8BQz0AEYBxVSF+FAAJ+BgH9P0o1AAAAAElFTkSuQmCC',
  'base64',
);

function makeFakeLlm(opts: {
  reply?: string | ((req: Record<string, any>) => string);
  modalities?: string[];
  delayMs?: number;
  finishKind?: string;
  onPrepare?: (cfg: Record<string, any>) => void;
  onRequest?: (req: Record<string, any>) => void;
}): StickerAutoTagLlm & { calls: number } {
  const state = {
    calls: 0,
    resolveModelInfo: async () => ({ inputModalities: opts.modalities ?? ['text', 'image'] }),
    prepareCall: async (cfg: Record<string, any>) => {
      state.calls += 1;
      opts.onPrepare?.(cfg);
      return {
        config: {},
        stream: async function* (req: Record<string, any>) {
          opts.onRequest?.(req);
          if (opts.delayMs) {
            await new Promise((r) => setTimeout(r, opts.delayMs));
          }
          const text = typeof opts.reply === 'function' ? opts.reply(req) : (opts.reply ?? '{}');
          yield { type: 'text-delta', text };
          yield { type: 'finish', reason: { kind: opts.finishKind ?? 'stop' } };
        },
      };
    },
  };
  return state;
}

function makeFakeAttachments() {
  const saved: Array<{ mediaType: string; name?: string; bytes: Buffer }> = [];
  let seq = 0;
  return {
    saved,
    saveImage: async (input: {
      data: Buffer;
      mediaType: string;
      name?: string;
    }): Promise<StickerAutoTagAttachmentRef> => {
      saved.push({ mediaType: input.mediaType, name: input.name, bytes: input.data });
      return {
        attachmentId: `att_${++seq}`,
        mediaType: input.mediaType,
        bytes: input.data.length,
        width: 224,
        height: 224,
        name: input.name,
      };
    },
  };
}

test('parseStickerAutoTagOutput parses fenced JSON, strips sensitive/injection content, caps caption & tags', () => {
  const parsed = parseStickerAutoTagOutput(
    '说明如下：\n```json\n{"caption":"wxid_secret123 瞪眼小猫震惊到快蹦出屏幕超级可爱超过二十四个字","tags":["猫猫","wxid_abc","123@chatroom","https://evil.test","@everyone","震惊","瞪眼","搞笑","猫猫","表情5","表情6","表情7","表情8","表情9","表情10"]}\n```',
  );
  assert.equal(parsed.caption.length <= 24, true);
  assert.ok(!parsed.caption.includes('wxid_'));
  assert.ok(parsed.caption.startsWith('瞪眼小猫震惊'));
  assert.deepEqual(parsed.tags, ['猫猫', '震惊', '瞪眼', '搞笑', '表情5', '表情6', '表情7', '表情8']);
  assert.throws(() => parseStickerAutoTagOutput('not json'), /合法 JSON/);
  assert.throws(() => parseStickerAutoTagOutput('{"caption":"","tags":[]}'), /有效/);
});

test('StickerAutoTagger recognizes animated storyboard and static PNG, respects non-overwrite vs overwrite', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'wxarc-autotag-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const library = new StickerLibrary({ dir: join(dir, 'stickers') });
  t.after(() => library.close());

  const animRes = await library.harvest({
    bytes: makeGif(32, 32, 3, 1),
    mime: 'image/gif',
    source: 'harvest',
    sourceChat: 'secret_group@chatroom',
    tags: ['已有标签'],
    caption: '',
  });
  const staticRes = await library.harvest({
    bytes: makeGif(32, 32, 1, 2),
    mime: 'image/gif',
    source: 'harvest',
    tags: ['用户自定'],
    caption: '用户写的标题',
  });

  const seenRequests: Array<Record<string, any>> = [];
  const seenPrepareConfigs: Array<Record<string, any>> = [];
  const llm = makeFakeLlm({
    reply: (req) => {
      const prompt = req.messages[0].content[0].text as string;
      return prompt.includes('关键帧拼图')
        ? JSON.stringify({ caption: '小猫蹦出屏幕', tags: ['猫猫', '已有标签', '震惊', '可爱'] })
        : JSON.stringify({ caption: '静态笑脸猫', tags: ['微笑', '猫猫'] });
    },
    onPrepare: (cfg) => seenPrepareConfigs.push(cfg),
    onRequest: (req) => seenRequests.push(req),
  });
  const attachments = makeFakeAttachments();
  const tagger = new StickerAutoTagger({
    library,
    llm,
    attachments,
    getModel: () => ({ provider: 'openai', model: 'gpt-4o' }),
    storyboardRenderer: async (req) => ({
      bytes: PNG_4X4,
      mediaType: 'image/png',
      width: 472,
      height: 472,
      frameCount: 3,
      sampledFrames: req.indices.length,
    }),
    staticPngConverter: async () => ({ bytes: PNG_4X4, mediaType: 'image/png' }),
  });
  t.after(() => tagger.stop());

  const r1 = await tagger.autoTagOne(animRes.item!.id, { overwrite: false });
  assert.equal(r1.ok, true);
  assert.equal(seenPrepareConfigs[0].maxTokens, 2048);
  assert.ok(seenPrepareConfigs[0].maxTokens >= 1536);
  assert.equal(r1.item?.caption, '小猫蹦出屏幕');
  assert.deepEqual(r1.item?.tags, ['已有标签', '猫猫', '震惊', '可爱']);
  assert.equal(attachments.saved[0].mediaType, 'image/png');
  assert.equal(seenRequests[0].messages[0].content[1].type, 'image');
  assert.equal(seenRequests[0].messages[0].content[1].attachment.attachmentId, 'att_1');
  assert.ok((seenRequests[0].messages[0].content[0].text as string).includes('关键帧拼图'));
  assert.ok(!(seenRequests[0].messages[0].content[0].text as string).includes('secret_group'));
  assert.ok((seenRequests[0].system as string).includes('不可信视觉材料'));

  const r2Merge = await tagger.autoTagOne(staticRes.item!.id, { overwrite: false });
  assert.equal(r2Merge.ok, true);
  assert.equal(r2Merge.item?.caption, '用户写的标题');
  assert.deepEqual(r2Merge.item?.tags, ['用户自定', '微笑', '猫猫']);
  assert.equal(attachments.saved[1].mediaType, 'image/png');
  assert.ok((seenRequests[1].messages[0].content[0].text as string).includes('静态表情包'));

  const r2Overwrite = await tagger.autoTagOne(staticRes.item!.id, { overwrite: true });
  assert.equal(r2Overwrite.ok, true);
  assert.equal(r2Overwrite.item?.caption, '静态笑脸猫');
  assert.deepEqual(r2Overwrite.item?.tags, ['微笑', '猫猫']);
});

test('StickerAutoTagger converts real static GIF via JXA on macOS, skips non-vision models, enforces rate/concurrency cap, and runs autoTagMissing', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'wxarc-autotag-limits-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const library = new StickerLibrary({ dir: join(dir, 'stickers') });
  t.after(() => library.close());

  const s1 = await library.harvest({ bytes: makeGif(20, 20, 1, 10), mime: 'image/gif' });
  const s2 = await library.harvest({ bytes: makeGif(20, 20, 1, 11), mime: 'image/gif' });
  const s3 = await library.harvest({
    bytes: makeGif(20, 20, 1, 12),
    mime: 'image/gif',
    caption: '已标注',
    tags: ['现成'],
  });

  const nonVisionLlm = makeFakeLlm({ modalities: ['text'], reply: '{"caption":"x","tags":["y"]}' });
  const nonVisionTagger = new StickerAutoTagger({
    library,
    llm: nonVisionLlm,
    attachments: makeFakeAttachments(),
    getModel: () => ({ provider: 'deepseek', model: 'deepseek-chat' }),
  });
  const skippedRes = await nonVisionTagger.autoTagOne(s1.item!.id);
  assert.equal(skippedRes.ok, false);
  assert.equal(skippedRes.skipped, 'no_vision');
  assert.equal(nonVisionLlm.calls, 0);

  const truncatedLlm = makeFakeLlm({ finishKind: 'length', reply: '{"caption":"未完成' });
  const truncatedTagger = new StickerAutoTagger({
    library,
    llm: truncatedLlm,
    attachments: makeFakeAttachments(),
    getModel: () => ({ provider: 'deepseek-official', model: 'deepseek-flash' }),
    staticPngConverter: async () => ({ bytes: PNG_4X4, mediaType: 'image/png' }),
  });
  const truncatedRes = await truncatedTagger.autoTagOne(s1.item!.id);
  assert.equal(truncatedRes.ok, false);
  assert.match(truncatedRes.error ?? '', /模型识图调用未正常完成（length）/);

  const rateLlm = makeFakeLlm({
    delayMs: 30,
    reply: '{"caption":"开心点赞","tags":["开心","点赞"]}',
  });
  const rateAttachments = makeFakeAttachments();
  const rateTagger = new StickerAutoTagger({
    library,
    llm: rateLlm,
    attachments: rateAttachments,
    getModel: () => ({ provider: 'openai', model: 'gpt-4o' }),
    maxConcurrency: 1,
    maxPerMinute: 1,
    staticPngConverter:
      process.platform === 'darwin'
        ? undefined
        : async () => ({ bytes: PNG_4X4, mediaType: 'image/png' }),
  });
  t.after(() => rateTagger.stop());

  assert.equal(rateTagger.schedule(s1.item!.id), true);
  assert.equal(rateTagger.schedule(s1.item!.id), false);
  assert.equal(rateTagger.schedule(s2.item!.id), false);
  await rateTagger.flush();
  assert.equal(rateLlm.calls, 1);
  assert.equal(library.get(s1.item!.id)?.caption, '开心点赞');
  assert.equal(rateAttachments.saved[0].mediaType, 'image/png');
  assert.equal(library.get(s2.item!.id)?.caption, '');

  const batch = await rateTagger.autoTagMissing({ limit: 10 });
  assert.equal(batch.ok, true);
  assert.equal(batch.tagged, 1);
  assert.equal(batch.failed, 0);
  assert.equal(batch.items.length, 1);
  assert.equal(batch.items[0].id, s2.item!.id);
  assert.equal(library.get(s2.item!.id)?.caption, '开心点赞');
  assert.equal(library.get(s3.item!.id)?.caption, '已标注');
});

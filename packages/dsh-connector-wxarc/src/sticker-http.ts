import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname, isAbsolute, relative } from 'node:path';
import type { StickerAutoTagger } from './sticker-autotag.js';
import type {
  StickerLibrary,
  StickerLibraryItem,
  StickerLibraryStats,
  StickerSource,
} from './sticker-library.js';

const STICKER_ID_RE = /^[a-zA-Z0-9_-]{4,64}$/;
const DEFAULT_JSON_BODY_BYTES = 65_536;
const MAX_IMPORT_JSON_BYTES = 24 * 1024 * 1024;
const MAX_IMPORT_RAW_BYTES = 16 * 1024 * 1024;
const ALLOWED_UPLOAD_EXTS = new Set(['.gif', '.png', '.jpg', '.jpeg', '.webp']);
const VALID_SOURCES = new Set<StickerSource>(['harvest', 'search', 'manual']);
const DATA_URL_RE = /^data:([^;,]+);base64,(.*)$/is;

export interface PublicStickerItem {
  id: string;
  caption: string;
  tags: string[];
  animated: boolean;
  width: number;
  height: number;
  bytes: number;
  source: StickerSource;
  useCount: number;
  lastUsedAt: number | null;
  createdAt: number;
  updatedAt: number;
  imageUrl: string;
}

export interface PublicStickerStats extends StickerLibraryStats {
  totalCount: number;
}

class HttpPayloadError extends Error {
  readonly statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.statusCode = statusCode;
  }
}

function sendJson(res: ServerResponse, code: number, payload: unknown): void {
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Cross-Origin-Resource-Policy': 'same-origin',
  });
  res.end(JSON.stringify(payload));
}

async function readJsonBody(
  req: IncomingMessage,
  maxBytes: number,
  allowEmpty = false,
): Promise<Record<string, unknown>> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const part of req) {
    const buf = Buffer.isBuffer(part) ? part : Buffer.from(part);
    size += buf.length;
    if (size > maxBytes) {
      throw new HttpPayloadError(413, '请求体过大');
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (allowEmpty && text.trim() === '') {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new HttpPayloadError(400, '请求 JSON 格式无效');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpPayloadError(400, '请求体必须是 JSON 对象');
  }
  return parsed as Record<string, unknown>;
}

export function toPublicStickerItem(item: StickerLibraryItem): PublicStickerItem {
  return {
    id: item.id,
    caption: item.caption,
    tags: item.tags,
    animated: item.animated,
    width: item.width,
    height: item.height,
    bytes: item.bytes,
    source: item.source,
    useCount: item.useCount,
    lastUsedAt: item.lastUsedAt,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    imageUrl: `/wxarc/stickers/${encodeURIComponent(item.id)}/image`,
  };
}

function toPublicStats(stats: StickerLibraryStats): PublicStickerStats {
  return {
    ...stats,
    totalCount: stats.count,
  };
}

function detectImageMime(bytes: Buffer): string | null {
  if (bytes.length >= 6) {
    const head6 = bytes.subarray(0, 6).toString('ascii');
    if (head6 === 'GIF87a' || head6 === 'GIF89a') {
      return 'image/gif';
    }
  }
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString('ascii') === 'RIFF' &&
    bytes.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  return null;
}

function decodeBase64Payload(raw: string): { bytes: Buffer; dataUrlMime?: string } {
  const trimmed = raw.trim();
  const dataUrlMatch = trimmed.match(DATA_URL_RE);
  const dataUrlMime = dataUrlMatch ? dataUrlMatch[1].trim().toLowerCase() : undefined;
  const encoded = (dataUrlMatch ? dataUrlMatch[2] : trimmed).replace(/\s+/g, '');
  if (!encoded || encoded.length % 4 === 1 || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) {
    throw new HttpPayloadError(400, 'dataBase64 编码格式无效');
  }
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.length < 1 || bytes.length > MAX_IMPORT_RAW_BYTES) {
    throw new HttpPayloadError(400, '上传图片不能为空且不能超过 16 MiB');
  }
  return { bytes, dataUrlMime };
}

function readSafeStickerFile(libraryDir: string, filePath: string): Buffer | null {
  try {
    const realDir = realpathSync(libraryDir);
    const realFile = realpathSync(filePath);
    const rel = relative(realDir, realFile);
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
      return null;
    }
    const fd = openSync(realFile, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size < 1 || stat.size > MAX_IMPORT_RAW_BYTES) {
        return null;
      }
      const bytes = Buffer.alloc(stat.size);
      let offset = 0;
      while (offset < bytes.length) {
        const n = readSync(fd, bytes, offset, bytes.length - offset, offset);
        if (!n) return null;
        offset += n;
      }
      return bytes;
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

function parseOptionalStringArray(value: unknown, field: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'string')) {
    throw new HttpPayloadError(400, `${field} 必须是字符串数组`);
  }
  return value as string[];
}

function parseOptionalString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    throw new HttpPayloadError(400, `${field} 必须是字符串`);
  }
  return value;
}

function decodeStickerId(raw: string): string | null {
  try {
    const decoded = decodeURIComponent(raw);
    return STICKER_ID_RE.test(decoded) ? decoded : null;
  } catch {
    return null;
  }
}

export async function handleStickerHttpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  stickerLibrary: StickerLibrary,
  signal?: AbortSignal,
  autoTagger?: StickerAutoTagger,
): Promise<boolean> {
  if (url.pathname !== '/wxarc/stickers' && !url.pathname.startsWith('/wxarc/stickers/')) {
    return false;
  }

  if (url.pathname === '/wxarc/stickers') {
    if (req.method !== 'GET') {
      sendJson(res, 405, { error: '该接口仅支持 GET 请求' });
      return true;
    }
    const q = url.searchParams;
    const query = q.get('query') ?? '';
    const rawSource = (q.get('source') ?? '').trim();
    if (rawSource && !VALID_SOURCES.has(rawSource as StickerSource)) {
      sendJson(res, 400, { error: 'source 仅支持 harvest、search 或 manual' });
      return true;
    }
    const source = rawSource ? (rawSource as StickerSource) : undefined;
    const rawAnimated = (q.get('animatedOnly') ?? '').trim().toLowerCase();
    const animatedOnly = rawAnimated === '1' || rawAnimated === 'true';
    const rawLimit = q.get('limit');
    let limit = 24;
    if (rawLimit !== null && rawLimit !== '') {
      const parsed = Number(rawLimit);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100) {
        sendJson(res, 400, { error: 'limit 必须是 1 到 100 之间的整数' });
        return true;
      }
      limit = parsed;
    }
    const rawOffset = q.get('offset');
    let offset = 0;
    if (rawOffset !== null && rawOffset !== '') {
      const parsed = Number(rawOffset);
      if (!Number.isInteger(parsed) || parsed < 0) {
        sendJson(res, 400, { error: 'offset 必须是非负整数' });
        return true;
      }
      offset = parsed;
    }
    const page = stickerLibrary.queryPage({ query, source, animatedOnly, limit, offset });
    sendJson(res, 200, {
      items: page.items.map(toPublicStickerItem),
      stats: toPublicStats(stickerLibrary.stats()),
      total: page.total,
      hasMore: page.hasMore,
    });
    return true;
  }

  if (url.pathname === '/wxarc/stickers/import') {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: '该接口仅支持 POST 请求' });
      return true;
    }
    try {
      const input = await readJsonBody(req, MAX_IMPORT_JSON_BYTES);
      const tags = parseOptionalStringArray(input.tags, 'tags');
      const caption = parseOptionalString(input.caption, 'caption');
      const hasBase64 = typeof input.dataBase64 === 'string' && input.dataBase64.trim().length > 0;
      const hasFilePath = typeof input.filePath === 'string' && input.filePath.trim().length > 0;
      if (hasBase64 === hasFilePath) {
        sendJson(res, 400, { error: '请提供 dataBase64 或 filePath 之一' });
        return true;
      }
      if (hasBase64) {
        const filename = parseOptionalString(input.filename, 'filename');
        if (filename) {
          const ext = extname(filename.trim()).toLowerCase();
          if (ext && !ALLOWED_UPLOAD_EXTS.has(ext)) {
            sendJson(res, 400, { error: '仅支持 .gif、.png、.jpg、.jpeg 或 .webp 图片格式' });
            return true;
          }
        }
        const rawMime = parseOptionalString(input.mime, 'mime');
        const { bytes, dataUrlMime } = decodeBase64Payload(input.dataBase64 as string);
        const detectedMime = detectImageMime(bytes);
        if (!detectedMime) {
          sendJson(res, 400, { error: '无法识别为有效的 GIF、PNG、JPEG 或 WebP 图片' });
          return true;
        }
        const effectiveMime = detectedMime || rawMime || dataUrlMime;
        const result = await stickerLibrary.harvest({
          bytes,
          mime: effectiveMime,
          tags,
          caption,
          source: 'manual',
          signal,
        });
        if (!result.ok) {
          sendJson(res, 400, {
            ok: false,
            added: false,
            duplicate: false,
            ...(result.skipped ? { skipped: result.skipped } : {}),
            error: '表情图片转换失败',
          });
          return true;
        }
        const suppliedCaption = typeof caption === 'string' && caption.trim().length > 0;
        const suppliedTags = Array.isArray(tags) && tags.some((t) => t.trim().length > 0);
        if (result.added && result.item && !suppliedCaption && !suppliedTags) {
          autoTagger?.schedule(result.item.id);
        }
        sendJson(res, 200, {
          ok: result.ok,
          added: result.added,
          duplicate: result.duplicate,
          ...(result.skipped ? { skipped: result.skipped } : {}),
          ...(result.item ? { item: toPublicStickerItem(result.item) } : {}),
        });
        return true;
      }
      const filePath = (input.filePath as string).trim();
      if (!isAbsolute(filePath)) {
        sendJson(res, 400, { error: 'filePath 必须是本地绝对路径' });
        return true;
      }
      const result = await stickerLibrary.importFile(filePath, {
        tags,
        caption,
        source: 'manual',
        signal,
      });
      if (!result.ok) {
        sendJson(res, 400, {
          ok: false,
          added: false,
          duplicate: false,
          ...(result.skipped ? { skipped: result.skipped } : {}),
          error: '表情图片转换失败',
        });
        return true;
      }
      const suppliedCaption = typeof caption === 'string' && caption.trim().length > 0;
      const suppliedTags = Array.isArray(tags) && tags.some((t) => t.trim().length > 0);
      if (result.added && result.item && !suppliedCaption && !suppliedTags) {
        autoTagger?.schedule(result.item.id);
      }
      sendJson(res, 200, {
        ok: result.ok,
        added: result.added,
        duplicate: result.duplicate,
        ...(result.skipped ? { skipped: result.skipped } : {}),
        ...(result.item ? { item: toPublicStickerItem(result.item) } : {}),
      });
      return true;
    } catch (e) {
      if (e instanceof HttpPayloadError) {
        sendJson(res, e.statusCode, { error: e.message });
        return true;
      }
      sendJson(res, 400, { error: e instanceof Error ? e.message : String(e) });
      return true;
    }
  }

  if (url.pathname === '/wxarc/stickers/auto-tag-missing') {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: '该接口仅支持 POST 请求' });
      return true;
    }
    if (!autoTagger) {
      sendJson(res, 503, { error: '表情自动识图服务不可用' });
      return true;
    }
    try {
      const input = await readJsonBody(req, DEFAULT_JSON_BODY_BYTES, true);
      let limit = 10;
      if (input.limit !== undefined) {
        if (typeof input.limit !== 'number' || !Number.isFinite(input.limit)) {
          sendJson(res, 400, { error: 'limit 必须是数字' });
          return true;
        }
        limit = Math.max(1, Math.min(20, Math.floor(input.limit)));
      }
      const batch = await autoTagger.autoTagMissing({ limit, signal });
      if (!batch.ok) {
        sendJson(res, 503, { error: batch.error || '批量自动识图失败' });
        return true;
      }
      sendJson(res, 200, {
        ok: true,
        tagged: batch.tagged,
        failed: batch.failed,
        skipped: batch.skipped,
        items: batch.items.map(toPublicStickerItem),
      });
      return true;
    } catch (e) {
      if (e instanceof HttpPayloadError) {
        sendJson(res, e.statusCode, { error: e.message });
        return true;
      }
      sendJson(res, 503, { error: e instanceof Error ? e.message : String(e) });
      return true;
    }
  }

  const autoTagRoute = url.pathname.match(/^\/wxarc\/stickers\/([^/]+)\/auto-tag$/);
  if (autoTagRoute) {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: '该接口仅支持 POST 请求' });
      return true;
    }
    const id = decodeStickerId(autoTagRoute[1]);
    if (!id) {
      sendJson(res, 400, { error: '表情 ID 格式无效' });
      return true;
    }
    if (!autoTagger) {
      sendJson(res, 503, { error: '表情自动识图服务不可用' });
      return true;
    }
    try {
      const input = await readJsonBody(req, DEFAULT_JSON_BODY_BYTES, true);
      if (input.overwrite !== undefined && typeof input.overwrite !== 'boolean') {
        sendJson(res, 400, { error: 'overwrite 必须是布尔值' });
        return true;
      }
      const result = await autoTagger.autoTagOne(id, {
        overwrite: input.overwrite === true,
        signal,
      });
      if (result.skipped === 'not_found') {
        sendJson(res, 404, { error: result.error || '表情不存在' });
        return true;
      }
      if (!result.ok || !result.item || !result.generated) {
        const status =
          result.skipped === 'no_model' ||
          result.skipped === 'no_vision' ||
          result.skipped === 'no_attachments' ||
          result.skipped === 'disabled'
            ? 503
            : result.skipped === 'missing_file'
              ? 400
              : 503;
        sendJson(res, status, { error: result.error || '表情识图失败' });
        return true;
      }
      sendJson(res, 200, {
        ok: true,
        item: toPublicStickerItem(result.item),
        generated: result.generated,
      });
      return true;
    } catch (e) {
      if (e instanceof HttpPayloadError) {
        sendJson(res, e.statusCode, { error: e.message });
        return true;
      }
      sendJson(res, 503, { error: e instanceof Error ? e.message : String(e) });
      return true;
    }
  }

  const imageRoute = url.pathname.match(/^\/wxarc\/stickers\/([^/]+)\/image$/);
  if (imageRoute) {
    if (req.method !== 'GET') {
      sendJson(res, 405, { error: '该接口仅支持 GET 请求' });
      return true;
    }
    const id = decodeStickerId(imageRoute[1]);
    if (!id) {
      sendJson(res, 400, { error: '表情 ID 格式无效' });
      return true;
    }
    const item = stickerLibrary.get(id);
    if (!item) {
      sendJson(res, 404, { error: '表情不存在' });
      return true;
    }
    const bytes = readSafeStickerFile(stickerLibrary.dir, item.filePath);
    if (!bytes) {
      sendJson(res, 404, { error: '表情文件不存在' });
      return true;
    }
    res.writeHead(200, {
      'Content-Type': 'image/gif',
      'Content-Length': String(bytes.length),
      'Cache-Control': 'private, max-age=3600',
      'X-Content-Type-Options': 'nosniff',
      'Cross-Origin-Resource-Policy': 'same-origin',
    });
    res.end(bytes);
    return true;
  }

  const itemRoute = url.pathname.match(/^\/wxarc\/stickers\/([^/]+)$/);
  if (itemRoute) {
    const id = decodeStickerId(itemRoute[1]);
    if (!id) {
      sendJson(res, 400, { error: '表情 ID 格式无效' });
      return true;
    }
    if (req.method === 'PATCH') {
      try {
        const input = await readJsonBody(req, DEFAULT_JSON_BODY_BYTES);
        const tags = parseOptionalStringArray(input.tags, 'tags');
        const caption = parseOptionalString(input.caption, 'caption');
        if (tags === undefined && caption === undefined) {
          sendJson(res, 400, { error: '请至少提供 tags 或 caption' });
          return true;
        }
        const updated = stickerLibrary.updateTags(id, { tags, caption });
        if (!updated) {
          sendJson(res, 404, { error: '表情不存在' });
          return true;
        }
        sendJson(res, 200, { ok: true, item: toPublicStickerItem(updated) });
        return true;
      } catch (e) {
        if (e instanceof HttpPayloadError) {
          sendJson(res, e.statusCode, { error: e.message });
          return true;
        }
        sendJson(res, 400, { error: e instanceof Error ? e.message : String(e) });
        return true;
      }
    }
    if (req.method === 'DELETE') {
      const removed = stickerLibrary.remove(id);
      if (!removed) {
        sendJson(res, 404, { error: '表情不存在' });
        return true;
      }
      sendJson(res, 200, { ok: true, id });
      return true;
    }
    sendJson(res, 405, { error: '该接口仅支持 PATCH 或 DELETE 请求' });
    return true;
  }

  sendJson(res, 404, { error: '接口不存在' });
  return true;
}

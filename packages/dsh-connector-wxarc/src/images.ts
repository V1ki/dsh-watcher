import {
  mkdirSync,
  writeFileSync,
  readFileSync,
  statSync,
  readdirSync,
  unlinkSync,
  realpathSync,
} from 'node:fs';
import { join, dirname } from 'node:path';
import { createHash } from 'node:crypto';
import {
  tryRenderGifStoryboard,
  type GifStoryboardMetadata,
  type GifStoryboardRenderer,
} from './gif-storyboard.js';

export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX = MAX_IMAGE_BYTES;
const PROVENANCE_KEYS = ['session', 'text', 'ts', 'local_type'] as const;
export const DEFAULT_THUMB_GRACE_SECONDS = 90;
const THUMB_SHORT_EDGE_MAX = 260;
const THUMB_LONG_EDGE_MAX = 640;
const THUMB_COMPACT_MAX_BYTES = 49_152;
const THUMB_TALL_SHORT_EDGE_MAX = 220;
const THUMB_TALL_MAX_PIXELS = 200_000;
const THUMB_TALL_MAX_BYTES = 65_536;

export type ImageMediaType = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';
export type ImageMediaVariant = 'high' | 'image' | 'thumb';
export type LocalRefreshKind = 'text' | 'message';

export interface ImageDimensions {
  width: number;
  height: number;
}

export const EXT_BY_IMAGE_TYPE: Record<ImageMediaType, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
};
const EXT_BY_TYPE = EXT_BY_IMAGE_TYPE;

export interface EnrichedGifStoryboard extends GifStoryboardMetadata {
  path: string;
  hash: string;
  mediaType: 'image/png' | 'image/jpeg';
  bytes: number;
}

export interface EnrichedImage {
  path: string;
  hash: string;
  mediaType: ImageMediaType;
  bytes: number;
  source: string;
  status: 'read';
  sticker?: boolean;
  preview?: string;
  variant?: ImageMediaVariant;
  width?: number;
  height?: number;
  thumbnailOnly?: boolean;
  dhash?: string;
  storyboard?: EnrichedGifStoryboard;
}

export interface ReferenceCardImageInput {
  id?: string;
  entityName?: string;
  label?: string;
  thumbnailPath?: string;
  imagePath?: string;
  thumbnailBase64?: string;
  mediaType?: string;
}

export interface ImageEvent {
  id: number;
  kind: string;
  session?: string;
  text?: string;
  ts?: number;
  local_type?: number;
  image?: EnrichedImage;
}

export interface ImagePart {
  type: 'image';
  mediaType: ImageMediaType;
  data: string;
  name: string;
}

export interface ImageListener {
  base: string;
  get(path: string): Promise<unknown>;
}

export type ImageFetcher = (input: string, init?: RequestInit) => Promise<Response>;

export interface ImageReadOptions {
  refreshKind?: LocalRefreshKind;
  thumbGraceSeconds?: number;
  fetchTimeoutMs?: number;
}

export interface ImageReadResult {
  status: 'ok' | 'unavailable' | 'error';
  image?: EnrichedImage;
  bytes?: Buffer;
  error?: string;
  thumbnailOnly?: boolean;
  variant?: ImageMediaVariant;
  width?: number;
  height?: number;
}

export interface ImageReaderOptions {
  listener: ImageListener;
  dir: string;
  fetcher?: ImageFetcher;
  now?: () => number;
  thumbGraceSeconds?: number;
  storyboardRenderer?: GifStoryboardRenderer;
}

interface RefreshMediaRow {
  id?: number;
  session?: string;
  text?: string;
  ts?: number;
  local_type?: number;
  emoji_status?: string;
  emoji_url?: string;
  emoji_preview?: string;
  media?: {
    kind?: string;
    status?: string;
    url?: string;
    variant?: string;
  };
}

interface PendingImageError extends Error {
  code?: string;
}

function pendingImageError(message: string): PendingImageError {
  const err: PendingImageError = new Error(message);
  err.code = 'WXARC_IMAGE_PENDING';
  return err;
}

export function parseVariant(value: unknown): ImageMediaVariant | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const normalized = value.trim().toLowerCase();
  if (
    normalized === 'high' ||
    normalized === 'hd' ||
    normalized === 'original' ||
    normalized === 'origin'
  ) {
    return 'high';
  }
  if (normalized === 'image' || normalized === 'medium' || normalized === 'normal') {
    return 'image';
  }
  if (
    normalized === 'thumb' ||
    normalized === 'thumbnail' ||
    normalized === 'preview' ||
    normalized === 'small' ||
    normalized === 'low'
  ) {
    return 'thumb';
  }
  return undefined;
}

export function imageType(bytes: Buffer): ImageMediaType {
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
    return 'image/png';
  }
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) {
    return 'image/jpeg';
  }
  if (['GIF87a', 'GIF89a'].includes(bytes.subarray(0, 6).toString())) {
    return 'image/gif';
  }
  if (bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WEBP') {
    return 'image/webp';
  }
  throw new Error('wxarc 返回的内容不是支持的图片格式');
}

export function imageDimensions(
  bytes: Buffer,
  mediaType: ImageMediaType = imageType(bytes),
): ImageDimensions | null {
  if (mediaType === 'image/png') {
    if (bytes.length < 24 || bytes.subarray(12, 16).toString('ascii') !== 'IHDR') {
      return null;
    }
    const width = bytes.readUInt32BE(16);
    const height = bytes.readUInt32BE(20);
    return width > 0 && height > 0 ? { width, height } : null;
  }
  if (mediaType === 'image/gif') {
    if (bytes.length < 10) {
      return null;
    }
    const width = bytes.readUInt16LE(6);
    const height = bytes.readUInt16LE(8);
    return width > 0 && height > 0 ? { width, height } : null;
  }
  if (mediaType === 'image/webp') {
    if (bytes.length < 16) {
      return null;
    }
    const chunk = bytes.subarray(12, 16).toString('ascii');
    if (chunk === 'VP8 ' && bytes.length >= 30) {
      if (bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) {
        return null;
      }
      const width = bytes.readUInt16LE(26) & 0x3fff;
      const height = bytes.readUInt16LE(28) & 0x3fff;
      return width > 0 && height > 0 ? { width, height } : null;
    }
    if (chunk === 'VP8L' && bytes.length >= 25 && bytes[20] === 0x2f) {
      const bits = bytes.readUInt32LE(21);
      const width = (bits & 0x3fff) + 1;
      const height = ((bits >> 14) & 0x3fff) + 1;
      return width > 0 && height > 0 ? { width, height } : null;
    }
    if (chunk === 'VP8X' && bytes.length >= 30) {
      const width = 1 + (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16));
      const height = 1 + (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16));
      return width > 0 && height > 0 ? { width, height } : null;
    }
    return null;
  }
  if (mediaType === 'image/jpeg') {
    let offset = 2;
    while (offset + 1 < bytes.length) {
      if (bytes[offset] !== 0xff) {
        return null;
      }
      while (offset < bytes.length && bytes[offset] === 0xff) {
        offset += 1;
      }
      if (offset >= bytes.length) {
        return null;
      }
      const marker = bytes[offset];
      offset += 1;
      if (marker === 0xd9 || marker === 0xda) {
        return null;
      }
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
        continue;
      }
      if (offset + 2 > bytes.length) {
        return null;
      }
      const segmentLength = bytes.readUInt16BE(offset);
      if (segmentLength < 2 || offset + segmentLength > bytes.length) {
        return null;
      }
      if (
        marker >= 0xc0 &&
        marker <= 0xcf &&
        marker !== 0xc4 &&
        marker !== 0xc8 &&
        marker !== 0xcc
      ) {
        if (segmentLength < 7) {
          return null;
        }
        const height = bytes.readUInt16BE(offset + 3);
        const width = bytes.readUInt16BE(offset + 5);
        return width > 0 && height > 0 ? { width, height } : null;
      }
      offset += segmentLength;
    }
    return null;
  }
  return null;
}

const MAX_REFERENCE_CARD_BYTES = 2 * 1024 * 1024;

export function loadReferenceCardPart(card: ReferenceCardImageInput): ImagePart | null {
  try {
    let bytes: Buffer | null = null;
    if (typeof card.thumbnailBase64 === 'string' && card.thumbnailBase64.trim()) {
      const cleaned = card.thumbnailBase64.trim().replace(/^data:image\/[a-zA-Z0-9+.-]+;base64,/, '');
      bytes = Buffer.from(cleaned, 'base64');
    } else {
      const pathCandidate = (card.thumbnailPath || card.imagePath || '').trim();
      if (!pathCandidate) {
        return null;
      }
      const st = statSync(pathCandidate);
      if (!st.isFile() || st.size <= 0 || st.size > MAX_REFERENCE_CARD_BYTES) {
        return null;
      }
      bytes = readFileSync(pathCandidate);
    }
    if (!bytes || bytes.length === 0 || bytes.length > MAX_REFERENCE_CARD_BYTES) {
      return null;
    }
    const mediaType = imageType(bytes);
    const label = (card.entityName || card.label || card.id || 'ref').replace(/[^\p{L}\p{N}_-]+/gu, '_');
    return {
      type: 'image',
      mediaType,
      data: bytes.toString('base64'),
      name: `参考小图-${label}.${EXT_BY_TYPE[mediaType]}`,
    };
  } catch {
    return null;
  }
}

export function isLikelyThumbnailImage(
  bytesLength: number,
  dimensions: ImageDimensions | null,
): boolean {
  if (dimensions === null) {
    return false;
  }
  const shortEdge = Math.min(dimensions.width, dimensions.height);
  const longEdge = Math.max(dimensions.width, dimensions.height);
  const pixels = dimensions.width * dimensions.height;
  return (
    (shortEdge <= THUMB_SHORT_EDGE_MAX &&
      longEdge <= THUMB_LONG_EDGE_MAX &&
      bytesLength < THUMB_COMPACT_MAX_BYTES) ||
    (shortEdge <= THUMB_TALL_SHORT_EDGE_MAX &&
      pixels <= THUMB_TALL_MAX_PIXELS &&
      bytesLength < THUMB_TALL_MAX_BYTES)
  );
}

export async function readBoundedResponseBytes(
  response: {
    headers?: { get?(name: string): string | null };
    body?: ReadableStream<Uint8Array> | null;
    arrayBuffer?: () => Promise<ArrayBuffer>;
  },
  maxBytes = MAX_IMAGE_BYTES,
): Promise<Buffer> {
  const contentLength = Number(response.headers?.get?.('content-length'));
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    await response.body?.cancel?.().catch(() => {});
    throw new Error('图片超过 8 MiB，未发送给模型');
  }
  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > maxBytes) {
          throw new Error('图片超过 8 MiB，未发送给模型');
        }
        chunks.push(value);
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
    return Buffer.concat(chunks);
  }
  if (typeof response.arrayBuffer === 'function') {
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length > maxBytes) {
      throw new Error('图片超过 8 MiB，未发送给模型');
    }
    return bytes;
  }
  throw new Error('读取微信图片失败');
}

export function writeCachedImageFile(
  dir: string,
  bytes: Buffer,
  mediaType: ImageMediaType,
): { path: string; hash: string } {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const hash = createHash('sha256').update(bytes).digest('hex');
  const filename = `${hash}.${EXT_BY_TYPE[mediaType]}`;
  const filePath = join(dir, filename);
  writeFileSync(filePath, bytes, { mode: 0o600 });
  const files = readdirSync(dir)
    .filter((f) => /^[a-f0-9]{64}\.(png|jpg|gif|webp)$/.test(f))
    .map((f) => {
      const full = join(dir, f);
      const st = statSync(full);
      return { path: full, size: st.size, mtimeMs: st.mtimeMs };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
  let total = 0;
  for (const f of files) {
    total += f.size;
    if (total > 128 * 1024 * 1024 && f.path !== filePath) {
      unlinkSync(f.path);
    }
  }
  return { path: filePath, hash };
}

export class ImageReader {
  listener: ImageListener;
  dir: string;
  fetcher: ImageFetcher;
  now: () => number;
  thumbGraceSeconds: number;
  storyboardRenderer?: GifStoryboardRenderer;

  constructor({
    listener,
    dir,
    fetcher = fetch,
    now = Date.now,
    thumbGraceSeconds = DEFAULT_THUMB_GRACE_SECONDS,
    storyboardRenderer,
  }: ImageReaderOptions) {
    this.listener = listener;
    this.dir = dir;
    this.fetcher = fetcher;
    this.now = now;
    this.thumbGraceSeconds = thumbGraceSeconds;
    this.storyboardRenderer = storyboardRenderer;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  private async fetchLocalMedia(
    event: ImageEvent,
    signal: AbortSignal,
    refreshKind: LocalRefreshKind,
    graceSeconds: number,
    fetchTimeoutMs: number,
  ): Promise<{ image: EnrichedImage; bytes: Buffer }> {
    const localType = event.local_type ?? 0;
    const baseType = ((Math.trunc(localType) % 4294967296) + 4294967296) % 4294967296;
    const sticker = baseType === 47;
    const rows = (await this.listener.get(
      `/ui/refresh?kind=${refreshKind}&ids=${event.id}`,
    )) as RefreshMediaRow[];
    const original = rows.find((r) => r.id === event.id);
    if (!original || PROVENANCE_KEYS.some((k) => original[k] !== event[k])) {
      throw new Error('图片消息来源已改变，未读取');
    }
    const media = sticker
      ? { kind: 'image', status: original.emoji_status, url: original.emoji_url, variant: undefined }
      : original.media;
    if (media?.kind !== 'image' || media.status !== 'available') {
      throw pendingImageError('wxarc 尚未提供可核对的图片，等待图片同步');
    }
    const mediaUrl = media.url ?? '';
    if (!(sticker ? /^\/emoji\/[a-f0-9]{32}$/ : /^\/preview\/[1-9]\d*$/).test(mediaUrl)) {
      throw new Error('wxarc 未提供可核对的图片地址');
    }
    const variant = sticker ? undefined : parseVariant(media.variant);
    const withinGrace =
      !sticker &&
      graceSeconds > 0 &&
      typeof event.ts === 'number' &&
      Number.isFinite(event.ts) &&
      event.ts > 0 &&
      this.now() / 1000 - event.ts < graceSeconds;
    if (!sticker && variant === 'thumb' && withinGrace) {
      throw pendingImageError('wxarc 当前仅有缩略图，等待大图同步');
    }
    const response = await this.fetcher(this.listener.base + mediaUrl, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(fetchTimeoutMs)]),
      redirect: 'error',
    });
    if (!response.ok) {
      await response.body?.cancel?.().catch(() => {});
      throw new Error('读取微信图片失败');
    }
    const bytes = await readBoundedResponseBytes(response, MAX);
    const mediaType = imageType(bytes);
    const dimensions = imageDimensions(bytes, mediaType);
    const likelyThumb = !sticker && !variant && isLikelyThumbnailImage(bytes.length, dimensions);
    const isThumb = !sticker && (variant === 'thumb' || likelyThumb);
    if (isThumb && withinGrace) {
      throw pendingImageError('wxarc 当前仅有低清缩略图，等待大图同步');
    }
    const { path: filePath, hash } = writeCachedImageFile(this.dir, bytes, mediaType);
    const image: EnrichedImage = {
      path: filePath,
      hash,
      mediaType,
      bytes: bytes.length,
      source: mediaUrl,
      status: 'read',
      ...(sticker ? { sticker: true, preview: original.emoji_preview || 'unknown' } : {}),
      ...(variant ? { variant } : {}),
      ...(dimensions ? { width: dimensions.width, height: dimensions.height } : {}),
      ...(isThumb ? { thumbnailOnly: true } : {}),
    };
    return { image, bytes };
  }

  async enrich<T extends ImageEvent>(
    event: T,
    _rule: unknown,
    signal: AbortSignal,
  ): Promise<T & { image?: EnrichedImage }> {
    const localType = event.local_type ?? 0;
    const baseType = ((Math.trunc(localType) % 4294967296) + 4294967296) % 4294967296;
    if (event.kind !== 'text' || ![3, 47].includes(baseType)) {
      return event;
    }
    const { image, bytes } = await this.fetchLocalMedia(
      event,
      signal,
      'text',
      this.thumbGraceSeconds,
      30_000,
    );
    if (image.mediaType === 'image/gif') {
      const sb = await tryRenderGifStoryboard(bytes, {
        renderer: this.storyboardRenderer,
        signal,
      });
      if (sb) {
        const cached = writeCachedImageFile(this.dir, sb.bytes, sb.mediaType);
        image.storyboard = {
          path: cached.path,
          hash: cached.hash,
          mediaType: sb.mediaType,
          bytes: sb.bytes.length,
          width: sb.width,
          height: sb.height,
          frameCount: sb.frameCount,
          sampledFrames: sb.sampledFrames,
          durationMs: sb.durationMs,
          gridCols: sb.gridCols,
          gridRows: sb.gridRows,
        };
      }
    }
    return { ...event, image };
  }

  async readOnDemand(
    event: ImageEvent,
    signal: AbortSignal,
    options: ImageReadOptions = {},
  ): Promise<ImageReadResult> {
    const localType = event.local_type ?? 0;
    const baseType = ((Math.trunc(localType) % 4294967296) + 4294967296) % 4294967296;
    if ((event.kind !== 'text' && event.kind !== 'message') || ![3, 47].includes(baseType)) {
      return { status: 'unavailable', error: '该消息不是图片或表情消息' };
    }
    const refreshKind: LocalRefreshKind =
      options.refreshKind ?? (event.kind === 'message' ? 'message' : 'text');
    const graceSeconds = options.thumbGraceSeconds ?? 0;
    const fetchTimeoutMs = Math.max(1000, Number(options.fetchTimeoutMs) || 10_000);
    try {
      const { image, bytes } = await this.fetchLocalMedia(
        event,
        signal,
        refreshKind,
        graceSeconds,
        fetchTimeoutMs,
      );
      return {
        status: 'ok',
        image,
        bytes,
        thumbnailOnly: Boolean(image.thumbnailOnly),
        ...(image.variant ? { variant: image.variant } : {}),
        ...(image.width !== undefined ? { width: image.width } : {}),
        ...(image.height !== undefined ? { height: image.height } : {}),
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if ((err as PendingImageError | null)?.code === 'WXARC_IMAGE_PENDING') {
        return {
          status: 'unavailable',
          error: message,
        };
      }
      return {
        status: 'error',
        error: message,
      };
    }
  }

  part(event: { id: number | string; image?: EnrichedImage }): ImagePart {
    const v = event.image;
    const resolvedDir = realpathSync(this.dir);
    if (!v || v.status !== 'read' || dirname(realpathSync(v.path)) !== resolvedDir) {
      throw new Error('图片附件路径无法核实');
    }
    if (statSync(v.path).size > MAX) {
      throw new Error('图片附件超过大小限制');
    }
    const bytes = readFileSync(v.path);
    if (
      bytes.length !== v.bytes ||
      createHash('sha256').update(bytes).digest('hex') !== v.hash ||
      imageType(bytes) !== v.mediaType
    ) {
      throw new Error('图片附件校验失败');
    }
    const sb = v.storyboard;
    if (sb) {
      try {
        if (dirname(realpathSync(sb.path)) === resolvedDir && statSync(sb.path).size <= MAX) {
          const sbBytes = readFileSync(sb.path);
          if (
            sbBytes.length === sb.bytes &&
            createHash('sha256').update(sbBytes).digest('hex') === sb.hash &&
            imageType(sbBytes) === sb.mediaType
          ) {
            return {
              type: 'image',
              mediaType: sb.mediaType,
              data: sbBytes.toString('base64'),
              name: `微信动图关键帧-${event.id}.${EXT_BY_TYPE[sb.mediaType]}`,
            };
          }
        }
      } catch {
        void 0;
      }
    }
    return {
      type: 'image',
      mediaType: v.mediaType,
      data: bytes.toString('base64'),
      name: `微信图片-${event.id}.${v.path.split('.').at(-1)}`,
    };
  }

  referencePart(card: ReferenceCardImageInput): ImagePart | null {
    return loadReferenceCardPart(card);
  }
}

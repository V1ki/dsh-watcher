import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  accessSync,
  constants,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const STICKER_MAX_BYTES = 1_048_576;
export const STICKER_MAX_DIM = 1024;
const DEFAULT_DIM_STEPS = [1024, 768, 512, 384, 256] as const;

export interface GifHeaderInfo {
  valid: boolean;
  version?: 'GIF89a' | 'GIF87a';
  width: number;
  height: number;
  bytes: number;
  frameCount: number;
  animated: boolean;
}

export interface NormalizeStickerGifInput {
  bytes: Buffer;
  mime?: string;
}

export type GifEncoderFn = (bytes: Buffer, maxDim: number, signal?: AbortSignal) => Promise<Buffer>;

export interface NormalizeStickerGifOptions {
  maxBytes?: number;
  maxDim?: number;
  encoder?: GifEncoderFn;
  signal?: AbortSignal;
}

export interface NormalizeStickerGifResult {
  bytes: Buffer;
  width: number;
  height: number;
  animated: boolean;
  frameCount: number;
  version: 'GIF89a' | 'GIF87a';
  reencoded: boolean;
}

export interface StageStickerOptions {
  containerTmpDir?: string;
  downloadsDir?: string;
}

export interface StagedSticker {
  stagedPath: string;
  cleanup: () => void;
}

function skipSubBlocks(bytes: Buffer, start: number): number {
  let offset = start;
  while (offset < bytes.length) {
    const size = bytes[offset++];
    if (size === 0) return offset;
    offset += size;
  }
  return bytes.length;
}

export function inspectGifHeader(bytes: Buffer): GifHeaderInfo {
  const invalid: GifHeaderInfo = {
    valid: false, width: 0, height: 0, bytes: bytes.length, frameCount: 0, animated: false,
  };
  if (bytes.length < 14) return invalid;
  const magic = bytes.subarray(0, 6).toString('ascii');
  if (magic !== 'GIF89a' && magic !== 'GIF87a') return invalid;
  const width = bytes.readUInt16LE(6);
  const height = bytes.readUInt16LE(8);
  if (width <= 0 || height <= 0) return invalid;
  const packed = bytes[10];
  let offset = 13 + ((packed & 0x80) !== 0 ? (1 << ((packed & 0x07) + 1)) * 3 : 0);
  if (offset > bytes.length) return invalid;
  let frameCount = 0;
  let gceCount = 0;
  while (offset < bytes.length) {
    const marker = bytes[offset];
    if (marker === 0x3b) break;
    if (marker === 0x2c) {
      if (offset + 10 > bytes.length) break;
      frameCount += 1;
      const lp = bytes[offset + 9];
      offset += 10 + ((lp & 0x80) !== 0 ? (1 << ((lp & 0x07) + 1)) * 3 : 0);
      if (offset >= bytes.length) break;
      offset = skipSubBlocks(bytes, offset + 1);
      continue;
    }
    if (marker === 0x21) {
      if (offset + 2 > bytes.length) break;
      if (bytes[offset + 1] === 0xf9) gceCount += 1;
      offset = skipSubBlocks(bytes, offset + 2);
      continue;
    }
    break;
  }
  if (frameCount < 1) return invalid;
  return {
    valid: true,
    version: magic,
    width,
    height,
    bytes: bytes.length,
    frameCount,
    animated: frameCount > 1 || gceCount > 1,
  };
}

function upgradeGif89aHeader(bytes: Buffer): Buffer {
  if (bytes.length >= 6 && bytes.subarray(0, 6).toString('ascii') === 'GIF87a') {
    const out = Buffer.from(bytes);
    out.write('GIF89a', 0, 6, 'ascii');
    return out;
  }
  return bytes;
}

export async function encodeGifWithJxa(
  bytes: Buffer,
  maxDim: number,
  signal?: AbortSignal,
): Promise<Buffer> {
  const workDir = mkdtempSync(join(tmpdir(), 'dsh-gif-'));
  const inputPath = join(workDir, 'input.img');
  const outputPath = join(workDir, 'output.gif');
  try {
    writeFileSync(inputPath, bytes);
    await new Promise<void>((resolve, reject) => {
      const child = execFile(
        '/usr/bin/osascript',
        ['-l', 'JavaScript', fileURLToPath(new URL('./gif-encode.jxa', import.meta.url))],
        { signal, timeout: 15_000, maxBuffer: 4 * 1024 * 1024 },
        (error, stdout) => {
          if (error) return reject(new Error(`GIF 编码失败：${error.message}`));
          try {
            const parsed = JSON.parse(stdout) as { ok?: boolean };
            if (!parsed.ok) return reject(new Error('GIF 编码未完成'));
            resolve();
          } catch {
            reject(new Error('GIF 编码返回结果无效'));
          }
        },
      );
      child.stdin?.on('error', () => {});
      child.stdin?.end(JSON.stringify({ inputPath, outputPath, maxDim }));
    });
    return upgradeGif89aHeader(readFileSync(outputPath));
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

function buildDimLadder(maxDim: number): number[] {
  const ladder: number[] = [];
  const push = (dim: number): void => {
    const clean = Math.max(64, Math.floor(dim));
    if (clean <= maxDim && !ladder.includes(clean)) ladder.push(clean);
  };
  push(maxDim);
  for (const step of DEFAULT_DIM_STEPS) if (step < maxDim) push(step);
  if (maxDim < 256) {
    push(Math.floor(maxDim * 0.75));
    push(Math.floor(maxDim * 0.5));
  }
  return ladder;
}

export async function normalizeStickerGif(
  input: NormalizeStickerGifInput,
  opts?: NormalizeStickerGifOptions,
): Promise<NormalizeStickerGifResult> {
  const maxBytes = opts?.maxBytes ?? STICKER_MAX_BYTES;
  const maxDim = opts?.maxDim ?? STICKER_MAX_DIM;
  if (!Buffer.isBuffer(input.bytes) || input.bytes.length === 0) throw new Error('表情图片数据为空');
  const existing = inspectGifHeader(input.bytes);
  if (existing.valid && existing.version && existing.width <= maxDim && existing.height <= maxDim && input.bytes.length <= maxBytes) {
    return {
      bytes: input.bytes, width: existing.width, height: existing.height,
      animated: existing.animated, frameCount: existing.frameCount, version: existing.version, reencoded: false,
    };
  }
  const encoder = opts?.encoder ?? encodeGifWithJxa;
  let lastReason = '无法转为合规 GIF';
  for (const dim of buildDimLadder(maxDim)) {
    const encoded = upgradeGif89aHeader(await encoder(input.bytes, dim, opts?.signal));
    const info = inspectGifHeader(encoded);
    if (!info.valid || !info.version) {
      lastReason = '编码产物不是有效 GIF';
      continue;
    }
    if (info.width > maxDim || info.height > maxDim) {
      lastReason = `编码后尺寸仍超出 ${maxDim}px`;
      continue;
    }
    if (encoded.length <= maxBytes) {
      return {
        bytes: encoded, width: info.width, height: info.height,
        animated: info.animated, frameCount: info.frameCount, version: info.version, reencoded: true,
      };
    }
    lastReason = `编码后体积 ${encoded.length} 字节超过上限 ${maxBytes}`;
  }
  throw new Error(`表情 GIF 规范化失败：${lastReason}`);
}

function isWritableDir(dirPath: string): boolean {
  try {
    if (!statSync(dirPath).isDirectory()) return false;
    accessSync(dirPath, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

export function stageStickerForWechat(gifPath: string, opts?: StageStickerOptions): StagedSticker {
  const containerTmpDir =
    opts?.containerTmpDir ?? join(homedir(), 'Library', 'Containers', 'com.tencent.xinWeChat', 'Data', 'tmp');
  const downloadsDir = opts?.downloadsDir ?? join(homedir(), 'Downloads');
  const id = randomUUID();
  const stagedPath = isWritableDir(containerTmpDir)
    ? join(containerTmpDir, `dsh-sticker-${id}.gif`)
    : (mkdirSync(downloadsDir, { recursive: true }), join(downloadsDir, `.dsh-sticker-${id}.gif`));
  copyFileSync(gifPath, stagedPath);
  let cleaned = false;
  return {
    stagedPath,
    cleanup: () => {
      if (cleaned) return;
      cleaned = true;
      try {
        rmSync(stagedPath, { force: true });
      } catch {}
    },
  };
}

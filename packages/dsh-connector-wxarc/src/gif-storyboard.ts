import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const STORYBOARD_DEFAULT_CELL_SIZE = 224;
export const STORYBOARD_DEFAULT_PADDING = 8;
export const STORYBOARD_DEFAULT_GAP = 8;
export const STORYBOARD_MAX_BYTES = 512 * 1024;
const DEFAULT_FRAME_DELAY_MS = 100;

export interface GifTimelineInfo {
  valid: boolean;
  width: number;
  height: number;
  frameCount: number;
  durationMs: number;
  frameDelaysMs: number[];
}

export interface StoryboardPlan {
  indices: number[];
  gridCols: number;
  gridRows: number;
}

export interface GifStoryboardMetadata {
  width: number;
  height: number;
  frameCount: number;
  sampledFrames: number;
  durationMs: number;
  gridCols: number;
  gridRows: number;
}

export interface GifStoryboardResult extends GifStoryboardMetadata {
  bytes: Buffer;
  mediaType: 'image/png' | 'image/jpeg';
}

export interface GifStoryboardRenderRequest {
  bytes: Buffer;
  indices: number[];
  gridCols: number;
  gridRows: number;
  cellSize: number;
  padding: number;
  gap: number;
  maxBytes: number;
}

export interface GifStoryboardRenderResponse {
  bytes: Buffer;
  mediaType: 'image/png' | 'image/jpeg';
  width: number;
  height: number;
  frameCount: number;
  sampledFrames: number;
}

export type GifStoryboardRenderer = (
  request: GifStoryboardRenderRequest,
  signal?: AbortSignal,
) => Promise<GifStoryboardRenderResponse>;

export interface RenderGifStoryboardOptions {
  cellSize?: number;
  padding?: number;
  gap?: number;
  maxBytes?: number;
  renderer?: GifStoryboardRenderer;
  signal?: AbortSignal;
}

export function skipSubBlocks(bytes: Buffer, start: number): number {
  let offset = start;
  while (offset < bytes.length) {
    const size = bytes[offset++];
    if (size === 0) return offset;
    offset += size;
  }
  return bytes.length;
}

export function inspectGifTimeline(bytes: Buffer): GifTimelineInfo {
  const invalid: GifTimelineInfo = {
    valid: false,
    width: 0,
    height: 0,
    frameCount: 0,
    durationMs: 0,
    frameDelaysMs: [],
  };
  if (!Buffer.isBuffer(bytes) || bytes.length < 14) return invalid;
  const magic = bytes.subarray(0, 6).toString('ascii');
  if (magic !== 'GIF89a' && magic !== 'GIF87a') return invalid;
  const width = bytes.readUInt16LE(6);
  const height = bytes.readUInt16LE(8);
  if (width <= 0 || height <= 0) return invalid;
  const packed = bytes[10];
  let offset = 13 + ((packed & 0x80) !== 0 ? (1 << ((packed & 0x07) + 1)) * 3 : 0);
  if (offset > bytes.length) return invalid;
  const frameDelaysMs: number[] = [];
  let pendingDelayMs = DEFAULT_FRAME_DELAY_MS;
  while (offset < bytes.length) {
    const marker = bytes[offset];
    if (marker === 0x3b) break;
    if (marker === 0x2c) {
      if (offset + 10 > bytes.length) break;
      frameDelaysMs.push(pendingDelayMs);
      pendingDelayMs = DEFAULT_FRAME_DELAY_MS;
      const lp = bytes[offset + 9];
      offset += 10 + ((lp & 0x80) !== 0 ? (1 << ((lp & 0x07) + 1)) * 3 : 0);
      if (offset >= bytes.length) break;
      offset = skipSubBlocks(bytes, offset + 1);
      continue;
    }
    if (marker === 0x21) {
      if (offset + 2 > bytes.length) break;
      if (bytes[offset + 1] === 0xf9 && offset + 7 <= bytes.length && bytes[offset + 2] >= 4) {
        const delayCs = bytes.readUInt16LE(offset + 4);
        pendingDelayMs = delayCs >= 2 ? delayCs * 10 : DEFAULT_FRAME_DELAY_MS;
      }
      offset = skipSubBlocks(bytes, offset + 2);
      continue;
    }
    break;
  }
  if (frameDelaysMs.length < 1) return invalid;
  const durationMs = frameDelaysMs.reduce((sum, d) => sum + d, 0);
  return {
    valid: true,
    width,
    height,
    frameCount: frameDelaysMs.length,
    durationMs,
    frameDelaysMs,
  };
}

export function planGifStoryboard(
  frameCount: number,
  frameDelaysMs?: readonly number[],
): StoryboardPlan | null {
  if (!Number.isInteger(frameCount) || frameCount <= 1) {
    return null;
  }
  if (frameCount === 2) {
    return { indices: [0, 1], gridCols: 2, gridRows: 1 };
  }
  if (frameCount === 3) {
    return { indices: [0, 1, 2], gridCols: 2, gridRows: 2 };
  }
  if (frameCount === 4) {
    return { indices: [0, 1, 2, 3], gridCols: 2, gridRows: 2 };
  }
  if (frameCount === 5) {
    return { indices: [0, 1, 2, 3, 4], gridCols: 3, gridRows: 2 };
  }
  const targetCount = 6;
  const indices: number[] = [0];
  const hasTimeline =
    Array.isArray(frameDelaysMs) &&
    frameDelaysMs.length === frameCount &&
    frameDelaysMs.every((d) => typeof d === 'number' && Number.isFinite(d) && d > 0);
  if (hasTimeline) {
    const cumulative: number[] = [];
    let acc = 0;
    for (let i = 0; i < frameCount; i++) {
      acc += frameDelaysMs[i];
      cumulative.push(acc);
    }
    const total = acc;
    for (let k = 1; k < targetCount - 1; k++) {
      const targetTime = (k / (targetCount - 1)) * total;
      let chosen = Math.round((k * (frameCount - 1)) / (targetCount - 1));
      for (let i = 0; i < frameCount; i++) {
        if (cumulative[i] >= targetTime) {
          chosen = i;
          break;
        }
      }
      const minAllowed = indices[k - 1] + 1;
      const maxAllowed = frameCount - 1 - (targetCount - 1 - k);
      indices.push(Math.max(minAllowed, Math.min(maxAllowed, chosen)));
    }
  } else {
    for (let k = 1; k < targetCount - 1; k++) {
      const chosen = Math.round((k * (frameCount - 1)) / (targetCount - 1));
      const minAllowed = indices[k - 1] + 1;
      const maxAllowed = frameCount - 1 - (targetCount - 1 - k);
      indices.push(Math.max(minAllowed, Math.min(maxAllowed, chosen)));
    }
  }
  indices.push(frameCount - 1);
  return { indices, gridCols: 3, gridRows: 2 };
}

function isValidStoryboardImage(bytes: Buffer, mediaType: 'image/png' | 'image/jpeg'): boolean {
  if (!Buffer.isBuffer(bytes) || bytes.length < 16) return false;
  if (mediaType === 'image/png') {
    return bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  }
  return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
}

export async function renderGifStoryboardWithJxa(
  request: GifStoryboardRenderRequest,
  signal?: AbortSignal,
): Promise<GifStoryboardRenderResponse> {
  const workDir = mkdtempSync(join(tmpdir(), 'dsh-gif-board-'));
  const inputPath = join(workDir, 'input.gif');
  const outputPath = join(workDir, 'storyboard.img');
  try {
    writeFileSync(inputPath, request.bytes);
    const meta = await new Promise<{
      ok?: boolean;
      width: number;
      height: number;
      frameCount: number;
      sampledFrames: number;
      mediaType: 'image/png' | 'image/jpeg';
    }>((resolve, reject) => {
      const child = execFile(
        '/usr/bin/osascript',
        ['-l', 'JavaScript', fileURLToPath(new URL('./gif-storyboard.jxa', import.meta.url))],
        { signal, timeout: 15_000, maxBuffer: 2 * 1024 * 1024 },
        (error, stdout) => {
          if (error) return reject(new Error(`动图关键帧拼图渲染失败：${error.message}`));
          try {
            const parsed = JSON.parse(stdout) as {
              ok?: boolean;
              width?: number;
              height?: number;
              frameCount?: number;
              sampledFrames?: number;
              mediaType?: string;
            };
            if (
              !parsed.ok ||
              typeof parsed.width !== 'number' ||
              typeof parsed.height !== 'number' ||
              typeof parsed.frameCount !== 'number' ||
              typeof parsed.sampledFrames !== 'number' ||
              (parsed.mediaType !== 'image/png' && parsed.mediaType !== 'image/jpeg')
            ) {
              return reject(new Error('动图关键帧拼图返回结果无效'));
            }
            resolve({
              ok: true,
              width: parsed.width,
              height: parsed.height,
              frameCount: parsed.frameCount,
              sampledFrames: parsed.sampledFrames,
              mediaType: parsed.mediaType,
            });
          } catch {
            reject(new Error('动图关键帧拼图输出解析失败'));
          }
        },
      );
      child.stdin?.on('error', () => {});
      child.stdin?.end(
        JSON.stringify({
          inputPath,
          outputPath,
          indices: request.indices,
          gridCols: request.gridCols,
          gridRows: request.gridRows,
          cellSize: request.cellSize,
          padding: request.padding,
          gap: request.gap,
          maxBytes: request.maxBytes,
        }),
      );
    });
    const outBytes = readFileSync(outputPath);
    if (!isValidStoryboardImage(outBytes, meta.mediaType)) {
      throw new Error('动图关键帧拼图产物无效');
    }
    return {
      bytes: outBytes,
      mediaType: meta.mediaType,
      width: meta.width,
      height: meta.height,
      frameCount: meta.frameCount,
      sampledFrames: meta.sampledFrames,
    };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

export async function convertStaticGifToPngWithJxa(
  bytes: Buffer,
  opts?: { maxDim?: number; maxBytes?: number; signal?: AbortSignal },
): Promise<{ bytes: Buffer; mediaType: 'image/png' | 'image/jpeg'; width: number; height: number }> {
  const workDir = mkdtempSync(join(tmpdir(), 'dsh-gif-static-'));
  const inputPath = join(workDir, 'input.gif');
  const outputPath = join(workDir, 'static.img');
  try {
    writeFileSync(inputPath, bytes);
    const meta = await new Promise<{
      width: number;
      height: number;
      mediaType: 'image/png' | 'image/jpeg';
    }>((resolve, reject) => {
      const child = execFile(
        '/usr/bin/osascript',
        ['-l', 'JavaScript', fileURLToPath(new URL('./gif-storyboard.jxa', import.meta.url))],
        { signal: opts?.signal, timeout: 15_000, maxBuffer: 2 * 1024 * 1024 },
        (error, stdout) => {
          if (error) return reject(new Error(`静态表情转 PNG 失败：${error.message}`));
          try {
            const parsed = JSON.parse(stdout) as {
              ok?: boolean;
              width?: number;
              height?: number;
              mediaType?: string;
            };
            if (
              !parsed.ok ||
              typeof parsed.width !== 'number' ||
              typeof parsed.height !== 'number' ||
              (parsed.mediaType !== 'image/png' && parsed.mediaType !== 'image/jpeg')
            ) {
              return reject(new Error('静态表情转 PNG 返回结果无效'));
            }
            resolve({
              width: parsed.width,
              height: parsed.height,
              mediaType: parsed.mediaType,
            });
          } catch {
            reject(new Error('静态表情转 PNG 输出解析失败'));
          }
        },
      );
      child.stdin?.on('error', () => {});
      child.stdin?.end(
        JSON.stringify({
          mode: 'single-png',
          inputPath,
          outputPath,
          maxDim: opts?.maxDim ?? 512,
          maxBytes: opts?.maxBytes ?? STORYBOARD_MAX_BYTES,
        }),
      );
    });
    const outBytes = readFileSync(outputPath);
    if (!isValidStoryboardImage(outBytes, meta.mediaType)) {
      throw new Error('静态表情转 PNG 产物无效');
    }
    return {
      bytes: outBytes,
      mediaType: meta.mediaType,
      width: meta.width,
      height: meta.height,
    };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

export async function renderGifStoryboard(
  bytes: Buffer,
  opts?: RenderGifStoryboardOptions,
): Promise<GifStoryboardResult | null> {
  const timeline = inspectGifTimeline(bytes);
  if (!timeline.valid || timeline.frameCount <= 1) {
    return null;
  }
  const plan = planGifStoryboard(timeline.frameCount, timeline.frameDelaysMs);
  if (!plan) {
    return null;
  }
  const renderer = opts?.renderer ?? renderGifStoryboardWithJxa;
  const rendered = await renderer(
    {
      bytes,
      indices: plan.indices,
      gridCols: plan.gridCols,
      gridRows: plan.gridRows,
      cellSize: opts?.cellSize ?? STORYBOARD_DEFAULT_CELL_SIZE,
      padding: opts?.padding ?? STORYBOARD_DEFAULT_PADDING,
      gap: opts?.gap ?? STORYBOARD_DEFAULT_GAP,
      maxBytes: opts?.maxBytes ?? STORYBOARD_MAX_BYTES,
    },
    opts?.signal,
  );
  if (!isValidStoryboardImage(rendered.bytes, rendered.mediaType)) {
    throw new Error('动图关键帧拼图产物无效');
  }
  return {
    bytes: rendered.bytes,
    mediaType: rendered.mediaType,
    width: rendered.width,
    height: rendered.height,
    frameCount: rendered.frameCount,
    sampledFrames: rendered.sampledFrames,
    durationMs: timeline.durationMs,
    gridCols: plan.gridCols,
    gridRows: plan.gridRows,
  };
}

export async function tryRenderGifStoryboard(
  bytes: Buffer,
  opts?: RenderGifStoryboardOptions,
): Promise<GifStoryboardResult | null> {
  try {
    return await renderGifStoryboard(bytes, opts);
  } catch {
    return null;
  }
}

export function formatGifStoryboardPromptNote(
  storyboard: GifStoryboardMetadata,
  isSticker: boolean,
): string {
  const seconds = Math.max(0.1, storyboard.durationMs / 1000).toFixed(1);
  const subject = isSticker ? '微信动图表情包' : '微信动图';
  return `这是一条${subject}（共 ${storyboard.frameCount} 帧，约 ${seconds} 秒）。附件为按时间从左到右、从上到下编号 1–${storyboard.sampledFrames} 的关键帧拼图，请结合连续画面与文字变化理解完整动作和笑点；不要把拼图误认为多张静态图。`;
}

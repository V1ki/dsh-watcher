import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inflateSync } from 'node:zlib';
import { flatten, one, hasTrigger } from './cua.js';
import type {
  CuaAppState,
  CuaEvent,
  CuaNode,
  CuaOcrMatch,
  CuaRule,
  PreparedCommit,
  PreparedCommitOptions,
} from './cua.js';
import type { Rect } from './session-position.js';
import { validateAccount } from './source.js';

const APP = 'com.tencent.xinWeChat';
const STD_BAR_WIDTH = 466;
const STD_SPAN_Y = 390;
const MIN_PANEL_WIDTH = 300;
const MIN_PANEL_HEIGHT = 260;
const MIN_BAR_WIDTH = 200;
const MIN_SPAN_Y = 140;
const MIN_NON_BLANK_BYTES = 4;
const MIN_DISTINCT_BYTES = 4;
const PIXEL_DIFF_THRESHOLD = 18;
const PIXEL_DIFF_RATIO = 0.02;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JXA_NON_BLANK_SCRIPT = [
  "ObjC.import('AppKit');ObjC.import('Foundation');",
  'function run(){',
  'const raw=$.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;',
  'const b64=ObjC.unwrap($.NSString.alloc.initWithDataEncoding(raw,$.NSUTF8StringEncoding)).trim();',
  'const data=$.NSData.alloc.initWithBase64EncodedStringOptions($(b64),0);',
  'const rep=$.NSBitmapImageRep.imageRepWithData(data);',
  'if(!rep)return "false";',
  'const w=Number(rep.pixelsWide),h=Number(rep.pixelsHigh);',
  'if(!(w>0&&h>0))return "false";',
  'const c0=rep.colorAtXY(0,0).colorUsingColorSpace($.NSColorSpace.sRGBColorSpace);',
  'if(!c0)return "false";',
  'const br=c0.redComponent*255,bg=c0.greenComponent*255,bb=c0.blueComponent*255,ba=c0.alphaComponent*255;',
  'const cols=Math.min(w,12),rows=Math.min(h,12);let total=0,diff=0;',
  'for(let iy=0;iy<rows;iy++){const y=Math.min(h-1,Math.floor((iy*h)/rows));',
  'for(let ix=0;ix<cols;ix++){const x=Math.min(w-1,Math.floor((ix*w)/cols));',
  'const c=rep.colorAtXY(x,y).colorUsingColorSpace($.NSColorSpace.sRGBColorSpace);if(!c)continue;total++;',
  'const d=Math.abs(c.redComponent*255-br)+Math.abs(c.greenComponent*255-bg)+Math.abs(c.blueComponent*255-bb)+Math.abs(c.alphaComponent*255-ba);',
  'if(d>=18)diff++;}}',
  'return total>0&&diff/total>=0.02?"true":"false";}',
].join('');

interface StickerShot {
  url: string;
}

function isPngBytes(bytes: Buffer): boolean {
  return bytes.length >= 24 && bytes.subarray(0, 8).equals(PNG_MAGIC);
}

function isJpegOrGifBytes(bytes: Buffer): boolean {
  if (bytes.length < 6) return false;
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return true;
  const ascii = bytes.subarray(0, 4).toString('ascii');
  return ascii === 'GIF8';
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

function checkPngNonBlank(bytes: Buffer): boolean | null {
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = -1;
  let interlace = 0;
  let plte: Buffer | null = null;
  const idats: Buffer[] = [];
  while (offset + 12 <= bytes.length) {
    const len = bytes.readUInt32BE(offset);
    const type = bytes.subarray(offset + 4, offset + 8).toString('ascii');
    const dataStart = offset + 8;
    const dataEnd = dataStart + len;
    if (dataEnd + 4 > bytes.length) break;
    const chunk = bytes.subarray(dataStart, dataEnd);
    if (type === 'IHDR' && len >= 13) {
      width = chunk.readUInt32BE(0);
      height = chunk.readUInt32BE(4);
      bitDepth = chunk[8];
      colorType = chunk[9];
      interlace = chunk[12];
    } else if (type === 'PLTE') {
      plte = chunk;
    } else if (type === 'IDAT') {
      idats.push(chunk);
    } else if (type === 'IEND') {
      break;
    }
    offset = dataEnd + 4;
  }
  const bppByType: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
  const bpp = bppByType[colorType];
  if (!bpp || width < 1 || height < 1 || bitDepth !== 8 || interlace !== 0 || idats.length === 0) {
    return null;
  }
  if (colorType === 3 && !plte) return null;
  let raw: Buffer;
  try {
    raw = inflateSync(Buffer.concat(idats));
  } catch {
    return null;
  }
  const stride = width * bpp;
  if (raw.length < height * (stride + 1)) return null;
  const pixels = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const srcOff = y * (stride + 1) + 1;
    const dstOff = y * stride;
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? pixels[dstOff + i - bpp] : 0;
      const b = y > 0 ? pixels[dstOff - stride + i] : 0;
      const c = y > 0 && i >= bpp ? pixels[dstOff - stride + i - bpp] : 0;
      const v = raw[srcOff + i];
      let val: number;
      if (filter === 0) val = v;
      else if (filter === 1) val = (v + a) & 0xff;
      else if (filter === 2) val = (v + b) & 0xff;
      else if (filter === 3) val = (v + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) val = (v + paeth(a, b, c)) & 0xff;
      else return null;
      pixels[dstOff + i] = val;
    }
  }
  const rgbaAt = (x: number, y: number): [number, number, number, number] => {
    const off = (y * width + x) * bpp;
    if (colorType === 0) return [pixels[off], pixels[off], pixels[off], 255];
    if (colorType === 4) return [pixels[off], pixels[off], pixels[off], pixels[off + 1]];
    if (colorType === 2) return [pixels[off], pixels[off + 1], pixels[off + 2], 255];
    if (colorType === 6) return [pixels[off], pixels[off + 1], pixels[off + 2], pixels[off + 3]];
    const idx = pixels[off] * 3;
    return [plte![idx] ?? 0, plte![idx + 1] ?? 0, plte![idx + 2] ?? 0, 255];
  };
  const [br, bg, bb, ba] = rgbaAt(0, 0);
  const cols = Math.min(width, 12);
  const rows = Math.min(height, 12);
  let total = 0;
  let diff = 0;
  for (let iy = 0; iy < rows; iy++) {
    const y = Math.min(height - 1, Math.floor((iy * height) / rows));
    for (let ix = 0; ix < cols; ix++) {
      const x = Math.min(width - 1, Math.floor((ix * width) / cols));
      const [r, g, b, a] = rgbaAt(x, y);
      total += 1;
      if (
        Math.abs(r - br) + Math.abs(g - bg) + Math.abs(b - bb) + Math.abs(a - ba) >=
        PIXEL_DIFF_THRESHOLD
      ) {
        diff += 1;
      }
    }
  }
  return total > 0 && diff / total >= PIXEL_DIFF_RATIO;
}

function checkImageViaJxa(b64: string): boolean | null {
  if (process.platform !== 'darwin') return null;
  try {
    const out = execFileSync('/usr/bin/osascript', ['-l', 'JavaScript', '-e', JXA_NON_BLANK_SCRIPT], {
      input: b64,
      encoding: 'utf8',
      timeout: 5000,
      maxBuffer: 1024 * 1024,
    }).trim();
    if (out === 'true') return true;
    if (out === 'false') return false;
    return null;
  } catch {
    return null;
  }
}

export function isNonBlankShot(shot: StickerShot): boolean {
  const comma = shot.url.indexOf(',');
  if (comma < 0) return false;
  const raw = shot.url.slice(comma + 1).trim();
  if (!raw) return false;
  const bytes = Buffer.from(raw, 'base64');
  if (bytes.length < MIN_NON_BLANK_BYTES) return false;
  if (isPngBytes(bytes)) {
    const pngRes = checkPngNonBlank(bytes);
    if (pngRes !== null) return pngRes;
    const jxaRes = checkImageViaJxa(raw);
    return jxaRes === true;
  }
  if (isJpegOrGifBytes(bytes)) {
    const jxaRes = checkImageViaJxa(raw);
    if (jxaRes !== null) return jxaRes;
    return false;
  }
  const distinct = new Set<number>();
  const sampleStep = Math.max(1, Math.floor(bytes.length / 512));
  for (let i = 0; i < bytes.length; i += sampleStep) {
    distinct.add(bytes[i]);
    if (distinct.size >= MIN_DISTINCT_BYTES) return true;
  }
  return false;
}

export interface StickerBeforeClickResult {
  allow: boolean;
  reason?: string;
}

export interface StickerSentInfo {
  query: string;
  index: number;
  previewPath: string;
}

export interface StickersOptions {
  beforeClickSend?: (ctx: {
    job: StickerJob;
    query: string;
    index: number;
  }) => Promise<StickerBeforeClickResult>;
  onSent?: (info: StickerSentInfo) => void;
  previewDir?: string;
}

export interface StickerPrepareOptions {
  beforeClickSend?: (ctx: {
    job: StickerJob;
    query: string;
    index: number;
  }) => Promise<StickerBeforeClickResult>;
  onSent?: (info: StickerSentInfo) => void;
}

export interface StickerLayout {
  panel: Rect;
  search: CuaNode;
  bar: Rect;
  cells: Rect[];
  grid: Rect;
}

export interface StickerLease {
  ticket?: string;
  runId: string;
  jobId: number;
  query: string;
  target?: CuaRule;
  layout?: StickerLayout;
  windowId?: number;
  stable?: number[];
  candidates?: number[];
  createdAt?: number;
  expires: number;
}

export interface StickerSearchResult {
  ticket: string;
  query: string;
  selectable: number[];
  instructions: string;
  image: {
    type: 'image';
    mediaType: 'image/jpeg';
    data: string;
  };
}

export interface StickerReleaseScope {
  runId?: string;
  jobId?: number;
  ticket?: string;
}

export interface StickerJob {
  id: number;
  status?: string;
  event: CuaEvent & {
    session?: string;
    dshRunId?: string;
  };
  rule: CuaRule;
  decision?: {
    action?: string;
    text?: string;
    sticker?: {
      ticket: string;
      index: number;
    };
  };
}

export interface StickersCua {
  call(
    method: string,
    params: Record<string, unknown>,
    signal: AbortSignal,
    activate?: boolean,
  ): Promise<Record<string, unknown>>;
  state(
    signal: AbortSignal,
    extra?: Record<string, unknown>,
    activate?: boolean,
  ): Promise<CuaAppState>;
  openChat?(rule: CuaRule, signal: AbortSignal): Promise<CuaAppState>;
  chat(state: CuaAppState, title: string): { nodes?: CuaNode[]; input: CuaNode };
  clickFrame(frame: Rect | undefined, signal: AbortSignal): Promise<void>;
  visibleText?(
    state: CuaAppState,
    query: string,
    area: Rect | undefined,
    signal: AbortSignal,
  ): Promise<CuaOcrMatch[]>;
  pause(ms: number, signal: AbortSignal): Promise<void>;
}

export interface StickersAutomation {
  cua: StickersCua;
  active?: AbortController | null;
  withGuiLock?<T>(
    options: { event?: Record<string, unknown>; signal?: AbortSignal; waitTimeoutMs?: number },
    task: (abort: AbortController) => Promise<T>,
  ): Promise<T>;
  controller?: AbortController;
  wxarcHome?: string;
  tail(): number;
  job?(id: number): StickerJob;
  assertCurrent?(job: StickerJob, signal: AbortSignal): unknown;
  settings(): {
    policy: {
      ownId: string;
      provider?: string;
      model?: string;
    };
  };
  listener: {
    wechatRoot?: string;
  };
  store: {
    db: {
      prepare(sql: string): {
        all(param: number): unknown[];
      };
    };
  };
  resolveSource(
    home: string,
    event: Record<string, unknown>,
  ): {
    session?: string;
    senderId?: string;
    local_type?: number;
    account?: string;
  };
}

export interface StickersBridgeRun {
  id: string;
  job_id?: number;
  preview?: boolean | number;
  manual?: boolean | number;
  status?: string;
}

export interface StickersBridge {
  owner?(agent: unknown): { session_id: string } | null | undefined;
  active?(sessionId: string): StickersBridgeRun | null | undefined;
  run?(id: string): StickersBridgeRun | null | undefined;
  ctx?: {
    llm: {
      resolveModelInfo(
        provider: string | undefined,
        model: string | undefined,
        signal: AbortSignal,
      ): Promise<{ inputModalities?: string[] }>;
    };
  };
}

export function stickerLayout(state: CuaAppState, query?: string): StickerLayout {
  const panels = flatten(state.accessibility?.nodes).filter(
    (n) => n.role === 'AXWindow' && n.subrole === 'AXDialog',
  );
  const panel = one(
    panels,
    (n) => flatten([n]).some((x) => x.identifier === 'emoticon_panel_tool_bar'),
    '无法唯一核对微信表情面板',
  );
  const nodes = flatten([panel]);
  const search = one(
    nodes,
    (n) => n.role === 'AXTextArea' && n.title === '搜索',
    '无法核对表情搜索框',
  );
  const bar = one(
    nodes,
    (n) => n.identifier === 'emoticon_panel_tool_bar',
    '无法核对表情工具栏',
  );
  if (query !== undefined && search.value !== query) {
    throw Error('表情搜索词已改变');
  }
  const panelFrame = panel.frame;
  const searchFrame = search.frame;
  const barFrame = bar.frame;
  if (
    !panelFrame ||
    !searchFrame ||
    !barFrame ||
    panelFrame.width < MIN_PANEL_WIDTH ||
    panelFrame.height < MIN_PANEL_HEIGHT ||
    barFrame.width < MIN_BAR_WIDTH ||
    barFrame.width > panelFrame.width + 4 ||
    searchFrame.y < panelFrame.y - 4 ||
    searchFrame.y > panelFrame.y + panelFrame.height * 0.45 ||
    barFrame.y < panelFrame.y + panelFrame.height * 0.55 ||
    barFrame.y > panelFrame.y + panelFrame.height + 4
  ) {
    throw Error('微信表情面板布局已改变');
  }
  const spanY = barFrame.y - searchFrame.y;
  if (spanY < MIN_SPAN_Y) {
    throw Error('微信表情面板布局已改变');
  }
  const scaleX = barFrame.width / STD_BAR_WIDTH;
  const scaleY = spanY / STD_SPAN_Y;
  const padX = Math.round(20 * scaleX);
  const stepX = Math.round(88 * scaleX);
  const cellW = Math.round(72 * scaleX);
  const offsetY = Math.round(87 * scaleY);
  const stepY = Math.round(88 * scaleY);
  const cellH = Math.round(72 * scaleY);
  const gridTop = searchFrame.y + offsetY;
  const gridHeight = stepY + cellH;
  const gridWidth = stepX * 4 + cellW;
  if (
    cellW < 24 ||
    cellH < 24 ||
    gridTop >= barFrame.y ||
    gridTop + gridHeight > barFrame.y + 4 ||
    padX + gridWidth > barFrame.width + 4
  ) {
    throw Error('微信表情面板布局已改变');
  }
  const cells: Rect[] = Array.from({ length: 10 }, (_, i) => ({
    x: barFrame.x + padX + (i % 5) * stepX,
    y: gridTop + Math.floor(i / 5) * stepY,
    width: cellW,
    height: cellH,
  }));
  return {
    panel: panelFrame,
    search,
    bar: barFrame,
    cells,
    grid: { x: cells[0].x, y: cells[0].y, width: gridWidth, height: gridHeight },
  };
}

export class Stickers {
  auto: StickersAutomation;
  bridge: StickersBridge;
  cua: StickersCua;
  lease: StickerLease | null;
  private readonly options: StickersOptions;
  private readonly tickets: Map<string, StickerLease>;
  private panelOpen: boolean;
  private panelOwner: (StickerReleaseScope & { query?: string }) | null;

  constructor(auto: StickersAutomation, bridge: StickersBridge, options?: StickersOptions) {
    this.auto = auto;
    this.bridge = bridge;
    this.cua = auto.cua;
    this.lease = null;
    this.options = options ?? {};
    this.tickets = new Map();
    this.panelOpen = false;
    this.panelOwner = null;
  }

  hasActiveLease(): boolean {
    return this.panelOpen;
  }

  panelOwnerRunId(): string | undefined {
    if (!this.panelOpen) return undefined;
    return this.panelOwner?.runId ?? this.lease?.runId;
  }

  private normalizeScope(scope?: StickerReleaseScope): StickerReleaseScope | null {
    if (!scope) return null;
    const ticket = typeof scope.ticket === 'string' && scope.ticket.length > 0 ? scope.ticket : undefined;
    const runId = typeof scope.runId === 'string' && scope.runId.length > 0 ? scope.runId : undefined;
    const jobId = typeof scope.jobId === 'number' ? scope.jobId : undefined;
    return ticket || runId || jobId !== undefined ? { ticket, runId, jobId } : null;
  }

  private matchesScope(entry: StickerReleaseScope, normalized: StickerReleaseScope): boolean {
    if (normalized.ticket !== undefined && entry.ticket !== normalized.ticket) return false;
    if (normalized.runId !== undefined && entry.runId !== normalized.runId) return false;
    if (normalized.jobId !== undefined && entry.jobId !== normalized.jobId) return false;
    return true;
  }

  private dropNormalizedTickets(normalized: StickerReleaseScope): number {
    let removed = 0;
    if (normalized.ticket !== undefined) {
      const entry = this.tickets.get(normalized.ticket);
      if (entry && this.matchesScope(entry, normalized)) {
        this.tickets.delete(normalized.ticket);
        removed = 1;
      }
    } else {
      for (const [key, entry] of this.tickets) {
        if (this.matchesScope(entry, normalized)) {
          this.tickets.delete(key);
          removed++;
        }
      }
    }
    if (this.lease && this.matchesScope(this.lease, normalized)) {
      if (removed === 0) removed = 1;
      this.restoreLeaseFromTickets();
    }
    return removed;
  }

  private restoreLeaseFromTickets(now = Date.now()): void {
    this.pruneTickets(now);
    let latest: StickerLease | null = null;
    for (const entry of this.tickets.values()) {
      latest = entry;
    }
    this.lease = latest;
  }

  needsGuiRelease(scope?: StickerReleaseScope): boolean {
    if (!this.panelOpen) return false;
    if (!scope) return true;
    const normalized = this.normalizeScope(scope);
    const owner = this.panelOwner ?? this.lease;
    return Boolean(normalized && owner && this.matchesScope(owner, normalized));
  }

  dropTickets(scope?: StickerReleaseScope): number {
    if (!scope) {
      const removed = this.tickets.size || (this.lease ? 1 : 0);
      this.tickets.clear();
      this.lease = null;
      return removed;
    }
    const normalized = this.normalizeScope(scope);
    return normalized ? this.dropNormalizedTickets(normalized) : 0;
  }

  queryForTicket(ticket?: string): string | undefined {
    return (ticket ? this.tickets.get(ticket)?.query : undefined) ?? this.lease?.query;
  }

  private hasPanelNode(state: CuaAppState): boolean {
    return flatten(state.accessibility?.nodes).some(
      (n) => n.identifier === 'emoticon_panel_tool_bar',
    );
  }

  private savePreview(shot: StickerShot): string {
    const dir = this.options.previewDir ?? join(tmpdir(), 'dsh-sticker-previews');
    mkdirSync(dir, { recursive: true });
    const ext = shot.url.startsWith('data:image/png;base64,') ? 'png' : 'jpg';
    const filePath = join(dir, `${randomUUID()}.${ext}`);
    const comma = shot.url.indexOf(',');
    writeFileSync(filePath, Buffer.from(shot.url.slice(comma + 1), 'base64'));
    return filePath;
  }

  async closePanel(_query: string | undefined, signal: AbortSignal): Promise<void> {
    try {
      const state = await this.cua.state(signal);
      if (!this.hasPanelNode(state)) {
        return;
      }
      if (state.info?.frontmostApp === APP) {
        await this.cua.call('pressKey', { key: 'Escape' }, signal, true);
      }
    } catch {} finally {
      this.panelOpen = false;
      this.panelOwner = null;
    }
  }

  private async openSearchPanel(
    rule: CuaRule,
    query: string,
    signal: AbortSignal,
    triggerEvent?: CuaEvent,
    owner?: StickerReleaseScope & { query?: string },
    onPanelOpened?: () => void,
  ): Promise<{ state: CuaAppState; layout: StickerLayout }> {
    if (!this.cua.openChat) {
      throw Error('表情面板未打开且无法重新定位聊天窗口');
    }
    let state = await this.cua.openChat(rule, signal);
    if (state.nativeUi) {
      throw Error('微信当前处于无障碍降级模式，暂不支持表情搜索面板');
    }
    const chat = this.cua.chat(state, rule.title);
    if (chat.input.value || (triggerEvent && !hasTrigger(state, triggerEvent))) {
      throw Error('当前聊天或触发消息无法核实');
    }
    const chatNodes = chat.nodes ?? [];
    const button = one(
      chatNodes,
      (n) => n.role === 'AXButton' && Boolean(n.title?.startsWith('发送表情')),
      '找不到表情入口',
    );
    const needClick = !chatNodes.some((n) => n.identifier === 'emoticon_panel_tool_bar');
    if (needClick) {
      await this.cua.clickFrame(button.frame, signal);
    }
    this.panelOpen = true;
    this.panelOwner = owner ?? { query };
    onPanelOpened?.();
    if (needClick) {
      await this.cua.pause(300, signal);
    }
    state = await this.cua.state(signal);
    const tab = one(
      flatten(state.accessibility?.nodes),
      (n) => n.role === 'AXRadioButton' && n.title === '搜索表情',
      '找不到微信表情搜索入口',
    );
    await this.cua.clickFrame(tab.frame, signal);
    await this.cua.pause(200, signal);
    state = await this.cua.state(signal);
    let layout = stickerLayout(state);
    await this.cua.clickFrame(layout.search.frame, signal);
    await this.cua.call('pressKey', { key: 'Cmd+a' }, signal, true);
    await this.cua.call('typeText', { text: query }, signal, true);
    await this.cua.pause(1800, signal);
    state = await this.cua.state(signal);
    layout = stickerLayout(state, query);
    if (this.cua.visibleText) {
      const labels = await this.cua.visibleText(state, '全部表情', layout.panel, signal);
      if (labels.length !== 1) throw Error('未能确认微信表情搜索结果');
    }
    return { state, layout };
  }

  async shot(state: CuaAppState, region: Rect, signal: AbortSignal): Promise<StickerShot> {
    const r = (await this.cua.call(
      'captureScreenshot',
      { windowId: state.info?.window?.id, composited: true, region },
      signal,
    )) as { screenshots?: Array<{ url?: string }> };
    const shot = r.screenshots?.[0];
    if (
      !shot?.url?.startsWith('data:image/jpeg;base64,') &&
      !shot?.url?.startsWith('data:image/png;base64,')
    ) {
      throw Error('无法读取表情候选图片');
    }
    return { url: shot.url };
  }

  async search(
    args: { query?: unknown },
    exec: { agent: unknown; signal: AbortSignal },
  ): Promise<StickerSearchResult> {
    if (
      typeof args.query !== 'string' ||
      !args.query.trim() ||
      args.query.length > 30 ||
      /[\r\n]/.test(args.query)
    ) {
      throw Error('表情搜索词需要是 1–30 字的短语');
    }
    const row = this.bridge.owner?.(exec.agent);
    const run = row ? this.bridge.active?.(row.session_id) : undefined;
    if (!run || run.preview || run.manual || !run.job_id) {
      throw Error('表情搜索仅用于当前正在处理的微信聊天');
    }
    const initialJob = this.auto.job!(run.job_id);
    if (initialJob.event.kind !== 'text') throw Error('朋友圈评论不发送表情包');
    const model = await this.bridge.ctx!.llm.resolveModelInfo(
      this.auto.settings().policy.provider,
      this.auto.settings().policy.model,
      exec.signal,
    );
    if (!model.inputModalities?.includes('image')) {
      throw Error('当前模型不能看表情候选图');
    }
    exec.signal.throwIfAborted();
    const query = args.query.trim();
    const isRunActiveForSearch = (
      liveRun: StickersBridgeRun | null | undefined,
      expectedRunId?: string,
    ): boolean =>
      Boolean(
        liveRun &&
          (expectedRunId === undefined || liveRun.id === expectedRunId) &&
          !liveRun.preview &&
          !liveRun.manual &&
          (liveRun.status === undefined ||
            ['running', 'waiting', 'admitting'].includes(liveRun.status)),
      );
    const assertSearchStillValid = (signal: AbortSignal): StickerJob => {
      signal.throwIfAborted();
      if (
        row &&
        this.bridge.active &&
        !isRunActiveForSearch(this.bridge.active(row.session_id), run.id)
      ) {
        throw Error('当前微信回复任务已取消或变更，未搜索表情');
      }
      if (this.bridge.run && !isRunActiveForSearch(this.bridge.run(run.id))) {
        throw Error('当前微信回复任务已取消或变更，未搜索表情');
      }
      const freshJob = this.auto.job!(run.job_id!);
      if (freshJob.event.kind !== 'text') {
        throw Error('朋友圈评论不发送表情包');
      }
      if (
        freshJob.status !== undefined &&
        !['agent_running', 'agent_waiting', 'processing', 'queued'].includes(freshJob.status)
      ) {
        throw Error('当前微信回复任务已结束，未搜索表情');
      }
      if (freshJob.event.dshRunId !== undefined && freshJob.event.dshRunId !== run.id) {
        throw Error('当前微信回复任务已更新，未搜索表情');
      }
      this.auto.assertCurrent?.(freshJob, signal);
      return freshJob;
    };
    const runSearch = async (abort: AbortController): Promise<StickerSearchResult> => {
      const signals = [abort.signal, exec.signal, AbortSignal.timeout(60000)];
      if (this.auto.controller) signals.splice(2, 0, this.auto.controller.signal);
      const signal = AbortSignal.any(signals);
      let openedPanel = false;
      let createdTicket: string | null = null;
      try {
        const currentJob = assertSearchStillValid(signal);
        if (this.panelOpen) {
          throw Error('另一个聊天正在选择表情，请使用文字回复');
        }
        const { state, layout } = await this.openSearchPanel(
          currentJob.rule,
          query,
          signal,
          currentJob.event,
          { runId: run.id, jobId: currentJob.id, query },
          () => {
            openedPanel = true;
          },
        );
        const selectable: number[] = [];
        for (let i = 0; i < layout.cells.length; i++) {
          const cellShot = await this.shot(state, layout.cells[i], signal);
          if (isNonBlankShot(cellShot)) selectable.push(i + 1);
        }
        const grid = await this.shot(state, layout.grid, signal);
        if (!selectable.length) {
          throw Error('未能检测到有效表情候选，请使用文字回复');
        }
        const verifiedJob = assertSearchStillValid(signal);
        const now = Date.now();
        const ticket = randomUUID();
        const cached: StickerLease = {
          ticket,
          runId: run.id,
          jobId: verifiedJob.id,
          query,
          target: verifiedJob.rule,
          layout,
          windowId: state.info?.window?.id,
          stable: selectable,
          candidates: selectable,
          createdAt: now,
          expires: now + 90000,
        };
        this.pruneTickets(now);
        this.lease = cached;
        this.tickets.set(ticket, cached);
        createdTicket = ticket;
        await this.closePanel(query, AbortSignal.timeout(3000));
        openedPanel = false;
        return {
          ticket,
          query,
          selectable,
          instructions:
            '图片为两行五列，编号按从左到右、从上到下为 1–10。仅可选 selectable 中确实有内容、符合当前语境的表情。空白、加载中或不合适时改用文字。此工具没有发送。要发送请立即返回 action=sticker，sticker={ticket,index}，text 填搜索失败时可使用的自然文字回复。一次只发一个表情包。',
          image: {
            type: 'image',
            mediaType: 'image/jpeg',
            data: grid.url.split(',')[1],
          },
        };
      } catch (e) {
        if (createdTicket) {
          this.dropTickets({ ticket: createdTicket });
        }
        if (openedPanel) {
          await this.closePanel(query, AbortSignal.timeout(3000));
        }
        throw e;
      }
    };
    if (typeof this.auto.withGuiLock === 'function') {
      try {
        return await this.auto.withGuiLock(
          { event: initialJob.event as Record<string, unknown>, signal: exec.signal, waitTimeoutMs: 10000 },
          runSearch,
        );
      } catch (err) {
        if ((err as { code?: string } | null)?.code === 'timeout') {
          throw Error('微信界面正在处理其他任务，请先使用文字回复');
        }
        throw err;
      }
    }
    for (let i = 0; this.auto.active && i < 40; i++) {
      await this.cua.pause(250, exec.signal);
    }
    if (this.auto.active) {
      throw Error('微信界面正在处理其他任务，请先使用文字回复');
    }
    const abort = (this.auto.active = new AbortController());
    try {
      return await runSearch(abort);
    } finally {
      if (this.auto.active === abort) this.auto.active = null;
    }
  }

  private pruneTickets(now: number): void {
    for (const [key, value] of this.tickets) {
      if (now > value.expires) this.tickets.delete(key);
    }
  }

  async release(signal: AbortSignal, scope?: StickerReleaseScope): Promise<void> {
    const normalized = scope ? this.normalizeScope(scope) : undefined;
    if (scope && !normalized) return;
    const owner = this.panelOwner ?? this.lease;
    const shouldClose = normalized
      ? Boolean(this.panelOpen && owner && this.matchesScope(owner, normalized))
      : Boolean(this.lease || this.panelOpen);
    const closeQuery = shouldClose ? owner?.query : undefined;
    if (normalized) this.dropNormalizedTickets(normalized);
    else this.dropTickets();
    if (!shouldClose) {
      if (!normalized) this.panelOwner = null;
      return;
    }
    await this.closePanel(closeQuery, signal);
  }

  async reconcile(signal: AbortSignal): Promise<void> {
    const now = Date.now();
    const isRunInactive = (runId?: string): boolean => {
      if (!runId || !this.bridge.run) return false;
      const r = this.bridge.run(runId);
      return (
        !r ||
        Boolean(r.manual) ||
        !['running', 'waiting', 'admitting', 'ready'].includes(r.status ?? '')
      );
    };
    const isInvalidLease = (entry: StickerLease): boolean =>
      now > entry.expires || isRunInactive(entry.runId);
    let leaseInvalidated = false;
    for (const [key, entry] of this.tickets) {
      if (isInvalidLease(entry)) {
        this.tickets.delete(key);
        if (this.lease?.ticket === key) {
          leaseInvalidated = true;
        }
      }
    }
    if (this.lease && isInvalidLease(this.lease)) {
      if (this.lease.ticket) this.tickets.delete(this.lease.ticket);
      leaseInvalidated = true;
    }
    if (leaseInvalidated) {
      this.restoreLeaseFromTickets(now);
    }
    if (!this.panelOpen) return;
    const owner = this.panelOwner ?? this.lease;
    const ownerExpired = Boolean(
      owner && 'expires' in owner && typeof owner.expires === 'number' && now > owner.expires,
    );
    const ownerTicketMissing = Boolean(
      owner?.ticket &&
        !this.tickets.has(owner.ticket) &&
        this.lease?.ticket !== owner.ticket,
    );
    if (!owner || ownerExpired || isRunInactive(owner.runId) || ownerTicketMissing) {
      await this.closePanel(owner?.query, signal);
    }
  }

  async prepare(
    job: StickerJob,
    signal: AbortSignal,
    options?: StickerPrepareOptions,
  ): Promise<PreparedCommit> {
    const v = job.decision?.sticker;
    const cached = v?.ticket
      ? (this.tickets.get(v.ticket) ?? (this.lease?.ticket === v.ticket ? this.lease : null))
      : this.lease;
    const selectable = cached?.candidates ?? cached?.stable;
    if (
      !v ||
      !cached ||
      !cached.ticket ||
      !selectable ||
      v.ticket !== cached.ticket ||
      job.id !== cached.jobId ||
      job.event.dshRunId !== cached.runId ||
      Date.now() > cached.expires ||
      !selectable.includes(v.index)
    ) {
      throw Error('表情选择已失效，请重新搜索');
    }
    const expectedQuery = cached.query;
    const targetRule = cached.target ?? job.rule;
    const beforeClickSend = options?.beforeClickSend ?? this.options.beforeClickSend;
    const onSent = options?.onSent ?? this.options.onSent;
    let activeLayout = cached.layout;
    let activeWindowId = cached.windowId;
    let latestShot: StickerShot | null = null;
    let handoff = false;
    let openedPanel = false;
    const panelOwner = {
      runId: cached.runId,
      jobId: cached.jobId,
      ticket: cached.ticket,
      query: expectedQuery,
    };
    try {
      const initialState = await this.cua.state(signal);
      if (this.hasPanelNode(initialState)) {
        const layout = stickerLayout(initialState, expectedQuery);
        if (activeLayout && JSON.stringify(layout.cells) !== JSON.stringify(activeLayout.cells)) {
          throw Error('表情发送前聊天或面板发生改变');
        }
        activeLayout = layout;
        activeWindowId = activeWindowId ?? initialState.info?.window?.id;
        this.panelOpen = true;
        this.panelOwner = panelOwner;
        openedPanel = true;
      } else {
        const reopened = await this.openSearchPanel(
          targetRule,
          expectedQuery,
          signal,
          undefined,
          panelOwner,
          () => {
            openedPanel = true;
          },
        );
        activeLayout = reopened.layout;
        activeWindowId = reopened.state.info?.window?.id;
      }
      const inspect = async (s: AbortSignal): Promise<{ state: CuaAppState; layout: StickerLayout; shot: StickerShot }> => {
        const state = await this.cua.state(s);
        const chat = this.cua.chat(state, targetRule.title);
        const layout = stickerLayout(state, expectedQuery);
        if (
          state.info?.frontmostApp !== APP ||
          chat.input.value ||
          (activeWindowId !== undefined && state.info?.window?.id !== activeWindowId) ||
          (activeLayout && JSON.stringify(layout.cells) !== JSON.stringify(activeLayout.cells))
        ) {
          throw Error('表情发送前聊天或面板发生改变');
        }
        const shot = await this.shot(state, layout.cells[v.index - 1], s);
        if (!isNonBlankShot(shot)) {
          throw Error('选中的表情预览为空白或不可用，未点击发送');
        }
        return { state, layout, shot };
      };
      const verified = await inspect(signal);
      activeLayout = verified.layout;
      latestShot = verified.shot;
      let used = false;
      const commit: PreparedCommit = async (
        s: AbortSignal,
        commitOptions?: PreparedCommitOptions,
      ) => {
        if (used) throw Error('这次表情发送已经尝试过，不能重复点击');
        used = true;
        try {
          const current = await inspect(s);
          latestShot = current.shot;
          if (beforeClickSend) {
            const gate = await beforeClickSend({ job, query: expectedQuery, index: v.index });
            if (!gate.allow) {
              this.dropTickets({ ticket: v.ticket });
              await this.closePanel(expectedQuery, AbortSignal.timeout(3000));
              return { confirmed: false, detail: gate.reason || '表情发送已被安全策略拦截' };
            }
          }
          const before = this.auto.tail();
          this.dropTickets({ ticket: v.ticket });
          await commitOptions?.onBeforeClick?.();
          await this.cua.clickFrame(current.layout.cells[v.index - 1], s);
          const afterClick = await this.cua.state(s);
          if (this.hasPanelNode(afterClick)) {
            await this.closePanel(expectedQuery, AbortSignal.timeout(3000));
          } else {
            this.panelOpen = false;
          }
          if (onSent && latestShot) {
            try {
              const previewPath = this.savePreview(latestShot);
              onSent({ query: expectedQuery, index: v.index, previewPath });
            } catch {}
          }
          for (let i = 0; i < 20; i++) {
            await this.cua.pause(500, s);
            const rows = this.auto.store.db
              .prepare("SELECT payload FROM events WHERE seq>? AND kind='text' ORDER BY seq")
              .all(before) as Array<{ payload: string }>;
            for (const row of rows) {
              try {
                const e = this.auto.resolveSource(
                  this.auto.wxarcHome ?? '',
                  JSON.parse(row.payload) as Record<string, unknown>,
                );
                const ownId = this.auto.settings().policy.ownId;
                validateAccount(e, ownId, this.auto.listener.wechatRoot ?? '');
                if (
                  e.session === job.event.session &&
                  e.senderId === ownId &&
                  (e.local_type ?? 0) % 4294967296 === 47
                ) {
                  return { confirmed: true };
                }
              } catch {}
            }
          }
          return {
            confirmed: false,
            detail: '已点击表情，但尚未核对到本账号发出的表情消息；不会自动重发',
          };
        } catch (err) {
          await this.closePanel(expectedQuery, AbortSignal.timeout(3000));
          throw err;
        } finally {
          this.panelOpen = false;
          if (this.panelOwner?.ticket === v.ticket) {
            this.panelOwner = null;
          }
        }
      };
      commit.discard = async (s: AbortSignal): Promise<void> => {
        this.dropTickets({ ticket: v.ticket });
        await this.closePanel(expectedQuery, s);
      };
      commit.supportsBeforeClickCallback = true;
      handoff = true;
      return commit;
    } finally {
      if (!handoff && openedPanel) {
        await this.closePanel(expectedQuery, AbortSignal.timeout(3000));
      }
    }
  }

  async send(
    job: StickerJob,
    signal: AbortSignal,
    options?: StickerPrepareOptions,
  ): Promise<{ confirmed: boolean; detail?: string }> {
    const commit = await this.prepare(job, signal, options);
    return commit(signal);
  }
}

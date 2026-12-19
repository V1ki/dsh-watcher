import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { mainWindowPoint, sessionPoint } from './session-position.js';
import type { DesktopLayout, Rect } from './session-position.js';
import { clipboard } from './clipboard.js';
import type { ClipboardFn } from './clipboard.js';
import { messageBody, isQuote } from './core.js';
import {
  isNotifyAllMention,
  isValidServerId,
  shouldFallbackToOcr,
  type NativeComposeFn,
} from './native-compose.js';
import type { NativeUiFn, NativeUiResult, NativeUiState } from './native-ui.js';
import { resolvePublicMentionName } from './sender.js';

export interface CuaNode {
  identifier?: string;
  role?: string;
  subrole?: string;
  title?: string;
  value?: string;
  description?: string;
  index?: number;
  frame?: Rect;
  states?: string[];
  actions?: string[];
  children?: CuaNode[];
}

export interface CuaWindowInfo {
  id: number;
  title?: string;
  bounds: Rect;
}

export interface CuaWindowEntry {
  id?: number;
  title?: string;
  bounds?: Rect;
  layer?: number;
  isOnScreen?: boolean;
  isFocused?: boolean;
}

export interface CuaNativeUiContext extends NativeUiState {
  session: string;
}

export interface CuaAppState {
  info?: {
    frontmostApp?: string;
    permissions?: {
      accessibility?: boolean;
    };
    window?: CuaWindowInfo;
  };
  windows?: CuaWindowEntry[];
  text?: string;
  accessibility?: {
    nodes?: CuaNode[];
    tree?: string;
  };
  nativeUi?: CuaNativeUiContext;
}

export type CuaBeforeClickSendHook = (ctx: {
  job: CuaJob;
  state: CuaAppState;
  button: CuaNode;
  nativeUi: boolean;
}) =>
  | Promise<{ allow?: boolean; reason?: string } | boolean | void>
  | { allow?: boolean; reason?: string }
  | boolean
  | void;

export interface CuaPrepareOptions {
  beforeClickSend?: CuaBeforeClickSendHook;
}

export interface CuaPreparedReplyOptions {
  nativeUiSession?: string;
  beforeClickSend?: CuaBeforeClickSendHook;
}

export interface CuaOcrMatch {
  text: string;
  source?: string;
  confidence?: number;
  windowId?: number;
  rect: Rect;
}

export interface CuaRule {
  sourceId?: string;
  title: string;
  search?: string;
  wechatId?: string;
  uniqueTitle?: boolean;
}

export interface CuaSenderIdentity {
  id?: string;
  uiName?: string;
  publicMentionName?: string;
  uniqueUiName?: boolean;
  groupNickname?: string;
  nickname?: string;
}

export interface CuaEvent {
  kind?: string;
  session?: string;
  local_type?: number;
  text?: string;
  sender?: string;
  senderId?: string;
  serverId?: string;
  recalled?: boolean;
  senderIdentity?: CuaSenderIdentity;
  image?: {
    status?: unknown;
    hash?: unknown;
    [key: string]: unknown;
  };
}

export interface CuaDecision {
  text: string;
  replyTo?: string;
  action?: string;
}

export interface CuaMention {
  id: string;
  name: string;
  publicMentionName?: string;
  nickname?: string;
  groupNickname?: string;
  uniqueUiName?: boolean;
}

export interface CuaJob {
  event: CuaEvent;
  quoteEvent?: CuaEvent;
  quoteUnique?: boolean;
  rule: CuaRule;
  decision: CuaDecision;
  mention?: CuaMention | null;
  mentions?: CuaMention[];
  inputText?: string;
  mentionProof?: { axPrefix: string };
  deliveryDetail?: string;
}

export interface CommitReceipt {
  confirmed: boolean;
  detail?: string;
}

export interface PreparedCommitOptions {
  onBeforeClick?: () => Promise<void> | void;
}

export interface PreparedCommit {
  (signal: AbortSignal, options?: PreparedCommitOptions): Promise<CommitReceipt>;
  deliveryDetail?: string;
  discard?: (signal: AbortSignal) => Promise<void>;
  supportsBeforeClickCallback?: boolean;
}

export interface MomentTarget {
  list: CuaNode;
  post: CuaNode;
  area: CuaNode;
}

export type CuaRunner = (
  file: string,
  args: string[],
  options?: { signal?: AbortSignal; timeout?: number; maxBuffer?: number },
) => Promise<{ stdout: string }>;

export type CuaPause = (ms: number, signal: AbortSignal) => Promise<void>;

const execFileAsync = promisify(execFile);
const exec: CuaRunner = async (file, args, options) => {
  const { stdout } = await execFileAsync(file, args, { encoding: 'utf8', ...options });
  return { stdout: String(stdout) };
};
const APP = 'com.tencent.xinWeChat';
const STATE_RETRY_DELAYS_MS = [150, 300] as const;
const NON_TRANSIENT_STATE_ERROR_RE =
  /桌面已锁定|辅助功能权限|not exposed in the app accessibility tree/i;
const MAIN_WINDOW_TITLES = new Set(['微信', 'WeChat']);

const isMainWindowTitle = (title?: string): boolean =>
  MAIN_WINDOW_TITLES.has((title ?? '').trim());

const isNonMainWechatWindow = (state: CuaAppState): boolean => {
  const title = (state.info?.window?.title ?? '').trim();
  if (title && !isMainWindowTitle(title)) return true;
  return !title && Boolean(resolveMainWechatWindow(state));
};

const nonMainWindowError = (state: CuaAppState): string => {
  const title = (state.info?.window?.title ?? '').trim();
  return title
    ? `找不到微信聊天入口（当前活动窗口为「${title}」，请切回微信主窗口）`
    : '找不到微信聊天入口（无法切回微信主窗口）';
};
const WINDOW_CHROME_SUBROLES = new Set([
  'AXCloseButton',
  'AXFullScreenButton',
  'AXMinimizeButton',
  'AXZoomButton',
]);
const MIN_MAIN_WINDOW_WIDTH = 420;
const MIN_MAIN_WINDOW_HEIGHT = 360;
const LARGE_MAIN_WINDOW_WIDTH = 500;
const LARGE_MAIN_WINDOW_HEIGHT = 400;
const MENTION_POST_CLICK_PAUSE_MS = 180;

const isPlausibleMainBounds = (bounds?: Rect): boolean =>
  !bounds || (bounds.width >= MIN_MAIN_WINDOW_WIDTH && bounds.height >= MIN_MAIN_WINDOW_HEIGHT);

const rectArea = (bounds?: Rect): number =>
  bounds && bounds.width > 0 && bounds.height > 0 ? bounds.width * bounds.height : 0;

export function isWindowChromeOnlyNodes(nodes: CuaNode[]): boolean {
  return nodes.every(
    (n) =>
      n.role === 'AXWindow' ||
      (n.role === 'AXButton' && Boolean(n.subrole) && WINDOW_CHROME_SUBROLES.has(n.subrole ?? '')),
  );
}

export function resolveMainWechatWindow(state: CuaAppState): CuaWindowEntry | undefined {
  const activeWin = state.info?.window;
  const activeId = activeWin?.id;
  const activeIsMainTitle = MAIN_WINDOW_TITLES.has((activeWin?.title ?? '').trim());
  const activeArea = activeIsMainTitle ? rectArea(activeWin?.bounds) : 0;
  const candidates = (state.windows || []).filter(
    (w) =>
      Boolean(w.id) &&
      w.id !== activeId &&
      w.isOnScreen !== false &&
      (w.layer === undefined || w.layer === 0) &&
      MAIN_WINDOW_TITLES.has((w.title ?? '').trim()) &&
      isPlausibleMainBounds(w.bounds) &&
      (!activeIsMainTitle || rectArea(w.bounds) > activeArea),
  );
  if (candidates.length === 1) return candidates[0];
  if (candidates.length > 1) {
    const large = candidates.filter(
      (w) =>
        Boolean(w.bounds) &&
        (w.bounds?.width ?? 0) >= LARGE_MAIN_WINDOW_WIDTH &&
        (w.bounds?.height ?? 0) >= LARGE_MAIN_WINDOW_HEIGHT,
    );
    if (large.length === 1) return large[0];
    const pool = large.length > 0 ? large : candidates;
    const sorted = [...pool].sort((a, b) => rectArea(b.bounds) - rectArea(a.bounds));
    if (rectArea(sorted[0]?.bounds) > rectArea(sorted[1]?.bounds)) {
      return sorted[0];
    }
  }
  return undefined;
}
const EMOJI_TOKEN_RE = /\[[^\[\]\r\n]{1,16}\]/g;
const DRAFT_CLEANUP_HANDLED = Symbol('draftCleanupHandled');

interface CleanupHandledError extends Error {
  [DRAFT_CLEANUP_HANDLED]?: true;
  mentionId?: string;
}

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const isInsertedMentionValue = (value: string, axPrefixSoFar: string): boolean =>
  value.startsWith(axPrefixSoFar) && /^\uFFFC[ \u2005]*$/.test(value.slice(axPrefixSoFar.length));

const NATIVE_QUOTABLE_BASE_TYPES = new Set([1, 3, 34, 43, 47, 49]);

const isNativeQuotableEvent = (event: CuaEvent): boolean => {
  if (event.recalled || event.local_type === 10000) return false;
  if (typeof event.local_type !== 'number' || !Number.isFinite(event.local_type)) return false;
  const baseType = event.local_type % 4294967296;
  return NATIVE_QUOTABLE_BASE_TYPES.has(baseType);
};

const matchesInsertedMentionsAxValue = (value: string, count: number): boolean => {
  if (count <= 0) return false;
  let rest = value;
  for (let i = 0; i < count; i++) {
    const match = /^\uFFFC[ \u2005]*/.exec(rest);
    if (!match) return false;
    rest = rest.slice(match[0].length);
  }
  return rest.length === 0;
};

const matchesNativeReferText = (referText: string, event: CuaEvent): boolean => {
  const trimmed = referText.trim();
  if (!trimmed) return true;
  const norm = (value: string): string => value.normalize('NFKC').replace(/\s+/g, '');
  const normRefer = norm(trimmed);
  const authorCandidates = [
    event.senderIdentity?.uiName,
    event.senderIdentity?.groupNickname,
    event.senderIdentity?.nickname,
    event.sender,
  ]
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .map((v) => norm(v));
  if (
    authorCandidates.length > 0 &&
    !authorCandidates.some(
      (author) =>
        normRefer.startsWith(`${author}:`) ||
        normRefer.startsWith(`${author}：`) ||
        normRefer.startsWith(`引用${author}的消息`) ||
        normRefer.includes(author),
    )
  ) {
    return false;
  }
  const typedEvent = event as { kind: string; local_type: number; text: string };
  const isTextOrQuote =
    event.local_type === undefined || event.local_type === 1 || isQuote(typedEvent);
  if (!isTextOrQuote) return true;
  const body = norm(messageBody(typedEvent) ?? '');
  if (!body) return true;
  let previewRaw = trimmed;
  const quotedSep = /的消息\s*[:：]\s*/.exec(trimmed);
  if (quotedSep) {
    previewRaw = trimmed.slice(quotedSep.index + quotedSep[0].length);
  } else {
    const colonIdx = trimmed.search(/[:：]/);
    if (colonIdx >= 0) {
      previewRaw = trimmed.slice(colonIdx + 1);
    }
  }
  const preview = norm(previewRaw).replace(/(?:\u2026|\.{2,3})$/, '');
  if (!preview) return true;
  const bodyHead = body.slice(0, Math.min(body.length, 6));
  return (
    body.startsWith(preview) ||
    body.includes(preview) ||
    preview.startsWith(body) ||
    preview.includes(bodyHead)
  );
};

const matchesNativeMentionCopiedText = (copiedText: string, expectedNames: string[]): boolean => {
  let rest = copiedText;
  for (const name of expectedNames) {
    const candidates = [`\u2005@${name}\u2005`, `@${name}\u2005`, `@${name} `];
    const matched = candidates.find((candidate) => rest.startsWith(candidate));
    if (!matched) return false;
    rest = rest.slice(matched.length);
  }
  return rest.length === 0;
};

const appendDeliveryDetail = (job: CuaJob, note: string): CuaJob => ({
  ...job,
  deliveryDetail: [job.deliveryDetail, note].filter(Boolean).join('；'),
});

const dropReplyTo = (job: CuaJob, note: string): CuaJob => {
  const { replyTo: _removed, ...decision } = job.decision;
  return appendDeliveryDetail({ ...job, decision }, note);
};

const matchesOwnedBody = (actual: string, axPrefix: string, body: string): boolean => {
  if (!actual.startsWith(axPrefix)) return false;
  const rest = actual.slice(axPrefix.length);
  if (rest === body) return true;
  if (!body.includes('[')) return false;
  const parts: string[] = [];
  let lastIndex = 0;
  EMOJI_TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = EMOJI_TOKEN_RE.exec(body)) !== null) {
    parts.push(escapeRegExp(body.slice(lastIndex, match.index)));
    parts.push(`(?:${escapeRegExp(match[0])}|\\uFFFC)`);
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex === 0) return false;
  parts.push(escapeRegExp(body.slice(lastIndex)));
  return new RegExp(`^${parts.join('')}$`).test(rest);
};

const formatCuaCause = (error: unknown): string => {
  if (!error || typeof error !== 'object') return '';
  const record = error as { code?: unknown; stderr?: unknown };
  const parts: string[] = [];
  if (
    (typeof record.code === 'number' && Number.isFinite(record.code)) ||
    (typeof record.code === 'string' && record.code.trim())
  ) {
    parts.push(`code=${String(record.code).trim()}`);
  }
  const stderr = typeof record.stderr === 'string' ? record.stderr.replace(/\s+/g, ' ').trim() : '';
  if (stderr) {
    parts.push(stderr.length > 120 ? stderr.slice(0, 117) + '...' : stderr);
  }
  return parts.join(', ');
};

const isNonTransientStateError = (error: unknown): boolean => {
  const queue: unknown[] = [error];
  const seen = new Set<unknown>();
  while (queue.length > 0) {
    const current = queue.shift();
    if (!current || seen.has(current)) continue;
    seen.add(current);
    if (typeof current === 'string') {
      if (NON_TRANSIENT_STATE_ERROR_RE.test(current)) return true;
      continue;
    }
    if (typeof current !== 'object') continue;
    const record = current as { message?: unknown; stderr?: unknown; code?: unknown; cause?: unknown };
    if (record.code === 'ENOENT') return true;
    if (typeof record.message === 'string' && NON_TRANSIENT_STATE_ERROR_RE.test(record.message)) {
      return true;
    }
    if (typeof record.stderr === 'string' && NON_TRANSIENT_STATE_ERROR_RE.test(record.stderr)) {
      return true;
    }
    if (record.cause !== undefined) queue.push(record.cause);
  }
  return false;
};

const markCleanupHandled = (
  error: Error,
  extra?: { mentionId?: string },
): CleanupHandledError => {
  const marked = error as CleanupHandledError;
  marked[DRAFT_CLEANUP_HANDLED] = true;
  if (extra?.mentionId !== undefined) marked.mentionId = extra.mentionId;
  return marked;
};

const isCleanupHandled = (error: unknown): boolean =>
  Boolean(error && typeof error === 'object' && DRAFT_CLEANUP_HANDLED in error);

const mentionSearchQuery = (name: string): string => {
  const trimmed = name.trim();
  if (!trimmed) return name;
  const match = trimmed.match(/^[^\s]+/);
  return match ? match[0] : trimmed;
};

class QuoteUnavailableError extends Error {
  readonly menuOpened: boolean;
  readonly clickedMenu: boolean;
  readonly windowId?: number;
  readonly fallbackDetail: string;

  constructor(
    message: string,
    options: {
      menuOpened: boolean;
      clickedMenu?: boolean;
      windowId?: number;
      fallbackDetail: string;
    },
  ) {
    super(message);
    this.menuOpened = options.menuOpened;
    this.clickedMenu = Boolean(options.clickedMenu);
    this.windowId = options.windowId;
    this.fallbackDetail = options.fallbackDetail;
  }
}

const QUOTE_MENU_ITEM_RE = /^[\p{P}\p{S}口□回日白品目OQGD0689]{0,4}引用$/u;
const QUOTE_MENU_NEIGHBOR_RE =
  /^[\p{P}\p{S}口□回日白品目OQGD0689]{0,4}(?:复制|转发|收藏|多选|搜一搜|翻译|删除|撤回|提醒)$/u;
const MAX_MENU_LINE_HEIGHT = 44;
const MENU_COLUMN_TOLERANCE_PX = 60;

const compactOcr = (text?: string): string =>
  (text || '').normalize('NFKC').replace(/\s+/g, '');

const isSingleLineMatch = (m: CuaOcrMatch): boolean =>
  Boolean(m.rect && m.rect.width > 0 && m.rect.height > 0 && m.rect.height <= MAX_MENU_LINE_HEIGHT);

const menuColumnX = (items: CuaOcrMatch[]): number | null => {
  if (items.length === 0) return null;
  let bestCluster: CuaOcrMatch[] = [];
  for (const anchor of items) {
    const cluster = items.filter(
      (item) => Math.abs(item.rect.x - anchor.rect.x) <= MENU_COLUMN_TOLERANCE_PX,
    );
    if (cluster.length > bestCluster.length) bestCluster = cluster;
  }
  const xs = bestCluster.map((item) => item.rect.x).sort((a, b) => a - b);
  return xs[Math.floor(xs.length / 2)];
};

const evaluateQuoteMenu = (
  matches: CuaOcrMatch[],
): { match?: CuaOcrMatch; ambiguous: boolean; hasNeighbors: boolean } => {
  const validLines = matches.filter(isSingleLineMatch);
  const neighbors = validLines.filter((m) => QUOTE_MENU_NEIGHBOR_RE.test(compactOcr(m.text)));
  const rawQuotes = validLines.filter((m) => QUOTE_MENU_ITEM_RE.test(compactOcr(m.text)));
  const colX = menuColumnX(neighbors);
  const candidates =
    colX === null
      ? rawQuotes
      : rawQuotes.filter((m) => Math.abs(m.rect.x - colX) <= MENU_COLUMN_TOLERANCE_PX);
  return {
    match: candidates.length === 1 ? candidates[0] : undefined,
    ambiguous: candidates.length > 1,
    hasNeighbors: neighbors.length > 0,
  };
};

const summarizeOcr = (matches: CuaOcrMatch[]): string => {
  const items = matches
    .map((m) => String(m.text || '').replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  if (items.length === 0) return '空';
  const joined = items.slice(0, 12).join(' | ');
  return joined.length > 160 ? joined.slice(0, 157) + '...' : joined;
};

const quoteEvent = (job: { quoteEvent?: CuaEvent; event: CuaEvent }): CuaEvent =>
  job.quoteEvent || job.event;

const jobMentions = (job: CuaJob): CuaMention[] =>
  Array.isArray(job.mentions) && job.mentions.length > 0
    ? job.mentions
    : job.mention
      ? [job.mention]
      : [];

const ocrText = (text?: string): string =>
  (text || '').normalize('NFKC').replace(/[，]/g, ',').replace(/\s/g, '');

export function flatten(nodes: CuaNode[] = []): CuaNode[] {
  return nodes.flatMap((n) => [n, ...flatten(n.children)]);
}

export function one<T>(nodes: T[], predicate: (node: T) => boolean, message: string): T {
  const matches = nodes.filter(predicate);
  if (matches.length !== 1) throw new Error(message);
  return matches[0];
}

export function hasTrigger(state: CuaAppState, event: CuaEvent): boolean {
  const bubbles = flatten(state.accessibility?.nodes).filter(
    (n) => n.identifier === 'chat_bubble_item_view',
  );
  const lowType = (event.local_type ?? Number.NaN) % 4294967296;
  if ([3, 47].includes(lowType)) {
    return (
      event.image?.status === 'read' &&
      Boolean(event.image.hash) &&
      bubbles.some((n) =>
        [n.title, n.value].some((v) =>
          lowType === 47
            ? ['动画表情', '[动画表情]', '表情'].includes(v ?? '')
            : v === '图片' || v === '[图片]',
        ),
      )
    );
  }
  const expected = messageBody(event as { kind: string; local_type: number; text: string }) ?? '';
  return bubbles.length
    ? bubbles.some((n) =>
        [n.title, n.value].some(
          (v) =>
            typeof v === 'string' &&
            (lowType === 49
              ? v.replace(/\s/g, '').includes(expected.replace(/\s/g, ''))
              : v === expected),
        ),
      )
    : Boolean(state.text?.includes(expected));
}

const delay: CuaPause = (ms, signal) =>
  new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const abort = (): void => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, ms);
    signal.addEventListener('abort', abort, { once: true });
  });

export class SwiftCua {
  path: string;
  runner: CuaRunner;
  pause: CuaPause;
  pasteboard: ClipboardFn;
  nativeCompose?: NativeComposeFn;
  nativeUi?: NativeUiFn;
  beforeClickSend?: CuaBeforeClickSendHook;

  constructor(
    path: string,
    runner: CuaRunner = exec,
    pause: CuaPause = delay,
    pasteboard: ClipboardFn = clipboard,
    nativeCompose?: NativeComposeFn,
    nativeUi?: NativeUiFn,
    beforeClickSend?: CuaBeforeClickSendHook,
  ) {
    this.path = path;
    this.runner = runner;
    this.pause = pause;
    this.pasteboard = pasteboard;
    this.nativeCompose = nativeCompose;
    this.nativeUi = nativeUi;
    this.beforeClickSend = beforeClickSend;
  }

  hasNativeCompose(): boolean {
    return typeof this.nativeCompose === 'function';
  }

  private formatNativeUiError(actionLabel: string, res: NativeUiResult): Error {
    if (res.code === 'unsent_draft') {
      return new Error('微信中已有未发送草稿或引用，暂停自动操作');
    }
    if (res.code === 'session_mismatch') {
      return new Error('当前微信会话与收件人不一致');
    }
    return new Error(
      `${actionLabel}（${res.code}${res.detail ? `：${res.detail}` : ''}）`,
    );
  }

  private synthesizeNativeUiState(
    axState: CuaAppState,
    res: NativeUiResult,
    expectedSession: string,
    title: string,
  ): CuaAppState {
    if (!res.ok) {
      throw this.formatNativeUiError('微信原生界面读取失败', res);
    }
    if (res.sessionWxid !== expectedSession) {
      throw new Error('当前微信会话与收件人不一致');
    }
    if (!res.inputVisible) {
      throw new Error('微信原生界面会话输入框不可见');
    }
    const baseWin = axState.info?.window;
    const windowBounds = res.windowBounds ?? baseWin?.bounds;
    const winInfo: CuaWindowInfo | undefined = windowBounds
      ? { id: baseWin?.id ?? 0, title: baseWin?.title || '微信', bounds: windowBounds }
      : baseWin;
    const nodes: CuaNode[] = [
      ...(winInfo ? [{ role: 'AXWindow', title: winInfo.title || '微信', frame: winInfo.bounds }] : []),
      { identifier: 'current_chat_name_label', value: title },
      {
        identifier: 'chat_input_field',
        role: 'AXTextArea',
        value: res.draftText,
        ...(res.inputRect ? { frame: res.inputRect } : {}),
        states: res.inputFocused ? ['focused'] : [],
      },
      ...(res.hasRefer
        ? [
            {
              role: 'AXButton',
              title: '删除引用消息',
              ...(res.referCloseRect ? { frame: res.referCloseRect } : {}),
            },
          ]
        : []),
      ...(res.sendButtonRect
        ? [
            {
              role: 'AXButton',
              title: '发送',
              frame: res.sendButtonRect,
              states: res.sendButtonEnabled ? ['enabled'] : ['disabled'],
            },
          ]
        : []),
    ];
    return {
      ...axState,
      info: {
        ...axState.info,
        frontmostApp: axState.info?.frontmostApp ?? APP,
        permissions: axState.info?.permissions ?? { accessibility: true },
        ...(winInfo ? { window: winInfo } : {}),
      },
      accessibility: {
        ...axState.accessibility,
        nodes,
      },
      nativeUi: {
        session: expectedSession,
        windowBounds: res.windowBounds,
        sessionWxid: res.sessionWxid,
        chatTitle: res.chatTitle,
        chatCount: res.chatCount,
        inputVisible: res.inputVisible,
        inputFocused: res.inputFocused,
        draftText: res.draftText,
        hasRefer: res.hasRefer,
        referText: res.referText,
        referCloseRect: res.referCloseRect,
        inputRect: res.inputRect,
        sendButtonRect: res.sendButtonRect,
        sendButtonEnabled: res.sendButtonEnabled,
      },
    };
  }

  private async clearNativeRefer(
    expectedSession: string,
    title: string,
    fallbackRect: Rect | null | undefined,
    signal: AbortSignal,
  ): Promise<CuaAppState> {
    if (!this.nativeUi) {
      throw new Error('微信原生界面辅助未配置');
    }
    const res = await this.nativeUi(
      { action: 'clear_refer', expectedSession },
      signal,
    );
    if (res.code === 'session_mismatch') {
      throw this.formatNativeUiError('微信原生界面清理引用失败', res);
    }
    if (res.ok && !res.hasRefer) {
      const axState = await this.state(signal);
      return this.synthesizeNativeUiState(axState, res, expectedSession, title);
    }
    const closeRect = res.referCloseRect ?? fallbackRect;
    if (closeRect) {
      await this.clickFrame(closeRect, signal);
      await this.pause(150, signal);
      return this.readNativeUiState(expectedSession, title, signal);
    }
    throw this.formatNativeUiError('微信原生界面清理引用失败', res);
  }

  private async readNativeUiState(
    expectedSession: string,
    title: string,
    signal: AbortSignal,
  ): Promise<CuaAppState> {
    if (!this.nativeUi) {
      throw new Error('微信原生界面辅助未配置');
    }
    const axState = await this.state(signal);
    const res = await this.nativeUi(
      { action: 'read_input', expectedSession },
      signal,
    );
    if (!res.ok) {
      throw this.formatNativeUiError('微信原生界面读取失败', res);
    }
    return this.synthesizeNativeUiState(axState, res, expectedSession, title);
  }

  private async openChatNativeUi(
    state: CuaAppState,
    rule: CuaRule,
    signal: AbortSignal,
  ): Promise<CuaAppState> {
    const session = (rule.sourceId ?? '').trim();
    if (!this.nativeUi || !session) {
      throw new Error('微信原生界面辅助缺少会话标识');
    }
    if (state.info?.frontmostApp !== APP) {
      await this.state(signal, {}, true);
      await this.pause(200, signal);
      state = await this.state(signal);
    }
    const winTitle = (state.info?.window?.title ?? '').trim();
    if (!MAIN_WINDOW_TITLES.has(winTitle)) {
      state = await this.focusMainWindow(
        state,
        () => false,
        () => {},
        signal,
      );
      const afterTitle = (state.info?.window?.title ?? '').trim();
      if (!MAIN_WINDOW_TITLES.has(afterTitle)) {
        throw new Error(
          afterTitle
            ? `找不到微信聊天入口（当前活动窗口为「${afterTitle}」，请切回微信主窗口）`
            : '找不到微信聊天入口（无法切回微信主窗口）',
        );
      }
    }
    const res = await this.nativeUi(
      {
        action: 'open_chat',
        session,
        focus: true,
        checkCurrentDraft: true,
      },
      signal,
    );
    if (!res.ok) {
      throw this.formatNativeUiError('微信原生界面打开会话失败', res);
    }
    if (res.sessionWxid !== session) {
      throw new Error('当前微信会话与收件人不一致');
    }
    if (!res.inputVisible) {
      throw new Error('微信原生界面会话输入框不可见');
    }
    if (res.draftText || res.hasRefer) {
      throw new Error('微信中已有未发送草稿或引用，暂停自动操作');
    }
    if (!res.inputRect) {
      throw new Error('微信原生界面缺少输入框坐标');
    }
    return this.synthesizeNativeUiState(state, res, session, rule.title);
  }

  async call(
    method: string,
    params: Record<string, unknown>,
    signal: AbortSignal,
    activate = false,
  ): Promise<Record<string, unknown>> {
    signal.throwIfAborted();
    try {
      const { stdout } = await this.runner(
        this.path,
        [...(activate ? ['--activate'] : []), 'call', method, JSON.stringify({ app: APP, ...params })],
        { signal, timeout: 20000, maxBuffer: 4 * 1024 * 1024 },
      );
      return JSON.parse(stdout) as Record<string, unknown>;
    } catch (e) {
      const killed = Boolean(
        e && typeof e === 'object' && 'killed' in e && (e as { killed?: unknown }).killed,
      );
      const causeDetail = formatCuaCause(e);
      const detailParts = [
        ...(signal.aborted || killed ? ['取消或超时'] : []),
        ...(causeDetail ? [causeDetail] : []),
      ];
      const suffix = detailParts.length > 0 ? `（${detailParts.join('：')}）` : '';
      throw new Error(
        `SwiftCUA ${method} 操作失败${suffix}；请检查微信界面与 SwiftCUA 服务`,
        { cause: e },
      );
    }
  }

  async state(
    signal: AbortSignal,
    extra: Record<string, unknown> = {},
    activate = false,
  ): Promise<CuaAppState> {
    let response: { state?: CuaAppState } | undefined;
    for (let attempt = 0; ; attempt++) {
      try {
        response = (await this.call(
          'getAppState',
          { includeScreenshot: false, disableDiff: true, limit: 1000, depth: 15, ...extra },
          signal,
          activate,
        )) as { state?: CuaAppState };
        break;
      } catch (e) {
        if (
          signal.aborted ||
          isNonTransientStateError(e) ||
          attempt >= STATE_RETRY_DELAYS_MS.length
        ) {
          throw e;
        }
        await this.pause(STATE_RETRY_DELAYS_MS[attempt], signal);
      }
    }
    const { state } = response;
    if (!state || state.info?.frontmostApp === 'com.apple.loginwindow') {
      throw new Error('Mac mini 桌面已锁定');
    }
    if (!state.info?.permissions?.accessibility) {
      throw new Error('SwiftCUA 未获辅助功能权限');
    }
    return state;
  }

  async clickFrame(frame: Rect | undefined, signal: AbortSignal): Promise<void> {
    if (!frame || frame.width <= 0 || frame.height <= 0) {
      throw new Error('目标元素没有有效坐标');
    }
    await this.call(
      'click',
      {
        x: frame.x + frame.width / 2,
        y: frame.y + frame.height / 2,
        coordinateSpace: 'global',
        strategy: 'coordinate',
      },
      signal,
      true,
    );
  }

  chat(state: CuaAppState, title: string): { nodes: CuaNode[]; input: CuaNode } {
    const nodes = flatten(state.accessibility?.nodes);
    const name = one(nodes, (n) => n.identifier === 'current_chat_name_label', '无法确定当前微信会话');
    if (
      name.value !== title &&
      !new RegExp(`^${title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[（(]\\d+[）)]$`).test(
        name.value || '',
      )
    ) {
      throw new Error('当前微信会话与收件人不一致');
    }
    const input = one(nodes, (n) => n.identifier === 'chat_input_field', '找不到会话输入框');
    return { nodes, input };
  }

  async waitChat(title: string, signal: AbortSignal, attempts = 8): Promise<CuaAppState> {
    let error: unknown;
    for (let i = 0; i < attempts; i++) {
      try {
        const state = await this.state(signal);
        try {
          this.chat(state, title);
          return state;
        } catch (chatErr) {
          if (isNonMainWechatWindow(state)) {
            throw new Error(nonMainWindowError(state));
          }
          throw chatErr;
        }
      } catch (e) {
        error = e;
        await this.pause(250, signal);
      }
    }
    throw error;
  }

  async selectSession(
    state: CuaAppState,
    rule: { title: string },
    signal: AbortSignal,
  ): Promise<CuaAppState> {
    const id = state.info?.window?.id;
    if (!id) throw Error('缺少微信窗口标识');
    const windowNode = (s: CuaAppState): CuaNode =>
      one(flatten(s.accessibility?.nodes), (n) => n.role === 'AXWindow', '无法唯一核对微信窗口');
    const params = (s: CuaAppState): { elementIndex: number | undefined; windowId: number } => ({
      elementIndex: windowNode(s).index,
      windowId: id,
    });
    await this.call('axAction', { ...params(state), action: 'AXRaise' }, signal, true);
    await this.pause(200, signal);
    for (let attempt = 0; attempt < 2; attempt++) {
      state = await this.state(signal);
      if (state.info?.window?.id !== id) throw Error('微信窗口已改变');
      const nodes = flatten(state.accessibility?.nodes);
      if (
        nodes.some(
          (n) => (n.identifier === 'chat_input_field' && n.value) || n.title === '删除引用消息',
        )
      ) {
        throw Error('微信中已有未发送草稿或引用');
      }
      try {
        this.chat(state, rule.title);
        return state;
      } catch {}
      let row = one(nodes, (n) => n.identifier === 'session_item_' + rule.title, '会话列表已改变');
      if (row.actions?.includes('AXPress') && attempt === 0) {
        try {
          await this.call(
            'axAction',
            { elementIndex: row.index, windowId: id, action: 'AXPress' },
            signal,
            true,
          );
          return await this.waitChat(rule.title, signal, 3);
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          if (signal.aborted || /桌面已锁定|辅助功能权限/.test(msg)) {
            throw e;
          }
        }
        state = await this.state(signal);
        if (state.info?.window?.id !== id) throw Error('微信窗口已改变');
        const refreshed = flatten(state.accessibility?.nodes);
        if (
          refreshed.some(
            (n) => (n.identifier === 'chat_input_field' && n.value) || n.title === '删除引用消息',
          )
        ) {
          throw Error('微信中已有未发送草稿或引用');
        }
        try {
          this.chat(state, rule.title);
          return state;
        } catch {}
        row = one(refreshed, (n) => n.identifier === 'session_item_' + rule.title, '会话列表已改变');
      }
      const { stdout } = await this.runner(
        '/usr/bin/osascript',
        ['-l', 'JavaScript', fileURLToPath(new URL('./desktop-layout.jxa', import.meta.url)), String(id)],
        { signal, timeout: 5000 },
      );
      const { move, point } = sessionPoint(
        row.frame,
        state.info?.window?.bounds,
        JSON.parse(stdout) as DesktopLayout,
        attempt === 0,
      );
      if (move) {
        await this.call('axSet', { ...params(state), attribute: 'AXPosition', value: move }, signal, true);
        await this.pause(200, signal);
        continue;
      }
      await this.call(
        'click',
        { ...point, coordinateSpace: 'global', strategy: 'coordinate', windowId: id },
        signal,
        true,
      );
      return this.waitChat(rule.title, signal);
    }
    throw Error('微信会话列表被遮挡，没有可核对的点击位置；未点击或发送');
  }

  private async recoverMainWindow(
    state: CuaAppState,
    mainWin: CuaWindowEntry,
    hasTargetEntry: (s: CuaAppState) => boolean,
    checkSafe: (s: CuaAppState) => void,
    signal: AbortSignal,
  ): Promise<CuaAppState> {
    if (!mainWin.id) return state;
    const isTargetWindow = (s: CuaAppState): boolean =>
      s.info?.window?.id ? s.info.window.id === mainWin.id : !isNonMainWechatWindow(s);
    const matchesTarget = (s: CuaAppState): boolean =>
      isTargetWindow(s) && hasTargetEntry(s);
    try {
      const target = await this.state(signal, { windowId: mainWin.id });
      if (isTargetWindow(target)) {
        checkSafe(target);
      }
      const winNode = one(
        flatten(target.accessibility?.nodes),
        (n) => n.role === 'AXWindow',
        '无法唯一核对微信主窗口',
      );
      if (Number.isInteger(winNode.index)) {
        await this.call(
          'axAction',
          { elementIndex: winNode.index, windowId: mainWin.id, action: 'AXRaise' },
          signal,
          true,
        );
        await this.pause(200, signal);
        state = await this.state(signal);
        if (isTargetWindow(state)) {
          checkSafe(state);
        }
        if (matchesTarget(state)) {
          return state;
        }
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (signal.aborted || /桌面已锁定|辅助功能权限|未发送草稿/.test(msg)) throw e;
    }
    if (state.info?.window?.id === mainWin.id) {
      return state;
    }
    try {
      const { stdout } = await this.runner(
        '/usr/bin/osascript',
        [
          '-l',
          'JavaScript',
          fileURLToPath(new URL('./desktop-layout.jxa', import.meta.url)),
          String(mainWin.id),
        ],
        { signal, timeout: 5000 },
      );
      const point = mainWindowPoint(mainWin.bounds, JSON.parse(stdout) as DesktopLayout);
      if (point) {
        await this.call(
          'click',
          { ...point, coordinateSpace: 'global', strategy: 'coordinate', windowId: mainWin.id },
          signal,
          true,
        );
        await this.pause(250, signal);
        state = await this.state(signal);
        if (isTargetWindow(state)) {
          checkSafe(state);
        }
        if (matchesTarget(state)) {
          return state;
        }
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (signal.aborted || /桌面已锁定|辅助功能权限|未发送草稿/.test(msg)) throw e;
    }
    if (state.info?.window?.id !== mainWin.id && state.info?.frontmostApp === APP) {
      const visibleCount = (state.windows || []).filter(
        (w) => w.isOnScreen !== false && (w.layer === undefined || w.layer === 0),
      ).length;
      const maxCycles = Math.max(1, Math.min(8, visibleCount > 1 ? visibleCount : 4));
      const seenWindowIds = new Set<number>();
      if (typeof state.info?.window?.id === 'number') {
        seenWindowIds.add(state.info.window.id);
      }
      for (let i = 0; i < maxCycles; i++) {
        if (
          state.info?.window?.id === mainWin.id ||
          matchesTarget(state) ||
          state.info?.frontmostApp !== APP
        ) {
          break;
        }
        try {
          await this.call('pressKey', { key: 'Cmd+`' }, signal, true);
          await this.pause(250, signal);
          state = await this.state(signal);
          if (isTargetWindow(state)) {
            checkSafe(state);
            break;
          }
          if (matchesTarget(state)) {
            break;
          }
          const nextId = state.info?.window?.id;
          if (typeof nextId === 'number') {
            if (seenWindowIds.has(nextId)) {
              break;
            }
            seenWindowIds.add(nextId);
          }
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          if (signal.aborted || /桌面已锁定|辅助功能权限|未发送草稿/.test(msg)) throw e;
          break;
        }
      }
    }
    return state;
  }

  private async focusMainWindow(
    state: CuaAppState,
    hasTargetEntry: (s: CuaAppState) => boolean,
    checkSafe: (s: CuaAppState) => void,
    signal: AbortSignal,
  ): Promise<CuaAppState> {
    const mainWin = resolveMainWechatWindow(state);
    if (mainWin) {
      state = await this.recoverMainWindow(state, mainWin, hasTargetEntry, checkSafe, signal);
    }
    if (!hasTargetEntry(state) && state.info?.frontmostApp !== APP) {
      await this.state(signal, {}, true);
      await this.pause(200, signal);
      state = await this.state(signal);
      if (!isNonMainWechatWindow(state)) {
        checkSafe(state);
      }
      if (!hasTargetEntry(state)) {
        const afterActivateMain = resolveMainWechatWindow(state);
        if (afterActivateMain) {
          state = await this.recoverMainWindow(
            state,
            afterActivateMain,
            hasTargetEntry,
            checkSafe,
            signal,
          );
        }
      }
    }
    return state;
  }

  async openChat(rule: CuaRule, signal: AbortSignal): Promise<CuaAppState> {
    const checkDraft = (s: CuaAppState): { nodes: CuaNode[]; existing: CuaNode | undefined } => {
      const nodes = flatten(s.accessibility?.nodes);
      const existing = nodes.find((n) => n.identifier === 'chat_input_field');
      if (existing?.value || nodes.some((n) => n.title === '删除引用消息')) {
        throw new Error('微信中已有未发送草稿或引用，暂停自动操作');
      }
      return { nodes, existing };
    };
    const checkMainDraft = (s: CuaAppState): void => {
      if (!isNonMainWechatWindow(s)) {
        checkDraft(s);
      }
    };
    const hasEntry = (nodes: CuaNode[]): boolean =>
      nodes.some(
        (n) =>
          n.title === '搜索' ||
          n.identifier === 'chat_input_field' ||
          (n.role === 'AXButton' && n.title === '微信'),
      );
    const hasMainEntry = (s: CuaAppState): boolean =>
      !isNonMainWechatWindow(s) && hasEntry(flatten(s.accessibility?.nodes));
    let state = await this.state(signal);
    if (isNonMainWechatWindow(state) && (rule.uniqueTitle || rule.sourceId === 'filehelper')) {
      try {
        this.chat(state, rule.title);
        checkDraft(state);
        return state;
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (signal.aborted || /未发送草稿/.test(msg)) throw e;
      }
    }
    if (!hasMainEntry(state)) {
      state = await this.focusMainWindow(
        state,
        hasMainEntry,
        checkMainDraft,
        signal,
      );
    }
    if (isNonMainWechatWindow(state)) {
      throw new Error(nonMainWindowError(state));
    }
    let { nodes, existing } = checkDraft(state);
    if (existing) {
      try {
        this.chat(state, rule.title);
        return state;
      } catch {}
    }
    if (!nodes.some((n) => n.title === '搜索' || n.identifier === 'chat_input_field')) {
      const winTitle = (state.info?.window?.title ?? '').trim();
      if (
        MAIN_WINDOW_TITLES.has(winTitle) &&
        isWindowChromeOnlyNodes(nodes) &&
        this.nativeUi &&
        rule.sourceId?.trim()
      ) {
        return await this.openChatNativeUi(state, rule, signal);
      }
      const missing =
        winTitle && !MAIN_WINDOW_TITLES.has(winTitle)
          ? nonMainWindowError(state)
          : MAIN_WINDOW_TITLES.has(winTitle) && nodes.length === 0
            ? '找不到微信聊天入口（微信主窗口无障碍树为空 elements=0，请检查 SwiftCUA 无障碍唤醒或微信状态）'
            : MAIN_WINDOW_TITLES.has(winTitle) && isWindowChromeOnlyNodes(nodes)
              ? `找不到微信聊天入口（微信主窗口无障碍内容树为空 elements=${nodes.length}，仅可见窗口外壳按钮，微信可能已关闭无障碍暴露）`
              : '找不到微信聊天入口';
      const tab = one(nodes, (n) => n.role === 'AXButton' && n.title === '微信', missing);
      await this.clickFrame(tab.frame, signal);
      await this.pause(250, signal);
      state = await this.state(signal);
      if (isNonMainWechatWindow(state)) {
        throw new Error(nonMainWindowError(state));
      }
      ({ nodes } = checkDraft(state));
    }
    let obstructedFallback = false;
    if (rule.uniqueTitle || rule.sourceId === 'filehelper') {
      state = await this.state(signal);
      if (isNonMainWechatWindow(state)) {
        throw new Error(nonMainWindowError(state));
      }
      if (flatten(state.accessibility?.nodes).some((n) => n.title === '搜索' && n.value)) {
        await this.call('pressKey', { key: 'Escape' }, signal, true);
        await this.pause(200, signal);
        state = await this.state(signal);
        if (isNonMainWechatWindow(state)) {
          throw new Error(nonMainWindowError(state));
        }
      }
      const rows = flatten(state.accessibility?.nodes).filter(
        (n) => n.identifier === `session_item_${rule.title}`,
      );
      if (rows.length === 1) {
        try {
          return await this.selectSession(state, rule, signal);
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          if (signal.aborted || !/OBSTRUCTED|微信会话列表被遮挡/.test(msg)) {
            throw e;
          }
          obstructedFallback = true;
          state = await this.state(signal);
          if (isNonMainWechatWindow(state)) {
            throw new Error(nonMainWindowError(state));
          }
          checkDraft(state);
        }
      }
    }
    if (isNonMainWechatWindow(state)) {
      throw new Error(nonMainWindowError(state));
    }
    const isSearchField = (n: CuaNode): boolean =>
      n.title === '搜索' && ['AXTextArea', 'AXTextField'].includes(n.role ?? '');
    let fields = flatten(state.accessibility?.nodes).filter(isSearchField);
    if (obstructedFallback || fields.length !== 1) {
      await this.call('pressKey', { key: 'Cmd+f' }, signal, true);
      state = await this.state(signal);
      if (isNonMainWechatWindow(state)) {
        throw new Error(nonMainWindowError(state));
      }
      fields = flatten(state.accessibility?.nodes).filter(isSearchField);
    }
    const field =
      fields.length === 1
        ? fields[0]
        : one(fields, (n) => Boolean(n.states?.includes('focused')), '无法确定微信搜索框');
    if (!obstructedFallback || !field.states?.includes('focused')) {
      await this.clickFrame(field.frame, signal);
    }
    const focusedSearch = one(
      flatten((await this.state(signal)).accessibility?.nodes),
      (n) => n.title === '搜索' && Boolean(n.states?.includes('focused')),
      '搜索框没有取得焦点',
    );
    if (!['AXTextArea', 'AXTextField'].includes(focusedSearch.role ?? '')) {
      throw new Error('搜索焦点不是文本输入框');
    }
    await this.call('pressKey', { key: 'Cmd+a' }, signal, true);
    await this.call('typeText', { text: rule.search }, signal, true);
    await this.pause(800, signal);
    const afterSearch = await this.state(signal);
    const searchFields = flatten(afterSearch.accessibility?.nodes).filter(isSearchField);
    const searched =
      searchFields.length === 1
        ? searchFields[0]
        : one(searchFields, (n) => Boolean(n.states?.includes('focused')), '搜索框发生变化');
    if (searched.value !== rule.search) throw new Error('搜索内容与配置不一致');
    const byName = rule.sourceId === 'filehelper' || (!rule.wechatId && Boolean(rule.uniqueTitle));
    const query = byName ? rule.title : rule.wechatId;
    if (!query) throw new Error('缺少可核对的收件人身份');
    const found = (await this.call(
      'findText',
      { text: query, exact: byName, useOCR: true, ocrOnly: true, composited: true, limit: 20 },
      signal,
    )) as { matches?: CuaOcrMatch[] };
    const win = afterSearch.info?.window || state.info?.window;
    const searchBottom =
      (searched.frame?.y ?? 0) + (searched.frame?.height ?? 0) - (win?.bounds.y || 0);
    const matches = (found.matches || []).filter((m) => {
      if (byName && win && (m.rect.y < searchBottom + 15 || m.rect.y > searchBottom + 170)) {
        return false;
      }
      const label = m.text.replace(/\s/g, '').replace(/：/g, ':');
      return byName ? label === rule.title.replace(/\s/g, '') : label === `微信号:${rule.wechatId}`;
    });
    if (matches.length !== 1) throw new Error('搜索结果无法唯一确认微信号，未选择联系人');
    const match = matches[0];
    if (match.source === 'ocr' && (match.confidence ?? 0) < 0.85) {
      throw new Error('微信号文字识别置信度不足');
    }
    if (!match.windowId || !match.rect || match.rect.width <= 0 || match.rect.height <= 0) {
      throw new Error('搜索结果窗口或坐标无效');
    }
    await this.call(
      'click',
      {
        x: match.rect.x + match.rect.width / 2,
        y: match.rect.y + match.rect.height / 2,
        windowId: match.windowId,
        coordinateSpace: 'window',
        strategy: 'coordinate',
      },
      signal,
      true,
    );
    await this.pause(500, signal);
    return this.waitChat(rule.title, signal);
  }

  async readArticle(
    job: { rule: CuaRule; event: { text?: string } },
    signal: AbortSignal,
  ): Promise<{ title: string; text: string; method: 'wechat' }> {
    const initial = await this.openChat(job.rule, signal);
    if (this.chat(initial, job.rule.title).input.value) {
      throw new Error('微信已有草稿，未打开文章');
    }
    const normalize = (text?: string): string => (text || '').replace(/\s/g, '');
    const bubble = one(
      flatten(initial.accessibility?.nodes),
      (n) =>
        n.identifier === 'chat_bubble_item_view' &&
        normalize(n.title).includes(normalize(job.event.text)),
      '无法唯一确定收到的文章卡片',
    );
    const prior = new Set((initial.windows || []).map((w) => w.id));
    let opened: number | undefined;
    try {
      const f = bubble.frame;
      if (!f) throw new Error('目标元素没有有效坐标');
      await this.clickFrame(
        {
          x: f.x + 50,
          y: f.y + 20,
          width: Math.min(f.width - 60, 300),
          height: Math.min(f.height - 30, 100),
        },
        signal,
      );
      for (let i = 0; i < 12; i++) {
        await this.pause(300, signal);
        const s = await this.state(signal);
        if (
          s.info?.window &&
          !prior.has(s.info.window.id) &&
          s.info.window.title === '微信 (窗口)'
        ) {
          opened = s.info.window.id;
          break;
        }
      }
      if (!opened) throw new Error('文章没有在可核对的微信阅读窗口中打开');
      const title = (job.event.text ?? '').replace(/^\[链接\]\s*/, '').trim();
      let heading: CuaOcrMatch | undefined;
      for (let i = 0; i < 8; i++) {
        const result = (await this.call(
          'findText',
          { text: title, windowId: opened, ocrOnly: true, composited: true, limit: 20 },
          signal,
        )) as { matches?: CuaOcrMatch[] };
        const exact = (result.matches || []).filter((m) => normalize(m.text) === normalize(title));
        if (exact.length === 1) {
          heading = exact[0];
          break;
        }
        await this.pause(500, signal);
      }
      if (!heading) throw new Error('微信文章正文尚不可读或需要验证，未仅凭标题回复');
      await this.call(
        'click',
        {
          x: heading.rect.x + heading.rect.width / 2,
          y: heading.rect.y + heading.rect.height / 2,
          windowId: opened,
          coordinateSpace: 'window',
          strategy: 'coordinate',
        },
        signal,
        true,
      );
      const saved = await clipboard({ action: 'snapshot' }, signal);
      let copied: { count: number; text: string };
      try {
        const current = await this.state(signal);
        if (current.info?.window?.id !== opened || current.info?.frontmostApp !== APP) {
          throw new Error('读取文章前窗口发生变化');
        }
        await this.call('pressKey', { key: 'Cmd+a' }, signal, true);
        await this.call('pressKey', { key: 'Cmd+c' }, signal, true);
        await this.pause(300, signal);
        copied = await clipboard({ action: 'read' }, signal);
        const after = await this.state(signal);
        if (
          copied.count === saved.count ||
          after.info?.window?.id !== opened ||
          normalize(copied.text.split('\n').find((x) => x.trim()) || '') !== normalize(title)
        ) {
          throw new Error('没有复制到与链接对应的文章正文');
        }
      } finally {
        await clipboard({ action: 'restore', items: saved.items });
      }
      return { title, text: copied.text, method: 'wechat' };
    } finally {
      if (opened) {
        const cleanup = AbortSignal.timeout(8000);
        try {
          const current = await this.state(cleanup);
          if (current.info?.window?.id === opened) {
            const close = one(
              flatten(current.accessibility?.nodes),
              (n) => n.subrole === 'AXCloseButton',
              '无法关闭文章阅读窗口',
            );
            await this.call(
              'click',
              { elementIndex: close.index, windowId: opened, strategy: 'ax' },
              cleanup,
              true,
            );
            await this.pause(300, cleanup);
          }
        } catch {}
      }
    }
  }

  moment(state: CuaAppState, job: { rule: { title: string }; event: { text?: string } }): MomentTarget {
    const list = one(
      flatten(state.accessibility?.nodes),
      (n) => n.identifier === 'sns_list',
      '找不到朋友圈列表',
    );
    const norm = (text?: string): string => (text || '').replace(/\s/g, '');
    const eventText = job.event.text ?? '';
    const matches = (list.children || []).filter(
      (n) =>
        (n.title || '').startsWith(job.rule.title + ' ') &&
        norm((n.title || '').slice(job.rule.title.length + 1)).startsWith(norm(eventText)) &&
        (n.frame?.height ?? 0) > 20,
    );
    const post = one(
      matches.filter((n) => {
        const body = (n.title || '').slice(job.rule.title.length + 1);
        const normalized = body.replace(/\s+/g, ' ').trim();
        const expected = eventText.replace(/\s+/g, ' ').trim();
        return normalized === expected || normalized.startsWith(expected + ' ');
      }),
      () => true,
      '无法唯一定位朋友圈作者与正文',
    );
    const f = post.frame;
    const l = list.frame;
    if (!f || !l || f.y < l.y || f.y + f.height > l.y + l.height) {
      throw new Error('朋友圈动态没有完整显示');
    }
    const children = list.children || [];
    const at = children.indexOf(post);
    const area = children[at + 1];
    if (area?.title !== '评论区') throw new Error('无法确认该动态的评论区域');
    return { list, post, area };
  }

  inside(frame: Rect | undefined, outer: Rect | undefined): boolean {
    return Boolean(
      frame &&
      outer &&
      frame.x >= outer.x &&
      frame.y >= outer.y &&
      frame.x + frame.width <= outer.x + outer.width + 2 &&
      frame.y + frame.height <= outer.y + outer.height + 2,
    );
  }

  commentInput(state: CuaAppState, area: { frame?: Rect }): CuaNode {
    return one(
      flatten(state.accessibility?.nodes),
      (n) =>
        ['AXTextArea', 'AXTextField'].includes(n.role ?? '') &&
        Boolean(n.states?.includes('focused')) &&
        this.inside(n.frame, area.frame),
      '无法确认朋友圈评论输入框',
    );
  }

  async visibleText(
    state: CuaAppState,
    query: string,
    area: Rect | undefined,
    signal: AbortSignal,
  ): Promise<CuaOcrMatch[]> {
    const result = (await this.call(
      'findText',
      { text: query, ocrOnly: true, composited: true, exact: false, limit: 200 },
      signal,
    )) as { matches?: CuaOcrMatch[] };
    const w = state.info?.window;
    if (!w) return [];
    return (result.matches || []).filter(
      (m) =>
        m.windowId === w.id &&
        this.inside({ ...m.rect, x: m.rect.x + w.bounds.x, y: m.rect.y + w.bounds.y }, area),
    );
  }

  async prepareMoment(job: CuaJob, signal: AbortSignal): Promise<PreparedCommit> {
    if (!job.event.text || !job.rule.uniqueTitle) {
      throw new Error('朋友圈作者或正文无法唯一确认');
    }
    const checkMomentDraft = (s: CuaAppState): void => {
      if (
        flatten(s.accessibility?.nodes).some(
          (n) =>
            (n.role === 'AXTextArea' && n.title !== '搜索' && Boolean(n.value)) ||
            n.title === '删除引用消息',
        )
      ) {
        throw new Error('微信中已有未发送草稿');
      }
    };
    const hasMomentEntry = (s: CuaAppState): boolean =>
      !isNonMainWechatWindow(s) &&
      flatten(s.accessibility?.nodes).some(
        (n) => n.identifier === 'sns_list' || (n.role === 'AXButton' && n.title === '发现'),
      );
    let state = await this.state(signal);
    if (!hasMomentEntry(state)) {
      state = await this.focusMainWindow(
        state,
        hasMomentEntry,
        (s) => {
          if (!isNonMainWechatWindow(s)) {
            checkMomentDraft(s);
          }
        },
        signal,
      );
    }
    if (isNonMainWechatWindow(state)) {
      throw new Error(nonMainWindowError(state));
    }
    checkMomentDraft(state);
    const tab = one(
      flatten(state.accessibility?.nodes),
      (n) => n.role === 'AXButton' && n.title === '发现',
      '找不到发现入口',
    );
    await this.clickFrame(tab.frame, signal);
    await this.pause(400, signal);
    state = await this.state(signal);
    if (!flatten(state.accessibility?.nodes).some((n) => n.identifier === 'sns_list')) {
      const entry = one(
        flatten(state.accessibility?.nodes),
        (n) => n.role === 'AXButton' && n.title === '朋友圈',
        '找不到朋友圈入口',
      );
      await this.clickFrame(entry.frame, signal);
      await this.pause(400, signal);
      state = await this.state(signal);
    }
    let target: MomentTarget | undefined;
    for (let i = 0; i < 9; i++) {
      try {
        target = this.moment(state, job);
        break;
      } catch (e) {
        if (i === 8) throw e;
      }
      const list = one(
        flatten(state.accessibility?.nodes),
        (n) => n.identifier === 'sns_list',
        '找不到朋友圈列表',
      );
      const w = state.info?.window;
      const listFrame = list.frame;
      if (!w || !listFrame) throw new Error('找不到朋友圈列表');
      await this.call(
        'scroll',
        {
          x: listFrame.x + listFrame.width / 2 - w.bounds.x,
          y: listFrame.y + listFrame.height / 2 - w.bounds.y,
          windowId: w.id,
          direction: i === 0 ? 'up' : 'down',
          pages: i === 0 ? 12 : 0.6,
          strategy: 'events',
        },
        signal,
        true,
      );
      await this.pause(400, signal);
      state = await this.state(signal);
    }
    if (!target || !target.post.frame) throw new Error('无法唯一定位朋友圈作者与正文');
    const frame = target.post.frame;
    await this.clickFrame(
      { x: frame.x + frame.width - 60, y: frame.y + frame.height - 20, width: 24, height: 20 },
      signal,
    );
    await this.pause(200, signal);
    state = await this.state(signal);
    target = this.moment(state, job);
    const menu = await this.visibleText(
      state,
      '评论',
      { x: frame.x + frame.width - 260, y: frame.y + frame.height - 45, width: 240, height: 60 },
      signal,
    );
    const choice = one(
      menu,
      (m) => /^[\p{P}\p{S}口□]{0,4}评论$/u.test(m.text.replace(/\s/g, '')),
      '未找到该动态的评论操作',
    );
    await this.call(
      'click',
      {
        x: choice.rect.x + choice.rect.width / 2,
        y: choice.rect.y + choice.rect.height / 2,
        windowId: choice.windowId,
        coordinateSpace: 'window',
        strategy: 'coordinate',
      },
      signal,
      true,
    );
    await this.pause(300, signal);
    state = await this.state(signal);
    target = this.moment(state, job);
    if (this.commentInput(state, target.area).value) throw new Error('评论框中已有内容，未覆盖');
    await this.call('typeText', { text: job.decision.text }, signal, true);
    state = await this.state(signal);
    target = this.moment(state, job);
    if (this.commentInput(state, target.area).value !== job.decision.text) {
      throw new Error('朋友圈输入内容与生成评论不一致');
    }
    const commit: PreparedCommit = async (
      commitSignal: AbortSignal,
      commitOptions?: PreparedCommitOptions,
    ): Promise<CommitReceipt> => {
      const before = await this.state(commitSignal);
      const currentTarget = this.moment(before, job);
      if (
        before.info?.frontmostApp !== APP ||
        this.commentInput(before, currentTarget.area).value !== job.decision.text
      ) {
        throw new Error('发布前朋友圈目标或正文改变');
      }
      const sends = await this.visibleText(before, '发送', currentTarget.area.frame, commitSignal);
      const send = one(sends, (m) => m.text.replace(/\s/g, '') === '发送', '找不到评论发送按钮');
      const latest = await this.state(commitSignal);
      if (
        JSON.stringify(this.moment(latest, job).area.frame) !==
          JSON.stringify(currentTarget.area.frame) ||
        JSON.stringify(latest.info?.window?.bounds) !== JSON.stringify(before.info?.window?.bounds) ||
        this.commentInput(latest, this.moment(latest, job).area).value !== job.decision.text
      ) {
        throw new Error('评论输入发生改变');
      }
      await commitOptions?.onBeforeClick?.();
      await this.call(
        'click',
        {
          x: send.rect.x + send.rect.width / 2,
          y: send.rect.y + send.rect.height / 2,
          windowId: send.windowId,
          coordinateSpace: 'window',
          strategy: 'coordinate',
        },
        commitSignal,
        true,
      );
      await this.pause(1000, commitSignal);
      const after = await this.state(commitSignal);
      const area = this.moment(after, job).area;
      const refusal = await this.visibleText(
        after,
        '评论未发送',
        after.info?.window?.bounds,
        commitSignal,
      );
      const editor = flatten(after.accessibility?.nodes).find(
        (n) => n.role === 'AXTextArea' && this.inside(n.frame, area.frame),
      );
      const lines = await this.visibleText(after, '', area.frame, commitSignal);
      const text = lines
        .sort((a, b) => a.rect.y - b.rect.y || a.rect.x - b.rect.x)
        .map((m) => m.text)
        .join('')
        .replace(/\s/g, '');
      const confirmed = !editor?.value && text.includes(job.decision.text.replace(/\s/g, ''));
      return {
        confirmed,
        ...(!confirmed && refusal.length
          ? { detail: '微信界面存在评论未发送提示，请核对当前评论' }
          : {}),
      };
    };
    commit.supportsBeforeClickCallback = true;
    return commit;
  }

  quotePreview(state: CuaAppState, job: CuaJob): CuaNode {
    const { nodes, input } = this.chat(state, job.rule.title);
    const remove = one(nodes, (n) => n.title === '删除引用消息', '没有唯一的微信引用框');
    const event = quoteEvent(job);
    if (state.nativeUi) {
      if (!state.nativeUi.hasRefer) {
        throw new Error('没有唯一的微信引用框');
      }
      if (!matchesNativeReferText(state.nativeUi.referText, event)) {
        throw new Error('微信引用框中的发言人或原文不一致');
      }
      return {
        role: 'AXGroup',
        title: state.nativeUi.referText.trim() || '引用消息',
      };
    }
    const typedEvent = event as { kind: string; local_type: number; text: string };
    const author =
      event.senderIdentity && event.senderIdentity.id === event.senderId
        ? event.senderIdentity.uiName || event.sender
        : event.sender;
    const isTextOrQuote =
      event.local_type === undefined || event.local_type === 1 || isQuote(typedEvent);
    const prefix = `引用 ${author} 的消息 : `;
    const expected = `${prefix}${messageBody(typedEvent)}`;
    return one(
      nodes,
      (n) =>
        n.role === 'AXGroup' &&
        (isTextOrQuote
          ? n.title === expected
          : typeof n.title === 'string' && n.title.startsWith(prefix)) &&
        Boolean(
          n.frame &&
          input.frame &&
          remove.frame &&
          n.frame.y >= input.frame.y &&
          n.frame.y <= remove.frame.y + remove.frame.height,
        ),
      '微信引用框中的发言人或原文不一致',
    );
  }

  verifyQuoteState(state: CuaAppState, job: CuaJob): CuaNode | undefined {
    if (job.decision.replyTo) return this.quotePreview(state, job);
    if (
      state.nativeUi?.hasRefer ||
      this.chat(state, job.rule.title).nodes.some((n) => n.title === '删除引用消息')
    ) {
      throw Error('出现了未选择的引用');
    }
    return undefined;
  }

  async ensureMainWindowFocused(
    state: CuaAppState,
    title: string,
    signal: AbortSignal,
  ): Promise<CuaAppState> {
    const w = state.info?.window;
    if (!w) return state;
    const windows = state.windows || [];
    if (windows.length === 0) return state;
    const mainWin = windows.find((win) => win.id === w.id);
    const otherFocused = windows.some((win) => win.id !== w.id && win.isFocused === true);
    const hasFocusFlag = windows.some((win) => typeof win.isFocused === 'boolean');
    const needsRaise =
      mainWin?.isFocused === false || otherFocused || (hasFocusFlag && !mainWin?.isFocused);
    if (!needsRaise) return state;
    const winNodes = flatten(state.accessibility?.nodes).filter(
      (n) => n.role === 'AXWindow' && Number.isInteger(n.index),
    );
    if (winNodes.length === 1) {
      await this.call(
        'axAction',
        { elementIndex: winNodes[0].index, windowId: w.id, action: 'AXRaise' },
        signal,
        true,
      );
      await this.pause(150, signal);
      state = await this.state(signal);
    } else {
      const { input } = this.chat(state, title);
      if (input.frame) {
        await this.clickFrame(input.frame, signal);
        await this.pause(150, signal);
        state = await this.state(signal);
      }
    }
    const refreshed = this.chat(state, title);
    if (refreshed.input.value || refreshed.nodes.some((n) => n.title === '删除引用消息')) {
      throw Error('聚焦微信主窗口后出现了草稿或引用，未覆盖');
    }
    return state;
  }

  async prepareQuote(job: CuaJob, state: CuaAppState, signal: AbortSignal): Promise<CuaAppState> {
    const event = quoteEvent(job);
    const typedEvent = event as { kind: string; local_type: number; text: string };
    if (event.local_type !== 1 && !isQuote(typedEvent)) {
      throw new QuoteUnavailableError('当前仅支持原生引用文字消息', {
        menuOpened: false,
        fallbackDetail: '当前仅支持原生引用文字消息，已取消引用并直接回复',
      });
    }
    state = await this.ensureMainWindowFocused(state, job.rule.title, signal);
    state = await this.focusInput(state, job.rule.title, signal);
    const body = messageBody(typedEvent);
    const { nodes } = this.chat(state, job.rule.title);
    const bubbles = nodes.filter(
      (n) =>
        n.identifier === 'chat_bubble_item_view' &&
        (n.title === body ||
          Boolean(n.title?.startsWith(body + '\n引用 ')) ||
          (isQuote(typedEvent) && Boolean(n.title?.startsWith(body + '\n')))),
    );
    if (bubbles.length !== 1) {
      throw new QuoteUnavailableError('无法唯一定位需要引用的原消息', {
        menuOpened: false,
        fallbackDetail: '无法唯一定位需要引用的原消息，已取消引用并直接回复',
      });
    }
    const bubble = bubbles[0];
    const list = one(nodes, (n) => n.identifier === 'chat_message_list', '找不到聊天消息列表');
    if (!this.inside(bubble.frame, list.frame)) {
      throw new QuoteUnavailableError('需要引用的消息没有完整显示', {
        menuOpened: false,
        fallbackDetail: '需要引用的消息没有完整显示，已取消引用并直接回复',
      });
    }
    const hits = await this.visibleText(state, body.slice(0, 4), bubble.frame, signal);
    const candidates = hits.filter(
      (m) => (m.confidence ?? 0) >= 0.85 && ocrText(body).startsWith(ocrText(m.text)),
    );
    if (candidates.length !== 1) {
      throw new QuoteUnavailableError('无法确定原消息气泡中的文字位置', {
        menuOpened: false,
        fallbackDetail: '原消息引用位置无法可靠识别，已取消引用并直接回复',
      });
    }
    const hit = candidates[0];
    const w = state.info?.window;
    if (!w) throw new Error('缺少微信窗口标识');
    const x = hit.rect.x + hit.rect.width / 2;
    const y = hit.rect.y + hit.rect.height / 2;
    const region: Rect = {
      x: Math.max(0, w.bounds.x + x - 220),
      y: Math.max(0, w.bounds.y + y - 400),
      width: 460,
      height: 800,
    };
    const scanMenu = async (): Promise<CuaOcrMatch[]> => {
      const found = (await this.call(
        'findText',
        {
          text: '',
          exact: false,
          ocrOnly: true,
          composited: true,
          windowId: w.id,
          region,
          limit: 60,
        },
        signal,
      )) as { matches?: CuaOcrMatch[] };
      return (found.matches || []).filter((m) => m.windowId === w.id);
    };
    let menu: CuaOcrMatch | undefined;
    let lastObserved = '空';
    let lastAmbiguous = false;
    for (let step = 0; step < 3; step++) {
      if (step === 0) {
        await this.call(
          'click',
          { x, y, windowId: w.id, coordinateSpace: 'window', strategy: 'coordinate', mouseButton: 'right' },
          signal,
          true,
        );
        await this.pause(250, signal);
      } else if (step === 1) {
        await this.pause(250, signal);
      } else {
        await this.call(
          'click',
          { x, y, windowId: w.id, coordinateSpace: 'window', strategy: 'coordinate', mouseButton: 'right' },
          signal,
          true,
        );
        await this.pause(300, signal);
      }
      const matches = await scanMenu();
      lastObserved = summarizeOcr(matches);
      const evaluated = evaluateQuoteMenu(matches);
      if (evaluated.match) {
        menu = evaluated.match;
        break;
      }
      lastAmbiguous = evaluated.ambiguous;
      if (evaluated.hasNeighbors) {
        break;
      }
    }
    if (!menu) {
      const reason = lastAmbiguous
        ? `找不到微信原生引用菜单（命中多项，OCR=${lastObserved}）`
        : `找不到微信原生引用菜单（OCR=${lastObserved}）`;
      throw new QuoteUnavailableError(reason, {
        menuOpened: true,
        clickedMenu: false,
        windowId: w.id,
        fallbackDetail: `${reason}，已取消引用并直接回复`,
      });
    }
    await this.call(
      'click',
      {
        x: menu.rect.x + menu.rect.width / 2,
        y: menu.rect.y + menu.rect.height / 2,
        windowId: w.id,
        coordinateSpace: 'window',
        strategy: 'coordinate',
      },
      signal,
      true,
    );
    let prepared: CuaAppState;
    try {
      await this.pause(200, signal);
      prepared = await this.state(signal);
      this.chat(prepared, job.rule.title);
    } catch (postClickError) {
      const message =
        postClickError instanceof Error ? postClickError.message : String(postClickError);
      let cleanedQuote = false;
      try {
        const cleanup = AbortSignal.timeout(20000);
        let current = await this.state(cleanup);
        let currentChat = this.chat(current, job.rule.title);
        if (current.info?.frontmostApp !== APP || currentChat.input.value) {
          throw Error('草稿已改变');
        }
        const removeButtons = currentChat.nodes.filter((n) => n.title === '删除引用消息');
        if (removeButtons.length === 1) {
          await this.clickFrame(removeButtons[0].frame, cleanup);
          await this.pause(150, cleanup);
          current = await this.state(cleanup);
          currentChat = this.chat(current, job.rule.title);
          if (
            currentChat.input.value ||
            currentChat.nodes.some((n) => n.title === '删除引用消息')
          ) {
            throw Error('引用尚未清理');
          }
          cleanedQuote = true;
        } else if (removeButtons.length > 1) {
          throw Error('无法唯一核对引用清理按钮');
        }
      } catch {
        throw markCleanupHandled(
          new Error(message + '；半成品草稿无法安全清理，请核对微信输入框', {
            cause: postClickError,
          }),
        );
      }
      if (cleanedQuote) {
        throw markCleanupHandled(
          new Error(message + '；已清理本次未发送的引用', { cause: postClickError }),
        );
      }
      throw markCleanupHandled(
        postClickError instanceof Error
          ? postClickError
          : new Error(message, { cause: postClickError }),
      );
    }
    try {
      this.quotePreview(prepared, job);
    } catch (previewError) {
      const reason = previewError instanceof Error ? previewError.message : String(previewError);
      throw new QuoteUnavailableError(reason, {
        menuOpened: true,
        clickedMenu: true,
        windowId: w.id,
        fallbackDetail: `${reason}，已取消引用并直接回复`,
      });
    }
    return prepared;
  }

  async cleanupOwnedDraft(
    job: CuaJob,
    options: {
      allowInput: (value: string) => boolean;
      shouldEscape?: (value: string) => boolean;
      cleanupTimeoutMs?: number;
      nativeUiSession?: string;
    },
  ): Promise<'cleaned' | 'already_clean'> {
    const cleanup = AbortSignal.timeout(options.cleanupTimeoutMs ?? 20000);
    const nativeUiSession = options.nativeUiSession;
    const readState = (): Promise<CuaAppState> =>
      nativeUiSession
        ? this.readNativeUiState(nativeUiSession, job.rule.title, cleanup)
        : this.state(cleanup);
    let current = await readState();
    let currentChat = this.chat(current, job.rule.title);
    const currentValue = currentChat.input.value ?? '';
    if (current.info?.frontmostApp !== APP || !options.allowInput(currentValue)) {
      throw Error('草稿已改变');
    }
    this.verifyQuoteState(current, job);
    if (!currentValue && !job.decision.replyTo) {
      return 'already_clean';
    }
    if (options.shouldEscape?.(currentValue)) {
      await this.call('pressKey', { key: 'Escape' }, cleanup, true);
      current = await readState();
      currentChat = this.chat(current, job.rule.title);
      const afterEscapeValue = currentChat.input.value ?? '';
      if (current.info?.frontmostApp !== APP || !options.allowInput(afterEscapeValue)) {
        throw Error('草稿已改变');
      }
      this.verifyQuoteState(current, job);
    }
    let after = current;
    let afterChat = currentChat;
    const valueBeforeDelete = currentChat.input.value ?? '';
    if (valueBeforeDelete) {
      if (!currentChat.input.states?.includes('focused')) {
        current = await this.focusInput(current, job.rule.title, cleanup);
        currentChat = this.chat(current, job.rule.title);
        const focusedValue = currentChat.input.value ?? '';
        if (!options.allowInput(focusedValue) || !currentChat.input.states?.includes('focused')) {
          throw Error('草稿焦点无法确认');
        }
      }
      await this.call('pressKey', { key: 'Cmd+a' }, cleanup, true);
      await this.call('pressKey', { key: 'Backspace' }, cleanup, true);
      after = await readState();
      afterChat = this.chat(after, job.rule.title);
      if (afterChat.input.value) throw Error('草稿清理未确认');
    }
    if (job.decision.replyTo) {
      this.quotePreview(after, job);
      if (nativeUiSession) {
        after = await this.clearNativeRefer(
          nativeUiSession,
          job.rule.title,
          after.nativeUi?.referCloseRect,
          cleanup,
        );
      } else {
        await this.clickFrame(
          one(afterChat.nodes, (n) => n.title === '删除引用消息', '无法核对旧草稿引用').frame,
          cleanup,
        );
        after = await readState();
      }
      afterChat = this.chat(after, job.rule.title);
    }
    if (
      afterChat.input.value ||
      afterChat.nodes.some((n) => n.title === '删除引用消息') ||
      after.nativeUi?.hasRefer
    ) {
      throw Error('草稿或引用尚未清理');
    }
    return 'cleaned';
  }

  async focusInput(state: CuaAppState, title: string, signal: AbortSignal): Promise<CuaAppState> {
    if (state.nativeUi && this.nativeUi) {
      const expectedSession = state.nativeUi.session;
      const expectedValue = this.chat(state, title).input.value ?? '';
      if (state.info?.frontmostApp !== APP) {
        await this.state(signal, {}, true);
      }
      const res = await this.nativeUi(
        { action: 'focus_input', expectedSession },
        signal,
      );
      if (!res.ok) {
        throw this.formatNativeUiError('微信原生界面聚焦输入框失败', res);
      }
      if (res.sessionWxid !== expectedSession || !res.inputVisible) {
        throw Error('输入框焦点或内容发生变化');
      }
      if (res.draftText !== expectedValue) {
        throw Error('激活微信时输入内容已改变');
      }
      if (res.inputRect) {
        await this.clickFrame(res.inputRect, signal);
      }
      const current = await this.readNativeUiState(expectedSession, title, signal);
      const after = this.chat(current, title).input;
      if (
        current.info?.frontmostApp !== APP ||
        (after.value ?? '') !== expectedValue ||
        !after.states?.includes('focused')
      ) {
        throw Error('输入框焦点或内容发生变化');
      }
      return current;
    }
    let input = this.chat(state, title).input;
    if (state.info?.frontmostApp !== APP) {
      const value = input.value;
      await this.clickFrame(input.frame, signal);
      state = await this.state(signal);
      input = this.chat(state, title).input;
      if (input.value !== value) throw Error('激活微信时输入内容已改变');
    }
    if (Number.isInteger(input.index)) {
      await this.call(
        'axFocus',
        { elementIndex: input.index, windowId: state.info?.window?.id },
        signal,
        true,
      );
    } else {
      await this.clickFrame(input.frame, signal);
    }
    const current = await this.state(signal);
    const after = this.chat(current, title).input;
    if (
      current.info?.frontmostApp !== APP ||
      after.value !== input.value ||
      !after.states?.includes('focused')
    ) {
      throw Error('输入框焦点或内容发生变化');
    }
    return current;
  }

  async finishCopy(state: CuaAppState, job: CuaJob, signal: AbortSignal): Promise<void> {
    if (state.nativeUi) {
      await this.call('pressKey', { key: 'Right' }, signal, true);
      return;
    }
    if (jobMentions(job).length > 0) {
      state = await this.focusInput(state, job.rule.title, signal);
      const input = this.chat(state, job.rule.title).input;
      if (!Number.isInteger(input.index)) throw Error('无法定位原生 @ 输入框光标');
      await this.call(
        'axSet',
        {
          elementIndex: input.index,
          windowId: state.info?.window?.id,
          attribute: 'AXSelectedTextRange',
          value: { location: (input.value ?? '').length, length: 0 },
        },
        signal,
        true,
      );
    } else {
      await this.call('pressKey', { key: 'Right' }, signal, true);
    }
  }

  async selectMention(
    job: CuaJob,
    state: CuaAppState,
    signal: AbortSignal,
    mentionOverride?: CuaMention,
    axPrefixSoFar = '',
  ): Promise<CuaAppState> {
    const mention = mentionOverride ?? job.mention;
    if (!mention) throw Error('原生 @ 缺少可核对的成员身份');
    const query = mentionSearchQuery(mention.name);
    const typed = axPrefixSoFar + '@' + query;
    const norm = (text?: string): string => (text || '').normalize('NFKC').replace(/\s/g, '');
    const targetName = norm(mention.name);
    let chat = this.chat(state, job.rule.title);
    if (chat.input.value !== typed) throw Error('@ 成员搜索内容已改变');
    let clickedCandidate = false;
    try {
      const w = state.info?.window;
      const f = chat.input.frame;
      if (!w || !f) throw Error('无法唯一核对微信 @ 成员菜单');
      const x = Math.max(w.bounds.x, f.x - 8);
      const maxWidth = Math.min(
        axPrefixSoFar ? Math.max(420, f.width + 16) : 420,
        Math.max(0, w.bounds.x + w.bounds.width - x),
      );
      const initialWidth = axPrefixSoFar
        ? maxWidth
        : Math.min(
            maxWidth,
            mention.name.length <= 4 ? 100 : Math.max(100, mention.name.length * 32 + 40),
          );
      const retryWidth = axPrefixSoFar
        ? maxWidth
        : Math.min(maxWidth, Math.max(initialWidth, mention.name.length * 36 + 80));
      const wideRetryWidth = axPrefixSoFar
        ? maxWidth
        : Math.min(maxWidth, Math.max(retryWidth, 260));
      let choice: CuaOcrMatch | undefined;
      let lastObserved: string[] = [];
      for (let attempt = 0; attempt < 3; attempt++) {
        if (attempt > 0) {
          await this.pause(attempt === 1 ? 200 : 250, signal);
          state = await this.state(signal);
          chat = this.chat(state, job.rule.title);
          if (
            chat.input.value !== typed ||
            JSON.stringify(state.info?.window?.bounds) !== JSON.stringify(w.bounds)
          ) {
            throw Error('@ 菜单或输入已改变');
          }
        }
        const scanHeight = attempt === 0 ? 70 : attempt === 1 ? 130 : 220;
        const scanWidth = attempt === 0 ? initialWidth : attempt === 1 ? retryWidth : wideRetryWidth;
        const y = Math.max(w.bounds.y, f.y - scanHeight);
        const height = Math.max(0, f.y - y);
        const band: Rect = { x, y, width: scanWidth, height };
        const bounds: Rect = {
          x: band.x - 2,
          y: band.y - 2,
          width: band.width + 4,
          height: band.height + 4,
        };
        const inBand = (matches?: CuaOcrMatch[]): CuaOcrMatch[] =>
          (matches || []).filter(
            (m) =>
              m.windowId === w.id &&
              (m.confidence ?? 0) >= 0.5 &&
              this.inside(
                { ...m.rect, x: m.rect.x + w.bounds.x, y: m.rect.y + w.bounds.y },
                bounds,
              ),
          );
        const isEllipsizedPrefix = (raw?: string): boolean => {
          const text = norm(raw);
          if (!text) return false;
          const stripped = text.replace(/(?:\u2026|\.{2,3})$/, '');
          return (
            stripped.length < text.length &&
            stripped.length >= 4 &&
            targetName.length > stripped.length &&
            targetName.startsWith(stripped)
          );
        };
        const matchInBand = (matches?: CuaOcrMatch[]): CuaOcrMatch[] => {
          const inside = inBand(matches);
          const observed = inside.map((m) => String(m.text || '').trim()).filter(Boolean);
          if (observed.length > 0) lastObserved = observed.slice(0, 6);
          const exact = inside.filter((m) => norm(m.text) === targetName);
          if (exact.length > 0) return exact;
          return inside.filter((m) => isEllipsizedPrefix(m.text));
        };
        let found = (await this.call(
          'findText',
          {
            text: mention.name,
            exact: false,
            ocrOnly: true,
            composited: true,
            windowId: w.id,
            region: band,
            limit: 20,
          },
          signal,
        )) as { matches?: CuaOcrMatch[] };
        let matches = matchInBand(found.matches);
        if (matches.length === 0 && attempt >= 1) {
          found = (await this.call(
            'findText',
            {
              text: '',
              exact: false,
              ocrOnly: true,
              composited: true,
              windowId: w.id,
              region: band,
              limit: 20,
            },
            signal,
          )) as { matches?: CuaOcrMatch[] };
          matches = matchInBand(found.matches);
        }
        if (matches.length === 1) {
          choice = matches[0];
          break;
        }
        if (matches.length > 1) {
          throw Error(`无法唯一核对微信 @ 成员菜单（命中 ${matches.length} 项：${matches.map((m) => m.text).join(' | ')}）`);
        }
      }
      if (!choice) {
        const diag = lastObserved.length > 0 ? lastObserved.join(' | ') : '空';
        throw Error(`无法唯一核对微信 @ 成员菜单（OCR=${diag}）`);
      }
      const checked = await this.state(signal);
      if (
        this.chat(checked, job.rule.title).input.value !== typed ||
        JSON.stringify(checked.info?.window?.bounds) !== JSON.stringify(w.bounds)
      ) {
        throw Error('@ 菜单或输入已改变');
      }
      this.verifyQuoteState(checked, job);
      clickedCandidate = true;
      await this.call(
        'click',
        {
          x: choice.rect.x + choice.rect.width / 2,
          y: choice.rect.y + choice.rect.height / 2,
          windowId: w.id,
          coordinateSpace: 'window',
          strategy: 'coordinate',
        },
        signal,
        true,
      );
      await this.pause(MENTION_POST_CLICK_PAUSE_MS, signal);
      state = await this.state(signal);
      chat = this.chat(state, job.rule.title);
      let val = chat.input.value ?? '';
      if (!isInsertedMentionValue(val, axPrefixSoFar) && val === typed) {
        await this.pause(MENTION_POST_CLICK_PAUSE_MS, signal);
        state = await this.state(signal);
        chat = this.chat(state, job.rule.title);
        val = chat.input.value ?? '';
      }
      if (!isInsertedMentionValue(val, axPrefixSoFar)) {
        throw Error('微信没有插入原生 @ 成员对象');
      }
      return state;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      try {
        await this.cleanupOwnedDraft(job, {
          allowInput: (value) =>
            value === typed ||
            (clickedCandidate && isInsertedMentionValue(value, axPrefixSoFar)) ||
            (axPrefixSoFar !== '' && value === axPrefixSoFar),
          shouldEscape: (value) =>
            value.startsWith(axPrefixSoFar) && value.slice(axPrefixSoFar.length).startsWith('@'),
        });
      } catch {
        throw markCleanupHandled(
          new Error(message + '；半成品草稿无法安全清理，请核对微信输入框', { cause: error }),
          { mentionId: mention.id },
        );
      }
      throw markCleanupHandled(
        new Error(message + '；已清理本次未发送的 @ 查询和引用', { cause: error }),
        { mentionId: mention.id },
      );
    }
  }

  async prepareMention(job: CuaJob, signal: AbortSignal): Promise<CuaJob> {
    const mentions = jobMentions(job);
    if (!mentions.length) return job;
    const target = quoteEvent(job);
    const resolvedNames: string[][] = mentions.map((mention) => {
      if (!mention?.id || !mention?.name) {
        throw Error('原生 @ 缺少可核对的成员身份');
      }
      const isSender = mention.id === target.senderId && target.senderIdentity?.id === target.senderId;
      if (isSender) {
        const identity = target.senderIdentity!;
        if (!identity.uniqueUiName || identity.uiName !== mention.name) {
          throw Error('原生 @ 缺少可核对的成员身份');
        }
        return [identity.groupNickname, identity.nickname, identity.uiName].filter(
          (n): n is string => Boolean(n),
        );
      }
      if (!mention.uniqueUiName) {
        throw Error('原生 @ 缺少可核对的成员身份');
      }
      return [mention.groupNickname, mention.nickname, mention.name].filter(
        (n): n is string => Boolean(n),
      );
    });
    let axPrefixSoFar = '';
    let copiedPrefixSoFar = '';
    for (let i = 0; i < mentions.length; i++) {
      const mention = mentions[i];
      const names = resolvedNames[i];
      const query = mentionSearchQuery(mention.name);
      const typed = axPrefixSoFar + '@' + query;
      let state: CuaAppState;
      let chat: { nodes: CuaNode[]; input: CuaNode };
      let startedTyping = false;
      try {
        state = await this.state(signal);
        chat = this.chat(state, job.rule.title);
        if ((chat.input.value ?? '') !== axPrefixSoFar || !chat.input.states?.includes('focused')) {
          throw Error('@ 前输入框已改变');
        }
        this.verifyQuoteState(state, job);
        if (i > 0) {
          await this.pause(120, signal);
        }
        startedTyping = true;
        await this.call('pressKey', { key: 'Shift+2' }, signal, true);
        await this.pause(80, signal);
        await this.call('typeText', { text: query }, signal, true);
        await this.pause(250, signal);
        state = await this.state(signal);
        chat = this.chat(state, job.rule.title);
        if (chat.input.value !== typed || !chat.input.states?.includes('focused')) {
          throw Error('@ 成员搜索内容已改变');
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!startedTyping && !axPrefixSoFar && !job.decision.replyTo) {
          throw error;
        }
        let outcome: 'cleaned' | 'already_clean';
        try {
          outcome = await this.cleanupOwnedDraft(job, {
            allowInput: (value) =>
              value === axPrefixSoFar ||
              (startedTyping && (value === axPrefixSoFar + '@' || value === typed)),
            shouldEscape: (value) =>
              startedTyping &&
              value.startsWith(axPrefixSoFar) &&
              value.slice(axPrefixSoFar.length).startsWith('@'),
          });
        } catch {
          throw markCleanupHandled(
            new Error(message + '；半成品草稿无法安全清理，请核对微信输入框', { cause: error }),
            { mentionId: mention.id },
          );
        }
        if (outcome === 'already_clean') {
          throw markCleanupHandled(
            error instanceof Error ? error : new Error(message, { cause: error }),
            { mentionId: mention.id },
          );
        }
        throw markCleanupHandled(
          new Error(message + '；已清理本次未发送的 @ 查询和引用', { cause: error }),
          { mentionId: mention.id },
        );
      }
      state = await this.selectMention(job, state, signal, mention, axPrefixSoFar);
      chat = this.chat(state, job.rule.title);
      const axPrefix = chat.input.value ?? '';
      let copiedText = '';
      try {
        const saved = await this.pasteboard({ action: 'snapshot' }, signal);
        try {
          await this.focusInput(state, job.rule.title, signal);
          await this.call('pressKey', { key: 'Cmd+a' }, signal, true);
          await this.call('pressKey', { key: 'Cmd+c' }, signal, true);
          const copied = await this.pasteboard({ action: 'read' }, signal);
          copiedText = copied.text ?? '';
          const after = this.chat(await this.state(signal), job.rule.title).input;
          const segment = copiedText.startsWith(copiedPrefixSoFar)
            ? copiedText.slice(copiedPrefixSoFar.length)
            : '';
          if (
            copied.count === saved.count ||
            !copiedText.startsWith(copiedPrefixSoFar) ||
            !names.some(
              (n) =>
                segment === `\u2005@${n}\u2005` ||
                segment === `@${n}\u2005` ||
                segment === `@${n} `,
            ) ||
            after.value !== axPrefix ||
            !after.states?.includes('focused')
          ) {
            throw Error('原生 @ 名称或成员对象不一致');
          }
          await this.finishCopy(await this.state(signal), job, signal);
        } finally {
          await this.pasteboard({ action: 'restore', items: saved.items ?? [] });
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        try {
          await this.cleanupOwnedDraft(job, {
            allowInput: (value) => value === axPrefix,
          });
        } catch {
          throw markCleanupHandled(
            new Error(message + '；半成品草稿无法安全清理，请核对微信输入框', { cause: error }),
            { mentionId: mention.id },
          );
        }
        throw markCleanupHandled(
          new Error(message + '；已清理本次未发送的 @ 查询和引用', { cause: error }),
          { mentionId: mention.id },
        );
      }
      axPrefixSoFar = axPrefix;
      copiedPrefixSoFar = copiedText;
    }
    return {
      ...job,
      inputText: copiedPrefixSoFar + job.decision.text,
      mentionProof: { axPrefix: axPrefixSoFar },
    };
  }

  async verifyInput(
    job: CuaJob,
    signal: AbortSignal,
    nativeUiSession?: string,
  ): Promise<CuaAppState> {
    const readState = (): Promise<CuaAppState> =>
      nativeUiSession
        ? this.readNativeUiState(nativeUiSession, job.rule.title, signal)
        : this.state(signal);
    let state = await readState();
    const { input } = this.chat(state, job.rule.title);
    const text = job.inputText || job.decision.text;
    const hasMentions = jobMentions(job).length > 0;
    if (state.info?.frontmostApp !== APP) throw new Error('核对输入时微信不在前台');
    if (input.value === text && !hasMentions) return state;
    if (hasMentions && (!job.mentionProof || !input.value?.startsWith(job.mentionProof.axPrefix))) {
      throw Error('原生 @ 成员对象已改变');
    }
    if (!input.value?.includes('\uFFFC')) {
      throw new Error('微信输入内容与回复不一致，未点击发送');
    }
    const saved = await this.pasteboard({ action: 'snapshot' }, signal);
    try {
      if (nativeUiSession) {
        if (!input.states?.includes('focused')) {
          state = await this.focusInput(state, job.rule.title, signal);
          const focused = this.chat(state, job.rule.title).input;
          if (focused.value !== input.value || !focused.states?.includes('focused')) {
            throw new Error('核对表情前输入框发生变化');
          }
        }
      } else {
        await this.focusInput(state, job.rule.title, signal);
        const focused = this.chat(await readState(), job.rule.title).input;
        if (focused.value !== input.value || !focused.states?.includes('focused')) {
          throw new Error('核对表情前输入框发生变化');
        }
      }
      await this.call('pressKey', { key: 'Cmd+a' }, signal, true);
      await this.call('pressKey', { key: 'Cmd+c' }, signal, true);
      const copied = await this.pasteboard({ action: 'read' }, signal);
      state = await readState();
      const after = this.chat(state, job.rule.title).input;
      if (
        state.info?.frontmostApp !== APP ||
        after.value !== input.value ||
        !after.states?.includes('focused')
      ) {
        throw new Error('核对表情时输入框发生变化');
      }
      await this.finishCopy(state, job, signal);
      if (copied.count === saved.count || copied.text !== text) {
        throw new Error('微信输入内容（含表情）与回复不一致，未点击发送');
      }
      return nativeUiSession ? state : await readState();
    } finally {
      await this.pasteboard({ action: 'restore', items: saved.items ?? [] });
    }
  }

  async verifyNativeMentions(
    state: CuaAppState,
    job: CuaJob,
    expectedPublicNames: string[],
    signal: AbortSignal,
    nativeUiSession?: string,
  ): Promise<{ state: CuaAppState; axPrefix: string; copiedText: string }> {
    const activeNativeUiSession = nativeUiSession ?? state.nativeUi?.session;
    const readState = (): Promise<CuaAppState> =>
      activeNativeUiSession
        ? this.readNativeUiState(activeNativeUiSession, job.rule.title, signal)
        : this.state(signal);
    const chat = this.chat(state, job.rule.title);
    const axPrefix = chat.input.value ?? '';
    if (!matchesInsertedMentionsAxValue(axPrefix, expectedPublicNames.length)) {
      throw new Error('微信原生 @ 未插入预期的成员对象');
    }
    const saved = await this.pasteboard({ action: 'snapshot' }, signal);
    try {
      if (!activeNativeUiSession || !chat.input.states?.includes('focused')) {
        state = await this.focusInput(state, job.rule.title, signal);
      }
      await this.call('pressKey', { key: 'Cmd+a' }, signal, true);
      await this.call('pressKey', { key: 'Cmd+c' }, signal, true);
      const copied = await this.pasteboard({ action: 'read' }, signal);
      const copiedText = copied.text ?? '';
      const refreshed = await readState();
      const after = this.chat(refreshed, job.rule.title).input;
      if (
        copied.count === saved.count ||
        !matchesNativeMentionCopiedText(copiedText, expectedPublicNames) ||
        after.value !== axPrefix ||
        !after.states?.includes('focused')
      ) {
        throw new Error('原生 @ 名称或成员对象不一致');
      }
      await this.finishCopy(refreshed, job, signal);
      let finalState = await readState();
      if (
        activeNativeUiSession &&
        !this.chat(finalState, job.rule.title).input.states?.includes('focused')
      ) {
        finalState = await this.focusInput(finalState, job.rule.title, signal);
      }
      return {
        state: finalState,
        axPrefix,
        copiedText,
      };
    } finally {
      await this.pasteboard({ action: 'restore', items: saved.items ?? [] });
    }
  }

  async cleanupNativeDraft(
    job: CuaJob,
    options: {
      clearInput: boolean;
      clearQuote: boolean;
      expectedMentionCount: number;
      nativeUiSession?: string;
    },
  ): Promise<'cleaned' | 'already_clean'> {
    const cleanup = AbortSignal.timeout(20000);
    const nativeUiSession = options.nativeUiSession;
    const readState = (): Promise<CuaAppState> =>
      nativeUiSession
        ? this.readNativeUiState(nativeUiSession, job.rule.title, cleanup)
        : this.state(cleanup);
    let current = await readState();
    let currentChat = this.chat(current, job.rule.title);
    const currentValue = currentChat.input.value ?? '';
    const hasRemove =
      Boolean(current.nativeUi?.hasRefer) ||
      currentChat.nodes.some((n) => n.title === '删除引用消息');
    if (current.info?.frontmostApp !== APP) {
      throw new Error('草稿已改变');
    }
    if (
      currentValue &&
      (!options.clearInput || !matchesInsertedMentionsAxValue(currentValue, options.expectedMentionCount))
    ) {
      throw new Error('草稿已改变');
    }
    if (!currentValue && !hasRemove) {
      return 'already_clean';
    }
    if (currentValue) {
      if (!currentChat.input.states?.includes('focused')) {
        current = await this.focusInput(current, job.rule.title, cleanup);
        currentChat = this.chat(current, job.rule.title);
      }
      await this.call('pressKey', { key: 'Cmd+a' }, cleanup, true);
      await this.call('pressKey', { key: 'Backspace' }, cleanup, true);
      current = await readState();
      currentChat = this.chat(current, job.rule.title);
      if (currentChat.input.value) throw new Error('草稿清理未确认');
    }
    if (hasRemove) {
      if (!options.clearQuote) {
        throw new Error('出现了未选择的引用');
      }
      if (nativeUiSession) {
        current = await this.clearNativeRefer(
          nativeUiSession,
          job.rule.title,
          current.nativeUi?.referCloseRect,
          cleanup,
        );
      } else {
        const removeButtons = currentChat.nodes.filter((n) => n.title === '删除引用消息');
        if (removeButtons.length !== 1) {
          throw new Error('无法唯一核对引用清理按钮');
        }
        await this.clickFrame(removeButtons[0].frame, cleanup);
        await this.pause(150, cleanup);
        current = await readState();
      }
      currentChat = this.chat(current, job.rule.title);
    }
    if (
      currentChat.input.value ||
      currentChat.nodes.some((n) => n.title === '删除引用消息') ||
      current.nativeUi?.hasRefer
    ) {
      throw new Error('草稿或引用尚未清理');
    }
    return 'cleaned';
  }

  async prepare(
    job: CuaJob,
    signal: AbortSignal,
    options?: CuaPrepareOptions,
  ): Promise<PreparedCommit> {
    if (job.event.kind === 'sns') return this.prepareMoment(job, signal);
    let state = await this.openChat(job.rule, signal);
    const nativeUiSession = state.nativeUi?.session;
    const { input } = this.chat(state, job.rule.title);
    if (input.value || flatten(state.accessibility?.nodes).some((n) => n.title === '删除引用消息')) {
      throw new Error('目标会话中已有草稿或引用，未覆盖');
    }
    const qEvent = quoteEvent(job);
    const session = (nativeUiSession || qEvent.session || job.event.session || job.rule.sourceId || '').trim();
    if (job.decision.replyTo === 'current' && (qEvent.recalled || qEvent.local_type === 10000)) {
      job = dropReplyTo(job, '原消息已撤回，已取消引用并直接回复');
    }
    const triggerVisible = nativeUiSession ? false : hasTrigger(state, qEvent);
    const quoteServerId =
      job.decision.replyTo === 'current' && isValidServerId(qEvent.serverId)
        ? qEvent.serverId.trim()
        : undefined;
    const canNativeQuote = Boolean(
      this.nativeCompose && session && quoteServerId && isNativeQuotableEvent(qEvent),
    );
    const requestedMentions = jobMentions(job);
    const nativeMentionTargets: Array<{ mention: CuaMention; publicName: string }> = [];
    if (this.nativeCompose && session && requestedMentions.length > 0) {
      const retainedMentions: CuaMention[] = [];
      let droppedMissingPublicName = false;
      for (const mention of requestedMentions) {
        if (!mention.id || isNotifyAllMention(mention.id)) {
          continue;
        }
        const publicName = resolvePublicMentionName(mention);
        if (!publicName) {
          droppedMissingPublicName = true;
          continue;
        }
        retainedMentions.push({ ...mention, publicMentionName: publicName });
        nativeMentionTargets.push({ mention, publicName });
      }
      if (droppedMissingPublicName) {
        job = {
          ...appendDeliveryDetail(job, '群成员缺少公开昵称，已跳过原生 @'),
          mentions: retainedMentions,
          mention: retainedMentions[0] ?? null,
        };
      }
    }
    const canNativeMentions = Boolean(
      this.nativeCompose && session && nativeMentionTargets.length > 0,
    );
    if (nativeUiSession) {
      if (job.decision.replyTo === 'current' && !canNativeQuote) {
        job = dropReplyTo(
          job,
          this.hasNativeCompose()
            ? '当前消息缺少原生引用条件，已取消引用并直接回复'
            : '微信无障碍不可用，已取消引用并直接回复',
        );
      }
      if (!canNativeMentions && jobMentions(job).length > 0) {
        job = {
          ...appendDeliveryDetail(
            job,
            this.hasNativeCompose()
              ? '群成员缺少原生 @ 条件，已跳过原生 @ 并直接回复'
              : '微信无障碍不可用，已跳过原生 @ 并直接回复',
          ),
          mentions: [],
          mention: null,
        };
      }
    } else if (!triggerVisible && !canNativeQuote) {
      const { replyTo, ...decision } = job.decision;
      const note = replyTo
        ? '当前会话未显示触发原消息，已取消引用并直接回复'
        : '当前会话未显示触发原消息，已直接回复';
      job = {
        ...job,
        decision,
        deliveryDetail: [job.deliveryDetail, note].filter(Boolean).join('；'),
      };
    }
    let quoteAttached = false;
    let nativeQuoteApplied = false;
    let nativeMentionsApplied = false;
    if (canNativeQuote || canNativeMentions) {
      if (!nativeUiSession) {
        state = await this.ensureMainWindowFocused(state, job.rule.title, signal);
      }
      state = await this.focusInput(state, job.rule.title, signal);
      const preNative = this.chat(state, job.rule.title);
      if (
        preNative.input.value ||
        !preNative.input.states?.includes('focused') ||
        preNative.nodes.some((n) => n.title === '删除引用消息') ||
        state.nativeUi?.hasRefer
      ) {
        throw new Error('目标输入框未取得焦点或已有内容');
      }
      let tryQuote = canNativeQuote;
      const tryMentions = canNativeMentions;
      let nativeResult = await this.nativeCompose!(
        {
          session,
          ...(tryQuote ? { quoteServerId } : {}),
          ...(tryMentions
            ? {
                mentions: nativeMentionTargets.map(({ mention, publicName }) => ({
                  wxid: mention.id,
                  name: publicName,
                })),
              }
            : {}),
        },
        signal,
      );
      if (!nativeResult.ok && nativeResult.code === 'quote_not_found' && tryQuote) {
        job = dropReplyTo(job, '原消息未在微信本地库找到，已取消引用并直接回复');
        tryQuote = false;
        if (tryMentions) {
          nativeResult = await this.nativeCompose!(
            {
              session,
              mentions: nativeMentionTargets.map(({ mention, publicName }) => ({
                wxid: mention.id,
                name: publicName,
              })),
            },
            signal,
          );
        } else {
          nativeResult = { ok: true, code: 'ok', quoteApplied: false, mentionsApplied: 0 };
        }
      }
      if (!nativeResult.ok && shouldFallbackToOcr(nativeResult.code)) {
        if (nativeUiSession) {
          if (job.decision.replyTo === 'current') {
            job = dropReplyTo(job, '微信原生引用不可用，已取消引用并直接回复');
          }
          if (jobMentions(job).length > 0) {
            job = {
              ...appendDeliveryDetail(job, '微信原生 @ 不可用，已跳过原生 @ 并直接回复'),
              mentions: [],
              mention: null,
            };
          }
        } else {
          if (job.decision.replyTo === 'current') {
            if (!triggerVisible) {
              job = dropReplyTo(job, '当前会话未显示触发原消息，已取消引用并直接回复');
            } else if (job.quoteUnique === false) {
              job = dropReplyTo(job, '原文在本会话重复，已取消引用并直接回复');
            }
          }
          const fallbackMentions = jobMentions(job);
          if (fallbackMentions.length > 0) {
            const uniqueOnly = fallbackMentions.filter((m) => m.uniqueUiName === true);
            if (uniqueOnly.length < fallbackMentions.length) {
              job = {
                ...appendDeliveryDetail(job, '群内存在重名显示名，已跳过重名成员的原生 @'),
                mentions: uniqueOnly,
                mention: uniqueOnly[0] ?? null,
              };
            }
          }
        }
      } else if (!nativeResult.ok) {
        const message = `微信原生编辑失败（${nativeResult.code}${nativeResult.detail ? `：${nativeResult.detail}` : ''}）`;
        if (nativeResult.quoteApplied || nativeResult.mentionsApplied > 0) {
          try {
            await this.cleanupNativeDraft(job, {
              clearInput: nativeResult.mentionsApplied > 0,
              clearQuote: nativeResult.quoteApplied,
              expectedMentionCount: nativeResult.mentionsApplied,
              nativeUiSession,
            });
          } catch {
            throw markCleanupHandled(
              new Error(message + '；半成品草稿无法安全清理，请核对微信输入框'),
            );
          }
          throw markCleanupHandled(new Error(message + '；已清理本次未发送的草稿和引用'));
        }
        throw new Error(message);
      } else {
        if (
          (tryQuote && !nativeResult.quoteApplied) ||
          (tryMentions && nativeResult.mentionsApplied !== nativeMentionTargets.length)
        ) {
          const message = '微信原生引用或 @ 返回结果不完整';
          if (nativeResult.quoteApplied || nativeResult.mentionsApplied > 0) {
            try {
              await this.cleanupNativeDraft(job, {
                clearInput: nativeResult.mentionsApplied > 0,
                clearQuote: nativeResult.quoteApplied,
                expectedMentionCount: nativeResult.mentionsApplied,
                nativeUiSession,
              });
            } catch {
              throw markCleanupHandled(
                new Error(message + '；半成品草稿无法安全清理，请核对微信输入框'),
              );
            }
            throw markCleanupHandled(new Error(message + '；已清理本次未发送的草稿和引用'));
          }
          throw new Error(message);
        }
        if (nativeResult.quoteApplied || nativeResult.mentionsApplied > 0) {
          await this.pause(150, signal);
          state = nativeUiSession
            ? await this.readNativeUiState(nativeUiSession, job.rule.title, signal)
            : await this.state(signal);
          try {
            if (nativeResult.quoteApplied) {
              quoteAttached = true;
              nativeQuoteApplied = true;
              this.verifyQuoteState(state, job);
            }
            if (nativeResult.mentionsApplied > 0) {
              const verified = await this.verifyNativeMentions(
                state,
                job,
                nativeMentionTargets.map(({ publicName }) => publicName),
                signal,
                nativeUiSession,
              );
              state = verified.state;
              nativeMentionsApplied = true;
              job = {
                ...job,
                inputText: verified.copiedText + job.decision.text,
                mentionProof: { axPrefix: verified.axPrefix },
              };
            }
          } catch (verifyError) {
            const message =
              verifyError instanceof Error ? verifyError.message : String(verifyError);
            try {
              await this.cleanupNativeDraft(job, {
                clearInput: nativeResult.mentionsApplied > 0,
                clearQuote: nativeResult.quoteApplied,
                expectedMentionCount: nativeResult.mentionsApplied,
                nativeUiSession,
              });
            } catch {
              throw markCleanupHandled(
                new Error(message + '；半成品草稿无法安全清理，请核对微信输入框', {
                  cause: verifyError,
                }),
              );
            }
            throw markCleanupHandled(
              new Error(message + '；已清理本次未发送的草稿和引用', { cause: verifyError }),
            );
          }
        }
      }
    }
    if (!nativeUiSession && job.decision.replyTo === 'current' && !nativeQuoteApplied) {
      try {
        state = await this.prepareQuote(job, state, signal);
        quoteAttached = true;
      } catch (error) {
        if (!(error instanceof QuoteUnavailableError)) throw error;
        signal.throwIfAborted();
        if (error.menuOpened) {
          await this.call(
            'pressKey',
            { key: 'Escape', ...(error.windowId ? { windowId: error.windowId } : {}) },
            signal,
            true,
          );
          await this.pause(150, signal);
          state = await this.state(signal);
          let checked = this.chat(state, job.rule.title);
          if (checked.input.value) {
            throw Error('引用失败清理前出现了草稿或引用，未覆盖');
          }
          const removeButtons = checked.nodes.filter((n) => n.title === '删除引用消息');
          if (removeButtons.length > 0) {
            if (!error.clickedMenu) {
              throw Error('引用失败清理前出现了草稿或引用，未覆盖');
            }
            if (removeButtons.length !== 1) {
              throw Error('引用失败后无法唯一清理错误引用，未覆盖');
            }
            await this.clickFrame(removeButtons[0].frame, signal);
            await this.pause(150, signal);
            state = await this.state(signal);
            checked = this.chat(state, job.rule.title);
            if (checked.input.value || checked.nodes.some((n) => n.title === '删除引用消息')) {
              throw Error('引用失败后未能安全清理错误引用，未覆盖');
            }
          }
          await this.clickFrame(checked.input.frame, signal);
          await this.pause(100, signal);
          state = await this.state(signal);
          checked = this.chat(state, job.rule.title);
          if (checked.input.value || checked.nodes.some((n) => n.title === '删除引用消息')) {
            throw Error('引用失败清理后出现了草稿或引用，未覆盖');
          }
        } else {
          state = await this.state(signal);
          const checked = this.chat(state, job.rule.title);
          if (checked.input.value || checked.nodes.some((n) => n.title === '删除引用消息')) {
            throw Error('引用定位失败后出现了草稿或引用，未覆盖');
          }
        }
        const { replyTo: _removedReplyTo, ...decision } = job.decision;
        job = {
          ...job,
          decision,
          deliveryDetail: [job.deliveryDetail, error.fallbackDetail].filter(Boolean).join('；'),
        };
      }
    }
    let typedBody = false;
    try {
      if (nativeMentionsApplied) {
        if (nativeUiSession && !this.chat(state, job.rule.title).input.states?.includes('focused')) {
          state = await this.focusInput(state, job.rule.title, signal);
        }
        const expectedAxPrefix = job.mentionProof?.axPrefix ?? '';
        const focused = this.chat(state, job.rule.title).input;
        if (focused.value !== expectedAxPrefix || !focused.states?.includes('focused')) {
          throw new Error('目标输入框未取得焦点或已有内容');
        }
      } else if (nativeUiSession) {
        state = await this.focusInput(state, job.rule.title, signal);
        const focused = this.chat(state, job.rule.title).input;
        if (focused.value || !focused.states?.includes('focused')) {
          throw new Error('目标输入框未取得焦点或已有内容');
        }
      } else {
        await this.focusInput(state, job.rule.title, signal);
        const focused = this.chat(await this.state(signal), job.rule.title).input;
        if (focused.value || !focused.states?.includes('focused')) {
          throw new Error('目标输入框未取得焦点或已有内容');
        }
        if (jobMentions(job).length > 0) job = await this.prepareMention(job, signal);
      }
      typedBody = true;
      await this.call('typeText', { text: job.decision.text }, signal, true);
      return await this.preparedReply(job, signal, {
        nativeUiSession,
        beforeClickSend: options?.beforeClickSend,
      });
    } catch (error) {
      if (isCleanupHandled(error)) throw error;
      const axPrefix = job.mentionProof?.axPrefix ?? '';
      if (!quoteAttached && !axPrefix && !typedBody) throw error;
      const message = error instanceof Error ? error.message : String(error);
      let outcome: 'cleaned' | 'already_clean';
      try {
        outcome = await this.cleanupOwnedDraft(job, {
          allowInput: (value) =>
            typedBody
              ? value === axPrefix || matchesOwnedBody(value, axPrefix, job.decision.text)
              : value === axPrefix,
          nativeUiSession,
        });
      } catch {
        throw new Error(message + '；半成品草稿无法安全清理，请核对微信输入框', { cause: error });
      }
      if (outcome === 'already_clean') throw error;
      const suffix = job.decision.replyTo
        ? typedBody || axPrefix
          ? '；已清理本次未发送的草稿和引用'
          : '；已清理本次未发送的引用'
        : '；已清理本次未发送的草稿';
      throw new Error(message + suffix, { cause: error });
    }
  }

  async preparedReply(
    job: CuaJob,
    signal: AbortSignal,
    options?: CuaPreparedReplyOptions,
  ): Promise<PreparedCommit> {
    const nativeUiSession = options?.nativeUiSession;
    const beforeClickHook = options?.beforeClickSend ?? this.beforeClickSend;
    const prepared = await this.verifyInput(job, signal, nativeUiSession);
    this.verifyQuoteState(prepared, job);
    if (nativeUiSession) {
      one(
        this.chat(prepared, job.rule.title).nodes,
        (n) =>
          n.role === 'AXButton' &&
          n.title === '发送' &&
          Boolean(n.states?.includes('enabled')) &&
          !n.states?.includes('disabled'),
        '找不到唯一可用的发送按钮',
      );
    }
    const hasMentions = jobMentions(job).length > 0;
    let clicked = false;
    const commit: PreparedCommit = async (
      commitSignal: AbortSignal,
      commitOptions?: PreparedCommitOptions,
    ): Promise<CommitReceipt> => {
      if (clicked) {
        throw new Error('消息已尝试发送，不自动重发');
      }
      const before = await this.verifyInput(job, commitSignal, nativeUiSession);
      const { nodes } = this.chat(before, job.rule.title);
      const quote = job.decision.replyTo ? (this.quotePreview(before, job).title ?? null) : null;
      if (!quote && nodes.some((n) => n.title === '删除引用消息')) {
        throw new Error('发送前出现了未选择的引用');
      }
      const button = one(
        nodes,
        (n) =>
          n.role === 'AXButton' &&
          n.title === '发送' &&
          !n.states?.includes('disabled') &&
          (!nativeUiSession || Boolean(n.states?.includes('enabled'))),
        '找不到唯一可用的发送按钮',
      );
      if (beforeClickHook) {
        const gate = await beforeClickHook({
          job,
          state: before,
          button,
          nativeUi: Boolean(nativeUiSession),
        });
        if (gate === false || (gate && typeof gate === 'object' && gate.allow === false)) {
          const reason =
            gate && typeof gate === 'object' && typeof gate.reason === 'string' && gate.reason.trim()
              ? gate.reason.trim()
              : '发送前校验拦截，未点击发送';
          throw new Error(reason);
        }
      }
      const occurrences = (s: CuaAppState): number =>
        flatten(s.accessibility?.nodes).filter(
          (n) =>
            n.identifier !== 'chat_input_field' &&
            [n.value, n.title, n.description].some(
              (v) => typeof v === 'string' && v.includes(job.decision.text),
            ),
        ).length;
      const previous = nativeUiSession ? 0 : occurrences(before);
      await commitOptions?.onBeforeClick?.();
      clicked = true;
      await this.clickFrame(button.frame, commitSignal);
      await this.pause(700, commitSignal);
      if (nativeUiSession) {
        let after = await this.nativeUi!(
          { action: 'read_input', expectedSession: nativeUiSession },
          commitSignal,
        );
        if (after.ok && after.draftText !== '') {
          await this.pause(500, commitSignal);
          after = await this.nativeUi!(
            { action: 'read_input', expectedSession: nativeUiSession },
            commitSignal,
          );
        }
        const confirmed = Boolean(
          after.ok &&
            after.sessionWxid === nativeUiSession &&
            after.inputVisible &&
            after.draftText === '' &&
            !after.hasRefer,
        );
        return {
          confirmed,
          ...(job.deliveryDetail ? { detail: job.deliveryDetail } : {}),
        };
      }
      const after = await this.state(commitSignal);
      const field = this.chat(after, job.rule.title).input;
      const expectedEcho = (job.inputText || job.decision.text) + (quote ? '\n' + quote : '');
      const quoted =
        (!quote && !hasMentions) ||
        flatten(after.accessibility?.nodes).some(
          (n) =>
            n.identifier === 'chat_bubble_item_view' &&
            (hasMentions
              ? n.title?.replace(/\s+/gu, ' ').trim() ===
                expectedEcho.replace(/\s+/gu, ' ').trim()
              : n.title === expectedEcho),
        );
      return {
        confirmed: !field.value && occurrences(after) > previous && quoted,
        ...(job.deliveryDetail ? { detail: job.deliveryDetail } : {}),
      };
    };
    commit.deliveryDetail = job.deliveryDetail;
    commit.supportsBeforeClickCallback = true;
    commit.discard = async (cleanupSignal: AbortSignal): Promise<void> => {
      const readAfter = (): Promise<CuaAppState> =>
        nativeUiSession
          ? this.readNativeUiState(nativeUiSession, job.rule.title, cleanupSignal)
          : this.state(cleanupSignal);
      let state = await this.verifyInput(job, cleanupSignal, nativeUiSession);
      this.verifyQuoteState(state, job);
      if (nativeUiSession) {
        const verifiedInput = this.chat(state, job.rule.title).input;
        const verifiedValue = verifiedInput.value ?? '';
        if (!verifiedInput.states?.includes('focused')) {
          state = await this.focusInput(state, job.rule.title, cleanupSignal);
          const refocused = this.chat(state, job.rule.title).input;
          if (!refocused.states?.includes('focused') || (refocused.value ?? '') !== verifiedValue) {
            throw Error('旧草稿焦点无法确认，未清理');
          }
          this.verifyQuoteState(state, job);
        }
      } else {
        await this.focusInput(state, job.rule.title, cleanupSignal);
        const checked = await this.verifyInput(job, cleanupSignal, nativeUiSession);
        if (!this.chat(checked, job.rule.title).input.states?.includes('focused')) {
          throw Error('旧草稿焦点无法确认，未清理');
        }
      }
      await this.call('pressKey', { key: 'Cmd+a' }, cleanupSignal, true);
      await this.call('pressKey', { key: 'Backspace' }, cleanupSignal, true);
      let after = await readAfter();
      if (this.chat(after, job.rule.title).input.value) throw Error('旧草稿清理未确认');
      if (job.decision.replyTo) {
        this.quotePreview(after, job);
        if (nativeUiSession) {
          after = await this.clearNativeRefer(
            nativeUiSession,
            job.rule.title,
            after.nativeUi?.referCloseRect,
            cleanupSignal,
          );
        } else {
          await this.clickFrame(
            one(
              this.chat(after, job.rule.title).nodes,
              (n) => n.title === '删除引用消息',
              '无法核对旧草稿引用',
            ).frame,
            cleanupSignal,
          );
          after = await readAfter();
        }
      }
      const chat = this.chat(after, job.rule.title);
      if (
        chat.input.value ||
        chat.nodes.some((n) => n.title === '删除引用消息') ||
        after.nativeUi?.hasRefer
      ) {
        throw Error('旧草稿或引用尚未清理');
      }
    };
    return commit;
  }
}

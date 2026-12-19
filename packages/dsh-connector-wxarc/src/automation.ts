import { isDeepStrictEqual } from 'node:util';
import { randomUUID } from 'node:crypto';
import { chmodSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as pause } from 'node:timers/promises';
import type {
  AdminWechatHandleResult,
  AdminWechatHandler,
  AdminWechatMessage,
  HubService,
  MemoDeliveryOutcomeInput,
  MemoDeliveryStatus,
  MemoEligibilityResult,
  OwnerReceiptContext,
  OwnerWechatHooks,
  WechatMemoJobStatusQuery,
  WechatMemoJobStatusResult,
  WechatMemoNudgeInput,
  WechatMemoNudgeResult,
  WechatReceiptOrigin,
  WechatSendMemoRef,
} from '@local/dsh-hub/contracts';
import type { AdminEventLike, ChatOverrides } from './admin.js';
import { resolveEffectiveChatPolicy, resolveOwnerId, workspaceKey } from './admin.js';
import { decide, formatMemoryDiagnostic } from './ai.js';
import type { DecisionMemoryItem, DecisionMemoryDiagnostic } from './ai.js';
import {
  auditStaleRisk,
  decideAmbientTurn,
  isShortSingleClarifyQuestion,
  needsAmbientDecision,
} from './silence-gate.js';
import {
  formatOutboundReceiptLine,
  normalizeWechatReceiptOrigin,
  outboundReceiptText,
  parseStoredReceiptOrigin,
} from './transport.js';
import type { AgentBridge, AgentRunRecord } from './agent.js';
import type { WxarcEvent } from './core.js';
import { ChatBatches, detectActiveHumanDyad, isClosing, messagesOf } from './batch.js';
import { isQuote, messageBody, type GroupMemberIdentity } from './core.js';
import type { ImageReader } from './images.js';
import {
  loadLocalImage,
  outgoingImage,
  pixelDigest,
  prepareImage,
  type OutgoingImageData,
} from './outgoing-image.js';
import { OutgoingStickerSender, validateStickerGifFile } from './outgoing-sticker.js';
import { replyTarget } from './reply-target.js';
import { archiveHistory, matchHistory, OBSTRUCTED, retryableDetail } from './resend.js';
import { isNotifyAllMention, isValidServerId } from './native-compose.js';
import { resolvePublicMentionName } from './sender.js';
import { sourceMessage, validateAccount } from './source.js';
import type { StickerAutoTagger } from './sticker-autotag.js';
import type { StickerLibrary, StickerLibraryItem } from './sticker-library.js';

export interface PolicyRule extends ChatOverrides {
  kind: 'text' | 'sns';
  sourceId: string;
  title: string;
  search: string;
  wechatId: string;
  testPrefix?: string;
  uniqueTitle?: boolean;
  route?: string;
}

export interface AutomationPolicy {
  enabled: boolean;
  mode: 'draft' | 'send';
  provider: string;
  model: string;
  ownId: string;
  instructions: string;
  personaId: string;
  controllerId: string;
  adminIds: string[];
  allChats: boolean;
  moments: 'off' | 'draft' | 'send';
  momentsNotBefore: number;
  rules: PolicyRule[];
  maxAgeSeconds: number;
  maxWaitMs?: number;
  dmDebounceMs?: number;
  addressedDebounceMs?: number;
  debounceMs: number;
  debounceMaxMessages: number;
}

export interface AutomationSettings {
  revision: number;
  ownerRevision: number;
  policy: AutomationPolicy;
  cursor: number;
}

export interface DeliveryPartRow {
  job_id: number;
  part_index: number;
  text: string;
  status: string;
  detail: string;
  updated_at: number;
  clicked_at: number | null;
}

export interface AutomationJobRow {
  id: number;
  event_seq: number;
  source_key: string;
  revision: number;
  event: string;
  rule: string;
  status: string;
  decision: string | null;
  detail: string;
  created_at: number;
  updated_at: number;
  attempted_at?: number | null;
  batch_parent?: number | null;
}

export interface AutomationJob extends Omit<AutomationJobRow, 'event' | 'rule' | 'decision'> {
  deliveries: DeliveryPartRow[];
  event: Record<string, any>;
  rule: Record<string, any>;
  decision: Record<string, any> | null;
}

export type ProactiveDeliveryStatus = 'sent' | 'staged' | 'uncertain' | 'skipped' | 'failed';

export interface ProactiveSendInput {
  idempotencyKey: string;
  session: string;
  text: string | string[];
  imagePath?: string;
  stickerId?: string;
  mentions?: string[];
  mode?: 'send' | 'draft';
  reason?: string;
  expectedOwnId?: string;
  skipPrepareRetry?: boolean;
  memoRef?: WechatSendMemoRef;
  requireOwnerId?: string | null;
  ownerRevision?: number | null;
  receiptOrigin?: WechatReceiptOrigin;
  recordRecoveredMemoOutcome?: boolean;
  skipOwnerReceipt?: boolean;
}

export interface ProactiveSendResult {
  status: ProactiveDeliveryStatus;
  deliveryId?: string;
  detail?: string;
  idempotentReplay?: boolean;
  receiptOrigin?: WechatReceiptOrigin;
}

export interface ProactiveDeliveryRow {
  id: string;
  idempotency_key: string;
  session: string;
  parts_json: string;
  mode: string;
  status: string;
  detail: string;
  reason: string;
  clicked_at: number | null;
  created_at: number;
  updated_at: number;
  memo_ref_json?: string | null;
  require_owner_id?: string | null;
  owner_revision?: number | null;
  origin_meta?: string | null;
}

export interface MemoOutcomeOutboxRow {
  id: number;
  job_id: number | null;
  memo_id: string;
  payload_json: string;
  attempts: number;
  last_error: string | null;
  created_at: number;
  acked_at: number | null;
  next_retry_at?: number | null;
}

interface MemoEligibilityCheckResult {
  eligible: boolean;
  jobStatus?: 'cancelled' | 'expired';
  reasonCode?: string;
  detail?: string;
  transient?: boolean;
}

export interface SessionMessageSummary {
  seq: number;
  chatId: string;
  sender?: string;
  senderId?: string;
  isOwn: boolean;
  text: string;
  timestamp: number;
}

export interface RecentSessionMessagesParams {
  session: string;
  limit?: number;
  sinceTs?: number;
}

export interface RecentSessionMessagesResult {
  session: string;
  chatId: string;
  healthy: boolean;
  paused: boolean;
  chatPaused: boolean;
  ownId?: string;
  messages: SessionMessageSummary[];
  lastMessageAt: number | null;
  secondsSinceLastMessage: number | null;
  ownSpokeSince: boolean;
}

export type MemoNudgeQueueInput = WechatMemoNudgeInput;
export type MemoNudgeQueueResult = WechatMemoNudgeResult;

export interface AutomationOptions {
  directGroupDecision?: boolean;
  store: { dir: string; db: DatabaseSync };
  listener: {
    status(): { healthy: boolean; [key: string]: unknown };
    wechatRoot?: string;
    tick?: () => Promise<void>;
    enrichQuote?: (event: any) => Promise<any>;
  };
  llm?: any;
  cua: any;
  wxarcHome: string;
  resolveSource?: (home: string, event: any) => any;
  resolveTarget?: (event: any, root: string | undefined, signal?: AbortSignal) => Promise<any>;
  resolveGroupMembers?: (
    session: string,
    root: string | undefined,
    signal?: AbortSignal,
  ) => Promise<GroupMemberIdentity[]>;
  personas?: any;
  enrich?: (event: any, rule: any, signal?: AbortSignal) => Promise<any>;
  identify?: (event: any, signal?: AbortSignal) => Promise<any>;
  prepareOutgoingImage?: typeof prepareImage;
  stickerLibrary?: StickerLibrary;
  stickerAutoTagger?: StickerAutoTagger;
  stickerAutoTag?: boolean;
  stickerReader?: Pick<ImageReader, 'readOnDemand'>;
  outgoingStickerSender?: OutgoingStickerSender;
  stickerAutoHarvest?: boolean;
  maxStickerHarvestPerMinute?: number;
  resolveChatCircle?: (chatId: string) => string | null | undefined;
  adminMediaPendingNotifier?: (id: string, pending: boolean) => void;
  memoEligibilityChecker?: HubService['checkMemoDeliveryEligibility'];
  memoDeliveryOutcomeReporter?: HubService['reportMemoDeliveryOutcome'];
  outboxItemTimeoutMs?: number;
  adminImagePendingPollMs?: number;
  adminImagePendingMaxWaitMs?: number;
  logger?: { warn?: (...args: unknown[]) => void; info?: (...args: unknown[]) => void };
  now?: () => number;
  proactiveRetryDelaysMs?: readonly number[];
  proactiveGuiWaitTimeoutMs?: number;
}

class GuiLockWaitError extends Error {
  readonly code: 'aborted' | 'timeout';

  constructor(code: 'aborted' | 'timeout', message: string) {
    super(message);
    this.code = code;
  }
}

interface GuiLockWaiter {
  event?: AdminEventLike;
  grant: (abort: AbortController) => void;
  isCancelled: () => boolean;
}

const DEFAULT_PROACTIVE_GUI_WAIT_MS = 60_000;

const DEFAULT: AutomationPolicy = {
  enabled: false,
  mode: 'draft',
  provider: '',
  model: '',
  ownId: '',
  instructions: '',
  personaId: '',
  controllerId: '',
  adminIds: [],
  allChats: false,
  moments: 'off',
  momentsNotBefore: 0,
  rules: [],
  maxAgeSeconds: 300,
  maxWaitMs: 15000,
  dmDebounceMs: 2000,
  addressedDebounceMs: 1500,
  debounceMs: 10000,
  debounceMaxMessages: 10,
};

export const MAX_PROACTIVE_SEGMENTS = 6;
export const MAX_PROACTIVE_SEGMENT_CHARS = 1500;
export const PROACTIVE_AUTO_SPLIT_TARGET_CHARS = 1200;
export const MAX_PROACTIVE_TOTAL_CHARS = 6000;
export const MAX_PROACTIVE_MENTIONS = 3;

export function normalizeProactiveMentions(
  raw: unknown,
  chatId: string,
): { ok: true; mentions: string[] } | { ok: false; error: string } {
  if (raw === undefined || raw === null) {
    return { ok: true, mentions: [] };
  }
  if (!Array.isArray(raw)) {
    return { ok: false, error: 'mentions must be an array of strings' };
  }
  if (raw.length === 0) {
    return { ok: true, mentions: [] };
  }
  if (!chatId.endsWith('@chatroom')) {
    return {
      ok: false,
      error: 'mentions is only supported for WeChat group chats (@chatroom), not 1:1 DMs',
    };
  }
  if (raw.length > MAX_PROACTIVE_MENTIONS) {
    return {
      ok: false,
      error: `mentions cannot exceed ${MAX_PROACTIVE_MENTIONS} members`,
    };
  }
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string') {
      return { ok: false, error: 'Each mention must be a non-empty string' };
    }
    const trimmed = entry.trim();
    const stripped = trimmed.replace(/^@+/, '').trim();
    if (!trimmed || !stripped || trimmed.length > 200) {
      return { ok: false, error: 'Mention target must be a non-empty string' };
    }
    if (isNotifyAllMention(trimmed)) {
      return { ok: false, error: 'Mentioning notify@all (@everyone) is not allowed' };
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      normalized.push(trimmed);
    }
  }
  return { ok: true, mentions: normalized };
}
const DEFAULT_RECENT_LIMIT = 20;
const MAX_RECENT_LIMIT = 200;
const DEFAULT_PROACTIVE_RETRY_DELAYS_MS: readonly number[] = [2000, 5000];
const DEFAULT_ADMIN_IMAGE_PENDING_POLL_MS = 3000;
const DEFAULT_ADMIN_IMAGE_PENDING_MAX_WAIT_MS = 120_000;
const GROUP_THUMB_TIMEOUT_DETAIL = '群聊图片等待原图超时（仅获取到低清缩略图），已忽略不回复';
export const PROACTIVE_OWNER_RECOVERY_MAX_AGE_MS = 12 * 60 * 60_000;
export const PROACTIVE_OWNER_RECOVERY_COOLDOWN_MS = 30_000;
const PRE_SEND_PREPARE_FAILED_PREFIX = 'Pre-send prepare failed: ';
const OWNER_RECOVERY_REASONS = new Set([
  'owner_session_reply',
  'admin_wechat_handler',
  'admin_wechat_handler_text_fallback',
]);
const ACTIVE_MEMO_JOB_STATUSES = new Set([
  'queued',
  'preparing',
  'processing',
  'sending',
  'agent_running',
  'agent_waiting',
  'retry_wait',
  'draft',
]);
const TRANSIENT_ELIGIBILITY_REASON_CODES = new Set([
  'eligibility_checker_unavailable',
  'eligibility_check_error',
  'eligibility_check_failed',
  'memo_engine_unavailable',
]);
const RETRYABLE_SKIP_REASON_CODES = new Set([
  'chat_paused',
  'quiet_hours',
  'eligibility_checker_unavailable',
  'eligibility_check_error',
  'eligibility_check_failed',
  'memo_engine_unavailable',
]);
const TRANSIENT_MEMO_CANCEL_REASONS = new Set([
  'chat_paused',
  'quiet_hours',
  'eligibility_checker_unavailable',
  'eligibility_check_error',
  'eligibility_check_failed',
  'memo_engine_unavailable',
]);
const DEFAULT_OUTBOX_ITEM_TIMEOUT_MS = 15_000;
const OUTBOX_BACKOFF_BASE_MS = 5_000;
const OUTBOX_BACKOFF_MAX_MS = 300_000;
const STARTUP_MEMO_RECONCILE_WINDOW_MS = 24 * 60 * 60_000;
const TERMINAL_MEMO_JOB_STATUSES = [
  'sent',
  'ignored',
  'failed',
  'uncertain',
  'cancelled',
  'expired',
  'partial',
] as const;
const REKEYED_MEMO_SOURCE_KEY_RE = /:(?:failed|cancelled):\d+:\d+$/;
const SHANGHAI_UTC_OFFSET_MINUTES = 8 * 60;
const QUIET_HOURS_START_MINUTES = 23 * 60;
const QUIET_HOURS_END_MINUTES = 8 * 60 + 30;
const BLANK_LINE_RE = /\r?\n[ \t]*\r?\n/g;
const SENTENCE_END_RE = /[。！？.!?;；]/;

function buildMemoSourceKey(
  memoId: string,
  idempotencyKey?: string,
  occurrenceSeq?: number | null,
): string {
  const cleanKey = typeof idempotencyKey === 'string' ? idempotencyKey.trim() : '';
  if (cleanKey) {
    return cleanKey.startsWith('memo:') ? cleanKey : `memo:${cleanKey}`;
  }
  if (typeof occurrenceSeq === 'number' && Number.isFinite(occurrenceSeq)) {
    return `memo:${memoId}:${Math.trunc(occurrenceSeq)}`;
  }
  return `memo:${memoId}`;
}

export function normalizeProactiveMemoRef(raw: unknown): WechatSendMemoRef | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const record = raw as Record<string, unknown>;
  const memoId = typeof record.memoId === 'string' ? record.memoId.trim() : '';
  if (!memoId) {
    return null;
  }
  const planId =
    typeof record.planId === 'string' && record.planId.trim() ? record.planId.trim() : null;
  const occurrenceSeq =
    typeof record.occurrenceSeq === 'number' && Number.isFinite(record.occurrenceSeq)
      ? Math.trunc(record.occurrenceSeq)
      : null;
  const planRevision =
    typeof record.planRevision === 'number' && Number.isFinite(record.planRevision)
      ? Math.trunc(record.planRevision)
      : null;
  const expiresAt =
    typeof record.expiresAt === 'string' && record.expiresAt.trim()
      ? record.expiresAt.trim()
      : null;
  const ownerRevision =
    typeof record.ownerRevision === 'number' && Number.isFinite(record.ownerRevision)
      ? Math.trunc(record.ownerRevision)
      : null;
  return {
    memoId,
    ...(planId !== null ? { planId } : {}),
    ...(occurrenceSeq !== null ? { occurrenceSeq } : {}),
    ...(planRevision !== null ? { planRevision } : {}),
    ...(expiresAt !== null ? { expiresAt } : {}),
    ...(ownerRevision !== null ? { ownerRevision } : {}),
  };
}

function parseStoredMemoRef(raw: string | null | undefined): WechatSendMemoRef | null {
  if (typeof raw !== 'string' || !raw.trim()) {
    return null;
  }
  try {
    return normalizeProactiveMemoRef(JSON.parse(raw));
  } catch {
    return null;
  }
}

function extractProactiveMemoRef(idempotencyKey: string): {
  isMemo: boolean;
  memoId: string | null;
  planId: string | null;
} {
  const key = idempotencyKey.trim();
  const planMatch = key.match(
    /^(?:memo-nudge:|owner_memo:|owner-memo:|memo:)?plan:([^:]+):occ:\d+(?::rev:\d+)?$/,
  );
  if (planMatch) {
    return { isMemo: true, memoId: null, planId: planMatch[1] };
  }
  const memoMatch = key.match(/^(?:memo-nudge:|owner_memo:|owner-memo:|memo:)(.+)$/);
  if (memoMatch) {
    const rest = memoMatch[1].trim();
    if (rest.startsWith('plan:')) {
      const planId = rest.slice('plan:'.length).split(':')[0] || null;
      return { isMemo: true, memoId: null, planId };
    }
    return { isMemo: true, memoId: rest || null, planId: null };
  }
  return { isMemo: false, memoId: null, planId: null };
}

function isShanghaiQuietHours(timestampMs: number): boolean {
  const totalMinutes = Math.floor(timestampMs / 60_000) + SHANGHAI_UTC_OFFSET_MINUTES;
  const minuteOfDay = ((totalMinutes % 1440) + 1440) % 1440;
  return minuteOfDay >= QUIET_HOURS_START_MINUTES || minuteOfDay < QUIET_HOURS_END_MINUTES;
}

function formatMemoSentText(decision: Record<string, any> | null | undefined): string | null {
  if (!decision) return null;
  if (Array.isArray(decision.text)) {
    const joined = decision.text
      .map((part: unknown) => String(part ?? '').trim())
      .filter(Boolean)
      .join('\n');
    return joined || null;
  }
  const text = typeof decision.text === 'string' ? decision.text.trim() : '';
  return text || null;
}

function isRetryableProactivePrepareError(msg: string): boolean {
  return (
    msg === OBSTRUCTED ||
    /OBSTRUCTED|微信会话列表被遮挡|eligibility_checker_unavailable|eligibility_check_error|eligibility_check_failed|memo_engine_unavailable/.test(
      msg,
    ) ||
    retryableDetail(msg)
  );
}

function inferMemoCancelReasonFromDetail(detail: string): string | null {
  if (!detail) return null;
  if (detail.includes('draft_expired_unconfirmed')) return 'draft_expired_unconfirmed';
  if (detail.includes('memo_expired') || detail.includes('已过截止时间')) return 'memo_expired';
  if (detail.includes('chat_paused') || detail.includes('会话已暂停')) return 'chat_paused';
  if (detail.includes('quiet_hours') || detail.includes('静默时段')) return 'quiet_hours';
  if (detail.includes('eligibility_checker_unavailable')) return 'eligibility_checker_unavailable';
  if (detail.includes('eligibility_check_failed')) return 'eligibility_check_failed';
  if (detail.includes('eligibility_check_error')) return 'eligibility_check_error';
  if (detail.includes('memo_engine_unavailable')) return 'memo_engine_unavailable';
  if (detail.includes('设置已改变')) return 'policy_changed';
  return null;
}

function getMemoJobCancelReason(row: { event: string; detail: string }): string | null {
  try {
    const parsed = JSON.parse(row.event) as { memoCancelReason?: unknown };
    if (typeof parsed.memoCancelReason === 'string' && parsed.memoCancelReason.trim()) {
      return parsed.memoCancelReason.trim();
    }
  } catch {}
  return inferMemoCancelReasonFromDetail(row.detail || '');
}

function isVerifiedOrdinaryOwnerReply(row: { idempotency_key: string; reason: string }): boolean {
  const key = row.idempotency_key.trim();
  if (key.startsWith('router-owner-reply:')) {
    return true;
  }
  if (
    key.startsWith('admin-wechat-reply:') &&
    (row.reason === 'admin_wechat_handler' || row.reason === 'admin_wechat_handler_text_fallback')
  ) {
    return true;
  }
  return false;
}

function parseStoredProactivePayload(
  partsJson: string,
): { text: string[]; imagePath?: string; stickerId?: string } | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(partsJson);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== 'string')) {
    return null;
  }
  const parts = [...(parsed as string[])];
  if (parts.length === 0) {
    return null;
  }
  let stickerId: string | undefined;
  let imagePath: string | undefined;
  const stickerMatch = parts[parts.length - 1]?.match(/^\[sticker:([a-zA-Z0-9_-]{4,64})\]$/);
  if (stickerMatch) {
    stickerId = stickerMatch[1];
    parts.pop();
  }
  const imageMatch = parts[parts.length - 1]?.match(/^\[image:(\/.+)\]$/);
  if (imageMatch) {
    imagePath = imageMatch[1];
    parts.pop();
  }
  if (parts.length === 0 && !imagePath && !stickerId) {
    return null;
  }
  return {
    text: parts,
    ...(imagePath ? { imagePath } : {}),
    ...(stickerId ? { stickerId } : {}),
  };
}

const DEFAULT_MAX_STICKER_HARVEST_PER_MINUTE = 10;
const MAX_PENDING_STICKER_HARVESTS = 4;
const STICKER_CONTEXT_WINDOW_SECONDS = 180;
const STICKER_PLACEHOLDER_RE = /^\[(?:动画表情|表情|图片|语音|视频|链接|文件|位置|名片)\]$/;
const STICKER_TOKEN_SPLIT_RE = /[\s,，。、;；:：!！?？/\\|()（）[\]【】"'`~<>《》]+/u;

function extractStickerMetadata(
  event: Record<string, any>,
  recentTexts: string[],
  emojiUrl?: string,
  extraTags?: string[],
  extraBlockedTerms?: string[],
): { wechatMd5?: string; caption: string; tags: string[]; blockedTerms: string[] } {
  const rawText = typeof event.text === 'string' ? event.text : '';
  const urlMd5 = emojiUrl?.match(/^\/emoji\/([a-f0-9]{32})$/i)?.[1];
  const xmlMd5 = rawText.match(/\bmd5=["']([a-f0-9]{32})["']/i)?.[1];
  const directMd5 =
    typeof event.emoji_md5 === 'string' && /^[a-f0-9]{32}$/i.test(event.emoji_md5.trim())
      ? event.emoji_md5.trim()
      : undefined;
  const wechatMd5 = (urlMd5 || directMd5 || xmlMd5)?.toLowerCase();

  const xmlDesc =
    rawText.match(/\bdesc=["']([^"']{1,80})["']/i)?.[1] ??
    rawText.match(/\btitle=["']([^"']{1,80})["']/i)?.[1] ??
    rawText.match(/<desc>([^<]{1,80})<\/desc>/i)?.[1] ??
    '';
  const hasXmlMarkup = /<(?:msg|emoji)\b/i.test(rawText);
  const strippedText = hasXmlMarkup
    ? ''
    : rawText
        .replace(/<[^>]+>/g, ' ')
        .replace(/\[(?:动画表情|表情)\]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
  const caption = (
    xmlDesc.trim() ||
    (strippedText && !STICKER_PLACEHOLDER_RE.test(strippedText) ? strippedText : '')
  ).slice(0, 80);

  const tags: string[] = [];
  const pushTokens = (text: string, limit: number): void => {
    const cleaned = text
      .replace(/https?:\/\/\S+/gi, ' ')
      .replace(/wxid_[a-z0-9_-]+/gi, ' ')
      .replace(/\S+@chatroom/gi, ' ');
    for (const part of cleaned.split(STICKER_TOKEN_SPLIT_RE)) {
      const token = part.trim();
      if (token.length < 2 || token.length > 14) continue;
      if (STICKER_PLACEHOLDER_RE.test(token) || /^\d+$/.test(token)) continue;
      if (!tags.includes(token)) {
        tags.push(token);
        if (tags.length >= limit) break;
      }
    }
  };
  if (extraTags?.length) {
    for (const t of extraTags) {
      pushTokens(t, 16);
    }
  }
  if (caption) {
    pushTokens(caption, 16);
  }
  for (const ctxText of recentTexts) {
    if (tags.length >= 16) break;
    pushTokens(ctxText, 16);
  }

  const blockedTerms = Array.from(
    new Set(
      [
        event.session,
        event.session_name,
        event.sender,
        event.senderId,
        ...(extraBlockedTerms ?? []),
      ].filter((value): value is string => typeof value === 'string' && value.trim().length >= 2),
    ),
  );

  return { wechatMd5, caption, tags, blockedTerms };
}

function policyDefaults(input: Record<string, any>): AutomationPolicy {
  const { debounceMaxMs: _removed, maxPerHour: _removedHourlyCap, ...current } = input;
  return { ...DEFAULT, ...current };
}

function policyScope(policy: AutomationPolicy, event: AdminEventLike): unknown {
  const effective = resolveEffectiveChatPolicy(policy, event);
  const { rules, moments, momentsNotBefore, allChats, ...shared } = effective;
  const target = event.kind === 'sns' ? event.user_name : event.session;
  const rule = rules.find((r) => r.kind === event.kind && r.sourceId === target);
  return event.kind === 'sns'
    ? [shared, rule, moments, momentsNotBefore]
    : [shared, rule, rule ? true : allChats];
}

function chatPolicyChanged(previous: AutomationPolicy, next: AutomationPolicy, event: AdminEventLike): boolean {
  return !isDeepStrictEqual(policyScope(previous, event), policyScope(next, event));
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function safeHardCutIndex(text: string, maxChars: number, minIndex: number): number {
  let cut = Math.min(maxChars, text.length);
  if (
    cut > minIndex &&
    cut < text.length &&
    isHighSurrogate(text.charCodeAt(cut - 1)) &&
    isLowSurrogate(text.charCodeAt(cut))
  ) {
    cut -= 1;
  }
  return cut;
}

function findBoundaryCut(
  text: string,
  minCut: number,
  maxChars: number,
): { headEnd: number; nextStart: number } | null {
  let blankMatch: { headEnd: number; nextStart: number } | null = null;
  BLANK_LINE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = BLANK_LINE_RE.exec(text)) !== null) {
    const start = match.index;
    const end = start + match[0].length;
    if (start > maxChars) {
      break;
    }
    if (start >= minCut && text.slice(0, start).trim().length > 0) {
      blankMatch = { headEnd: start, nextStart: end };
    }
  }
  if (blankMatch) {
    return blankMatch;
  }

  for (let i = Math.min(maxChars, text.length - 1); i >= minCut; i--) {
    if (text.charCodeAt(i) === 10) {
      const headEnd = i > 0 && text.charCodeAt(i - 1) === 13 ? i - 1 : i;
      if (headEnd > 0 && text.slice(0, headEnd).trim().length > 0) {
        return { headEnd, nextStart: i + 1 };
      }
    }
  }

  for (let i = Math.min(maxChars, text.length) - 1; i >= minCut - 1 && i >= 0; i--) {
    if (SENTENCE_END_RE.test(text[i])) {
      const cut = i + 1;
      if (cut >= minCut && cut <= maxChars) {
        return { headEnd: cut, nextStart: cut };
      }
    }
  }

  return null;
}

function splitProactiveSegment(
  text: string,
  maxChars: number,
  maxSegments?: number,
): string[] {
  const parts: string[] = [];
  let remaining = text.trim();
  const minPreferredBase = Math.max(1, Math.floor(maxChars * 0.3));

  while (remaining.length > maxChars) {
    const remainingBudget =
      maxSegments !== undefined ? Math.max(1, maxSegments - parts.length) : undefined;
    if (remainingBudget === 1) {
      break;
    }
    const minRequired =
      remainingBudget !== undefined
        ? Math.max(1, remaining.length - (remainingBudget - 1) * maxChars)
        : 1;
    const minPreferred = Math.max(minRequired, Math.min(maxChars, minPreferredBase));

    const boundary =
      findBoundaryCut(remaining, minPreferred, maxChars) ??
      (minRequired < minPreferred ? findBoundaryCut(remaining, minRequired, maxChars) : null);

    let head: string;
    let tail: string;
    if (boundary) {
      head = remaining.slice(0, boundary.headEnd).trim();
      tail = remaining.slice(boundary.nextStart).trim();
    } else {
      const cut = safeHardCutIndex(remaining, maxChars, minRequired);
      head = remaining.slice(0, cut).trim();
      tail = remaining.slice(cut).trim();
    }

    if (!head || !tail) {
      const cut = safeHardCutIndex(remaining, maxChars, 1);
      head = remaining.slice(0, cut).trim();
      tail = remaining.slice(cut).trim();
      if (!head || !tail) {
        break;
      }
    }

    parts.push(head);
    remaining = tail;
  }

  if (remaining) {
    parts.push(remaining);
  }
  return parts;
}

export function normalizeProactiveParts(
  text: string | string[] | undefined,
  allowEmpty = false,
): { ok: true; parts: string[] } | { ok: false; error: string } {
  if (allowEmpty) {
    if (text === undefined || text === null) {
      return { ok: true, parts: [] };
    }
    if (typeof text === 'string' && !text.trim()) {
      return { ok: true, parts: [] };
    }
    if (Array.isArray(text) && text.length === 0) {
      return { ok: true, parts: [] };
    }
  }
  const rawList = Array.isArray(text) ? text : [text];
  if (rawList.length < 1 || rawList.length > MAX_PROACTIVE_SEGMENTS) {
    return {
      ok: false,
      error: `Message must contain between 1 and ${MAX_PROACTIVE_SEGMENTS} segments`,
    };
  }
  const trimmedList: string[] = [];
  let totalChars = 0;
  for (const item of rawList) {
    if (typeof item !== 'string') {
      return { ok: false, error: 'Each message segment must be a string' };
    }
    const trimmed = item.trim();
    if (!trimmed) {
      return { ok: false, error: 'Message segments must not be empty' };
    }
    totalChars += trimmed.length;
    if (totalChars > MAX_PROACTIVE_TOTAL_CHARS) {
      return {
        ok: false,
        error: `Total message length exceeds ${MAX_PROACTIVE_TOTAL_CHARS} characters`,
      };
    }
    trimmedList.push(trimmed);
  }

  const targetParts: string[] = [];
  for (const segment of trimmedList) {
    if (segment.length <= PROACTIVE_AUTO_SPLIT_TARGET_CHARS) {
      targetParts.push(segment);
    } else {
      targetParts.push(...splitProactiveSegment(segment, PROACTIVE_AUTO_SPLIT_TARGET_CHARS));
    }
  }
  if (
    targetParts.length <= MAX_PROACTIVE_SEGMENTS &&
    targetParts.every((part) => part.length <= MAX_PROACTIVE_SEGMENT_CHARS)
  ) {
    return { ok: true, parts: targetParts };
  }

  const minSegmentsPerItem = trimmedList.map((segment) =>
    Math.max(1, Math.ceil(segment.length / MAX_PROACTIVE_SEGMENT_CHARS)),
  );
  const totalMinSegments = minSegmentsPerItem.reduce((sum, count) => sum + count, 0);
  if (totalMinSegments > MAX_PROACTIVE_SEGMENTS) {
    return {
      ok: false,
      error: `Message exceeds maximum of ${MAX_PROACTIVE_SEGMENTS} segments after splitting (requires at least ${totalMinSegments} segments)`,
    };
  }

  let extraBudget = MAX_PROACTIVE_SEGMENTS - totalMinSegments;
  const packedParts: string[] = [];
  for (let i = 0; i < trimmedList.length; i++) {
    const segment = trimmedList[i];
    if (segment.length <= MAX_PROACTIVE_SEGMENT_CHARS) {
      packedParts.push(segment);
      continue;
    }
    const minSegs = minSegmentsPerItem[i];
    const budget = minSegs + extraBudget;
    const chunks = splitProactiveSegment(segment, MAX_PROACTIVE_SEGMENT_CHARS, budget);
    extraBudget = Math.max(0, extraBudget - (chunks.length - minSegs));
    packedParts.push(...chunks);
  }

  if (
    packedParts.length > MAX_PROACTIVE_SEGMENTS ||
    packedParts.some((part) => part.length > MAX_PROACTIVE_SEGMENT_CHARS)
  ) {
    return {
      ok: false,
      error: `Message exceeds maximum of ${MAX_PROACTIVE_SEGMENTS} segments (max ${MAX_PROACTIVE_SEGMENT_CHARS} characters per segment)`,
    };
  }

  return { ok: true, parts: packedParts };
}

function normalizeTimestampMs(rawTs: unknown): number {
  const num = Number(rawTs);
  if (!Number.isFinite(num) || num <= 0) {
    return 0;
  }
  return num < 10_000_000_000 ? Math.floor(num * 1000) : Math.floor(num);
}

function baseLocalTypeOf(event: Record<string, any>): number {
  const raw = event?.local_type;
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return 0;
  }
  return ((Math.trunc(raw) % 4294967296) + 4294967296) % 4294967296;
}

function isRegularImageEvent(event: Record<string, any>): boolean {
  return event?.kind === 'text' && baseLocalTypeOf(event) === 3;
}

function isGroupChatEvent(event: Record<string, any>): boolean {
  return typeof event?.session === 'string' && event.session.endsWith('@chatroom');
}

function isAdminMultimodalEvent(event: Record<string, any>): boolean {
  if (event.kind !== 'text') {
    return false;
  }
  const baseType = typeof event.local_type === 'number' ? event.local_type % 4294967296 : 0;
  if (baseType === 3 || baseType === 34 || baseType === 43) {
    return true;
  }
  if (baseType === 49 && !isQuote(event)) {
    return true;
  }
  return false;
}

function buildAdminArticleSummary(article: Record<string, any> | undefined): string | undefined {
  if (!article || typeof article !== 'object') {
    return undefined;
  }
  const title = typeof article.title === 'string' ? article.title.trim() : '';
  const body = typeof article.text === 'string' ? article.text.replace(/\s+/g, ' ').trim() : '';
  if (!title && !body) {
    return undefined;
  }
  const combined = title && body ? `《${title}》\n${body}` : title || body;
  return combined.length > 1500 ? `${combined.slice(0, 1499).trimEnd()}…` : combined;
}

function buildAdminWechatMessage(
  source: Record<string, any>,
  enriched: Record<string, any>,
  event: Record<string, any>,
  baseLocalType: number,
): AdminWechatMessage {
  const quote = enriched.quote ?? source.quote ?? event.quote;
  const quotedText = typeof quote?.text === 'string' && quote.text ? quote.text : undefined;
  const extractedText =
    typeof quote?.body === 'string' && quote.body
      ? quote.body
      : messageBody(enriched) || String(source.text ?? event.text ?? '');

  const mediaPathSet = new Set<string>();
  const addMediaPath = (raw: unknown): void => {
    if (typeof raw === 'string' && raw.trim()) {
      mediaPathSet.add(raw.trim());
    }
  };
  addMediaPath(enriched.image?.path);
  addMediaPath(enriched.voice?.wavPath);
  addMediaPath(enriched.video?.poster?.path);
  if (Array.isArray(enriched.video?.keyframes)) {
    for (const frame of enriched.video.keyframes as Array<Record<string, unknown>>) {
      addMediaPath(frame?.path);
    }
  }
  const mediaPaths = Array.from(mediaPathSet);
  const imagePath =
    (typeof enriched.image?.path === 'string' && enriched.image.path.trim()) ||
    (typeof enriched.video?.poster?.path === 'string' && enriched.video.poster.path.trim()) ||
    undefined;
  const voiceTranscript =
    (typeof enriched.voice?.transcript === 'string' && enriched.voice.transcript.trim()) ||
    (typeof enriched.video?.transcript === 'string' && enriched.video.transcript.trim()) ||
    undefined;
  const articleSummary = buildAdminArticleSummary(enriched.article);
  const sourceKey =
    typeof source.sourceKey === 'string' && source.sourceKey.trim()
      ? source.sourceKey.trim()
      : undefined;

  return {
    session: source.session,
    senderId: source.senderId,
    text: extractedText,
    ...(quotedText ? { quotedText } : {}),
    seq: event.seq,
    timestamp: event.ts,
    ...(sourceKey ? { sourceKey } : {}),
    ...(baseLocalType > 0 ? { localType: baseLocalType } : {}),
    ...(imagePath ? { imagePath } : {}),
    ...(enriched.image?.thumbnailOnly ? { imageThumbnailOnly: true } : {}),
    ...(voiceTranscript ? { voiceTranscript } : {}),
    ...(articleSummary ? { articleSummary } : {}),
    ...(mediaPaths.length > 0 ? { mediaPaths } : {}),
  };
}

export function validatePolicy(input: unknown): AutomationPolicy {
  if (!input || typeof input !== 'object') {
    throw new Error('自动回复设置无效');
  }
  const p = policyDefaults(input as Record<string, any>);
  if (
    Object.keys(p).some((k) => !(k in DEFAULT)) ||
    typeof p.enabled !== 'boolean' ||
    typeof p.allChats !== 'boolean' ||
    !['off', 'draft', 'send'].includes(p.moments) ||
    !['draft', 'send'].includes(p.mode)
  ) {
    throw new Error('自动回复设置字段无效');
  }
  if (
    !Array.isArray(p.adminIds) ||
    p.adminIds.length > 1 ||
    p.adminIds.some((x) => typeof x !== 'string' || !/^wxid_[a-zA-Z0-9_-]{1,100}$/.test(x))
  ) {
    throw Error('已收敛为单一主人配置：请在 controllerId 中填写唯一主人微信内部 ID（兼容字段 adminIds 最多允许 1 个）');
  }
  for (const key of [
    'provider',
    'model',
    'ownId',
    'instructions',
    'personaId',
    'controllerId',
  ] as const) {
    if (typeof p[key] !== 'string' || p[key].length > (key === 'instructions' ? 6000 : 200)) {
      throw new Error('模型或身份设置无效');
    }
  }
  p.controllerId = p.controllerId.trim();
  if (p.controllerId) {
    p.adminIds = [];
  }
  if (!Number.isInteger(p.maxAgeSeconds) || p.maxAgeSeconds < 30 || p.maxAgeSeconds > 3600) {
    throw new Error('消息时效设置无效');
  }
  if (
    [p.dmDebounceMs, p.addressedDebounceMs, p.maxWaitMs].some((value) =>
      !Number.isSafeInteger(value) || value! < 0 || value! > 120000,
    ) ||
    !p.maxWaitMs ||
    !Number.isInteger(p.debounceMs) ||
    p.debounceMs < 0 ||
    p.debounceMs > 60000 ||
    !Number.isInteger(p.debounceMaxMessages) ||
    p.debounceMaxMessages < 1 ||
    p.debounceMaxMessages > 24
  ) {
    throw Error('消息合并等待时间或条数无效');
  }
  if (
    !Number.isSafeInteger(p.momentsNotBefore) ||
    p.momentsNotBefore < 0 ||
    p.momentsNotBefore > 8640000000000000
  ) {
    throw new Error('朋友圈生效时间无效');
  }
  if (!Array.isArray(p.rules) || p.rules.length > 100) {
    throw new Error('联系人规则无效');
  }
  const seen = new Set<string>();
  p.rules = p.rules.map((r: any) => {
    if (
      !r ||
      !['text', 'sns'].includes(r.kind) ||
      !['sourceId', 'title', 'search', 'wechatId'].every(
        (k) => typeof r[k] === 'string' && r[k].length <= 200,
      ) ||
      !r.sourceId ||
      !r.title ||
      !r.search
    ) {
      throw new Error('每个规则都需要准确的来源、显示名和微信搜索信息');
    }
    if (
      Object.keys(r).some(
        (k) => !['kind', 'sourceId', 'title', 'search', 'wechatId', 'testPrefix', 'personaId', 'instructions', 'participationMode', 'interestTopics'].includes(k),
      )
    ) {
      throw new Error('联系人规则含有未支持字段');
    }
    if (
      (r.personaId !== undefined && (typeof r.personaId !== 'string' || r.personaId.length > 200)) ||
      (r.instructions !== undefined && (typeof r.instructions !== 'string' || r.instructions.length > 6000)) ||
      (r.participationMode !== undefined && !['buddy', 'quiet', 'active'].includes(r.participationMode)) ||
      (r.interestTopics !== undefined &&
        (!Array.isArray(r.interestTopics) || r.interestTopics.length > 20 ||
          r.interestTopics.some((topic: unknown) => typeof topic !== 'string' || !topic.trim() || topic.length > 80)))
    ) {
      throw new Error('聊天个性设置无效');
    }
    if (r.kind === 'text' && r.sourceId !== 'filehelper' && !r.wechatId) {
      throw new Error('聊天收件人需要配置微信号，用于发送前核对');
    }
    if (
      r.testPrefix !== undefined &&
      (r.sourceId !== 'filehelper' ||
        typeof r.testPrefix !== 'string' ||
        r.testPrefix.length < 4 ||
        r.testPrefix.length > 40)
    ) {
      throw new Error('本人消息测试仅允许文件传输助手并使用明确前缀');
    }
    const key = `${r.kind}:${r.sourceId}`;
    if (seen.has(key)) {
      throw new Error('规则重复');
    }
    seen.add(key);
    return { ...r } as PolicyRule;
  });
  if (
    p.enabled &&
    (!p.provider ||
      !p.model ||
      !p.ownId ||
      (!p.rules.length && !p.allChats && p.moments === 'off'))
  ) {
    throw new Error('开启前请配置模型、本人微信 ID、回复规则和处理对象');
  }
  return p;
}

export class Automation {
  store: AutomationOptions['store'];
  listener: AutomationOptions['listener'];
  llm: any;
  cua: any;
  wxarcHome: string;
  resolveSource: (home: string, event: any) => any;
  resolveTarget?: (event: any, root: string | undefined, signal?: AbortSignal) => Promise<any>;
  resolveGroupMembers?: (
    session: string,
    root: string | undefined,
    signal?: AbortSignal,
  ) => Promise<GroupMemberIdentity[]>;
  personas: any;
  enrich: (event: any, rule: any, signal?: AbortSignal) => Promise<any>;
  identify: (event: any, signal?: AbortSignal) => Promise<any>;
  now: () => number;
  readonly directGroupDecision: boolean;
  lease: DatabaseSync | null;
  stopped: boolean;
  private jobActive: AbortController | null = null;
  private jobActiveEvent?: AdminEventLike;
  private guiActive: AbortController | null = null;
  private guiActiveEvent?: AdminEventLike;
  private readonly guiWaiters: GuiLockWaiter[] = [];
  private activeJobId: number | null = null;
  lastError: string | null;
  controller: AbortController;
  archiveHistory: typeof archiveHistory;
  batches: ChatBatches;
  outgoingPython?: string;
  agentBridge?: AgentBridge;
  stickers?: any;
  stickerLibrary?: StickerLibrary;
  stickerAutoTagger?: StickerAutoTagger;
  stickerAutoTag: boolean;
  stickerReader?: Pick<ImageReader, 'readOnDemand'>;
  outgoingStickerSender?: OutgoingStickerSender;
  stickerAutoHarvest: boolean;
  maxStickerHarvestPerMinute: number;
  resolveChatCircle?: (chatId: string) => string | null | undefined;
  adminWechatHandler?: AdminWechatHandler;
  ownerMemoHandler?: (
    input: WechatMemoNudgeInput,
    controllerId: string,
    signal?: AbortSignal,
  ) => Promise<WechatMemoNudgeResult | null>;
  ownerReceiptSink?: OwnerWechatHooks['receipt'];
  captureOwnerReceiptContext?: HubService['captureOwnerReceiptContext'];
  releaseOwnerReceiptCapture?: HubService['releaseOwnerReceiptCapture'];
  memoEligibilityChecker?: HubService['checkMemoDeliveryEligibility'];
  private _memoDeliveryOutcomeReporter?: HubService['reportMemoDeliveryOutcome'];
  adminMediaPendingNotifier?: (id: string, pending: boolean) => void;
  adminImagePendingPollMs: number;
  adminImagePendingMaxWaitMs: number;
  prepareOutgoingImage: typeof prepareImage;
  logger?: { warn?: (...args: unknown[]) => void; info?: (...args: unknown[]) => void };
  proactiveRetryDelaysMs: readonly number[];
  private readonly proactiveGuiWaitTimeoutMs: number;
  manual?: Promise<unknown>;
  nextReceiptCheck = 0;
  private proactiveQueue: Promise<void>;
  private proactiveQueueDepth: number;
  private activeProactiveId: string | null;
  private readonly inFlightProactive: Map<
    string,
    { session: string; promise: Promise<ProactiveSendResult> }
  >;
  private readonly pendingAdminTasks: Set<Promise<void>>;
  private readonly pendingHarvestTasks: Set<Promise<void>>;
  private readonly harvestingSeqs: Set<number>;
  private readonly harvestedSeqs: Set<number>;
  private readonly harvestTimestamps: number[];
  private nextOwnerRecoveryAt = 0;
  private outboxFlushInFlight: Promise<number> | null = null;
  private outboxFlushRequested = false;
  private outboxFlushTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly outboxItemTimeoutMs: number;

  get active(): AbortController | null {
    return this.guiActive;
  }

  set active(value: AbortController | null) {
    this.guiActive = value;
    if (!value) {
      this.guiActiveEvent = undefined;
      this.drainGuiWaiters();
    }
  }

  private isBusy(): boolean {
    return Boolean(this.jobActive || this.guiActive);
  }

  private drainGuiWaiters(): void {
    while (!this.guiActive && this.guiWaiters.length > 0) {
      const next = this.guiWaiters.shift()!;
      if (next.isCancelled()) {
        continue;
      }
      const abort = new AbortController();
      this.guiActive = abort;
      this.guiActiveEvent = next.event;
      next.grant(abort);
      return;
    }
  }

  private acquireGuiLock(options: {
    event?: AdminEventLike;
    signal?: AbortSignal;
    waitTimeoutMs?: number;
  }): Promise<{ abort: AbortController; release: () => void }> {
    const { event, signal, waitTimeoutMs } = options;
    if (this.stopped || signal?.aborted || this.controller.signal.aborted) {
      return Promise.reject(new GuiLockWaitError('aborted', 'Aborted while waiting for GUI slot'));
    }
    const makeLease = (abort: AbortController): { abort: AbortController; release: () => void } => {
      let released = false;
      return {
        abort,
        release: () => {
          if (released) return;
          released = true;
          if (this.guiActive === abort) {
            this.guiActive = null;
            this.guiActiveEvent = undefined;
            this.drainGuiWaiters();
          }
        },
      };
    };
    if (!this.guiActive && this.guiWaiters.length === 0) {
      const abort = new AbortController();
      this.guiActive = abort;
      this.guiActiveEvent = event;
      return Promise.resolve(makeLease(abort));
    }
    return new Promise<{ abort: AbortController; release: () => void }>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const cleanup = (): void => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        signal?.removeEventListener('abort', onAbort);
        this.controller.signal.removeEventListener('abort', onAbort);
      };
      const removeWaiter = (): void => {
        const idx = this.guiWaiters.indexOf(waiter);
        if (idx >= 0) {
          this.guiWaiters.splice(idx, 1);
        }
      };
      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        cleanup();
        removeWaiter();
        reject(new GuiLockWaitError('aborted', 'Aborted while waiting for GUI slot'));
      };
      const onTimeout = (): void => {
        if (settled) return;
        settled = true;
        cleanup();
        removeWaiter();
        reject(new GuiLockWaitError('timeout', 'Automation GUI busy; skipped proactive send'));
      };
      const waiter: GuiLockWaiter = {
        event,
        isCancelled: () =>
          settled || this.stopped || Boolean(signal?.aborted) || this.controller.signal.aborted,
        grant: (abort: AbortController) => {
          settled = true;
          cleanup();
          resolve(makeLease(abort));
        },
      };
      this.guiWaiters.push(waiter);
      signal?.addEventListener('abort', onAbort, { once: true });
      this.controller.signal.addEventListener('abort', onAbort, { once: true });
      if (
        typeof waitTimeoutMs === 'number' &&
        Number.isFinite(waitTimeoutMs) &&
        waitTimeoutMs >= 0
      ) {
        timer = setTimeout(onTimeout, waitTimeoutMs);
        timer.unref?.();
      }
    });
  }

  async withGuiLock<T>(
    options: {
      event?: AdminEventLike;
      signal?: AbortSignal;
      waitTimeoutMs?: number;
    },
    task: (abort: AbortController) => Promise<T>,
  ): Promise<T> {
    const lease = await this.acquireGuiLock(options);
    try {
      if (this.stopped || options.signal?.aborted || this.controller.signal.aborted) {
        throw new GuiLockWaitError('aborted', 'Aborted while waiting for GUI slot');
      }
      return await task(lease.abort);
    } finally {
      lease.release();
    }
  }

  get memoDeliveryOutcomeReporter(): HubService['reportMemoDeliveryOutcome'] | undefined {
    return this._memoDeliveryOutcomeReporter;
  }

  set memoDeliveryOutcomeReporter(reporter: HubService['reportMemoDeliveryOutcome'] | undefined) {
    this.setMemoDeliveryOutcomeReporter(reporter);
  }

  setMemoDeliveryOutcomeReporter(reporter?: HubService['reportMemoDeliveryOutcome']): void {
    this._memoDeliveryOutcomeReporter = reporter;
    if (reporter && !this.stopped) {
      try {
        this.store.db
          .prepare('UPDATE memo_outcome_outbox SET next_retry_at = NULL WHERE acked_at IS NULL')
          .run();
      } catch {}
      this.scheduleMemoOutcomeOutboxFlush();
    }
  }

  constructor({
    store,
    listener,
    llm,
    cua,
    wxarcHome,
    resolveSource = sourceMessage,
    resolveTarget,
    resolveGroupMembers,
    personas,
    enrich = async (event: any) => event,
    identify = async (event: any) => event,
    prepareOutgoingImage = prepareImage,
    stickerLibrary,
    stickerAutoTagger,
    stickerAutoTag = true,
    stickerReader,
    outgoingStickerSender,
    stickerAutoHarvest = true,
    maxStickerHarvestPerMinute = DEFAULT_MAX_STICKER_HARVEST_PER_MINUTE,
    resolveChatCircle,
    adminMediaPendingNotifier,
    memoEligibilityChecker,
    memoDeliveryOutcomeReporter,
    outboxItemTimeoutMs = DEFAULT_OUTBOX_ITEM_TIMEOUT_MS,
    adminImagePendingPollMs = DEFAULT_ADMIN_IMAGE_PENDING_POLL_MS,
    adminImagePendingMaxWaitMs = DEFAULT_ADMIN_IMAGE_PENDING_MAX_WAIT_MS,
    logger,
    directGroupDecision = false,
    now = Date.now,
    proactiveRetryDelaysMs = DEFAULT_PROACTIVE_RETRY_DELAYS_MS,
    proactiveGuiWaitTimeoutMs = DEFAULT_PROACTIVE_GUI_WAIT_MS,
  }: AutomationOptions) {
    this.store = store;
    this.listener = listener;
    this.llm = llm;
    this.cua = cua;
    this.wxarcHome = wxarcHome;
    this.resolveSource = resolveSource;
    this.resolveTarget = resolveTarget;
    this.resolveGroupMembers = resolveGroupMembers;
    this.personas = personas;
    this.enrich = enrich;
    this.identify = identify;
    this.prepareOutgoingImage = prepareOutgoingImage;
    this.stickerLibrary = stickerLibrary;
    this.stickerAutoTagger = stickerAutoTagger;
    this.stickerAutoTag = stickerAutoTag !== false;
    this.stickerReader = stickerReader;
    this.outgoingStickerSender =
      outgoingStickerSender ??
      (cua
        ? new OutgoingStickerSender({
            cua,
            confirm: {
              wxarcHome,
              tail: () => this.tail(),
              ownId: () => this.settings().policy.ownId,
              get wechatRoot() {
                return listener.wechatRoot;
              },
              store: this.store,
              resolveSource: this.resolveSource,
            },
          })
        : undefined);
    this.stickerAutoHarvest = stickerAutoHarvest !== false;
    this.maxStickerHarvestPerMinute = Math.max(1, maxStickerHarvestPerMinute);
    this.resolveChatCircle = resolveChatCircle;
    this.adminMediaPendingNotifier = adminMediaPendingNotifier;
    this.memoEligibilityChecker = memoEligibilityChecker;
    this._memoDeliveryOutcomeReporter = memoDeliveryOutcomeReporter;
    this.outboxItemTimeoutMs =
      typeof outboxItemTimeoutMs === 'number' &&
      Number.isFinite(outboxItemTimeoutMs) &&
      outboxItemTimeoutMs > 0
        ? Math.floor(outboxItemTimeoutMs)
        : DEFAULT_OUTBOX_ITEM_TIMEOUT_MS;
    this.adminImagePendingPollMs =
      typeof adminImagePendingPollMs === 'number' &&
      Number.isFinite(adminImagePendingPollMs) &&
      adminImagePendingPollMs >= 0
        ? adminImagePendingPollMs
        : DEFAULT_ADMIN_IMAGE_PENDING_POLL_MS;
    this.adminImagePendingMaxWaitMs =
      typeof adminImagePendingMaxWaitMs === 'number' &&
      Number.isFinite(adminImagePendingMaxWaitMs) &&
      adminImagePendingMaxWaitMs >= 0
        ? adminImagePendingMaxWaitMs
        : DEFAULT_ADMIN_IMAGE_PENDING_MAX_WAIT_MS;
    this.logger = logger;
    this.directGroupDecision = directGroupDecision;
    this.now = now;
    this.proactiveRetryDelaysMs = proactiveRetryDelaysMs;
    this.proactiveGuiWaitTimeoutMs =
      typeof proactiveGuiWaitTimeoutMs === 'number' &&
      Number.isFinite(proactiveGuiWaitTimeoutMs) &&
      proactiveGuiWaitTimeoutMs >= 0
        ? Math.floor(proactiveGuiWaitTimeoutMs)
        : DEFAULT_PROACTIVE_GUI_WAIT_MS;
    const leasePath = join(store.dir, 'automation-owner.sqlite');
    this.lease = new DatabaseSync(leasePath);
    chmodSync(leasePath, 0o600);
    try {
      this.lease.exec(
        'PRAGMA locking_mode=EXCLUSIVE; CREATE TABLE IF NOT EXISTS owner (id INTEGER); BEGIN EXCLUSIVE;',
      );
    } catch (e) {
      this.lease.close();
      throw new Error('已有自动处理实例使用此目录，请勿同时启动多个实例', { cause: e });
    }
    this.stopped = false;
    this.jobActive = null;
    this.guiActive = null;
    this.lastError = null;
    this.controller = new AbortController();
    this.proactiveQueue = Promise.resolve();
    this.proactiveQueueDepth = 0;
    this.activeProactiveId = null;
    this.inFlightProactive = new Map();
    this.pendingAdminTasks = new Set();
    this.pendingHarvestTasks = new Set();
    this.harvestingSeqs = new Set();
    this.harvestedSeqs = new Set();
    this.harvestTimestamps = [];
    store.db.exec(`CREATE TABLE IF NOT EXISTS automation_jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT, event_seq INTEGER NOT NULL UNIQUE, source_key TEXT NOT NULL UNIQUE,
      revision INTEGER NOT NULL, event TEXT NOT NULL, rule TEXT NOT NULL, status TEXT NOT NULL,
      decision TEXT, detail TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS automation_config (id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL, policy TEXT NOT NULL, cursor INTEGER NOT NULL);`);
    const jobColumns = store.db
      .prepare('PRAGMA table_info(automation_jobs)')
      .all() as unknown as Array<{ name: string }>;
    if (!jobColumns.some((c) => c.name === 'attempted_at')) {
      store.db.exec('ALTER TABLE automation_jobs ADD COLUMN attempted_at INTEGER');
    }
    const configColumns = store.db
      .prepare('PRAGMA table_info(automation_config)')
      .all() as unknown as Array<{ name: string }>;
    if (!configColumns.some((c) => c.name === 'owner_revision')) {
      store.db.exec('ALTER TABLE automation_config ADD COLUMN owner_revision INTEGER');
      store.db.exec('UPDATE automation_config SET owner_revision = revision WHERE owner_revision IS NULL');
    }
    store.db
      .prepare(
        'INSERT OR IGNORE INTO automation_config(id, revision, policy, cursor, owner_revision) VALUES (1,0,?,?,0)',
      )
      .run(JSON.stringify(DEFAULT), this.tail());
    store.db
      .prepare(
        "UPDATE automation_jobs SET status='uncertain',detail='服务在发送过程中停止，请核对微信后处理；不会自动重发',updated_at=? WHERE status='sending'",
      )
      .run(now());
    store.db
      .prepare(
        "UPDATE automation_jobs SET status='failed',detail='服务在处理过程中停止；本次未自动重试',updated_at=? WHERE status IN ('processing','preparing')",
      )
      .run(now());
    store.db.exec(`CREATE TABLE IF NOT EXISTS automation_deliveries (
      job_id INTEGER NOT NULL,part_index INTEGER NOT NULL,text TEXT NOT NULL,status TEXT NOT NULL,detail TEXT NOT NULL DEFAULT '',updated_at INTEGER NOT NULL,
      PRIMARY KEY(job_id,part_index));`);
    store.db
      .prepare(
        "UPDATE automation_deliveries SET status='uncertain',detail='发送中重启，未自动重放',updated_at=? WHERE status='sending'",
      )
      .run(now());
    store.db
      .prepare(
        "UPDATE automation_jobs SET status='uncertain',detail='分条发送结果待核实；不会自动重放' WHERE id IN (SELECT job_id FROM automation_deliveries WHERE status='uncertain') AND status NOT IN ('sent','uncertain')",
      )
      .run();
    store.db
      .prepare(
        "UPDATE automation_jobs SET status='partial',detail='服务停止，部分消息已发送；其余未自动重放' WHERE status='failed' AND id IN (SELECT job_id FROM automation_deliveries WHERE status='sent')",
      )
      .run();
    store.db.exec(
      'CREATE TABLE IF NOT EXISTS wxarc_retries(job_id INTEGER PRIMARY KEY,part INTEGER NOT NULL,attempt INTEGER NOT NULL,due INTEGER NOT NULL)',
    );
    const deliveryColumns = store.db
      .prepare('PRAGMA table_info(automation_deliveries)')
      .all() as unknown as Array<{ name: string }>;
    if (!deliveryColumns.some((c) => c.name === 'clicked_at')) {
      store.db.exec('alter table automation_deliveries add column clicked_at INTEGER');
    }
    store.db.exec(`CREATE TABLE IF NOT EXISTS proactive_deliveries (
      id TEXT PRIMARY KEY,
      idempotency_key TEXT NOT NULL UNIQUE,
      session TEXT NOT NULL,
      parts_json TEXT NOT NULL,
      mode TEXT NOT NULL,
      status TEXT NOT NULL,
      detail TEXT NOT NULL DEFAULT '',
      reason TEXT NOT NULL DEFAULT '',
      clicked_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )`);
    store.db.exec(
      'CREATE INDEX IF NOT EXISTS idx_proactive_deliveries_session_created ON proactive_deliveries (session, created_at DESC)',
    );
    const proactiveColumns = store.db.prepare('PRAGMA table_info(proactive_deliveries)').all();
    for (const column of ['own_id', 'persona_id', 'memo_ref_json', 'require_owner_id', 'origin_meta']) {
      if (!proactiveColumns.some((item) => item.name === column)) {
        store.db.exec('ALTER TABLE proactive_deliveries ADD COLUMN ' + column + ' TEXT');
      }
    }
    if (!proactiveColumns.some((item) => item.name === 'owner_revision')) {
      store.db.exec('ALTER TABLE proactive_deliveries ADD COLUMN owner_revision INTEGER');
    }
    store.db.exec(`CREATE TABLE IF NOT EXISTS memo_outcome_outbox (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      job_id INTEGER,
      memo_id TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      created_at INTEGER NOT NULL,
      acked_at INTEGER,
      next_retry_at INTEGER
    )`);
    const outboxColumns = store.db
      .prepare('PRAGMA table_info(memo_outcome_outbox)')
      .all() as unknown as Array<{ name: string }>;
    if (!outboxColumns.some((c) => c.name === 'next_retry_at')) {
      store.db.exec('ALTER TABLE memo_outcome_outbox ADD COLUMN next_retry_at INTEGER');
    }
    store.db.exec(
      'CREATE INDEX IF NOT EXISTS idx_memo_outcome_outbox_unacked ON memo_outcome_outbox (acked_at, id)',
    );
    store.db
      .prepare(
        "UPDATE proactive_deliveries SET status='uncertain',detail='Interrupted during active send before restart; never automatically replayed',updated_at=? WHERE status='sending'",
      )
      .run(now());
    this.archiveHistory = archiveHistory;
    this.batches = new ChatBatches(this as any);
    this.reconcileMissingMemoOutcomes();
    if (this._memoDeliveryOutcomeReporter) {
      this.scheduleMemoOutcomeOutboxFlush();
    }
  }

  tail(): number {
    const row = this.store.db.prepare('SELECT COALESCE(MAX(seq),0) AS n FROM events').get() as {
      n: number;
    };
    return row.n;
  }

  settings(): AutomationSettings {
    const r = this.store.db.prepare('SELECT * FROM automation_config WHERE id=1').get() as {
      revision: number;
      owner_revision?: number | null;
      policy: string;
      cursor: number;
    };
    const ownerRevision =
      typeof r.owner_revision === 'number' && Number.isFinite(r.owner_revision)
        ? Math.trunc(r.owner_revision)
        : r.revision;
    return {
      revision: r.revision,
      ownerRevision,
      policy: policyDefaults(JSON.parse(r.policy) as Record<string, any>),
      cursor: r.cursor,
    };
  }

  save(policy: unknown, revision: number): AutomationSettings {
    const next = validatePolicy(policy);
    const current = this.settings();
    if (next.personaId) {
      this.personas?.ready(next.personaId);
    }
    if (revision !== current.revision) {
      throw new Error('设置已更新，请刷新后重试');
    }
    for (const rule of next.rules) {
      if (rule.personaId) this.personas?.ready(rule.personaId);
    }
    const db = this.store.db;
    const changed = (event: AdminEventLike): boolean =>
      chatPolicyChanged(current.policy, next, event);
    const nextRevision = revision + 1;
    const prevOwnerId = resolveOwnerId(current.policy);
    const nextOwnerId = resolveOwnerId(next);
    const nextOwnerRevision =
      nextOwnerId !== prevOwnerId ? current.ownerRevision + 1 : current.ownerRevision;
    const cursor = !next.enabled || !current.policy.enabled ? this.tail() : current.cursor;
    const cancelledRuns: string[] = [];
    db.exec('BEGIN IMMEDIATE');
    try {
      const update = db.prepare(
        'UPDATE automation_config SET revision=?,policy=?,cursor=?,owner_revision=? WHERE id=1 AND revision=?',
      ).run(nextRevision, JSON.stringify(next), cursor, nextOwnerRevision, revision);
      if (!update.changes) throw new Error('设置已更新，请刷新后重试');
      const jobs = db.prepare(
        "SELECT id,source_key,event,status FROM automation_jobs WHERE revision=? AND status IN ('queued','draft','processing','preparing','sending','agent_running','agent_waiting','retry_wait')",
      ).all(revision) as unknown as Array<{
        id: number;
        source_key: string;
        event: string;
        status: string;
      }>;
      const carry = db.prepare('UPDATE automation_jobs SET revision=? WHERE id=?');
      const cancel = db.prepare("UPDATE automation_jobs SET status='cancelled',detail='设置已改变',updated_at=? WHERE id=?");
      const cancelledMemoJobs: Array<{ id: number; source_key: string; event: Record<string, any> }> = [];
      for (const job of jobs) {
        const parsedEvent = JSON.parse(job.event) as Record<string, any>;
        if (!changed(parsedEvent)) {
          carry.run(nextRevision, job.id);
        } else if (!['preparing', 'sending', 'processing'].includes(job.status)) {
          cancel.run(this.now(), job.id);
          if (parsedEvent?.memoTrigger?.memoId) {
            cancelledMemoJobs.push({ id: job.id, source_key: job.source_key, event: parsedEvent });
          }
        }
      }
      if (this.agentBridge && db.prepare("SELECT 1 FROM sqlite_master WHERE name='dsh_runs'").get()) {
        const runs = db.prepare("SELECT id,event FROM dsh_runs WHERE status IN ('admitting','running','waiting')").all() as unknown as Array<{ id: string; event: string }>;
        for (const run of runs) {
          if (changed(JSON.parse(run.event))) cancelledRuns.push(run.id);
        }
      }
      for (const memoJob of cancelledMemoJobs) {
        const payload = this.buildMemoJobOutcomeInput(memoJob, {
          outcome: 'skipped',
          reasonCode: 'policy_changed',
          detail: '设置已改变',
          retryable: false,
        });
        if (payload) {
          this.insertMemoOutcomeRow(payload, memoJob.id);
        }
      }
      db.exec('COMMIT');
      if (cancelledMemoJobs.length > 0) {
        this.scheduleMemoOutcomeOutboxFlush();
      }
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    if (this.jobActiveEvent && changed(this.jobActiveEvent)) this.jobActive?.abort();
    if (this.guiActiveEvent && changed(this.guiActiveEvent)) this.guiActive?.abort();
    for (const id of cancelledRuns) this.agentBridge?.cancel(id, '本会话设置已改变');
    this.agentBridge?.syncLoadedConversations?.();
    return this.settings();
  }

  jobs(limit = 50): AutomationJob[] {
    const rows = this.store.db
      .prepare('SELECT * FROM automation_jobs ORDER BY id DESC LIMIT ?')
      .all(limit) as unknown as AutomationJobRow[];
    return rows.map((r) => ({
      ...r,
      deliveries: this.deliveryParts(r.id),
      event: JSON.parse(r.event) as Record<string, any>,
      rule: JSON.parse(r.rule) as Record<string, any>,
      decision: r.decision ? (JSON.parse(r.decision) as Record<string, any>) : null,
    }));
  }

  job(id: number): AutomationJob {
    const row = this.store.db
      .prepare('SELECT * FROM automation_jobs WHERE id=?')
      .get(id) as AutomationJobRow | undefined;
    if (!row) {
      throw new Error('处理记录不存在');
    }
    return {
      ...row,
      deliveries: this.deliveryParts(row.id),
      event: JSON.parse(row.event) as Record<string, any>,
      rule: JSON.parse(row.rule) as Record<string, any>,
      decision: row.decision ? (JSON.parse(row.decision) as Record<string, any>) : null,
    };
  }

  deliveryParts(id: number): DeliveryPartRow[] {
    return this.store.db
      .prepare('SELECT * FROM automation_deliveries WHERE job_id=? ORDER BY part_index')
      .all(id) as unknown as DeliveryPartRow[];
  }

  state(id: number, status: string, detail = '', decision?: unknown): void {
    this.store.db
      .prepare(
        'UPDATE automation_jobs SET status=?,detail=?,decision=COALESCE(?,decision),updated_at=? WHERE id=?',
      )
      .run(status, detail, decision ? JSON.stringify(decision) : null, this.now(), id);
  }

  private runInImmediateTransaction<T>(fn: () => T): T {
    this.store.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.store.db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        this.store.db.exec('ROLLBACK');
      } catch {}
      throw err;
    }
  }

  private transitionJobStateWithMemoOutcome(
    jobId: number,
    nextStatus: string,
    detail: string,
    options?: {
      decision?: unknown;
      beforeState?: () => void;
      outcome?: {
        outcome: MemoDeliveryStatus;
        reasonCode?: string | null;
        detail?: string | null;
        sentText?: string | null;
        retryable?: boolean;
      } | null;
    },
  ): void {
    let enqueued = false;
    this.runInImmediateTransaction(() => {
      options?.beforeState?.();
      this.state(jobId, nextStatus, detail, options?.decision);
      if (options?.outcome) {
        const updatedJob = this.job(jobId);
        const payload = this.buildMemoJobOutcomeInput(updatedJob, options.outcome);
        if (payload) {
          this.insertMemoOutcomeRow(payload, jobId);
          enqueued = true;
        }
      }
    });
    if (enqueued) {
      this.scheduleMemoOutcomeOutboxFlush();
    }
  }

  status(): Record<string, unknown> {
    const { policy, revision, ownerRevision } = this.settings();
    const countRows = this.store.db
      .prepare('SELECT status,COUNT(*) AS n FROM automation_jobs GROUP BY status')
      .all() as unknown as Array<{ status: string; n: number }>;
    return {
      enabled: policy.enabled,
      mode: policy.mode,
      revision,
      ownerRevision,
      configured: Boolean(
        policy.provider &&
          policy.model &&
          policy.ownId &&
          (policy.rules.length || policy.allChats || policy.moments !== 'off') &&
          policy.instructions,
      ),
      active: this.isBusy(),
      lastError: this.lastError,
      momentsNotBefore: policy.momentsNotBefore,
      momentsWaiting: policy.moments === 'send' && this.now() < policy.momentsNotBefore,
      counts: Object.fromEntries(countRows.map((r) => [r.status, r.n])),
    };
  }

  setAdminWechatHandler(handler?: AdminWechatHandler): void {
    this.adminWechatHandler = handler;
  }

  setAdminMediaPendingNotifier(fn?: (id: string, pending: boolean) => void): void {
    this.adminMediaPendingNotifier = fn;
  }

  private dispatchAdminReplyAsync(
    replySession: string,
    eventSeq: number,
    replyText: string,
    replyImagePath?: string,
    expectedOwnerRevision?: number,
  ): void {
    const liveSnap = this.settings();
    const pinnedOwnerId = replySession.trim() || resolveOwnerId(liveSnap.policy);
    const pinnedOwnerRevision =
      typeof expectedOwnerRevision === 'number' && Number.isFinite(expectedOwnerRevision)
        ? Math.trunc(expectedOwnerRevision)
        : liveSnap.ownerRevision;
    const replyKey = 'admin-wechat-reply:' + eventSeq;
    const task = (async () => {
      const result = await this.sendProactive({
        session: replySession,
        text: replyText,
        imagePath: replyImagePath,
        idempotencyKey: replyKey,
        mode: 'send',
        reason: 'admin_wechat_handler',
        ...(pinnedOwnerId ? { requireOwnerId: pinnedOwnerId } : {}),
        ownerRevision: pinnedOwnerRevision,
      });
      if (result.status !== 'sent' && result.status !== 'staged') {
        this.logger?.warn?.(
          `管理员微信自动回复未送达（session=${replySession}, key=${replyKey}, status=${result.status}）：${result.detail || '未知原因'}`,
        );
        if (result.status === 'failed' && replyImagePath && replyText.trim()) {
          const fallbackResult = await this.sendProactive({
            session: replySession,
            text: replyText,
            idempotencyKey: replyKey + ':text-fallback',
            mode: 'send',
            reason: 'admin_wechat_handler_text_fallback',
            ...(pinnedOwnerId ? { requireOwnerId: pinnedOwnerId } : {}),
            ownerRevision: pinnedOwnerRevision,
          });
          if (fallbackResult.status !== 'sent' && fallbackResult.status !== 'staged') {
            this.logger?.warn?.(
              `管理员微信纯文字降级回复未送达（session=${replySession}, key=${replyKey}:text-fallback, status=${fallbackResult.status}）：${fallbackResult.detail || '未知原因'}`,
            );
          }
        }
      }
    })().catch((err) => {
      this.logger?.warn?.(
        '管理员微信自动回复发送失败：' + (err instanceof Error ? err.message : String(err)),
      );
    });
    this.pendingAdminTasks.add(task);
    void task.finally(() => this.pendingAdminTasks.delete(task));
  }

  private dispatchAdminMultimodalAsync(params: {
    source: Record<string, any>;
    event: Record<string, any>;
    baseLocalType: number;
    ownerId: string;
    ownerRevision: number;
    rule: Record<string, any>;
  }): void {
    const handler = this.adminWechatHandler;
    if (!handler) {
      return;
    }
    const { source, event, baseLocalType, ownerId, ownerRevision, rule } = params;
    const notify = this.adminMediaPendingNotifier;
    const holdId = `owner-media:${event.seq ?? event.id}:${this.now()}`;
    try {
      notify?.(holdId, true);
    } catch {
      void 0;
    }
    const task = (async () => {
      try {
        let enriched = source;
        const outerTimeoutMs = Math.max(150_000, this.adminImagePendingMaxWaitMs + 30_000);
        const signal = AbortSignal.any([
          this.controller.signal,
          AbortSignal.timeout(outerTimeoutMs),
        ]);
        const startedAt = this.now();
        while (!this.stopped && !signal.aborted) {
          try {
            enriched = (await this.enrich(source, rule, signal)) || source;
            break;
          } catch (err) {
            const code = (err as { code?: string } | null)?.code;
            const elapsedMs = this.now() - startedAt;
            if (
              code === 'WXARC_IMAGE_PENDING' &&
              !this.stopped &&
              !signal.aborted &&
              elapsedMs < this.adminImagePendingMaxWaitMs
            ) {
              const waitMs = Math.min(
                this.adminImagePendingPollMs,
                Math.max(0, this.adminImagePendingMaxWaitMs - elapsedMs),
              );
              try {
                await pause(waitMs, undefined, { signal });
              } catch (sleepErr) {
                if (!this.stopped && !this.controller.signal.aborted) {
                  this.logger?.warn?.(
                    '主人微信多模态旁路等待原图超时，已降级透传：' +
                      (sleepErr instanceof Error ? sleepErr.message : String(sleepErr)),
                  );
                }
                break;
              }
              continue;
            }
            this.logger?.warn?.(
              '主人微信多模态旁路预处理失败，已降级透传：' +
                (err instanceof Error ? err.message : String(err)),
            );
            break;
          }
        }
        if (this.stopped || this.controller.signal.aborted) {
          return;
        }
        const liveSettings = this.settings();
        if (
          liveSettings.ownerRevision !== ownerRevision ||
          resolveOwnerId(liveSettings.policy) !== ownerId
        ) {
          return;
        }
        const adminMsg = buildAdminWechatMessage(source, enriched, event, baseLocalType);
        try {
          const res = (await handler(adminMsg)) as AdminWechatHandleResult | void;
          if (res?.handled === true && (res.replyText || res.imagePath)) {
            this.dispatchAdminReplyAsync(
              ownerId,
              event.seq,
              res.replyText || '',
              res.imagePath,
              ownerRevision,
            );
          }
        } catch (err) {
          this.logger?.warn?.(
            '管理员微信多模态消息处理失败：' + (err instanceof Error ? err.message : String(err)),
          );
        }
      } finally {
        try {
          notify?.(holdId, false);
        } catch {
          void 0;
        }
      }
    })().catch((err) => {
      this.logger?.warn?.(
        '管理员微信多模态旁路异常：' + (err instanceof Error ? err.message : String(err)),
      );
    });
    this.pendingAdminTasks.add(task);
    void task.finally(() => this.pendingAdminTasks.delete(task));
  }

  private resolveStickerCircle(session: string): string | undefined {
    const fromResolver = this.resolveChatCircle?.(session);
    if (typeof fromResolver === 'string' && fromResolver.trim()) {
      return fromResolver.trim();
    }
    const fromPersona = this.personas?.getChatCircle?.(session)?.circle;
    return typeof fromPersona === 'string' && fromPersona.trim() ? fromPersona.trim() : undefined;
  }

  private isStickerHarvestBlocked(session: string): boolean {
    if (!session || session === 'filehelper' || session.startsWith('gh_')) {
      return true;
    }
    return this.resolveStickerCircle(session) === 'blocked';
  }

  private recentSessionTextsForSticker(
    session: string,
    beforeSeq: number,
    stickerTs?: number,
    circle?: string,
  ): { texts: string[]; blockedTerms: string[] } {
    if (
      !session ||
      !session.endsWith('@chatroom') ||
      circle === 'owner_private' ||
      circle === 'family' ||
      !Number.isFinite(beforeSeq) ||
      beforeSeq <= 0
    ) {
      return { texts: [], blockedTerms: [] };
    }
    try {
      const rows = this.store.db
        .prepare(
          "SELECT payload FROM events WHERE kind='text' AND seq < ? AND json_extract(payload,'$.session')=? ORDER BY seq DESC LIMIT 6",
        )
        .all(beforeSeq, session) as unknown as Array<{ payload: string }>;
      const texts: string[] = [];
      const blockedTerms: string[] = [];
      for (const row of rows) {
        const parsed = JSON.parse(row.payload) as Record<string, any>;
        for (const field of [parsed.sender, parsed.senderId, parsed.session_name]) {
          if (typeof field === 'string' && field.trim().length >= 2) {
            blockedTerms.push(field.trim());
          }
        }
        const lt = typeof parsed.local_type === 'number' ? parsed.local_type % 4294967296 : 1;
        if (lt !== 1) continue;
        if (
          typeof stickerTs === 'number' &&
          typeof parsed.ts === 'number' &&
          stickerTs - parsed.ts > STICKER_CONTEXT_WINDOW_SECONDS
        ) {
          continue;
        }
        const body = typeof parsed.text === 'string' ? parsed.text.trim() : '';
        if (!body || STICKER_PLACEHOLDER_RE.test(body)) continue;
        texts.push(body);
        if (texts.length >= 3) break;
      }
      return { texts, blockedTerms };
    } catch {
      return { texts: [], blockedTerms: [] };
    }
  }

  private validHarvestSeq(seq: unknown): number | null {
    return typeof seq === 'number' && Number.isFinite(seq) && seq > 0 ? seq : null;
  }

  private beginPassiveHarvestSeq(seq: unknown): boolean {
    const valid = this.validHarvestSeq(seq);
    if (valid === null) {
      return true;
    }
    if (this.harvestedSeqs.has(valid) || this.harvestingSeqs.has(valid)) {
      return false;
    }
    this.harvestingSeqs.add(valid);
    return true;
  }

  private finishHarvestSeq(seq: unknown, completed: boolean): void {
    const valid = this.validHarvestSeq(seq);
    if (valid === null) {
      return;
    }
    this.harvestingSeqs.delete(valid);
    if (!completed) {
      return;
    }
    if (this.harvestedSeqs.size >= 1000) {
      const oldest = this.harvestedSeqs.values().next().value;
      if (oldest !== undefined) {
        this.harvestedSeqs.delete(oldest);
      }
    }
    this.harvestedSeqs.add(valid);
  }

  private isPermanentHarvestOutcome(result: { ok: boolean; skipped?: string }): boolean {
    return result.ok || result.skipped === 'empty' || result.skipped === 'normalize_failed';
  }

  private canStartPassiveHarvest(nowMs: number): boolean {
    const cutoff = nowMs - 60_000;
    while (this.harvestTimestamps.length > 0 && this.harvestTimestamps[0] < cutoff) {
      this.harvestTimestamps.shift();
    }
    return (
      this.pendingHarvestTasks.size < MAX_PENDING_STICKER_HARVESTS &&
      this.harvestTimestamps.length < this.maxStickerHarvestPerMinute
    );
  }

  scheduleStickerAutoTag(stickerId: string): void {
    if (!this.stickerAutoTag || !this.stickerAutoTagger || this.stopped) {
      return;
    }
    this.stickerAutoTagger.schedule(stickerId);
  }

  async harvestEnrichedSticker(
    event: Record<string, any>,
    signal?: AbortSignal,
  ): Promise<void> {
    if (!this.stickerAutoHarvest || !this.stickerLibrary || this.stopped) {
      return;
    }
    const img = event?.image;
    const session = typeof event?.session === 'string' ? event.session.trim() : '';
    if (
      !img ||
      img.sticker !== true ||
      typeof img.path !== 'string' ||
      this.isStickerHarvestBlocked(session)
    ) {
      return;
    }
    const validSeq = this.validHarvestSeq(event.seq);
    if (validSeq !== null && this.harvestedSeqs.has(validSeq)) {
      return;
    }
    let completed = false;
    try {
      const bytes = readFileSync(img.path);
      const circle = this.resolveStickerCircle(session);
      const recent = this.recentSessionTextsForSticker(session, Number(event.seq) || 0, event.ts, circle);
      const meta = extractStickerMetadata(event, recent.texts, img.source, undefined, recent.blockedTerms);
      const result = await this.stickerLibrary.harvest({
        bytes,
        mime: img.mediaType,
        wechatMd5: meta.wechatMd5,
        preview: img.preview,
        source: 'harvest',
        sourceChat: session,
        sourceCircle: circle,
        caption: meta.caption,
        tags: meta.tags,
        blockedTerms: meta.blockedTerms,
        signal,
      });
      completed = this.isPermanentHarvestOutcome(result);
      if ((result.added || result.upgraded) && result.item) {
        this.scheduleStickerAutoTag(result.item.id);
      }
    } catch {
      void 0;
    } finally {
      if (completed) {
        this.finishHarvestSeq(event.seq, true);
      }
    }
  }

  schedulePassiveStickerHarvest(
    event: Record<string, any>,
    opts?: { source?: 'harvest' | 'search'; extraTags?: string[] },
  ): void {
    if (!this.stickerAutoHarvest || !this.stickerLibrary || !this.stickerReader || this.stopped) {
      return;
    }
    const session = typeof event?.session === 'string' ? event.session.trim() : '';
    if (this.isStickerHarvestBlocked(session)) {
      return;
    }
    const nowMs = this.now();
    if (!this.canStartPassiveHarvest(nowMs)) {
      return;
    }
    if (!this.beginPassiveHarvestSeq(event.seq)) {
      return;
    }
    this.harvestTimestamps.push(nowMs);
    const reader = this.stickerReader;
    const library = this.stickerLibrary;
    const circle = this.resolveStickerCircle(session);
    const task = (async () => {
      let completed = false;
      try {
        const signal = AbortSignal.any([this.controller.signal, AbortSignal.timeout(15_000)]);
        const res = await reader.readOnDemand(
          {
            id: Number(event.id),
            kind: String(event.kind || 'text'),
            session,
            text: typeof event.text === 'string' ? event.text : '',
            ts: typeof event.ts === 'number' ? event.ts : undefined,
            local_type: typeof event.local_type === 'number' ? event.local_type : 47,
          },
          signal,
          { refreshKind: 'text', thumbGraceSeconds: 0, fetchTimeoutMs: 10_000 },
        );
        if (res.status !== 'ok' || !res.bytes || !res.image) {
          return;
        }
        const recent = this.recentSessionTextsForSticker(session, Number(event.seq) || 0, event.ts, circle);
        const meta = extractStickerMetadata(
          event,
          recent.texts,
          res.image.source,
          opts?.extraTags,
          recent.blockedTerms,
        );
        const result = await library.harvest({
          bytes: res.bytes,
          mime: res.image.mediaType,
          wechatMd5: meta.wechatMd5,
          preview: res.image.preview,
          source: opts?.source ?? 'harvest',
          sourceChat: session,
          sourceCircle: circle,
          caption: meta.caption,
          tags: meta.tags,
          blockedTerms: meta.blockedTerms,
          signal,
        });
        completed = this.isPermanentHarvestOutcome(result);
        if ((result.added || result.upgraded) && result.item) {
          this.scheduleStickerAutoTag(result.item.id);
        }
      } catch {
        void 0;
      } finally {
        this.finishHarvestSeq(event.seq, completed);
      }
    })();
    this.pendingHarvestTasks.add(task);
    void task.finally(() => this.pendingHarvestTasks.delete(task));
  }

  private harvestOutboundTier2Sticker(
    beforeSeq: number,
    session: string | undefined,
    query?: string,
  ): void {
    if (!this.stickerAutoHarvest || !this.stickerLibrary || !this.stickerReader || !session) {
      return;
    }
    try {
      const ownId = this.settings().policy.ownId;
      const rows = this.store.db
        .prepare("SELECT seq, payload FROM events WHERE seq > ? AND kind='text' ORDER BY seq DESC LIMIT 20")
        .all(beforeSeq) as unknown as Array<{ seq: number; payload: string }>;
      for (const row of rows) {
        const parsed = JSON.parse(row.payload) as Record<string, any>;
        try {
          const verified = this.resolveSource(this.wxarcHome, parsed);
          validateAccount(verified, ownId, this.listener.wechatRoot as string);
          const lt = typeof verified.local_type === 'number' ? verified.local_type % 4294967296 : 0;
          if (verified.session === session && verified.senderId === ownId && lt === 47) {
            this.schedulePassiveStickerHarvest(
              { ...parsed, seq: row.seq },
              { source: 'search', extraTags: query ? [query] : undefined },
            );
            break;
          }
        } catch {
          continue;
        }
      }
    } catch {
      void 0;
    }
  }

  async flushStickerHarvests(): Promise<void> {
    await Promise.allSettled([...this.pendingHarvestTasks]);
  }

  private hasActiveStickerPanelLease(): boolean {
    if (!this.stickers) return false;
    return typeof this.stickers.hasActiveLease === 'function'
      ? Boolean(this.stickers.hasActiveLease())
      : Boolean(this.stickers.lease);
  }

  async collect(
    selectedRows?: Array<{ seq: number; payload: string }>,
    manualAt = 0,
  ): Promise<void> {
    const { policy, revision, ownerRevision, cursor } = this.settings();
    if (!policy.enabled || !this.listener.status().healthy) {
      return;
    }
    const ownerId = resolveOwnerId(policy);
    const rows =
      selectedRows ||
      (this.store.db
        .prepare('SELECT seq,payload FROM events WHERE seq>? ORDER BY seq LIMIT 200')
        .all(cursor) as unknown as Array<{ seq: number; payload: string }>);
    for (const raw of rows) {
      const event: Record<string, any> = {
        ...(JSON.parse(raw.payload) as Record<string, any>),
        seq: raw.seq,
      };
      let rule: any = policy.rules.find(
        (r) => r.kind === event.kind && r.sourceId === (event.kind === 'sns' ? event.user_name : event.session),
      );
      const broad =
        event.kind === 'text'
          ? policy.allChats && event.session !== 'filehelper' && !event.session?.startsWith('gh_')
          : event.kind === 'sns' && policy.moments !== 'off';
      const inPolicyScope = Boolean(rule || broad);
      const isAdminSession = Boolean(
        this.adminWechatHandler &&
          event.kind === 'text' &&
          ownerId &&
          event.session === ownerId,
      );
      let source: any;
      let problem: string | undefined;
      let pendingAdminReply: { replyText?: string; imagePath?: string } | null = null;
      let pendingAdminMultimodal: {
        source: Record<string, any>;
        event: Record<string, any>;
        baseLocalType: number;
        ownerId: string;
        ownerRevision: number;
        rule: Record<string, any>;
      } | null = null;
      const baseLocalType =
        typeof event.local_type === 'number' ? event.local_type % 4294967296 : 0;
      const isSupportedTextType = [1, 3, 34, 43, 47, 49].includes(baseLocalType);
      const hasContent = Boolean(event.text) || baseLocalType === 34 || baseLocalType === 43;
      if (
        (inPolicyScope || isAdminSession) &&
        hasContent &&
        (event.kind === 'sns' || isSupportedTextType) &&
        (manualAt || this.now() / 1000 - event.ts <= policy.maxAgeSeconds) &&
        event.ts <= this.now() / 1000 + 30
      ) {
        try {
          source = this.resolveSource(this.wxarcHome, event);
          validateAccount(source, policy.ownId, this.listener.wechatRoot as string);
          delete source.account;
          const isRouterOwnerDm = Boolean(
            this.adminWechatHandler &&
              source &&
              event.kind === 'text' &&
              ownerId &&
              source.session === ownerId &&
              source.senderId === ownerId,
          );
          if (
            source?.senderId === policy.ownId &&
            !(rule?.testPrefix && event.text.startsWith(rule.testPrefix))
          ) {
            source = null;
          }
          if (
            source &&
            (!source.senderId || source.senderId === policy.ownId) &&
            this.store.db.prepare(
              `SELECT 1 FROM automation_jobs j WHERE json_extract(j.event,'$.session')=?
               AND ((j.status='sent' AND j.updated_at>=? AND json_extract(j.decision,'$.text')=?)
                 OR EXISTS (SELECT 1 FROM automation_deliveries d WHERE d.job_id=j.id
                   AND d.status='sent' AND d.updated_at>=? AND d.text=?)) LIMIT 1`,
            ).get(source.session || '', this.now() - 120000, event.text, this.now() - 120000, event.text)
          ) {
            source = null;
          }
          if (isRouterOwnerDm && source) {
            if (isAdminMultimodalEvent(event)) {
              pendingAdminMultimodal = {
                source,
                event,
                baseLocalType,
                ownerId,
                ownerRevision,
                rule: rule || {
                  kind: 'text',
                  sourceId: ownerId,
                  title: event.session_name || ownerId,
                },
              };
              source = null;
            } else {
              let enrichedSource = source;
              if (
                isQuote(source) &&
                typeof this.listener.enrichQuote === 'function' &&
                !source.quote?.text
              ) {
                try {
                  enrichedSource = (await this.listener.enrichQuote(source)) || source;
                } catch {
                  enrichedSource = source;
                }
              }
              const adminMsg = buildAdminWechatMessage(
                source,
                enrichedSource,
                event,
                baseLocalType,
              );
              try {
                const res = (await this.adminWechatHandler!(adminMsg)) as
                  | AdminWechatHandleResult
                  | void;
                if (res?.handled === true) {
                  source = null;
                  if (res.replyText || res.imagePath) {
                    pendingAdminReply = {
                      replyText: res.replyText,
                      imagePath: res.imagePath,
                    };
                  }
                }
              } catch (err) {
                this.logger?.warn?.(
                  '管理员微信消息处理失败：' + (err instanceof Error ? err.message : String(err)),
                );
              }
            }
          }
          if (!inPolicyScope) {
            source = null;
          }
          if (source?.session?.endsWith('@chatroom') && (source.text?.includes('@') || isQuote(source))) {
            if (isQuote(source) && !source.quote?.sender && this.listener.enrichQuote) {
              const refreshed = await this.listener.enrichQuote(source).catch(() => null);
              if (refreshed?.quote?.status === 'available') source = { ...source, quote: refreshed.quote };
            }
            const identified = await this.identify(source, this.controller.signal);
            source = { ...source, mentions: identified.mentions, botNames: identified.botNames };
          }
          if (source && !rule && this.resolveTarget) {
            rule = await this.resolveTarget(event, this.listener.wechatRoot, this.controller.signal);
          }
        } catch {
          if (inPolicyScope) {
            problem = '消息来源、本人身份或通讯录目标无法核实，未调用 AI';
          }
          source = null;
        }
        rule ||= {
          kind: event.kind,
          sourceId: event.session || event.user_name,
          title: event.session_name || event.user_name || event.session,
        };
      }
      const latest = this.settings();
      if (this.stopped || (latest.revision !== revision &&
        chatPolicyChanged(policy, latest.policy, event))) {
        return;
      }
      this.store.db.exec('BEGIN IMMEDIATE');
      try {
        if (source || problem) {
          this.store.db
            .prepare(
              'INSERT OR IGNORE INTO automation_jobs(event_seq,source_key,revision,event,rule,status,detail,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)',
            )
            .run(
              event.seq,
              source?.sourceKey || `${event.kind}:${event.id}`,
              latest.revision,
              JSON.stringify(
                source
                  ? {
                      ...source,
                      automationOwnId: policy.ownId,
                      personaId: resolveEffectiveChatPolicy(policy, event).personaId,
                      ...(manualAt ? { manualRequestedAt: manualAt } : {}),
                    }
                  : event,
              ),
              JSON.stringify(rule),
              problem ? 'blocked' : 'queued',
              problem || '',
              this.now(),
              this.now(),
            );
        }
        this.store.db
          .prepare('UPDATE automation_config SET cursor=MAX(cursor,?) WHERE id=1 AND revision=?')
          .run(event.seq, latest.revision);
        this.store.db.exec('COMMIT');
      } catch (e) {
        this.store.db.exec('ROLLBACK');
        throw e;
      }
      if (pendingAdminMultimodal) {
        this.dispatchAdminMultimodalAsync(pendingAdminMultimodal);
      }
      if (pendingAdminReply) {
        this.dispatchAdminReplyAsync(
          ownerId,
          event.seq,
          pendingAdminReply.replyText || '',
          pendingAdminReply.imagePath,
          ownerRevision,
        );
      }
      if (
        event.kind === 'text' &&
        baseLocalType === 47 &&
        (manualAt || this.now() / 1000 - event.ts <= Math.max(policy.maxAgeSeconds, 300))
      ) {
        this.schedulePassiveStickerHarvest(event);
      }
    }
  }

  async queueEvent(seq: number, revision: number, allowHistorical = false): Promise<AutomationJob> {
    const current = this.settings();
    if (revision !== current.revision || !current.policy.enabled) {
      throw new Error('请先开启自动处理并刷新设置');
    }
    const raw = this.store.db
      .prepare('SELECT seq,payload FROM events WHERE seq=?')
      .get(seq) as { seq: number; payload: string } | undefined;
    if (!raw) {
      throw new Error('消息不存在');
    }
    const selected = JSON.parse(raw.payload) as Record<string, any>;
    const p = current.policy;
    const rule = p.rules.find(
      (r) => r.kind === selected.kind && r.sourceId === (selected.session || selected.user_name),
    );
    const scope =
      rule ||
      (selected.kind === 'sns'
        ? p.moments !== 'off'
        : p.allChats && selected.session !== 'filehelper' && !selected.session?.startsWith('gh_'));
    const selectedBaseType =
      typeof selected.local_type === 'number' ? selected.local_type % 4294967296 : 0;
    const selectedHasContent =
      Boolean(selected.text) || selectedBaseType === 34 || selectedBaseType === 43;
    if (
      !scope ||
      !selectedHasContent ||
      (selected.kind !== 'sns' && ![1, 3, 34, 43, 47, 49].includes(selectedBaseType)) ||
      (!allowHistorical && this.now() / 1000 - selected.ts > p.maxAgeSeconds)
    ) {
      throw new Error('这条消息不在当前范围或时效内');
    }
    const source = this.resolveSource(this.wxarcHome, selected);
    validateAccount(source, p.ownId, this.listener.wechatRoot as string);
    if (
      source.senderId === p.ownId &&
      !(rule?.testPrefix && selected.text.startsWith(rule.testPrefix))
    ) {
      throw new Error('跳过本人发送的消息');
    }
    await this.collect([raw], allowHistorical ? this.now() : 0);
    if (this.stopped) {
      throw new Error('服务正在停止');
    }
    const result = this.store.db
      .prepare('SELECT id FROM automation_jobs WHERE event_seq=?')
      .get(seq) as { id: number } | undefined;
    if (!result) {
      throw new Error('该消息超时、来自本人、类型或对象不在处理范围内');
    }
    const job = this.job(result.id);
    if (job.event.dshRunId) {
      throw new Error('此消息已交给 DSH，请打开原会话继续，避免重复执行工具');
    }
    if (
      ['failed', 'cancelled'].includes(job.status) ||
      (job.status === 'ignored' && job.revision !== revision)
    ) {
      const event = JSON.parse(raw.payload) as Record<string, any>;
      if (!allowHistorical && this.now() / 1000 - event.ts > current.policy.maxAgeSeconds) {
        throw new Error('消息已过自动处理时效');
      }
      this.store.db
        .prepare(
          "UPDATE automation_jobs SET status='queued',revision=?,detail='用户重新处理此消息',updated_at=? WHERE id=? AND status IN ('failed','cancelled','ignored')",
        )
        .run(revision, this.now(), job.id);
    }
    if (allowHistorical && ['queued'].includes(this.job(result.id).status)) {
      const fresh = this.job(result.id);
      this.store.db
        .prepare('UPDATE automation_jobs SET event=? WHERE id=?')
        .run(JSON.stringify({ ...fresh.event, manualRequestedAt: this.now() }), fresh.id);
    }
    return this.job(result.id);
  }

  previewArticle(seq: number, revision: number): Promise<Record<string, any>> {
    if (this.jobActive || this.stopped) {
      return Promise.reject(new Error('当前已有任务正在处理或服务正在停止'));
    }
    const promise = this._previewArticle(seq, revision);
    this.manual = promise;
    return promise;
  }

  async _previewArticle(seq: number, revision: number): Promise<Record<string, any>> {
    const { policy, revision: currentRevision } = this.settings();
    if (revision !== currentRevision || !policy.enabled || !this.listener.status().healthy) {
      throw new Error('设置已改变或采集未就绪');
    }
    const raw = this.store.db
      .prepare('SELECT payload FROM events WHERE seq=?')
      .get(seq) as { payload: string } | undefined;
    if (!raw) {
      throw new Error('消息不存在');
    }
    const selected: Record<string, any> = {
      ...(JSON.parse(raw.payload) as Record<string, any>),
      seq,
    };
    if (
      selected.kind !== 'text' ||
      selected.local_type % 4294967296 !== 49 ||
      !selected.text.startsWith('[链接]')
    ) {
      throw new Error('仅支持公众号文章');
    }
    let rule: any = policy.rules.find((r) => r.kind === 'text' && r.sourceId === selected.session);
    if (
      !rule &&
      (!policy.allChats || selected.session === 'filehelper' || selected.session.startsWith('gh_'))
    ) {
      throw new Error('消息不在当前处理范围');
    }
    const source = this.resolveSource(this.wxarcHome, selected);
    validateAccount(source, policy.ownId, this.listener.wechatRoot as string);
    if (source.senderId === policy.ownId) {
      throw new Error('跳过本人发送的消息');
    }
    delete source.account;
    this.jobActiveEvent = selected;
    const abort = (this.jobActive = new AbortController());
    const signal = AbortSignal.any([
      abort.signal,
      this.controller.signal,
      AbortSignal.timeout(120000),
    ]);
    try {
      if (!rule && this.resolveTarget) {
        rule = await this.resolveTarget(source, this.listener.wechatRoot, signal);
      }
      const event = await this.enrich(source, rule, signal);
      signal.throwIfAborted();
      if (chatPolicyChanged(policy, this.settings().policy, selected)) {
        throw new Error('设置已改变');
      }
      if (event.article?.status !== 'read') {
        throw new Error('未读到公众号正文');
      }
      if (this.agentBridge) {
        const run = await this.agentBridge.start({ event, rule, policy, preview: true }, signal);
        return { event, rule, run, sent: false };
      }
      const decision = await decide(
        this.llm,
        policy as any,
        event,
        this.recent(event),
        signal,
        this.personas?.context(policy.personaId, event, policy),
      );
      signal.throwIfAborted();
      if (chatPolicyChanged(policy, this.settings().policy, selected)) {
        throw new Error('设置已改变');
      }
      return {
        event,
        rule,
        decision,
        persona: policy.personaId
          ? { id: policy.personaId, name: this.personas?.get(policy.personaId).name }
          : null,
        model: { provider: policy.provider, model: policy.model },
        sent: false,
      };
    } finally {
      this.jobActiveEvent = undefined;
      this.jobActive = null;
    }
  }

  recent(event: Record<string, any>): Array<{ sender: unknown; text: string; time: unknown }> {
    if (event.kind !== 'text') {
      return [];
    }
    const rows = this.store.db
      .prepare(
        "SELECT payload FROM events WHERE kind='text' AND seq<? AND json_extract(payload,'$.session')=? ORDER BY seq DESC LIMIT 12",
      )
      .all(event.seq, event.session) as unknown as Array<{ payload: string }>;
    return rows.reverse().map((r) => {
      const e = JSON.parse(r.payload) as Record<string, any>;
      return { sender: e.sender, text: (e.text || '').slice(0, 1500), time: e.ts };
    });
  }

  assertCurrent(job: AutomationJob, signal: AbortSignal): AutomationPolicy {
    signal.throwIfAborted();
    const current = this.settings();
    if (current.revision !== job.revision &&
      this.store.db.prepare('SELECT revision FROM automation_jobs WHERE id=?').get(job.id)?.revision !== current.revision) {
      throw new Error('设置已改变');
    }
    if (!this.listener.status().healthy) {
      throw new Error('wxarc 采集不健康，暂停发送');
    }
    const acceptedAt = job.event.dshAcceptedAt || job.event.manualRequestedAt;
    const age = acceptedAt ? (this.now() - acceptedAt) / 1000 : this.now() / 1000 - job.event.ts;
    if (age > (acceptedAt ? 1800 : current.policy.maxAgeSeconds)) {
      throw new Error('消息已过自动回复时效');
    }
    if (job.event.dshRunId && this.agentBridge) {
      const run = this.agentBridge.run(job.event.dshRunId);
      if (run?.manual || run?.status === 'manual') {
        throw new Error('用户已在 DSH 接管，停止自动发送');
      }
    }
    return resolveEffectiveChatPolicy(current.policy, job.event);
  }

  private recordOptionalMemory(
    policy: AutomationPolicy,
    job: AutomationJob,
    decision: { memory?: DecisionMemoryItem[]; memoryDiagnostic?: DecisionMemoryDiagnostic },
  ): void {
    const diagnostic = formatMemoryDiagnostic(decision.memoryDiagnostic);
    if (diagnostic) this.logger?.warn?.(`任务 ${job.id} ${diagnostic}`);
    if (job.event.memoTrigger || !this.personas?.remember || !decision.memory?.length) return;
    const remember = (event: Record<string, any>, memory: DecisionMemoryItem[]) => {
      try {
        this.personas.remember(policy.personaId, event, { memory });
      } catch {
        this.logger?.warn?.(`任务 ${job.id} 未能保存聊天偏好，继续处理回复`);
      }
    };
    if (!job.event.batch) {
      remember(job.event, decision.memory);
      return;
    }
    const batch = messagesOf(job.event as any);
    for (const memory of decision.memory) {
      const matching = batch.filter((e) => e.text?.includes(memory.quote));
      if (matching.length === 1) remember(matching[0]!, [memory]);
    }
  }

  async process(): Promise<void> {
    if (this.agentBridge) {
      return this.processNative();
    }
    if (this.jobActive || !this.settings().policy.enabled) {
      return;
    }
    const raw = this.store.db
      .prepare("SELECT id FROM automation_jobs WHERE status='queued' ORDER BY id LIMIT 1")
      .get() as { id: number } | undefined;
    if (!raw) {
      return;
    }
    const job = this.job(raw.id);
    const policy = resolveEffectiveChatPolicy(this.settings().policy, job.event);
    this.jobActiveEvent = job.event;
    this.activeJobId = job.id;
    const abort = (this.jobActive = new AbortController());
    const signal = AbortSignal.any([
      abort.signal,
      this.controller.signal,
      AbortSignal.timeout(120000),
    ]);
    try {
      this.assertCurrent(job, signal);
      if (job.event.memoTrigger) {
        const eligibility = this.checkMemoJobEligibility(job);
        if (!eligibility.eligible) {
          if (eligibility.transient) {
            this.state(job.id, 'queued', eligibility.detail || '便签发送资格检查暂不可用，等待重试');
            return;
          }
          await this.abortIneligibleMemoJob(job, eligibility);
          return;
        }
      }
      const prepared = await this.batches.prepare(job as any, signal);
      if (!prepared) return;
      job.event = prepared.event;
      this.assertCurrent(job, signal);
      this.state(job.id, 'processing');
      try {
        job.event = await this.enrich(job.event, job.rule, signal);
      } catch (e) {
        const err = e as Error & { code?: string };
        if (err.code === 'WXARC_IMAGE_PENDING') {
          this.state(job.id, 'queued', err.message);
          return;
        }
        this.state(
          job.id,
          'blocked',
          signal.aborted ? '读取文章已取消或超时' : e instanceof Error ? e.message : String(e),
        );
        return;
      }
      if (
        isRegularImageEvent(job.event) &&
        job.event.image?.thumbnailOnly === true &&
        isGroupChatEvent(job.event) &&
        !job.event.manualRequestedAt
      ) {
        this.state(job.id, 'ignored', GROUP_THUMB_TIMEOUT_DETAIL);
        return;
      }
      this.assertCurrent(job, signal);
      if (policy.personaId && this.personas) {
        const person = this.personas.get(policy.personaId);
        job.event = {
          ...job.event,
          personaId: person.id,
          personaName: person.name,
          personaRevision: person.revision,
        };
      }
      this.store.db
        .prepare('UPDATE automation_jobs SET event=? WHERE id=?')
        .run(JSON.stringify(job.event), job.id);
      this.store.db
        .prepare('UPDATE automation_jobs SET attempted_at=? WHERE id=?')
        .run(this.now(), job.id);
      if ([3, 43, 47].includes(job.event.local_type % 4294967296)) {
        throw new Error('图片或视频消息需要 DSH 原生 Agent');
      }
      const decision = await decide(
        this.llm,
        policy as any,
        job.event as any,
        this.recent(job.event),
        signal,
        this.personas?.context(policy.personaId, job.event, policy),
      );
      this.assertCurrent(job, signal);
      this.recordOptionalMemory(policy, job, decision);
      const willAutoSend =
        decision.action !== 'ignore' &&
        policy.mode === 'send' &&
        (job.event.kind !== 'sns' ||
          (policy.moments === 'send' &&
            this.now() >= policy.momentsNotBefore &&
            job.event.ts * 1000 >= policy.momentsNotBefore));
      if (willAutoSend) {
        this.state(job.id, 'draft', decision.reason, decision);
        await this.deliver(this.job(job.id), signal);
      } else if (decision.action === 'ignore') {
        this.transitionJobStateWithMemoOutcome(job.id, 'ignored', decision.reason, {
          decision,
          outcome: job.event.memoTrigger
            ? {
                outcome: 'ignored',
                reasonCode: 'already_addressed',
                detail: decision.reason || '模型判断无需提醒',
              }
            : null,
        });
      } else {
        this.transitionJobStateWithMemoOutcome(job.id, 'draft', decision.reason, {
          decision,
          outcome: job.event.memoTrigger
            ? {
                outcome: 'queued',
                reasonCode: 'staged_draft',
                detail: 'staged_draft',
              }
            : null,
        });
      }
    } catch (e) {
      const state = this.job(job.id).status;
      const msg = e instanceof Error ? e.message : String(e);
      if (state === 'sending') {
        const detail = `${msg}。已尝试发送但未能确认结果，请核对微信；不会自动重发`;
        this.transitionJobStateWithMemoOutcome(job.id, 'uncertain', detail, {
          outcome: {
            outcome: 'uncertain',
            reasonCode: 'send_uncertain',
            detail,
          },
        });
      } else if (!['sent', 'uncertain', 'partial', 'cancelled', 'expired', 'superseded'].includes(state)) {
        const detail = signal.aborted
          ? '处理已取消或超时，未确认发送'
          : state === 'preparing'
            ? `${msg}。请检查微信中是否留下未发送草稿。`
            : '处理未完成，请检查模型和配置';
        this.transitionJobStateWithMemoOutcome(job.id, 'failed', detail, {
          outcome: {
            outcome: 'failed',
            reasonCode: 'pre_send_failed',
            detail,
          },
        });
      }
      this.lastError = '有处理记录需要检查';
    } finally {
      this.jobActiveEvent = undefined;
      this.activeJobId = null;
      this.jobActive = null;
    }
    if (!this.stopped) {
      await this.flushMemoOutcomeOutbox();
    }
  }

  async isSessionBusy(
    event: Record<string, any>,
    policy: AutomationPolicy,
    signal: AbortSignal,
  ): Promise<boolean> {
    if (!this.agentBridge) {
      return false;
    }
    const existing =
      typeof this.agentBridge.findConversation === 'function'
        ? this.agentBridge.findConversation(event, policy)
        : undefined;
    const key = existing?.id || workspaceKey(event, policy);
    if (this.agentBridge.creation?.has(key)) {
      return true;
    }
    const startKey = JSON.stringify([
      policy.ownId,
      event.kind,
      event.session || event.user_name,
      resolveEffectiveChatPolicy(policy, event).personaId,
    ]);
    if (this.agentBridge.starting?.has(startKey)) {
      return true;
    }
    const row =
      existing ??
      (this.store.db
        .prepare('SELECT session_id FROM dsh_conversations WHERE id=?')
        .get(key) as { session_id: string } | undefined);
    if (!row) {
      return false;
    }
    if (this.agentBridge.active?.(row.session_id)) {
      return true;
    }
    if (this.agentBridge.ctx?.sessionController?.state) {
      const state = await this.agentBridge.ctx.sessionController.state(
        { sessionId: row.session_id },
        signal,
      );
      if (
        state &&
        (state.running ||
          state.pendingInput?.length ||
          state.queue?.some((item) => item?.placement !== 'context'))
      ) {
        return true;
      }
    }
    return false;
  }

  private async suppressDraft(
    job: AutomationJob,
    run: AgentRunRecord,
    reason: string,
    signal: AbortSignal,
  ): Promise<void> {
    this.batches.ignoreAmbient({ ...job, event: job.event as WxarcEvent }, reason);
    await this.agentBridge?.settleSilence?.(run, this.now(), signal).catch(() => {
      this.logger?.warn?.(`任务 ${job.id} 的静默记录将在下次对话前整理`);
    });
    this.agentBridge?.update(run.id, { status: 'completed', detail: reason });
  }

  async processNative(): Promise<void> {
    if (this.jobActive || !this.settings().policy.enabled || !this.agentBridge) {
      return;
    }
    const abort = (this.jobActive = new AbortController());
    const signal = AbortSignal.any([
      abort.signal,
      this.controller.signal,
      AbortSignal.timeout(120000),
    ]);
    try {
      if (this.stickers) {
        if (this.stickers.panelOpen) {
          await this.withGuiLock({ signal }, (guiAbort) =>
            this.stickers.reconcile(AbortSignal.any([signal, guiAbort.signal])),
          );
        } else {
          await this.stickers.reconcile(signal);
        }
      }
      const previewRuns = this.store.db
        .prepare("SELECT id FROM dsh_runs WHERE preview=1 AND status IN ('admitting','running','waiting')")
        .all() as unknown as Array<{ id: string }>;
      for (const row of previewRuns) {
        await this.agentBridge.poll(row.id, signal);
      }
      const activeJobs = this.store.db
        .prepare("SELECT id FROM automation_jobs WHERE status IN ('agent_running','agent_waiting') ORDER BY id")
        .all() as unknown as Array<{ id: number }>;
      for (const row of activeJobs) {
        const job = this.job(row.id);
        this.jobActiveEvent = job.event;
        this.activeJobId = job.id;
        try {
          if (await this.batches.cancelRequested(job as any)) {
            if (job.event.memoTrigger) {
              await this.reportMemoJobOutcome(this.job(job.id), {
                outcome: 'skipped',
                reasonCode: 'cancelled',
                detail: this.job(job.id).detail || '任务已取消',
              });
            }
            continue;
          }
          const run = await this.agentBridge.poll(job.event.dshRunId, signal);
          if (this.job(job.id).status === 'cancelled') continue;
          if (!run) {
            throw new Error('DSH 任务记录不存在');
          }
          if (['running', 'admitting', 'waiting'].includes(run.status)) {
            this.state(job.id, run.status === 'waiting' ? 'agent_waiting' : 'agent_running', run.detail);
            continue;
          }
          if (run.status !== 'ready') {
            const nextStatus = run.status === 'manual' ? 'manual' : 'failed';
            const detail = run.detail || 'DSH 任务未完成';
            this.transitionJobStateWithMemoOutcome(job.id, nextStatus, detail, {
              outcome: {
                outcome: 'failed',
                reasonCode: run.status === 'manual' ? 'manual_required' : 'agent_run_failed',
                detail,
              },
            });
            continue;
          }
          if (await this.batches.supersede(job as any)) {
            continue;
          }
          if (this.hasActiveStickerPanelLease() && this.stickers?.lease?.runId !== run.id) {
            continue;
          }
          const policy = this.assertCurrent(job, signal);
          const decision = run.decision!;
          if ((decision.action !== 'sticker' || decision.stickerId) && this.stickers) {
            if (this.stickers.panelOpen || this.stickers.lease) {
              await this.withGuiLock({ event: job.event, signal }, (guiAbort) =>
                this.stickers.release(AbortSignal.any([signal, guiAbort.signal])),
              );
            } else {
              await this.stickers.release(signal);
            }
          }
          if (
            decision.action === 'reply' &&
            !job.event.memoTrigger &&
            job.event.kind === 'text'
          ) {
            const replyText = Array.isArray(decision.text)
              ? decision.text.map((part: unknown) => String(part ?? '').trim()).filter(Boolean).join('\n')
              : String(decision.text ?? '').trim();
            const searchStats = this.agentBridge.webSearchStats(run.id);
            const isGroup = isGroupChatEvent(job.event);
            const isAmbient = Boolean(job.event.turnContract?.ambient || job.event.directGroupDecision);
            const unverified = searchStats.succeeded === 0 && Boolean(replyText);
            if (isAmbient && unverified && job.event.freshnessRetried) {
              await this.suppressDraft(job, run, '时效核实未获有效检索结果，放弃主动发言', signal);
              continue;
            }
            const checkFreshness = unverified && !job.event.freshnessRetried &&
              (isAmbient || replyText.length >= 60) &&
              !isShortSingleClarifyQuestion(replyText) &&
              !isClosing({ id: 0, kind: 'text', local_type: 1, text: replyText });
            const checkIdentity = isGroup && Boolean(replyText);
            const shouldAudit = checkFreshness || checkIdentity;
            const audit = shouldAudit
              ? await auditStaleRisk(this.llm, policy, replyText, signal, isGroup ? messagesOf(job.event as WxarcEvent) : undefined)
              : undefined;
            if (shouldAudit) this.assertCurrent(job, signal);
            if (checkIdentity && audit?.identityRisk) {
              const reason = audit.reason
                ? `身份边界拦截：${audit.reason}`
                : '身份边界拦截，放弃发送不实亲身经历或现实代办回复';
              await this.suppressDraft(job, run, reason, signal);
              continue;
            }
            if (isAmbient && audit?.failed) {
              await this.suppressDraft(job, run, '草稿核查异常，暂不主动发言', signal);
              continue;
            }
            if (checkFreshness && audit?.staleRisk) {
              this.agentBridge.update(run.id, {
                status: 'completed',
                detail: audit.reason || '草稿中的公开事实需要核实',
              });
              const retryEvent = { ...job.event, freshnessRetried: true };
              const retryRun = await this.agentBridge.start(
                { jobId: job.id, event: retryEvent, rule: job.rule, policy, nowMs: this.now() },
                signal,
              );
              job.event = {
                ...retryEvent,
                dshRunId: retryRun.id,
                dshSessionId: retryRun.session_id,
                dshAcceptedAt: this.now(),
              };
              this.store.db
                .prepare('UPDATE automation_jobs SET event=?,attempted_at=? WHERE id=?')
                .run(JSON.stringify(job.event), this.now(), job.id);
              this.state(job.id, 'agent_running', '正在核实草稿中的公开事实');
              continue;
            }
            if (job.event.turnContract?.ambient && Array.isArray(decision.text) && decision.text.length > 1) {
              const parts = decision.text
                .map((part: unknown) => String(part ?? '').trim())
                .filter(Boolean);
              decision.text = parts.join('\n');
            }
          }
          this.recordOptionalMemory(policy, job, decision);
          const willAutoSend =
            decision.action !== 'ignore' &&
            policy.mode === 'send' &&
            (job.event.kind !== 'sns' ||
              (policy.moments === 'send' &&
                this.now() >= policy.momentsNotBefore &&
                job.event.ts * 1000 >= policy.momentsNotBefore));
          if (willAutoSend) {
            this.state(job.id, 'draft', decision.reason, decision);
            await this.deliver(this.job(job.id), signal);
          } else if (decision.action === 'ignore') {
            this.transitionJobStateWithMemoOutcome(job.id, 'ignored', decision.reason, {
              decision,
              outcome: job.event.memoTrigger
                ? {
                    outcome: 'ignored',
                    reasonCode: 'already_addressed',
                    detail: decision.reason || '模型判断无需提醒',
                  }
                : null,
            });
            await this.agentBridge.settleSilence?.(run, this.now(), signal).catch(() => {
              this.logger?.warn?.(`任务 ${job.id} 的静默记录将在下次对话前整理`);
            });
          } else {
            this.transitionJobStateWithMemoOutcome(job.id, 'draft', decision.reason, {
              decision,
              outcome: job.event.memoTrigger
                ? {
                    outcome: 'queued',
                    reasonCode: 'staged_draft',
                    detail: 'staged_draft',
                  }
                : null,
            });
          }
          if (['sent', 'ignored'].includes(this.job(job.id).status)) {
            this.agentBridge.update(run.id, { status: 'completed' });
          }
        } catch (e) {
          const status = this.job(job.id).status;
          const msg = e instanceof Error ? e.message : String(e);
          if (!['sent', 'uncertain', 'partial', 'cancelled', 'superseded', 'expired'].includes(status)) {
            const nextStatus = status === 'sending' ? 'uncertain' : 'failed';
            const detail = status === 'sending' ? '已尝试发送但结果未确认，不会重发' : msg;
            this.transitionJobStateWithMemoOutcome(job.id, nextStatus, detail, {
              outcome: {
                outcome: nextStatus,
                reasonCode: nextStatus === 'uncertain' ? 'send_uncertain' : 'pre_send_failed',
                detail,
              },
            });
          }
        }
      }
      if (this.hasActiveStickerPanelLease()) {
        return;
      }
      await this.checkReceipts(signal);
      const retry = this.store.db
        .prepare(
          "select r.* from wxarc_retries r join automation_jobs j on j.id=r.job_id where j.status='retry_wait' and r.due<=? order by r.due limit 1",
        )
        .get(this.now()) as { job_id: number; part: number } | undefined;
      if (retry) {
        await this.retryReply(this.job(retry.job_id), retry.part, signal);
      }
      const openRuns = (): number =>
        (
          this.store.db
            .prepare("SELECT COUNT(*) n FROM dsh_runs WHERE status IN ('admitting','running','waiting')")
            .get() as { n: number }
        ).n;
      if (openRuns() >= 3) {
        return;
      }
      const queuedRows = this.store.db
        .prepare(
          "SELECT MIN(id) id FROM automation_jobs WHERE status='queued' GROUP BY json_extract(event,'$.kind'),COALESCE(json_extract(event,'$.session'),json_extract(event,'$.user_name')) ORDER BY id",
        )
        .all() as unknown as Array<{ id: number }>;
      const preEnrichKey = (ev: Record<string, any>): string =>
        ev.seq !== undefined && ev.seq !== null
          ? `seq:${ev.seq}`
          : `id:${ev.id ?? ''}:${ev.sourceKey ?? ''}`;
      for (const row of queuedRows) {
        if (openRuns() >= 3) {
          break;
        }
        let job = this.job(row.id);
        this.jobActiveEvent = job.event;
        this.activeJobId = job.id;
        if (job.status !== 'queued') {
          continue;
        }
        if (job.event.memoTrigger) {
          const eligibility = this.checkMemoJobEligibility(job);
          if (!eligibility.eligible) {
            if (eligibility.transient) {
              this.state(job.id, 'queued', eligibility.detail || '便签发送资格检查暂不可用，等待重试');
              continue;
            }
            await this.abortIneligibleMemoJob(job, eligibility);
            continue;
          }
        }
        try {
          const plan = this.batches.plan(job as any);
          if (!plan.ready) {
            continue;
          }
          if (await this.isSessionBusy(job.event, this.settings().policy, signal)) {
            continue;
          }
          const preEnrichedByKey = new Map<string, Record<string, any>>();
          if (!job.event.batch) {
            const planJobs = (plan.jobs.length ? plan.jobs : [job]) as AutomationJob[];
            const timedOutJobIds = new Set<number>();
            const timedOutSenders = new Set<string>();
            const hdImageJobIds = new Set<number>();
            let deferBatch = false;
            for (const j of planJobs) {
              if (!isRegularImageEvent(j.event)) {
                continue;
              }
              if (j.event.image) {
                if (
                  j.event.image.thumbnailOnly === true &&
                  isGroupChatEvent(j.event) &&
                  !j.event.manualRequestedAt
                ) {
                  timedOutJobIds.add(j.id);
                  if (typeof j.event.senderId === 'string' && j.event.senderId) {
                    timedOutSenders.add(j.event.senderId);
                  }
                } else {
                  hdImageJobIds.add(j.id);
                }
                continue;
              }
              this.assertCurrent(j, signal);
              try {
                const enriched = (await this.enrich(j.event, j.rule, signal)) || j.event;
                if (
                  enriched.image?.thumbnailOnly === true &&
                  isGroupChatEvent(j.event) &&
                  !j.event.manualRequestedAt
                ) {
                  timedOutJobIds.add(j.id);
                  if (typeof j.event.senderId === 'string' && j.event.senderId) {
                    timedOutSenders.add(j.event.senderId);
                  }
                } else {
                  if (enriched.image && !enriched.image.thumbnailOnly) {
                    hdImageJobIds.add(j.id);
                  }
                  preEnrichedByKey.set(preEnrichKey(j.event), enriched);
                }
              } catch (preErr) {
                const err = preErr as Error & { code?: string };
                if (err.code === 'WXARC_BUSY') {
                  deferBatch = true;
                  break;
                }
                if (err.code === 'WXARC_IMAGE_PENDING') {
                  this.state(j.id, 'queued', err.message);
                  deferBatch = true;
                  break;
                }
                if (j.id !== job.id) {
                  if (this.job(j.id).status !== 'cancelled') {
                    this.state(j.id, 'failed', err.message);
                  }
                  deferBatch = true;
                  break;
                }
                throw preErr;
              }
            }
            if (deferBatch) {
              continue;
            }
            if (timedOutJobIds.size > 0) {
              for (const id of timedOutJobIds) {
                this.state(id, 'ignored', GROUP_THUMB_TIMEOUT_DETAIL);
              }
              const remaining = planJobs.filter((j) => !timedOutJobIds.has(j.id));
              const allRemainingCoupledToTimedOutSender =
                remaining.length > 0 &&
                timedOutSenders.size > 0 &&
                hdImageJobIds.size === 0 &&
                remaining.every(
                  (j) =>
                    typeof j.event.senderId === 'string' &&
                    j.event.senderId.length > 0 &&
                    timedOutSenders.has(j.event.senderId) &&
                    !j.event.manualRequestedAt,
                );
              if (allRemainingCoupledToTimedOutSender) {
                for (const j of remaining) {
                  this.state(j.id, 'ignored', GROUP_THUMB_TIMEOUT_DETAIL);
                }
              }
              continue;
            }
          }
          const preparedJob = (await this.batches.prepare(job as any, signal)) as AutomationJob | null;
          if (!preparedJob) {
            continue;
          }
          job = preparedJob;
          const policy = this.assertCurrent(job, signal);
          if (openRuns() >= 3) {
            break;
          }
          this.state(job.id, 'processing');
          if (job.event.batch) {
            const messages: Array<Record<string, any>> = [];
            for (const e of job.event.batch.messages) {
              const pre = preEnrichedByKey.get(preEnrichKey(e));
              messages.push(pre ? { ...e, ...pre } : await this.enrich(e, job.rule, signal));
            }
            const primary = messages.find((e) => e.sourceKey === job.event.sourceKey) ?? messages.at(-1);
            job.event = {
              ...primary,
              ...(job.event.botDirectedFollowUp ? { botDirectedFollowUp: true } : {}),
              batch: { ...job.event.batch, messages },
            };
          } else {
            const pre = preEnrichedByKey.get(preEnrichKey(job.event));
            job.event = pre ? { ...job.event, ...pre } : await this.enrich(job.event, job.rule, signal);
          }
          if (isGroupChatEvent(job.event) && !job.event.manualRequestedAt) {
            const allMessages = messagesOf(job.event as any) as Array<Record<string, any>>;
            const timedOutGroupImages = allMessages.filter(
              (m) => isRegularImageEvent(m) && m.image?.thumbnailOnly === true,
            );
            if (timedOutGroupImages.length > 0) {
              const timedOutSenders = new Set(
                timedOutGroupImages
                  .map((m) => m.senderId)
                  .filter((s): s is string => typeof s === 'string' && s.length > 0),
              );
              const keptMessages = allMessages.filter(
                (m) => !(isRegularImageEvent(m) && m.image?.thumbnailOnly === true),
              );
              const hasOtherOrHd = keptMessages.some(
                (m) =>
                  (isRegularImageEvent(m) && Boolean(m.image) && !m.image.thumbnailOnly) ||
                  !(typeof m.senderId === 'string' && timedOutSenders.has(m.senderId)),
              );
              if (!hasOtherOrHd || !job.event.batch) {
                this.state(job.id, 'ignored', GROUP_THUMB_TIMEOUT_DETAIL);
                continue;
              }
              job.event = {
                ...(keptMessages.find((e) => e.sourceKey === job.event.sourceKey) ?? keptMessages.at(-1)),
                ...(job.event.botDirectedFollowUp ? { botDirectedFollowUp: true } : {}),
                batch: { ...job.event.batch, messages: keptMessages },
              };
            }
          }
          this.assertCurrent(job, signal);
          const chatState = this.batches.state(job.event as any);
          const gateNowMs = this.now();
          const ambient = needsAmbientDecision(job.event as any, policy, chatState, gateNowMs);
          if (ambient && this.directGroupDecision && policy.mode === 'draft' &&
            resolveEffectiveChatPolicy(policy, job.event).participationMode !== 'quiet') {
            job.event = { ...job.event, directGroupDecision: true };
          } else if (ambient) {
            const batchMessages = messagesOf(job.event as any);
            const beforeSeq = batchMessages[0]?.seq ?? job.event.seq ?? Number.MAX_SAFE_INTEGER;
            const recentRoom = this.batches.recentRoomWindow(job.event as any, beforeSeq, 12);
            const activeHumanDyad = detectActiveHumanDyad(
              recentRoom,
              batchMessages,
              gateNowMs,
              resolveOwnerId(policy),
            );
            const persona = this.personas?.context(policy.personaId, job.event, policy);
            const gate = await decideAmbientTurn(
              this.llm,
              { ...policy, style: persona?.style },
              job.event as any,
              {
                recentRoom,
                activeHumanDyad,
                nowMs: gateNowMs,
              },
              signal,
            );
            this.assertCurrent(job, signal);
            if (!gate.speak) {
              this.batches.ignoreAmbient(job as any, gate.reason);
              continue;
            }
            job.event = {
              ...job.event,
              turnContract: {
                mode: gate.mode === 'silent' ? 'contribute' : gate.mode,
                freshness: 'none',
                ambient: true,
                reason: gate.reason,
              },
            };
          }
          await this.agentBridge.ensure(job.event, job.rule, policy, signal);
          if (policy.personaId && this.personas) {
            const p = this.personas.get(policy.personaId);
            job.event = {
              ...job.event,
              personaId: p.id,
              personaName: p.name,
              personaRevision: p.revision,
            };
          }
          const run = await this.agentBridge.start(
            { jobId: job.id, event: job.event, rule: job.rule, policy, nowMs: gateNowMs },
            signal,
          );
          try {
            this.assertCurrent(job, signal);
          } catch (error) {
            this.agentBridge.cancel(run.id, '任务接收期间设置或状态已改变');
            throw error;
          }
          job.event = {
            ...job.event,
            dshRunId: run.id,
            dshSessionId: run.session_id,
            dshAcceptedAt: this.now(),
          };
          this.store.db
            .prepare('UPDATE automation_jobs SET event=?,attempted_at=? WHERE id=?')
            .run(JSON.stringify(job.event), this.now(), job.id);
          this.batches.admitted(job.event as any);
          this.state(job.id, 'agent_running', '已交给 DSH Agent');
          return;
        } catch (e) {
          const err = e as Error & { code?: string };
          if (err.code === 'WXARC_BUSY') {
            if (this.job(job.id).status === 'processing') {
              this.state(job.id, 'queued', err.message);
            }
            continue;
          }
          if (err.code === 'WXARC_IMAGE_PENDING') {
            this.state(job.id, 'queued', err.message);
            continue;
          }
          if (!['cancelled', 'expired'].includes(this.job(job.id).status)) {
            this.transitionJobStateWithMemoOutcome(job.id, 'failed', err.message, {
              outcome: {
                outcome: 'failed',
                reasonCode: 'pre_send_failed',
                detail: err.message,
              },
            });
          }
          return;
        }
      }
    } finally {
      this.jobActiveEvent = undefined;
      this.activeJobId = null;
      this.jobActive = null;
    }
    if (!this.stopped) {
      await this.flushMemoOutcomeOutbox();
    }
  }

  async resumeJob(id: number, revision: number): Promise<AutomationJob> {
    if (this.jobActive || this.stopped) {
      throw new Error('当前正在处理任务，请稍后');
    }
    const job = this.job(id);
    const current = this.settings();
    if (
      !current.policy.enabled ||
      current.revision !== revision ||
      !job.event.dshRunId ||
      !['failed', 'cancelled', 'manual'].includes(job.status)
    ) {
      throw new Error('仅可继续已停止的 DSH 任务');
    }
    const source = this.resolveSource(this.wxarcHome, job.event);
    validateAccount(source, current.policy.ownId, this.listener.wechatRoot as string);
    const allowed =
      current.policy.rules.some(
        (r) => r.kind === source.kind && r.sourceId === (source.session || source.user_name),
      ) ||
      (source.kind === 'text' &&
        current.policy.allChats &&
        source.session !== 'filehelper' &&
        !source.session?.startsWith('gh_'));
    if (
      !allowed ||
      source.sourceKey !== job.source_key ||
      source.senderId !== job.event.senderId ||
      source.senderId === current.policy.ownId
    ) {
      throw new Error('任务来源或当前处理范围已改变，不能继续');
    }
    this.jobActiveEvent = job.event;
    this.activeJobId = job.id;
    const abort = (this.jobActive = new AbortController());
    const signal = AbortSignal.any([
      abort.signal,
      this.controller.signal,
      AbortSignal.timeout(60000),
    ]);
    try {
      const event = { ...job.event, manualRequestedAt: this.now() };
      const run = await this.agentBridge!.start(
        {
          jobId: job.id,
          event,
          rule: job.rule,
          policy: current.policy,
          resumeFrom: job.event.dshRunId,
        },
        signal,
      );
      this.store.db
        .prepare('UPDATE automation_jobs SET event=?,revision=? WHERE id=?')
        .run(
          JSON.stringify({
            ...event,
            dshRunId: run.id,
            dshSessionId: run.session_id,
            dshAcceptedAt: this.now(),
          }),
          revision,
          id,
        );
      this.state(id, 'agent_running', '已从原 DSH 会话继续，先核对已有执行结果');
      return this.job(id);
    } finally {
      this.jobActiveEvent = undefined;
      this.activeJobId = null;
      this.jobActive = null;
    }
  }

  retryFresh(job: AutomationJob): boolean {
    const p = this.settings().policy;
    return this.now() <= job.event.ts * 1000 + Math.min(p.maxAgeSeconds, 300) * 1000;
  }

  history(job: AutomationJob, part: number): {
    rows: Array<Record<string, any>>;
    matches: Array<Record<string, any>>;
    parts: string[];
    own: string;
  } {
    const own = this.settings().policy.ownId;
    const parts = [job.decision!.text].flat() as string[];
    const storedMentions =
      part === 0 && Array.isArray(job.event.deliveryMentions)
        ? (job.event.deliveryMentions as Array<{
            name?: string;
            uiName?: string;
            nickname?: string;
            groupNickname?: string;
          }>)
        : null;
    let nameGroups: string[] | string[][] = [];
    if (storedMentions && storedMentions.length > 0) {
      nameGroups = storedMentions.map((m) =>
        [m.uiName || m.name, m.nickname, m.groupNickname].filter((n): n is string => Boolean(n)),
      );
    } else {
      const target = part === 0 ? replyTarget(job.event as any, job.decision as any, own) : null;
      const identity = target?.mention ? (target.event as Record<string, any>).senderIdentity : null;
      if (target?.mention && !identity?.uiName) {
        throw Error('无法核对被 @ 成员的名字');
      }
      nameGroups = identity ? [identity.uiName, identity.nickname, identity.groupNickname] : [];
    }
    const rows = this.archiveHistory(
      this.wxarcHome,
      job.event as any,
      own,
      this.listener.wechatRoot as string,
    ) as Array<Record<string, any>>;
    return { rows, matches: matchHistory(rows as any, own, parts[part], nameGroups), parts, own };
  }

  async retryReply(job: AutomationJob, part: number, signal: AbortSignal): Promise<void> {
    try {
      if (!this.retryFresh(job)) {
        const nextStatus = part ? 'partial' : 'expired';
        const detail = '原消息已过补发时限，不再发送';
        this.transitionJobStateWithMemoOutcome(job.id, nextStatus, detail, {
          outcome: {
            outcome: part ? 'uncertain' : 'skipped',
            reasonCode: part ? 'partial_delivery' : 'memo_expired',
            detail,
          },
        });
        return;
      }
      this.assertCurrent(job, signal);
      if (
        job.decision?.action !== 'reply' ||
        this.agentBridge?.run(job.event.dshRunId)?.status !== 'ready'
      ) {
        throw Error('原回复已不适合补发');
      }
      const existing = this.deliveryParts(job.id);
      if (
        existing.length !== part ||
        existing.some((p, i) => p.status !== 'sent' || p.part_index !== i)
      ) {
        throw Error('已有发送尝试或分条记录不一致，未重发');
      }
      const { rows, matches, parts, own } = this.history(job, part);
      const remaining = [...rows];
      for (let i = 0; i < part; i++) {
        const r = remaining[0];
        if (!r || !this.historyMatchPart(job, i, r, own)) {
          throw Error('wxarc 尚不能唯一核对前面已发的分条');
        }
        remaining.shift();
      }
      const hits = matches.filter((m) => remaining.some((r) => r.id === m.id));
      if (remaining.length === 1 && hits.length === 1 && part === parts.length - 1) {
        const detail = 'wxarc 已有本人发出的相同回复（消息 ' + hits[0].id + '），不重复发送';
        this.transitionJobStateWithMemoOutcome(job.id, 'sent', detail, {
          beforeState: () => {
            this.store.db
              .prepare(
                "insert into automation_deliveries(job_id,part_index,text,status,detail,updated_at) values(?,?,?,'sent',?,?)",
              )
              .run(job.id, part, parts[part], detail, this.now());
          },
          outcome: {
            outcome: 'sent',
            detail,
            sentText: formatMemoSentText(job.decision),
          },
        });
        this.agentBridge!.update(job.event.dshRunId, { status: 'completed' });
        return;
      }
      if (remaining.length) {
        throw Error('wxarc 中会话已有新消息或相同内容，停止补发');
      }
      await this.deliver(job, signal, part, { part, rows });
      if (this.job(job.id).status === 'sent') {
        this.agentBridge!.update(job.event.dshRunId, { status: 'completed' });
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (
        !['partial', 'uncertain', 'sent', 'superseded', 'cancelled', 'expired'].includes(
          this.job(job.id).status,
        )
      ) {
        this.transitionJobStateWithMemoOutcome(job.id, part ? 'partial' : 'failed', msg, {
          outcome: {
            outcome: part ? 'uncertain' : 'failed',
            reasonCode: part ? 'partial_delivery' : 'pre_send_failed',
            detail: msg,
          },
        });
      }
    }
  }

  historyMatchPart(job: AutomationJob, i: number, row: Record<string, any>, own: string): boolean {
    const storedMentions =
      i === 0 && Array.isArray(job.event.deliveryMentions)
        ? (job.event.deliveryMentions as Array<{
            name?: string;
            uiName?: string;
            nickname?: string;
            groupNickname?: string;
          }>)
        : null;
    let nameGroups: string[] | string[][] = [];
    if (storedMentions && storedMentions.length > 0) {
      nameGroups = storedMentions.map((m) =>
        [m.uiName || m.name, m.nickname, m.groupNickname].filter((n): n is string => Boolean(n)),
      );
    } else {
      const t = i === 0 ? replyTarget(job.event as any, job.decision as any, own) : null;
      const v = t?.mention ? (t.event as Record<string, any>).senderIdentity : null;
      nameGroups = v ? [v.uiName, v.nickname, v.groupNickname] : [];
    }
    const flatText = [job.decision!.text].flat() as string[];
    return matchHistory([row] as any, own, flatText[i], nameGroups).length === 1;
  }

  async checkReceipts(signal: AbortSignal): Promise<void> {
    if (this.nextReceiptCheck > this.now()) {
      return;
    }
    this.nextReceiptCheck = this.now() + 5000;
    const uncertainParts = this.store.db
      .prepare(
        "select d.* from automation_deliveries d join automation_jobs j on d.job_id=j.id where j.status='uncertain' and d.status='uncertain' and d.clicked_at>=? and json_extract(j.event,'$.kind')='text' and json_extract(j.decision,'$.action')='reply' order by d.updated_at desc limit 20",
      )
      .all(this.now() - 300000) as unknown as DeliveryPartRow[];
    for (const p of uncertainParts) {
      signal.throwIfAborted();
      const j = this.job(p.job_id);
      try {
        const { rows, matches, parts, own } = this.history(j, p.part_index);
        if (
          rows[p.part_index]?.id !== matches[0]?.id ||
          rows.slice(0, p.part_index).some((r, i) => !this.historyMatchPart(j, i, r, own))
        ) {
          continue;
        }
        if (
          matches.length !== 1 ||
          parts.slice(0, p.part_index).includes(p.text) ||
          matches[0].ts < Math.floor((p.clicked_at ?? 0) / 1000)
        ) {
          continue;
        }
        const detail = 'wxarc 已核对本人出站消息 ' + matches[0].id;
        let complete = false;
        let enqueuedReceiptOutbox = false;
        this.runInImmediateTransaction(() => {
          this.store.db
            .prepare(
              "update automation_deliveries set status='sent',detail=? where job_id=? and part_index=? and status='uncertain'",
            )
            .run(detail, j.id, p.part_index);
          complete =
            this.deliveryParts(j.id).filter((d) => d.status === 'sent').length === parts.length;
          this.state(j.id, complete ? 'sent' : 'partial', detail + (complete ? '' : '；其余未自动补发'));
          if (complete) {
            const payload = this.buildMemoJobOutcomeInput(this.job(j.id), {
              outcome: 'sent',
              detail,
              sentText: formatMemoSentText(j.decision),
            });
            if (payload) {
              this.insertMemoOutcomeRow(payload, j.id);
              enqueuedReceiptOutbox = true;
            }
          }
        });
        if (complete && j.event.dshRunId) {
          this.agentBridge!.update(j.event.dshRunId, { status: 'completed' });
        }
        if (enqueuedReceiptOutbox) {
          this.scheduleMemoOutcomeOutboxFlush();
        }
      } catch {}
    }
  }

  async deliver(
    job: AutomationJob,
    signal: AbortSignal,
    startPart = 0,
    retrying: false | { part: number; rows: Array<Record<string, any>> } = false,
  ): Promise<void> {
    const isImage = job.decision!.action === 'image';
    let img: any;
    if (isImage) {
      const bridge = this.agentBridge;
      const run = bridge?.run(job.event.dshRunId);
      const row = run && bridge?.conversation(run.session_id);
      if (
        !row ||
        run.job_id !== job.id ||
        run.session_id !== job.event.dshSessionId ||
        run.manual ||
        run.preview ||
        run.event?.session !== job.event.session
      ) {
        throw Error('无法核对图片所属会话');
      }
      img = outgoingImage(bridge!.root, row.cwd, job.decision!.image);
      if (img.hash !== job.decision!.imageHash) {
        throw Error('图片自生成回复后已修改，未发送');
      }
      await pixelDigest(this.outgoingPython as string, img.bytes, signal);
    }
    const needsMention =
      isImage &&
      (Boolean(
        replyTarget(
          job.event as any,
          { action: 'reply', replyTo: job.decision!.replyTo } as any,
          this.settings().policy.ownId,
        ),
      ) ||
        Boolean(
          job.event.session?.endsWith('@chatroom') &&
            Array.isArray(job.decision!.mentions) &&
            job.decision!.mentions.length > 0,
        ));
    const replyStickerId =
      job.decision!.action === 'reply' &&
      typeof job.decision!.stickerId === 'string' &&
      job.decision!.stickerId.trim()
        ? job.decision!.stickerId.trim()
        : '';
    const replyStickerItem =
      replyStickerId && this.stickerLibrary
        ? this.stickerLibrary.get(replyStickerId)
        : null;
    const isStandaloneLibrarySticker =
      job.decision!.action === 'sticker' &&
      typeof job.decision!.stickerId === 'string' &&
      job.decision!.stickerId.trim().length > 0;
    const parts: string[] = isImage
      ? [
          ...(job.decision!.text || needsMention
            ? [job.decision!.text || '图片在下面。']
            : []),
          '[图片]',
        ]
      : replyStickerItem
        ? [
            ...(Array.isArray(job.decision!.text) ? job.decision!.text : [job.decision!.text]),
            `[表情包:${replyStickerItem.id}]`,
          ]
        : isStandaloneLibrarySticker
          ? [job.decision!.text || `[表情包:${String(job.decision!.stickerId).trim()}]`]
          : Array.isArray(job.decision!.text)
            ? job.decision!.text
            : [job.decision!.text];
    if (
      this.deliveryParts(job.id).some(
        (p) => p.part_index >= startPart && ['sent', 'sending', 'uncertain'].includes(p.status),
      )
    ) {
      throw Error('此任务已有发送记录，禁止整组重放');
    }
    let index = startPart;
    const runLocked =
      typeof this.withGuiLock === 'function'
        ? (task: (guiAbort: AbortController) => Promise<void>) =>
            this.withGuiLock({ event: job.event, signal }, task)
        : (task: (guiAbort: AbortController) => Promise<void>) => task(new AbortController());
    try {
      await runLocked(async (guiAbort) => {
        const deliverySignal = AbortSignal.any([signal, guiAbort.signal]);
        for (; index < parts.length; index++) {
          const {
            replyTo: _replyTo,
            mentions: _mentions,
            stickerId: _stickerId,
            ...decision
          } = job.decision!;
          const piece: Record<string, any> = {
            ...job,
            event: this.job(job.id).event,
            decision:
              index === 0
                ? { ...job.decision!, text: parts[index] }
                : { ...decision, text: parts[index] },
          };
          if (isImage) {
            if (index === parts.length - 1) {
              piece.imageBytes = img;
              piece.decision = { ...decision, text: '[图片]' };
            } else {
              piece.decision = {
                action: 'reply',
                text: parts[index],
                replyTo: job.decision!.replyTo,
                ...(job.decision!.mentions ? { mentions: job.decision!.mentions } : {}),
              };
            }
          } else if (replyStickerItem) {
            if (index === parts.length - 1) {
              piece.librarySticker = replyStickerItem;
              piece.decision = {
                action: 'sticker',
                stickerId: replyStickerItem.id,
                text: '',
                reason: job.decision!.reason || '',
              };
            } else {
              piece.decision =
                index === 0
                  ? {
                      ...decision,
                      action: 'reply',
                      text: parts[index],
                      ...(job.decision!.replyTo ? { replyTo: job.decision!.replyTo } : {}),
                      ...(job.decision!.mentions ? { mentions: job.decision!.mentions } : {}),
                    }
                  : { ...decision, action: 'reply', text: parts[index] };
            }
          } else if (isStandaloneLibrarySticker) {
            piece.decision = {
              ...job.decision!,
              text: typeof job.decision!.text === 'string' ? job.decision!.text : '',
            };
          }
          const sent = await this.deliverOne(
            { ...piece, retrying } as any,
            deliverySignal,
            index,
            parts.length,
          );
          if (!sent) {
            return;
          }
          if (index < parts.length - 1) {
            await pause(350, undefined, { signal: deliverySignal });
          }
        }
      });
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error);
      const rows = this.deliveryParts(job.id);
      const sent = rows.filter((p) => p.status === 'sent').length;
      const uncertain = rows.some((p) => p.status === 'sending' || p.status === 'uncertain');
      if (
        !uncertain &&
        errMsg === OBSTRUCTED &&
        job.event.kind === 'text' &&
        job.decision!.action === 'reply' &&
        job.event.dshRunId &&
        this.settings().policy.mode === 'send'
      ) {
        const existingAttempt = this.store.db
          .prepare('select attempt from wxarc_retries where job_id=?')
          .get(job.id) as { attempt?: number } | undefined;
        const attempt = (existingAttempt?.attempt || 0) + 1;
        if (!this.retryFresh(job)) {
          const nextStatus = sent ? 'partial' : 'expired';
          const detail = '原消息已过补发时限，不再发送';
          this.transitionJobStateWithMemoOutcome(job.id, nextStatus, detail, {
            outcome: {
              outcome: sent ? 'uncertain' : 'skipped',
              reasonCode: sent ? 'partial_delivery' : 'memo_expired',
              detail,
            },
          });
          return;
        }
        if (attempt <= 2) {
          const delay = attempt === 1 ? 5000 : 20000;
          this.store.db
            .prepare('insert or replace into wxarc_retries values(?,?,?,?)')
            .run(job.id, index, attempt, this.now() + delay);
          this.state(job.id, 'retry_wait', '会话被遮挡，未点击发送；等待核对 wxarc 后重试');
          return;
        }
      }
      if (uncertain) {
        const detail = `已确认 ${sent}/${parts.length} 条；第 ${index + 1} 条结果待核实，其余停止，不会自动重发`;
        this.transitionJobStateWithMemoOutcome(job.id, 'uncertain', detail, {
          beforeState: () => {
            this.store.db
              .prepare(
                "UPDATE automation_deliveries SET status='uncertain',detail=?,updated_at=? WHERE job_id=? AND status='sending'",
              )
              .run(errMsg, this.now(), job.id);
          },
          outcome: {
            outcome: 'uncertain',
            reasonCode: 'send_uncertain',
            detail,
          },
        });
      } else if (sent) {
        if (!['partial', 'cancelled', 'superseded', 'expired'].includes(this.job(job.id).status)) {
          const detail = `已发送 ${sent}/${parts.length} 条，其余停止：${errMsg}`;
          this.transitionJobStateWithMemoOutcome(job.id, 'partial', detail, {
            outcome: {
              outcome: 'uncertain',
              reasonCode: 'partial_delivery',
              detail,
            },
          });
        }
      }
      throw error;
    }
  }

  async deliverOne(
    jobInput: AutomationJob & {
      imageBytes?: any;
      librarySticker?: StickerLibraryItem;
      retrying?: false | { part: number; rows: Array<Record<string, any>> };
      quoteEvent?: Record<string, any>;
      quoteUnique?: boolean;
      mention?: {
        id: string;
        name: string;
        publicMentionName?: string;
        nickname?: string;
        groupNickname?: string;
        uniqueUiName?: boolean;
      } | null;
      mentions?: Array<{
        id: string;
        name: string;
        publicMentionName?: string;
        nickname?: string;
        groupNickname?: string;
        uniqueUiName?: boolean;
      }>;
      deliveryDetail?: string;
    },
    signal: AbortSignal,
    partIndex = 0,
    total = 1,
  ): Promise<boolean | undefined> {
    let job = jobInput;
    const currentPolicy = this.assertCurrent(job, signal);
    if (this.batches.enabled(job.event as any)) {
      await this.collect();
      if (
        (await this.batches.cancelRequested(job as any)) ||
        (await this.batches.supersede(job as any))
      ) {
        return;
      }
    }
    if (job.event.kind === 'sns' && this.now() < currentPolicy.momentsNotBefore) {
      throw new Error('尚未到朋友圈自动评论的生效时间');
    }
    if (job.event.memoTrigger) {
      const eligibility = this.checkMemoJobEligibility(job);
      if (!eligibility.eligible) {
        await this.handleIneligibleMemoDelivery(job, eligibility, partIndex, total);
        return false;
      }
    }
    this.state(job.id, 'preparing');
    if (job.rule.route && this.resolveTarget) {
      const fresh = await this.resolveTarget(job.event, this.listener.wechatRoot, signal);
      if (['sourceId', 'title', 'wechatId', 'uniqueTitle'].some((k) => fresh[k] !== job.rule[k])) {
        throw new Error('发送前通讯录目标发生变化');
      }
    }
    if (
      messagesOf(job.event as any).some(
        (e: Record<string, any>) => e.mentions?.status === 'unavailable',
      )
    ) {
      throw Error('群消息的原生 @ 来源暂不可核对，未降级为普通回复');
    }
    const isStandaloneLibrarySticker =
      job.decision?.action === 'sticker' &&
      typeof job.decision.stickerId === 'string' &&
      job.decision.stickerId.trim().length > 0;
    const target =
      partIndex === 0 && !isStandaloneLibrarySticker
        ? replyTarget(job.event as any, job.decision as any, currentPolicy.ownId)
        : null;
    const requestedMentions =
      partIndex === 0 &&
      !isStandaloneLibrarySticker &&
      job.event.session?.endsWith('@chatroom') &&
      Array.isArray(job.decision?.mentions)
        ? (job.decision!.mentions as string[]).slice(0, 3)
        : [];
    if (target || requestedMentions.length > 0) {
      type ResolvedMention = {
        id: string;
        name: string;
        publicMentionName?: string;
        nickname?: string;
        groupNickname?: string;
        uniqueUiName: boolean;
      };
      const nativeComposeActive = Boolean(this.cua?.hasNativeCompose?.());
      const resolvedMentions: ResolvedMention[] = [];
      const seenMentionIds = new Set<string>();
      const detailPartsInit: string[] = [];
      let freshEvent: Record<string, any> | undefined;
      const appendExtraMentions = (
        members: Array<{
          id: string;
          nickname?: string;
          groupNickname?: string;
          uiName: string;
          publicMentionName?: string;
          uniqueUiName: boolean;
        }>,
      ): void => {
        const byId = new Map(members.map((m) => [m.id, m]));
        for (const uid of requestedMentions) {
          if (resolvedMentions.length >= 3) break;
          if (!uid || seenMentionIds.has(uid) || uid === currentPolicy.ownId) continue;
          if (isNotifyAllMention(uid)) {
            detailPartsInit.push('未授权 @全体成员，已跳过原生 @');
            continue;
          }
          let member = byId.get(uid);
          if (!member) {
            const cleanToken = uid.replace(/^@+/, '').trim();
            if (cleanToken) {
              const nameMatches = members.filter(
                (m) =>
                  m.id !== currentPolicy.ownId &&
                  (m.uiName === cleanToken ||
                    m.publicMentionName === cleanToken ||
                    m.groupNickname === cleanToken ||
                    m.nickname === cleanToken),
              );
              if (nameMatches.length > 1) {
                detailPartsInit.push(`群成员「${cleanToken}」存在重名，已跳过原生 @`);
                continue;
              }
              if (nameMatches.length === 1) {
                member = nameMatches[0];
              }
            }
          }
          if (!member) {
            detailPartsInit.push(`群成员 ${uid} 不在当前群列表中，已跳过原生 @`);
            continue;
          }
          if (isNotifyAllMention(member.id)) {
            detailPartsInit.push('未授权 @全体成员，已跳过原生 @');
            continue;
          }
          if (seenMentionIds.has(member.id) || member.id === currentPolicy.ownId) {
            continue;
          }
          const publicMentionName = resolvePublicMentionName(member);
          if (nativeComposeActive) {
            if (!publicMentionName) {
              detailPartsInit.push(`群成员「${member.uiName || member.id}」缺少公开昵称，已跳过原生 @`);
              continue;
            }
            seenMentionIds.add(member.id);
            resolvedMentions.push({
              id: member.id,
              name: member.uiName || publicMentionName,
              publicMentionName,
              nickname: member.nickname,
              groupNickname: member.groupNickname,
              uniqueUiName: Boolean(member.uniqueUiName),
            });
            continue;
          }
          if (!member.uiName || !member.uniqueUiName) {
            detailPartsInit.push(`群成员「${member.uiName || uid}」存在重名，已跳过原生 @`);
            continue;
          }
          seenMentionIds.add(member.id);
          resolvedMentions.push({
            id: member.id,
            name: member.uiName,
            ...(publicMentionName ? { publicMentionName } : {}),
            nickname: member.nickname,
            groupNickname: member.groupNickname,
            uniqueUiName: true,
          });
        }
      };
      if (target) {
        const verified = this.resolveSource(this.wxarcHome, target.event);
        validateAccount(verified, currentPolicy.ownId, this.listener.wechatRoot as string);
        if (
          verified.sourceKey !== target.event.sourceKey ||
          verified.senderId !== target.event.senderId ||
          verified.session !== job.event.session
        ) {
          throw Error('发送前引用消息身份发生变化');
        }
        const fresh = await this.identify(target.event, signal);
        freshEvent = fresh;
        const rawServerId = verified.serverId ?? fresh.mentions?.serverId ?? target.event.serverId;
        const serverId = isValidServerId(rawServerId) ? rawServerId.trim() : undefined;
        const recalled = Boolean(
          verified.recalled ||
            fresh.mentions?.recalled ||
            verified.local_type === 10000 ||
            fresh.local_type === 10000,
        );
        const quoteEventWithMeta = {
          ...fresh,
          ...(serverId ? { serverId } : {}),
          ...(recalled ? { recalled: true } : {}),
        };
        let useQuote = target.quote;
        if (useQuote && recalled) {
          useQuote = false;
          detailPartsInit.unshift('原消息已撤回，已取消引用并直接回复');
        }
        const canNativeQuote = Boolean(nativeComposeActive && serverId);
        if (useQuote && fresh.mentions?.quoteUnique === false && !canNativeQuote) {
          useQuote = false;
          detailPartsInit.unshift('原文在本会话重复，已取消引用并直接回复');
        }
        const senderPublicName = resolvePublicMentionName(fresh.senderIdentity);
        if (target.mention) {
          if (isNotifyAllMention(fresh.senderId)) {
            detailPartsInit.push('未授权 @全体成员，已跳过原生 @');
          } else if (nativeComposeActive) {
            if (senderPublicName) {
              seenMentionIds.add(fresh.senderId);
              resolvedMentions.push({
                id: fresh.senderId,
                name: fresh.senderIdentity?.uiName || senderPublicName,
                publicMentionName: senderPublicName,
                nickname: fresh.senderIdentity?.nickname,
                groupNickname: fresh.senderIdentity?.groupNickname,
                uniqueUiName: Boolean(fresh.senderIdentity?.uniqueUiName),
              });
            } else {
              detailPartsInit.push('群成员缺少公开昵称，已跳过原生 @');
            }
          } else if (fresh.senderIdentity?.uiName && fresh.senderIdentity.uniqueUiName) {
            seenMentionIds.add(fresh.senderId);
            resolvedMentions.push({
              id: fresh.senderId,
              name: fresh.senderIdentity.uiName,
              ...(senderPublicName ? { publicMentionName: senderPublicName } : {}),
              nickname: fresh.senderIdentity.nickname,
              groupNickname: fresh.senderIdentity.groupNickname,
              uniqueUiName: true,
            });
          } else {
            detailPartsInit.push('群内存在重名显示名，已取消原生 @ 并改为引用/直接回复');
          }
        }
        if (!target.quote) {
          detailPartsInit.unshift('本轮有多条原生 @ 消息，按规则不引用原消息');
        }
        if (requestedMentions.length > 0) {
          const members =
            (Array.isArray(fresh.groupMembers) && fresh.groupMembers.length
              ? fresh.groupMembers
              : job.event.groupMembers) || [];
          appendExtraMentions(members);
        }
        const { replyTo: _replyTo, mentions: _mentions, ...decision } = job.decision!;
        const baseDetail = detailPartsInit.filter(Boolean).join('；');
        job = {
          ...job,
          quoteEvent: quoteEventWithMeta,
          ...(fresh.mentions?.quoteUnique !== undefined
            ? { quoteUnique: fresh.mentions.quoteUnique }
            : {}),
          mention: resolvedMentions[0] ?? null,
          mentions: resolvedMentions,
          decision: { ...decision, action: 'reply', ...(useQuote ? { replyTo: 'current' } : {}) },
          ...(baseDetail ? { deliveryDetail: baseDetail } : {}),
        };
        job.event = {
          ...job.event,
          deliveryReplyTarget: {
            id: fresh.id,
            sourceKey: fresh.sourceKey,
            senderId: fresh.senderId,
            mention: resolvedMentions.length > 0,
            quote: useQuote,
          },
          ...(resolvedMentions.length
            ? {
                deliveryMentions: resolvedMentions.map((m) => ({
                  id: m.id,
                  uiName: m.name,
                  nickname: m.nickname,
                  groupNickname: m.groupNickname,
                })),
              }
            : {}),
        };
        this.store.db
          .prepare('UPDATE automation_jobs SET event=? WHERE id=?')
          .run(JSON.stringify(job.event), job.id);
      } else {
        freshEvent = await this.identify(job.event, signal);
        const members =
          (Array.isArray(freshEvent?.groupMembers) && freshEvent.groupMembers.length
            ? freshEvent.groupMembers
            : job.event.groupMembers) || [];
        appendExtraMentions(members);
        const { replyTo: _replyTo, mentions: _mentions, ...decision } = job.decision!;
        const baseDetail = detailPartsInit.filter(Boolean).join('；');
        job = {
          ...job,
          mention: resolvedMentions[0] ?? null,
          mentions: resolvedMentions,
          decision,
          ...(baseDetail ? { deliveryDetail: baseDetail } : {}),
        };
        if (resolvedMentions.length > 0) {
          job.event = {
            ...job.event,
            deliveryMentions: resolvedMentions.map((m) => ({
              id: m.id,
              uiName: m.name,
              nickname: m.nickname,
              groupNickname: m.groupNickname,
            })),
          };
          this.store.db
            .prepare('UPDATE automation_jobs SET event=? WHERE id=?')
            .run(JSON.stringify(job.event), job.id);
        }
      }
      if (resolvedMentions.length > 0) {
        await this.stickers?.release(signal);
      }
    } else if (job.decision?.replyTo === 'none') {
      const { replyTo: _replyTo, ...decision } = job.decision;
      job = { ...job, decision };
    }
    let commit: any;
    let usedLibraryStickerId: string | null = null;
    let tier2BeforeSeq = 0;
    let tier2Query: string | undefined;
    if (job.decision!.action === 'image') {
      commit = await prepareImage(this as any, job as any, job.imageBytes, signal);
    }
    if (job.decision!.action === 'sticker') {
      const libraryStickerId =
        typeof job.decision!.stickerId === 'string' && job.decision!.stickerId.trim()
          ? job.decision!.stickerId.trim()
          : '';
      if (libraryStickerId) {
        try {
          const item =
            job.librarySticker ?? this.stickerLibrary?.get(libraryStickerId) ?? null;
          if (!item || !this.outgoingStickerSender) {
            throw new Error('表情库中未找到指定表情或表情发送器不可用');
          }
          commit = await this.outgoingStickerSender.prepare(
            {
              rule: job.rule as any,
              gifPath: item.filePath,
              session: job.event.session,
              label: item.caption || item.id,
            },
            signal,
          );
          usedLibraryStickerId = item.id;
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          const fallbackText =
            typeof job.decision!.text === 'string' ? job.decision!.text.trim() : '';
          if (!fallbackText) {
            throw e;
          }
          this.assertCurrent(job, signal);
          const fallback = {
            action: 'reply',
            text: fallbackText,
            reason: '表情库表情未发送，改用文字：' + msg,
          };
          this.state(job.id, 'preparing', fallback.reason, fallback);
          job = { ...job, decision: fallback };
        }
      } else {
        tier2BeforeSeq = this.tail();
        const ticketQuery =
          typeof (this.stickers as any)?.queryForTicket === 'function'
            ? (this.stickers as any).queryForTicket(job.decision?.sticker?.ticket)
            : undefined;
        tier2Query =
          typeof ticketQuery === 'string'
            ? ticketQuery
            : typeof this.stickers?.lease?.query === 'string'
              ? this.stickers.lease.query
              : undefined;
        try {
          commit = await this.stickers.prepare(job, signal);
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          await this.stickers?.release(signal);
          this.assertCurrent(job, signal);
          const fallback = {
            action: 'reply',
            text: job.decision!.text,
            reason: '表情未发送，改用文字：' + msg,
          };
          this.state(job.id, 'preparing', fallback.reason, fallback);
          job = { ...job, decision: fallback };
        }
      }
    }
    if (!commit) {
      while (!commit) {
        try {
          commit = await this.cua.prepare(job, signal);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const failedId = (err as { mentionId?: string } | null)?.mentionId;
          const currentMentions = job.mentions?.length
            ? job.mentions
            : job.mention
              ? [job.mention]
              : [];
          if (
            currentMentions.length > 0 &&
            (msg.includes('无法唯一核对微信 @ 成员菜单') ||
              msg.includes('微信没有插入原生 @ 成员对象')) &&
            msg.includes('已清理本次未发送的 @ 查询和引用')
          ) {
            const remaining = failedId
              ? currentMentions.filter((m) => m.id !== failedId)
              : [];
            if (remaining.length >= currentMentions.length) {
              throw err;
            }
            const skipped = failedId
              ? currentMentions.find((m) => m.id === failedId)
              : currentMentions[0];
            const cleanedMsg = msg.replace(/；已清理本次未发送的 @ 查询和引用$/, '');
            const fallbackNote =
              remaining.length > 0 && skipped
                ? `${cleanedMsg}，已跳过成员「${skipped.name}」的原生 @`
                : `${cleanedMsg}，已取消原生 @ 并直接回复`;
            const mergedDetail = [job.deliveryDetail, fallbackNote].filter(Boolean).join('；');
            const updatedEvent = { ...job.event };
            if (remaining.length > 0) {
              updatedEvent.deliveryMentions = remaining.map((m) => ({
                id: m.id,
                uiName: m.name,
                nickname: m.nickname,
                groupNickname: m.groupNickname,
              }));
            } else {
              delete updatedEvent.deliveryMentions;
            }
            if (updatedEvent.deliveryReplyTarget) {
              updatedEvent.deliveryReplyTarget = {
                ...updatedEvent.deliveryReplyTarget,
                mention: remaining.length > 0,
              };
            }
            job = {
              ...job,
              event: updatedEvent,
              mentions: remaining,
              mention: remaining[0] ?? null,
              deliveryDetail: mergedDetail,
            };
            this.store.db
              .prepare('UPDATE automation_jobs SET event=? WHERE id=?')
              .run(JSON.stringify(job.event), job.id);
            this.assertCurrent(job, signal);
          } else {
            throw err;
          }
        }
      }
    }
    try {
      this.assertCurrent(job, signal);
    } catch (error) {
      if (commit.discard && !this.stopped) {
        try {
          await commit.discard(AbortSignal.timeout(10000));
        } catch {}
      }
      throw error;
    }
    if (this.batches.enabled(job.event as any)) {
      await this.collect();
      if (this.batches.pending(job as any).length) {
        if (job.decision!.action === 'sticker' && !usedLibraryStickerId) {
          await this.stickers?.release(signal);
        } else if (commit.discard) {
          await commit.discard(signal);
        } else {
          throw Error('收到新补充；旧草稿未发送，请核对并清理微信输入框');
        }
        if (!(await this.batches.cancelRequested(job as any))) {
          await this.batches.supersede(job as any);
        }
        return;
      }
    }
    if (job.retrying) {
      try {
        if (!this.retryFresh(job)) {
          throw Error('原消息已过补发时限，不再发送');
        }
        if (partIndex === job.retrying.part) {
          const rows = this.archiveHistory(
            this.wxarcHome,
            job.event as any,
            currentPolicy.ownId,
            this.listener.wechatRoot as string,
          ) as Array<Record<string, any>>;
          if (
            rows.length !== job.retrying.rows.length ||
            rows.some((row, i) => row.id !== (job.retrying as any).rows[i].id)
          ) {
            throw Error('准备发送期间 wxarc 出现新消息，停止补发');
          }
        }
      } catch (error) {
        if (commit.discard) {
          await commit.discard(signal);
        }
        throw error;
      }
    }
    try {
      this.assertCurrent(job, signal);
    } catch (error) {
      if (commit.discard && !this.stopped) {
        try {
          await commit.discard(AbortSignal.timeout(10000));
        } catch {}
      }
      throw error;
    }
    if (job.event.memoTrigger) {
      const eligibilityBeforeClick = this.checkMemoJobEligibility(job);
      if (!eligibilityBeforeClick.eligible) {
        if (commit.discard && !this.stopped) {
          try {
            await commit.discard(AbortSignal.timeout(10000));
          } catch {}
        }
        await this.handleIneligibleMemoDelivery(job, eligibilityBeforeClick, partIndex, total);
        return false;
      }
    }
    let clickRecorded = false;
    let preClickIneligible: MemoEligibilityCheckResult | null = null;
    const recordClickPoint = (): void => {
      if (clickRecorded) return;
      if (job.event.memoTrigger) {
        const finalEligibility = this.checkMemoJobEligibility(job);
        if (!finalEligibility.eligible) {
          preClickIneligible = finalEligibility;
          throw new Error(
            finalEligibility.detail || finalEligibility.reasonCode || '便签发送前资格校验未通过',
          );
        }
      }
      clickRecorded = true;
      const clickedAt = this.now();
      this.store.db
        .prepare(
          "INSERT INTO automation_deliveries(job_id,part_index,text,status,detail,updated_at,clicked_at) VALUES (?,?,?,'sending',?,?,?)",
        )
        .run(
          job.id,
          partIndex,
          job.decision!.text || commit.deliveryDetail || '',
          commit.deliveryDetail || '',
          clickedAt,
          clickedAt,
        );
      this.state(
        job.id,
        'sending',
        total > 1 ? `正在发送 ${partIndex + 1}/${total} 条` : commit.deliveryDetail || '',
      );
    };
    if (!commit.supportsBeforeClickCallback) {
      try {
        recordClickPoint();
      } catch (err) {
        if (!clickRecorded && typeof commit.discard === 'function' && !this.stopped) {
          try {
            await commit.discard(AbortSignal.timeout(10000));
          } catch {}
        }
        if (preClickIneligible) {
          await this.handleIneligibleMemoDelivery(job, preClickIneligible, partIndex, total);
          return false;
        }
        throw err;
      }
    }
    let receipt: { confirmed: boolean; detail?: string };
    try {
      receipt = await commit(signal, { onBeforeClick: recordClickPoint });
    } catch (err) {
      if (!clickRecorded && typeof commit.discard === 'function' && !this.stopped) {
        try {
          await commit.discard(AbortSignal.timeout(10000));
        } catch {}
      }
      if (preClickIneligible) {
        await this.handleIneligibleMemoDelivery(job, preClickIneligible, partIndex, total);
        return false;
      }
      throw err;
    }
    if (!receipt.confirmed) {
      if (!clickRecorded && typeof commit.discard === 'function' && !this.stopped) {
        try {
          await commit.discard(AbortSignal.timeout(10000));
        } catch {}
      }
      throw new Error(receipt.detail || '发送结果未确认');
    }
    if (usedLibraryStickerId) {
      this.stickerLibrary?.recordUse(usedLibraryStickerId);
    } else if (job.decision!.action === 'sticker') {
      this.harvestOutboundTier2Sticker(tier2BeforeSeq, job.event.session, tier2Query);
    }
    const detailParts: string[] = [];
    if (job.deliveryDetail) detailParts.push(job.deliveryDetail);
    if (receipt.detail) {
      if (detailParts.length === 1 && receipt.detail.includes(detailParts[0])) {
        detailParts[0] = receipt.detail;
      } else if (!detailParts.some((d) => d.includes(receipt.detail!))) {
        detailParts.push(receipt.detail);
      }
    }
    const extraDetail = detailParts.join('；');
    const finalDetail =
      (total > 1 ? `已发送并核对 ${partIndex + 1}/${total} 条` : '已通过 SwiftCUA 操作并核对界面结果') +
      (extraDetail ? '；' + extraDetail : '');
    const isFinalPart = partIndex === total - 1;
    this.transitionJobStateWithMemoOutcome(
      job.id,
      isFinalPart ? 'sent' : 'preparing',
      finalDetail,
      {
        beforeState: () => {
          this.store.db
            .prepare(
              "UPDATE automation_deliveries SET status='sent',detail=?,updated_at=? WHERE job_id=? AND part_index=?",
            )
            .run(receipt.detail || '已核对微信界面结果', this.now(), job.id, partIndex);
        },
        outcome:
          isFinalPart && job.event.memoTrigger
            ? {
                outcome: 'sent',
                detail: finalDetail,
                sentText: formatMemoSentText(this.job(job.id).decision),
              }
            : null,
      },
    );
    const sentMentions = job.mentions?.length
      ? job.mentions
      : job.mention
        ? [job.mention]
        : job.decision?.mentions;
    this.batches.sent(job.event as any, {
      mentions: sentMentions,
      text: job.decision?.text,
      source: job.event.memoTrigger ? 'memo' : 'reply',
      preserveBotDirected: partIndex > 0,
    });
    return true;
  }

  sendDraft(id: number): Promise<AutomationJob> {
    if (this.jobActive) {
      return Promise.reject(new Error('当前已有任务正在处理'));
    }
    const promise = this._sendDraft(id);
    this.manual = promise;
    return promise;
  }

  async _sendDraft(id: number): Promise<AutomationJob> {
    if (this.jobActive) {
      throw new Error('当前已有任务正在处理');
    }
    const job = this.job(id);
    const retryableBeforeInput =
      job.status === 'failed' &&
      retryableDetail(job.detail) &&
      job.decision?.action === 'reply' &&
      job.event.dshRunId &&
      this.agentBridge?.run(job.event.dshRunId)?.status === 'ready';
    if (job.status !== 'draft' && !retryableBeforeInput) {
      throw new Error('仅可发送尚未发送的草稿，或在输入前因原消息或引用位置无法定位而失败的结果');
    }
    if (job.event.kind === 'sns' && this.now() < this.settings().policy.momentsNotBefore) {
      throw new Error('尚未到朋友圈自动评论的生效时间');
    }
    this.jobActiveEvent = job.event;
    this.activeJobId = job.id;
    const abort = (this.jobActive = new AbortController());
    try {
      const s = AbortSignal.any([
        abort.signal,
        this.controller.signal,
        AbortSignal.timeout(60000),
      ]);
      if (retryableBeforeInput) {
        await this.retryReply(job, 0, s);
      } else {
        await this.deliver(job, s);
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (['partial', 'uncertain', 'cancelled', 'superseded', 'expired'].includes(this.job(id).status)) {
        return this.job(id);
      }
      const sending = this.job(id).status === 'sending';
      const detail = sending
        ? '未能确认发送，请核对微信；不会自动重发'
        : `${msg}。请检查微信中是否留下未发送草稿。`;
      this.transitionJobStateWithMemoOutcome(id, sending ? 'uncertain' : 'failed', detail, {
        outcome: {
          outcome: sending ? 'uncertain' : 'failed',
          reasonCode: sending ? 'send_uncertain' : 'pre_send_failed',
          detail,
        },
      });
    } finally {
      this.jobActiveEvent = undefined;
      this.activeJobId = null;
      this.jobActive = null;
    }
    if (!this.stopped) {
      await this.flushMemoOutcomeOutbox();
    }
    return this.job(id);
  }

  proactiveStatus(): { queueDepth: number; activeDeliveryId: string | null } {
    return {
      queueDepth: this.proactiveQueueDepth,
      activeDeliveryId: this.activeProactiveId,
    };
  }

  proactiveDeliveries(limit = 50): ProactiveDeliveryRow[] {
    const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
    return this.store.db
      .prepare('SELECT * FROM proactive_deliveries ORDER BY created_at DESC LIMIT ?')
      .all(safeLimit) as unknown as ProactiveDeliveryRow[];
  }

  private isChatPaused(session: string): boolean {
    const tableRow = this.store.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'wxarc_chat_state'")
      .get() as { name?: string } | undefined;
    if (!tableRow?.name) {
      return false;
    }
    const { policy } = this.settings();
    const ownId = (policy.ownId || '').trim();
    const personaId = resolveEffectiveChatPolicy(policy, { kind: 'text', session }).personaId;
    if (ownId) {
      const exactScope = JSON.stringify([ownId, personaId, session]);
      const exactRow = this.store.db
        .prepare('SELECT paused FROM wxarc_chat_state WHERE scope = ?')
        .get(exactScope) as { paused?: number } | undefined;
      if (exactRow !== undefined) {
        return Number(exactRow.paused) === 1;
      }
    }
    const fallbackRow = this.store.db
      .prepare(
        "SELECT MAX(paused) AS paused FROM wxarc_chat_state WHERE json_extract(scope, '$[2]') = ?",
      )
      .get(session) as { paused?: number | null } | undefined;
    return Number(fallbackRow?.paused ?? 0) === 1;
  }

  async recentSessionMessages(
    params: RecentSessionMessagesParams,
  ): Promise<RecentSessionMessagesResult> {
    const session = String(params?.session || '').trim();
    if (!session) {
      throw new Error('session is required');
    }
    const limit = Math.max(
      1,
      Math.min(MAX_RECENT_LIMIT, Math.floor(Number(params.limit) || DEFAULT_RECENT_LIMIT)),
    );
    const sinceTsMs =
      params.sinceTs !== undefined && Number.isFinite(Number(params.sinceTs))
        ? normalizeTimestampMs(params.sinceTs)
        : 0;
    if (!this.listener.status().healthy && typeof this.listener.tick === 'function') {
      try {
        await this.listener.tick();
      } catch {}
    }
    const healthy = Boolean(this.listener.status()?.healthy);
    const paused = this.isChatPaused(session);
    const ownId = (this.settings().policy.ownId || '').trim();
    const messages: SessionMessageSummary[] = [];
    const rows = this.store.db
      .prepare(
        `SELECT seq, payload
         FROM events
         WHERE kind = 'text' AND json_extract(payload, '$.session') = ?
         ORDER BY seq DESC
         LIMIT ?`,
      )
      .all(session, limit) as unknown as Array<{ seq: number; payload: string }>;
    for (const row of rows) {
      try {
        const parsed = JSON.parse(row.payload) as Record<string, unknown>;
        const tsMs = normalizeTimestampMs(parsed.ts ?? parsed.timestamp);
        if (sinceTsMs > 0 && tsMs > 0 && tsMs < sinceTsMs) {
          continue;
        }
        const senderId =
          typeof parsed.senderId === 'string'
            ? parsed.senderId
            : typeof parsed.sender_id === 'string'
              ? parsed.sender_id
              : undefined;
        const sender = typeof parsed.sender === 'string' ? parsed.sender : undefined;
        const isOwn =
          parsed.isOwn === true ||
          parsed.is_own === true ||
          (Boolean(ownId) && (senderId === ownId || sender === ownId));
        const text = typeof parsed.text === 'string' ? parsed.text : '';
        messages.push({
          seq: row.seq,
          chatId: session,
          sender,
          senderId,
          isOwn,
          text,
          timestamp: tsMs,
        });
      } catch {}
    }
    messages.reverse();
    let lastMessageAt: number | null = null;
    let ownSpokeSince = false;
    for (const msg of messages) {
      if (msg.timestamp > 0 && (lastMessageAt === null || msg.timestamp > lastMessageAt)) {
        lastMessageAt = msg.timestamp;
      }
      if (msg.isOwn && (sinceTsMs === 0 || msg.timestamp >= sinceTsMs)) {
        ownSpokeSince = true;
      }
    }
    const nowMs = this.now();
    const secondsSinceLastMessage =
      lastMessageAt !== null ? Math.max(0, Math.floor((nowMs - lastMessageAt) / 1000)) : null;
    return {
      session,
      chatId: session,
      healthy,
      paused,
      chatPaused: paused,
      ownId: ownId || undefined,
      messages,
      lastMessageAt,
      secondsSinceLastMessage,
      ownSpokeSince,
    };
  }

  private upsertProactiveDelivery(params: {
    id: string;
    idempotencyKey: string;
    session: string;
    parts: string[];
    mode: string;
    status: string;
    detail: string;
    reason: string;
    clickedAt: number | null;
    nowMs: number;
    memoRefJson?: string | null;
    requireOwnerId?: string | null;
    ownerRevision?: number | null;
    originMetaJson?: string | null;
  }): void {
    this.store.db
      .prepare(
        `INSERT INTO proactive_deliveries (
           id, idempotency_key, session, parts_json, mode, status, detail, reason,
           clicked_at, created_at, updated_at, memo_ref_json, require_owner_id, owner_revision, origin_meta
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(idempotency_key) DO UPDATE SET
           parts_json = excluded.parts_json,
           mode = excluded.mode,
           status = excluded.status,
           detail = excluded.detail,
           reason = excluded.reason,
           updated_at = excluded.updated_at,
           memo_ref_json = COALESCE(excluded.memo_ref_json, proactive_deliveries.memo_ref_json),
           require_owner_id = COALESCE(excluded.require_owner_id, proactive_deliveries.require_owner_id),
           owner_revision = COALESCE(excluded.owner_revision, proactive_deliveries.owner_revision),
           origin_meta = CASE
             WHEN proactive_deliveries.status IN ('sent', 'uncertain', 'sending')
             THEN COALESCE(proactive_deliveries.origin_meta, excluded.origin_meta)
             ELSE excluded.origin_meta
           END`,
      )
      .run(
        params.id,
        params.idempotencyKey,
        params.session,
        JSON.stringify(params.parts),
        params.mode,
        params.status,
        params.detail,
        params.reason,
        params.clickedAt,
        params.nowMs,
        params.nowMs,
        params.memoRefJson ?? null,
        params.requireOwnerId ?? null,
        params.ownerRevision ?? null,
        params.originMetaJson ?? null,
      );
  }

  private updateProactiveStatus(id: string, status: string, detail: string): void {
    this.store.db
      .prepare('UPDATE proactive_deliveries SET status = ?, detail = ?, updated_at = ? WHERE id = ?')
      .run(status, detail, this.now(), id);
  }

  private enqueueProactive<T>(task: () => Promise<T>): Promise<T> {
    this.proactiveQueueDepth += 1;
    const run = this.proactiveQueue.then(async () => {
      try {
        return await task();
      } finally {
        this.proactiveQueueDepth = Math.max(0, this.proactiveQueueDepth - 1);
      }
    });
    this.proactiveQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private hasClickedOrSentDeliveries(jobId: number): boolean {
    const row = this.store.db
      .prepare(
        "SELECT 1 AS hit FROM automation_deliveries WHERE job_id = ? AND (clicked_at IS NOT NULL OR status IN ('sending', 'sent', 'uncertain')) LIMIT 1",
      )
      .get(jobId) as { hit?: number } | undefined;
    return Boolean(row?.hit);
  }

  private checkMemoJobEligibility(job: AutomationJob): MemoEligibilityCheckResult {
    const memo = job.event?.memoTrigger;
    if (!memo?.memoId) {
      return { eligible: true };
    }
    const chatId = typeof job.event.session === 'string' ? job.event.session.trim() : '';
    const ownerId = resolveOwnerId(this.settings().policy);
    if (chatId && this.isChatPaused(chatId)) {
      return {
        eligible: false,
        jobStatus: 'cancelled',
        reasonCode: 'chat_paused',
        detail: '会话已暂停，取消发送便签提醒',
      };
    }
    if (typeof memo.expiresAt === 'string' && memo.expiresAt.trim()) {
      const expiresMs = Date.parse(memo.expiresAt);
      if (Number.isFinite(expiresMs) && this.now() >= expiresMs) {
        return {
          eligible: false,
          jobStatus: 'expired',
          reasonCode: 'memo_expired',
          detail: '便签已过截止时间，取消发送',
        };
      }
    }
    const isNonOwnerGroup = Boolean(
      chatId && chatId.endsWith('@chatroom') && (!ownerId || chatId !== ownerId),
    );
    if (isNonOwnerGroup && isShanghaiQuietHours(this.now())) {
      return {
        eligible: false,
        jobStatus: 'cancelled',
        reasonCode: 'quiet_hours',
        detail: '深夜静默时段（23:00-08:30），暂不向群聊发送便签提醒',
      };
    }
    if (!this.memoEligibilityChecker) {
      return {
        eligible: false,
        reasonCode: 'eligibility_checker_unavailable',
        detail: '便签发送资格检查器暂不可用，暂缓发送并等待重试',
        transient: true,
      };
    }
    let result: MemoEligibilityResult | undefined;
    try {
      result = this.memoEligibilityChecker(
        String(memo.memoId),
        typeof memo.planId === 'string' ? memo.planId : null,
        typeof memo.planRevision === 'number' && Number.isFinite(memo.planRevision)
          ? memo.planRevision
          : null,
      );
    } catch {
      return {
        eligible: false,
        reasonCode: 'eligibility_check_error',
        detail: '便签发送资格检查异常，暂缓发送并等待重试',
        transient: true,
      };
    }
    if (!result || typeof result.eligible !== 'boolean') {
      return {
        eligible: false,
        reasonCode: 'eligibility_check_error',
        detail: '便签发送资格检查未返回明确结果，暂缓发送并等待重试',
        transient: true,
      };
    }
    if (!result.eligible) {
      const reasonCode = result.reasonCode || 'memo_ineligible';
      if (TRANSIENT_ELIGIBILITY_REASON_CODES.has(reasonCode)) {
        return {
          eligible: false,
          reasonCode,
          detail: result.detail || '便签发送资格暂不可核验，暂缓发送并等待重试',
          transient: true,
        };
      }
      const isExpired = reasonCode === 'memo_expired' || result.memoStatus === 'expired';
      return {
        eligible: false,
        jobStatus: isExpired ? 'expired' : 'cancelled',
        reasonCode,
        detail:
          result.detail || (isExpired ? '便签已过期，取消发送' : '便签状态已变更，取消发送'),
      };
    }
    return { eligible: true };
  }

  private checkProactiveMemoEligibility(
    memoRef: WechatSendMemoRef,
    session: string,
    createdAtMs?: number,
  ): MemoEligibilityCheckResult {
    const liveSettings = this.settings();
    const ownerId = resolveOwnerId(liveSettings.policy);
    if (
      typeof memoRef.ownerRevision === 'number' &&
      Number.isFinite(memoRef.ownerRevision) &&
      liveSettings.ownerRevision !== Math.trunc(memoRef.ownerRevision)
    ) {
      return {
        eligible: false,
        jobStatus: 'cancelled',
        reasonCode: 'owner_changed',
        detail: '主人身份版本已变更，取消发送旧主人便签提醒',
      };
    }
    const isOwnerChat = Boolean(ownerId && session === ownerId);
    if (!isOwnerChat && this.isChatPaused(session)) {
      return {
        eligible: false,
        jobStatus: 'cancelled',
        reasonCode: 'chat_paused',
        detail: '会话已暂停，取消发送便签提醒',
      };
    }
    const nowMs = this.now();
    if (typeof memoRef.expiresAt === 'string' && memoRef.expiresAt.trim()) {
      const expiresMs = Date.parse(memoRef.expiresAt);
      if (Number.isFinite(expiresMs) && nowMs >= expiresMs) {
        return {
          eligible: false,
          jobStatus: 'expired',
          reasonCode: 'memo_expired',
          detail: '便签已过截止时间，取消发送',
        };
      }
    }
    const isNonOwnerGroup = Boolean(
      session && session.endsWith('@chatroom') && (!ownerId || session !== ownerId),
    );
    if (isNonOwnerGroup && isShanghaiQuietHours(nowMs)) {
      return {
        eligible: false,
        jobStatus: 'cancelled',
        reasonCode: 'quiet_hours',
        detail: '深夜静默时段（23:00-08:30），暂不向群聊发送便签提醒',
      };
    }
    if (
      typeof createdAtMs === 'number' &&
      Number.isFinite(createdAtMs) &&
      !isShanghaiQuietHours(createdAtMs) &&
      isShanghaiQuietHours(nowMs)
    ) {
      return {
        eligible: false,
        jobStatus: 'cancelled',
        reasonCode: 'quiet_hours',
        detail: '已进入深夜静默时段，取消发送白天排队的便签提醒',
      };
    }
    if (!this.memoEligibilityChecker) {
      return {
        eligible: false,
        reasonCode: 'eligibility_checker_unavailable',
        detail: '便签发送资格检查器暂不可用，暂缓发送',
        transient: true,
      };
    }
    let result: MemoEligibilityResult | undefined;
    try {
      result = this.memoEligibilityChecker(
        memoRef.memoId,
        memoRef.planId ?? null,
        typeof memoRef.planRevision === 'number' && Number.isFinite(memoRef.planRevision)
          ? memoRef.planRevision
          : null,
      );
    } catch {
      return {
        eligible: false,
        reasonCode: 'eligibility_check_error',
        detail: '便签发送资格检查异常，暂缓发送',
        transient: true,
      };
    }
    if (!result || typeof result.eligible !== 'boolean') {
      return {
        eligible: false,
        reasonCode: 'eligibility_check_error',
        detail: '便签发送资格检查未返回明确结果，暂缓发送',
        transient: true,
      };
    }
    if (!result.eligible) {
      const reasonCode = result.reasonCode || 'memo_ineligible';
      if (TRANSIENT_ELIGIBILITY_REASON_CODES.has(reasonCode)) {
        return {
          eligible: false,
          reasonCode,
          detail: result.detail || '便签发送资格暂不可核验，暂缓发送',
          transient: true,
        };
      }
      const isExpired = reasonCode === 'memo_expired' || result.memoStatus === 'expired';
      return {
        eligible: false,
        jobStatus: isExpired ? 'expired' : 'cancelled',
        reasonCode,
        detail: result.detail || (isExpired ? '便签已过期，取消发送' : '便签状态已变更，取消发送'),
      };
    }
    return { eligible: true };
  }

  private buildMemoJobOutcomeInput(
    job: { id: number; source_key: string; event: Record<string, any> },
    params: {
      outcome: MemoDeliveryStatus;
      reasonCode?: string | null;
      detail?: string | null;
      sentText?: string | null;
      retryable?: boolean;
      atMs?: number;
    },
  ): MemoDeliveryOutcomeInput | null {
    const memo = job.event?.memoTrigger;
    if (!memo?.memoId) {
      return null;
    }
    const chatId = typeof job.event.session === 'string' ? job.event.session.trim() : null;
    const deliveryKey =
      typeof memo.idempotencyKey === 'string' && memo.idempotencyKey.trim()
        ? memo.idempotencyKey.trim()
        : job.source_key;
    const occurredAt = new Date(
      typeof params.atMs === 'number' && Number.isFinite(params.atMs) ? params.atMs : this.now(),
    ).toISOString();
    const retryable =
      params.retryable !== undefined
        ? params.retryable
        : params.outcome === 'failed' ||
          (params.outcome === 'skipped' &&
            Boolean(params.reasonCode && RETRYABLE_SKIP_REASON_CODES.has(params.reasonCode)));
    return {
      memoId: String(memo.memoId),
      planId: typeof memo.planId === 'string' ? memo.planId : null,
      occurrenceSeq:
        typeof memo.occurrenceSeq === 'number' && Number.isFinite(memo.occurrenceSeq)
          ? Math.trunc(memo.occurrenceSeq)
          : null,
      planRevision:
        typeof memo.planRevision === 'number' && Number.isFinite(memo.planRevision)
          ? Math.trunc(memo.planRevision)
          : null,
      chatId,
      roomKey: chatId ? `wechat:${chatId}` : null,
      sessionId:
        typeof job.event.dshSessionId === 'string'
          ? job.event.dshSessionId
          : typeof memo.targetSessionId === 'string'
            ? memo.targetSessionId
            : null,
      jobId: job.id,
      idempotencyKey: deliveryKey,
      deliveryKey,
      outcome: params.outcome,
      reasonCode: params.reasonCode ?? null,
      detail: params.detail ?? null,
      retryable,
      sentText: params.sentText ?? null,
      at: occurredAt,
      occurredAt,
    };
  }

  private insertMemoOutcomeRow(input: MemoDeliveryOutcomeInput, jobId: number | null): number {
    const inserted = this.store.db
      .prepare(
        `INSERT INTO memo_outcome_outbox (
           job_id, memo_id, payload_json, attempts, last_error, created_at, acked_at, next_retry_at
         ) VALUES (?, ?, ?, 0, NULL, ?, NULL, NULL)`,
      )
      .run(jobId, input.memoId, JSON.stringify(input), this.now());
    return Number(inserted.lastInsertRowid);
  }

  reconcileMissingMemoOutcomes(): number {
    const cutoffMs = this.now() - STARTUP_MEMO_RECONCILE_WINDOW_MS;
    const placeholders = TERMINAL_MEMO_JOB_STATUSES.map(() => '?').join(', ');
    const rows = this.store.db
      .prepare(
        `SELECT j.id, j.source_key, j.event, j.status, j.decision, j.detail, j.updated_at
         FROM automation_jobs j
         WHERE j.source_key LIKE 'memo:%'
           AND j.status IN (${placeholders})
           AND j.updated_at >= ?
           AND NOT EXISTS (
             SELECT 1 FROM memo_outcome_outbox o WHERE o.job_id = j.id
           )
         ORDER BY j.id ASC`,
      )
      .all(...TERMINAL_MEMO_JOB_STATUSES, cutoffMs) as unknown as Array<{
      id: number;
      source_key: string;
      event: string;
      status: string;
      decision: string | null;
      detail: string;
      updated_at: number;
    }>;
    if (rows.length === 0) {
      return 0;
    }
    let backfilled = 0;
    this.runInImmediateTransaction(() => {
      for (const row of rows) {
        if (REKEYED_MEMO_SOURCE_KEY_RE.test(row.source_key)) {
          continue;
        }
        const already = this.store.db
          .prepare('SELECT 1 AS hit FROM memo_outcome_outbox WHERE job_id = ? LIMIT 1')
          .get(row.id) as { hit?: number } | undefined;
        if (already?.hit) {
          continue;
        }
        let parsedEvent: Record<string, any>;
        try {
          parsedEvent = JSON.parse(row.event) as Record<string, any>;
        } catch {
          continue;
        }
        if (!parsedEvent?.memoTrigger?.memoId) {
          continue;
        }
        let parsedDecision: Record<string, any> | null = null;
        if (row.decision) {
          try {
            parsedDecision = JSON.parse(row.decision) as Record<string, any>;
          } catch {}
        }
        let outcomeParams: {
          outcome: MemoDeliveryStatus;
          reasonCode?: string | null;
          detail?: string | null;
          sentText?: string | null;
          retryable?: boolean;
          atMs?: number;
        };
        if (row.status === 'sent') {
          outcomeParams = {
            outcome: 'sent',
            reasonCode: null,
            detail: row.detail || '已发送（启动对账补发回执）',
            sentText: formatMemoSentText(parsedDecision),
            retryable: false,
            atMs: row.updated_at,
          };
        } else if (row.status === 'ignored') {
          outcomeParams = {
            outcome: 'ignored',
            reasonCode: 'already_addressed',
            detail: row.detail || '模型判断无需提醒',
            retryable: false,
            atMs: row.updated_at,
          };
        } else if (row.status === 'uncertain') {
          outcomeParams = {
            outcome: 'uncertain',
            reasonCode: 'send_uncertain',
            detail: row.detail || '发送结果待核实',
            retryable: false,
            atMs: row.updated_at,
          };
        } else if (row.status === 'partial') {
          outcomeParams = {
            outcome: 'uncertain',
            reasonCode: 'partial_delivery',
            detail: row.detail || '部分消息已发送',
            retryable: false,
            atMs: row.updated_at,
          };
        } else if (row.status === 'expired') {
          outcomeParams = {
            outcome: 'skipped',
            reasonCode: 'memo_expired',
            detail: row.detail || '便签已过期',
            retryable: false,
            atMs: row.updated_at,
          };
        } else if (row.status === 'cancelled') {
          const cancelReason = getMemoJobCancelReason(row) || 'cancelled';
          outcomeParams = {
            outcome: 'skipped',
            reasonCode: cancelReason,
            detail: row.detail || '便签已取消',
            retryable: RETRYABLE_SKIP_REASON_CODES.has(cancelReason),
            atMs: row.updated_at,
          };
        } else {
          outcomeParams = {
            outcome: 'failed',
            reasonCode: 'pre_send_failed',
            detail: row.detail || '发送前失败',
            retryable: !this.hasClickedOrSentDeliveries(row.id),
            atMs: row.updated_at,
          };
        }
        const payload = this.buildMemoJobOutcomeInput(
          { id: row.id, source_key: row.source_key, event: parsedEvent },
          outcomeParams,
        );
        if (payload) {
          this.insertMemoOutcomeRow(payload, row.id);
          backfilled += 1;
        }
      }
    });
    if (backfilled > 0) {
      this.scheduleMemoOutcomeOutboxFlush();
    }
    return backfilled;
  }

  private resolveMemoTriggerExpiryMs(trigger: Record<string, unknown> | null): number {
    if (!trigger) {
      return NaN;
    }
    const raw =
      (typeof trigger.expiresAt === 'string' && trigger.expiresAt.trim()) ||
      (trigger.kind === 'time_nudge' &&
        typeof trigger.windowEnd === 'string' &&
        trigger.windowEnd.trim()) ||
      '';
    return raw ? Date.parse(raw) : NaN;
  }

  private expireSingleStaleMemoDraft(
    candidate: {
      id: number;
      source_key: string;
      event: string;
      status: string;
      detail: string;
      updated_at: number;
    },
    nowMs: number,
  ): {
    id: number;
    source_key: string;
    event: string;
    status: string;
    detail: string;
    updated_at: number;
  } | null {
    if (
      candidate.status !== 'draft' ||
      !candidate.source_key.startsWith('memo:') ||
      REKEYED_MEMO_SOURCE_KEY_RE.test(candidate.source_key) ||
      this.activeJobId === candidate.id
    ) {
      return null;
    }
    let parsedCandidate: Record<string, any> | null = null;
    try {
      parsedCandidate = JSON.parse(candidate.event) as Record<string, any>;
    } catch {
      return null;
    }
    const trigger =
      parsedCandidate?.memoTrigger && typeof parsedCandidate.memoTrigger === 'object'
        ? (parsedCandidate.memoTrigger as Record<string, unknown>)
        : null;
    if (!trigger || typeof trigger.memoId !== 'string' || !trigger.memoId.trim()) {
      return null;
    }
    const expiresMs = this.resolveMemoTriggerExpiryMs(trigger);
    if (!Number.isFinite(expiresMs) || expiresMs > nowMs) {
      return null;
    }
    if (this.hasClickedOrSentDeliveries(candidate.id)) {
      return null;
    }
    let expiredRow: {
      id: number;
      source_key: string;
      event: string;
      status: string;
      detail: string;
      updated_at: number;
    } | null = null;
    let dshRunId: string | null = null;
    let enqueued = false;
    this.runInImmediateTransaction(() => {
      if (this.activeJobId === candidate.id) {
        return;
      }
      const liveRow = this.store.db
        .prepare(
          'SELECT id, source_key, event, status, detail, updated_at FROM automation_jobs WHERE id = ?',
        )
        .get(candidate.id) as
        | {
            id: number;
            source_key: string;
            event: string;
            status: string;
            detail: string;
            updated_at: number;
          }
        | undefined;
      if (
        !liveRow ||
        liveRow.status !== 'draft' ||
        !liveRow.source_key.startsWith('memo:') ||
        REKEYED_MEMO_SOURCE_KEY_RE.test(liveRow.source_key) ||
        this.hasClickedOrSentDeliveries(liveRow.id)
      ) {
        return;
      }
      let liveEvent: Record<string, any>;
      try {
        liveEvent = JSON.parse(liveRow.event) as Record<string, any>;
      } catch {
        return;
      }
      const liveTrigger =
        liveEvent?.memoTrigger && typeof liveEvent.memoTrigger === 'object'
          ? (liveEvent.memoTrigger as Record<string, unknown>)
          : null;
      if (!liveTrigger || typeof liveTrigger.memoId !== 'string' || !liveTrigger.memoId.trim()) {
        return;
      }
      const liveExpiresMs = this.resolveMemoTriggerExpiryMs(liveTrigger);
      if (!Number.isFinite(liveExpiresMs) || liveExpiresMs > nowMs) {
        return;
      }
      const updatedEvent: Record<string, any> = {
        ...liveEvent,
        memoCancelReason: 'draft_expired_unconfirmed',
      };
      const updatedEventJson = JSON.stringify(updatedEvent);
      const res = this.store.db
        .prepare(
          "UPDATE automation_jobs SET status = 'cancelled', detail = ?, event = ?, updated_at = ? WHERE id = ? AND status = 'draft'",
        )
        .run('draft_expired_unconfirmed', updatedEventJson, nowMs, liveRow.id);
      if (!res.changes) {
        return;
      }
      const payload = this.buildMemoJobOutcomeInput(
        { id: liveRow.id, source_key: liveRow.source_key, event: updatedEvent },
        {
          outcome: 'skipped',
          reasonCode: 'draft_expired_unconfirmed',
          detail: 'draft_expired_unconfirmed',
          retryable: false,
          atMs: nowMs,
        },
      );
      if (payload) {
        this.insertMemoOutcomeRow(payload, liveRow.id);
        enqueued = true;
      }
      if (typeof updatedEvent.dshRunId === 'string' && updatedEvent.dshRunId.trim()) {
        dshRunId = updatedEvent.dshRunId.trim();
      }
      expiredRow = {
        id: liveRow.id,
        source_key: liveRow.source_key,
        event: updatedEventJson,
        status: 'cancelled',
        detail: 'draft_expired_unconfirmed',
        updated_at: nowMs,
      };
    });
    if (dshRunId) {
      this.agentBridge?.update(dshRunId, {
        status: 'completed',
        detail: 'draft_expired_unconfirmed',
      });
    }
    if (enqueued) {
      this.scheduleMemoOutcomeOutboxFlush();
    }
    return expiredRow;
  }

  expireStaleMemoDrafts(nowMs = this.now()): number {
    const candidates = this.store.db
      .prepare(
        `SELECT id, source_key, event, status, detail, updated_at
         FROM automation_jobs
         WHERE status = 'draft'
           AND source_key LIKE 'memo:%'
         ORDER BY id ASC`,
      )
      .all() as unknown as Array<{
      id: number;
      source_key: string;
      event: string;
      status: string;
      detail: string;
      updated_at: number;
    }>;
    let expiredCount = 0;
    for (const row of candidates) {
      if (this.expireSingleStaleMemoDraft(row, nowMs)) {
        expiredCount += 1;
      }
    }
    return expiredCount;
  }

  queryMemoJobStatus(input: WechatMemoJobStatusQuery): WechatMemoJobStatusResult {
    type JobLookupRow = {
      id: number;
      source_key: string;
      event: string;
      status: string;
      detail: string;
      updated_at: number;
    };
    let foundJob: JobLookupRow | undefined;
    if (typeof input?.jobId === 'number' && Number.isFinite(input.jobId)) {
      foundJob = this.store.db
        .prepare(
          'SELECT id, source_key, event, status, detail, updated_at FROM automation_jobs WHERE id = ?',
        )
        .get(Math.trunc(input.jobId)) as JobLookupRow | undefined;
    }
    const candidateKeys: string[] = [];
    const addCandidate = (value: string | null | undefined): void => {
      if (typeof value !== 'string') return;
      const trimmed = value.trim();
      if (trimmed && !candidateKeys.includes(trimmed)) {
        candidateKeys.push(trimmed);
      }
    };
    addCandidate(input?.sourceKey);
    if (typeof input?.idempotencyKey === 'string' && input.idempotencyKey.trim()) {
      const cleanIdem = input.idempotencyKey.trim();
      addCandidate(cleanIdem.startsWith('memo:') ? cleanIdem : `memo:${cleanIdem}`);
      addCandidate(cleanIdem);
    }
    const cleanMemoId = typeof input?.memoId === 'string' ? input.memoId.trim() : '';
    if (cleanMemoId) {
      addCandidate(`memo:${cleanMemoId}`);
    }
    if (!foundJob) {
      const bySourceKey = this.store.db.prepare(
        'SELECT id, source_key, event, status, detail, updated_at FROM automation_jobs WHERE source_key = ?',
      );
      for (const key of candidateKeys) {
        const hit = bySourceKey.get(key) as JobLookupRow | undefined;
        if (hit) {
          foundJob = hit;
          break;
        }
      }
    }
    if (!foundJob && cleanMemoId) {
      foundJob = this.store.db
        .prepare(
          `SELECT id, source_key, event, status, detail, updated_at
           FROM automation_jobs
           WHERE source_key LIKE 'memo:%'
             AND json_extract(event, '$.memoTrigger.memoId') = ?
           ORDER BY id DESC
           LIMIT 1`,
        )
        .get(cleanMemoId) as JobLookupRow | undefined;
    }
    if (foundJob) {
      if (foundJob.status === 'draft' && foundJob.source_key.startsWith('memo:')) {
        const expiredRow = this.expireSingleStaleMemoDraft(foundJob, this.now());
        if (expiredRow) {
          foundJob = expiredRow;
        }
      }
      let mappedStatus: WechatMemoJobStatusResult['status'];
      if (foundJob.status === 'sent') {
        mappedStatus = 'sent';
      } else if (foundJob.status === 'ignored') {
        mappedStatus = 'ignored';
      } else if (foundJob.status === 'draft') {
        mappedStatus = 'draft';
      } else if (foundJob.status === 'uncertain' || foundJob.status === 'partial') {
        mappedStatus = 'uncertain';
      } else if (
        foundJob.status === 'cancelled' ||
        foundJob.status === 'expired' ||
        foundJob.status === 'superseded'
      ) {
        mappedStatus = 'cancelled';
      } else if (foundJob.status === 'failed' || foundJob.status === 'manual') {
        mappedStatus = this.hasClickedOrSentDeliveries(foundJob.id) ? 'uncertain' : 'failed';
      } else {
        mappedStatus = 'queued';
      }
      let parsedEvent: Record<string, any> | null = null;
      try {
        parsedEvent = JSON.parse(foundJob.event) as Record<string, any>;
      } catch {
        parsedEvent = null;
      }
      const trigger =
        parsedEvent?.memoTrigger && typeof parsedEvent.memoTrigger === 'object'
          ? (parsedEvent.memoTrigger as Record<string, unknown>)
          : null;
      const memoId =
        typeof trigger?.memoId === 'string' && trigger.memoId.trim()
          ? trigger.memoId.trim()
          : null;
      const planId =
        typeof trigger?.planId === 'string' && trigger.planId.trim()
          ? trigger.planId.trim()
          : null;
      const occurrenceSeq =
        typeof trigger?.occurrenceSeq === 'number' && Number.isFinite(trigger.occurrenceSeq)
          ? Math.trunc(trigger.occurrenceSeq)
          : null;
      const planRevision =
        typeof trigger?.planRevision === 'number' && Number.isFinite(trigger.planRevision)
          ? Math.trunc(trigger.planRevision)
          : null;
      const deliveryKey =
        typeof trigger?.idempotencyKey === 'string' && trigger.idempotencyKey.trim()
          ? trigger.idempotencyKey.trim()
          : typeof foundJob.source_key === 'string' && foundJob.source_key.trim()
            ? foundJob.source_key.trim().replace(/^memo:/, '') || null
            : null;
      const rawSession =
        typeof parsedEvent?.session === 'string' && parsedEvent.session.trim()
          ? parsedEvent.session.trim()
          : typeof parsedEvent?.sourceId === 'string' && parsedEvent.sourceId.trim()
            ? parsedEvent.sourceId.trim()
            : '';
      const roomKey = rawSession
        ? rawSession.startsWith('wechat:')
          ? rawSession
          : `wechat:${rawSession}`
        : null;
      const cancelReason =
        foundJob.status === 'cancelled' || foundJob.status === 'expired'
          ? typeof parsedEvent?.memoCancelReason === 'string' && parsedEvent.memoCancelReason.trim()
            ? parsedEvent.memoCancelReason.trim()
            : inferMemoCancelReasonFromDetail(foundJob.detail || '') ||
              (foundJob.status === 'expired' ? 'memo_expired' : null)
          : null;
      return {
        found: true,
        status: mappedStatus,
        jobId: foundJob.id,
        ...(mappedStatus === 'sent'
          ? {
              sentAt: new Date(
                typeof foundJob.updated_at === 'number' && Number.isFinite(foundJob.updated_at)
                  ? foundJob.updated_at
                  : this.now(),
              ).toISOString(),
            }
          : {}),
        detail: cancelReason || foundJob.detail || foundJob.status,
        memoId,
        planId,
        occurrenceSeq,
        planRevision,
        deliveryKey,
        roomKey,
      };
    }

    type ProactiveLookupRow = {
      id: string;
      idempotency_key: string;
      session: string;
      status: string;
      detail: string;
      updated_at: number;
      memo_ref_json: string | null;
    };
    let foundProactive: ProactiveLookupRow | undefined;
    const proactiveKeys: string[] = [];
    const addProactiveKey = (value: string | null | undefined): void => {
      if (typeof value !== 'string') return;
      const trimmed = value.trim();
      if (!trimmed) return;
      if (!proactiveKeys.includes(trimmed)) proactiveKeys.push(trimmed);
      if (trimmed.startsWith('memo:')) {
        const stripped = trimmed.slice('memo:'.length).trim();
        if (stripped && !proactiveKeys.includes(stripped)) proactiveKeys.push(stripped);
      }
    };
    addProactiveKey(input?.idempotencyKey);
    addProactiveKey(input?.sourceKey);
    const byProactiveKey = this.store.db.prepare(
      'SELECT id, idempotency_key, session, status, detail, updated_at, memo_ref_json FROM proactive_deliveries WHERE idempotency_key = ?',
    );
    for (const key of proactiveKeys) {
      const hit = byProactiveKey.get(key) as ProactiveLookupRow | undefined;
      if (hit) {
        foundProactive = hit;
        break;
      }
    }
    if (!foundProactive && cleanMemoId) {
      foundProactive = this.store.db
        .prepare(
          `SELECT id, idempotency_key, session, status, detail, updated_at, memo_ref_json
           FROM proactive_deliveries
           WHERE json_extract(memo_ref_json, '$.memoId') = ?
           ORDER BY updated_at DESC
           LIMIT 1`,
        )
        .get(cleanMemoId) as ProactiveLookupRow | undefined;
    }
    if (foundProactive) {
      let mappedStatus: WechatMemoJobStatusResult['status'];
      if (foundProactive.status === 'sent') {
        mappedStatus = 'sent';
      } else if (foundProactive.status === 'uncertain' || foundProactive.status === 'sending') {
        mappedStatus = 'uncertain';
      } else if (foundProactive.status === 'staged') {
        mappedStatus = 'draft';
      } else if (foundProactive.status === 'skipped') {
        mappedStatus = 'cancelled';
      } else if (foundProactive.status === 'failed') {
        mappedStatus = 'failed';
      } else {
        mappedStatus = 'queued';
      }
      const storedMemoRef = parseStoredMemoRef(foundProactive.memo_ref_json);
      const rawSession =
        typeof foundProactive.session === 'string' ? foundProactive.session.trim() : '';
      const roomKey = rawSession
        ? rawSession.startsWith('wechat:')
          ? rawSession
          : `wechat:${rawSession}`
        : null;
      const deliveryKey =
        typeof foundProactive.idempotency_key === 'string' && foundProactive.idempotency_key.trim()
          ? foundProactive.idempotency_key.trim()
          : null;
      return {
        found: true,
        status: mappedStatus,
        ...(mappedStatus === 'sent'
          ? {
              sentAt: new Date(
                typeof foundProactive.updated_at === 'number' &&
                  Number.isFinite(foundProactive.updated_at)
                  ? foundProactive.updated_at
                  : this.now(),
              ).toISOString(),
            }
          : {}),
        detail: foundProactive.detail || foundProactive.status,
        memoId: storedMemoRef?.memoId ?? null,
        planId: storedMemoRef?.planId ?? null,
        occurrenceSeq:
          typeof storedMemoRef?.occurrenceSeq === 'number' &&
          Number.isFinite(storedMemoRef.occurrenceSeq)
            ? Math.trunc(storedMemoRef.occurrenceSeq)
            : null,
        planRevision:
          typeof storedMemoRef?.planRevision === 'number' &&
          Number.isFinite(storedMemoRef.planRevision)
            ? Math.trunc(storedMemoRef.planRevision)
            : null,
        deliveryKey,
        roomKey,
      };
    }
    return { found: false };
  }

  private enqueueMemoOutcome(input: MemoDeliveryOutcomeInput, jobId: number | null): number {
    const outboxId = this.insertMemoOutcomeRow(input, jobId);
    this.scheduleMemoOutcomeOutboxFlush();
    return outboxId;
  }

  private scheduleMemoOutcomeOutboxFlush(): void {
    if (this.stopped || !this._memoDeliveryOutcomeReporter || this.isBusy() || this.outboxFlushTimer) {
      return;
    }
    const timer = setTimeout(() => {
      if (this.outboxFlushTimer === timer) {
        this.outboxFlushTimer = null;
      }
      if (!this.stopped && !this.isBusy() && this._memoDeliveryOutcomeReporter) {
        void this.flushMemoOutcomeOutbox();
      }
    }, 0);
    timer.unref?.();
    this.outboxFlushTimer = timer;
  }

  private async invokeOutcomeReporterWithTimeout(payload: MemoDeliveryOutcomeInput): Promise<void> {
    const reporter = this._memoDeliveryOutcomeReporter;
    if (!reporter) {
      throw new Error('memo_outcome_reporter_unavailable');
    }
    const timeoutMs = this.outboxItemTimeoutMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.resolve().then(() => reporter(payload)),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            reject(new Error(`reportMemoDeliveryOutcome timed out after ${timeoutMs}ms`));
          }, timeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  }

  private async flushMemoOutcomeOutboxBatch(force = false): Promise<number> {
    let acked = 0;
    const nowMs = this.now();
    const blockedMemoIds = new Set<string>();
    if (!force) {
      const backedOffMemos = this.store.db
        .prepare(
          `SELECT DISTINCT memo_id
           FROM memo_outcome_outbox
           WHERE acked_at IS NULL
             AND next_retry_at IS NOT NULL
             AND next_retry_at > ?`,
        )
        .all(nowMs) as unknown as Array<{ memo_id: string }>;
      for (const row of backedOffMemos) {
        blockedMemoIds.add(row.memo_id);
      }
    }
    const rows = (
      force
        ? this.store.db
            .prepare(
              'SELECT id, job_id, memo_id, payload_json, attempts FROM memo_outcome_outbox WHERE acked_at IS NULL ORDER BY id ASC LIMIT 50',
            )
            .all()
        : this.store.db
            .prepare(
              `SELECT id, job_id, memo_id, payload_json, attempts
               FROM memo_outcome_outbox
               WHERE acked_at IS NULL
                 AND (next_retry_at IS NULL OR next_retry_at <= ?)
               ORDER BY id ASC
               LIMIT 50`,
            )
            .all(nowMs)
    ) as unknown as Array<{
      id: number;
      job_id: number | null;
      memo_id: string;
      payload_json: string;
      attempts: number;
    }>;
    for (const row of rows) {
      if (this.stopped || !this._memoDeliveryOutcomeReporter || this.isBusy()) {
        break;
      }
      if (blockedMemoIds.has(row.memo_id)) {
        continue;
      }
      let payload: MemoDeliveryOutcomeInput;
      try {
        payload = JSON.parse(row.payload_json) as MemoDeliveryOutcomeInput;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.store.db
          .prepare(
            'UPDATE memo_outcome_outbox SET attempts = attempts + 1, last_error = ?, acked_at = ?, next_retry_at = NULL WHERE id = ?',
          )
          .run(`invalid_payload_json: ${msg}`.slice(0, 500), this.now(), row.id);
        continue;
      }
      try {
        await this.invokeOutcomeReporterWithTimeout(payload);
        this.store.db
          .prepare(
            'UPDATE memo_outcome_outbox SET attempts = attempts + 1, last_error = NULL, acked_at = ?, next_retry_at = NULL WHERE id = ?',
          )
          .run(this.now(), row.id);
        acked += 1;
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        const backoffMs = Math.min(
          OUTBOX_BACKOFF_MAX_MS,
          OUTBOX_BACKOFF_BASE_MS * Math.pow(2, Math.max(0, row.attempts)),
        );
        const nextRetryAt = this.now() + backoffMs;
        this.store.db
          .prepare(
            'UPDATE memo_outcome_outbox SET attempts = attempts + 1, last_error = ?, next_retry_at = ? WHERE id = ?',
          )
          .run(errMsg.slice(0, 500), nextRetryAt, row.id);
        this.logger?.warn?.(
          `[wxarc] reportMemoDeliveryOutcome failed (outboxId=${row.id}, memoId=${payload.memoId}, jobId=${row.job_id ?? '-'}, outcome=${payload.outcome}): ${errMsg}`,
        );
        blockedMemoIds.add(row.memo_id);
        continue;
      }
    }
    return acked;
  }

  async flushMemoOutcomeOutbox(options?: { force?: boolean }): Promise<number> {
    if (this.outboxFlushInFlight) {
      this.outboxFlushRequested = true;
      return this.outboxFlushInFlight;
    }
    if (this.stopped || !this._memoDeliveryOutcomeReporter || this.isBusy()) {
      return 0;
    }
    const force = options?.force === true;
    const runFlush = async (): Promise<number> => {
      let totalAcked = 0;
      let passForce = force;
      do {
        this.outboxFlushRequested = false;
        if (this.stopped || !this._memoDeliveryOutcomeReporter || this.isBusy()) {
          break;
        }
        totalAcked += await this.flushMemoOutcomeOutboxBatch(passForce);
        passForce = false;
      } while (
        this.outboxFlushRequested &&
        !this.stopped &&
        Boolean(this._memoDeliveryOutcomeReporter) &&
        !this.isBusy()
      );
      return totalAcked;
    };
    const promise = runFlush();
    this.outboxFlushInFlight = promise;
    try {
      return await promise;
    } finally {
      if (this.outboxFlushInFlight === promise) {
        this.outboxFlushInFlight = null;
      }
    }
  }

  private async reportMemoJobOutcome(
    job: AutomationJob,
    params: {
      outcome: MemoDeliveryStatus;
      reasonCode?: string | null;
      detail?: string | null;
      sentText?: string | null;
      retryable?: boolean;
    },
  ): Promise<void> {
    const input = this.buildMemoJobOutcomeInput(job, params);
    if (!input) {
      return;
    }
    this.enqueueMemoOutcome(input, job.id);
  }

  private async abortIneligibleMemoJob(
    job: AutomationJob,
    eligibility: MemoEligibilityCheckResult,
  ): Promise<void> {
    const jobStatus = eligibility.jobStatus ?? 'cancelled';
    const detail = eligibility.detail ?? '便签不可发送，已取消';
    const reasonCode =
      eligibility.reasonCode ?? (jobStatus === 'expired' ? 'memo_expired' : 'cancelled');
    this.transitionJobStateWithMemoOutcome(job.id, jobStatus, detail, {
      beforeState: () => {
        const updatedEvent = { ...job.event, memoCancelReason: reasonCode };
        this.store.db
          .prepare('UPDATE automation_jobs SET event = ? WHERE id = ?')
          .run(JSON.stringify(updatedEvent), job.id);
      },
      outcome: {
        outcome: 'skipped',
        reasonCode,
        detail,
        retryable: RETRYABLE_SKIP_REASON_CODES.has(reasonCode),
      },
    });
    if (job.event.dshRunId) {
      this.agentBridge?.update(job.event.dshRunId, { status: 'completed', detail });
    }
  }

  private async handleIneligibleMemoDelivery(
    job: AutomationJob,
    eligibility: MemoEligibilityCheckResult,
    partIndex: number,
    total: number,
  ): Promise<void> {
    const sentPartsCount = this.deliveryParts(job.id).filter((d) => d.status === 'sent').length;
    if (partIndex > 0 || sentPartsCount > 0) {
      const reason = eligibility.reasonCode || 'memo_ineligible';
      const detail = `已发送 ${sentPartsCount}/${total} 条，第 ${partIndex + 1} 条因发送资格变更已停止（${reason}）：${eligibility.detail || reason}`;
      this.transitionJobStateWithMemoOutcome(job.id, 'partial', detail, {
        outcome: {
          outcome: 'uncertain',
          reasonCode: 'partial_delivery',
          detail,
          retryable: false,
        },
      });
      if (job.event.dshRunId) {
        this.agentBridge?.update(job.event.dshRunId, { status: 'completed', detail });
      }
      return;
    }
    if (eligibility.transient) {
      const detail = eligibility.detail || '便签发送资格检查暂不可用，暂缓发送并等待重试';
      const nextStatus = this.settings().policy.mode === 'draft' ? 'draft' : 'queued';
      this.state(job.id, nextStatus, detail);
      if (nextStatus === 'queued' && job.event.dshRunId) {
        this.agentBridge?.update(job.event.dshRunId, { status: 'completed', detail });
      }
      return;
    }
    await this.abortIneligibleMemoJob(job, eligibility);
  }

  private isRetryablePreClickCancelledMemoJob(row: {
    id: number;
    status: string;
    event: string;
    detail: string;
  }): boolean {
    if (row.status !== 'cancelled') {
      return false;
    }
    if (this.hasClickedOrSentDeliveries(row.id)) {
      return false;
    }
    const reason = getMemoJobCancelReason(row);
    return Boolean(reason && TRANSIENT_MEMO_CANCEL_REASONS.has(reason));
  }

  private existingMemoJob(sourceKey: string, targetSessionId: string | null): MemoNudgeQueueResult | null {
    const existingJob = this.store.db
      .prepare('SELECT id, status, event, detail, updated_at FROM automation_jobs WHERE source_key = ?')
      .get(sourceKey) as
      | { id: number; status: string; event: string; detail: string; updated_at: number }
      | undefined;
    if (!existingJob) {
      return null;
    }
    let existingSessionId: string | undefined;
    try {
      const parsed = JSON.parse(existingJob.event) as {
        dshSessionId?: string;
        memoTrigger?: { targetSessionId?: string | null };
      };
      existingSessionId = parsed.dshSessionId || parsed.memoTrigger?.targetSessionId || undefined;
    } catch {}
    const sessionId = existingSessionId ?? targetSessionId ?? undefined;
    if (existingJob.status === 'sent') {
      const sentAtMs =
        typeof existingJob.updated_at === 'number' && Number.isFinite(existingJob.updated_at)
          ? existingJob.updated_at
          : this.now();
      return {
        status: 'sent',
        jobId: existingJob.id,
        sessionId,
        detail: 'already_sent',
        sentAt: new Date(sentAtMs).toISOString(),
      };
    }
    if (ACTIVE_MEMO_JOB_STATUSES.has(existingJob.status)) {
      return {
        status: 'queued',
        jobId: existingJob.id,
        sessionId,
        detail: 'already_queued',
      };
    }
    if (existingJob.status === 'uncertain' || existingJob.status === 'partial') {
      return {
        status: 'uncertain',
        jobId: existingJob.id,
        sessionId,
        detail: 'already_uncertain',
      };
    }
    if (existingJob.status === 'ignored') {
      return {
        status: 'skipped',
        jobId: existingJob.id,
        sessionId,
        detail: 'already_addressed',
      };
    }
    if (existingJob.status === 'failed') {
      if (this.hasClickedOrSentDeliveries(existingJob.id)) {
        return {
          status: 'uncertain',
          jobId: existingJob.id,
          sessionId,
          detail: 'already_uncertain',
        };
      }
      return null;
    }
    if (existingJob.status === 'cancelled') {
      if (this.hasClickedOrSentDeliveries(existingJob.id)) {
        return {
          status: 'uncertain',
          jobId: existingJob.id,
          sessionId,
          detail: 'already_uncertain',
        };
      }
      if (this.isRetryablePreClickCancelledMemoJob(existingJob)) {
        return null;
      }
    }
    return {
      status: 'skipped',
      jobId: existingJob.id,
      sessionId,
      detail: existingJob.status,
    };
  }

  async queueMemoNudge(
    input: MemoNudgeQueueInput,
    signal?: AbortSignal,
  ): Promise<MemoNudgeQueueResult> {
    const memoId = typeof input?.memoId === 'string' ? input.memoId.trim() : '';
    const chatId = typeof input?.chatId === 'string' ? input.chatId.trim() : '';
    const basis = typeof input?.basis === 'string' ? input.basis.trim() : '';
    const title = typeof input?.title === 'string' ? input.title.trim() : '';
    const targetSessionId =
      typeof input?.targetSessionId === 'string' && input.targetSessionId.trim()
        ? input.targetSessionId.trim()
        : null;
    const planId =
      typeof input?.planId === 'string' && input.planId.trim() ? input.planId.trim() : null;
    const occurrenceSeq =
      typeof input?.occurrenceSeq === 'number' && Number.isFinite(input.occurrenceSeq)
        ? Math.trunc(input.occurrenceSeq)
        : null;
    const planRevision =
      typeof input?.planRevision === 'number' && Number.isFinite(input.planRevision)
        ? Math.trunc(input.planRevision)
        : null;
    const expiresAt =
      typeof input?.expiresAt === 'string' && input.expiresAt.trim()
        ? input.expiresAt.trim()
        : null;
    const targetAt =
      typeof input?.targetAt === 'string' && input.targetAt.trim() ? input.targetAt.trim() : null;
    const idempotencyKey =
      typeof input?.idempotencyKey === 'string' && input.idempotencyKey.trim()
        ? input.idempotencyKey.trim()
        : undefined;

    if (!memoId || !chatId || !basis) {
      return { status: 'failed', detail: 'memoId, chatId, and basis are required' };
    }
    if (this.stopped || signal?.aborted) {
      return { status: 'failed', detail: 'wxarc automation stopped' };
    }
    if (!this.listener.status().healthy) {
      return { status: 'failed', detail: 'wxarc listener unhealthy' };
    }
    const { policy } = this.settings();
    if (!policy.enabled || !policy.provider || !policy.model) {
      return { status: 'failed', detail: 'wxarc automation disabled or model unconfigured' };
    }

    const ownerId = resolveOwnerId(policy);
    const isOwnerChat = Boolean(ownerId && chatId === ownerId);
    if (this.ownerMemoHandler) {
      const { recentMessages: _droppedRecentMessages, ...forwardInput } = input;
      const forwardPayload = { ...forwardInput, memoId, chatId, targetSessionId };
      const handled =
        signal !== undefined
          ? await this.ownerMemoHandler(forwardPayload, ownerId, signal)
          : await this.ownerMemoHandler(forwardPayload, ownerId);
      if (handled) return handled;
    }
    if (isOwnerChat) {
      return { status: 'failed', detail: 'owner_session_unavailable' };
    }
    if (!this.agentBridge) {
      return { status: 'failed', detail: 'wxarc native agent bridge unavailable' };
    }

    const sourceKey = buildMemoSourceKey(memoId, idempotencyKey, occurrenceSeq);
    const existing = this.existingMemoJob(sourceKey, targetSessionId);
    if (existing) return existing;

    const nowMs = this.now();
    const probeEvent = {
      kind: 'text',
      session: chatId,
      text: title ? `${title}\n${basis}` : basis,
      ts: Math.floor(nowMs / 1000),
      local_type: 1,
    };
    let rule: any = policy.rules.find((r) => r.kind === 'text' && r.sourceId === chatId);
    if (this.resolveTarget) {
      try {
        rule = await this.resolveTarget(probeEvent, this.listener.wechatRoot, signal);
      } catch (err) {
        if (!rule) {
          return {
            status: 'failed',
            detail: `Target verification failed: ${err instanceof Error ? err.message : String(err)}`,
          };
        }
      }
    }
    if (!rule) {
      return { status: 'failed', detail: `Target verification failed: unknown session "${chatId}"` };
    }

    const concurrent = this.existingMemoJob(sourceKey, targetSessionId);
    if (concurrent) return concurrent;
    const current = this.settings();
    if (chatPolicyChanged(policy, current.policy, probeEvent)) {
      return { status: 'failed', detail: 'Target policy changed during verification' };
    }

    const buildSyntheticEvent = (syntheticSeq: number): Record<string, any> => ({
      id: 0,
      seq: syntheticSeq,
      kind: 'text',
      session: chatId,
      session_name: rule.title || chatId,
      sender: '待惦记便签',
      senderId: (policy.ownId || '').trim() || 'system:memo',
      sourceId: chatId,
      automationOwnId: policy.ownId,
      sourceKey,
      text: title ? `${title}\n${basis}` : basis,
      ts: Math.floor(nowMs / 1000),
      local_type: 1,
      personaId: resolveEffectiveChatPolicy(policy, probeEvent).personaId,
      manualRequestedAt: nowMs,
      memoTrigger: {
        kind: input.kind,
        intent: input.intent,
        matchedTitle: input.matchedTitle,
        matchedUrl: input.matchedUrl,
        matchedSnippet: input.matchedSnippet,
        memoId,
        targetSessionId,
        title,
        basis,
        windowStart: input.windowStart ?? null,
        windowEnd: input.windowEnd ?? null,
        expiresAt,
        planId,
        occurrenceSeq,
        planRevision,
        timeMode: input.timeMode,
        targetAt,
        ...(idempotencyKey ? { idempotencyKey } : {}),
      },
    });

    const probeSyntheticEvent = buildSyntheticEvent(-1);
    const existingConv =
      typeof this.agentBridge.findConversation === 'function'
        ? this.agentBridge.findConversation(probeSyntheticEvent, policy)
        : undefined;
    const resolvedSessionId = existingConv?.session_id ?? targetSessionId ?? undefined;

    this.store.db.exec('BEGIN IMMEDIATE');
    try {
      const txExisting = this.existingMemoJob(sourceKey, targetSessionId);
      if (txExisting) {
        this.store.db.exec('ROLLBACK');
        return txExisting;
      }
      const retryableOldRow = this.store.db
        .prepare(
          "SELECT id, status, event, detail FROM automation_jobs WHERE source_key = ? AND status IN ('failed', 'cancelled')",
        )
        .get(sourceKey) as
        | { id: number; status: string; event: string; detail: string }
        | undefined;
      if (retryableOldRow) {
        const clicked = this.hasClickedOrSentDeliveries(retryableOldRow.id);
        const canRekey =
          !clicked &&
          (retryableOldRow.status === 'failed' ||
            this.isRetryablePreClickCancelledMemoJob(retryableOldRow));
        if (!canRekey) {
          this.store.db.exec('ROLLBACK');
          return {
            status: clicked ? 'uncertain' : 'skipped',
            jobId: retryableOldRow.id,
            sessionId: resolvedSessionId,
            detail: clicked ? 'already_uncertain' : retryableOldRow.status,
          };
        }
        this.store.db
          .prepare('UPDATE automation_jobs SET source_key = ? WHERE id = ?')
          .run(
            `${sourceKey}:${retryableOldRow.status}:${retryableOldRow.id}:${nowMs}`,
            retryableOldRow.id,
          );
      }
      const minSeqRow = this.store.db
        .prepare('SELECT COALESCE(MIN(event_seq), 0) AS minSeq FROM automation_jobs')
        .get() as { minSeq?: number } | undefined;
      const syntheticSeq = Math.min(0, Number(minSeqRow?.minSeq ?? 0)) - 1;
      const syntheticEvent = buildSyntheticEvent(syntheticSeq);
      const inserted = this.store.db
        .prepare(
          "INSERT INTO automation_jobs(event_seq,source_key,revision,event,rule,status,detail,created_at,updated_at) VALUES (?,?,?,?,?,'queued','便签到点，等待进入原微信会话生成提醒',?,?)",
        )
        .run(
          syntheticSeq,
          sourceKey,
          current.revision,
          JSON.stringify(syntheticEvent),
          JSON.stringify(rule),
          nowMs,
          nowMs,
        );
      this.store.db.exec('COMMIT');
      return {
        status: 'queued',
        jobId: Number(inserted.lastInsertRowid),
        sessionId: resolvedSessionId,
        detail: 'Queued for WeChat DSH conversation',
      };
    } catch (err) {
      try {
        this.store.db.exec('ROLLBACK');
      } catch {}
      throw err;
    }
  }

  async sendProactive(
    input: ProactiveSendInput,
    signal?: AbortSignal,
  ): Promise<ProactiveSendResult> {
    const preSendSettings = this.settings();
    const preSendOwnerId = resolveOwnerId(preSendSettings.policy);
    const preSendOwnerRevision = preSendSettings.ownerRevision;
    const preSendReceiptText =
      !input.skipOwnerReceipt && this.ownerReceiptSink ? outboundReceiptText(input) : '';
    const isPreSendOwner = Boolean(preSendOwnerId && input.session === preSendOwnerId);
    const inputOwnerRevision =
      typeof input.ownerRevision === 'number' && Number.isFinite(input.ownerRevision)
        ? Math.trunc(input.ownerRevision)
        : undefined;
    const fallbackOwnerRevision =
      typeof preSendOwnerRevision === 'number' && Number.isFinite(preSendOwnerRevision)
        ? Math.trunc(preSendOwnerRevision)
        : undefined;
    const preSendHintOwnerRevision = inputOwnerRevision ?? fallbackOwnerRevision;
    const preSendReceiptLine = preSendReceiptText
      ? formatOutboundReceiptLine(preSendReceiptText)
      : '';
    const preSendCaptured =
      preSendReceiptText && isPreSendOwner
        ? (this.captureOwnerReceiptContext?.(input.idempotencyKey, {
            expectedOwnerId: preSendOwnerId,
            ...(preSendHintOwnerRevision !== undefined
              ? { expectedOwnerRevision: preSendHintOwnerRevision }
              : {}),
            ...(preSendReceiptLine ? { originalLines: [preSendReceiptLine] } : {}),
          }) ?? null)
        : null;
    const capturedOwnerRevision =
      typeof preSendCaptured?.expectedOwnerRevision === 'number' &&
      Number.isFinite(preSendCaptured.expectedOwnerRevision)
        ? Math.trunc(preSendCaptured.expectedOwnerRevision)
        : undefined;
    const expectedOwnerRevision =
      preSendCaptured?.ledgerExistedBeforeCapture === true
        ? capturedOwnerRevision
        : (capturedOwnerRevision ?? preSendHintOwnerRevision);
    const explicitOrigin = normalizeWechatReceiptOrigin(input.receiptOrigin);
    const derivedOrigin =
      !explicitOrigin && preSendReceiptText && isPreSendOwner && preSendCaptured
        ? normalizeWechatReceiptOrigin({
            ...(preSendCaptured.expectedOwnerId !== undefined
              ? { ownerId: preSendCaptured.expectedOwnerId }
              : { ownerId: preSendOwnerId }),
            ...(expectedOwnerRevision !== undefined
              ? { ownerRevision: expectedOwnerRevision }
              : {}),
            ...(preSendCaptured.expectedSessionId !== undefined
              ? { sessionId: preSendCaptured.expectedSessionId }
              : {}),
            ...(preSendReceiptLine ? { lines: [preSendReceiptLine] } : {}),
          })
        : null;
    const effectiveInput: ProactiveSendInput =
      explicitOrigin || !derivedOrigin
        ? input
        : {
            ...input,
            receiptOrigin: derivedOrigin,
          };
    try {
      const result = await this.deliverProactive(effectiveInput, signal);
      if (
        result.status === 'sent' &&
        !input.skipOwnerReceipt &&
        this.ownerReceiptSink &&
        preSendReceiptText &&
        isPreSendOwner
      ) {
        const isReplay =
          result.idempotentReplay === true ||
          (typeof result.detail === 'string' &&
            result.detail.includes('Idempotent replay: already sent'));
        const returnedOrigin = normalizeWechatReceiptOrigin(result.receiptOrigin);
        const preSendReceiptContext: OwnerReceiptContext | undefined =
          preSendCaptured || expectedOwnerRevision !== undefined || isReplay || returnedOrigin
            ? {
                ...(preSendCaptured ?? {}),
                ...(expectedOwnerRevision !== undefined ? { expectedOwnerRevision } : {}),
                ...(isReplay ? { idempotentReplay: true } : {}),
                ...(returnedOrigin ? { receiptOrigin: returnedOrigin } : {}),
              }
            : undefined;
        await this.ownerReceiptSink(
          input.session,
          preSendReceiptText,
          input.idempotencyKey,
          preSendReceiptContext,
        ).catch(() => false);
      }
      return result;
    } finally {
      if (preSendCaptured?.captureToken) {
        this.releaseOwnerReceiptCapture?.(preSendCaptured.captureToken);
      }
    }
  }

  private async deliverProactive(
    input: ProactiveSendInput,
    signal?: AbortSignal,
  ): Promise<ProactiveSendResult> {
    const session = String(input?.session || '').trim();
    const idempotencyKey = String(input?.idempotencyKey || '').trim();
    const mode: 'send' | 'draft' = input?.mode === 'draft' ? 'draft' : 'send';
    const reason = typeof input?.reason === 'string' ? input.reason.slice(0, 300) : '';
    const skipPrepareRetry =
      input?.skipPrepareRetry === true || reason === 'owner_session_progress';
    const warnOutcome = (
      status: 'failed' | 'uncertain' | 'skipped',
      detail: string,
      deliveryId?: string,
    ): ProactiveSendResult => {
      this.logger?.warn?.(
        `[wxarc] sendProactive ${status} (session=${session || '-'}, key=${idempotencyKey || '-'}, reason=${reason || '-'}): ${detail}`,
      );
      return deliveryId ? { status, deliveryId, detail } : { status, detail };
    };
    if (!session) {
      return warnOutcome('failed', 'Missing session');
    }
    if (!idempotencyKey) {
      return warnOutcome('failed', 'Missing idempotencyKey');
    }
    const mentionsCheck = normalizeProactiveMentions(input.mentions, session);
    if (!mentionsCheck.ok) {
      return warnOutcome('failed', mentionsCheck.error);
    }
    const requestedMentions = mentionsCheck.mentions;
    if (input.imagePath !== undefined && typeof input.imagePath !== 'string') {
      return warnOutcome('failed', 'Invalid imagePath');
    }
    const imagePath = typeof input.imagePath === 'string' ? input.imagePath.trim() : '';
    let imageData: OutgoingImageData | null = null;
    if (imagePath) {
      try {
        imageData = loadLocalImage(imagePath);
      } catch (err) {
        return warnOutcome('failed', err instanceof Error ? err.message : String(err));
      }
    }
    if (input.stickerId !== undefined && typeof input.stickerId !== 'string') {
      return warnOutcome('failed', 'Invalid stickerId');
    }
    const stickerId = typeof input.stickerId === 'string' ? input.stickerId.trim() : '';
    let stickerItem: StickerLibraryItem | null = null;
    if (stickerId) {
      if (!this.stickerLibrary) {
        return warnOutcome('failed', 'Sticker library unavailable');
      }
      stickerItem = this.stickerLibrary.get(stickerId);
      if (!stickerItem) {
        return warnOutcome('failed', `Sticker "${stickerId}" not found in sticker library`);
      }
      try {
        validateStickerGifFile(stickerItem.filePath);
      } catch (err) {
        return warnOutcome('failed', err instanceof Error ? err.message : String(err));
      }
      if (!this.outgoingStickerSender) {
        return warnOutcome('failed', 'Outgoing sticker sender unavailable');
      }
    }
    const normalized = normalizeProactiveParts(input.text, Boolean(imageData || stickerItem));
    if (!normalized.ok) {
      return warnOutcome('failed', normalized.error);
    }
    if (requestedMentions.length > 0 && normalized.parts.length === 0) {
      return warnOutcome('failed', 'mentions requires at least one text segment');
    }
    const currentOwnId = (this.settings().policy.ownId || '').trim();
    const expectedOwnId =
      typeof input.expectedOwnId === 'string' ? input.expectedOwnId.trim() : '';
    if (expectedOwnId && currentOwnId && expectedOwnId !== currentOwnId) {
      return warnOutcome(
        'failed',
        `Account ownId mismatch: expected "${expectedOwnId}", bridge bound to "${currentOwnId}"`,
      );
    }
    if (expectedOwnId && !currentOwnId) {
      return warnOutcome(
        'failed',
        `Account ownId verification failed: bridge has no configured ownId (expected "${expectedOwnId}")`,
      );
    }
    const inFlight = this.inFlightProactive.get(idempotencyKey);
    if (inFlight) {
      if (inFlight.session && session && inFlight.session !== session) {
        return warnOutcome('failed', 'idempotency_key_target_mismatch');
      }
      return inFlight.promise.then((res) =>
        res.status === 'sent' || res.status === 'staged'
          ? { ...res, idempotentReplay: true }
          : res,
      );
    }
    const existing = this.store.db
      .prepare('SELECT * FROM proactive_deliveries WHERE idempotency_key = ?')
      .get(idempotencyKey) as ProactiveDeliveryRow | undefined;
    if (existing) {
      const existingSession = typeof existing.session === 'string' ? existing.session.trim() : '';
      if (existingSession && session && existingSession !== session) {
        return warnOutcome('failed', 'idempotency_key_target_mismatch');
      }
      const existingOrigin = parseStoredReceiptOrigin(existing.origin_meta);
      if (existing.status === 'sent') {
        return {
          status: 'sent',
          deliveryId: existing.id,
          detail: 'Idempotent replay: already sent',
          idempotentReplay: true,
          ...(existingOrigin ? { receiptOrigin: existingOrigin } : {}),
        };
      }
      if (existing.status === 'uncertain' || existing.status === 'sending') {
        return {
          status: 'uncertain',
          deliveryId: existing.id,
          detail: existing.detail || 'Previous delivery uncertain; never automatically replayed',
        };
      }
      if (existing.status === 'staged' && mode === 'draft') {
        return {
          status: 'staged',
          deliveryId: existing.id,
          detail: existing.detail || 'Draft already staged',
          idempotentReplay: true,
          ...(existingOrigin ? { receiptOrigin: existingOrigin } : {}),
        };
      }
    }
    const nowMs = this.now();
    const deliveryId = existing?.id ?? `wxp_${randomUUID()}`;
    const storedParts = [
      ...normalized.parts,
      ...(imageData ? [`[image:${imagePath}]`] : []),
      ...(stickerItem ? [`[sticker:${stickerItem.id}]`] : []),
    ];
    const incomingReceiptOrigin = normalizeWechatReceiptOrigin(input.receiptOrigin);
    const existingReceiptOrigin = parseStoredReceiptOrigin(existing?.origin_meta);
    const existingFrozen =
      existing?.status === 'sent' ||
      existing?.status === 'uncertain' ||
      existing?.status === 'sending';
    const existingPartsUnchanged =
      typeof existing?.parts_json === 'string' &&
      existing.parts_json === JSON.stringify(storedParts);
    const fallbackExistingOrigin = existingReceiptOrigin
      ? existingPartsUnchanged
        ? existingReceiptOrigin
        : normalizeWechatReceiptOrigin({
            ...(existingReceiptOrigin.ownerId !== undefined
              ? { ownerId: existingReceiptOrigin.ownerId }
              : {}),
            ...(existingReceiptOrigin.ownerRevision !== undefined
              ? { ownerRevision: existingReceiptOrigin.ownerRevision }
              : {}),
            ...(existingReceiptOrigin.sessionId !== undefined
              ? { sessionId: existingReceiptOrigin.sessionId }
              : {}),
          })
      : null;
    const effectiveReceiptOrigin = existingFrozen
      ? (existingReceiptOrigin ?? incomingReceiptOrigin)
      : (incomingReceiptOrigin ?? fallbackExistingOrigin);
    const originMetaJson = effectiveReceiptOrigin ? JSON.stringify(effectiveReceiptOrigin) : null;
    const effectiveMemoRef =
      normalizeProactiveMemoRef(input.memoRef) ?? parseStoredMemoRef(existing?.memo_ref_json);
    const memoRefJson = effectiveMemoRef ? JSON.stringify(effectiveMemoRef) : null;
    const requireOwnerId =
      typeof input.requireOwnerId === 'string' && input.requireOwnerId.trim()
        ? input.requireOwnerId.trim()
        : typeof existing?.require_owner_id === 'string' && existing.require_owner_id.trim()
          ? existing.require_owner_id.trim()
          : null;
    const expectedOwnerRevision =
      typeof input.ownerRevision === 'number' && Number.isFinite(input.ownerRevision)
        ? Math.trunc(input.ownerRevision)
        : typeof effectiveMemoRef?.ownerRevision === 'number' &&
            Number.isFinite(effectiveMemoRef.ownerRevision)
          ? Math.trunc(effectiveMemoRef.ownerRevision)
          : typeof existing?.owner_revision === 'number' && Number.isFinite(existing.owner_revision)
            ? Math.trunc(existing.owner_revision)
            : null;
    const rowCreatedAt =
      typeof existing?.created_at === 'number' && Number.isFinite(existing.created_at)
        ? existing.created_at
        : nowMs;
    if (mode === 'draft') {
      this.upsertProactiveDelivery({
        id: deliveryId,
        idempotencyKey,
        session,
        parts: storedParts,
        mode,
        status: 'staged',
        detail: 'Staged as proactive draft',
        reason,
        clickedAt: null,
        nowMs,
        memoRefJson,
        requireOwnerId,
        ownerRevision: expectedOwnerRevision,
        originMetaJson,
      });
      const extras = [
        ...(imageData ? ['1 image'] : []),
        ...(stickerItem ? ['1 sticker'] : []),
      ];
      return {
        status: 'staged',
        deliveryId,
        detail:
          extras.length > 0
            ? `Staged ${normalized.parts.length} segment(s) and ${extras.join(' + ')} for ${session}`
            : `Staged ${normalized.parts.length} segment(s) for ${session}`,
        ...(effectiveReceiptOrigin ? { receiptOrigin: effectiveReceiptOrigin } : {}),
      };
    }
    this.upsertProactiveDelivery({
      id: deliveryId,
      idempotencyKey,
      session,
      parts: storedParts,
      mode,
      status: 'queued',
      detail: 'Queued for serialized GUI delivery',
      reason,
      clickedAt: null,
      nowMs,
      memoRefJson,
      requireOwnerId,
      ownerRevision: expectedOwnerRevision,
      originMetaJson,
    });
    let enqueuedMemoOutcome = false;
    const taskPromise = this.enqueueProactive(async (): Promise<ProactiveSendResult> => {
      this.activeProactiveId = deliveryId;
      try {
        const currentRow = this.store.db
          .prepare(
            'SELECT id, session, status, detail, origin_meta FROM proactive_deliveries WHERE idempotency_key = ?',
          )
          .get(idempotencyKey) as
          | {
              id: string;
              session?: string | null;
              status: string;
              detail: string;
              origin_meta?: string | null;
            }
          | undefined;
        const currentRowSession =
          typeof currentRow?.session === 'string' ? currentRow.session.trim() : '';
        if (currentRowSession && session && currentRowSession !== session) {
          return warnOutcome('failed', 'idempotency_key_target_mismatch');
        }
        if (currentRow?.status === 'sent') {
          const currentOrigin =
            parseStoredReceiptOrigin(currentRow.origin_meta) ?? effectiveReceiptOrigin;
          return {
            status: 'sent',
            deliveryId: currentRow.id,
            detail: 'Idempotent replay: already sent',
            idempotentReplay: true,
            ...(currentOrigin ? { receiptOrigin: currentOrigin } : {}),
          };
        }
        if (currentRow?.status === 'uncertain' || currentRow?.status === 'sending') {
          return {
            status: 'uncertain',
            deliveryId: currentRow.id,
            detail:
              currentRow.detail || 'Previous delivery uncertain; never automatically replayed',
          };
        }
        const executeWithGuiLock = async (abort: AbortController): Promise<ProactiveSendResult> => {
        if (this.hasActiveStickerPanelLease()) {
          const detail = 'Sticker panel lease active; skipped GUI conflict';
          this.updateProactiveStatus(deliveryId, 'skipped', detail);
          return warnOutcome('skipped', detail, deliveryId);
        }
        if (!this.listener.status().healthy) {
          const detail = 'wxarc listener unhealthy';
          this.updateProactiveStatus(deliveryId, 'failed', detail);
          return warnOutcome('failed', detail, deliveryId);
        }
        const checkOwnerBinding = (sentSoFar: number): ProactiveSendResult | null => {
          if (requireOwnerId === null && expectedOwnerRevision === null) {
            return null;
          }
          const liveSettings = this.settings();
          const liveOwnerId = resolveOwnerId(liveSettings.policy);
          const ownerIdMismatch =
            requireOwnerId !== null && (!liveOwnerId || liveOwnerId !== requireOwnerId);
          const sessionNotOwner = requireOwnerId !== null && session !== liveOwnerId;
          const ownerRevMismatch =
            expectedOwnerRevision !== null && liveSettings.ownerRevision !== expectedOwnerRevision;
          if (!ownerIdMismatch && !sessionNotOwner && !ownerRevMismatch) {
            return null;
          }
          if (sentSoFar > 0) {
            const detail = `Owner changed after ${sentSoFar} segment(s) sent (owner_changed); marked uncertain`;
            this.updateProactiveStatus(deliveryId, 'uncertain', detail);
            return warnOutcome('uncertain', detail, deliveryId);
          }
          const detail = 'owner_changed';
          this.updateProactiveStatus(deliveryId, 'skipped', detail);
          return warnOutcome('skipped', detail, deliveryId);
        };
        const postQueueOwnerFailure = checkOwnerBinding(0);
        if (postQueueOwnerFailure) {
          return postQueueOwnerFailure;
        }
        const combinedSignal = AbortSignal.any([
          abort.signal,
          this.controller.signal,
          ...(signal ? [signal] : []),
          AbortSignal.timeout(120000),
        ]);
        const policy = this.settings().policy;
        const syntheticEvent = {
          kind: 'text',
          session,
          text: normalized.parts[0] || (imageData ? '[图片]' : '[动画表情]'),
          ts: Math.floor(this.now() / 1000),
          local_type: 1,
        };
        let rule: any = policy.rules.find((r) => r.kind === 'text' && r.sourceId === session);
        if (this.resolveTarget) {
          try {
            rule = await this.resolveTarget(syntheticEvent, this.listener.wechatRoot, combinedSignal);
          } catch (err) {
            const detail = `Target verification failed: ${err instanceof Error ? err.message : String(err)}`;
            this.updateProactiveStatus(deliveryId, 'failed', detail);
            return warnOutcome('failed', detail, deliveryId);
          }
        }
        if (!rule) {
          const detail = `Target verification failed: unknown session "${session}"`;
          this.updateProactiveStatus(deliveryId, 'failed', detail);
          return warnOutcome('failed', detail, deliveryId);
        }
        const resolvedProactiveMentions: Array<{
          id: string;
          name: string;
          publicMentionName: string;
          nickname?: string;
          groupNickname?: string;
          uniqueUiName: boolean;
        }> = [];
        if (requestedMentions.length > 0) {
          if (!this.resolveGroupMembers) {
            const detail = 'Group member lookup unavailable for proactive mentions';
            this.updateProactiveStatus(deliveryId, 'failed', detail);
            return warnOutcome('failed', detail, deliveryId);
          }
          let groupMembers: GroupMemberIdentity[];
          try {
            groupMembers = await this.resolveGroupMembers(
              session,
              this.listener.wechatRoot as string | undefined,
              combinedSignal,
            );
          } catch (err) {
            const detail = `Group member lookup failed: ${err instanceof Error ? err.message : String(err)}`;
            this.updateProactiveStatus(deliveryId, 'failed', detail);
            return warnOutcome('failed', detail, deliveryId);
          }
          const byId = new Map(groupMembers.map((m) => [m.id, m]));
          const seenMemberIds = new Set<string>();
          const nativeComposeActive = Boolean(this.cua?.hasNativeCompose?.());
          for (const token of requestedMentions) {
            if (resolvedProactiveMentions.length >= MAX_PROACTIVE_MENTIONS) break;
            if (currentOwnId && token === currentOwnId) {
              const detail = `Cannot mention bot own account "${currentOwnId}"`;
              this.updateProactiveStatus(deliveryId, 'failed', detail);
              return warnOutcome('failed', detail, deliveryId);
            }
            let member = byId.get(token);
            if (!member) {
              const cleanToken = token.replace(/^@+/, '').trim();
              const matches = groupMembers.filter(
                (m) =>
                  m.id !== currentOwnId &&
                  (m.groupNickname === cleanToken ||
                    m.nickname === cleanToken ||
                    resolvePublicMentionName(m) === cleanToken),
              );
              if (matches.length > 1) {
                const detail = `Ambiguous mention target "${token}" in ${session}`;
                this.updateProactiveStatus(deliveryId, 'failed', detail);
                return warnOutcome('failed', detail, deliveryId);
              }
              member = matches[0];
            }
            if (!member) {
              const detail = `Mention target "${token}" is not a member of ${session}`;
              this.updateProactiveStatus(deliveryId, 'failed', detail);
              return warnOutcome('failed', detail, deliveryId);
            }
            if (isNotifyAllMention(member.id)) {
              const detail = 'Mentioning notify@all (@everyone) is not allowed';
              this.updateProactiveStatus(deliveryId, 'failed', detail);
              return warnOutcome('failed', detail, deliveryId);
            }
            if (currentOwnId && member.id === currentOwnId) {
              const detail = `Cannot mention bot own account "${currentOwnId}"`;
              this.updateProactiveStatus(deliveryId, 'failed', detail);
              return warnOutcome('failed', detail, deliveryId);
            }
            if (seenMemberIds.has(member.id)) continue;
            const publicMentionName = resolvePublicMentionName(member);
            if (!publicMentionName) {
              const detail = `Mention target "${member.id}" has no public groupNickname or nickname`;
              this.updateProactiveStatus(deliveryId, 'failed', detail);
              return warnOutcome('failed', detail, deliveryId);
            }
            if (!nativeComposeActive && (!member.uiName || !member.uniqueUiName)) {
              const detail = `Mention target "${member.id}" has non-unique display name and native compose is unavailable`;
              this.updateProactiveStatus(deliveryId, 'failed', detail);
              return warnOutcome('failed', detail, deliveryId);
            }
            seenMemberIds.add(member.id);
            resolvedProactiveMentions.push({
              id: member.id,
              name: member.uiName || publicMentionName,
              publicMentionName,
              nickname: member.nickname,
              groupNickname: member.groupNickname,
              uniqueUiName: Boolean(member.uniqueUiName),
            });
          }
        }
        const totalSteps =
          normalized.parts.length + (imageData ? 1 : 0) + (stickerItem ? 1 : 0);
        let sentSteps = 0;
        const prepareWithRetry = async <T>(prepareFn: () => Promise<T>): Promise<T> => {
          const delays = skipPrepareRetry ? [] : this.proactiveRetryDelaysMs.slice(0, 2);
          for (let attempt = 0; ; attempt++) {
            try {
              if (this.hasActiveStickerPanelLease()) {
                throw new Error('Sticker panel lease active');
              }
              return await prepareFn();
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              const rowState = this.store.db
                .prepare('SELECT status, clicked_at FROM proactive_deliveries WHERE id = ?')
                .get(deliveryId) as { status: string; clicked_at: number | null } | undefined;
              const canRetry =
                sentSteps === 0 &&
                rowState?.status === 'queued' &&
                rowState.clicked_at === null &&
                attempt < delays.length &&
                !this.stopped &&
                !combinedSignal.aborted &&
                isRetryableProactivePrepareError(msg);
              if (!canRetry) {
                throw err;
              }
              const waitMs = Math.max(0, delays[attempt]);
              await pause(waitMs, undefined, { signal: combinedSignal });
            }
          }
        };
        const checkProactiveMemoBeforeStep = (): ProactiveSendResult | null => {
          const ownerFailure = checkOwnerBinding(sentSteps);
          if (ownerFailure) {
            return ownerFailure;
          }
          if (!effectiveMemoRef) {
            return null;
          }
          const check = this.checkProactiveMemoEligibility(
            effectiveMemoRef,
            session,
            rowCreatedAt,
          );
          if (check.eligible) {
            return null;
          }
          const reason = check.reasonCode || 'memo_ineligible';
          if (sentSteps > 0) {
            const detail = `Memo became ineligible after ${sentSteps} segment(s) sent (${reason}); marked uncertain`;
            this.updateProactiveStatus(deliveryId, 'uncertain', detail);
            return warnOutcome('uncertain', detail, deliveryId);
          }
          if (check.transient) {
            const detail = `${PRE_SEND_PREPARE_FAILED_PREFIX}${reason}`;
            this.updateProactiveStatus(deliveryId, 'failed', detail);
            return warnOutcome('failed', detail, deliveryId);
          }
          const detail = reason;
          this.updateProactiveStatus(deliveryId, 'skipped', detail);
          return warnOutcome('skipped', detail, deliveryId);
        };
        const runProactiveCommit = async (
          commit: any,
          kindLabel: 'segment' | 'image' | 'sticker',
          missingConfirmDetail: string,
        ): Promise<ProactiveSendResult | null> => {
          let clickRecorded = false;
          let preClickMemoFailure: ProactiveSendResult | null = null;
          const recordClickPoint = (): void => {
            if (clickRecorded) return;
            const memoGate = checkProactiveMemoBeforeStep();
            if (memoGate) {
              preClickMemoFailure = memoGate;
              throw new Error(memoGate.detail || 'memo_ineligible');
            }
            clickRecorded = true;
            const clickedAt = this.now();
            this.store.db
              .prepare(
                `UPDATE proactive_deliveries
                 SET status = 'sending',
                     detail = ?,
                     clicked_at = ?,
                     updated_at = ?
                 WHERE id = ?`,
              )
              .run(`Commit in progress (${sentSteps + 1}/${totalSteps})`, clickedAt, clickedAt, deliveryId);
          };
          if (!commit.supportsBeforeClickCallback) {
            try {
              recordClickPoint();
            } catch (err) {
              if (!clickRecorded && typeof commit.discard === 'function') {
                try {
                  await commit.discard(AbortSignal.timeout(5000));
                } catch {}
              }
              if (preClickMemoFailure) {
                return preClickMemoFailure;
              }
              throw err;
            }
          }
          try {
            const receipt = await commit(combinedSignal, { onBeforeClick: recordClickPoint });
            if (!receipt?.confirmed) {
              const rawDetail = receipt?.detail || missingConfirmDetail;
              if (!clickRecorded) {
                if (typeof commit.discard === 'function') {
                  try {
                    await commit.discard(AbortSignal.timeout(5000));
                  } catch {}
                }
                if (sentSteps > 0) {
                  const detail = `Pre-click ${kindLabel} aborted after ${sentSteps} segment(s) sent (${rawDetail}); marked uncertain`;
                  this.updateProactiveStatus(deliveryId, 'uncertain', detail);
                  return warnOutcome('uncertain', detail, deliveryId);
                }
                const detail = `Pre-send ${kindLabel} aborted before click: ${rawDetail}`;
                this.updateProactiveStatus(deliveryId, 'failed', detail);
                return warnOutcome('failed', detail, deliveryId);
              }
              this.updateProactiveStatus(deliveryId, 'uncertain', rawDetail);
              return warnOutcome('uncertain', rawDetail, deliveryId);
            }
            return null;
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (!clickRecorded) {
              if (typeof commit.discard === 'function') {
                try {
                  await commit.discard(AbortSignal.timeout(5000));
                } catch {}
              }
              if (preClickMemoFailure) {
                return preClickMemoFailure;
              }
              if (sentSteps > 0) {
                const detail = `Pre-click ${kindLabel} failed after ${sentSteps} segment(s) sent (${msg}); marked uncertain`;
                this.updateProactiveStatus(deliveryId, 'uncertain', detail);
                return warnOutcome('uncertain', detail, deliveryId);
              }
              const detail = `Pre-send ${kindLabel} aborted before click: ${msg}`;
              this.updateProactiveStatus(deliveryId, 'failed', detail);
              return warnOutcome('failed', detail, deliveryId);
            }
            const midPrefix =
              kindLabel === 'segment' ? 'Mid-send failure' : `Mid-send ${kindLabel} failure`;
            const detail = `${midPrefix} (${msg}); marked uncertain and never automatically replayed`;
            this.updateProactiveStatus(deliveryId, 'uncertain', detail);
            return warnOutcome('uncertain', detail, deliveryId);
          }
        };
        for (let i = 0; i < normalized.parts.length; i++) {
          const preSegmentMemoFailure = checkProactiveMemoBeforeStep();
          if (preSegmentMemoFailure) {
            return preSegmentMemoFailure;
          }
          const partText = normalized.parts[i];
          const segmentMentions =
            i === 0 && resolvedProactiveMentions.length > 0
              ? resolvedProactiveMentions
              : undefined;
          let commit: any;
          try {
            commit = await prepareWithRetry(() =>
              this.cua.prepare(
                {
                  event: {
                    kind: 'text',
                    session,
                    text: '',
                    ts: Math.floor(this.now() / 1000),
                    local_type: 1,
                  },
                  rule,
                  decision: { action: 'reply', text: partText },
                  ...(segmentMentions
                    ? { mention: segmentMentions[0], mentions: segmentMentions }
                    : {}),
                },
                combinedSignal,
              ),
            );
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (sentSteps > 0) {
              const detail = `Pre-send prepare failed after ${sentSteps} segment(s) sent (${msg}); marked uncertain`;
              this.updateProactiveStatus(deliveryId, 'uncertain', detail);
              return warnOutcome('uncertain', detail, deliveryId);
            }
            const detail = `Pre-send prepare failed: ${msg}`;
            this.updateProactiveStatus(deliveryId, 'failed', detail);
            return warnOutcome('failed', detail, deliveryId);
          }
          const segmentFailure = await runProactiveCommit(
            commit,
            'segment',
            'Send confirmation missing; marked uncertain and never automatically replayed',
          );
          if (segmentFailure) {
            return segmentFailure;
          }
          sentSteps += 1;
          if (sentSteps < totalSteps) {
            try {
              await pause(350, undefined, { signal: combinedSignal });
            } catch (err) {
              const detail = `Interrupted between segments (${err instanceof Error ? err.message : String(err)}); marked uncertain`;
              this.updateProactiveStatus(deliveryId, 'uncertain', detail);
              return warnOutcome('uncertain', detail, deliveryId);
            }
          }
        }
        if (imageData) {
          const preImageFailure = checkProactiveMemoBeforeStep();
          if (preImageFailure) {
            return preImageFailure;
          }
          let imageCommit: any;
          try {
            imageCommit = await prepareWithRetry(() =>
              this.prepareOutgoingImage(
                this as any,
                {
                  rule,
                  event: {
                    session,
                  },
                  decision: {
                    image: basename(imagePath),
                  },
                },
                imageData,
                combinedSignal,
              ),
            );
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (sentSteps > 0) {
              const detail = `Pre-send image prepare failed after ${sentSteps} segment(s) sent (${msg}); marked uncertain`;
              this.updateProactiveStatus(deliveryId, 'uncertain', detail);
              return warnOutcome('uncertain', detail, deliveryId);
            }
            const detail = `Pre-send image prepare failed: ${msg}`;
            this.updateProactiveStatus(deliveryId, 'failed', detail);
            return warnOutcome('failed', detail, deliveryId);
          }
          const imageFailure = await runProactiveCommit(
            imageCommit,
            'image',
            'Image send confirmation missing; marked uncertain and never automatically replayed',
          );
          if (imageFailure) {
            return imageFailure;
          }
          sentSteps += 1;
          if (sentSteps < totalSteps) {
            try {
              await pause(350, undefined, { signal: combinedSignal });
            } catch (err) {
              const detail = `Interrupted before sticker (${err instanceof Error ? err.message : String(err)}); marked uncertain`;
              this.updateProactiveStatus(deliveryId, 'uncertain', detail);
              return warnOutcome('uncertain', detail, deliveryId);
            }
          }
        }
        if (stickerItem) {
          const preStickerFailure = checkProactiveMemoBeforeStep();
          if (preStickerFailure) {
            return preStickerFailure;
          }
          let stickerCommit: any;
          try {
            stickerCommit = await prepareWithRetry(() =>
              this.outgoingStickerSender!.prepare(
                {
                  rule,
                  gifPath: stickerItem!.filePath,
                  session,
                  label: stickerItem!.caption || stickerItem!.id,
                },
                combinedSignal,
              ),
            );
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (sentSteps > 0) {
              const detail = `Pre-send sticker prepare failed after ${sentSteps} segment(s) sent (${msg}); marked uncertain`;
              this.updateProactiveStatus(deliveryId, 'uncertain', detail);
              return warnOutcome('uncertain', detail, deliveryId);
            }
            const detail = `Pre-send sticker prepare failed: ${msg}`;
            this.updateProactiveStatus(deliveryId, 'failed', detail);
            return warnOutcome('failed', detail, deliveryId);
          }
          const stickerFailure = await runProactiveCommit(
            stickerCommit,
            'sticker',
            'Sticker send confirmation missing; marked uncertain and never automatically replayed',
          );
          if (stickerFailure) {
            return stickerFailure;
          }
          this.stickerLibrary?.recordUse(stickerItem.id);
          sentSteps += 1;
        }
        const deliveredParts = [
          ...(normalized.parts.length > 0 ? [`${normalized.parts.length} segment(s)`] : []),
          ...(imageData ? ['1 image'] : []),
          ...(stickerItem ? ['1 sticker'] : []),
        ];
        const detail = `Delivered ${deliveredParts.join(' and ')} to ${session}`;
        const chatPolicy = resolveEffectiveChatPolicy(policy, syntheticEvent);
        this.runInImmediateTransaction(() => {
          const sentNowMs = this.now();
          this.store.db.prepare(
            "UPDATE proactive_deliveries SET status='sent', detail=?, updated_at=?, own_id=?, persona_id=? WHERE id=?",
          ).run(detail, sentNowMs, currentOwnId, chatPolicy.personaId || '', deliveryId);
          if (effectiveMemoRef) {
            const occurredAt = new Date(sentNowMs).toISOString();
            this.insertMemoOutcomeRow(
              {
                memoId: effectiveMemoRef.memoId,
                planId: effectiveMemoRef.planId ?? null,
                occurrenceSeq: effectiveMemoRef.occurrenceSeq ?? null,
                planRevision: effectiveMemoRef.planRevision ?? null,
                chatId: session,
                roomKey: `wechat:${session}`,
                jobId: null,
                idempotencyKey,
                deliveryKey: idempotencyKey,
                outcome: 'sent',
                reasonCode: input.recordRecoveredMemoOutcome
                  ? 'recovered_owner_proactive'
                  : 'owner_proactive_sent',
                detail,
                retryable: false,
                sentText: normalized.parts.join('\n') || null,
                at: occurredAt,
                occurredAt,
              },
              null,
            );
            enqueuedMemoOutcome = true;
          }
        });
        if (session.endsWith('@chatroom') && resolvedProactiveMentions.length > 0) {
          this.batches.sent(
            {
              id: 0,
              kind: 'text',
              session,
              senderId: currentOwnId,
              ts: Math.floor(this.now() / 1000),
              local_type: 1,
            },
            {
              mentions: resolvedProactiveMentions,
              text: normalized.parts,
              source: 'proactive',
            },
          );
        }
        return {
          status: 'sent',
          deliveryId,
          detail,
          ...(effectiveReceiptOrigin ? { receiptOrigin: effectiveReceiptOrigin } : {}),
        };
        };
        try {
          return await this.withGuiLock(
            {
              event: { kind: 'text', session },
              signal,
              waitTimeoutMs: this.proactiveGuiWaitTimeoutMs,
            },
            executeWithGuiLock,
          );
        } catch (err) {
          if (err instanceof GuiLockWaitError) {
            if (err.code === 'aborted') {
              const detail = 'Aborted while waiting for GUI slot';
              this.updateProactiveStatus(deliveryId, 'failed', detail);
              return warnOutcome('failed', detail, deliveryId);
            }
            const detail = 'Automation GUI busy; skipped proactive send';
            this.updateProactiveStatus(deliveryId, 'skipped', detail);
            return warnOutcome('skipped', detail, deliveryId);
          }
          throw err;
        }
      } finally {
        this.activeProactiveId = null;
      }
    }).finally(() => {
      if (this.inFlightProactive.get(idempotencyKey)?.promise === taskPromise) {
        this.inFlightProactive.delete(idempotencyKey);
      }
      if (enqueuedMemoOutcome) {
        this.scheduleMemoOutcomeOutboxFlush();
      }
    });
    this.inFlightProactive.set(idempotencyKey, { session, promise: taskPromise });
    return taskPromise;
  }

  async recoverOwnerProactiveDeliveries(): Promise<number> {
    if (
      this.stopped ||
      this.isBusy() ||
      this.activeProactiveId ||
      this.proactiveQueueDepth > 0 ||
      this.hasActiveStickerPanelLease()
    ) {
      return 0;
    }
    const { policy, ownerRevision: liveOwnerRevision } = this.settings();
    if (!policy.enabled || policy.mode !== 'send' || !this.listener.status().healthy) {
      return 0;
    }
    const ownerId = resolveOwnerId(policy);
    if (!ownerId) {
      return 0;
    }
    const nowMs = this.now();
    if (this.nextOwnerRecoveryAt > nowMs) {
      return 0;
    }
    const rows = this.store.db
      .prepare(
        `SELECT id, idempotency_key, session, parts_json, mode, status, detail, reason, clicked_at, created_at, updated_at, memo_ref_json, require_owner_id, owner_revision
         FROM proactive_deliveries
         WHERE session = ?
           AND mode = 'send'
           AND status = 'failed'
           AND clicked_at IS NULL
           AND created_at >= ?
           AND updated_at <= ?
         ORDER BY created_at ASC
         LIMIT 10`,
      )
      .all(
        ownerId,
        nowMs - PROACTIVE_OWNER_RECOVERY_MAX_AGE_MS,
        nowMs - PROACTIVE_OWNER_RECOVERY_COOLDOWN_MS,
      ) as unknown as ProactiveDeliveryRow[];
    let recovered = 0;
    let enqueuedOutbox = false;
    for (const row of rows) {
      if (this.stopped || this.controller.signal.aborted) {
        break;
      }
      if (!OWNER_RECOVERY_REASONS.has(row.reason)) {
        continue;
      }
      if (!row.detail.startsWith(PRE_SEND_PREPARE_FAILED_PREFIX)) {
        continue;
      }
      const cause = row.detail.slice(PRE_SEND_PREPARE_FAILED_PREFIX.length).trim();
      if (!isRetryableProactivePrepareError(cause)) {
        continue;
      }
      const payload = parseStoredProactivePayload(row.parts_json);
      if (!payload) {
        continue;
      }
      if (
        (typeof row.require_owner_id === 'string' &&
          row.require_owner_id.trim() &&
          row.require_owner_id.trim() !== ownerId) ||
        (typeof row.owner_revision === 'number' &&
          Number.isFinite(row.owner_revision) &&
          Math.trunc(row.owner_revision) !== liveOwnerRevision)
      ) {
        this.updateProactiveStatus(row.id, 'failed', 'owner_changed');
        continue;
      }
      const hasRawMemoRef =
        typeof row.memo_ref_json === 'string' && row.memo_ref_json.trim().length > 0;
      const storedMemoRef = parseStoredMemoRef(row.memo_ref_json);
      const legacyMemoRef = !hasRawMemoRef ? extractProactiveMemoRef(row.idempotency_key) : null;
      let resolvedMemoRef: WechatSendMemoRef | null = null;
      if (hasRawMemoRef) {
        if (!storedMemoRef) {
          this.updateProactiveStatus(row.id, 'failed', 'memo_expired_or_ineligible');
          continue;
        }
        resolvedMemoRef = storedMemoRef;
      } else if (legacyMemoRef?.isMemo) {
        if (!legacyMemoRef.memoId) {
          this.updateProactiveStatus(row.id, 'failed', 'memo_expired_or_ineligible');
          continue;
        }
        resolvedMemoRef = {
          memoId: legacyMemoRef.memoId,
          ...(legacyMemoRef.planId ? { planId: legacyMemoRef.planId } : {}),
        };
      } else if (!isVerifiedOrdinaryOwnerReply(row)) {
        this.updateProactiveStatus(row.id, 'failed', 'unverified_legacy_recovery_key');
        continue;
      }
      if (resolvedMemoRef) {
        const eligibility = this.checkProactiveMemoEligibility(
          resolvedMemoRef,
          row.session,
          row.created_at,
        );
        if (!eligibility.eligible) {
          if (eligibility.transient) {
            this.nextOwnerRecoveryAt = this.now() + PROACTIVE_OWNER_RECOVERY_COOLDOWN_MS;
            continue;
          }
          const failureDetail =
            eligibility.reasonCode === 'owner_changed'
              ? 'owner_changed'
              : 'memo_expired_or_ineligible';
          this.updateProactiveStatus(row.id, 'failed', failureDetail);
          continue;
        }
      }
      const result = await this.sendProactive({
        session: row.session,
        text: payload.text,
        imagePath: payload.imagePath,
        stickerId: payload.stickerId,
        idempotencyKey: row.idempotency_key,
        mode: 'send',
        reason: row.reason,
        skipPrepareRetry: true,
        requireOwnerId: ownerId,
        ownerRevision: resolvedMemoRef?.ownerRevision ?? liveOwnerRevision,
        ...(resolvedMemoRef ? { memoRef: resolvedMemoRef, recordRecoveredMemoOutcome: true } : {}),
      });
      if (result.status === 'sent') {
        recovered += 1;
        this.nextOwnerRecoveryAt = 0;
        if (resolvedMemoRef) {
          enqueuedOutbox = true;
        }
        continue;
      }
      if (result.status === 'skipped' && result.detail === 'owner_changed') {
        this.updateProactiveStatus(row.id, 'failed', 'owner_changed');
        continue;
      }
      if (result.status === 'skipped' && resolvedMemoRef) {
        this.updateProactiveStatus(row.id, 'failed', 'memo_expired_or_ineligible');
        continue;
      }
      this.nextOwnerRecoveryAt = this.now() + PROACTIVE_OWNER_RECOVERY_COOLDOWN_MS;
      break;
    }
    if (enqueuedOutbox && !this.stopped) {
      await this.flushMemoOutcomeOutbox();
    }
    return recovered;
  }

  async run(): Promise<void> {
    while (!this.stopped) {
      try {
        await this.collect();
        await this.process();
        this.expireStaleMemoDrafts();
        await this.recoverOwnerProactiveDeliveries();
        void this.flushMemoOutcomeOutbox();
      } catch {
        this.lastError = '自动处理暂不可用，请检查配置和 wxarc 数据来源';
      }
      if (!this.stopped) {
        await new Promise<void>((resolve) => {
          const done = (): void => {
            clearTimeout(timer);
            this.controller.signal.removeEventListener('abort', done);
            resolve();
          };
          const timer = setTimeout(done, 2000);
          this.controller.signal.addEventListener('abort', done, { once: true });
        });
      }
    }
  }

  stop(): void {
    this.agentBridge?.cancelAll('监听插件停止，任务不会自动重放');
    this.stickerAutoTagger?.stop();
    this.stopped = true;
    if (this.outboxFlushTimer) {
      clearTimeout(this.outboxFlushTimer);
      this.outboxFlushTimer = null;
    }
    this.controller.abort();
    this.jobActive?.abort();
    this.guiActive?.abort();
  }

  async close(): Promise<void> {
    this.stop();
    await this.manual?.catch(() => {});
    await Promise.allSettled([
      ...this.pendingAdminTasks,
      ...this.pendingHarvestTasks,
      ...(this.stickerAutoTagger ? [this.stickerAutoTagger.flush()] : []),
      ...(this.outboxFlushInFlight ? [this.outboxFlushInFlight] : []),
    ]);
    await this.proactiveQueue.catch(() => {});
    if (this.lease) {
      this.lease.close();
      this.lease = null;
    }
  }
}

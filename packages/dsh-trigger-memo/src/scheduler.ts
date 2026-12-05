import { randomUUID } from 'node:crypto';
import type {
  HubService,
  MemoKind,
  MemoIntent,
  MemoRecord,
  MemoStatus,
  NormalizedEvent,
  WatchSource,
  WechatMemoNudgeInput,
} from '@local/dsh-hub/contracts';
import {
  MemoStore,
  type CreateMemoInput,
  type CreateMemoResult,
  type ProactiveBudgetMode,
} from './store.js';
import {
  WebScout,
  type ScoutOutcome,
  type WebSearchClient,
} from './web-scout.js';

export interface MemoEngineConfig {
  tickIntervalMs: number;
  maxActivePerRoom: number;
  proactiveBudgetMode: ProactiveBudgetMode;
  proactiveBudgetHours: number;
  proactiveBudgetMaxPerRoom: number;
  defaultNotifyWechatChatId: string;
  newsDefaultIntervalHours: number;
  newsMaxDays: number;
  longWatchDefaultIntervalHours: number;
  atmosphereWindowMinutes: number;
  activeChatQuietSeconds: number;
}

export interface RawMemoEngineConfig {
  tickIntervalMs?: number;
  maxActivePerRoom?: number;
  proactiveBudgetMode?: ProactiveBudgetMode;
  proactiveBudgetHours?: number;
  proactiveBudgetMaxPerRoom?: number;
  defaultNotifyWechatChatId?: string;
  newsDefaultIntervalHours?: number;
  newsMaxDays?: number;
  longWatchDefaultIntervalHours?: number;
  atmosphereWindowMinutes?: number;
  activeChatQuietSeconds?: number;
}

export interface MemoCheckResult {
  memoId: string;
  kind: MemoKind;
  action: 'fired' | 'completed' | 'torn' | 'expired' | 'deferred' | 'skipped';
  status: MemoStatus;
  reason: string;
  eventIngested?: boolean;
  wechatPingSent?: boolean;
  scoutOutcome?: ScoutOutcome;
}

export interface MemoLogger {
  info?: (...args: unknown[]) => void;
  warn?: (...args: unknown[]) => void;
  error?: (...args: unknown[]) => void;
  debug?: (...args: unknown[]) => void;
}

export interface MemoEngineOptions {
  hub?: HubService;
  watcher?: HubService;
  store?: MemoStore;
  web?: WebSearchClient;
  scout?: WebScout;
  config?: RawMemoEngineConfig;
  logger?: MemoLogger;
  now?: () => Date;
  rng?: () => number;
}

export function normalizeMemoConfig(raw: RawMemoEngineConfig = {}): MemoEngineConfig {
  return {
    tickIntervalMs: Math.max(5_000, Number(raw.tickIntervalMs) || 60_000),
    maxActivePerRoom: Math.max(1, Number(raw.maxActivePerRoom) || 5),
    proactiveBudgetMode: raw.proactiveBudgetMode === 'rolling' ? 'rolling' : 'calendar_day',
    proactiveBudgetHours: Math.max(1, Number(raw.proactiveBudgetHours) || 18),
    proactiveBudgetMaxPerRoom: Math.max(1, Number(raw.proactiveBudgetMaxPerRoom) || 1),
    defaultNotifyWechatChatId: typeof raw.defaultNotifyWechatChatId === 'string'
      ? raw.defaultNotifyWechatChatId.trim()
      : '',
    newsDefaultIntervalHours: clampNumber(Number(raw.newsDefaultIntervalHours) || 8, 6, 12),
    newsMaxDays: Math.max(1, Math.min(7, Number(raw.newsMaxDays) || 3)),
    longWatchDefaultIntervalHours: clampNumber(
      Number(raw.longWatchDefaultIntervalHours) || 96,
      72,
      168,
    ),
    atmosphereWindowMinutes: Math.max(15, Number(raw.atmosphereWindowMinutes) || 180),
    activeChatQuietSeconds: Math.max(30, Number(raw.activeChatQuietSeconds) || 300),
  };
}

function clampNumber(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

function addHoursIso(base: Date, hours: number): string {
  return new Date(base.getTime() + hours * 3_600_000).toISOString();
}

export function pickRandomFireAt(
  windowStart: string | Date,
  windowEnd: string | Date,
  rng: () => number = Math.random,
): string {
  const startMs = typeof windowStart === 'string' ? Date.parse(windowStart) : windowStart.getTime();
  const endMs = typeof windowEnd === 'string' ? Date.parse(windowEnd) : windowEnd.getTime();
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) {
    throw new TypeError('Invalid windowStart or windowEnd timestamp');
  }
  if (endMs <= startMs) {
    throw new RangeError('windowEnd must be strictly after windowStart');
  }

  const startMinute = Math.ceil(startMs / 60_000);
  const endMinute = Math.floor(endMs / 60_000);
  const oddMinutes: number[] = [];

  for (let m = startMinute; m <= endMinute; m += 1) {
    const minuteOfHour = ((m % 60) + 60) % 60;
    if (minuteOfHour % 2 === 1) {
      oddMinutes.push(m);
    }
  }

  const r = clampNumber(rng(), 0, 0.9999999);

  if (oddMinutes.length > 0) {
    const chosenMinute = oddMinutes[Math.floor(r * oddMinutes.length)];
    const secOffset = Math.floor(clampNumber(rng(), 0, 0.9999999) * 50) + 5;
    const candidateMs = Math.min(endMs, Math.max(startMs, chosenMinute * 60_000 + secOffset * 1000));
    const checkDate = new Date(candidateMs);
    if (checkDate.getUTCMinutes() % 2 === 1) {
      return checkDate.toISOString();
    }
    return new Date(chosenMinute * 60_000).toISOString();
  }

  const midMs = Math.floor(startMs + r * (endMs - startMs));
  const fallback = new Date(midMs);
  if (fallback.getUTCMinutes() === 0 && midMs + 60_000 <= endMs) {
    return new Date(midMs + 60_000).toISOString();
  }
  return fallback.toISOString();
}

function memoIntent(memo: MemoRecord): MemoIntent {
  const intent = memo.metadata?.intent;
  if (intent === 'ambient' || intent === 'explicit') return intent;
  return memo.kind === 'news_followup' ? 'ambient' : 'explicit';
}

function quietHoursEnd(at: Date, jitter: number): Date | null {
  const shanghaiOffset = 8 * 3_600_000;
  const local = new Date(at.getTime() + shanghaiOffset);
  const minutes = local.getUTCHours() * 60 + local.getUTCMinutes();
  if (minutes >= 510 && minutes < 1380) return null;
  if (minutes >= 1380) local.setUTCDate(local.getUTCDate() + 1);
  local.setUTCHours(8, 30 + jitter, 0, 0);
  return new Date(local.getTime() - shanghaiOffset);
}

function isBareWechatRoomKey(roomKey: string): boolean {
  const trimmed = roomKey.trim();
  if (!trimmed || trimmed.includes(':') || /\s/.test(trimmed)) return false;
  return trimmed.endsWith('@chatroom') || trimmed.startsWith('wxid_');
}

function isWechatRoomKey(roomKey: string): boolean {
  const trimmed = roomKey.trim();
  return (
    trimmed.startsWith('wechat:') ||
    trimmed.startsWith('wxarc:') ||
    isBareWechatRoomKey(trimmed)
  );
}

function resolveWechatChatId(memo: MemoRecord): string | null {
  if (memo.targetChatId?.trim()) return memo.targetChatId.trim();
  const trimmed = memo.roomKey.trim();
  if (trimmed.startsWith('wechat:')) {
    return trimmed.slice('wechat:'.length).trim() || null;
  }
  if (trimmed.startsWith('wxarc:')) {
    return trimmed.slice('wxarc:'.length).trim() || null;
  }
  if (isBareWechatRoomKey(trimmed)) {
    return trimmed;
  }
  return null;
}

export class MemoEngine {
  readonly config: MemoEngineConfig;
  readonly store: MemoStore;
  readonly hub: HubService;
  private readonly watcher: HubService;
  private readonly scout: WebScout | null;
  private readonly logger: MemoLogger;
  private readonly now: () => Date;
  private readonly rng: () => number;
  private timer: ReturnType<typeof setInterval> | null;
  private inFlight: boolean;
  private readonly roomChecks = new Map<string, Promise<void>>();
  private consecutiveErrors: number;
  private lastError: string | undefined;
  private nextTickAt: string | undefined;

  constructor(options: MemoEngineOptions) {
    const hub = options.hub ?? options.watcher;
    if (!hub) {
      throw new TypeError('MemoEngine requires a hub or watcher service');
    }
    this.config = normalizeMemoConfig(options.config);
    this.hub = hub;
    this.watcher = hub;
    this.store =
      options.store ??
      new MemoStore(hub.db, {
        maxActivePerRoom: this.config.maxActivePerRoom,
        proactiveBudgetMode: this.config.proactiveBudgetMode,
        proactiveBudgetHours: this.config.proactiveBudgetHours,
        proactiveBudgetMaxPerRoom: this.config.proactiveBudgetMaxPerRoom,
      });
    this.now = options.now ?? (() => new Date());
    this.rng = options.rng ?? Math.random;
    this.logger = options.logger ?? console;
    this.scout =
      options.scout ??
      (options.web
        ? new WebScout({
            web: options.web,
            store: this.store,
            maxResults: 8,
            now: this.now,
          })
        : null);
    this.timer = null;
    this.inFlight = false;
    this.consecutiveErrors = 0;
    this.lastError = undefined;
    this.nextTickAt = undefined;
  }

  createMemo(input: CreateMemoInput): MemoRecord {
    return this.createMemoWithIdempotency(input).memo;
  }

  createMemoWithIdempotency(input: CreateMemoInput): CreateMemoResult {
    const current = this.now();
    const prepared: CreateMemoInput = { ...input };

    if (input.kind === 'time_nudge') {
      const explicitDirect = input.intent !== 'ambient' && (Boolean(input.targetChatId) || isWechatRoomKey(input.roomKey));
      if (!prepared.randomFireAt) {
        if (!prepared.windowStart) {
          throw new TypeError('time_nudge memo requires windowStart and windowEnd');
        }
        const startMs = Date.parse(prepared.windowStart);
        let endMs = prepared.windowEnd ? Date.parse(prepared.windowEnd) : NaN;
        if (explicitDirect && Number.isFinite(startMs) && (!Number.isFinite(endMs) || endMs <= startMs)) {
          endMs = startMs + 30 * 60_000;
          prepared.windowEnd = new Date(endMs).toISOString();
        }
        if (!prepared.windowEnd) {
          throw new TypeError('time_nudge memo requires windowStart and windowEnd');
        }
        if (explicitDirect && Number.isFinite(startMs) && Number.isFinite(endMs) && endMs - startMs <= 10 * 60_000) {
          prepared.randomFireAt = new Date(startMs).toISOString();
          if (!prepared.expiresAt) {
            prepared.expiresAt = new Date(endMs + 15 * 60_000).toISOString();
          }
        } else {
          prepared.randomFireAt = pickRandomFireAt(
            prepared.windowStart,
            prepared.windowEnd,
            this.rng,
          );
        }
      }
      if (!prepared.expiresAt && prepared.windowEnd) {
        prepared.expiresAt = prepared.windowEnd;
      }
      prepared.nextCheckAt = prepared.randomFireAt;
    } else if (input.kind === 'news_followup') {
      const interval = clampNumber(
        Number(input.intervalHours) || this.config.newsDefaultIntervalHours,
        6,
        12,
      );
      prepared.intervalHours = interval;
      const maxExpiryIso = addHoursIso(current, this.config.newsMaxDays * 24);
      if (!prepared.expiresAt || Date.parse(prepared.expiresAt) > Date.parse(maxExpiryIso)) {
        prepared.expiresAt = maxExpiryIso;
      }
      if (!prepared.nextCheckAt) {
        prepared.nextCheckAt = addHoursIso(current, interval);
      }
    } else if (input.kind === 'long_watch') {
      const interval = clampNumber(
        Number(input.intervalHours) || this.config.longWatchDefaultIntervalHours,
        72,
        168,
      );
      prepared.intervalHours = interval;
      if (!prepared.nextCheckAt) {
        prepared.nextCheckAt = addHoursIso(current, interval);
      }
    }

    return this.store.createMemoWithIdempotency(prepared, {
      maxActivePerRoom: this.config.maxActivePerRoom,
      now: current,
    });
  }

  private readonly runTick = (): void => {
    void this.tick().catch((err) => {
      this.logger.warn?.('MemoEngine tick failed:', err);
    });
  };

  start(signal?: AbortSignal): void {
    if (this.timer) return;
    this.nextTickAt = new Date(this.now().getTime() + this.config.tickIntervalMs).toISOString();
    this.timer = setInterval(this.runTick, this.config.tickIntervalMs);
    this.timer.unref?.();
    if (signal) {
      signal.addEventListener(
        'abort',
        () => {
          this.stop();
        },
        { once: true },
      );
    }
  }

  stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
    this.nextTickAt = undefined;
  }

  async tick(signal?: AbortSignal): Promise<{ polled: number; events: number; results: MemoCheckResult[] }> {
    if (this.inFlight) {
      return { polled: 0, events: 0, results: [] };
    }
    this.inFlight = true;
    const results: MemoCheckResult[] = [];
    let events = 0;

    try {
      const current = this.now();
      const due = this.store.listDueMemos(current, 50);
      for (const memo of due) {
        if (signal?.aborted) break;
        const result = await this.evaluateMemo(memo, { force: false, signal });
        results.push(result);
        if (result.eventIngested) events += 1;
      }
      this.consecutiveErrors = 0;
      this.lastError = undefined;
      this.nextTickAt = new Date(this.now().getTime() + this.config.tickIntervalMs).toISOString();
      return { polled: due.length, events, results };
    } catch (err) {
      this.consecutiveErrors += 1;
      this.lastError = err instanceof Error ? err.message : String(err);
      throw err;
    } finally {
      this.inFlight = false;
    }
  }

  async checkNow(memoId: string, signal?: AbortSignal): Promise<MemoCheckResult> {
    const memo = this.store.getMemo(memoId);
    if (!memo) {
      throw new Error(`Memo not found: ${memoId}`);
    }
    if (memo.status !== 'active') {
      return {
        memoId: memo.id,
        kind: memo.kind,
        action: 'skipped',
        status: memo.status,
        reason: `memo_not_active:${memo.status}`,
      };
    }
    return this.evaluateMemo(memo, { force: true, signal });
  }

  private async inRoom<T>(roomKey: string, action: () => Promise<T>): Promise<T> {
    const pending = (this.roomChecks.get(roomKey) ?? Promise.resolve()).then(action);
    const settled = pending.then(() => undefined, () => undefined);
    this.roomChecks.set(roomKey, settled);
    try {
      return await pending;
    } finally {
      if (this.roomChecks.get(roomKey) === settled) this.roomChecks.delete(roomKey);
    }
  }

  private async evaluateMemo(
    memo: MemoRecord,
    opts: { force: boolean; signal?: AbortSignal },
  ): Promise<MemoCheckResult> {
    return this.inRoom(memo.roomKey, async () => {
      const latest = this.store.getMemo(memo.id);
      if (!latest || latest.status !== 'active') {
        return {
          memoId: memo.id, kind: memo.kind, action: 'skipped' as const,
          status: latest?.status ?? memo.status, reason: 'memo_not_active',
        };
      }
      if (!opts.force && latest.nextCheckAt && Date.parse(latest.nextCheckAt) > this.now().getTime()
          && (!latest.expiresAt || Date.parse(latest.expiresAt) > this.now().getTime())) {
        return {
          memoId: memo.id, kind: memo.kind, action: 'deferred' as const,
          status: latest.status, reason: 'before_next_check',
        };
      }
      return this.evaluateCurrentMemo(latest, opts);
    });
  }

  private async evaluateCurrentMemo(
    memo: MemoRecord,
    opts: { force: boolean; signal?: AbortSignal },
  ): Promise<MemoCheckResult> {
    const current = this.now();
    const nowMs = current.getTime();
    const nowIso = current.toISOString();

    const expiryIso =
      memo.expiresAt ?? (memo.kind === 'time_nudge' ? memo.windowEnd : null);
    if (expiryIso) {
      const expiryMs = Date.parse(expiryIso);
      const explicitDeadline = memo.kind === 'time_nudge' && memoIntent(memo) === 'explicit' && nowMs === expiryMs;
      if (Number.isFinite(expiryMs) && nowMs >= expiryMs && !explicitDeadline) {
        const reason =
          memo.kind === 'time_nudge'
            ? 'missed_time_window_no_backfill'
            : 'memo_expired';
        this.store.updateMemoStatus(memo.id, 'expired', {
          resultSummary: reason,
          lastCheckedAt: nowIso,
          nextCheckAt: null,
          now: current,
        });
        return {
          memoId: memo.id,
          kind: memo.kind,
          action: 'expired',
          status: 'expired',
          reason,
        };
      }
    }

    if (memo.kind === 'time_nudge') {
      return this.deliver(memo, current, opts.signal);
    }
    return this.evaluateWebMemo(memo, current, opts);
  }

  private defer(
    memo: MemoRecord,
    current: Date,
    reason: string,
    next: Date,
    metadata?: Record<string, unknown>,
  ): MemoCheckResult {
    const expires = memo.expiresAt ?? memo.windowEnd;
    const expiry = expires ? Date.parse(expires) : NaN;
    const clampToExpiry = Number.isFinite(expiry) && reason !== 'quiet_hours' && reason !== 'proactive_budget_exhausted';
    const retry = clampToExpiry ? Math.min(next.getTime(), expiry) : next.getTime();
    const retryIso = new Date(retry).toISOString();
    this.store.updateMemoSchedule(memo.id, {
      nextCheckAt: retryIso,
      lastCheckedAt: current.toISOString(),
      resultSummary: `deferred:${reason}`,
      ...(metadata ? { metadata } : {}),
      now: current,
    });
    return { memoId: memo.id, kind: memo.kind, action: 'deferred', status: 'active', reason };
  }

  private async deliver(
    memo: MemoRecord,
    current: Date,
    signal?: AbortSignal,
    outcome?: ScoutOutcome,
  ): Promise<MemoCheckResult> {
    const nowMs = current.getTime();
    const nowIso = current.toISOString();
    const chatId = resolveWechatChatId(memo);
    const intent = memoIntent(memo);
    const top = outcome?.topCandidate;
    const pendingMeta = top ? { pendingCandidate: top } : undefined;
    const defer = (reason: string, next: Date) => this.defer(memo, current, reason, next, pendingMeta);
    const transport = this.watcher.getWechatTransport();
    const retryAt = new Date(nowMs + 120_000);
    const jitter = 1 + Math.floor(clampNumber(this.rng(), 0, 0.999999) * 15);
    const budget = {
      mode: this.config.proactiveBudgetMode,
      windowHours: this.config.proactiveBudgetHours,
      maxPerRoom: this.config.proactiveBudgetMaxPerRoom,
      now: current,
    };
    const quietEnd = chatId ? quietHoursEnd(current, jitter) : null;
    let ownerSchedule = false;
    if (quietEnd && !chatId?.endsWith('@chatroom') && intent === 'explicit' && transport) {
      try {
        const status = await transport.status(signal);
        ownerSchedule = chatId === status.controllerId;
      } catch {
        return defer('wechat_transport_unavailable', retryAt);
      }
    }
    if (quietEnd && !ownerSchedule) {
      return defer('quiet_hours', quietEnd);
    }
    if (intent === 'ambient') {
      const recovery = this.store.getNextProactiveBudgetAt(memo.roomKey, budget);
      if (recovery) {
        const next = chatId ? quietHoursEnd(recovery, jitter) ?? recovery : recovery;
        return defer('proactive_budget_exhausted', next);
      }
    }

    let sessionId = memo.targetSessionId;
    if (chatId) {
      if (!transport?.triggerMemoNudge) {
        return defer('wechat_transport_unavailable', retryAt);
      }
      try {
        const atmosphere = await transport.getAtmosphere({
          chatId,
          sinceMinutes: this.config.atmosphereWindowMinutes,
          limit: 30,
          quietThresholdSeconds: this.config.activeChatQuietSeconds,
        }, signal);
        if (!atmosphere.healthy || atmosphere.paused) {
          return defer(atmosphere.paused ? 'chat_paused' : 'wechat_transport_unhealthy', retryAt);
        }
        const deadline = Date.parse(memo.windowEnd ?? memo.expiresAt ?? '');
        const lastTick = deadline - this.config.tickIntervalMs;
        const dueAtDeadline = intent === 'explicit' && memo.kind === 'time_nudge' && nowMs >= lastTick;
        const busy = !atmosphere.quiet || (atmosphere.secondsSinceLastMessage !== null
          && atmosphere.secondsSinceLastMessage < this.config.activeChatQuietSeconds);
        if (chatId.endsWith('@chatroom') && busy && !dueAtDeadline) {
          const next = Number.isFinite(lastTick) && lastTick > nowMs
            ? new Date(Math.min(lastTick, retryAt.getTime()))
            : retryAt;
          return defer('active_conversation', next);
        }
        const input: WechatMemoNudgeInput = {
          memoId: memo.id,
          kind: memo.kind,
          intent,
          chatId,
          targetSessionId: sessionId,
          title: memo.title,
          basis: memo.basis,
          windowStart: memo.windowStart,
          windowEnd: memo.windowEnd,
          ...(top ? { matchedTitle: top.title, matchedUrl: top.url, matchedSnippet: top.snippet } : {}),
          recentMessages: atmosphere.recentMessages.slice(-30).map((line) => ({
            sender: line.sender ?? line.senderId ?? '',
            text: line.text.slice(0, 500),
            ts: line.timestamp,
          })),
        };
        const result = await transport.triggerMemoNudge(input, signal);
        if (result.status === 'skipped' && result.detail === 'already_addressed') {
          this.store.updateMemoStatus(memo.id, 'completed', {
            resultSummary: result.detail,
            now: current,
            metadata: top ? { pendingCandidate: null } : undefined,
          });
          return { memoId: memo.id, kind: memo.kind, action: 'completed', status: 'completed', reason: result.detail };
        }
        if (result.status !== 'queued') return defer('wechat_delivery_failed', retryAt);
        sessionId = result.sessionId ?? sessionId;
      } catch {
        return defer('wechat_delivery_failed', retryAt);
      }
    }

    const event = this.buildMemoEvent(memo, {
      eventType: top ? `memo.${memo.kind}.matched` : 'memo.time_nudge.due',
      nowIso,
      summary: top ? `${memo.title}: ${top.title} (${top.url})` : memo.title || memo.basis,
      rawUrl: top?.url,
      extraPayload: {
        randomFireAt: memo.randomFireAt,
        windowStart: memo.windowStart,
        windowEnd: memo.windowEnd,
        wechatPingSent: Boolean(chatId),
        wechatSessionQueued: Boolean(chatId),
        ...(chatId ? { handledByWechatSession: true, ...(sessionId ? { handledSessionId: sessionId } : {}) } : {}),
        ...(top ? {
          query: outcome?.query,
          matchedTitle: top.title,
          matchedUrl: top.url,
          matchedSnippet: top.snippet,
          matchedDomain: top.domain,
          publishedAt: top.publishedAt,
          reasons: top.reasons,
          acceptCriteria: memo.acceptCriteria,
        } : {}),
      },
    });
    const ingested = await this.watcher.ingest(event).catch(() => null);
    if (!ingested?.accepted && !ingested?.deduped) {
      return defer('room_delivery_failed', retryAt);
    }
    const notify = memo.notifyWechatChatId || (memo.kind === 'long_watch' ? this.config.defaultNotifyWechatChatId : '');
    let secondarySent = false;
    if (!chatId && notify && top) {
      secondarySent = await this.inRoom(`wechat:${notify}`, () =>
        this.sendCrossChannelWechatPing(memo, notify, top.title, top.url, current, signal),
      ).catch(() => false);
    }
    const status = top ? 'completed' : 'fired';
    this.store.confirmDelivery(memo, {
      current,
      status,
      ambient: intent === 'ambient',
      channel: chatId ? 'wechat' : 'room',
      summary: event.summary,
      resultSummary: outcome?.summary ?? `${chatId ? 'fired_wechat_session' : 'fired'}:${nowIso}`,
      candidate: top ?? undefined,
      wechatPingSent: secondarySent,
    });
    return {
      memoId: memo.id,
      kind: memo.kind,
      action: status,
      status,
      reason: top ? 'matched_and_delivered' : chatId ? 'queued_to_wechat_session' : 'delivered_to_room',
      eventIngested: true,
      wechatPingSent: Boolean(chatId) || secondarySent,
      scoutOutcome: outcome,
    };
  }

  private async evaluateWebMemo(
    memo: MemoRecord,
    current: Date,
    opts: { force: boolean; signal?: AbortSignal },
  ): Promise<MemoCheckResult> {
    const nowIso = current.toISOString();
    if (!this.scout) {
      return {
        memoId: memo.id,
        kind: memo.kind,
        action: 'skipped',
        status: 'active',
        reason: 'web_search_unavailable',
      };
    }

    const intervalHours =
      memo.intervalHours ??
      (memo.kind === 'news_followup'
        ? this.config.newsDefaultIntervalHours
        : this.config.longWatchDefaultIntervalHours);
    const nextCheckAt = addHoursIso(current, intervalHours);

    const rawPending = memo.metadata?.pendingCandidate as Partial<ScoutOutcome['topCandidate'] & object> | null | undefined;
    const cachedCandidate = rawPending && typeof rawPending.url === 'string' && rawPending.url && typeof rawPending.title === 'string' && rawPending.title
      ? (rawPending as NonNullable<ScoutOutcome['topCandidate']>)
      : null;
    const outcome: ScoutOutcome | null = cachedCandidate
      ? {
          matched: true,
          query: '',
          accepted: [cachedCandidate],
          rejected: [],
          totalResults: 1,
          summary: cachedCandidate.title,
          topCandidate: cachedCandidate,
        }
      : await this.scout.scout(memo, opts.signal).catch(() => null);
    if (!outcome) {
      return this.defer(memo, current, 'web_search_failed', new Date(current.getTime() + 120_000));
    }
    if (!outcome.matched || !outcome.topCandidate) {
      this.store.updateMemoSchedule(memo.id, {
        lastCheckedAt: nowIso,
        nextCheckAt,
        resultSummary: outcome.summary,
        now: current,
      });
      return {
        memoId: memo.id,
        kind: memo.kind,
        action: 'deferred',
        status: 'active',
        reason: 'no_qualifying_update',
        scoutOutcome: outcome,
      };
    }

    return this.deliver(memo, current, opts.signal, outcome);
  }

  private async sendCrossChannelWechatPing(
    memo: MemoRecord,
    notifyChatId: string,
    matchedTitle: string,
    matchedUrl: string,
    current: Date,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (notifyChatId.endsWith('@chatroom') || quietHoursEnd(current, 1)) return false;
    const transport = this.watcher.getWechatTransport();
    const status = await transport?.status(signal);
    if (!status?.healthy || notifyChatId !== status.controllerId?.trim()) return false;
    const ambient = memoIntent(memo) === 'ambient';
    const roomKey = `wechat:${notifyChatId}`;
    if (ambient && !this.store.hasProactiveBudget(roomKey, {
      mode: this.config.proactiveBudgetMode,
      windowHours: this.config.proactiveBudgetHours,
      maxPerRoom: this.config.proactiveBudgetMaxPerRoom,
      now: current,
    })) return false;
    const label = memo.title || memo.roomKey;
    const text = `你挂着的「${label}」有官方动静了：${matchedTitle}\n链接：${matchedUrl}`;
    const idempotencyKey = `memo-ping:${memo.id}:${notifyChatId}`;

    const sink = await this.watcher.invokeSink('wxarc.send', {
      action: 'send',
      target: { chatId: notifyChatId },
      payload: { text, memoId: memo.id, roomKey: memo.roomKey, url: matchedUrl },
      idempotencyKey,
      sessionId: memo.targetSessionId ?? undefined,
    }, signal);
    let delivered = sink.status === 'executed';
    if (sink.status === 'failed' && sink.detail === 'sink_not_found:wxarc.send') {
      const sent = await this.watcher.getWechatTransport()?.send({
        chatId: notifyChatId,
        text,
        idempotencyKey,
        reason: `memo.${memo.kind}.notify`,
      }, signal);
      delivered = sent?.status === 'sent';
    }
    if (delivered) {
      await this.watcher.injectOwnerReceipt?.(notifyChatId, text, idempotencyKey).catch(() => false);
    }

    if (delivered && ambient) {
      this.store.recordProactiveSend({
        roomKey,
        channel: 'wechat',
        memoId: memo.id,
        summary: text,
        sentAt: current.toISOString(),
      });
    }
    return delivered;
  }

  private buildMemoEvent(
    memo: MemoRecord,
    params: {
      eventType: string;
      summary: string;
      nowIso: string;
      rawUrl?: string;
      extraPayload?: Record<string, unknown>;
    },
  ): NormalizedEvent {
    const dedupeSuffix = params.rawUrl ?? memo.id;
    return {
      id: `evt_memo_${randomUUID()}`,
      source: 'memo',
      type: params.eventType,
      dedupeKey: `memo:${memo.id}:${params.eventType}:${dedupeSuffix}`,
      threadKey: memo.roomKey,
      entityKey: memo.roomKey,
      actor: {
        id: 'system:memo',
        login: 'memo',
        displayName: '待惦记便签',
        isBot: false,
      },
      trustLevel: 'system',
      occurredAt: params.nowIso,
      summary: params.summary,
      payload: {
        memoId: memo.id,
        kind: memo.kind,
        roomKey: memo.roomKey,
        targetSessionId: memo.targetSessionId,
        targetChatId: memo.targetChatId,
        title: memo.title,
        basis: memo.basis,
        keywords: memo.keywords,
        knownFacts: memo.knownFacts,
        notifyWechatChatId: memo.notifyWechatChatId,
        ...(params.extraPayload ?? {}),
      },
      rawRef: params.rawUrl ? { url: params.rawUrl, externalId: memo.id } : { externalId: memo.id },
    };
  }

  asWatchSource(): WatchSource {
    return {
      id: 'memo',
      label: 'Proactive Memo Engine',
      pollNow: async (watchId?: string, signal?: AbortSignal) => {
        if (watchId) {
          const res = await this.checkNow(watchId, signal);
          return { polled: 1, events: res.eventIngested ? 1 : 0 };
        }
        const res = await this.tick(signal);
        return { polled: res.polled, events: res.events };
      },
      health: () => ({
        ok: this.consecutiveErrors === 0,
        consecutiveErrors: this.consecutiveErrors,
        lastError: this.lastError,
        nextPollAt: this.nextTickAt,
      }),
      dispose: () => {
        this.stop();
      },
    };
  }
}

export function createMemoEngine(options: MemoEngineOptions): MemoEngine {
  return new MemoEngine(options);
}

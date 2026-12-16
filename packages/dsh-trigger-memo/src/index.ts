import type { HubService, PersonaWardrobe } from '@local/dsh-hub/contracts';
import {
  DEFAULT_BACKOFF_MAX_MINUTES,
  DEFAULT_GRACE_MINUTES,
  DEFAULT_INTERVAL_ACTIVE_END,
  DEFAULT_INTERVAL_ACTIVE_START,
  DEFAULT_MAX_UNANSWERED,
  DEFAULT_TIMEZONE,
  MAX_INTERVAL_MINUTES,
  MIN_INTERVAL_MINUTES,
  addLocalDays,
  assertValidTimeZone,
  computeNextOccurrence,
  formatDatePartsKey,
  formatLocalDateKey,
  getActiveOverride,
  getLocalDateTimeParts,
  localDateIsoWeekday,
  localDateTimeToUtcMs,
  localMidnightUtcIsoForNextDay,
  nextLocalDateKey,
  nextLocalMidnightUtcIso,
  normalizeOptionalUtcIso,
  normalizePlanRule,
  normalizeTemporaryOverride,
  parseLocalHm,
  parseTimestampToUtcIso,
  planOccurrenceDeliveryKey,
  planOccurrenceIdempotencyKey,
  resolveEffectiveIntervalMinutes,
  type ComputeOccurrenceOptions,
  type ComputedOccurrence,
  type LocalDateParts,
  type LocalDateTimeParts,
  type NormalizedPlanRule,
} from './plans.js';
import {
  MemoStore,
  MemoRoomCapError,
  MemoIdempotencyConflictError,
  RESERVED_IDEMPOTENCY_PREFIXES,
  assertAllowedCreationIdempotencyKey,
  canonicalizeWechatRoomKey,
  createMemoStore,
  isOccurrenceDeliveryStarted,
  normalizeUrlKey,
  type CancelMemoOptions,
  type CreateMemoInput,
  type CreateMemoPlanInput,
  type CreateMemoResult,
  type DbHandle,
  type ListMemosFilter,
  type ListPlansFilter,
  type MemoSeenUrlRecord,
  type MemoStoreOptions,
  type PendingDispatchToken,
  type ProactiveBudgetMode,
  type ProactiveBudgetRecord,
  type RecordPlanDoneOptions,
  type RecordPlanDoneResult,
  type SettleOccurrenceOptions,
  type SettleOccurrenceResult,
  type SkipOccurrenceResult,
} from './store.js';
import {
  WebScout,
  buildSearchQuery,
  extractDomain,
  getKnownFactsCutoffMs,
  isOfficialDomainMatch,
  type NormalizedSearchItem,
  type ScoutCandidate,
  type ScoutOutcome,
  type ScoutRejectedItem,
  type ScoutVerdict,
  type WebScoutOptions,
  type WebSearchClient,
  type WebSearchResponse,
  type WebSearchResultItem,
} from './web-scout.js';
import {
  MemoEngine,
  createMemoEngine,
  normalizeMemoConfig,
  pickRandomFireAt,
  type CreatePlanResult,
  type MemoCheckResult,
  type MemoEngineConfig,
  type MemoEngineOptions,
  type MemoLogger,
  type PlanActionScopeOptions,
  type PlanScheduleUpdateInput,
  type RawMemoEngineConfig,
} from './scheduler.js';
import {
  registerMemoTools,
  MemoAuthorizationError,
  MemoTargetError,
  type MemoTargetBinding,
  type MemoTargetErrorCode,
  type MemoTargetResolution,
  type MemoTargetResolver,
  type MemoToolDefinition,
  type MemoToolsContext,
  type ToolExecutionContext,
  type ToolsRegistryLike,
} from './tools.js';
import {
  createMemoVaultProvider,
  resolveMemoVaultVisibility,
  type MemoVaultProviderOptions,
} from './vault-provider.js';

export const name = 'trigger-memo';

export const inject = ['hub'] as const;

export interface MemoPluginContext extends MemoToolsContext {
  hub?: HubService;
  watcher?: HubService;
  personaWardrobe?: PersonaWardrobe;
  web?: WebSearchClient;
  logger?: ((scope: string) => MemoLogger) | MemoLogger;
  on?: (event: string, listener: () => void) => void;
}

function resolveWebClient(ctx: MemoPluginContext): WebSearchClient | undefined {
  const candidate =
    typeof ctx.get === 'function'
      ? (ctx.get('web') as WebSearchClient | undefined)
      : ctx.web;
  if (candidate && typeof candidate.search === 'function') {
    return candidate;
  }
  return undefined;
}

export function apply(ctx: MemoPluginContext, rawConfig: RawMemoEngineConfig = {}) {
  const hub = ctx.hub ?? ctx.watcher;
  if (!hub) {
    throw new TypeError('trigger-memo requires ctx.hub (or ctx.watcher) service');
  }
  const config = normalizeMemoConfig(rawConfig);
  const controller = new AbortController();
  const logger =
    (typeof ctx.logger === 'function' ? ctx.logger('trigger-memo') : ctx.logger) ?? console;

  let injectedWeb: WebSearchClient | undefined;
  if (typeof ctx.inject === 'function') {
    ctx.inject(['web'], (webCtx) => {
      injectedWeb = resolveWebClient(webCtx as MemoPluginContext);
      webCtx.effect?.(() => () => {
        injectedWeb = undefined;
      });
    });
  }

  const store = createMemoStore(hub.db, {
    maxActivePerRoom: config.maxActivePerRoom,
    maxExplicitActivePerRoom: config.maxExplicitActivePerRoom,
    proactiveBudgetMode: config.proactiveBudgetMode,
    proactiveBudgetHours: config.proactiveBudgetHours,
    proactiveBudgetMaxPerRoom: config.proactiveBudgetMaxPerRoom,
  });

  const engine = createMemoEngine({
    hub,
    store,
    getWebClient: () => injectedWeb ?? resolveWebClient(ctx),
    config,
    logger,
  });

  let toolDisposers: Array<() => void> = [];
  if (typeof ctx.inject === 'function') {
    ctx.inject(['tools'], (toolCtx) => {
      try {
        const mounted = registerMemoTools(toolCtx, engine);
        toolCtx.effect?.(() => () => {
          for (const dispose of mounted) {
            try {
              dispose();
            } catch {
              void 0;
            }
          }
        });
      } catch {
        void 0;
      }
    });
  } else {
    try {
      toolDisposers = registerMemoTools(ctx, engine);
    } catch {
      toolDisposers = [];
    }
  }
  const watchSource = engine.asWatchSource();
  const vaultProvider = createMemoVaultProvider({
    store,
    hub,
    getWardrobe: () => {
      const fromHub = hub.getWardrobe?.() ?? hub.wardrobe ?? null;
      if (fromHub) return fromHub;
      if (typeof ctx.get === 'function') {
        const fromCtx = ctx.get('personaWardrobe') as PersonaWardrobe | undefined;
        if (fromCtx) return fromCtx;
      }
      return ctx.personaWardrobe ?? null;
    },
  });
  const disposers = [
    hub.registerSource(watchSource),
    hub.registerVaultProvider?.(vaultProvider),
    hub.registerConnector?.({
      id: 'memo',
      label: '待惦记便签',
      kind: 'trigger',
      panelId: 'dsh-hub-panel',
      panelLabel: 'Hub 总控台',
      health: () => {
        const status = watchSource.health?.();
        return {
          ok: status?.ok ?? true,
          detail: status?.lastError
            ? `error: ${status.lastError}`
            : status?.nextPollAt
              ? `nextPollAt: ${status.nextPollAt}`
              : 'ready',
        };
      },
    }),
    hub.registerMemoEngine?.(engine),
    ...toolDisposers,
  ].filter((dispose): dispose is () => void => typeof dispose === 'function');

  engine.start(controller.signal);

  let disposed = false;
  const cleanup = () => {
    if (disposed) return;
    disposed = true;
    controller.abort();
    engine.stop();
    for (const dispose of disposers) {
      try {
        dispose();
      } catch {
        void 0;
      }
    }
  };

  ctx.effect?.(() => cleanup);
  ctx.on?.('dispose', cleanup);

  return { config, store, engine, vaultProvider };
}

export {
  DEFAULT_BACKOFF_MAX_MINUTES,
  DEFAULT_GRACE_MINUTES,
  DEFAULT_INTERVAL_ACTIVE_END,
  DEFAULT_INTERVAL_ACTIVE_START,
  DEFAULT_MAX_UNANSWERED,
  DEFAULT_TIMEZONE,
  MAX_INTERVAL_MINUTES,
  MIN_INTERVAL_MINUTES,
  addLocalDays,
  assertValidTimeZone,
  canonicalizeWechatRoomKey,
  computeNextOccurrence,
  formatDatePartsKey,
  formatLocalDateKey,
  getActiveOverride,
  getLocalDateTimeParts,
  localDateIsoWeekday,
  localDateTimeToUtcMs,
  localMidnightUtcIsoForNextDay,
  nextLocalDateKey,
  nextLocalMidnightUtcIso,
  normalizeOptionalUtcIso,
  normalizePlanRule,
  normalizeTemporaryOverride,
  parseLocalHm,
  parseTimestampToUtcIso,
  planOccurrenceDeliveryKey,
  planOccurrenceIdempotencyKey,
  resolveEffectiveIntervalMinutes,
  MemoStore,
  MemoRoomCapError,
  MemoIdempotencyConflictError,
  MemoAuthorizationError,
  MemoTargetError,
  RESERVED_IDEMPOTENCY_PREFIXES,
  assertAllowedCreationIdempotencyKey,
  createMemoStore,
  isOccurrenceDeliveryStarted,
  normalizeUrlKey,
  WebScout,
  buildSearchQuery,
  extractDomain,
  getKnownFactsCutoffMs,
  isOfficialDomainMatch,
  MemoEngine,
  createMemoEngine,
  normalizeMemoConfig,
  pickRandomFireAt,
  registerMemoTools,
  createMemoVaultProvider,
  resolveMemoVaultVisibility,
};

export type {
  ComputeOccurrenceOptions,
  ComputedOccurrence,
  LocalDateParts,
  LocalDateTimeParts,
  NormalizedPlanRule,
  CancelMemoOptions,
  CreateMemoInput,
  CreateMemoPlanInput,
  CreateMemoResult,
  CreatePlanResult,
  DbHandle,
  ListMemosFilter,
  ListPlansFilter,
  MemoSeenUrlRecord,
  MemoStoreOptions,
  PendingDispatchToken,
  PlanActionScopeOptions,
  PlanScheduleUpdateInput,
  ProactiveBudgetMode,
  ProactiveBudgetRecord,
  RecordPlanDoneOptions,
  RecordPlanDoneResult,
  SettleOccurrenceOptions,
  SettleOccurrenceResult,
  SkipOccurrenceResult,
  NormalizedSearchItem,
  ScoutCandidate,
  ScoutOutcome,
  ScoutRejectedItem,
  ScoutVerdict,
  WebScoutOptions,
  WebSearchClient,
  WebSearchResponse,
  WebSearchResultItem,
  MemoCheckResult,
  MemoEngineConfig,
  MemoEngineOptions,
  MemoLogger,
  RawMemoEngineConfig,
  MemoTargetBinding,
  MemoTargetErrorCode,
  MemoTargetResolution,
  MemoTargetResolver,
  MemoToolDefinition,
  MemoToolsContext,
  ToolExecutionContext,
  ToolsRegistryLike,
  MemoVaultProviderOptions,
};

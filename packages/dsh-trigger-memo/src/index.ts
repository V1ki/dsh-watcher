import type { HubService, PersonaWardrobe } from '@local/dsh-hub/contracts';
import { createMemoStore } from './store.js';
import type { WebSearchClient } from './web-scout.js';
import {
  createMemoEngine,
  normalizeMemoConfig,
  type MemoLogger,
  type RawMemoEngineConfig,
} from './scheduler.js';
import { registerMemoTools, type MemoToolsContext } from './tools.js';
import { createMemoVaultProvider } from './vault-provider.js';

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
} from './plans.js';
export type {
  ComputeOccurrenceOptions,
  ComputedOccurrence,
  LocalDateParts,
  LocalDateTimeParts,
  NormalizedPlanRule,
} from './plans.js';

export {
  MemoStore,
  MemoRoomCapError,
  MemoIdempotencyConflictError,
  RESERVED_IDEMPOTENCY_PREFIXES,
  assertAllowedCreationIdempotencyKey,
  canonicalizeWechatRoomKey,
  createMemoStore,
  isOccurrenceDeliveryStarted,
  normalizeUrlKey,
} from './store.js';
export type {
  CancelMemoOptions,
  CreateMemoInput,
  CreateMemoPlanInput,
  CreateMemoResult,
  DbHandle,
  ListMemosFilter,
  ListPlansFilter,
  MemoSeenUrlRecord,
  MemoStoreOptions,
  PendingDispatchToken,
  ProactiveBudgetMode,
  ProactiveBudgetRecord,
  RecordPlanDoneOptions,
  RecordPlanDoneResult,
  SettleOccurrenceOptions,
  SettleOccurrenceResult,
  SkipOccurrenceResult,
} from './store.js';

export {
  WebScout,
  buildSearchQuery,
  extractDomain,
  getKnownFactsCutoffMs,
  isOfficialDomainMatch,
} from './web-scout.js';
export type {
  NormalizedSearchItem,
  ScoutCandidate,
  ScoutOutcome,
  ScoutRejectedItem,
  ScoutVerdict,
  WebScoutOptions,
  WebSearchClient,
  WebSearchResponse,
  WebSearchResultItem,
} from './web-scout.js';

export {
  MemoEngine,
  createMemoEngine,
  normalizeMemoConfig,
  pickRandomFireAt,
} from './scheduler.js';
export type {
  CreatePlanResult,
  MemoCheckResult,
  MemoEngineConfig,
  MemoEngineOptions,
  MemoLogger,
  PlanActionScopeOptions,
  PlanScheduleUpdateInput,
  RawMemoEngineConfig,
} from './scheduler.js';

export {
  registerMemoTools,
  MemoAuthorizationError,
  MemoTargetError,
} from './tools.js';
export type {
  MemoTargetBinding,
  MemoTargetErrorCode,
  MemoTargetResolution,
  MemoTargetResolver,
  MemoToolDefinition,
  MemoToolsContext,
  ToolExecutionContext,
  ToolsRegistryLike,
} from './tools.js';

export {
  createMemoVaultProvider,
  resolveMemoVaultVisibility,
} from './vault-provider.js';
export type { MemoVaultProviderOptions } from './vault-provider.js';
